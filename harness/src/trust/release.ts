import { signerAt, type LogState } from './keylog.ts'
import { decodeRecord, encodeRecord, recordId, type Value } from './record.ts'
import { readPublicKey, verifySignature } from './sshsig.ts'

/**
 * A release: the version of a Scape that its owners approved. It names an exact manifest of files by its digest.
 * The Git commit is a pointer to find the source, never the thing that is trusted.
 *
 * A release is valid when enough distinct owners signed it under the ownership policy that the reader already
 * accepted. Two devices of one person are one owner. An agent key is no device, so it can never approve.
 * A file cannot prove that no newer release exists, so freshness is a separate answer.
 */

export const RELEASE_NAMESPACE = 'xpscapes-release@1'

export type Release = {
  v: 1
  kind: 'release'
  project: string
  branch: string
  /** Where to find the source. The algorithm is part of the ID: a conversion of Git changes each ID. */
  commit: { algorithm: 'sha1' | 'sha256'; id: string }
  /** `sha256:` and the digest of the manifest of the package. */
  manifest: string
  previous: string | null
  sequence: number
  /** The ID of the ownership policy that the release claims. */
  policy: string
  /** Optional monotonic policy version preventing rollback to older trusted policies. */
  policyVersion?: number
  /** Optional conflict/fast-forward resolution naming BOTH competing release IDs. */
  resolves?: readonly [string, string]
  /** Each owner who signs, with the head of their key log at the time. */
  signers: { person: string; keylog: string }[]
}

export type OwnerPolicy = { id: string; version?: number; owners: readonly string[]; threshold: number }

/** One signature of one owner: an SSHSIG of the release bytes made by a device key of the owner. */
export type ReleaseSignature = { person: string; key: string; signature: string }

export type ReleaseCheck = {
  status: 'verified' | 'invalid' | 'cannot-verify'
  reason?: string
  id?: string
  manifest?: string
  /** Compared with the last release that this reader accepted for the branch. */
  freshness: 'unknown' | 'same' | 'next' | 'newer' | 'rollback' | 'conflict'
}

export function encodeRelease(release: Release): Uint8Array {
  return encodeRecord(release as unknown as Value)
}

function decodeRelease(bytes: Uint8Array): Release {
  const r = decodeRecord(bytes) as unknown as Release
  const keys = Object.keys(r)
  const expectedKeys = 10 + (r.policyVersion !== undefined ? 1 : 0) + (r.resolves !== undefined ? 1 : 0)
  const validSigners =
    Array.isArray(r.signers) &&
    r.signers.length > 0 &&
    r.signers.every(
      (s) =>
        typeof s === 'object' &&
        s !== null &&
        typeof s.person === 'string' &&
        s.person.length > 0 &&
        typeof s.keylog === 'string' &&
        s.keylog.length > 0 &&
        Object.keys(s).length === 2,
    )
  const validCommit =
    typeof r.commit === 'object' &&
    r.commit !== null &&
    ((r.commit.algorithm === 'sha1' && /^[0-9a-f]{40}$/.test(r.commit.id)) ||
      (r.commit.algorithm === 'sha256' && /^[0-9a-f]{64}$/.test(r.commit.id))) &&
    Object.keys(r.commit).length === 2
  if (
    typeof r !== 'object' ||
    r === null ||
    r.v !== 1 ||
    r.kind !== 'release' ||
    typeof r.project !== 'string' ||
    !r.project ||
    typeof r.branch !== 'string' ||
    !r.branch ||
    !validCommit ||
    typeof r.manifest !== 'string' ||
    !/^sha256:[0-9a-f]{64}$/.test(r.manifest) ||
    !Number.isSafeInteger(r.sequence) ||
    r.sequence < 0 ||
    (r.sequence === 0) !== (r.previous === null) ||
    (r.previous !== null && typeof r.previous !== 'string') ||
    typeof r.policy !== 'string' ||
    !r.policy ||
    (r.policyVersion !== undefined && (!Number.isSafeInteger(r.policyVersion) || r.policyVersion < 1)) ||
    (r.resolves !== undefined &&
      (!Array.isArray(r.resolves) ||
        r.resolves.length !== 2 ||
        typeof r.resolves[0] !== 'string' ||
        typeof r.resolves[1] !== 'string' ||
        r.resolves[0] === r.resolves[1])) ||
    !validSigners ||
    keys.length !== expectedKeys
  )
    throw new Error('The record does not have the fields of a release.')
  return r
}

export async function verifyRelease(
  bytes: Uint8Array,
  signatures: readonly ReleaseSignature[],
  options: {
    logs: ReadonlyMap<string, LogState>
    policy: OwnerPolicy
    /** The last release that this reader accepted for the branch. */
    checkpoint?: { id: string; sequence: number }
  },
): Promise<ReleaseCheck> {
  let release: Release
  try {
    release = decodeRelease(bytes)
  } catch (error) {
    return { status: 'invalid', reason: error instanceof Error ? error.message : String(error), freshness: 'unknown' }
  }
  const id = await recordId('stmt1', bytes)
  const freshness = ((): ReleaseCheck['freshness'] => {
    const cp = options.checkpoint
    if (!cp) return 'unknown'
    if (release.sequence === cp.sequence) return id === cp.id ? 'same' : 'conflict'
    if (release.sequence < cp.sequence) return 'rollback'
    return release.sequence === cp.sequence + 1 && release.previous === cp.id ? 'next' : 'newer'
  })()
  const base = { id, manifest: release.manifest, freshness }
  if (
    !Number.isSafeInteger(options.policy.threshold) ||
    options.policy.threshold < 1 ||
    options.policy.threshold > options.policy.owners.length
  )
    return { status: 'invalid', reason: 'The ownership policy threshold must be at least 1.', ...base }
  if (release.policy !== options.policy.id)
    return { status: 'invalid', reason: 'The release claims another ownership policy.', ...base }
  if (options.policy.version !== undefined && (release.policyVersion ?? 0) < options.policy.version)
    return {
      status: 'invalid',
      reason: 'The release rolls back the ownership policy version.',
      ...base,
      freshness: 'rollback',
    }
  if (release.resolves && options.checkpoint && !release.resolves.includes(options.checkpoint.id))
    return {
      status: 'invalid',
      reason: 'A conflict resolution must name the last accepted checkpoint alongside the competing tip.',
      ...base,
      freshness: 'conflict',
    }
  const approved = new Set<string>()
  let unknown: string | undefined
  for (const { person, keylog } of release.signers) {
    if (!options.policy.owners.includes(person) || approved.has(person)) continue
    const log = options.logs.get(person)
    if (!log) {
      unknown = 'The reader does not have the key log of an owner.'
      continue
    }
    const head = log.entries.find((e) => e.id === keylog)
    if (!head) {
      unknown = 'The reader does not have the head of the key log that the release names.'
      continue
    }
    // One good signature for each suite that the head requires, each from a device of that type.
    let complete = true
    for (const suite of head.entry.suites) {
      let good = false
      for (const s of signatures) {
        if (s.person !== person || !s.key.startsWith(suite + ' ')) continue
        if (signerAt(log, keylog, s.key, id).status !== 'valid') continue
        const policy = { namespace: RELEASE_NAMESPACE, key: readPublicKey(s.key).blob, present: true, verified: true }
        const result = await verifySignature(s.signature, bytes, policy)
        if (result.status === 'valid') good = true
        if (result.status === 'unsupported') unknown = result.reason
      }
      if (!good) complete = false
    }
    if (complete) approved.add(person)
  }
  if (approved.size >= options.policy.threshold) return { status: 'verified', ...base }
  if (unknown) return { status: 'cannot-verify', reason: unknown, ...base }
  return { status: 'invalid', reason: `${approved.size} of ${options.policy.threshold} owners approved it.`, ...base }
}
