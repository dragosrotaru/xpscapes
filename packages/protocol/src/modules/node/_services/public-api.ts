import { parseCatalog } from '../_domain/catalog.ts'
import { nodeOrigin } from '../_domain/address.ts'

const allowed =
  /^\/api\/v1\/(?:catalog|operator|tombstones|venues(?:\?cursor=venue1%3A[0-9a-f]{64}|\/venue1%3A[0-9a-f]{64}\/history\?cursor=(?:0|[1-9][0-9]?|1[01][0-9]|12[0-7])&limit=16)?|identities\/keylog1(?::|%3A)[0-9a-f]{64})$/
const MiB = 1024 * 1024

export class NodeHttpError extends Error {
  readonly status: number
  constructor(status: number) {
    super('The node returned HTTP ' + status + '.')
    this.status = status
  }
}

/** A body over the limit of its reader. A caller can tell this refusal from a fault of the network. */
export class BodyTooLarge extends Error {
  constructor() {
    super('The node response is too large.')
  }
}

/**
 * The one reader of a response body with a byte limit, for each status. It counts the decoded bytes that arrive:
 * Content-Length may be absent or describe compressed data. A declared length over the limit is refused before a
 * read, also when there is no body, and a declared length never causes an allocation on its own. A refusal cancels
 * the stream and throws `BodyTooLarge`. `onBytes` gets the size of each piece before the limit check; when it
 * throws, the read stops with its error. Any other response with no body gives no bytes. A body that was read or
 * cancelled before is refused: a second read must not give its missing bytes as an empty answer.
 */
export async function readBoundedBody(
  response: Response,
  maxBytes: number,
  onBytes?: (n: number) => void,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw Error('Invalid response byte limit.')
  if (response.bodyUsed) throw Error('The node response was read before.')
  // Also for an answer with no body: the declared length decides before the body does.
  if (Number(response.headers.get('content-length')) > maxBytes) {
    void response.body?.cancel().catch(() => {})
    throw new BodyTooLarge()
  }
  if (!response.body) return new Uint8Array(0)
  const reader = response.body.getReader()
  let total = 0
  let bytes = new Uint8Array(0)
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      const end = total + value.byteLength
      onBytes?.(value.byteLength)
      if (end > maxBytes) throw new BodyTooLarge()
      // Grow with actual bytes. A declared size must never cause an allocation on its own.
      if (end > bytes.length) {
        const next = new Uint8Array(Math.min(maxBytes, Math.max(end, 4096, bytes.length * 2)))
        next.set(bytes)
        bytes = next
      }
      bytes.set(value, total)
      total = end
    }
    return bytes.subarray(0, total)
  } catch (cause) {
    void reader.cancel().catch(() => {})
    throw cause
  } finally {
    reader.releaseLock()
  }
}

/** The body of a good answer (2xx) up to a limit. Any other status, or a good answer with no body, throws `NodeHttpError`. */
export async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  onBytes?: (n: number) => void,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw Error('Invalid response byte limit.')
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {})
    throw new NodeHttpError(response.status)
  }
  return readBoundedBody(response, maxBytes, onBytes)
}

export async function readBoundedJson(
  response: Response,
  maxBytes: number,
  onBytes?: (n: number) => void,
): Promise<unknown> {
  const bytes = await readBoundedBytes(response, maxBytes, onBytes)
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown
}

// Bound each explicit action, including every identity request. A venue action can read at most
// 128 signed issues, plus the public logs for up to 12 curators. Each response still has a 2 MiB limit.
export function nodeApi(address: string, signal: AbortSignal, fetchFn: typeof fetch, mode?: 'venues') {
  const origin = nodeOrigin(address)
  let remaining = (mode === 'venues' ? 48 : 8) * MiB
  let requests = 0
  async function request(path: string, challenge?: string): Promise<unknown> {
    signal.throwIfAborted()
    if (++requests > 40 || remaining <= 0) throw Error('This node returned too many records.')
    const response = await fetchFn(origin + path, {
      ...(challenge === undefined
        ? {}
        : {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ nonce: challenge }),
          }),
      signal,
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    })
    if (path === '/api/v1/operator' && response.status === 404) {
      void response.body?.cancel().catch(() => {})
      return undefined
    }
    return readBoundedJson(response, Math.min(remaining, challenge === undefined ? 2 * MiB : 32768), (n) => {
      remaining -= n
      if (remaining < 0) throw Error('The node response is too large.')
    })
  }
  return {
    origin,
    challenge: (nonce: string) => request('/api/v1/challenge', nonce),
    async ownership(repo: string, target: import('../_domain/ownership.ts').BranchListing) {
      const { ownershipTarget, ownershipReport } = await import('../_domain/ownership.ts')
      const { name, branch } = ownershipTarget(repo, target)
      const prefix = '/api/v1/repos/' + name
      const meta = await request(prefix + '/meta')
      const evidence = await request(prefix + '/owners?branch=' + encodeURIComponent(branch))
      signal.throwIfAborted()
      return ownershipReport(repo, target, meta, evidence)
    },
    async read(path: string) {
      if (!allowed.test(path)) throw Error('Unexpected node route.')
      return request(path)
    },
  }
}

export async function readNodeCatalog(address: string, signal: AbortSignal, fetchFn: typeof fetch) {
  const api = nodeApi(address, signal, fetchFn)
  try {
    return parseCatalog(api.origin, await api.read('/api/v1/catalog'))
  } catch (error) {
    if (error instanceof SyntaxError) throw Error('This node returned an invalid XP SCAPES catalog.', { cause: error })
    throw error
  }
}
