import {
  SCOPE_LIMITS,
  chainAllows,
  compareUtf8,
  decodeRotation,
  recordId,
  scopeSlot,
  slotOf,
  type Carry,
  type DelegateBounds,
  type LogState,
  type PolicyRotation,
  type RootRef,
  type ScopeGrant,
  type ScopeRecord,
  type ScopeWalkValid,
  type Segment,
  type Step,
} from '../../../deps.ts'
import { SCOPE_REFUSE } from './refusals.ts'

/**
 * Pure domain rules for scopes: time formatting, bounds widening, renewal detection,
 * carry delegation validation, and anchor-slot alarm checks.
 *
 * Pure module: no I/O, no clock (every time comes in as an argument).
 */

export const DAY_MS = 86_400_000
export const MAX_GRANT_DAYS = 399
export const MAX_HEAD_DAYS = 29
export const DEFAULT_HEAD_DAYS = 14
export const MAX_CLOCK_DRIFT_MS = 5 * 60 * 1000
export const RENEW_WARN_RECORDS = 56

/** Formats a Date as exact `YYYY-MM-DDTHH:MM:SSZ` (whole seconds, UTC). */
export function formatScopeTime(date: Date): string {
  const wholeSeconds = Math.floor(date.getTime() / 1000) * 1000
  return new Date(wholeSeconds).toISOString().replace('.000Z', 'Z')
}

/** Returns `now + days` formatted as exact `YYYY-MM-DDTHH:MM:SSZ`. */
export function addDaysTime(now: Date, days: number): string {
  const wholeSeconds = Math.floor(now.getTime() / 1000) * 1000
  return new Date(wholeSeconds + days * DAY_MS).toISOString().replace('.000Z', 'Z')
}

/** True when local clock differs from a node clock by more than 5 minutes. */
export function clockDrifted(localNow: Date, nodeClockMs: number): boolean {
  return Math.abs(localNow.getTime() - nodeClockMs) > MAX_CLOCK_DRIFT_MS
}

/** True when `next` bounds equal or widen `before`. Null bounds are the narrowest (no delegate rotations). */
export function widensBounds(before: DelegateBounds | null, next: DelegateBounds | null): boolean {
  if (next === null) return before === null
  if (before === null) return true
  return (
    before.allowedOwners.every((owner) => next.allowedOwners.includes(owner)) &&
    next.minThreshold <= before.minThreshold
  )
}

/** True when `grant` is a renewal of the open segment `open` (same delegate policy ID, null cut, equal/wider bounds). */
export function isRenewalGrant(open: Segment | undefined, grant: ScopeGrant, delegateId: string): boolean {
  return (
    open !== undefined &&
    open.closedBy === null &&
    grant.validThrough === null &&
    delegateId === open.delegate.id &&
    widensBounds(open.rotation, grant.rotation)
  )
}

/** Sorts carry items strictly ascending by project, then branch (UTF-8 bytes). */
export function sortCarry(items: readonly Carry[]): Carry[] {
  return [...items].toSorted((a, b) => compareUtf8(a.project, b.project) || compareUtf8(a.branch, b.branch))
}

/** Key identifying one scope `(project, branch)`. */
export const scopeKey = (project: string, branch: string): string => JSON.stringify([project, branch])

/**
 * Checks whether a proposed root change omits any active scope without an explicit `--end <p> <b>`.
 * Returns the exact refusal text or null when allowed.
 */
export function validateProposedCarry(
  liveScopes: readonly { project: string; branch: string }[],
  carried: readonly Carry[],
  ended: readonly { project: string; branch: string }[],
): string | null {
  const carriedSet = new Set(carried.map((item) => scopeKey(item.project, item.branch)))
  const endedSet = new Set(ended.map((item) => scopeKey(item.project, item.branch)))
  const sorted = [...liveScopes].toSorted(
    (a, b) => compareUtf8(a.project, b.project) || compareUtf8(a.branch, b.branch),
  )
  for (const scope of sorted) {
    const key = scopeKey(scope.project, scope.branch)
    if (!carriedSet.has(key) && !endedSet.has(key)) {
      return SCOPE_REFUSE.doesNotKeepGrant(scope.project, scope.branch)
    }
  }
  return null
}

/**
 * Finds the chain tip carried into root version `topVersion` for `(project, branch)`,
 * by inspecting the root step rotation of version `topVersion` (which transitions `topVersion - 1 -> topVersion`).
 * Returns null at version 1 or when the scope was omitted at the prior root change.
 */
export async function carriedTipIntoVersion(
  rootSteps: readonly Step[],
  allRecords: readonly Uint8Array[],
  project: string,
  branch: string,
): Promise<string | null> {
  const top = rootSteps.at(-1)
  if (!top || top.version <= 1 || top.rotation === null) return null
  for (const raw of allRecords) {
    if ((await recordId('stmt1', raw)) !== top.rotation) continue
    try {
      const change = decodeRotation(raw)
      const item = change.carryDelegations.find((c) => c.project === project && c.branch === branch)
      return item ? item.tip : null
    } catch {
      return null
    }
  }
  return null
}

/**
 * Validates one `carryDelegations` item `{ project, branch, tip }` on a root change from version `topVersion`
 * to `topVersion + 1`, against the scope walk `walk` at version `topVersion`.
 *
 * Returns null when valid, or the exact refusal text for:
 * - broken carry path (missing record, wrong root version, >64 steps, disconnected from prior tip, chain rules broken, or ended chain);
 * - stale carry tip (grants of `(project, branch)` now end in a different tip).
 */
export async function validateCarryItem(o: {
  item: Carry
  walk: ScopeWalkValid
  topVersion: number
  priorTip: string | null
}): Promise<string | null> {
  const { item, walk, topVersion, priorTip } = o
  const { project, branch, tip } = item
  const fromLabel = priorTip ?? 'none'

  if (walk.ended !== null) {
    return SCOPE_REFUSE.brokenCarryPath(tip, project, branch, fromLabel)
  }

  // Walk back from `tip` to `priorTip` within at most 64 records, every record of version `topVersion`.
  const path: string[] = []
  let at: string | null = tip
  while (at !== null && at !== priorTip) {
    if (path.length >= SCOPE_LIMITS.carryPath) {
      return SCOPE_REFUSE.brokenCarryPath(tip, project, branch, fromLabel)
    }
    const record = walk.records.get(at)
    if (record === undefined || record.rootVersion !== topVersion) {
      return SCOPE_REFUSE.brokenCarryPath(tip, project, branch, fromLabel)
    }
    path.unshift(at)
    at = record.previous
  }
  if (at === null && priorTip !== null) {
    return SCOPE_REFUSE.brokenCarryPath(tip, project, branch, fromLabel)
  }

  // Verify chain rules along the carry path from the prefix up to `priorTip`.
  const prefixEnd = priorTip === null ? 0 : walk.chain.indexOf(priorTip) + 1
  if (priorTip !== null && prefixEnd === 0) {
    return SCOPE_REFUSE.brokenCarryPath(tip, project, branch, fromLabel)
  }
  const prefix = walk.chain.slice(0, prefixEnd)
  const working = [...prefix]
  for (const id of path) {
    const rec = walk.records.get(id)!
    if (!(await chainAllows(rec, working, walk.records))) {
      return SCOPE_REFUSE.brokenCarryPath(tip, project, branch, fromLabel)
    }
    working.push(id)
  }

  // Check if the chain has moved past `tip` in the current root version.
  const currentTip = walk.chain.at(-1) ?? null
  if (currentTip !== null && tip !== currentTip) {
    return SCOPE_REFUSE.staleCarryTip(tip, project, branch, currentTip)
  }

  return null
}

/**
 * Counts first-item anchors in a slot across `owners` using merged `logs`, following the exact
 * first-item-per-slot rule: an owner's first entry with an item in `slot` counts only when that
 * entry holds exactly one item for `slot`.
 */
export function firstSlotCounts(
  owners: readonly string[],
  logs: ReadonlyMap<string, LogState>,
  slot: string,
): Map<string, number> {
  const counts = new Map<string, number>()
  for (const owner of new Set(owners)) {
    let first: { id: string }[] | undefined
    for (const { entry } of logs.get(owner)?.entries ?? []) {
      const items = (entry.anchors ?? []).filter((item) => item.slot === slot)
      if (items.length) {
        first = items
        break
      }
    }
    if (first !== undefined && first.length === 1) {
      const id = first[0]!.id
      counts.set(id, (counts.get(id) ?? 0) + 1)
    }
  }
  return counts
}

/**
 * Returns the smallest unheld record ID anchored at `threshold` in `slot`, or undefined if no alarm fires.
 */
export function unheldAlarmId(
  owners: readonly string[],
  threshold: number,
  logs: ReadonlyMap<string, LogState>,
  slot: string,
  heldIds: ReadonlySet<string>,
): string | undefined {
  const counts = firstSlotCounts(owners, logs, slot)
  return [...counts]
    .filter(([id, count]) => count >= threshold && !heldIds.has(id))
    .map(([id]) => id)
    .toSorted(compareUtf8)[0]
}

/** Slot of the next policy rotation after `top` for `(project, branch, chain)`. */
export function nextRotationSlot(project: string, branch: string, chain: string, top: Step): Promise<string> {
  return slotOf({
    kind: 'policy-rotate',
    project,
    branch,
    chain,
    version: top.version + 1,
    previousRotation: top.rotation,
  } as PolicyRotation)
}

/** Slot of the next scope record after `tip` in `rootVersion`. */
export function nextScopeRecordSlot(
  root: RootRef,
  rootVersion: number,
  project: string,
  branch: string,
  tip: string | null,
): Promise<string> {
  return scopeSlot({
    v: 1,
    kind: 'scope-grant',
    root,
    rootVersion,
    project,
    branch,
    previous: tip,
    validThrough: null,
    delegate: { owners: [], threshold: 1 },
    rotation: null,
    expires: '2027-01-01T00:00:00Z',
  })
}

/** Checks whether the owner's latest key log entry removed a device key (without anchoring records in that entry). */
export function latestEntryRemovedDevice(state: LogState): boolean {
  if (state.entries.length < 2) return false
  const prev = state.entries.at(-2)!.entry
  const curr = state.entries.at(-1)!.entry
  if (curr.anchors && curr.anchors.length > 0) return false
  return prev.devices.some((device) => !curr.devices.includes(device))
}

/** Returns the `expires` time of the live grant (opener or latest renewal) of `segment`. */
export function segmentExpires(walk: ScopeWalkValid, segment: Segment): string {
  const rec = walk.records.get(segment.live)
  if (rec && rec.kind === 'scope-grant') return rec.expires
  const opener = walk.records.get(segment.opener)
  if (opener && opener.kind === 'scope-grant') return opener.expires
  return ''
}

/** Finds a closed segment on `walk` whose delegate policy ID matches `delegateId`, if any. */
export function findEndedDelegateSegment(walk: ScopeWalkValid, delegateId: string): Segment | undefined {
  return walk.segments.find((seg) => seg.closedBy !== null && seg.delegate.id === delegateId)
}

/** Checks whether any record in `records` matches `id` and is a `scope-grant` or `scope-revoke`. */
export function isScopeRecordKind(record: ScopeRecord | PolicyRotation | { kind: string }): record is ScopeRecord {
  return record.kind === 'scope-grant' || record.kind === 'scope-revoke'
}
