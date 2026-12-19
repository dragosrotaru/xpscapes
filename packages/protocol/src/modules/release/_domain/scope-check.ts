/**
 * The check of a release under a scope (`verifyScoped`): a release of a role project, its signatures, the walk of
 * its scope (`followScope`) and what the reader holds. The guide: docs/packages/protocol/scope.md.
 *
 * The check runs these rows, in this order. The first row that answers ends the check.
 *
 * 1. The role of the project, then the place of the release: its project and branch are the scope.
 * 2. The answer of the walk, when it is not valid.
 * 3. With a checkpoint: the grant of the checkpoint. It opened a segment of the chain, or the answer says why not.
 * 4. With a checkpoint: the cuts above it. A cut of the root (the end of its segment), then each later cut of the
 *    delegate. A checkpoint that is not on the chain below a cut is stale: the answer gives the reset.
 * 5. The segment that covers the number of the release. A registry counts only in the open segment.
 * 6. A closed segment: the release is the cut or on the chain of releases that ends in it.
 * 7. The open segment: the walk did not end the chain.
 * 8. The open segment: the live checks (the end of the grant, the two alarms, the heads).
 * 9. The first release of a segment follows the release before the segment.
 * 10. The walk of owners of the delegate of the segment, inside the bounds of the grant. In a closed segment it ends
 *     at the step of the held cut release.
 * 11. Each later cut of the delegate: the release is on its chain.
 * 12. The release check of the plain reader (`verifyRelease`) with the steps of the delegate walk.
 * 13. The freshness against the checkpoint.
 *
 * A re-check of the accepted release (its ID is the ID of the checkpoint) of a software scope skips only rows 7
 * and 8. A registry skips nothing.
 *
 * A walk through releases follows `previous` from one release down to a lower number, through the releases that
 * the reader holds. It goes at most 1,024 numbers down (`SCOPE_LIMITS.later`), and the test of the distance comes
 * first. A release that the reader does not hold gives a need. Bytes that the reader holds and that are not the
 * release of this place with the number that the walk expects can never be used: no need, no reset. The end of a
 * walk is a link like every other: held bytes at the ID where it arrives must be that release. With no bytes there,
 * the equal ID is the proof. A cut whose held bytes are not the release of this place with the number of the cut is
 * never the reset of a checkpoint. A reset names the segment that covers its number and the step of the bounded walk
 * of the delegate of that segment at that number; when that walk is not valid, the answer is its answer, with no
 * reset.
 *
 * All functions here are pure: no clock, no I/O. The time `now` comes in as an argument.
 */
import { compareUtf8 } from '../../canonical/_domain/canonical.ts'
import type { LogState } from '../../identity/_domain/keylog.ts'
import { recordId } from './record.ts'
import {
  decodeRelease,
  MAX_RELEASE_BYTES,
  RELEASE_FORM_TEXT,
  RELEASE_SIGNER_TWICE_TEXT,
  RELEASE_SIZE_TEXT,
  verifyRelease,
  type OwnerPolicy,
  type Release,
  type ReleaseCheck,
  type ReleaseSignature,
} from './release.ts'
import { roleOf, type Role } from './role.ts'
import {
  approvedBy,
  checkRotation,
  decodeResolve,
  decodeRotation,
  followPolicy,
  slotOf,
  type Candidate,
  type PolicyResolve,
  type PolicyRotation,
  type Need as StepNeed,
  type Step,
  type Walk,
} from './rotation.ts'
import { countedSigners, coversScope, topHeadSigners, type HeadCount } from './scope-heads.ts'
import { needKey, SCOPE_LIMITS, scopeSlot, type Need, type RootRef, type ScopeGrant } from './scope-records.ts'
import {
  chainAllows,
  scopeApproval,
  scopeConflictText,
  type ScopeCode,
  type ScopeWalk,
  type ScopeWalkValid,
  type Segment,
  type WalkHead,
} from './scope-walk.ts'
import type { ScopeCheckpoint } from './scope.ts'

// ------------------------------------------------------------------ the types

/** What the reader held when a grant or a head ended: the D-EXPIRED and D-NO-HEAD answers carry it. */
export interface Expiry {
  role: Role
  project: string
  branch: string
  root: RootRef
  /** The end of the grant or of the newest ended head, as a time text; null when no such end is known. */
  expiredAt: string | null
  checkpoint: ScopeCheckpoint | null
}

/**
 * The answer of the check of a release under a scope. Plain data: no class, no map, no `Date`. Each time is a text
 * `YYYY-MM-DDTHH:MM:SSZ`. `reset` is absent when the answer has none, and null when the reset removes the
 * checkpoint.
 */
export type ScopeCheck =
  | {
      status: 'verified'
      freshness: 'unknown' | 'same' | 'next'
      /** The checkpoint to store when the person accepts the release. */
      checkpoint: ScopeCheckpoint
      /** The end of the use of the answer, or null (a software release with no live check). */
      usableUntil: string | null
      /** The policy of the step of the delegate walk under which the release verified. */
      policy: OwnerPolicy
      warnings: string[]
    }
  | { status: 'invalid'; code: ScopeCode; reason: string; reset?: ScopeCheckpoint | null }
  | {
      status: 'cannot-verify'
      code: ScopeCode
      reason: string
      need: Need[]
      reset?: ScopeCheckpoint | null
      expiry?: Expiry
    }
  | { status: 'conflict'; code: ScopeCode; reason: string; ids: string[] }

/** What the reader holds or asked for, as for the plain reader (`verifyRelease`). */
export type Expected = NonNullable<Parameters<typeof verifyRelease>[2]['expected']>

/** The options of the check. */
export interface ScopeCheckOptions {
  /** The last release that the reader accepted for this place, or null. */
  checkpoint: ScopeCheckpoint | null
  now: Date
  /**
   * The record bytes of the other releases that the reader holds, in any order. The check reads at most the first
   * 1,025 (`SCOPE_LIMITS.held`).
   */
  held: readonly Uint8Array[]
  /** The ordered chain of later releases for the rule of a kept release of the plain reader. */
  later: readonly Uint8Array[]
  expected?: Expected
}

// ------------------------------------------------------------------ the texts

const FETCH = 'xpscapes verify --fetch'
const LATER = SCOPE_LIMITS.later.toLocaleString('en-US')
const tail = (reset: ScopeCheckpoint | null) =>
  `Run xpscapes verify --reset to ${reset === null ? 'remove the checkpoint' : `go back to release ${reset.sequence}`}.`
const named = (id: string | null) => id ?? 'none'

/** The release is of another place than the scope. */
export const placeText = (releaseProject: string, releaseBranch: string, project: string, branch: string) =>
  `The release is for ${releaseProject} ${releaseBranch}, not for ${project} ${branch}.`

/** A change of the root left the scope out, and the release lies below the first segment. */
export const droppedOmitText = (change: string, project: string, branch: string, sequence: number) =>
  `The root owners changed the owners of the root in ${change} and did not keep the grants of ${project} ${branch} ` +
  `that cover release ${sequence}. Ask the root owners for a new grant.`
/** The grant of the checkpoint is a record of the scope that is not on the chain any more. */
export const droppedCheckpointText = (grant: string, reset: ScopeCheckpoint | null) =>
  `The grant ${grant} of your last accepted release is not on the chain of the root any more. A change of owners of ` +
  `the root or a resolve record did not keep it. ${tail(reset)}`
/** A change of the root ended the chain by its carry. */
export const droppedEndedText = (change: string, project: string, branch: string) =>
  `The change of owners ${change} of the root carries grants of ${project} ${branch} that do not follow the chain. ` +
  `No new release of ${project} ${branch} is valid. Ask the root owners for a change of owners of the root that ` +
  `leaves out ${project} ${branch}, and then a new grant.`

/** A registry release in a closed segment. */
export const endedText = (grant: string, project: string, branch: string, end: number) =>
  `The grant ${grant} of ${project} ${branch} ended at release ${end}. A registry counts only under the live grant. ` +
  `Get the newest registry: ${FETCH}.`

/** The checkpoint lies above or off the end of its segment. */
export const staleRootText = (
  grant: string,
  end: number,
  cut: string,
  accepted: number,
  checkpoint: string,
  reset: ScopeCheckpoint | null,
) =>
  `The root owners ended grant ${grant} at release ${end} (${cut}). You accepted release ${accepted} (${checkpoint}) ` +
  `under it, which is not that release or before it. ${tail(reset)}`
/** The segment of the checkpoint was ended with no kept release. */
export const staleNoneKeptText = (grant: string, accepted: number, checkpoint: string, reset: ScopeCheckpoint | null) =>
  `The root owners ended grant ${grant} and kept none of its releases. You accepted release ${accepted} ` +
  `(${checkpoint}) under it. ${tail(reset)}`
/** The checkpoint lies at or off a later cut of the delegate. */
export const staleDelegateText = (from: number, accepted: number, checkpoint: string, reset: ScopeCheckpoint | null) =>
  `The owners of the delegate changed the policy at release ${from}. You accepted release ${accepted} ` +
  `(${checkpoint}), which is not on the chain to that change. ${tail(reset)}`

/** The chain has no segment. */
export const noGrantText = (project: string, branch: string, root: RootRef) =>
  `This reader holds no grant of ${project} ${branch} under the root ${root.project} ${root.branch} ${root.chain}. ` +
  `Get it: ${FETCH}.`
/** The reader does not hold the grant of its checkpoint. */
export const checkpointGrantMissingText = (grant: string) =>
  `The grant ${grant} of your last accepted release is not on the chain that you hold. Get it: ${FETCH}.`
/** The grant of the checkpoint is short of approval, and newer key logs can complete it. */
export const checkpointGrantKeylogText = (grant: string, persons: readonly string[]) =>
  `The grant ${grant} of your last accepted release is not approved in the key logs that this reader holds. This ` +
  `reader needs a newer key log of ${persons.join(', ')}. Get them: ${FETCH}.`
/** The grant of the checkpoint is of a root version above the top of the reader. */
export const checkpointGrantAboveText = (grant: string) =>
  `The grant ${grant} of your last accepted release is under a change of owners of the root that this reader does ` +
  `not hold. Get it: ${FETCH}.`

/** The last segment was ended by a revoke, and the release lies after its end. */
export const notCoveredEndedText = (project: string, branch: string, end: number, cut: string | null) =>
  `The root owners ended the grant for ${project} ${branch} at release ${end} (${named(cut)}). No release after it ` +
  'is valid until they make a new grant.'
/** No segment covers the release. */
export const notCoveredText = (sequence: number, project: string, branch: string) =>
  `No grant of the root covers release ${sequence} of ${project} ${branch}. Ask the root owners for a grant.`

/** The release is not on the chain of the cut of a closed segment. */
export const offCutRootText = (sequence: number, cut: string, grant: string) =>
  `Release ${sequence} is not on the chain that ends in ${cut}, the last valid release of grant ${grant}.`
/** The release is not on the chain of a later cut of the delegate. */
export const offCutDelegateText = (sequence: number, cut: string) =>
  `Release ${sequence} is not on the chain that ends in ${cut}, where the owners of the delegate changed.`

/** The words of a cut: the cut of a grant, or (grant null) a cut of the delegate. */
const cutWords = (grant: string | null) =>
  grant === null ? 'where the owners of the delegate changed' : `the last valid release of grant ${grant}`
/** A release on the walk from a cut down to the release is missing. */
export const cutChainReleaseText = (
  sequence: number,
  cutNumber: number,
  project: string,
  branch: string,
  cut: string,
) =>
  `Get the releases from ${sequence + 1} to ${cutNumber} of ${project} ${branch}. They show if this release comes ` +
  `before ${cut}.`
/** A release on the walk from a cut down to the checkpoint is missing. */
export const cutChainCheckpointText = (
  accepted: number,
  cutNumber: number,
  project: string,
  branch: string,
  cut: string,
) =>
  `Get the releases from ${accepted + 1} to ${cutNumber} of ${project} ${branch}. They show if your last accepted ` +
  `release comes before ${cut}.`
/** The release lies more than 1,024 releases below a cut. `grant` null: a cut of the delegate. */
export const farReleaseText = (sequence: number, cut: string, grant: string | null, project: string, branch: string) =>
  `Release ${sequence} is more than ${LATER} releases before ${cut}, ${cutWords(grant)}. No reader can verify it. ` +
  `Use a newer release of ${project} ${branch}.`
/** The checkpoint lies more than 1,024 releases below a cut. `grant` null: a cut of the delegate. */
export const farCheckpointText = (
  accepted: number,
  cut: string,
  grant: string | null,
  project: string,
  branch: string,
) =>
  `Your last accepted release ${accepted} is more than ${LATER} releases before ${cut}, ${cutWords(grant)}. No ` +
  `reader can verify it. Move the folder of ${project} ${branch} aside and keep a copy. Then accept a release again.`
/** A release on the walk from the checkpoint down to a cut, for the reset, is missing. */
export const resetChainText = (cutNumber: number, accepted: number, project: string, branch: string) =>
  `Get the releases from ${cutNumber + 1} to ${accepted} of ${project} ${branch}.`
/** The release at the number of the checkpoint on the chain of a cut, for the reset, is missing. */
export const forkReleaseText = (accepted: number, id: string, project: string, branch: string) =>
  `Get release ${accepted} (${id}) of ${project} ${branch}. It shows the release to go back to.`

/** The live grant ends too far after the time of the computer. */
export const clockText = (grant: string, now: string) =>
  `The grant ${grant} ends more than 400 days after the time of this computer (${now}). The clock of this computer ` +
  'or of the root owner who wrote it is wrong. Check the clock of this computer, then ask the root owners.'
/** The live grant ended. */
export const expiredText = (project: string, branch: string, end: string) =>
  `The grant for ${project} ${branch} ended on ${end}. Get a newer grant from a node and verify it under the root ` +
  `that you pinned: ${FETCH}. Only the root owners can make one. This check accepts nothing.`

/** The root owners approved the next change of owners of the root, and the reader does not hold it. */
export const anchoredRootText = (id: string) =>
  `The root owners approved a change of owners of the root ${id} that this reader does not hold. It can end or ` +
  `change the grant. Get it: ${FETCH}.`
/** The root owners approved the next record of the chain, and the reader does not hold it. */
export const anchoredScopeText = (project: string, branch: string, id: string) =>
  `The root owners approved a record for ${project} ${branch} ${id} that this reader does not hold. It can end or ` +
  `change the grant. Get it: ${FETCH}.`

/** No head covers the scope. */
export const noHeadText = (project: string, branch: string) =>
  `This reader has no head for ${project} ${branch}. Get one: ${FETCH}.`
/** The newest covering head ended. */
export const endedHeadText = (project: string, branch: string, end: string) =>
  `There is no fresh head for ${project} ${branch}. The newest head that you hold ended on ${end}. This computer ` +
  `cannot know if the root owners ended the grant since then. Get a new head: ${FETCH}.`
/** A counted head ends too far after the time of the computer. */
export const futureHeadText = (now: string) =>
  `A head of the root ends more than 30 days after the time of this computer (${now}). The clock of this computer ` +
  'or of the head signer is wrong. Check the clock of this computer, then ask the head signer for a new head.'
/** The top step of the root names no head signers. */
export const noHeadSignersText = (change: string | null) =>
  `The change of owners ${named(change)} of the root names no head signers. No head can count. Ask the root owners ` +
  'for a change of owners of the root that names head signers.'
/** A head of the scope falls short, and the reader lacks the key logs of head signers who signed it. */
export const headLogsText = (project: string, branch: string, persons: readonly string[]) =>
  `A head for ${project} ${branch} names head signers whose key logs this reader does not have: ` +
  `${persons.join(', ')}. Get them: ${FETCH}.`
/** A head of the scope reaches its threshold only with owners of the delegate. */
export const delegateHeadText = (project: string, branch: string) =>
  `The head for ${project} ${branch} is signed only by an owner of its delegate. It does not count.`

/** What a head names, in the texts of a head that is not met. */
export type HeadNamed = 'root' | 'record' | 'delegate'
const headWhat: Record<HeadNamed, string> = {
  root: 'the change of owners of the root',
  record: 'the record of the grants',
  delegate: 'the change of owners of the delegate',
}
const headOn = (what: HeadNamed) => (what === 'record' ? 'chain' : 'walk')
/** A head names an ID that the reader does not have on its walk or its chain. */
export const headMissingText = (what: HeadNamed, id: string) =>
  `A head names ${headWhat[what]} ${id}. This reader does not have it on its ${headOn(what)}. Get it: ${FETCH}.`
/** A head names a record that newer key logs can approve. */
export const headKeylogText = (what: 'record' | 'delegate', id: string, persons: readonly string[]) =>
  `A head names ${headWhat[what]} ${id}. This reader needs a newer key log of ${persons.join(', ')}. Get them: ${FETCH}.`
/** A head names an ID that no fetch can put on the walk or the chain of the reader. */
export const headNoFetchText = (what: HeadNamed, id: string) =>
  `A head names ${id}, which no fetch can put on the ${headOn(what)} of this reader. Get a newer head: ${FETCH}.`
/** A head follows a rival change of owners of the root. */
export const headRootConflictText = (theirs: string, yours: string | null) =>
  `The head signer of the root follows the change of owners ${theirs}. You follow ${named(yours)}. Ask the root ` +
  'owners for a resolve record, or choose: xpscapes owners follow <id>.'

/** The first release of a segment does not follow the release before the segment. */
export const cutFollowText = (grant: string, after: string | null) =>
  `The first release under grant ${grant} must follow release ${named(after)}.`
/** A cut names a held release under another number. */
export const cutNumberText = (project: string, branch: string, id: string, stated: number, real: number) =>
  `The grants of ${project} ${branch} name release ${id} as number ${stated}, but that release has number ${real}. ` +
  'Tell the root owners. Only a change of owners of the root that carries the record before it can replace it.'
/**
 * A walk through releases meets held bytes that are not the release that it expects. `record` names `link` as
 * release `sequence`: a release that names it as its `previous`, or the grant, the revoke or the change of owners of
 * the delegate that names it as a cut. The same text for a cut and a fork.
 */
export const wrongLinkText = (record: string, link: string, sequence: number, project: string, branch: string) =>
  `The record ${record} names ${link} as release ${sequence} of ${project} ${branch}, but ${link} is not that ` +
  'release. Tell the root owners.'

/** The release is under a change of owners of the delegate outside the bounds of the grant. */
export const boundsText = (change: string, grant: string) =>
  `The release is under the change of owners ${change} of the delegate, which grant ${grant} does not allow.`
/** The walk of owners of the delegate gave no steps: its text after this prefix. */
export const delegateWalkText = (reason: string) => 'The delegate: ' + reason
/** The checkpoint of the reader is not valid (the text of the plain reader). */
export const CHECKPOINT_INVALID_TEXT = 'The checkpoint of the reader is not valid.'
/** The texts of the form of a release: the plain reader writes them, and this check gives them as they are. */
export { RELEASE_FORM_TEXT, RELEASE_SIGNER_TWICE_TEXT, RELEASE_SIZE_TEXT }

/** A release between the checkpoint and the release is missing. */
export const jumpMissingText = (accepted: number, sequence: number) =>
  `Get the releases between ${accepted} and ${sequence}.`
/** The release lies more than 1,024 releases after the checkpoint. */
export const jumpFarText = (sequence: number, accepted: number) =>
  `Release ${sequence} is more than ${LATER} releases after release ${accepted}, the last release that you ` +
  `accepted. Accept a release between them first: one at most ${LATER} releases after release ${accepted}.`
/** The release does not follow the checkpoint. */
export const forkText = (checkpoint: string) =>
  `This release does not follow the release ${checkpoint} that you accepted. Tell the root owners.`
/** The release is older than the checkpoint. */
export const FORK_OLDER_TEXT = 'The release is older than the last release that you accepted.'
/** Another release has the number of the checkpoint. */
export const forkSameText = (sequence: number) => `Two releases have number ${sequence}. Tell the root owners.`

/** A result that rests on an end that passed. A holder refuses to keep or show it. */
export const usableText = (end: string) =>
  `This result rests on a grant or a head that ended at ${end}. Verify again before you keep it.`

// ------------------------------------------------------------------ small helpers

/** A time text `YYYY-MM-DDTHH:MM:SSZ` of UTC milliseconds (the seconds below are cut). */
const timeText = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z')

const invalid = (code: ScopeCode, reason: string, reset?: ScopeCheckpoint | null): ScopeCheck =>
  reset === undefined ? { status: 'invalid', code, reason } : { status: 'invalid', code, reason, reset }

const cannot = (
  code: ScopeCode,
  reason: string,
  need: Need[],
  extra: { reset?: ScopeCheckpoint | null; expiry?: Expiry } = {},
): ScopeCheck => {
  const answer: ScopeCheck = { status: 'cannot-verify', code, reason, need }
  if (extra.reset !== undefined) answer.reset = extra.reset
  if (extra.expiry !== undefined) answer.expiry = extra.expiry
  return answer
}

/** Each need one time (by `needKey`), in the given order. */
function unique(list: readonly Need[]): Need[] {
  const seen = new Set<string>()
  return list.filter((need) => {
    const key = needKey(need)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** Each need one time, sorted by the UTF-8 bytes of `needKey`. */
const sortedNeeds = (list: readonly Need[]) => unique(list).toSorted((a, b) => compareUtf8(needKey(a), needKey(b)))

/** Key log needs that the scope reader makes itself: no `after`, sorted by person, each one time. */
const keylogNeeds = (persons: Iterable<string>): Need[] =>
  [...new Set(persons)].toSorted(compareUtf8).map((person) => ({ kind: 'keylog', person }))

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The release in exact form, or the text of the plain reader for its fault: the size first (row 1 of the plain
 * reader), then its one form check (`decodeRelease`).
 */
function readRelease(bytes: Uint8Array): { release: Release } | { problem: string } {
  if (!(bytes instanceof Uint8Array)) return { problem: RELEASE_FORM_TEXT }
  if (bytes.byteLength > MAX_RELEASE_BYTES) return { problem: RELEASE_SIZE_TEXT }
  try {
    return { release: decodeRelease(bytes) }
  } catch (error) {
    return { problem: error instanceof Error ? error.message : RELEASE_FORM_TEXT }
  }
}

/** The form of a checkpoint of a scope: exactly 4 keys, and a segment that is a statement ID. */
const statement = (x: unknown) => typeof x === 'string' && /^stmt1:[0-9a-f]{64}$/.test(x)

function checkpointShape(value: unknown): value is ScopeCheckpoint {
  return (
    isObject(value) &&
    Object.keys(value).length === 4 &&
    statement(value.id) &&
    typeof value.sequence === 'number' &&
    Number.isSafeInteger(value.sequence) &&
    value.sequence >= 0 &&
    (value.rotation === null || statement(value.rotation)) &&
    statement(value.segment)
  )
}

/**
 * The IDs that a list of owners anchored first in one slot (the rule of the first item: an owner's first entry with
 * an item in the slot counts only when it holds exactly one such item), with the count of each, and the owners with
 * no item in the slot (or whose log the reader lacks).
 */
function firstItems(owners: readonly string[], logs: ReadonlyMap<string, LogState>, slot: string) {
  const counts = new Map<string, number>()
  const none: string[] = []
  for (const owner of new Set(owners)) {
    let first: { id: string }[] | undefined
    for (const { entry } of logs.get(owner)?.entries ?? []) {
      const items = (entry.anchors ?? []).filter((item) => item.slot === slot)
      if (items.length) {
        first = items
        break
      }
    }
    if (first === undefined) none.push(owner)
    else if (first.length === 1) counts.set(first[0]!.id, (counts.get(first[0]!.id) ?? 0) + 1)
  }
  return { counts, none: none.toSorted(compareUtf8) }
}

/** The slot of the next change of owners of a place after the step `top`. */
const nextChangeSlot = (project: string, branch: string, chain: string, top: Step) =>
  slotOf({
    kind: 'policy-rotate',
    project,
    branch,
    chain,
    version: top.version + 1,
    previousRotation: top.rotation,
  } as PolicyRotation)

// ------------------------------------------------------------------ the releases that the reader holds

type Link = { status: 'held'; release: Release } | { status: 'missing' } | { status: 'unusable' }

/** The end of a walk through releases. */
type Down =
  | { status: 'at'; id: string; namer: string }
  | { status: 'missing'; id: string }
  | { status: 'unusable'; id: string; namer: string; sequence: number }

/** The bounded walk of owners of the delegate of one segment. */
type Bounded =
  | {
      status: 'valid'
      steps: Step[]
      /** The first step outside the bounds, or null. */
      banned: Step | null
      /**
       * In a closed segment whose held cut release is under an older step than a step of the raw walk that starts
       * at or below the end: the first step of the raw walk after the step of the cut release. Else null.
       */
      unkept: Step | null
      /** The steps of the raw walk. */
      raw: readonly Step[]
      pending: StepNeed[]
      candidates: Candidate[]
    }
  | Exclude<Walk, { status: 'valid' }>

/** The work of one check: what the reader holds, read once. */
class Reader {
  readonly walk: ScopeWalkValid
  readonly project: string
  readonly branch: string
  readonly releaseId: string
  /** The record bytes of the held releases and of the release that is checked, by ID. */
  private readonly releases: ReadonlyMap<string, Uint8Array>
  private readonly links = new Map<string, Release | undefined>()
  private readonly bounded = new Map<string, Promise<Bounded>>()
  private readonly raw = new Map<string, Promise<Walk>>()
  private recordBytes?: Promise<Map<string, Uint8Array>>

  constructor(walk: ScopeWalkValid, releaseId: string, releases: ReadonlyMap<string, Uint8Array>) {
    this.walk = walk
    this.project = walk.input.project
    this.branch = walk.input.branch
    this.releaseId = releaseId
    this.releases = releases
  }

  /** Does the reader hold bytes for this ID: a record of the input, a held release, or the release that is checked? */
  holds(id: string): boolean {
    return this.walk.recordIds.has(id) || this.releases.has(id)
  }

  /** The bytes of each record of the input, by ID. */
  records(): Promise<Map<string, Uint8Array>> {
    this.recordBytes ??= (async () => {
      const map = new Map<string, Uint8Array>()
      for (const bytes of this.walk.input.records)
        if (bytes instanceof Uint8Array) map.set(await recordId('stmt1', bytes), bytes)
      return map
    })()
    return this.recordBytes
  }

  /** The held release with this ID when its bytes are a release of this place in exact form. */
  private release(id: string): Release | undefined {
    if (!this.links.has(id)) {
      const read = readRelease(this.releases.get(id)!)
      const r = 'release' in read ? read.release : undefined
      this.links.set(id, r && r.project === this.project && r.branch === this.branch ? r : undefined)
    }
    return this.links.get(id)
  }

  /** The release with this ID at the number `sequence`: held, missing, or held bytes that can never be used. */
  async link(id: string, sequence: number): Promise<Link> {
    if (!this.releases.has(id)) return { status: this.holds(id) ? 'unusable' : 'missing' }
    const release = this.release(id)
    return release && release.sequence === sequence ? { status: 'held', release } : { status: 'unusable' }
  }

  /** The number of a held release of this place with this ID, or undefined. */
  async numberOf(id: string | null): Promise<number | undefined> {
    if (id === null || !this.releases.has(id)) return undefined
    return this.release(id)?.sequence
  }

  /**
   * The walk back by `previous` from the release `from` (number `fromNumber`) to the number `to`. `origin` is the
   * ID of what names `from`. The caller tests the distance first. The end of a walk is a link like every other: when
   * the walk arrives at `target` and the reader holds bytes for it, they must be the release of this place with the
   * number `to`. When the reader holds no bytes for it, the equal ID is the proof and nothing is asked.
   */
  async down(from: string, fromNumber: number, to: number, origin: string, target: string): Promise<Down> {
    let id = from
    let namer = origin
    for (let at = fromNumber; at > to; at--) {
      const link = await this.link(id, at)
      if (link.status === 'missing') return { status: 'missing', id }
      if (link.status === 'unusable') return { status: 'unusable', id, namer, sequence: at }
      namer = id
      id = link.release.previous!
    }
    if (id === target && this.holds(id) && (await this.link(id, to)).status === 'unusable')
      return { status: 'unusable', id, namer, sequence: to }
    return { status: 'at', id, namer }
  }

  /** The raw walk of owners of the delegate of a segment: `followPolicy` from its delegate, with no checkpoint. */
  rawWalk(segment: Segment): Promise<Walk> {
    let known = this.raw.get(segment.opener)
    if (!known) {
      known = this.delegateWalk(segment, null)
      this.raw.set(segment.opener, known)
    }
    return known
  }

  private delegateWalk(segment: Segment, checkpoint: ScopeCheckpoint | null): Promise<Walk> {
    const { records, logs, follow } = this.walk.input
    return followPolicy({
      first: segment.delegate,
      records,
      logs,
      project: this.project,
      branch: this.branch,
      follow,
      checkpoint: checkpoint === null ? null : { ...checkpoint, segment: null },
    })
  }

  /**
   * The bounded walk of the delegate of a segment. Each step after the first must keep the owners inside the
   * allowed owners of the live grant, a threshold of at least its minimum, no head signers and an empty carry list,
   * and must start at or after the start of the segment; with no bounds no step after the first is used. The first
   * step out of bounds ends the walk. In a closed segment the walk ends before a step that starts after the end, and
   * after the step of the held cut release: the next step of the raw walk is then `unkept`.
   */
  boundedWalk(segment: Segment, checkpoint: ScopeCheckpoint | null): Promise<Bounded> {
    const key = checkpoint === null ? segment.opener : `${segment.opener} ${JSON.stringify(checkpoint)}`
    let known = this.bounded.get(key)
    if (!known) {
      known = (async (): Promise<Bounded> => {
        const raw = checkpoint === null ? await this.rawWalk(segment) : await this.delegateWalk(segment, checkpoint)
        if (raw.status !== 'valid') return raw
        let cutVersion = Infinity
        if (segment.end !== null && segment.endId !== null) {
          const link = await this.link(segment.endId, segment.end)
          if (link.status === 'held') cutVersion = link.release.policyVersion ?? 1
        }
        const steps = [raw.steps[0]!]
        let banned: Step | null = null
        let unkept: Step | null = null
        const bytes = await this.records()
        for (const step of raw.steps.slice(1)) {
          const cut = step.cut!
          if (segment.end !== null && cut.from > segment.end) break
          if (step.version > cutVersion) {
            unkept = step
            break
          }
          const bounds = segment.rotation
          const change = decodeRotation(bytes.get(step.rotation!)!)
          const inside =
            bounds !== null &&
            cut.from >= segment.start &&
            step.policy.owners.every((owner) => bounds.allowedOwners.includes(owner)) &&
            step.policy.threshold >= bounds.minThreshold &&
            step.policy.headSigners === undefined &&
            change.carryDelegations.length === 0
          if (!inside) {
            banned = step
            break
          }
          steps.push(step)
        }
        return {
          status: 'valid',
          steps,
          banned,
          unkept,
          raw: raw.steps,
          pending: raw.pending,
          candidates: raw.candidates,
        }
      })()
      this.bounded.set(key, known)
    }
    return known
  }

  /** The segment that covers a release number, or undefined. */
  covering(sequence: number): Segment | undefined {
    return this.walk.segments.find((s) => s.start <= sequence && (s.end === null || sequence <= s.end))
  }

  /**
   * A reset to the release `id` with number `sequence`: the segment that covers that number, and the step of the
   * bounded delegate walk of that segment at that number. Null when no segment covers the number. A reset needs that
   * step: when the walk is not valid, the answer is the answer of that walk (as the row of the delegate walk gives
   * it), with no reset.
   */
  async resetTo(id: string | null, sequence: number): Promise<{ reset: ScopeCheckpoint | null } | ScopeCheck> {
    if (id === null || sequence < 0) return { reset: null }
    const segment = this.covering(sequence)
    if (segment === undefined) return { reset: null }
    const walk = await this.boundedWalk(segment, null)
    if (walk.status !== 'valid') return delegateAnswer(this, walk)
    let rotation: string | null = null
    for (const step of walk.steps) if ((step.cut?.from ?? 0) <= sequence) rotation = step.rotation
    return { reset: { id, sequence, rotation, segment: segment.opener } }
  }

  /** The record of the chain that closed a segment: the next record after its live grant. */
  closer(segment: Segment): string {
    const chain = this.walk.chain
    return chain[chain.indexOf(segment.live) + 1] ?? segment.live
  }

  /**
   * The record of the chain that names the release `cut` as its cut (`validThrough`) with the number `sequence`.
   * Each cut of a segment has one: the grant that opened the first segment names the release before it, and each
   * closer that keeps a release names the end of its segment. A closer that keeps none names no release: the end of
   * its segment is then the release before the segment, which an earlier record names.
   */
  namer(cut: string, sequence: number): string {
    return this.walk.chain.find((id) => {
      const through = this.walk.records.get(id)!.validThrough
      return through !== null && through.id === cut && through.sequence === sequence
    })!
  }
}

// ------------------------------------------------------------------ the check

/**
 * Checks a release of a scope. `bytes` and `signatures` are the release; `walk` is the walk of its scope
 * (`followScope`), which holds the input of the reader. It never throws for an answer.
 *
 * Work: one walk of owners of the delegate of each segment that a row reads (`followPolicy`, at most 64 records),
 * walks through at most 1,024 held releases for each cut, the count of at most 64 heads, and one `verifyRelease`.
 */
export async function verifyScoped(
  bytes: Uint8Array,
  signatures: readonly ReleaseSignature[],
  walk: ScopeWalk,
  options: ScopeCheckOptions,
): Promise<ScopeCheck> {
  // 1. The role, then the place.
  if (walk.status === 'invalid' && walk.code === 'D-ROLE') return invalid(walk.code, walk.reason)
  const { project, branch } = walk.input
  const read = readRelease(bytes)
  if ('problem' in read) return invalid('D-RELEASE', read.problem)
  const release = read.release
  if (release.project !== project || release.branch !== branch)
    return invalid('D-PLACE', placeText(release.project, release.branch, project, branch))
  // 2. The walk.
  if (walk.status !== 'valid') {
    if (walk.status === 'conflict') return { status: 'conflict', code: walk.code, reason: walk.reason, ids: walk.ids }
    if (walk.status === 'cannot-verify') return cannot(walk.code, walk.reason, walk.need)
    return invalid(walk.code, walk.reason)
  }

  const releaseId = await recordId('stmt1', bytes)
  const releases = new Map<string, Uint8Array>()
  for (const held of options.held.slice(0, SCOPE_LIMITS.held))
    if (held instanceof Uint8Array) releases.set(await recordId('stmt1', held), held)
  releases.set(releaseId, bytes)
  const r = new Reader(walk, releaseId, releases)
  const cp = options.checkpoint
  const registry = roleOf(project) === 'registry'
  const recheck = cp !== null && cp.id === releaseId && !registry

  // 3 and 4. The checkpoint.
  if (cp !== null) {
    if (!checkpointShape(cp)) return invalid('D-RELEASE', CHECKPOINT_INVALID_TEXT)
    const answer = await checkpointRows(r, cp)
    if (answer) return answer
  }

  // 5. The segment of the release.
  const sequence = release.sequence
  const segment = r.covering(sequence)
  if (segment === undefined) return uncovered(r, sequence)
  if (registry && segment.end !== null)
    return invalid('D-ENDED', endedText(segment.opener, project, branch, segment.end))

  // 6. A closed segment: the release is the cut or on its chain.
  if (segment.end !== null) {
    const cut = segment.endId!
    const answer = await onCutChain(r, release, cut, segment.end, segment.opener, r.closer(segment))
    if (answer) return answer
  }

  // 7 and 8. The open segment, unless this is the re-check of the accepted release of a software scope.
  let usableUntil: string | null = null
  if (segment.end === null && !recheck) {
    if (walk.ended !== null) return invalid('D-DROPPED', droppedEndedText(walk.ended, project, branch))
    const live = await liveChecks(r, segment, options.now, cp)
    if ('status' in live) return live
    usableUntil = live.usableUntil
  }

  // 9. The first release of a segment: the release before it is a release of this place with its number, and the
  // first release names it. The end of a walk is a link: held bytes for it that are no release of this place are
  // the third text of a wrong cut, named by the record that names that release as a cut (the grant that opened the
  // segment, or the record that closed the segment before it).
  if (sequence === segment.start) {
    const after = segment.after
    const before = segment.start - 1
    const number = await r.numberOf(after)
    if (number !== undefined && number !== before)
      return invalid('D-CUT', cutNumberText(project, branch, after!, before, number))
    if (release.previous !== after) return invalid('D-CUT', cutFollowText(segment.opener, after))
    if (after !== null && number === undefined && r.holds(after))
      return invalid('D-CUT', wrongLinkText(r.namer(after, before), after, before, project, branch))
  }

  // 10. The delegate walk inside the bounds of the grant.
  const own = cp !== null && cp.segment === segment.opener ? cp : null
  const delegate = await r.boundedWalk(segment, own)
  if (delegate.status !== 'valid') return delegateAnswer(r, delegate)
  // The bounds answer by the number of the release, whatever policy version it claims.
  const banned = delegate.banned
  if (banned !== null && sequence >= banned.cut!.from)
    return invalid('D-BOUNDS', boundsText(banned.rotation!, segment.opener))
  // A closed segment whose walk ends at the step of the held cut release: a release that claims a later version,
  // which the raw walk has, is under a change that the cut release does not keep. The text names the first step
  // after the step of the cut release. A version that the raw walk does not have goes to the release check.
  const unkept = delegate.unkept
  const claimed = release.policyVersion ?? 1
  if (unkept !== null && claimed >= unkept.version && delegate.raw.some((step) => step.version === claimed))
    return invalid('D-BOUNDS', boundsText(unkept.rotation!, segment.opener))

  // 11. Each later cut of the delegate, from the lowest upward.
  const cuts = delegate.steps
    .filter((step) => step.cut !== null && step.cut.from > sequence && step.cut.effectiveAfter !== null)
    .toSorted((a, b) => a.cut!.from - b.cut!.from)
  for (const step of cuts) {
    const answer = await onCutChain(r, release, step.cut!.effectiveAfter!, step.cut!.from - 1, null, step.rotation!)
    if (answer) return answer
  }

  // 12. The release check of the plain reader with the steps of the delegate walk.
  const checked = await verifyRelease(bytes, signatures, {
    logs: walk.input.logs,
    steps: delegate.steps,
    checkpoint: own === null ? null : { ...own, segment: null },
    expected: options.expected,
    later: options.later,
    pending: delegate.pending,
    candidates: delegate.candidates,
    records: walk.input.records,
  })
  if (checked.status === 'invalid') return invalid('D-RELEASE', checked.reason!)
  if (checked.status === 'cannot-verify')
    return cannot(
      'D-RELEASE',
      checked.reason!,
      unique([...(checked.need ?? []), ...releaseLogNeeds(r, release, delegate.steps)]),
    )

  // 13. The freshness.
  return freshness(r, release, segment, checked, usableUntil, cp)
}

/**
 * The key logs that a release check that could not verify needs: one for each signer that the release names who is
 * an owner of the step that the release is under (the step of its policy version in the bounded walk), whose key
 * log the reader does not hold, or whose held copy does not hold the entry that the release names. Sorted by
 * person, each one time.
 */
function releaseLogNeeds(r: Reader, release: Release, steps: readonly Step[]): Need[] {
  const step = steps.find((s) => s.version === (release.policyVersion ?? 1))
  const owners = new Set(step?.policy.owners ?? [])
  const logs = r.walk.input.logs
  return keylogNeeds(
    release.signers
      .filter(({ person, keylog }) => {
        if (!owners.has(person)) return false
        const log = logs.get(person)
        return log === undefined || !log.entries.some((entry) => entry.id === keylog)
      })
      .map(({ person }) => person),
  )
}

/** The segment of a reset that the delegate walk gives: the segment that covers its number. */
function withSegment(r: Reader, reset: { id: string; sequence: number; rotation: string | null }) {
  const segment = r.covering(reset.sequence)
  return segment === undefined ? null : { ...reset, segment: segment.opener }
}

/**
 * The answer of a walk of owners of the delegate that is not valid, as the row of the delegate walk gives it: its
 * status, the code of the release check, "The delegate: " and its text, with its needs or its IDs. Only a
 * cannot-verify answer can carry a reset (`follow` or a resolve dropped the change that the checkpoint names): it
 * is kept as it is, and a set reset gets the segment that covers its number.
 */
function delegateAnswer(r: Reader, walk: Exclude<Walk, { status: 'valid' }>): ScopeCheck {
  const reason = delegateWalkText(walk.reason)
  if (walk.status === 'invalid') return invalid('D-RELEASE', reason)
  if (walk.status === 'conflict') return { status: 'conflict', code: 'D-RELEASE', reason, ids: walk.ids }
  if (walk.reset === undefined) return cannot('D-RELEASE', reason, walk.need)
  return cannot('D-RELEASE', reason, walk.need, { reset: walk.reset === null ? null : withSegment(r, walk.reset) })
}

// ------------------------------------------------------------------ the checkpoint

/** Rows 3 and 4: the grant of the checkpoint, then the cuts above it. */
async function checkpointRows(r: Reader, cp: ScopeCheckpoint): Promise<ScopeCheck | undefined> {
  const { walk, project, branch } = r
  // The form check made the segment a statement ID.
  const grant = cp.segment!
  const segment = walk.segments.find((s) => s.opener === grant)
  if (segment === undefined) {
    const record = walk.records.get(grant)
    if (record !== undefined) {
      const top = walk.rootSteps.length
      if (record.rootVersion > top) {
        const need = walk.rootPending.length ? walk.rootPending : [{ kind: 'change' as const, version: top + 1 }]
        return cannot('D-NONE', checkpointGrantAboveText(grant), [...need])
      }
      // Short of approval: newer key logs can help only when the owners with no item can reach the threshold.
      const step = walk.rootSteps[record.rootVersion - 1]!
      const { count, missing } = await scopeApproval(grant, record, step.policy.owners, walk.input.logs)
      const threshold = step.policy.threshold
      if (count < threshold && count + missing.length >= threshold)
        return cannot('D-NONE', checkpointGrantKeylogText(grant, missing.toSorted(compareUtf8)), keylogNeeds(missing))
      const reset = await voidReset(r, cp)
      if ('status' in reset) return reset
      return invalid('D-DROPPED', droppedCheckpointText(grant, reset.reset), reset.reset)
    }
    if (!r.holds(grant)) return cannot('D-NONE', checkpointGrantMissingText(grant), [{ kind: 'record', id: grant }])
    return invalid('D-RELEASE', CHECKPOINT_INVALID_TEXT)
  }

  // The cut of the root: the end of the segment of the checkpoint. Held bytes at its ID must be the release of this
  // place with its number: another number is the second text of a wrong cut, bytes that are no release of this
  // place the third, with the record that names the cut.
  if (segment.end !== null) {
    const cut = segment.endId
    const number = await r.numberOf(cut)
    if (cut !== null && number !== undefined && number !== segment.end)
      return invalid('D-CUT', cutNumberText(project, branch, cut, segment.end, number))
    if (cut !== null && r.holds(cut) && (await r.link(cut, segment.end)).status === 'unusable')
      return invalid('D-CUT', wrongLinkText(r.namer(cut, segment.end), cut, segment.end, project, branch))
    const kept = segment.closedBy !== null && cut !== null && segment.end >= segment.start
    const stale = await staleness(r, cp, cut, segment.end, segment.opener, r.closer(segment), () =>
      r.resetTo(cut, segment.end!),
    )
    if (stale !== undefined) {
      if ('status' in stale) return stale
      const text = kept
        ? staleRootText(segment.opener, segment.end, cut!, cp.sequence, cp.id, stale.reset)
        : staleNoneKeptText(segment.opener, cp.sequence, cp.id, stale.reset)
      return invalid('D-STALE', text, stale.reset)
    }
  }

  // The cuts of the delegate: a checkpoint that is the cut release of its closed segment is not stale under them.
  if (segment.end !== null && cp.id === segment.endId) return undefined
  const delegate = await r.boundedWalk(segment, null)
  if (delegate.status !== 'valid') return undefined
  const at = delegate.steps.findIndex((step) => step.rotation === cp.rotation)
  if (at < 0) return undefined
  const later = delegate.steps.slice(at + 1).toSorted((a, b) => a.cut!.from - b.cut!.from)
  for (const step of later) {
    const { effectiveAfter, from } = step.cut!
    // Held bytes at the cut must be the release of this place before the change, as at a cut of the root: else the
    // third text of a wrong cut, named by the change. Never a stale answer with a reset to those bytes.
    if (effectiveAfter !== null && (await r.link(effectiveAfter, from - 1)).status === 'unusable')
      return invalid('D-CUT', wrongLinkText(step.rotation!, effectiveAfter, from - 1, project, branch))
    const stale = await staleness(r, cp, effectiveAfter, from - 1, null, step.rotation!, () =>
      r.resetTo(effectiveAfter, from - 1),
    )
    if (stale === undefined) continue
    if ('status' in stale) return stale
    return invalid('D-STALE', staleDelegateText(from, cp.sequence, cp.id, stale.reset), stale.reset)
  }
  return undefined
}

/**
 * Is the checkpoint stale against one cut (`cut` at number `cutNumber`)? Undefined: not stale. `{ reset }`: stale,
 * with the reset. A check: the walk cannot show it. `grant` null: a cut of the delegate. `origin`: what names the
 * cut.
 */
async function staleness(
  r: Reader,
  cp: ScopeCheckpoint,
  cut: string | null,
  cutNumber: number,
  grant: string | null,
  origin: string,
  atCut: () => Promise<{ reset: ScopeCheckpoint | null } | ScopeCheck>,
): Promise<{ reset: ScopeCheckpoint | null } | ScopeCheck | undefined> {
  const { project, branch } = r
  // At or above the number of the cut, and not the cut.
  if (cp.sequence >= cutNumber) return cp.id === cut ? undefined : atCut()
  // Below the cut: the walk from the cut down to the checkpoint. A link that it cannot show is never "not stale".
  if (cutNumber - cp.sequence > SCOPE_LIMITS.later)
    return cannot('D-CUT-CHAIN', farCheckpointText(cp.sequence, cut!, grant, project, branch), [])
  const down = await r.down(cut!, cutNumber, cp.sequence, origin, cp.id)
  if (down.status === 'missing')
    return cannot('D-CUT-CHAIN', cutChainCheckpointText(cp.sequence, cutNumber, project, branch, cut!), [
      { kind: 'record', id: down.id },
    ])
  if (down.status === 'unusable')
    return invalid('D-CUT', wrongLinkText(down.namer, down.id, down.sequence, project, branch))
  if (down.id === cp.id) return undefined
  // A fork: the reset is the release one number below the accepted one, on the chain that ends in the cut.
  if (cp.sequence === 0) return { reset: null }
  const other = await r.link(down.id, cp.sequence)
  if (other.status === 'missing')
    return cannot('D-CUT-CHAIN', forkReleaseText(cp.sequence, down.id, project, branch), [
      { kind: 'record', id: down.id },
    ])
  if (other.status === 'unusable')
    return invalid('D-CUT', wrongLinkText(down.namer, down.id, cp.sequence, project, branch))
  return r.resetTo(other.release.previous, cp.sequence - 1)
}

/**
 * The reset of a checkpoint whose grant is not on the chain: the highest cut of the chain at or below the
 * checkpoint that the chain of the checkpoint reaches. A cut whose held bytes are not the release of this place
 * with its number (a release under another number, or bytes that are no release of this place) is skipped, so a
 * reset never names such bytes. A check when a release on that walk is missing.
 */
async function voidReset(r: Reader, cp: ScopeCheckpoint): Promise<{ reset: ScopeCheckpoint | null } | ScopeCheck> {
  const found = new Map<string, { id: string; sequence: number }>()
  for (const segment of r.walk.segments) {
    if (segment.after !== null)
      found.set(`${segment.start - 1} ${segment.after}`, { id: segment.after, sequence: segment.start - 1 })
    if (segment.end !== null && segment.endId !== null)
      found.set(`${segment.end} ${segment.endId}`, { id: segment.endId, sequence: segment.end })
  }
  const cuts: { id: string; sequence: number }[] = []
  for (const cut of found.values()) {
    if (cut.sequence > cp.sequence || cp.sequence - cut.sequence > SCOPE_LIMITS.later) continue
    if ((await r.link(cut.id, cut.sequence)).status === 'unusable') continue
    cuts.push(cut)
  }
  cuts.sort((a, b) => b.sequence - a.sequence || compareUtf8(a.id, b.id))
  // One walk down from the checkpoint: at each number of a cut, the ID that the chain of the checkpoint has there.
  let id = cp.id
  let at = cp.sequence
  for (const cut of cuts) {
    while (at > cut.sequence) {
      const link = await r.link(id, at)
      if (link.status === 'missing')
        return cannot('D-CUT-CHAIN', resetChainText(cut.sequence, cp.sequence, r.project, r.branch), [
          { kind: 'record', id },
        ])
      if (link.status === 'unusable') return { reset: null }
      id = link.release.previous!
      at--
    }
    if (id === cut.id) return r.resetTo(cut.id, cut.sequence)
  }
  return { reset: null }
}

// ------------------------------------------------------------------ the segment of the release

/** Row 5 when no segment covers the release. */
async function uncovered(r: Reader, sequence: number): Promise<ScopeCheck> {
  const { walk, project, branch } = r
  if (walk.ended !== null) return invalid('D-DROPPED', droppedEndedText(walk.ended, project, branch))
  const segments = walk.segments
  if (!segments.length) {
    // The grant after the chain tip (null: the chain is empty), then, each one time and sorted: a key log for each
    // owner of the top step with no item in the slot of a short record of the top version at the start of the
    // chain, and the next change of the root when the reader holds a record above the top. A reader that holds the
    // grant and cannot count it needs a log, not a grant.
    const top = walk.rootSteps.at(-1)!
    const tip = walk.chain.at(-1) ?? null
    const more: Need[] = []
    for (const [id, record] of walk.records) {
      if (record.rootVersion > top.version) more.push({ kind: 'change', version: top.version + 1 })
      if (record.rootVersion !== top.version || record.previous !== tip) continue
      const { count, missing } = await scopeApproval(id, record, top.policy.owners, walk.input.logs)
      if (count < top.policy.threshold) more.push(...keylogNeeds(missing))
    }
    return cannot('D-NONE', noGrantText(project, branch, walk.root), [
      { kind: 'grant', root: walk.root, project, branch, after: null },
      ...sortedNeeds(more),
    ])
  }
  const last = segments.at(-1)!
  if (last.closedBy === 'revoke' && sequence > last.end!)
    return invalid('D-NOT-COVERED', notCoveredEndedText(project, branch, last.end!, last.endId))
  if (sequence < segments[0]!.start && walk.dropped.size) {
    // The last change that left the scope out: every voided record names it.
    const version = new Map(walk.rootSteps.map((step) => [step.rotation, step.version]))
    const change = [...new Set(walk.dropped.values())].toSorted(
      (a, b) => (version.get(b) ?? 0) - (version.get(a) ?? 0),
    )[0]!
    return invalid('D-DROPPED', droppedOmitText(change, project, branch, sequence))
  }
  return invalid('D-NOT-COVERED', notCoveredText(sequence, project, branch))
}

/**
 * Rows 6 and 11: the release lies on the chain of releases that ends in the cut `cut` (number `cutNumber`).
 * `grant` null: a cut of the delegate. `origin`: what names the cut.
 */
async function onCutChain(
  r: Reader,
  release: Release,
  cut: string,
  cutNumber: number,
  grant: string | null,
  origin: string,
): Promise<ScopeCheck | undefined> {
  const { project, branch, releaseId } = r
  const sequence = release.sequence
  const off = () => (grant === null ? offCutDelegateText(sequence, cut) : offCutRootText(sequence, cut, grant))
  if (grant !== null) {
    const number = await r.numberOf(cut)
    if (number !== undefined && number !== cutNumber)
      return invalid('D-CUT', cutNumberText(project, branch, cut, cutNumber, number))
  }
  if (cutNumber - sequence > SCOPE_LIMITS.later)
    return cannot('D-CUT-CHAIN', farReleaseText(sequence, cut, grant, project, branch), [])
  const down = await r.down(cut, cutNumber, sequence, origin, releaseId)
  if (down.status === 'missing')
    return cannot('D-CUT-CHAIN', cutChainReleaseText(sequence, cutNumber, project, branch, cut), [
      { kind: 'record', id: down.id },
    ])
  if (down.status === 'unusable')
    return invalid('D-CUT', wrongLinkText(down.namer, down.id, down.sequence, project, branch))
  return down.id === releaseId ? undefined : invalid('D-OFF-CUT', off())
}

// ------------------------------------------------------------------ the live checks

/** One head of the walk, counted under the head signers of the top step of the root. */
type HeadInfo = {
  head: WalkHead
  count: HeadCount
  /** It reaches the threshold of the head signers (no rule for the owners of the delegate). */
  threshold: boolean
  lists: boolean
  covers: boolean
  ended: boolean
  future: boolean
  /** It is alive: `now < expires ≤ now + 30 days + 15 minutes`. */
  alive: boolean
}

/** The outcome of one counted head in the last live row. */
type HeadOutcome =
  | { status: 'met' }
  | { status: 'conflict'; code: ScopeCode; reason: string; ids: string[] }
  | { status: 'unmet'; reason: string; root: Need[]; scope: Need[] }

/** Rows 7 and 8 of the open segment: the end of the grant, the alarms, the heads. */
async function liveChecks(
  r: Reader,
  segment: Segment,
  now: Date,
  cp: ScopeCheckpoint | null,
): Promise<{ usableUntil: string } | ScopeCheck> {
  const { walk, project, branch } = r
  const logs = walk.input.logs
  const at = now.getTime()
  const nowText = timeText(at)
  const tip = walk.chain.at(-1) ?? null
  const expiry = (expiredAt: string | null): Expiry => ({
    role: roleOf(project)!,
    project,
    branch,
    root: walk.root,
    expiredAt,
    checkpoint: cp,
  })

  // The end of the live grant.
  const live = walk.records.get(segment.live) as ScopeGrant
  const grantEnd = Date.parse(live.expires)
  if (grantEnd > at + SCOPE_LIMITS.grantLifeMs + SCOPE_LIMITS.skewMs)
    return cannot('D-CLOCK', clockText(segment.live, nowText), [])
  if (at >= grantEnd)
    return cannot(
      'D-EXPIRED',
      expiredText(project, branch, live.expires),
      [{ kind: 'grant', root: walk.root, project, branch, after: tip }],
      { expiry: expiry(live.expires) },
    )

  // The alarm of the root, then the alarm of the scope.
  const top = walk.rootSteps.at(-1)!
  const alarm = (slot: string) => {
    const { counts } = firstItems(top.policy.owners, logs, slot)
    return [...counts]
      .filter(([id, count]) => count >= top.policy.threshold && !r.holds(id))
      .map(([id]) => id)
      .toSorted(compareUtf8)[0]
  }
  const rootSlot = await nextChangeSlot(walk.root.project, walk.root.branch, walk.root.chain, top)
  const rootAlarm = alarm(rootSlot)
  if (rootAlarm !== undefined)
    return cannot('D-ANCHORED', anchoredRootText(rootAlarm), [{ kind: 'record', id: rootAlarm }])
  const scopeSlotNext = await scopeSlot({
    v: 1,
    kind: 'scope-revoke',
    root: walk.root,
    rootVersion: top.version,
    project,
    branch,
    previous: tip!,
    validThrough: null,
  })
  const scopeAlarm = alarm(scopeSlotNext)
  if (scopeAlarm !== undefined)
    return cannot('D-ANCHORED', anchoredScopeText(project, branch, scopeAlarm), [{ kind: 'record', id: scopeAlarm }])

  // The heads.
  const signers = topHeadSigners(walk.rootSteps)
  const far = at + SCOPE_LIMITS.headLifeMs + SCOPE_LIMITS.skewMs
  const info: HeadInfo[] = []
  for (const head of walk.heads) {
    const count = await countedSigners(head.head, head.signatures, logs, signers)
    const threshold = signers !== undefined && count.counted.length >= signers.threshold
    const lists = head.head.scopes.some((item) => item.project === project && item.branch === branch)
    const ends = Date.parse(head.head.expires)
    info.push({
      head,
      count,
      threshold,
      lists,
      covers: threshold && coversScope(head.head, count.counted, signers, project, branch, segment),
      ended: at >= ends,
      future: ends > far,
      alive: at < ends && ends <= far,
    })
  }
  const covering = info.filter((h) => h.alive && h.covers)
  if (!covering.length) {
    const headNeed: Need = { kind: 'head', root: walk.root }
    if (signers === undefined) return cannot('D-NO-HEAD', noHeadSignersText(top.rotation), [], { expiry: expiry(null) })
    const missing = [...new Set(info.filter((h) => h.lists && !h.threshold).flatMap((h) => h.count.missing))]
    if (missing.length)
      return cannot(
        'D-NO-HEAD',
        headLogsText(project, branch, missing.toSorted(compareUtf8)),
        [headNeed, ...keylogNeeds(missing)],
        { expiry: expiry(null) },
      )
    const ended = info.filter((h) => h.lists && h.covers && h.ended)
    if (info.some((h) => h.threshold && h.future) && !ended.length)
      return cannot('D-NO-HEAD', futureHeadText(nowText), [headNeed], { expiry: expiry(null) })
    if (ended.length) {
      const last = ended.map((h) => h.head.head.expires).toSorted((a, b) => Date.parse(b) - Date.parse(a))[0]!
      return cannot('D-NO-HEAD', endedHeadText(project, branch, last), [headNeed], { expiry: expiry(last) })
    }
    if (info.some((h) => h.lists && h.alive && h.threshold && !h.covers))
      return cannot('D-NO-HEAD', delegateHeadText(project, branch), [headNeed], { expiry: expiry(null) })
    return cannot('D-NO-HEAD', noHeadText(project, branch), [headNeed], { expiry: expiry(null) })
  }

  // Every counted head is met: in ascending order of the ID, a conflict first, then the needs of all.
  const outcomes: HeadOutcome[] = []
  for (const h of info.filter((x) => x.alive && x.threshold)) outcomes.push(await headOutcome(r, h, top))
  const conflict = outcomes.find((o) => o.status === 'conflict')
  if (conflict) return { status: 'conflict', code: conflict.code, reason: conflict.reason, ids: conflict.ids }
  const unmet = outcomes.filter((o) => o.status === 'unmet')
  if (unmet.length) {
    const need = unique([...sortedNeeds(unmet.flatMap((o) => o.root)), ...sortedNeeds(unmet.flatMap((o) => o.scope))])
    return cannot('D-HEAD-NEED', unmet[0]!.reason, need)
  }
  const headEnd = Math.max(...covering.map((h) => Date.parse(h.head.head.expires)))
  return { usableUntil: timeText(Math.min(grantEnd, headEnd)) }
}

/** A head that is not met: its text, its needs of the root and its needs of the scope. */
const unmet = (reason: string, root: Need[], scope: Need[]): HeadOutcome => ({ status: 'unmet', reason, root, scope })

/** The outcome of one counted head: its root part, then, for a covering head under the top, its scope item. */
async function headOutcome(r: Reader, h: HeadInfo, top: Step): Promise<HeadOutcome> {
  const { walk, project, branch } = r
  const head = h.head.head
  const headNeed: Need = { kind: 'head', root: walk.root }
  // The root part: the rootTop of the head is on the walk of the root (null is version 1).
  const step = walk.rootSteps.find((s) => s.rotation === head.rootTop)
  if (step === undefined) {
    const id = head.rootTop!
    const version = walk.rootChanges.get(id)
    if (version !== undefined && version <= top.version)
      return {
        status: 'conflict',
        code: 'D-ROOT',
        reason: headRootConflictText(id, walk.rootSteps[version - 1]?.rotation ?? null),
        ids: [id, walk.rootSteps[version - 1]?.rotation ?? id]
          .filter((x, i, a) => a.indexOf(x) === i)
          .toSorted(compareUtf8),
      }
    if (version !== undefined) {
      // The next change of the root, a key log of each top owner with no item in its slot, and the pending needs
      // of the root walk that name none of those owners (the key log of a new owner whose join it cannot check).
      const slot = await nextChangeSlot(walk.root.project, walk.root.branch, walk.root.chain, top)
      const { none } = firstItems(top.policy.owners, walk.input.logs, slot)
      const pending = walk.rootPending.filter((need) => need.kind !== 'keylog' || !none.includes(need.person))
      return unmet(
        headMissingText('root', id),
        [{ kind: 'change', version: top.version + 1 }, ...keylogNeeds(none), ...pending],
        [],
      )
    }
    if (r.holds(id)) return unmet(headNoFetchText('root', id), [headNeed], [])
    return unmet(headMissingText('root', id), [{ kind: 'record', id }], [])
  }
  // The scope item: only for a covering head whose rootTop is the top of the reader.
  if (!h.covers || !h.lists || step.version !== top.version) return { status: 'met' }
  const item = head.scopes.find((x) => x.project === project && x.branch === branch)!
  const chain = walk.chain
  const at = chain.indexOf(item.tip)
  if (at < 0) return tipOutcome(r, item.tip, top, headNeed)
  if (item.delegateTop === null) return { status: 'met' }
  // The segment of the tip: the last segment opened at or before it on the chain.
  const openers = new Set(walk.segments.map((s) => s.opener))
  let opener: string | undefined
  for (let i = at; i >= 0 && opener === undefined; i--) if (openers.has(chain[i]!)) opener = chain[i]
  const segment = walk.segments.find((s) => s.opener === opener)
  if (segment === undefined) return unmet(headNoFetchText('delegate', item.delegateTop), [], [headNeed])
  const raw = await r.rawWalk(segment)
  const steps = raw.status === 'valid' ? raw.steps : []
  if (steps.some((s) => s.rotation === item.delegateTop)) return { status: 'met' }
  return delegateTopOutcome(r, segment, steps, item.delegateTop, headNeed)
}

/** A tip of a covering head that is not on the chain of the reader. */
async function tipOutcome(r: Reader, tip: string, top: Step, headNeed: Need): Promise<HeadOutcome> {
  const { walk, project, branch } = r
  const chain = walk.chain
  const noFetch = () => unmet(headNoFetchText('record', tip), [], [headNeed])
  // Walk back from the tip through held records of this scope that are not on the chain, at most 64 steps.
  const path: string[] = []
  let at: string | null = tip
  while (at !== null && !chain.includes(at)) {
    if (path.length >= SCOPE_LIMITS.carryPath) return noFetch()
    const record = walk.records.get(at)
    if (record === undefined) {
      if (r.holds(at)) return noFetch()
      return unmet(headMissingText('record', at), [], [{ kind: 'record', id: at }])
    }
    path.push(at)
    at = record.previous
  }
  // The first record off the chain: of the top root version, allowed by the rules of a chain at its position.
  const firstId = path.at(-1)!
  const first = walk.records.get(firstId)!
  if (first.rootVersion !== top.version) return noFetch()
  const prefix = at === null ? [] : chain.slice(0, chain.indexOf(at) + 1)
  if (!(await chainAllows(first, prefix, walk.records))) return noFetch()
  // Approved, where the chain holds another record that the reader chose by `follow`: a conflict.
  const mine = chain[prefix.length]
  const { count, missing } = await scopeApproval(firstId, first, top.policy.owners, walk.input.logs)
  const approved = count >= top.policy.threshold
  if (approved && mine !== undefined && walk.input.follow.includes(mine)) {
    const ids = [mine, firstId].toSorted(compareUtf8)
    return { status: 'conflict', code: 'D-CONFLICT', reason: scopeConflictText(ids, project, branch), ids }
  }
  if (!approved && missing.length && count + missing.length >= top.policy.threshold) {
    const persons = missing.toSorted(compareUtf8)
    return unmet(headKeylogText('record', firstId, persons), [], keylogNeeds(persons))
  }
  return noFetch()
}

/** A delegate top of a covering head that is not on the raw delegate walk of the segment of its tip. */
async function delegateTopOutcome(
  r: Reader,
  segment: Segment,
  steps: readonly Step[],
  delegateTop: string,
  headNeed: Need,
): Promise<HeadOutcome> {
  const { project, branch } = r
  const noFetch = () => unmet(headNoFetchText('delegate', delegateTop), [], [headNeed])
  if (!r.holds(delegateTop))
    return unmet(headMissingText('delegate', delegateTop), [], [{ kind: 'record', id: delegateTop }])
  // The held changes and resolves of the place of the scope and the chain of the delegate.
  const chain = segment.delegate.id
  const changes = new Map<string, PolicyRotation>()
  const resolves = new Map<string, PolicyResolve>()
  for (const [id, bytes] of await r.records()) {
    try {
      const change = decodeRotation(bytes)
      if (change.project === project && change.branch === branch && change.chain === chain) changes.set(id, change)
      continue
    } catch {
      // Not a change.
    }
    try {
      const resolve = decodeResolve(bytes)
      if (resolve.project === project && resolve.branch === branch && resolve.chain === chain) resolves.set(id, resolve)
    } catch {
      // Junk.
    }
  }
  // Walk back to the first change after a step of the walk.
  let id = delegateTop
  for (let n = 0; ; n++) {
    if (n >= SCOPE_LIMITS.carryPath) return noFetch()
    const change = changes.get(id)
    if (change === undefined) {
      if (r.holds(id)) return noFetch()
      return unmet(headMissingText('delegate', delegateTop), [], [{ kind: 'record', id }])
    }
    const before = steps.find((s) => s.rotation === change.previousRotation)
    if (before !== undefined) break
    if (change.previousRotation === null) return noFetch()
    id = change.previousRotation
  }
  const before = steps.find((s) => s.rotation === changes.get(id)!.previousRotation)!
  const records = await r.records()
  const context = { project, branch, before, logs: r.walk.input.logs, changes, resolves }
  const result = await checkRotation(records.get(id)!, context)
  if (result.status !== 'cannot-verify' || !result.need.length) return noFetch()
  const persons = result.need.flatMap((need) => (need.kind === 'keylog' ? [need.person] : []))
  if (persons.length === result.need.length) {
    const counted = await approvedBy(records.get(id)!, context)
    if (counted.length + new Set(persons).size < before.policy.threshold) return noFetch()
    return unmet(
      headKeylogText('delegate', delegateTop, [...new Set(persons)].toSorted(compareUtf8)),
      [],
      [...result.need],
    )
  }
  return unmet(headMissingText('delegate', delegateTop), [], [...result.need])
}

// ------------------------------------------------------------------ the freshness

/** Row 13: the freshness against the checkpoint, and the verified answer. */
async function freshness(
  r: Reader,
  release: Release,
  segment: Segment,
  checked: ReleaseCheck,
  usableUntil: string | null,
  cp: ScopeCheckpoint | null,
): Promise<ScopeCheck> {
  const { project, branch, releaseId } = r
  const policy = checked.policy!
  const rotation = checked.rotation ?? null
  const verified = (fresh: 'unknown' | 'same' | 'next', checkpoint: ScopeCheckpoint): ScopeCheck => ({
    status: 'verified',
    freshness: fresh,
    checkpoint,
    usableUntil,
    policy,
    warnings: checked.warnings ?? [],
  })
  const next: ScopeCheckpoint = { id: releaseId, sequence: release.sequence, rotation, segment: segment.opener }
  if (cp === null) return verified('unknown', next)
  if (cp.id === releaseId) {
    // The re-check of the accepted release: the checkpoint must be the one that this release gives. Its rotation
    // needs no test here: with the segment of the release the release check got the checkpoint, and it verifies
    // only when the step of the checkpoint is the step of the release.
    if (cp.sequence !== next.sequence || cp.segment !== next.segment)
      return invalid('D-RELEASE', CHECKPOINT_INVALID_TEXT)
    return verified('same', cp)
  }
  if (release.sequence < cp.sequence) return invalid('D-FORK', FORK_OLDER_TEXT)
  if (release.sequence === cp.sequence) return invalid('D-FORK', forkSameText(cp.sequence))
  if (release.sequence - cp.sequence > SCOPE_LIMITS.later)
    return cannot('D-JUMP', jumpFarText(release.sequence, cp.sequence), [])
  const down = await r.down(release.previous!, release.sequence - 1, cp.sequence, releaseId, cp.id)
  if (down.status === 'missing')
    return cannot('D-JUMP', jumpMissingText(cp.sequence, release.sequence), [{ kind: 'record', id: down.id }])
  if (down.status === 'unusable')
    return invalid('D-FORK', wrongLinkText(down.namer, down.id, down.sequence, project, branch))
  if (down.id !== cp.id) return invalid('D-FORK', forkText(cp.id))
  return verified('next', next)
}

/** May a holder keep or show the answer at `now`? Only a verified answer before its `usableUntil`. */
export function mayKeep(check: ScopeCheck, now: Date): boolean {
  return check.status === 'verified' && (check.usableUntil === null || now.getTime() < Date.parse(check.usableUntil))
}
