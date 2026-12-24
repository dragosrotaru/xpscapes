/**
 * Shared head-need evaluation helpers for the last live row of `verifyScoped` (`scope-check.ts`) and the unmet-head
 * 422 response of `nodeTakeHead` (`scope-heads.ts`). Both callers run the same rules so their needs never drift.
 *
 * All functions here are pure: no clock, no I/O.
 */
import { compareUtf8 } from '../../canonical/_domain/canonical.ts'
import { hasGuardianHistory, type LogState } from '../../identity/_domain/keylog.ts'
import { recordId } from './record.ts'
import {
  approvedBy,
  checkRotation,
  decodeResolve,
  decodeRotation,
  slotOf,
  type PolicyResolve,
  type PolicyRotation,
  type Step,
} from './rotation.ts'
import { needKey, SCOPE_LIMITS, type Need, type RootRef } from './scope-records.ts'
import {
  chainAllows,
  scopeApproval,
  scopeConflictText,
  type ScopeCode,
  type ScopeWalkValid,
  type Segment,
} from './scope-walk.ts'

const FETCH = 'xpscapes verify --fetch'
const named = (id: string | null) => id ?? 'none'

// ------------------------------------------------------------------ texts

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

// ------------------------------------------------------------------ small helpers

/** Each need one time (by `needKey`), in the given order. */
export function uniqueNeeds(list: readonly Need[]): Need[] {
  const seen = new Set<string>()
  return list.filter((need) => {
    const key = needKey(need)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** Each need one time, sorted by the UTF-8 bytes of `needKey`. */
export const sortedNeeds = (list: readonly Need[]): Need[] =>
  uniqueNeeds(list).toSorted((a, b) => compareUtf8(needKey(a), needKey(b)))

/** Key log needs that the scope reader makes itself: no `after`, sorted by person, each one time. */
export const keylogNeeds = (persons: Iterable<string>): Need[] =>
  [...new Set(persons)].toSorted(compareUtf8).map((person) => ({ kind: 'keylog', person }))

/**
 * The IDs that a list of owners anchored first in one slot (the rule of the first item: an owner's first entry with
 * an item in the slot counts only when it holds exactly one such item), with the count of each, and the owners with
 * no item in the slot (or whose log the reader lacks).
 */
export function firstItems(
  owners: readonly string[],
  logs: ReadonlyMap<string, LogState>,
  slot: string,
  forbidGuardians = true,
) {
  const counts = new Map<string, number>()
  const none: string[] = []
  for (const owner of new Set(owners)) {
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
    if (first === undefined) none.push(owner)
    else if (first.length === 1) counts.set(first[0]!.id, (counts.get(first[0]!.id) ?? 0) + 1)
  }
  return { counts, none: none.toSorted(compareUtf8) }
}

/** The slot of the next change of owners of a place after the step `top`. */
export const nextChangeSlot = (project: string, branch: string, chain: string, top: Step) =>
  slotOf({
    kind: 'policy-rotate',
    project,
    branch,
    chain,
    version: top.version + 1,
    previousRotation: top.rotation,
  } as PolicyRotation)

// ------------------------------------------------------------------ outcomes

/** The outcome of one counted head or part of a head. */
export type HeadOutcome =
  | { status: 'met' }
  | { status: 'conflict'; code: ScopeCode; reason: string; ids: string[] }
  | { status: 'unmet'; reason: string; root: Need[]; scope: Need[] }

/** A head that is not met: its text, its needs of the root and its needs of the scope. */
export const unmetOutcome = (reason: string, root: Need[], scope: Need[]): HeadOutcome => ({
  status: 'unmet',
  reason,
  root,
  scope,
})

/** Outcome of the root part of a head when `rootTop` is not on the reader's or holder's root walk. */
export async function rootPartOutcome(
  ctx: {
    root: RootRef
    rootSteps: readonly Step[]
    rootChanges: ReadonlyMap<string, number>
    rootPending: readonly Need[]
    logs: ReadonlyMap<string, LogState>
    holds: (id: string) => boolean
  },
  rootTop: string,
  top: Step,
  headNeed: Need,
): Promise<HeadOutcome> {
  const version = ctx.rootChanges.get(rootTop)
  if (version !== undefined && version <= top.version) {
    const ours = ctx.rootSteps[version - 1]?.rotation ?? null
    return {
      status: 'conflict',
      code: 'D-ROOT',
      reason: headRootConflictText(rootTop, ours),
      ids: [rootTop, ours ?? rootTop].filter((x, i, a) => a.indexOf(x) === i).toSorted(compareUtf8),
    }
  }
  if (version !== undefined) {
    // The next change of the root, a key log of each top owner with no item in its slot, and the pending needs
    // of the root walk that name none of those owners (the key log of a new owner whose join it cannot check).
    const slot = await nextChangeSlot(ctx.root.project, ctx.root.branch, ctx.root.chain, top)
    const { none } = firstItems(top.policy.owners, ctx.logs, slot, top.policy.forbidGuardians !== false)
    const pending = ctx.rootPending.filter((need) => need.kind !== 'keylog' || !none.includes(need.person))
    return unmetOutcome(
      headMissingText('root', rootTop),
      [{ kind: 'change', version: top.version + 1 }, ...keylogNeeds(none), ...pending],
      [],
    )
  }
  if (ctx.holds(rootTop)) return unmetOutcome(headNoFetchText('root', rootTop), [headNeed], [])
  return unmetOutcome(headMissingText('root', rootTop), [{ kind: 'record', id: rootTop }], [])
}

/**
 * Outcome for a head tip that is not on the scope chain. The 64-step limit check comes before any lookup of an ID
 * that is not held.
 */
export async function tipPartOutcome(
  walk: ScopeWalkValid,
  tip: string,
  top: Step,
  headNeed: Need,
  holds: (id: string) => boolean,
): Promise<HeadOutcome> {
  const { project, branch } = walk.input
  const chain = walk.chain
  const noFetch = () => unmetOutcome(headNoFetchText('record', tip), [], [headNeed])
  // Walk back from the tip through held records of this scope that are not on the chain, at most 64 steps.
  const path: string[] = []
  let at: string | null = tip
  while (at !== null && !chain.includes(at)) {
    if (path.length >= SCOPE_LIMITS.carryPath) return noFetch()
    const record = walk.records.get(at)
    if (record === undefined) {
      if (holds(at)) return noFetch()
      return unmetOutcome(headMissingText('record', at), [], [{ kind: 'record', id: at }])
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
  const { count, missing } = await scopeApproval(
    firstId,
    first,
    top.policy.owners,
    walk.input.logs,
    top.policy.forbidGuardians !== false,
  )
  const approved = count >= top.policy.threshold
  if (approved && mine !== undefined && walk.input.follow.includes(mine)) {
    const ids = [mine, firstId].toSorted(compareUtf8)
    return { status: 'conflict', code: 'D-CONFLICT', reason: scopeConflictText(ids, project, branch), ids }
  }
  if (!approved && missing.length && count + missing.length >= top.policy.threshold) {
    const persons = missing.toSorted(compareUtf8)
    return unmetOutcome(headKeylogText('record', firstId, persons), [], keylogNeeds(persons))
  }
  return noFetch()
}

/** Outcome for a head delegateTop that is not on the valid raw delegate walk of its tip's segment. */
export async function delegateTopPartOutcome(o: {
  segment: Segment
  steps: readonly Step[]
  delegateTop: string
  headNeed: Need
  records: ReadonlyMap<string, Uint8Array>
  logs: ReadonlyMap<string, LogState>
  holds: (id: string) => boolean
  project: string
  branch: string
}): Promise<HeadOutcome> {
  const { segment, steps, delegateTop, headNeed, records, logs, holds, project, branch } = o
  const noFetch = () => unmetOutcome(headNoFetchText('delegate', delegateTop), [], [headNeed])
  if (!holds(delegateTop))
    return unmetOutcome(headMissingText('delegate', delegateTop), [], [{ kind: 'record', id: delegateTop }])
  // The held changes and resolves of the place of the scope and the chain of the delegate.
  const chain = segment.delegate.id
  const changes = new Map<string, PolicyRotation>()
  const resolves = new Map<string, PolicyResolve>()
  for (const [id, bytes] of records) {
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
      if (holds(id)) return noFetch()
      return unmetOutcome(headMissingText('delegate', delegateTop), [], [{ kind: 'record', id }])
    }
    const before = steps.find((s) => s.rotation === change.previousRotation)
    if (before !== undefined) break
    if (change.previousRotation === null) return noFetch()
    id = change.previousRotation
  }
  const before = steps.find((s) => s.rotation === changes.get(id)!.previousRotation)!
  const context = { project, branch, before, logs, changes, resolves }
  const result = await checkRotation(records.get(id)!, context)
  if (result.status !== 'cannot-verify' || !result.need.length) return noFetch()
  const persons = result.need.flatMap((need) => (need.kind === 'keylog' ? [need.person] : []))
  if (persons.length === result.need.length) {
    const counted = await approvedBy(records.get(id)!, context)
    if (counted.length + new Set(persons).size < before.policy.threshold) return noFetch()
    return unmetOutcome(
      headKeylogText('delegate', delegateTop, [...new Set(persons)].toSorted(compareUtf8)),
      [],
      [...result.need],
    )
  }
  return unmetOutcome(headMissingText('delegate', delegateTop), [], [...result.need])
}

/** Indexes a list of record byte arrays by statement ID. */
export async function indexRecords(list: readonly Uint8Array[]): Promise<Map<string, Uint8Array>> {
  const map = new Map<string, Uint8Array>()
  for (const bytes of list) if (bytes instanceof Uint8Array) map.set(await recordId('stmt1', bytes), bytes)
  return map
}
