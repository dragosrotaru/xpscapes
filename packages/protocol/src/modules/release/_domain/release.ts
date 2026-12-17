import { keyLine, signerAt, type LogState } from '../../identity/_domain/keylog.ts'
import { decodeRecord, encodeRecord, recordId, type Value } from './record.ts'
import { KEY_TYPES, readPublicKey, verifySignature, XPSCAPES_APPLICATIONS } from '../../identity/_domain/sshsig.ts'

/**
 * A release: the version of a Scape that its owners approved. It names an exact manifest of files by its digest.
 * The Git commit is a pointer to find the source, never the thing that is trusted.
 *
 * A release is valid when enough distinct owners signed it under the ownership policy that the reader already
 * accepted. Two devices of one person are one owner. An agent key is no device, so it can never approve.
 * A file cannot prove that no newer release exists, so freshness is a separate answer.
 *
 * This is the one release format of XP Scapes: one record (these fields, in the canonical bytes of
 * [[record.ts]]), one signing rule (an SSHSIG of those exact bytes, namespace `xpscapes-release@1`, made by a
 * device key of an owner) and one reader (`verifyRelease`). Each approving owner signs once for each suite that
 * the head of their key log requires and for each suite that the accepted policy requires, so taking away a
 * post-quantum signature leaves the release incomplete. The reader checks the signatures over the raw bytes
 * before it reads the record.
 */

export const RELEASE_NAMESPACE = 'xpscapes-release@1'
/** A release record is small. A larger one is refused before any signature check. */
export const MAX_RELEASE_BYTES = 64 * 1024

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

export type OwnerPolicy = {
  id: string
  version?: number
  owners: readonly string[]
  threshold: number
  /** Key types that each approving owner must also sign with, as a post-quantum suite. */
  requiredSuites?: readonly string[]
}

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

const KEYLOG_ID = /^keylog1:[0-9a-f]{64}$/
const STATEMENT_ID = /^stmt1:[0-9a-f]{64}$/

/**
 * A name inside a release that a person reads before they approve: at most 512 characters and no control
 * character. A terminal obeys a control character, so one could hide a line of what the person approves.
 */
function name(value: unknown): value is string {
  if (typeof value !== 'string' || !value.length || value.length > 512) return false
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return false
  }
  return true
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
        KEYLOG_ID.test(s.person) &&
        typeof s.keylog === 'string' &&
        KEYLOG_ID.test(s.keylog) &&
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
    !name(r.project) ||
    !name(r.branch) ||
    !validCommit ||
    typeof r.manifest !== 'string' ||
    !/^sha256:[0-9a-f]{64}$/.test(r.manifest) ||
    !Number.isSafeInteger(r.sequence) ||
    r.sequence < 0 ||
    (r.sequence === 0) !== (r.previous === null) ||
    (r.previous !== null && (typeof r.previous !== 'string' || !STATEMENT_ID.test(r.previous))) ||
    !name(r.policy) ||
    (r.policyVersion !== undefined && (!Number.isSafeInteger(r.policyVersion) || r.policyVersion < 1)) ||
    (r.resolves !== undefined &&
      (!Array.isArray(r.resolves) ||
        r.resolves.length !== 2 ||
        typeof r.resolves[0] !== 'string' ||
        typeof r.resolves[1] !== 'string' ||
        !STATEMENT_ID.test(r.resolves[0]) ||
        !STATEMENT_ID.test(r.resolves[1]) ||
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
    /** What the reader holds: the release must name this package and this source. */
    expected?: { manifest?: string; commit?: { algorithm: 'sha1' | 'sha256'; id: string } }
  },
): Promise<ReleaseCheck> {
  if (bytes.byteLength > MAX_RELEASE_BYTES)
    return { status: 'invalid', reason: 'The release record is too large.', freshness: 'unknown' }
  const id = await recordId('stmt1', bytes)
  const required = options.policy.requiredSuites ?? []
  if (
    !Number.isSafeInteger(options.policy.threshold) ||
    options.policy.threshold < 1 ||
    options.policy.threshold > options.policy.owners.length ||
    new Set(options.policy.owners).size !== options.policy.owners.length ||
    required.some((suite) => !(KEY_TYPES as readonly string[]).includes(suite))
  )
    return { status: 'invalid', reason: 'The ownership policy is not valid.', id, freshness: 'unknown' }
  // Verify before parse: check each signature over the raw bytes, with a key that is a device of the person.
  const good: { person: string; key: string }[] = []
  let unknown: string | undefined
  // A signature that names an owner, from a key that the reader's copy of the key log of that owner does not hold.
  let newKey = false
  for (const s of signatures) {
    const log = options.logs.get(s.person)
    if (!log) {
      // Only the key log of an owner can change the answer. A signature of anyone else counts for nothing.
      if (options.policy.owners.includes(s.person)) unknown = 'The reader does not have the key log of an owner.'
      continue
    }
    let key: string
    try {
      key = keyLine(s.key)
    } catch {
      continue
    }
    if (!log.entries.some((e) => e.entry.devices.includes(key))) {
      if (options.policy.owners.includes(s.person)) newKey = true
      continue
    }
    const policy = {
      namespace: RELEASE_NAMESPACE,
      key: readPublicKey(key).blob,
      application: XPSCAPES_APPLICATIONS,
      present: true,
      verified: true,
    }
    const result = await verifySignature(s.signature, bytes, policy)
    if (result.status === 'valid') good.push({ person: s.person, key })
    if (result.status === 'unsupported') unknown = result.reason
  }
  if (!good.length) {
    // The record is not read, so the head that it names is not known here. An owner who changed their keys signs
    // with a key that an older copy of their key log does not hold: such a reader has no answer yet.
    const reason =
      unknown ??
      (newKey ? "A signature is of a key that the reader's copy of the key log of an owner does not have." : undefined)
    return reason
      ? { status: 'cannot-verify', reason, id, freshness: 'unknown' }
      : { status: 'invalid', reason: 'No signature of a device of a known person is good.', id, freshness: 'unknown' }
  }
  let release: Release
  try {
    release = decodeRelease(bytes)
  } catch (error) {
    return {
      status: 'invalid',
      reason: error instanceof Error ? error.message : String(error),
      id,
      freshness: 'unknown',
    }
  }
  const freshness = ((): ReleaseCheck['freshness'] => {
    const cp = options.checkpoint
    if (!cp) return 'unknown'
    if (release.sequence === cp.sequence) return id === cp.id ? 'same' : 'conflict'
    if (release.sequence < cp.sequence) return 'rollback'
    return release.sequence === cp.sequence + 1 && release.previous === cp.id ? 'next' : 'newer'
  })()
  const base = { id, manifest: release.manifest, freshness }
  if (options.expected?.manifest !== undefined && release.manifest !== options.expected.manifest)
    return { status: 'invalid', reason: 'The release names another package.', ...base }
  const commit = options.expected?.commit
  if (commit && (release.commit.algorithm !== commit.algorithm || release.commit.id !== commit.id))
    return { status: 'invalid', reason: 'The release names another source commit.', ...base }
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
    // One good signature for each suite that the head or the policy requires, each from a device of that type
    // that is a device at the head that the release names.
    const suites = new Set([...head.entry.suites, ...required])
    const complete = [...suites].every((suite) =>
      good.some(
        (g) =>
          g.person === person && g.key.startsWith(suite + ' ') && signerAt(log, keylog, g.key, id).status === 'valid',
      ),
    )
    if (complete) approved.add(person)
  }
  if (approved.size >= options.policy.threshold) return { status: 'verified', ...base }
  if (unknown) return { status: 'cannot-verify', reason: unknown, ...base }
  return { status: 'invalid', reason: `${approved.size} of ${options.policy.threshold} owners approved it.`, ...base }
}
