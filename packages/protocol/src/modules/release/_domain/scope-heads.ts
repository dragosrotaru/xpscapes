/**
 * The heads of a root: which signatures of a head count, which heads a holder keeps, and in which order. A node,
 * a reader, the creator tool and the companion app call the same functions, so each holder decides in the same
 * way. The guide: docs/packages/protocol/scope.md.
 *
 * The parts, in the order of use:
 *
 * 1. THE POOL (`poolHeads`). Files with the same head bytes are copies of one head. The holder takes each file in
 *    exact form (a junk file is dropped whole; the limit of 16 signature items is the limit of one file), keeps
 *    only the heads of its root, and pools the signature items of all copies: each distinct item one time.
 * 2. THE COUNT (`countedSigners`). The pool counts as one list, under the head signers of the TOP step of the root
 *    walk of the holder and the key logs that it holds NOW. An item counts when its person is a head signer of
 *    that step, its key is a device of the newest entry of the log of that person, and its signature is good. One
 *    device key, one person: a key with good items for two or more persons counts for none, and a head signer whose
 *    log the holder lacks takes part with its key and never counts. The set of a head is the sorted persons who
 *    count. For each of them the holder keeps ONE item.
 * 3. THE RANK (`headRank`): unmet (2), current (1) or stale (0), with the root part first.
 * 4. THE KEEP (`keepHeads`, `holdHeads`): at most 2 heads for one set of counted signers and 16 for a root.
 * 5. AN OFFER (`takeOfferedHeads`) and THE HEAD POST OF A NODE (`nodeTakeHead`).
 *
 * The check of a scope (the live check) counts on the same pool. Only there does a head signer who is an owner or
 * an allowed owner of the delegate of the scope stop counting, and only for the question whether the head COVERS
 * that scope (`coversScope`). The threshold of a head, its set, its rank and its keep never use that rule.
 *
 * All functions here are pure: no clock, no I/O. A time comes in as an argument. The functions that rank and keep
 * get the walks that they need (the root walk, the walk of each scope that the holder follows and the raw walks of
 * its delegates) and read no raw record again. `holderOf` builds those walks from what a holder holds.
 */
import { compareUtf8 } from '../../canonical/_domain/canonical.ts'
import { hasGuardianHistory, keyLine, type LogState } from '../../identity/_domain/keylog.ts'
import { readPublicKey, verifySignature, XPSCAPES_APPLICATION } from '../../identity/_domain/sshsig.ts'
import type { HeadSigners } from './policy.ts'
import { recordId } from './record.ts'
import type { OwnerPolicy, ReleaseSignature } from './release.ts'
import { decodeRotation, followPolicy, type Step, type Walk } from './rotation.ts'
import {
  delegateTopPartOutcome,
  indexRecords,
  rootPartOutcome,
  sortedNeeds,
  tipPartOutcome,
} from './scope-head-needs.ts'
import {
  decodeHead,
  encodeHead,
  HEAD_NAMESPACE,
  SCOPE_LIMITS,
  type HeadFile,
  type Need,
  type RootRef,
  type ScopeHead,
} from './scope-records.ts'
import { followScope, LIMIT_HEADS_TEXT, type ScopeWalk, type Segment, type WalkHead } from './scope-walk.ts'
import { sharedKeys } from './shared.ts'

// ------------------------------------------------------------------ the pool

const sameRoot = (a: RootRef, b: RootRef) => a.project === b.project && a.branch === b.branch && a.chain === b.chain

/** The text of one signature item: two items are the same item when they have the same text. */
const itemText = (s: ReleaseSignature) => JSON.stringify([s.person, s.key, s.signature])

/**
 * The texts of the signature items of a list of files. A node gives the items of its own store as `known` to the
 * count: it checked each of their signatures when it stored them.
 */
export const knownItems = (files: readonly HeadFile[]): Set<string> =>
  new Set(files.flatMap((file) => file.signatures.map(itemText)))

/** The order of signature items: person, then key, then signature, each as UTF-8 bytes. */
const itemOrder = (a: ReleaseSignature, b: ReleaseSignature) =>
  compareUtf8(a.person, b.person) || compareUtf8(a.key, b.key) || compareUtf8(a.signature, b.signature)

/**
 * The heads of the root `root` in a list of files: one item for each head ID, in ascending order of the ID. More
 * than 64 files returns an empty list immediately before any decoding or pooling. A file that is not a head in exact
 * form, or a head of another root, is dropped. The signature items of the copies of one head are pooled: each
 * distinct item (the same person, key and signature text) one time, sorted by person, then key, then signature. A
 * pool holds at most 16 items for each file of the head. It counts no signature.
 */
export async function poolHeads(files: readonly HeadFile[], root: RootRef): Promise<WalkHead[]> {
  if (files.length > SCOPE_LIMITS.headsRead) return []
  const pooled = new Map<string, { head: WalkHead; items: Map<string, ReleaseSignature> }>()
  for (const file of files) {
    let head: ScopeHead
    try {
      head = decodeHead(file)
    } catch {
      continue
    }
    if (!sameRoot(head.root, root)) continue
    const id = await recordId('stmt1', file.bytes)
    const known = pooled.get(id) ?? {
      head: { id, head, bytes: file.bytes, signatures: [] },
      items: new Map<string, ReleaseSignature>(),
    }
    for (const s of file.signatures)
      known.items.set(itemText(s), {
        person: s.person,
        key: s.key,
        signature: s.signature,
      })
    pooled.set(id, known)
  }
  return [...pooled.values()]
    .map(({ head, items }) => ({ ...head, signatures: [...items.values()].toSorted(itemOrder) }))
    .toSorted((a, b) => compareUtf8(a.id, b.id))
}

// ------------------------------------------------------------------ the count

/** The persons who count for one head, the head signers whose log the holder lacks, and the items that it keeps. */
export interface HeadCount {
  /** The set of the head: the sorted persons whose items count. */
  counted: string[]
  /**
   * The sorted head signers of the step with a good item (checked with its key alone) whose key log the holder does
   * not hold. They never count. A newer copy of the logs can change the count only for them.
   */
  missing: string[]
  /**
   * For each counted person, ONE item that counts: the one with the smallest key text, then the smallest signature
   * text (UTF-8 bytes). In ascending order of the person.
   */
  kept: ReleaseSignature[]
}

/**
 * Is the signature of an item good for the bytes of a head, under its key alone? A head is not a human act: a head
 * signer can be an always-on computer. So a signature of a hardware key counts with or without its touch flag and
 * its PIN flag.
 */
async function goodItem(item: ReleaseSignature, key: string, bytes: Uint8Array): Promise<boolean> {
  const result = await verifySignature(item.signature, bytes, {
    namespace: HEAD_NAMESPACE,
    key: readPublicKey(key).blob,
    application: XPSCAPES_APPLICATION,
    present: false,
    verified: false,
  })
  return result.status === 'valid'
}

/**
 * Counts the signature items of a head (one file, or the pool of its copies) under the head signers of the top step
 * of the root walk and the merged key logs of the holder. No head signers: nothing counts.
 *
 * An item takes part when its person is a head signer of that step and is named in the head, and its key is in its
 * one form. Then: with the log of the person, the item is GOOD when its key is a device of the newest entry of the
 * log (a later removal voids it) and its signature is good. With no log, the item takes part with its key when its
 * signature is good under that key, and its person is `missing`. A key with items for two or more persons (good or
 * with no log) counts for none of them. A person counts when one good item has a key that counts. The rule for the
 * owners of a delegate plays no part here.
 *
 * Work: at most one signature check for each distinct item. An item in `known` (its text, `knownItems`) has a
 * signature that the caller checked before over the same bytes: the count does not check it again. Its key must
 * still be a device of the newest entry, and the rule of one device key, one person still applies.
 */
export async function countedSigners(
  head: ScopeHead,
  signatures: readonly ReleaseSignature[],
  logs: ReadonlyMap<string, LogState>,
  headSigners: HeadSigners | undefined,
  known: ReadonlySet<string> = new Set(),
  forbidGuardians = true,
): Promise<HeadCount> {
  if (headSigners === undefined) return { counted: [], missing: [], kept: [] }
  const bytes = encodeHead(head)
  const listed = new Set(headSigners.owners.filter((person) => head.signers.includes(person)))
  const sure: (ReleaseSignature & { line: string })[] = []
  const doubt: { person: string; key: string }[] = []
  const missing = new Set<string>()
  const seen = new Set<string>()
  for (const item of signatures) {
    const text = itemText(item)
    if (seen.has(text)) continue
    seen.add(text)
    if (!listed.has(item.person)) continue
    let line: string
    try {
      line = keyLine(item.key)
    } catch {
      continue
    }
    if (line !== item.key) continue
    const log = logs.get(item.person)
    if (log && forbidGuardians && hasGuardianHistory(log)) continue
    if (log === undefined) {
      if (known.has(text) || (await goodItem(item, line, bytes))) {
        doubt.push({ person: item.person, key: line })
        missing.add(item.person)
      }
      continue
    }
    const newest = log.entries.at(-1)
    if (newest === undefined || !newest.entry.devices.includes(line)) continue
    if (known.has(text) || (await goodItem(item, line, bytes)))
      sure.push({ person: item.person, key: item.key, signature: item.signature, line })
  }
  const lost = sharedKeys([...sure.map((s) => ({ person: s.person, key: s.line })), ...doubt])
  const best = new Map<string, ReleaseSignature>()
  for (const s of sure) {
    if (lost.has(s.line)) continue
    const item = { person: s.person, key: s.key, signature: s.signature }
    const before = best.get(s.person)
    if (before === undefined || itemOrder(item, before) < 0) best.set(s.person, item)
  }
  const kept = [...best.values()].toSorted(itemOrder)
  return {
    counted: kept.map((s) => s.person),
    missing: [...missing].toSorted(compareUtf8),
    kept,
  }
}

/** The head signers of the top step of a root walk, or undefined (no steps, or a top that names none). */
export const topHeadSigners = (rootSteps: readonly Step[]): HeadSigners | undefined =>
  rootSteps.at(-1)?.policy.headSigners as HeadSigners | undefined

/** Does the head reach the threshold of the head signers of the top step with its counted set? */
export const reachesThreshold = (count: HeadCount, headSigners: HeadSigners | undefined) =>
  headSigners !== undefined && count.counted.length >= headSigners.threshold

/**
 * Is the head alive at `now`: `now < expires ≤ now + 30 days + 15 minutes`? A head that ends later is from the
 * future: it is not used.
 */
export function headLive(head: ScopeHead, now: Date): boolean {
  const ends = Date.parse(head.expires)
  const at = now.getTime()
  return at < ends && ends <= at + SCOPE_LIMITS.headLifeMs + SCOPE_LIMITS.skewMs
}

// ------------------------------------------------------------------ the rule of the owners of a delegate

/**
 * The persons who never count for a head that COVERS the scope of a segment: the owners of its delegate and the
 * allowed owners of the bounds of its live grant. Sorted.
 */
export function delegateTeam(segment: Segment): string[] {
  const team = new Set([...segment.delegate.owners, ...(segment.rotation?.allowedOwners ?? [])])
  return [...team].toSorted(compareUtf8)
}

/**
 * Does a counted head COVER the scope `project` `branch` of the open segment `segment`? It must list the scope, and
 * its counted set without the owners and the allowed owners of the delegate (`delegateTeam`) must still reach the
 * threshold of the head signers of the top step. Only the check of that scope uses this rule; it does not change
 * the count, the set, the rank or the keep of a head.
 */
export function coversScope(
  head: ScopeHead,
  counted: readonly string[],
  headSigners: HeadSigners | undefined,
  project: string,
  branch: string,
  segment: Segment,
): boolean {
  if (headSigners === undefined) return false
  if (!head.scopes.some((item) => item.project === project && item.branch === branch)) return false
  const team = new Set(delegateTeam(segment))
  return counted.filter((person) => !team.has(person)).length >= headSigners.threshold
}

// ------------------------------------------------------------------ the walks of a holder

/** What a holder knows of one scope: its walk, and the raw walk of the delegate of each segment, by opener. */
export interface HolderScope {
  project: string
  branch: string
  walk: ScopeWalk
  /**
   * The raw walk of owners of the delegate of each segment of the chain (`followPolicy` from the delegate, before
   * the bounds and the cuts of the grant apply), by the ID of the grant that opened the segment.
   */
  delegates: ReadonlyMap<string, Walk>
}

/**
 * The walks of a holder: the root, the steps of the root walk (empty when the holder cannot walk the root: then the
 * holder keeps its held heads unchanged and takes no new head), and the walk of each scope that it FOLLOWS: a reader
 * follows the one scope that it reads, a node follows every scope of the root.
 */
export interface Holder {
  root: RootRef
  rootSteps: readonly Step[]
  scopes: readonly HolderScope[]
  /** The full walk of owners of the root place, populated by `holderOf`. */
  rootWalk?: Walk
  /** Held changes of owners of the root place and its chain (ID -> version), populated by `holderOf`. */
  rootChanges?: ReadonlyMap<string, number>
  /** Statement IDs of every held input record (junk included), populated by `holderOf`. */
  recordIds?: ReadonlySet<string>
}

/**
 * The raw walks of the delegates of the segments of a scope walk, by the ID of the opener of each segment. A walk
 * that is not valid gives an empty map.
 */
export async function rawDelegateWalks(
  walk: ScopeWalk,
  input: {
    records: readonly Uint8Array[]
    logs: ReadonlyMap<string, LogState>
    project: string
    branch: string
    follow: readonly string[]
  },
): Promise<Map<string, Walk>> {
  const out = new Map<string, Walk>()
  if (walk.status !== 'valid') return out
  for (const segment of walk.segments) {
    if (out.has(segment.opener)) continue
    out.set(
      segment.opener,
      await followPolicy({
        first: segment.delegate,
        records: input.records,
        logs: input.logs,
        project: input.project,
        branch: input.branch,
        follow: input.follow,
      }),
    )
  }
  return out
}

/** The places that a list of heads names, each one time, sorted by project, then branch. */
export function headPlaces(heads: readonly ScopeHead[]): { project: string; branch: string }[] {
  const places = new Map<string, { project: string; branch: string }>()
  for (const head of heads)
    for (const { project, branch } of head.scopes) places.set(JSON.stringify([project, branch]), { project, branch })
  return [...places.values()].toSorted((a, b) => compareUtf8(a.project, b.project) || compareUtf8(a.branch, b.branch))
}

/**
 * Builds the walks of a holder from what it holds: the walk of owners of the root from the first policy of the pin,
 * and, for each place that it follows, the walk of the scope (with no heads) and the raw walks of its delegates. A
 * reader gives its one scope as `places`; a node gives every place that its heads list (`headPlaces`).
 */
export async function holderOf(
  input: {
    pin: { project: string; branch: string; first: OwnerPolicy }
    records: readonly Uint8Array[]
    logs: ReadonlyMap<string, LogState>
    follow: readonly string[]
  },
  places: readonly { project: string; branch: string }[],
): Promise<Holder> {
  const { pin, records, logs, follow } = input
  const rootWalk = await followPolicy({
    first: pin.first,
    records,
    logs,
    project: pin.project,
    branch: pin.branch,
    follow,
  })
  const root: RootRef = { project: pin.project, branch: pin.branch, chain: pin.first.id }
  const held = await indexRecords(records)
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
  const scopes: HolderScope[] = []
  for (const { project, branch } of places) {
    const walk = await followScope({ pin, records, heads: [], logs, project, branch, follow })
    const delegates = await rawDelegateWalks(walk, { records, logs, project, branch, follow })
    scopes.push({ project, branch, walk, delegates })
  }
  return {
    root,
    rootSteps: rootWalk.status === 'valid' ? rootWalk.steps : [],
    scopes,
    rootWalk,
    rootChanges,
    recordIds: new Set(held.keys()),
  }
}

// ------------------------------------------------------------------ the rank

/** The rank of a head at a holder: 2 unmet (kept first), 1 current, 0 stale. */
export type HeadRank = 0 | 1 | 2
export const HEAD_UNMET: HeadRank = 2
export const HEAD_CURRENT: HeadRank = 1
export const HEAD_STALE: HeadRank = 0

/**
 * The rank of a head at a holder, from its walks. The holder FOLLOWS the scopes of `holder.scopes`: a reader follows
 * the one scope that it reads, a node follows every scope of the root. The root part first:
 *
 * 1. `rootTop` is not on the root walk of the holder (null is version 1, always on it): UNMET;
 * 2. `rootTop` is on the walk below the top: STALE at once; its scope items are not read;
 * 3. `rootTop` is the top: the listed scopes that the holder follows decide. A scope is UNMET when the walk of it is
 *    not valid, its `tip` is not on the chain, the raw walk of the delegate of the segment of `tip` is not valid, or
 *    `delegateTop` is not a step of that raw walk. With no unmet scope: CURRENT when each of them names the chain tip
 *    and the top of the raw walk of its delegate, else STALE. A head that lists fewer of them, or none, is current.
 *
 * A listed scope that the holder does not follow plays no part: a reader of one scope holds no records of the
 * others. A scope that the head does not list plays no part. The rule of the owners of a delegate plays no part.
 */
export function headRank(holder: Holder): (head: ScopeHead) => HeadRank {
  const steps = holder.rootSteps
  return (head) => {
    const at = steps.findIndex((step) => step.rotation === head.rootTop)
    if (at < 0) return HEAD_UNMET
    if (at < steps.length - 1) return HEAD_STALE
    let current = true
    for (const item of head.scopes) {
      const known = holder.scopes.find((s) => s.project === item.project && s.branch === item.branch)
      if (known === undefined) continue
      if (known.walk.status !== 'valid') return HEAD_UNMET
      const { chain, segments, records } = known.walk
      const tip = chain.indexOf(item.tip)
      if (tip < 0) return HEAD_UNMET
      // A revoke tip has no segment: its item names delegateTop null, independent of later delegate changes.
      if (records.get(item.tip)!.kind === 'scope-revoke') {
        if (item.delegateTop !== null) return HEAD_UNMET
        if (tip !== chain.length - 1) current = false
        continue
      }
      // The segment of a grant tip: the last segment opened at or before it on the chain.
      const openers = new Set(segments.map((segment) => segment.opener))
      let opener: string | undefined
      for (let i = tip; i >= 0 && opener === undefined; i--) if (openers.has(chain[i]!)) opener = chain[i]
      const delegate = opener === undefined ? undefined : known.delegates.get(opener)
      if (delegate === undefined || delegate.status !== 'valid') return HEAD_UNMET
      if (!delegate.steps.some((step) => step.rotation === item.delegateTop)) return HEAD_UNMET
      if (tip !== chain.length - 1 || delegate.steps.at(-1)!.rotation !== item.delegateTop) current = false
    }
    return current ? HEAD_CURRENT : HEAD_STALE
  }
}

// ------------------------------------------------------------------ the keep

/** A head that counts at a holder: its ID, record, bytes, the items that the holder keeps, and its set. */
export interface CountedHead {
  id: string
  head: ScopeHead
  bytes: Uint8Array
  /** The kept items: one for each counted person, in ascending order of the person. */
  signatures: ReleaseSignature[]
  /** The set of the head: the sorted persons who count. */
  counted: string[]
}

/**
 * The heads that a holder keeps, in the order of service. Heads with the same set of counted signers form one set.
 * Inside a set the heads are ordered by rank (unmet, current, stale), then the later `expires`, then the smaller ID
 * (UTF-8 bytes); each set keeps its first 2. The sets are ordered by their first head with the same three keys.
 * Round one takes the first head of each set in that order, round two the second of each set in the same order of
 * the sets; the holder stops at 16. A head with an empty set is dropped, and one ID is kept one time.
 */
export function keepHeads<T extends { id: string; head: ScopeHead; counted: readonly string[] }>(
  heads: readonly T[],
  rank: (head: ScopeHead) => HeadRank,
): T[] {
  const ranks = new Map<string, HeadRank>()
  const ends = new Map<string, number>()
  for (const h of heads) {
    ranks.set(h.id, rank(h.head))
    ends.set(h.id, Date.parse(h.head.expires))
  }
  const order = (a: T, b: T) =>
    ranks.get(b.id)! - ranks.get(a.id)! || ends.get(b.id)! - ends.get(a.id)! || compareUtf8(a.id, b.id)
  const sets = new Map<string, T[]>()
  const seen = new Set<string>()
  for (const h of heads) {
    if (!h.counted.length || seen.has(h.id)) continue
    seen.add(h.id)
    const key = JSON.stringify(h.counted)
    sets.set(key, [...(sets.get(key) ?? []), h])
  }
  const ordered = [...sets.values()]
    .map((set) => set.toSorted(order).slice(0, SCOPE_LIMITS.headsPerSet))
    .toSorted((a, b) => order(a[0]!, b[0]!))
  const out: T[] = []
  for (let round = 0; round < SCOPE_LIMITS.headsPerSet; round++)
    for (const set of ordered)
      if (set[round] !== undefined && out.length < SCOPE_LIMITS.headsPerRoot) out.push(set[round]!)
  return out
}

/**
 * The heads that count at a holder NOW, from a list of files: pooled (`poolHeads`), each alive at `now`, each
 * reaching the threshold of the head signers of the top step with its counted set. Each with its kept items.
 */
export async function countedHeads(
  files: readonly HeadFile[],
  holder: Holder,
  logs: ReadonlyMap<string, LogState>,
  now: Date,
  known: ReadonlySet<string> = new Set(),
): Promise<CountedHead[]> {
  if (files.length > SCOPE_LIMITS.headsRead) return []
  const signers = topHeadSigners(holder.rootSteps)
  if (signers === undefined) return []
  const out: CountedHead[] = []
  for (const pooled of await poolHeads(files, holder.root)) {
    if (!headLive(pooled.head, now)) continue
    const count = await countedSigners(
      pooled.head,
      pooled.signatures,
      logs,
      signers,
      known,
      holder.rootSteps.at(-1)!.policy.forbidGuardians !== false,
    )
    if (!reachesThreshold(count, signers)) continue
    out.push({ id: pooled.id, head: pooled.head, bytes: pooled.bytes, signatures: count.kept, counted: count.counted })
  }
  return out
}

/**
 * What a holder keeps of a list of head files (the heads that it holds and the heads that it takes): the heads
 * that count now (`countedHeads`), ranked by its walks (`headRank`) and kept by `keepHeads`. More than 64 files
 * returns an empty list immediately before pooling or checking signatures. A holder whose own root walk is not valid
 * keeps its held heads unchanged. `known`: as for `countedSigners`. The answer holds one file for each kept head,
 * with the kept items, in the order of service.
 */
export async function holdHeads(
  files: readonly HeadFile[],
  holder: Holder,
  logs: ReadonlyMap<string, LogState>,
  now: Date,
  known: ReadonlySet<string> = new Set(),
): Promise<HeadFile[]> {
  if (files.length > SCOPE_LIMITS.headsRead) return []
  if (!holder.rootSteps.length) return [...files]
  const kept = keepHeads(await countedHeads(files, holder, logs, now, known), headRank(holder))
  return kept.map((h) => ({ bytes: h.bytes, signatures: h.signatures }))
}

// ------------------------------------------------------------------ an offer

/** The refusal of an offer over one of its limits. */
export const offerLimitText = (source: string) => `The offer of ${source} is over a limit. It is ignored.`

/**
 * A holder takes the heads of an offer (an evidence file, the answer of a node, a fetch). More than 64 offered
 * files (or more than 64 held files) is refused before pooling or checking any signature, keeping held heads
 * unchanged. Next, it drops each offered file that is not a head of its root in exact form. With more than 16 heads
 * left, the offer is refused whole: the holder keeps what it holds (counted again when its root walk is valid) and
 * the answer has the refusal text. When the holder's own root walk is not valid, it keeps its held heads unchanged
 * and takes no new head. Else the holder keeps the heads that it holds and the offered heads together, by
 * `holdHeads`.
 */
export async function takeOfferedHeads(o: {
  held: readonly HeadFile[]
  offered: readonly HeadFile[]
  holder: Holder
  logs: ReadonlyMap<string, LogState>
  now: Date
  source: string
}): Promise<{ heads: HeadFile[]; refused: string | null }> {
  if (o.offered.length > SCOPE_LIMITS.headsRead || o.held.length > SCOPE_LIMITS.headsRead)
    return { heads: [...o.held], refused: offerLimitText(o.source) }
  const ofRoot: HeadFile[] = []
  for (const file of o.offered) if ((await poolHeads([file], o.holder.root)).length) ofRoot.push(file)
  if (ofRoot.length > SCOPE_LIMITS.headsOffered)
    return {
      heads: !o.holder.rootSteps.length ? [...o.held] : await holdHeads(o.held, o.holder, o.logs, o.now),
      refused: offerLimitText(o.source),
    }
  if (!o.holder.rootSteps.length) return { heads: [...o.held], refused: null }
  if (o.held.length + ofRoot.length > SCOPE_LIMITS.headsRead)
    return { heads: [...o.held], refused: offerLimitText(o.source) }
  return { heads: await holdHeads([...o.held, ...ofRoot], o.holder, o.logs, o.now), refused: null }
}

// ------------------------------------------------------------------ the head post of a node

/**
 * The answer of a node to the post of a head, after it took the records of the post and merged its logs. `http` is
 * the status of the answer:
 *
 * - `limit` 422: more than 64 head files total (checked before pooling or verifying any signature);
 * - `form` 400: the head is not in exact form (`reason`: the text of the form);
 * - `root` 422: the head is of another root than the root of the holder;
 * - `short` 403: the pool of the posted items with the stored copy does not reach the threshold of the head signers
 *   of the top step;
 * - `time` 422: the head ended, or ends more than 30 days + 15 minutes after `now`;
 * - `unmet` 422: the walks of the node do not meet the head (`code: 'D-HEAD-NEED'`, `need`: the sorted union of the
 *   needs of its root part and of every followed scope);
 * - `taken` 200: the node took the head; `kept` says whether the store keeps it.
 */
export type HeadPost =
  | { result: 'limit'; http: 422; code: 'D-LIMIT'; reason: string }
  | { result: 'form'; http: 400; reason: string }
  | { result: 'root'; http: 422 }
  | { result: 'short'; http: 403 }
  | { result: 'time'; http: 422 }
  | { result: 'unmet'; http: 422; code: 'D-HEAD-NEED'; need: Need[] }
  | { result: 'taken'; http: 200; kept: boolean }

/** Computes the sorted deduplicated union of needs for an unmet head across the root part and every followed scope. */
async function nodeHeadNeeds(head: ScopeHead, holder: Holder, logs: ReadonlyMap<string, LogState>): Promise<Need[]> {
  const top = holder.rootSteps.at(-1)!
  const headNeed: Need = { kind: 'head', root: holder.root }
  const step = holder.rootSteps.find((s) => s.rotation === head.rootTop)
  if (step === undefined) {
    const out = await rootPartOutcome(
      {
        root: holder.root,
        rootSteps: holder.rootSteps,
        rootChanges: holder.rootChanges ?? new Map(),
        rootPending: holder.rootWalk?.status === 'valid' ? holder.rootWalk.pending : [],
        logs,
        holds: (id) => holder.recordIds?.has(id) ?? false,
      },
      head.rootTop!,
      top,
      headNeed,
    )
    return out.status === 'unmet' ? sortedNeeds(out.root) : []
  }
  const scopeNeeds: Need[] = []
  for (const item of head.scopes) {
    const known = holder.scopes.find((s) => s.project === item.project && s.branch === item.branch)
    if (known === undefined) continue
    if (known.walk.status !== 'valid') {
      if (known.walk.status === 'cannot-verify') scopeNeeds.push(...known.walk.need)
      continue
    }
    const walk = known.walk
    const at = walk.chain.indexOf(item.tip)
    if (at < 0) {
      const out = await tipPartOutcome(walk, item.tip, top, headNeed, (id) => walk.recordIds.has(id))
      if (out.status === 'unmet') scopeNeeds.push(...out.scope)
      continue
    }
    if (walk.records.get(item.tip)!.kind === 'scope-revoke') {
      if (item.delegateTop !== null) scopeNeeds.push(headNeed)
      continue
    }
    const openers = new Set(walk.segments.map((s) => s.opener))
    let opener: string | undefined
    for (let i = at; i >= 0 && opener === undefined; i--) if (openers.has(walk.chain[i]!)) opener = walk.chain[i]
    const segment = walk.segments.find((s) => s.opener === opener)
    const raw = segment === undefined ? undefined : known.delegates.get(segment.opener)
    if (segment === undefined || raw === undefined) {
      if (item.delegateTop !== null) scopeNeeds.push(headNeed)
      continue
    }
    if (raw.status !== 'valid') {
      if (raw.status === 'cannot-verify') scopeNeeds.push(...raw.need)
      continue
    }
    if (raw.steps.some((s) => s.rotation === item.delegateTop)) continue
    const records = await indexRecords(walk.input.records)
    const out = await delegateTopPartOutcome({
      segment,
      steps: raw.steps,
      delegateTop: item.delegateTop!,
      headNeed,
      records,
      logs,
      holds: (id) => walk.recordIds.has(id),
      project: item.project,
      branch: item.branch,
    })
    if (out.status === 'unmet') scopeNeeds.push(...out.scope)
  }
  return sortedNeeds(scopeNeeds)
}

/**
 * The head post of a node. More than 64 head files total is refused before pooling or verifying any signature. When
 * the node's own root walk is not valid, it refuses the post and keeps its store unchanged. Otherwise the node pools
 * the posted items with the stored copy of the same head bytes, when it has one (a head with no stored copy must
 * count by itself), and takes the post only when that pool counts and the walks of the node meet the head. An unmet
 * head answers 422 with `code: 'D-HEAD-NEED'` and the union of needs across its root part and every followed scope.
 * The store after a taken post is `holdHeads` of the stored heads and the post: each stored head is counted again
 * under the logs of now, and the node keeps only the kept items (at most one for each counted person). The node
 * checked the signature of each stored item when it stored it, so it checks only the posted items that are not in
 * its store: at most 16 signature checks for a post. A refused post leaves the store as it was.
 */
export async function nodeTakeHead(o: {
  posted: HeadFile
  stored: readonly HeadFile[]
  holder: Holder
  logs: ReadonlyMap<string, LogState>
  now: Date
}): Promise<{ answer: HeadPost; store: readonly HeadFile[] }> {
  const refuse = (answer: HeadPost) => ({ answer, store: o.stored })
  if (o.stored.length >= SCOPE_LIMITS.headsRead)
    return refuse({ result: 'limit', http: 422, code: 'D-LIMIT', reason: LIMIT_HEADS_TEXT })
  let head: ScopeHead
  try {
    head = decodeHead(o.posted)
  } catch (error) {
    return refuse({ result: 'form', http: 400, reason: (error as Error).message })
  }
  if (!sameRoot(head.root, o.holder.root)) return refuse({ result: 'root', http: 422 })
  if (!o.holder.rootSteps.length) {
    const need = o.holder.rootWalk?.status === 'cannot-verify' ? sortedNeeds(o.holder.rootWalk.need) : []
    return refuse({ result: 'unmet', http: 422, code: 'D-HEAD-NEED', need })
  }
  const id = await recordId('stmt1', o.posted.bytes)
  const copies: HeadFile[] = []
  for (const file of o.stored) if ((await recordId('stmt1', file.bytes)) === id) copies.push(file)
  const pooled = (await poolHeads([...copies, o.posted], o.holder.root))[0]!
  const signers = topHeadSigners(o.holder.rootSteps)
  const known = knownItems(o.stored)
  const count = await countedSigners(
    pooled.head,
    pooled.signatures,
    o.logs,
    signers,
    known,
    o.holder.rootSteps.at(-1)!.policy.forbidGuardians !== false,
  )
  if (!reachesThreshold(count, signers)) return refuse({ result: 'short', http: 403 })
  if (!headLive(head, o.now)) return refuse({ result: 'time', http: 422 })
  if (headRank(o.holder)(head) === HEAD_UNMET)
    return refuse({
      result: 'unmet',
      http: 422,
      code: 'D-HEAD-NEED',
      need: await nodeHeadNeeds(head, o.holder, o.logs),
    })
  const store = await holdHeads([...o.stored, o.posted], o.holder, o.logs, o.now, known)
  const ids = await Promise.all(store.map((file) => recordId('stmt1', file.bytes)))
  return { answer: { result: 'taken', http: 200, kept: ids.includes(id) }, store }
}
