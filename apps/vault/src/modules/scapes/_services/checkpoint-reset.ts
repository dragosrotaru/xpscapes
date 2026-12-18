import { createHash } from 'node:crypto'
import { readBoundedJson } from '@xpscapes/protocol/node/public-api'
import { policyId } from '@xpscapes/protocol/policy'
import { decodeRecord, recordId } from '@xpscapes/protocol/record'
import { decodeRotation, type Checkpoint } from '@xpscapes/protocol/rotation'
import { MAX_PROOF, trustFromJson, type TrustReading } from '@xpscapes/scape-core/proof'
import { VaultHttpError } from '../../../lib/security.ts'
import { decodeB64 } from '../../../lib/store.ts'
import type { StoredCheckpoint } from '../_repo/checkpoints-repo.ts'

async function readFile(url: string) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(15000),
    redirect: 'error',
    cache: 'no-store',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  })
  const body = await readBoundedJson(response, MAX_PROOF)
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new VaultHttpError(502, 'The node returned invalid records.')
  return body as Record<string, unknown>
}

export async function readResetTrust(url: string, project: string, branch: string) {
  try {
    const raw = await readFile(url)
    if (raw.project === project && raw.branch === branch) return raw
  } catch {
    // Keep the node response private.
  }
  throw new VaultHttpError(502, 'Could not read the ownership records for the selected branch.')
}

/** Like the CLI, recover the policy by the rotation's ID, including a change now off the selected path. */
async function policyAt(reading: TrustReading, rotation: string | null) {
  if (rotation === null) return reading.first
  if (reading.walk.status === 'valid') return reading.walk.steps.find((step) => step.rotation === rotation)?.policy.id
  for (const bytes of (await trustFromJson(reading.trust)).changes) {
    if ((await recordId('stmt1', bytes)) !== rotation) continue
    const record = decodeRotation(bytes)
    if (record.project === reading.project && record.branch === reading.branch && record.chain === reading.first)
      return policyId(record.next)
  }
  return undefined
}

/** The reader supplied this exact release ID. Only its matching record can supply the manifest. */
async function destination(reading: TrustReading, target: Checkpoint, trustUrl: string) {
  const policy = await policyAt(reading, target.rotation)
  if (!policy) throw new VaultHttpError(409, 'Get the missing change of owners before going back.')
  const url = new URL('../proofs/' + target.id.slice(6) + '.proof.json', trustUrl)
  try {
    const proof = await readFile(url.href)
    if (typeof proof.bytes === 'string') {
      const bytes = decodeB64(proof.bytes)
      const release = decodeRecord(bytes) as Record<string, unknown>
      if (
        (await recordId('stmt1', bytes)) === target.id &&
        release.v === 1 &&
        release.kind === 'release' &&
        release.project === reading.project &&
        release.branch === reading.branch &&
        release.sequence === target.sequence &&
        release.policy === policy &&
        (release.policyRotation === undefined || release.policyRotation === target.rotation) &&
        typeof release.manifest === 'string' &&
        /^sha256:[0-9a-f]{64}$/.test(release.manifest)
      )
        return { ...target, policy, manifest: release.manifest }
    }
  } catch {
    // Never include proof bytes, personal paths or HTTP details in a recovery error.
  }
  throw new VaultHttpError(409, 'The proof of the earlier release is missing or does not match. Nothing changed.')
}

export async function resetPreview(reading: TrustReading, from: StoredCheckpoint | null, trustUrl: string) {
  const { walk, stale, project, branch, first } = reading
  const target = walk.status === 'valid' ? stale?.reset : walk.status === 'cannot-verify' ? walk.reset : undefined
  if (!from || target === undefined || (target && target.sequence >= from.sequence))
    throw new VaultHttpError(409, 'The ownership records do not ask you to go back. Nothing changed.')
  if ((await policyAt(reading, from.rotation)) !== from.policy)
    throw new VaultHttpError(
      409,
      'Your checkpoint disagrees with the ownership records. Check the saved files before continuing.',
    )
  const to = target === null ? null : await destination(reading, target, trustUrl)
  const summary = { project, branch, first, from, to }
  const review = createHash('sha256')
    .update(JSON.stringify([summary, reading.trust, trustUrl]))
    .digest('hex')
  return { ...summary, review }
}
