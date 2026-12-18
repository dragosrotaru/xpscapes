import { readBoundedBytes } from '@xpscapes/protocol/node/public-api'
import { MAX_BYTES } from '@xpscapes/scape-core/package'
import { MAX_PROOF, MAX_LATER_TOTAL } from '@xpscapes/scape-core/proof'
import { VaultHttpError } from '../../../lib/security.ts'

const LATER_FETCH_CONCURRENCY = 8
export const MAX_LATER_BYTES = MAX_LATER_TOTAL

/** Fetch only the files selected by this request. Cancel the other reads on the first failure. */
export async function downloadArtifacts(
  scapeUrl: string,
  proofUrl: string,
  trustUrl: string,
  laterUrls?: readonly string[],
) {
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120000)])
  const read = async (url: string, limit: number, onBytes?: (n: number) => void) => {
    signal.throwIfAborted()
    const response = await fetch(url, {
      signal,
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    })
    return readBoundedBytes(response, limit, onBytes)
  }
  const text = async (url: string, onBytes?: (n: number) => void) =>
    new TextDecoder('utf-8', { fatal: true }).decode(await read(url, MAX_PROOF, onBytes))
  try {
    const [proofText, trustText] = await Promise.all([text(proofUrl), text(trustUrl)])
    const trust: unknown = JSON.parse(trustText)
    if (!trust || typeof trust !== 'object' || Array.isArray(trust))
      throw new VaultHttpError(502, 'The node returned invalid owner records.')
    const later: string[] = []
    if (laterUrls?.length) {
      let next = 0,
        remaining = MAX_LATER_BYTES
      const count = (bytes: number) => {
        remaining -= bytes
        if (remaining < 0) throw new VaultHttpError(502, 'Later release proofs exceed 32 MiB in total.')
      }
      await Promise.all(
        Array.from({ length: Math.min(LATER_FETCH_CONCURRENCY, laterUrls.length) }, async () => {
          while (next < laterUrls.length) {
            const index = next++
            later[index] = await text(laterUrls[index]!, count)
          }
        }),
      )
    }
    // Check the small files and byte budgets before requesting a potentially large package.
    const scapeBytes = await read(scapeUrl, MAX_BYTES)
    return { scapeBytes, proofText, trustRaw: trust as Record<string, unknown>, later }
  } catch (error) {
    controller.abort()
    if (error instanceof VaultHttpError) throw error
    throw new VaultHttpError(
      502,
      'Could not read the release files. Check the addresses and file sizes. Redirects are blocked.',
    )
  }
}
