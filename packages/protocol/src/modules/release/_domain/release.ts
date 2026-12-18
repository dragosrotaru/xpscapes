import { keyLine, signerAt, type LogState } from '../../identity/_domain/keylog.ts'
import { decodeRecord, encodeRecord, recordId, type Value } from './record.ts'
import { readPublicKey, verifySignature, XPSCAPES_APPLICATIONS } from '../../identity/_domain/sshsig.ts'
import { policyProblem } from './policy.ts'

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
  /**
   * The version of the ownership policy that the release is under: 2 or more. Absent under the genesis policy
   * (version 1). A reader refuses a release under an older version than the policy that it holds.
   */
  policyVersion?: number
  /**
   * `stmt1:` and the ID of the rotation record that started `policyVersion`. The first release under a new policy
   * version names it. Allowed only with `policyVersion`.
   */
  policyRotation?: string
  /** `tree1:` and the digest of the source tree of the commit. */
  sourceTree?: string
  /** Optional conflict/fast-forward resolution naming BOTH competing release IDs. */
  resolves?: readonly [string, string]
  /** Each owner who signs, with the head of their key log at the time. */
  signers: { person: string; keylog: string }[]
}

/** An ownership policy and its ID. `PolicyContent` of [[policy.ts]] gives the meaning of each optional field. */
export type OwnerPolicy = {
  id: string
  version?: number
  chain?: string
  owners: readonly string[]
  threshold: number
  /** Key types that each approving owner must also sign with, as a post-quantum suite. */
  requiredSuites?: readonly string[]
  requireAttested?: boolean
  requireSourceTree?: boolean
  forbidGuardians?: boolean
}

/** One signature of one owner: an SSHSIG of the release bytes made by a device key of the owner. */
export type ReleaseSignature = { person: string; key: string; signature: string }

export type ReleaseCheck = {
  status: 'verified' | 'invalid' | 'cannot-verify'
  reason?: string
  id?: string
  manifest?: string
  /**
   * Compared with the last release that this reader accepted for the branch. A reader accepts `same`, `next` and
   * `resolved`. It refuses `jump`, `fork`, `rollback` and `conflict`. With no checkpoint the answer is `unknown`.
   */
  freshness: 'unknown' | 'same' | 'next' | 'resolved' | 'jump' | 'fork' | 'rollback' | 'conflict'
}

export function encodeRelease(release: Release): Uint8Array {
  return encodeRecord(release as unknown as Value)
}

const KEYLOG_ID = /^keylog1:[0-9a-f]{64}$/
const STATEMENT_ID = /^stmt1:[0-9a-f]{64}$/
const TREE_ID = /^tree1:[0-9a-f]{64}$/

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
  const expectedKeys =
    10 +
    (r.policyVersion !== undefined ? 1 : 0) +
    (r.policyRotation !== undefined ? 1 : 0) +
    (r.sourceTree !== undefined ? 1 : 0) +
    (r.resolves !== undefined ? 1 : 0)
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
    (r.policyVersion !== undefined && (!Number.isSafeInteger(r.policyVersion) || r.policyVersion < 2)) ||
    (r.policyRotation !== undefined &&
      (r.policyVersion === undefined ||
        typeof r.policyRotation !== 'string' ||
        !STATEMENT_ID.test(r.policyRotation))) ||
    (r.sourceTree !== undefined && (typeof r.sourceTree !== 'string' || !TREE_ID.test(r.sourceTree))) ||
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

/** `chainAfter` reads no more items than this. */
const MAX_LATER = 65_536

/**
 * The IDs of the releases of `later` that provably follow the release `id` in its chain.
 *
 * `later` holds the bytes of the releases after this one, in order: the next one first. Each release names the ID
 * of the release before it, and an ID is a hash of the bytes. So the ID of a later release commits to each release
 * before it, and the proof needs no signature. The walk stops at the first item that does not continue the chain.
 */
export async function chainAfter(
  id: string,
  release: { project: string; branch: string; sequence: number },
  later: readonly Uint8Array[],
): Promise<ReadonlySet<string>> {
  const after = new Set<string>()
  try {
    let before = id
    let sequence = release.sequence
    const count = Math.min(later.length, MAX_LATER)
    for (let i = 0; i < count; i++) {
      const bytes = later[i]
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_RELEASE_BYTES) break
      const next = decodeRelease(bytes)
      if (
        next.previous !== before ||
        next.sequence !== sequence + 1 ||
        next.project !== release.project ||
        next.branch !== release.branch
      )
        break
      before = await recordId('stmt1', bytes)
      sequence = next.sequence
      after.add(before)
    }
  } catch {
    // A record that does not decode ends the chain. The IDs before it stay proven.
  }
  return after
}

export async function verifyRelease(
  bytes: Uint8Array,
  signatures: readonly ReleaseSignature[],
  options: {
    logs: ReadonlyMap<string, LogState>
    policy: OwnerPolicy
    /** The last release that this reader accepted for the branch. */
    checkpoint?: { id: string; sequence: number }
    /**
     * What the reader holds or asked for: the release must name this project, this branch, this package and this
     * source. A reader that found the release through a list of another party (a venue, a node) gives the
     * project and the branch that it asked for: the signatures alone do not say which project a release is of.
     */
    expected?: {
      project?: string
      branch?: string
      manifest?: string
      commit?: { algorithm: 'sha1' | 'sha256'; id: string }
      sourceTree?: string
    }
    /**
     * The bytes of the releases that follow this one in its chain, in order, as far as the reader holds them. A
     * device removal that keeps one of them also keeps this release. They can only keep a release that a removed
     * device signed: they never make a release valid in another way.
     */
    later?: readonly Uint8Array[]
  },
): Promise<ReleaseCheck> {
  if (bytes.byteLength > MAX_RELEASE_BYTES)
    return { status: 'invalid', reason: 'The release record is too large.', freshness: 'unknown' }
  const id = await recordId('stmt1', bytes)
  const required = options.policy.requiredSuites ?? []
  // The ID is no field of the content. A field with the value undefined counts as absent.
  if (policyProblem({ ...options.policy, id: undefined }) !== undefined)
    return { status: 'invalid', reason: 'The ownership policy is not valid.', id, freshness: 'unknown' }
  // A checkpoint comes from a file of the reader. With a sequence that is no whole number, each comparison of
  // sequences is false, and a release at any sequence would count as the next one.
  const point = options.checkpoint
  if (
    point !== undefined &&
    (point === null ||
      typeof point !== 'object' ||
      typeof point.id !== 'string' ||
      !Number.isSafeInteger(point.sequence) ||
      point.sequence < 0)
  )
    return { status: 'invalid', reason: 'The checkpoint of the reader is not valid.', id, freshness: 'unknown' }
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
    if (release.sequence > cp.sequence + 1) return 'jump'
    if (release.previous === cp.id) return 'next'
    // The release follows another release at the sequence of the checkpoint. It ends the conflict only when it
    // names both that release and the checkpoint.
    const resolves = release.resolves
    return resolves && resolves.includes(cp.id) && resolves.includes(release.previous!) ? 'resolved' : 'fork'
  })()
  const base = { id, manifest: release.manifest, freshness }
  if (options.expected?.project !== undefined && release.project !== options.expected.project)
    return { status: 'invalid', reason: 'The release is of another project.', ...base }
  if (options.expected?.branch !== undefined && release.branch !== options.expected.branch)
    return { status: 'invalid', reason: 'The release is of another branch.', ...base }
  if (options.expected?.manifest !== undefined && release.manifest !== options.expected.manifest)
    return { status: 'invalid', reason: 'The release names another package.', ...base }
  const commit = options.expected?.commit
  if (commit && (release.commit.algorithm !== commit.algorithm || release.commit.id !== commit.id))
    return { status: 'invalid', reason: 'The release names another source commit.', ...base }
  if (options.expected?.sourceTree !== undefined && release.sourceTree !== options.expected.sourceTree)
    return { status: 'invalid', reason: 'The release names another source tree.', ...base }
  // This rule needs no policy, so it comes before the check of the version: a forged newer version cannot make it
  // `cannot-verify`. It is for a release at the next sequence or below. A reader that is two or more releases
  // behind gets `jump`: the release can be good, and the reader must walk the releases between first.
  if (
    release.resolves &&
    options.checkpoint &&
    release.sequence <= options.checkpoint.sequence + 1 &&
    !release.resolves.includes(options.checkpoint.id)
  )
    return {
      status: 'invalid',
      reason: 'A conflict resolution must name the last accepted checkpoint alongside the competing tip.',
      ...base,
      freshness: 'conflict',
    }
  // The genesis policy is version 1 and has no version field.
  const releaseVersion = release.policyVersion ?? 1
  const policyVersion = options.policy.version ?? 1
  // No approval: the reader must get the rotation records to the newer policy first.
  if (releaseVersion > policyVersion)
    return {
      status: 'cannot-verify',
      reason: 'The release is under a newer version of the ownership policy than this reader holds.',
      ...base,
    }
  if (releaseVersion < policyVersion)
    return {
      status: 'invalid',
      reason: 'The release rolls back the ownership policy version.',
      ...base,
      freshness: 'rollback',
    }
  if (release.policy !== options.policy.id)
    return { status: 'invalid', reason: 'The release claims another ownership policy.', ...base }
  if (options.policy.requireSourceTree === true && release.sourceTree === undefined)
    return {
      status: 'invalid',
      reason: 'The ownership policy needs a digest of the source tree, and the release has none.',
      ...base,
    }
  /** The owners who approved the release. `covers`: see `signerAt`. */
  const count = (covers?: (retained: string) => boolean): Set<string> => {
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
            g.person === person &&
            g.key.startsWith(suite + ' ') &&
            signerAt(log, keylog, g.key, id, covers).status === 'valid',
        ),
      )
      if (complete) approved.add(person)
    }
    return approved
  }
  let approved = count()
  // The releases after this one are read only when they can change the answer: when the count is too low with
  // the rule of each kept ID alone. So a long list costs nothing for a release that needs no kept chain.
  if (approved.size < options.policy.threshold && options.later !== undefined) {
    const after = await chainAfter(id, release, options.later)
    if (after.size) approved = count((retained) => after.has(retained))
  }
  if (approved.size >= options.policy.threshold) {
    // This reader cannot check an attestation yet, so such a policy never gives `verified`.
    if (options.policy.requireAttested === true)
      return { status: 'cannot-verify', reason: 'This reader cannot check that the keys are attested.', ...base }
    return { status: 'verified', ...base }
  }
  if (unknown) return { status: 'cannot-verify', reason: unknown, ...base }
  return { status: 'invalid', reason: `${approved.size} of ${options.policy.threshold} owners approved it.`, ...base }
}
