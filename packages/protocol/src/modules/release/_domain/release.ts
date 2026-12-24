import {
  hasGuardianHistory,
  isDeviceAttested,
  keyLine,
  signerAt,
  type LogState,
} from '../../identity/_domain/keylog.ts'
import { decodeRecord, encodeRecord, recordId, type Value } from './record.ts'
import { readPublicKey, verifySignature, XPSCAPES_APPLICATION } from '../../identity/_domain/sshsig.ts'
import { policyId, policyProblem } from './policy.ts'
import {
  decodeRotation,
  MAX_CHANGES,
  MAX_RECORDS,
  MAX_ROTATION_BYTES,
  checkpointForm,
  staleCheckpoint,
  type Candidate,
  type Checkpoint,
  type Need,
  type Step,
} from './rotation.ts'
import { sharedKeys, sharedText } from './shared.ts'
import { TREE_ID } from './tree.ts'

/**
 * A release: the version of a Scape that its owners approved. It names an exact manifest of files by its digest.
 * The Git commit is a pointer to find the source, never the thing that is trusted.
 *
 * A release is valid when enough distinct owners signed it under the policy of its version on the walk of the
 * reader (`followPolicy` of [[rotation.ts]]: the steps from the first policy). Two devices of one person are one
 * owner. One device key is one person: a key with good signatures for two complete owners counts for none of them.
 * An agent key is no device, so it can never approve.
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
/**
 * A release has at most this number of signatures: each one costs a signature check (row 1). A policy has at most
 * 16 owners (`MAX_POLICY_OWNERS`), each with a few devices, so 64 is enough. The proof readers use the same number.
 */
export const MAX_RELEASE_SIGNATURES = 64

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
  /** The persons who sign the heads of the scopes of this root place, and how many of them must sign. */
  headSigners?: { readonly owners: readonly string[]; readonly threshold: number }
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
  /** With `verified`: the policy of the step of the release, and the change of owners that made it. */
  policy?: OwnerPolicy
  rotation?: string | null
  /**
   * With `verified`: what the person must see (row 16 of `verifyRelease`, docs/packages/protocol/policy-change.md).
   * With each answer of row 15 or later: the sentence of each device key that counts for none (one device key, one
   * person).
   */
  warnings?: string[]
  /** What the reader must get before it can give an answer, or before it trusts a `verified` answer (row 16). */
  need?: Need[]
}

/**
 * The steps of a walk over no records: the first policy alone. A reader that holds no change of owners gives
 * these steps to `verifyRelease`.
 */
export function firstSteps(policy: OwnerPolicy): Step[] {
  return [{ version: 1, policy, rotation: null, cut: null, warnings: [] }]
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

/** A release record is larger than `MAX_RELEASE_BYTES`. */
export const RELEASE_SIZE_TEXT = 'The release record is too large.'
/** The record does not have the fields of a release. */
export const RELEASE_FORM_TEXT = 'The record does not have the fields of a release.'
/** The signers of a release name one person two times. */
export const RELEASE_SIGNER_TWICE_TEXT = 'The release names one signer twice.'

/**
 * The one form check of the bytes of a release record (row 5 of `verifyRelease`; the size is row 1). It throws the
 * text of the refusal: the text of the canonical record form for bytes that are no canonical record, else
 * `RELEASE_FORM_TEXT` or `RELEASE_SIGNER_TWICE_TEXT`. Every reader of a release uses it, so each gives the same text.
 */
export function decodeRelease(bytes: Uint8Array): Release {
  const r = decodeRecord(bytes) as unknown as Release
  // A record can hold null or a single value. Each such record is no release, and gets the text of the form.
  if (typeof r !== 'object' || r === null || Array.isArray(r)) throw new Error(RELEASE_FORM_TEXT)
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
    throw new Error(RELEASE_FORM_TEXT)
  // One person, one declared head. Work: one set of the signers (the record is at most MAX_RELEASE_BYTES).
  if (new Set(r.signers.map((s) => s.person)).size !== r.signers.length) throw new Error(RELEASE_SIGNER_TWICE_TEXT)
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

const STEPS_FORM = 'The steps of the walk are not a walk from the first policy.'

/**
 * The form of the steps that `followPolicy` gives: step `i` has version `i + 1`; the first step has no change and
 * no cut; each later step names its own change, a cut in the form of a change record (no release before it if and
 * only if it starts at release 0) that does not start before the cut of the step before it (step 4.3 of the walk), and
 * a policy of its version on the chain of the first policy. At most MAX_CHANGES + 1 steps. The policies are checked
 * apart (row 1).
 */
function walkForm(steps: readonly Step[]): boolean {
  const first = steps[0]?.policy.id
  const changes = new Set<string>()
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!
    if (step.version !== i + 1 || !Array.isArray(step.warnings)) return false
    if (!step.warnings.every((w) => typeof w === 'string')) return false
    if (i === 0) {
      if (step.rotation !== null || step.cut !== null) return false
      continue
    }
    const cut = step.cut
    if (
      typeof step.rotation !== 'string' ||
      !STATEMENT_ID.test(step.rotation) ||
      step.policy.version !== i + 1 ||
      typeof cut !== 'object' ||
      cut === null ||
      !Number.isSafeInteger(cut.from) ||
      cut.from < 0 ||
      (cut.effectiveAfter !== null &&
        (typeof cut.effectiveAfter !== 'string' || !STATEMENT_ID.test(cut.effectiveAfter))) ||
      (cut.effectiveAfter === null) !== (cut.from === 0) ||
      step.policy.chain !== first ||
      changes.has(step.rotation)
    )
      return false
    changes.add(step.rotation)
    // The cut of the step before it: the first step counts as { effectiveAfter: null, from: 0 }.
    const before = steps[i - 1]!.cut ?? { effectiveAfter: null, from: 0 }
    if (cut.from < before.from || (cut.from === before.from && cut.effectiveAfter !== before.effectiveAfter))
      return false
  }
  return true
}

/**
 * The follow warning of the walk (policy-change.md): the rivals of one version and the pick. Each other warning gives
 * undefined.
 */
const FOLLOW =
  /^[0-9]+ changes of owners have version [0-9]+: ((?:stmt1:[0-9a-f]{64}, )*stmt1:[0-9a-f]{64})\. You follow (stmt1:[0-9a-f]{64}) because (you chose it|your trust file chooses it)\.$/

function followOf(warning: string): { rivals: string[]; pick: string; because: string } | undefined {
  const match = FOLLOW.exec(warning)
  return match ? { rivals: match[1]!.split(', '), pick: match[2]!, because: match[3]! } : undefined
}

/**
 * Rows 11b and 14 with a pick: the rival of a step of `steps` whose next policy the release claims. It reads only
 * the held records whose ID is a rival of a follow warning, so junk costs one hash each (at most MAX_RECORDS).
 */
async function rivalText(
  steps: readonly Step[],
  claimed: string,
  records: readonly Uint8Array[] | undefined,
): Promise<string | undefined> {
  if (!Array.isArray(records) || records.length > MAX_RECORDS) return undefined
  const picks = steps.flatMap((step) =>
    step.warnings.flatMap((w) => {
      const follow = followOf(w)
      return follow ? [{ version: step.version, ...follow }] : []
    }),
  )
  if (!picks.length) return undefined
  for (const bytes of records) {
    // A record above the size limit is no change: skip it before the hash.
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_ROTATION_BYTES) continue
    const id = await recordId('stmt1', bytes)
    const pick = picks.find((p) => p.rivals.includes(id) && p.pick !== id)
    if (!pick) continue
    let next
    try {
      const change = decodeRotation(bytes)
      if (change.version !== pick.version) continue
      next = change.next
    } catch {
      // A rival resolve, or junk: it has no next policy.
      continue
    }
    if ((await policyId(next)) === claimed)
      return `This release is under the change ${id}. You follow ${pick.pick} because ${pick.because}. Run xpscapes owners status.`
  }
  return undefined
}

/**
 * Row 11b: the step `T` has a follow warning, and the release names in `policyRotation` a rival of that version
 * that is not the pick, or claims as `policy` the next policy of such a rival. It reads a record only for the
 * second case (see `rivalText`).
 */
async function chosenRival(
  T: Step,
  release: Release,
  records: readonly Uint8Array[] | undefined,
): Promise<string | undefined> {
  const named = release.policyRotation
  if (named !== undefined)
    for (const warning of T.warnings) {
      const follow = followOf(warning)
      if (follow && follow.rivals.includes(named) && follow.pick !== named)
        return `This release is under the change ${named}. You follow ${follow.pick} because ${follow.because}. Run xpscapes owners status.`
    }
  // Two rivals can make the same next policy: a release that claims the policy of `T` is under the pick.
  if (release.policy === T.policy.id) return undefined
  return rivalText([T], release.policy, records)
}

/**
 * Checks a release against the walk of the reader (policy-change.md, `verifyRelease`). The rows of the table, in order:
 *
 * 1. size, the policy of each step, the form of the checkpoint; 2. the steps start at the first policy; 3-4. the
 * signatures over the raw bytes; 5. the record, its freshness and what the reader expects; 6-7. the checkpoint on
 * the walk; 8-9. the version of the release; 10-13. the cut of its step `T` (11b: a rival that the person did not
 * choose); 14. its policy; 15. the count under
 * `T`; 16. the answer with the warnings of the walk.
 */
export async function verifyRelease(
  bytes: Uint8Array,
  signatures: readonly ReleaseSignature[],
  options: {
    logs: ReadonlyMap<string, LogState>
    /** The steps of the walk (`followPolicy`). `steps[0]` is the first policy. See also `firstSteps`. */
    steps: readonly Step[]
    /**
     * The last release that this reader accepted for the branch, and the change of owners of its policy. Null and
     * no field both mean: no checkpoint.
     */
    checkpoint?: Checkpoint | null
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
    /** The `pending` needs of the walk. Rows 4, 8 and 16 add them to the need of the answer. */
    pending?: readonly Need[]
    /** The `candidates` of the walk: changes of the next version that the reader cannot verify yet (row 16). */
    candidates?: readonly Candidate[]
    /** The records that the walk read. Row 14 reads them only for its text when the person chose a rival. */
    records?: readonly Uint8Array[]
    /**
     * Gets the count of row 15, after the rule one device key, one person and with the releases in `later`.
     * `owners`: the owners that it counted, in the order of the policy of `T`. `keys`: the items that take part in
     * that rule (a person and a key line): each good item of a complete owner, and each good signature of a named
     * owner whose key log or named head this reader does not have. The count reads `later` only when it can change
     * the answer (below the threshold, or a key with signatures for two named owners): a tool that lists who
     * approved sets the threshold of each step to its number of owners. A check that stops before row 15 does not
     * call it. It does not change the answer.
     */
    counted?: (count: {
      owners: readonly string[]
      keys: readonly { readonly person: string; readonly key: string }[]
    }) => void
  },
): Promise<ReleaseCheck> {
  // Row 1.
  if (bytes.byteLength > MAX_RELEASE_BYTES)
    return { status: 'invalid', reason: RELEASE_SIZE_TEXT, freshness: 'unknown' }
  if (!Array.isArray(signatures) || signatures.length > MAX_RELEASE_SIGNATURES)
    return { status: 'invalid', reason: 'The release has too many signatures.', freshness: 'unknown' }
  const id = await recordId('stmt1', bytes)
  const steps: readonly Step[] = Array.isArray(options.steps) ? options.steps : []
  // A walk has at most one step for each change, and one for the first policy.
  if (steps.length > MAX_CHANGES + 1) return { status: 'invalid', reason: STEPS_FORM, id, freshness: 'unknown' }
  for (const step of steps)
    if (
      typeof step !== 'object' ||
      step === null ||
      // The ID is no field of the content. A field with the value undefined counts as absent.
      policyProblem({ ...step.policy, id: undefined }) !== undefined
    )
      return { status: 'invalid', reason: 'The ownership policy is not valid.', id, freshness: 'unknown' }
  // A checkpoint comes from a file of the reader. With a sequence that is no whole number, each comparison of
  // sequences is false, and a release at any sequence would count as the next one. The walk uses the same form
  // (`checkpointForm`): a checkpoint with a segment (or with no key `segment`) belongs to a scope. A checkpoint
  // that is null and one that is not given both mean: no checkpoint.
  const point = options.checkpoint ?? undefined
  if (point !== undefined && !checkpointForm(point))
    return { status: 'invalid', reason: 'The checkpoint of the reader is not valid.', id, freshness: 'unknown' }
  // Row 2.
  if (!steps.length || steps[0]!.policy.version !== undefined)
    return {
      status: 'invalid',
      reason: 'The steps of the walk must start at the first policy.',
      id,
      freshness: 'unknown',
    }
  // Row 2: a later step that is not in the form that `followPolicy` gives. A caller error is invalid, never a crash.
  if (!walkForm(steps)) return { status: 'invalid', reason: STEPS_FORM, id, freshness: 'unknown' }
  const top = steps.at(-1)!.version
  const pending = Array.isArray(options.pending) ? options.pending : []
  /** Rows 4 and 8: the reader needs the change to the next version. */
  const newer = (version: number): Omit<ReleaseCheck, 'freshness'> & { status: 'cannot-verify' } => ({
    status: 'cannot-verify',
    reason:
      `The release is under version ${version} of the ownership policy. This reader knows the owners only up to ` +
      `version ${top}. It needs the change of owners to version ${top + 1}, with the key logs that approve it.`,
    id,
    need: [{ kind: 'change', version: top + 1 }, ...pending],
  })
  // Row 3. An owner of any step: a release under a later step is signed by its owners, maybe all new.
  const owners = new Set(steps.flatMap((step) => step.policy.owners))
  // Verify before parse: check each signature over the raw bytes, with a key that is a device of the person.
  // `key`: the key line (`keyLine`), the form in which the rule one device key, one person compares keys.
  const good: { person: string; key: string }[] = []
  // The good signatures of an owner whose key log, or whose copy with the key, this reader does not have. They
  // never count, but a reader with that log can see a shared key in them (one device key, one person, see `count`).
  const loose: { person: string; key: string }[] = []
  /** Checks a signature of an owner with the key that it names alone. At most one check for each signature. */
  const looseCheck = async (s: ReleaseSignature) => {
    try {
      const key = keyLine(s.key)
      if (key !== s.key) return
      const result = await verifySignature(s.signature, bytes, {
        namespace: RELEASE_NAMESPACE,
        key: readPublicKey(key).blob,
        application: XPSCAPES_APPLICATION,
        present: true,
        verified: true,
      })
      if (result.status === 'valid') loose.push({ person: s.person, key })
    } catch {
      // Not a key: no signature.
    }
  }
  let unknown: string | undefined
  // One reason of `cannot-verify` for each set of reasons: the first in the order of the code units of the texts. So
  // the answer does not depend on the order of the signatures or of the signers.
  const note = (reason: string) => {
    if (unknown === undefined || reason < unknown) unknown = reason
  }
  // A signature that names an owner, from a key that the reader's copy of the key log of that owner does not hold.
  let newKey = false
  // A signature that names a person whose key log the reader does not hold (row 4).
  let stranger = false
  for (const s of signatures) {
    const log = options.logs.get(s.person)
    if (!log) {
      stranger = true
      // Only the key log of an owner can change the answer. A signature of anyone else counts for nothing.
      if (owners.has(s.person)) {
        note('The reader does not have the key log of an owner.')
        await looseCheck(s)
      }
      continue
    }
    let key: string
    try {
      key = keyLine(s.key)
    } catch {
      continue
    }
    if (key !== s.key) continue
    if (!log.entries.some((e) => e.entry.devices.includes(key))) {
      if (owners.has(s.person)) {
        newKey = true
        await looseCheck(s)
      }
      continue
    }
    const policy = {
      namespace: RELEASE_NAMESPACE,
      key: readPublicKey(key).blob,
      application: XPSCAPES_APPLICATION,
      present: true,
      verified: true,
    }
    const result = await verifySignature(s.signature, bytes, policy)
    if (result.status === 'valid') good.push({ person: s.person, key })
    if (result.status === 'unsupported') note(result.reason)
  }
  // Row 4.
  if (!good.length) {
    // The record is not read, so the head that it names is not known here. An owner who changed their keys signs
    // with a key that an older copy of their key log does not hold: such a reader has no answer yet.
    const reason =
      unknown ??
      (newKey ? "A signature is of a key that the reader's copy of the key log of an owner does not have." : undefined)
    if (reason) return { status: 'cannot-verify', reason, id, freshness: 'unknown' }
    // The one read before a good signature: it never verifies, it only chooses between invalid and cannot-verify.
    // A new owner of a change that the reader does not hold yet is a person with no log here (rule 8). Limit: a
    // stranger can also forge a high version this way, and gets cannot-verify with a need that never comes.
    if (stranger) {
      let version = 1
      try {
        version = decodeRelease(bytes).policyVersion ?? 1
      } catch {
        // Not a release: invalid.
      }
      if (version > top) return { ...newer(version), freshness: 'unknown' }
    }
    return {
      status: 'invalid',
      reason: 'No signature of a device of a known person is good.',
      id,
      freshness: 'unknown',
    }
  }
  // Row 5.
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
    const cp = point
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
  if (release.resolves && point && release.sequence <= point.sequence + 1 && !release.resolves.includes(point.id))
    return {
      status: 'invalid',
      reason: 'A conflict resolution must name the last accepted checkpoint alongside the competing tip.',
      ...base,
      freshness: 'conflict',
    }
  // Row 6: the step of the last accepted release. The walk answers first when that change is not on it (step 5
  // of the walk), so here it is a caller error: the reader gives the changes of owners from the first policy.
  let c = 0
  if (point) {
    c = steps.findIndex((step) => step.rotation === point.rotation)
    if (c < 0)
      return {
        status: 'cannot-verify',
        reason:
          'The change of owners of the last accepted release is not on the chain that you hold. Give the changes ' +
          'of owners from the first policy.',
        ...base,
        need: [{ kind: 'record', id: point.rotation! }],
      }
    // Row 7: the reader accepted a release at or after the cut of the next step, under the policy before.
    const stale = staleCheckpoint(steps, point)
    if (stale) return { status: 'invalid', reason: stale.reason, ...base, freshness: 'conflict' }
  }
  // The genesis policy is version 1 and has no version field.
  const version = release.policyVersion ?? 1
  // Row 8: no approval. The reader must get the change to the next version first.
  if (version > top) return { ...newer(version), ...base }
  // Row 9.
  if (version < steps[c]!.version)
    return {
      status: 'invalid',
      reason: 'The release rolls back the ownership policy version.',
      ...base,
      freshness: 'rollback',
    }
  const t = version - 1
  const T = steps[t]!
  // Row 10: a release under the policy before, at or after the cut of the next step. Also at first contact.
  const after = steps[t + 1]
  if (after && release.sequence >= after.cut!.from)
    return {
      status: 'invalid',
      reason: `The owners changed the ownership policy at release ${after.cut!.from}. This release is under the policy before.`,
      ...base,
    }
  // Rows 11 to 13. Under the first step (no cut) a release cannot name a change: its record has no version.
  if (T.cut) {
    const { effectiveAfter, from } = T.cut
    if (release.sequence < from)
      return {
        status: 'invalid',
        reason: `The release is under version ${version}, but that version starts at release ${from}.`,
        ...base,
      }
    // Row 11b: the person chose another rival of this version, and the release is under a rival that they did
    // not choose. The text names their choice, so they see that it is the cause.
    const chosen = await chosenRival(T, release, options.records)
    if (chosen) return { status: 'invalid', reason: chosen, ...base }
    if (release.sequence === from) {
      if (release.policyRotation !== T.rotation)
        return {
          status: 'invalid',
          reason: `The first release under version ${version} must name the change of owners ${T.rotation}.`,
          ...base,
        }
      if (release.previous !== effectiveAfter)
        return {
          status: 'invalid',
          reason: `The first release under version ${version} must come right after release ${effectiveAfter}.`,
          ...base,
        }
    }
    if (release.policyRotation !== undefined && release.sequence > from)
      return {
        status: 'invalid',
        reason: 'Only the first release under a version names the change of owners.',
        ...base,
      }
  }
  // Row 14.
  if (release.policy !== T.policy.id)
    return {
      status: 'invalid',
      reason:
        (await rivalText(steps.slice(0, t + 1), release.policy, options.records)) ??
        'The release claims another ownership policy.',
      ...base,
    }
  // Row 15: as before, with the policy of the step T.
  const policy = T.policy
  const required = policy.requiredSuites ?? []
  if (policy.requireSourceTree === true && release.sourceTree === undefined)
    return {
      status: 'invalid',
      reason: 'The ownership policy needs a digest of the source tree, and the release has none.',
      ...base,
    }
  /**
   * The owners who approved the release, and the shared keys (one device key, one person). `covers`: see `signerAt`.
   *
   * An ELIGIBLE owner is an owner of the policy of `T` that `release.signers` names, whose key log and named head
   * the reader holds. Its good items are its good signatures with a key that is a device at the named head
   * (`signerAt`). It is COMPLETE with a good item for each suite of the head and of the policy. Each good item of
   * a complete owner takes part in the rule one device key, one person, also an item of a suite that the owner does
   * not need. A key with items for two or more complete owners counts for none of them. Then each owner counts only
   * with the items of the other keys. An owner who is not complete never takes part: its key counts for no other
   * owner here, so one key still counts for one person at most. Keys are compared as key lines: each key has one
   * line (`readPublicKey` refuses each other form). An owner whose key log or named head this reader does not have
   * can be complete for a reader that has it: its good signatures (`good` and `loose`) can share a key with a
   * complete owner. So they take part in that rule for the count, never for a sentence. Such a reader then never
   * verifies a release that a reader with the log refuses: it gives `cannot-verify` (`unknown` is set). Work:
   * (signers) x (signatures) calls of `signerAt`, then one pass for the shared keys.
   */
  const forbidGuardians = policy.forbidGuardians !== false
  const requireAttested = policy.requireAttested === true
  const count = (covers?: (retained: string) => boolean) => {
    type Item = (typeof good)[number]
    const complete: { person: string; items: Item[]; suites: string[]; log: LogState }[] = []
    const doubt: { person: string; key: string }[] = []
    const unseen = (person: string) => {
      for (const g of [...good, ...loose]) if (g.person === person) doubt.push(g)
    }
    let guardianDisqualified = false
    let unrecognizedAttestation = false
    for (const { person, keylog } of release.signers) {
      if (!policy.owners.includes(person)) continue
      const log = options.logs.get(person)
      if (!log) {
        note('The reader does not have the key log of an owner.')
        unseen(person)
        continue
      }
      if (forbidGuardians && hasGuardianHistory(log)) {
        guardianDisqualified = true
        continue
      }
      const head = log.entries.find((e) => e.id === keylog)
      if (!head) {
        note('The reader does not have the head of the key log that the release names.')
        unseen(person)
        continue
      }
      const items = good.filter(
        (g) => g.person === person && signerAt(log, keylog, g.key, id, covers).status === 'valid',
      )
      // One good signature for each suite that the head or the policy requires, each from a device of that type
      // that is a device at the head that the release names.
      const suites = [...new Set([...head.entry.suites, ...required])]
      if (suites.every((suite) => items.some((g) => g.key.startsWith(suite + ' '))))
        complete.push({ person, items, suites, log })
    }
    const sure = complete.flatMap((owner) => owner.items.map((g) => ({ person: g.person, key: g.key })))
    const shared = sharedKeys(sure)
    const lost = sharedKeys([...sure, ...doubt])
    const approved = new Set<string>()
    for (const { person, items, suites, log } of complete) {
      const unshared = items.filter((g) => !lost.has(g.key))
      if (!suites.every((suite) => unshared.some((g) => g.key.startsWith(suite + ' ')))) continue
      if (requireAttested) {
        if (unshared.some((g) => isDeviceAttested(log, g.key))) {
          approved.add(person)
        } else if (unshared.some((g) => log.unrecognizedAttestations?.has(g.key) === true)) {
          unrecognizedAttestation = true
        }
      } else {
        approved.add(person)
      }
    }
    return { approved, shared, guardianDisqualified, unrecognizedAttestation, taking: [...sure, ...doubt] }
  }
  let { approved, shared, guardianDisqualified, unrecognizedAttestation, taking } = count()
  // The releases after this one are read only when they can change the answer: when the count is too low with
  // the rule of each kept ID alone, or when a good key has signatures for two or more named owners. A kept chain
  // can make a second owner complete who shares a key with the first, and the rule one device key, one person then
  // removes both. With no shared key a long list costs nothing for a release that needs no kept chain.
  const named = new Set(release.signers.map((s) => s.person).filter((p) => policy.owners.includes(p)))
  const maybeShared = sharedKeys(good.filter((g) => named.has(g.person))).size > 0
  if ((approved.size < policy.threshold || maybeShared) && options.later !== undefined) {
    const chain = await chainAfter(id, release, options.later)
    if (chain.size)
      ({ approved, shared, guardianDisqualified, unrecognizedAttestation, taking } = count((retained) =>
        chain.has(retained),
      ))
  }
  options.counted?.({ owners: policy.owners.filter((owner) => approved.has(owner)), keys: taking })
  // One device key, one person: a sentence for each shared key. They are warnings of each answer from here on.
  const sharing = await sharedText(shared, 'owners')
  const lead = (reason: string) => [...sharing, reason].join(' ')
  if (approved.size < policy.threshold) {
    const counted = sharing.length ? { warnings: sharing } : {}
    if (unrecognizedAttestation) {
      return {
        status: 'cannot-verify',
        reason: lead('This reader does not recognize the hardware attestation root of a required owner key.'),
        ...base,
        ...counted,
      }
    }
    if (guardianDisqualified) {
      const eligible = policy.owners.filter((owner) => {
        const log = options.logs.get(owner)
        return !log || !hasGuardianHistory(log)
      }).length
      if (eligible < policy.threshold) {
        return {
          status: 'invalid',
          reason: lead(
            `Only ${eligible} of ${policy.threshold} required owners are eligible because the policy forbids guardians.`,
          ),
          ...base,
          ...counted,
        }
      }
    }
    if (unknown) return { status: 'cannot-verify', reason: lead(unknown), ...base, ...counted }
    return {
      status: 'invalid',
      reason: lead(`${approved.size} of ${policy.threshold} owners approved it.`),
      ...base,
      ...counted,
    }
  }
  // Row 16: the warnings of the steps after the checkpoint up to T, then the follow warning of each step up to T,
  // so that a chosen path shows at each check, then the sentence of each shared key.
  const warnings = [
    ...steps.slice(c + 1, t + 1).flatMap((step) => step.warnings.filter((w) => !followOf(w))),
    ...steps.slice(0, t + 1).flatMap((step) => step.warnings.filter((w) => followOf(w))),
    ...sharing,
  ]
  const verified = { status: 'verified' as const, ...base, policy, rotation: T.rotation, warnings }
  // A change of the next version that the reader cannot verify yet may start at or before this release. It does
  // not refuse: junk must not stop honest releases. Work: each candidate once (the walk gives at most 64).
  const candidates = Array.isArray(options.candidates) ? options.candidates : []
  if (
    candidates.some((k) => typeof k === 'object' && k !== null && k.version === top + 1 && k.from <= release.sequence)
  )
    return {
      ...verified,
      warnings: [
        ...warnings,
        'A change of owners may start at or before this release. Get the newest key logs of the owners before you trust it.',
      ],
      need: [...pending],
    }
  return verified
}
