import { verifyLog, type LogState, type Signed } from '@xpscapes/protocol/keylog'
import { policyId, readOwnerPolicy } from '@xpscapes/protocol/policy'
import { decodeRecord } from '@xpscapes/protocol/record'
import { verifyRelease, type Release, type ReleaseSignature, type OwnerPolicy } from '@xpscapes/protocol/release'
import { readIdeas } from './ideas.ts'
import { unpack } from './package.ts'

export const MAX_PROOF = 2 * 1024 * 1024

function read(input: string) {
  if (input.length > MAX_PROOF) throw Error('The verification file is too large.')
  return JSON.parse(input) as unknown
}
function fields(input: unknown, required: string[], optional: string[] = []) {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    !required.every((k) => Object.hasOwn(input, k)) ||
    Object.keys(input).some((k) => !required.includes(k) && !optional.includes(k))
  )
    throw Error('Invalid verification fields.')
  return input as Record<string, unknown>
}
function value(input: unknown, max = 32768) {
  if (typeof input !== 'string' || !input.length || input.length > max) throw Error('Invalid verification text.')
  return input
}
function bytes(input: unknown) {
  const s = value(input, 262144)
  const binary = atob(s)
  if (btoa(binary) !== s) throw Error('Invalid base64 record.')
  return Uint8Array.from(binary, (ch) => ch.charCodeAt(0))
}
function list(input: unknown, max: number): unknown[] {
  if (!Array.isArray(input) || input.length > max) throw Error('Invalid verification list.')
  return input
}
function readSignature(input: unknown): ReleaseSignature {
  const s = fields(input, ['person', 'key', 'signature'])
  return { person: value(s.person, 160), key: value(s.key), signature: value(s.signature) }
}
function signed(input: unknown): Signed {
  const s = fields(input, ['bytes', 'signatures'])
  return { bytes: bytes(s.bytes), signatures: list(s.signatures, 16).map((x) => value(x)) }
}
/** The ID of an ownership policy. It is the one rule of the protocol package: `policyId` of `@xpscapes/protocol/policy`. */
export const computePolicyId = policyId

/** The one reader of a policy is `readOwnerPolicy` of the protocol package. This adds the messages of this file. */
async function readPolicy(input: unknown): Promise<OwnerPolicy> {
  try {
    return await readOwnerPolicy(input)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    if (reason === 'The ID of the policy is not the ID of its content.')
      throw Error('Policy ID does not match the hash of its owners, threshold, and requirements.', { cause: error })
    throw Error('Invalid ownership policy. ' + reason, { cause: error })
  }
}
/** A reader accepts these answers when it holds a checkpoint. */
const ACCEPTED: readonly string[] = ['same', 'next', 'resolved']
function checkpointOf(input: unknown) {
  if (input === undefined) return undefined
  const { id, sequence } = fields(input, ['id', 'sequence'])
  if (
    typeof id !== 'string' ||
    !/^stmt1:[a-f0-9]{64}$/.test(id) ||
    typeof sequence !== 'number' ||
    !Number.isSafeInteger(sequence) ||
    sequence < 0
  )
    throw Error('Invalid checkpoint.')
  return { id, sequence }
}

/** `verifyRelease` reads no more releases after this one. */
const MAX_LATER = 65_536

/** The bytes of each proof in `texts`, in order. The first text that is not a proof ends the list. */
function laterBytes(texts: readonly string[]): Uint8Array[] {
  const out: Uint8Array[] = []
  for (const text of texts.slice(0, MAX_LATER)) {
    try {
      if (typeof text !== 'string') break
      out.push(bytes(fields(read(text), ['bytes', 'signatures']).bytes))
    } catch {
      break
    }
  }
  return out
}

/**
 * The reader supplies the policy and the latest known logs separately. The package cannot choose them.
 *
 * `options.later` holds the proof JSON texts of the releases that follow this one in its chain, in order: the
 * next one first. A device removal that keeps one of them also keeps this release. With no `later` a removed
 * device keeps only the releases that the removing entry lists itself.
 */
export async function openRelease(
  data: Uint8Array<ArrayBuffer>,
  proofJSON: string,
  trustJSON: string,
  pin?: string,
  options?: { later?: readonly string[] },
) {
  const proof = fields(read(proofJSON), ['bytes', 'signatures'])
  const trust = fields(read(trustJSON), ['project', 'branch', 'policy', 'logs'], ['checkpoint'])
  const project = value(trust.project, 512),
    branch = value(trust.branch, 512)
  const policy = await readPolicy(trust.policy)
  const checkpoint = checkpointOf(trust.checkpoint)
  const record = bytes(proof.bytes)
  const signatures = list(proof.signatures, 64).map(readSignature)
  const logs = new Map<string, LogState>()
  for (const entries of list(trust.logs, policy.owners.length)) {
    const result = await verifyLog(list(entries, 128).map(signed))
    if (result.status !== 'valid') throw Error(result.status + ' — ' + result.reason)
    const log = result.state
    if (logs.has(log.person) || !policy.owners.includes(log.person)) throw Error('Unexpected or duplicate key log.')
    logs.set(log.person, log)
  }
  const later = options?.later === undefined ? undefined : laterBytes(options.later)
  const release = await verifyRelease(record, signatures, {
    policy,
    logs,
    checkpoint,
    ...(later === undefined ? {} : { later }),
  })
  if (release.status !== 'verified' || !release.manifest || !release.id)
    throw Error(release.status + ' — ' + (release.reason ?? 'Incomplete proof.'))
  const claim = decodeRecord(record) as unknown as Release
  if (claim.policyVersion !== policy.version)
    throw Error('Check the ownership policy version before opening this release.')
  if (claim.project !== project || claim.branch !== branch)
    throw Error('This release belongs to another project or branch.')
  if (release.freshness === 'rollback' || release.freshness === 'conflict')
    throw Error('Release ' + release.freshness + '. Keep the last accepted release.')
  if (release.freshness === 'fork')
    throw Error(
      'Release fork. The release is not the next one after the release that you accepted: it follows another release. Keep the last accepted release.',
    )
  // `jump`: the release skips releases. The command-line tool reads this exact text and asks for the releases between.
  if (checkpoint && !ACCEPTED.includes(release.freshness)) throw Error('Missing chain from the last accepted release.')
  if (pin !== undefined && pin !== release.manifest) throw Error('Expected digest differs from the signed selection.')
  const item = await unpack(data, release.manifest)
  return {
    item,
    ideas: await readIdeas(item.files),
    // The fields of the claim come from the bytes that `verifyRelease` accepted, never from a text beside them.
    release: {
      ...release,
      id: release.id,
      previous: claim.previous,
      sequence: claim.sequence,
      commit: claim.commit,
      ...(claim.policyVersion === undefined ? {} : { policyVersion: claim.policyVersion }),
      ...(claim.policyRotation === undefined ? {} : { policyRotation: claim.policyRotation }),
      ...(claim.sourceTree === undefined ? {} : { sourceTree: claim.sourceTree }),
      ...(claim.resolves === undefined ? {} : { resolves: [claim.resolves[0], claim.resolves[1]] as const }),
    },
    project,
    branch,
  }
}
