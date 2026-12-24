/**
 * The walk of a scope (`followScope`): from the pinned root to the chain of the grants and revokes of one scope.
 * The guide: docs/packages/protocol/scope.md.
 *
 * The walk reads, in this order:
 *
 * 1. the role of the project and the pin of the root;
 * 2. the two limits of the input: the records (junk included), then the heads;
 * 3. the walk of owners of the root place from the first policy of the pin (`followPolicy`). Its top step is the
 *    TOP of the reader;
 * 4. the forms of the records and the heads. Junk is ignored before any count or need. A record above the top is
 *    set aside. A record below the top counts toward no limit. In the top version, more than 64 records: the walk
 *    drops each record that no owner of the top step counts, and then answers with the limit when more than 64
 *    remain. Its needs are those of a reader that is behind the root: the pending needs of the root walk, then the
 *    next change of the root;
 * 5. the chain, version by version, from the root version after the last change of owners of the root that leaves
 *    the scope out. A change that carries the scope adds the records of its carry path. A carry path that can never
 *    be complete ends the chain. At the top the walk adds one approved record after the other;
 * 6. the segments of the chain, and the advice list `pending`.
 *
 * Every answer holds the input that it was built from (`input`). A valid walk also holds what the check of a
 * release reads in place of the raw input: the pending needs of the root walk, the held changes of owners of the
 * root, and the ID of every record of the input.
 *
 * All functions here are pure: no clock, no I/O. The caller verifies each key log and merges the copies first.
 */
import { compareUtf8 } from '../../canonical/_domain/canonical.ts'
import { hasGuardianHistory, type LogState } from '../../identity/_domain/keylog.ts'
import { policyId } from './policy.ts'
import { recordId } from './record.ts'
import type { OwnerPolicy, ReleaseSignature } from './release.ts'
import { decodeRotation, followPolicy, MAX_RECORDS, type PolicyRotation, type Step } from './rotation.ts'
import { poolHeads } from './scope-heads.ts'
import {
  decodeGrant,
  decodeRevoke,
  needKey,
  readerOf,
  SCOPE_LIMITS,
  scopeSlot,
  type DelegateBounds,
  type HeadFile,
  type Need,
  type RootRef,
  type ScopeGrant,
  type ScopeHead,
  type ScopeRevoke,
} from './scope-records.ts'

/** The codes of the answers of a scope. Each code is a public value of the interface. */
export type ScopeCode =
  | 'D-ROLE'
  | 'D-NO-ROOT'
  | 'D-LIMIT'
  | 'D-ROOT'
  | 'D-CARRY-NEED'
  | 'D-CONFLICT'
  | 'D-PLACE'
  | 'D-DROPPED'
  | 'D-ENDED'
  | 'D-STALE'
  | 'D-NONE'
  | 'D-NOT-COVERED'
  | 'D-OFF-CUT'
  | 'D-CUT-CHAIN'
  | 'D-CLOCK'
  | 'D-EXPIRED'
  | 'D-ANCHORED'
  | 'D-NO-HEAD'
  | 'D-HEAD-NEED'
  | 'D-CUT'
  | 'D-BOUNDS'
  | 'D-RELEASE'
  | 'D-JUMP'
  | 'D-FORK'
  | 'D-USABLE'

/** A grant or a revoke. */
export type ScopeRecord = ScopeGrant | ScopeRevoke

/**
 * The release numbers that one delegate covers. `end` is null while the segment is open. A cut with
 * `validThrough: null` keeps no release of the segment: then `end` is `start - 1` and `endId` is `after`.
 */
export interface Segment {
  /** The ID of the grant that opened the segment. */
  opener: string
  /** The ID of the live grant: the opener, or its last renewal. */
  live: string
  /** The delegate that the opener names, with its policy ID. */
  delegate: OwnerPolicy
  /** The bounds of the live grant. */
  rotation: DelegateBounds | null
  /** The number of the first release of the segment. */
  start: number
  /** The ID of the release before the first release of the segment (number `start - 1`), or null. */
  after: string | null
  /** The number of the last kept release, or null while the segment is open. */
  end: number | null
  /** The ID of the last kept release, or null. */
  endId: string | null
  /** The kind of the record that closed the segment, or null while it is open. */
  closedBy: 'grant' | 'revoke' | null
}

/**
 * A head of this root in exact form. Copies of one head (the same bytes) are one item: the signature items of all
 * copies are pooled, each distinct item one time, sorted by person, then key, then signature (UTF-8 bytes). The walk
 * counts no signature.
 */
export interface WalkHead {
  id: string
  head: ScopeHead
  bytes: Uint8Array
  signatures: ReleaseSignature[]
}

/** The answer of a walk that gives a chain. */
export interface ScopeWalkValid {
  status: 'valid'
  /** The steps of the walk of owners of the root place; the last one is the top. */
  rootSteps: Step[]
  /** The record IDs on the chain, from the oldest. */
  chain: string[]
  /** Every exact-form grant and revoke of this root and scope that the reader holds, by ID, before the drop. */
  records: ReadonlyMap<string, ScopeRecord>
  /** The IDs of the records of the top version that the walk kept, in ascending order. */
  kept: string[]
  segments: Segment[]
  /** Each record ID that a change of the root voided by leaving the scope out, with the ID of the last such change. */
  dropped: ReadonlyMap<string, string>
  /** The ID of the change of owners of the root whose carry ended the chain, or null. */
  ended: string | null
  /** Advice for a status page and a tool only: no check reads it. Each need one time, sorted by `needKey`. */
  pending: Need[]
  /** The heads of this root in exact form, one item for each head ID, in ascending order of the ID. */
  heads: WalkHead[]
  root: RootRef
  /** The pending needs of the walk of owners of the root, as `followPolicy` gives them. */
  rootPending: Need[]
  /**
   * Each held change of owners of the root place and its chain in exact form, approved or not: its ID and its
   * version. In ascending order of the ID.
   */
  rootChanges: ReadonlyMap<string, number>
  /** The statement ID of every item of the input `records`, junk included. */
  recordIds: ReadonlySet<string>
  /** The input that the walk was built from. */
  input: ScopeInput
}

/** The answer of a walk that gives no chain. `need` is empty unless the status is `cannot-verify`. */
export interface ScopeWalkRefused {
  status: 'invalid' | 'cannot-verify' | 'conflict'
  code: ScopeCode
  reason: string
  need: Need[]
  ids: string[]
  /** The input that the walk was built from. */
  input: ScopeInput
}

export type ScopeWalk = ScopeWalkValid | ScopeWalkRefused

/** The input of the walk. `logs` holds the verified key logs, merged by the caller (`mergeLogs`). */
export interface ScopeInput {
  pin: { project: string; branch: string; first: OwnerPolicy } | null
  records: readonly Uint8Array[]
  heads: readonly HeadFile[]
  logs: ReadonlyMap<string, LogState>
  project: string
  branch: string
  follow: readonly string[]
}

// ------------------------------------------------------------------ the texts

/** The project has no role prefix. */
export const noRoleText = (project: string) =>
  `The project ${project} has no role. Only software:<name> and registry:<name> have grants.`
/** The project has a role prefix and a name that is not valid. */
export const roleNameText = (project: string) =>
  `The project ${project} has a role prefix but not a valid name. A name has 1 to 64 of a-z, 0-9, '.', '_' and '-'.`
/** The pinned root place has a role prefix. */
export const ROOT_ROLE_TEXT = 'The root cannot be a project with a role.'
/** The program holds no root. */
export const noRootText = (project: string) =>
  `This program holds no root for ${project}. Use a build of the program that holds the root.`
/** More records than a walk reads, junk included. */
export const LIMIT_RECORDS_TEXT = `The reader got more than ${MAX_RECORDS} records. This is the limit. Remove the files that do not belong.`
/** More heads than a walk reads. */
export const LIMIT_HEADS_TEXT = `The reader got more than ${SCOPE_LIMITS.headsRead} heads. This is the limit. Remove the files that do not belong.`
/**
 * More than 64 counted records of one scope in the top version of the root. A reader that is behind the root can
 * count the records of a retired owner: the next change of the root voids them, so the text names the fetch first.
 */
export const limitTopText = (project: string, branch: string) =>
  `The root owners approved more than ${SCOPE_LIMITS.records} records of ${project} ${branch} in one version of the root. ` +
  'If this reader holds an old copy of the root, get its newer changes: xpscapes verify --fetch. Else tell the root ' +
  'owners: only a change of owners of the root can move past this.'
/** The walk of owners of the root gave no steps: its text after this prefix. */
export const rootWalkText = (reason: string) => 'The root: ' + reason
/** A carry path names a record that the reader does not hold. */
export const carryRecordText = (change: string, tip: string, id: string) =>
  `The change ${change} of the root carries ${tip}. This reader does not hold ${id}.`
/** A record of a carry path is short of approval, and newer key logs can complete it. */
export const carryKeylogText = (count: number, threshold: number, id: string, persons: readonly string[]) =>
  `${count} of ${threshold} owners of the root approved ${id}. This reader needs a newer key log of ` +
  `${persons.join(', ')}. Get them: xpscapes verify --fetch.`
/** Two or more approved records take one position of the chain at the top. */
export const scopeConflictText = (ids: readonly string[], project: string, branch: string) =>
  `${ids.length} records of the root take the same position of ${project} ${branch}: ${ids.join(', ')}. ` +
  'Choose the one you accept: xpscapes owners follow <id>. Do not trust a release of this scope until then.'

// ------------------------------------------------------------------ helpers

/** A walk with no `input` yet: `followScope` adds it to every answer. */
type Bare = Omit<ScopeWalkValid, 'input'> | Omit<ScopeWalkRefused, 'input'>

const refused = (
  status: ScopeWalkRefused['status'],
  code: ScopeCode,
  reason: string,
  need: Need[] = [],
  ids: string[] = [],
): Omit<ScopeWalkRefused, 'input'> => ({ status, code, reason, need, ids })

/** Each need one time (by `needKey`), in the given order. */
function onceEach(list: readonly Need[]): Need[] {
  const seen = new Set<string>()
  return list.filter((need) => {
    const key = needKey(need)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** Each need one time, sorted by the UTF-8 bytes of `needKey`. */
function needList(list: readonly Need[]): Need[] {
  const byKey = new Map(list.map((need) => [needKey(need), need]))
  return [...byKey.keys()].toSorted(compareUtf8).map((key) => byKey.get(key)!)
}

const sameRoot = (a: RootRef, b: RootRef) => a.project === b.project && a.branch === b.branch && a.chain === b.chain

/** A grant or a revoke in exact form, or undefined for any other bytes. */
function scopeRecord(bytes: Uint8Array): ScopeRecord | undefined {
  try {
    return decodeGrant(bytes)
  } catch {
    // Not a grant: try a revoke.
  }
  try {
    return decodeRevoke(bytes)
  } catch {
    return undefined
  }
}

/**
 * The approval of a record by the owners of one root step, by the rule of the first item in a slot: an owner
 * COUNTS the record when, in the log that the reader holds, the first entry with an item in the slot of the record
 * holds exactly one such item, and it is this record. `missing`: the owners with no item in the slot, and the owners
 * whose log the reader lacks. A newer key log can add an approval only for them.
 */
function approval(
  id: string,
  slot: string,
  owners: readonly string[],
  logs: ReadonlyMap<string, LogState>,
  forbidGuardians = true,
) {
  let count = 0
  const missing: string[] = []
  for (const owner of owners) {
    const log = logs.get(owner)
    if (log && forbidGuardians && hasGuardianHistory(log)) continue
    let first: { id: string }[] | undefined
    for (const { entry } of log?.entries ?? []) {
      const items = (entry.anchors ?? []).filter((item) => item.slot === slot)
      if (items.length) {
        first = items
        break
      }
    }
    if (first === undefined) missing.push(owner)
    else if (first.length === 1 && first[0]!.id === id) count++
  }
  return { count, missing }
}

/** True when the bounds `next` are the bounds `before` or wider. No bounds (null) are the narrowest. */
function widens(before: DelegateBounds | null, next: DelegateBounds | null): boolean {
  if (next === null) return before === null
  if (before === null) return true
  return (
    before.allowedOwners.every((owner) => next.allowedOwners.includes(owner)) &&
    next.minThreshold <= before.minThreshold
  )
}

/** The segments of a chain, built one record at a time. */
class Segments {
  readonly list: Segment[] = []

  /** The open segment, or undefined. */
  open(): Segment | undefined {
    const last = this.list.at(-1)
    return last && last.closedBy === null ? last : undefined
  }

  async add(id: string, record: ScopeRecord): Promise<void> {
    const open = this.open()
    if (record.kind === 'scope-revoke') {
      if (open) close(open, record)
      return
    }
    const delegate = {
      id: await policyId(record.delegate),
      ...record.delegate,
    } as OwnerPolicy
    if (
      open &&
      record.validThrough === null &&
      delegate.id === open.delegate.id &&
      widens(open.rotation, record.rotation)
    ) {
      // A renewal: it replaces the live grant and its bounds, nothing else.
      open.live = id
      open.rotation = record.rotation
      return
    }
    let start: number
    let after: string | null
    if (open) {
      close(open, record)
      start = open.end! + 1
      after = open.endId
    } else {
      const last = this.list.at(-1)
      if (last) {
        start = last.end! + 1
        after = last.endId
      } else {
        start = record.validThrough === null ? 0 : record.validThrough.sequence + 1
        after = record.validThrough === null ? null : record.validThrough.id
      }
    }
    this.list.push({
      opener: id,
      live: id,
      delegate,
      rotation: record.rotation,
      start,
      after,
      end: null,
      endId: null,
      closedBy: null,
    })
  }
}

/** A record ends the open segment at its `validThrough`; with null it keeps no release of it. */
function close(segment: Segment, record: ScopeRecord): void {
  if (record.validThrough === null) {
    segment.end = segment.start - 1
    segment.endId = segment.after
  } else {
    segment.end = record.validThrough.sequence
    segment.endId = record.validThrough.id
  }
  segment.closedBy = record.kind === 'scope-revoke' ? 'revoke' : 'grant'
}

/**
 * The rules of a chain for a record after the tip: after a revoke only a grant with `validThrough: null`; a cut is
 * never below the start of the open segment. True when the record may follow.
 */
function mayFollow(record: ScopeRecord, tip: ScopeRecord | undefined, segments: Segments): boolean {
  if (tip === undefined) return true
  if (tip.kind === 'scope-revoke') return record.kind === 'scope-grant' && record.validThrough === null
  const open = segments.open()
  return record.validThrough === null || open === undefined || record.validThrough.sequence >= open.start
}

/**
 * The approval of a grant or a revoke by the owners of one root step (the rule of the first item in a slot), for the
 * check of a release: the count of the owners whose first item in the slot of the record is this record alone, and
 * the owners with no item in that slot (or whose log the reader lacks).
 */
export async function scopeApproval(
  id: string,
  record: ScopeRecord,
  owners: readonly string[],
  logs: ReadonlyMap<string, LogState>,
  forbidGuardians = true,
): Promise<{ count: number; missing: string[] }> {
  return approval(id, await scopeSlot(record), owners, logs, forbidGuardians)
}

/**
 * May `record` follow the chain `prefix` (record IDs from the oldest, each in `records`)? After a revoke only a grant
 * with `validThrough: null`; a cut is never below the start of the open segment.
 */
export async function chainAllows(
  record: ScopeRecord,
  prefix: readonly string[],
  records: ReadonlyMap<string, ScopeRecord>,
): Promise<boolean> {
  const segments = new Segments()
  for (const id of prefix) await segments.add(id, records.get(id)!)
  return mayFollow(record, prefix.length ? records.get(prefix.at(-1)!) : undefined, segments)
}

// ------------------------------------------------------------------ the walk

/**
 * The walk of one scope under its pinned root. It never throws for an answer. A walk that is not valid has a code,
 * a reason, and the needs (cannot-verify) or the IDs (conflict).
 *
 * Work: the walk of owners of the root (`followPolicy`), one decoder of each record and each head, one hash of each
 * record and head, and the slots of the records that the chain reads: at most 64 on each carry path and the records
 * of the top version.
 */
export async function followScope(input: ScopeInput): Promise<ScopeWalk> {
  return { ...(await walkScope(input)), input } as ScopeWalk
}

async function walkScope(input: ScopeInput): Promise<Bare> {
  const { pin, project, branch, logs, follow } = input
  // The role and the pin.
  const reader = readerOf(project)
  if (reader === 'plain') return refused('invalid', 'D-ROLE', noRoleText(project))
  if (reader === 'bad') return refused('invalid', 'D-ROLE', roleNameText(project))
  if (pin === null) return refused('cannot-verify', 'D-NO-ROOT', noRootText(project))
  if (readerOf(pin.project) !== 'plain') return refused('invalid', 'D-ROLE', ROOT_ROLE_TEXT)
  // The two limits of the input: only the first limit passed is named.
  if (input.records.length > MAX_RECORDS) return refused('cannot-verify', 'D-LIMIT', LIMIT_RECORDS_TEXT)
  if (input.heads.length > SCOPE_LIMITS.headsRead) return refused('cannot-verify', 'D-LIMIT', LIMIT_HEADS_TEXT)
  // The walk of owners of the root place.
  const rootWalk = await followPolicy({
    first: pin.first,
    records: input.records,
    logs,
    project: pin.project,
    branch: pin.branch,
    follow,
  })
  if (rootWalk.status === 'conflict')
    return refused('conflict', 'D-ROOT', rootWalkText(rootWalk.reason), [], rootWalk.ids)
  if (rootWalk.status === 'cannot-verify')
    return refused('cannot-verify', 'D-ROOT', rootWalkText(rootWalk.reason), rootWalk.need)
  if (rootWalk.status === 'invalid') return refused('invalid', 'D-ROOT', rootWalkText(rootWalk.reason))
  const rootSteps = rootWalk.steps
  const topStep = rootSteps.at(-1)!
  const top = topStep.version
  const root: RootRef = {
    project: pin.project,
    branch: pin.branch,
    chain: pin.first.id,
  }

  // The forms on the bytes. Junk is ignored before any count or need.
  const held = new Map<string, Uint8Array>()
  for (const bytes of input.records) if (bytes instanceof Uint8Array) held.set(await recordId('stmt1', bytes), bytes)
  const found: [string, ScopeRecord][] = []
  for (const [id, bytes] of held) {
    const record = scopeRecord(bytes)
    if (record && sameRoot(record.root, root) && record.project === project && record.branch === branch)
      found.push([id, record])
  }
  const records = new Map(found.toSorted(([a], [b]) => compareUtf8(a, b)))
  // The held changes of owners of the root place and its chain, approved or not.
  const changes: [string, number][] = []
  for (const [id, bytes] of held) {
    try {
      const change = decodeRotation(bytes)
      if (change.project === root.project && change.branch === root.branch && change.chain === root.chain)
        changes.push([id, change.version])
    } catch {
      // Not a change of owners.
    }
  }
  const rootChanges = new Map(changes.toSorted(([a], [b]) => compareUtf8(a, b)))

  // The changes of the root, by version: the change v -> v + 1 is the rotation of the step of version v + 1.
  const changeOf = new Map<number, { id: string; record: PolicyRotation }>()
  for (const step of rootSteps)
    if (step.rotation !== null)
      changeOf.set(step.version - 1, {
        id: step.rotation,
        record: decodeRotation(held.get(step.rotation)!),
      })
  const stepOf = new Map(rootSteps.map((step) => [step.version, step]))

  // The top version: over 64 records, drop each that no owner of the top step counts; then over 64: the limit.
  const slots = new Map<string, string>()
  const slot = async (id: string) => {
    let known = slots.get(id)
    if (known === undefined) {
      known = await scopeSlot(records.get(id)!)
      slots.set(id, known)
    }
    return known
  }
  let kept = [...records].filter(([, r]) => r.rootVersion === top).map(([id]) => id)
  if (kept.length > SCOPE_LIMITS.records) {
    const counted: string[] = []
    for (const id of kept)
      if (approval(id, await slot(id), topStep.policy.owners, logs, topStep.policy.forbidGuardians !== false).count > 0)
        counted.push(id)
    kept = counted
  }
  if (kept.length > SCOPE_LIMITS.records)
    // The pending needs of the root walk, then the next change of the root: each one time, in this order.
    return refused(
      'cannot-verify',
      'D-LIMIT',
      limitTopText(project, branch),
      onceEach([...rootWalk.pending, { kind: 'change', version: top + 1 }]),
    )

  // The heads of this root in exact form: one item for each head ID, the signature items of its copies pooled.
  const heads = await poolHeads(input.heads, root)

  // The omissions: a change v -> v + 1 with no item of this scope voids every record of version <= v.
  const dropped = new Map<string, string>()
  let lastOmission = 0
  const tips = new Map<number, string>()
  for (let v = 1; v < top; v++) {
    const change = changeOf.get(v)!
    const item = change.record.carryDelegations.find((c) => c.project === project && c.branch === branch)
    if (item) {
      tips.set(v, item.tip)
      continue
    }
    lastOmission = v
    for (const [id, record] of records) if (record.rootVersion <= v) dropped.set(id, change.id)
  }

  // The chain, from the root version after the last omission. Nothing before it is read.
  const chain: string[] = []
  const segments = new Segments()
  const pending: Need[] = []
  let ended: string | null = null
  const tipRecord = () => (chain.length ? records.get(chain.at(-1)!) : undefined)
  const append = async (id: string) => {
    chain.push(id)
    await segments.add(id, records.get(id)!)
  }
  for (let v = lastOmission + 1; v < top && ended === null; v++) {
    const change = changeOf.get(v)!.id
    const tip = tips.get(v)!
    const chainTip = chain.at(-1) ?? null
    if (tip === chainTip) continue
    // The carry path, walked back from the carried tip. The length test comes before the lookup.
    const path: string[] = []
    let at: string | null = tip
    while (at !== null && at !== chainTip) {
      if (path.length >= SCOPE_LIMITS.carryPath) {
        ended = change
        break
      }
      const record = records.get(at)
      if (record === undefined) {
        if (held.has(at)) ended = change
        else
          return refused('cannot-verify', 'D-CARRY-NEED', carryRecordText(change, tip, at), [
            { kind: 'record', id: at },
          ])
        break
      }
      if (record.rootVersion !== v) {
        ended = change
        break
      }
      path.unshift(at)
      at = record.previous
    }
    if (ended !== null) break
    // The path reaches the start while the chain has a tip: it does not lead to the chain tip.
    if (at === null && chainTip !== null) {
      ended = change
      break
    }
    const owners = stepOf.get(v)!.policy
    for (const id of path) {
      const record = records.get(id)!
      if (!mayFollow(record, tipRecord(), segments)) {
        ended = change
        break
      }
      const { count, missing } = approval(id, await slot(id), owners.owners, logs, owners.forbidGuardians !== false)
      if (count < owners.threshold) {
        if (count + missing.length < owners.threshold) {
          ended = change
          break
        }
        return refused(
          'cannot-verify',
          'D-CARRY-NEED',
          carryKeylogText(count, owners.threshold, id, missing),
          needList(missing.map((person) => ({ kind: 'keylog', person }))),
        )
      }
      await append(id)
    }
  }

  // The top: one approved candidate after the other.
  if (ended === null) {
    for (;;) {
      const after = chain.at(-1) ?? null
      const approved: string[] = []
      for (const id of kept) {
        const record = records.get(id)!
        if (record.previous !== after || !mayFollow(record, tipRecord(), segments)) continue
        const { count, missing } = approval(
          id,
          await slot(id),
          topStep.policy.owners,
          logs,
          topStep.policy.forbidGuardians !== false,
        )
        if (count >= topStep.policy.threshold) approved.push(id)
        else for (const person of missing) pending.push({ kind: 'keylog', person })
      }
      if (!approved.length) break
      let next = approved[0]!
      if (approved.length > 1) {
        const chosen = approved.filter((id) => follow.includes(id))
        if (chosen.length !== 1)
          return refused('conflict', 'D-CONFLICT', scopeConflictText(approved, project, branch), [], approved)
        next = chosen[0]!
      }
      await append(next)
    }
    if ([...records.values()].some((record) => record.rootVersion > top))
      pending.push({ kind: 'change', version: top + 1 })
  }

  return {
    status: 'valid',
    rootSteps,
    chain,
    records,
    kept,
    segments: segments.list,
    dropped,
    ended,
    pending: needList(pending),
    heads,
    root,
    rootPending: rootWalk.pending,
    rootChanges,
    recordIds: new Set(held.keys()),
  }
}
