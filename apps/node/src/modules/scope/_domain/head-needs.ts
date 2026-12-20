import { compareUtf8 } from '@xpscapes/protocol/canonical'
import type { LogState } from '@xpscapes/protocol/keylog'
import { recordId } from '@xpscapes/protocol/record'
import {
  approvedBy,
  checkRotation,
  decodeResolve,
  decodeRotation,
  slotOf,
  type PolicyResolve,
  type PolicyRotation,
  type Step,
} from '@xpscapes/protocol/rotation'
import {
  chainAllows,
  HEAD_CURRENT,
  HEAD_STALE,
  HEAD_UNMET,
  headKeylogText,
  headMissingText,
  headNoFetchText,
  headRootConflictText,
  needKey,
  SCOPE_LIMITS,
  scopeApproval,
  type HeadRank,
  type Holder,
  type Need,
  type RootRef,
  type ScopeHead,
  type Segment,
} from '@xpscapes/protocol/scope'
import { MAX_TRUST_LOGS } from '@xpscapes/scape-core/proof'
import type { WireSignedEntry } from '../../identities/_domain/identity.ts'
import type { WireProof } from '../../releases/_domain/release-record.ts'
import type { WireHeadFile } from '../_repo/scope-repo.ts'

export type WireScopeEvidence = {
  readonly v: 1
  readonly kind: 'xpscapes-scope-evidence'
  readonly root: RootRef
  readonly project: string
  readonly branch: string
  readonly records: string[]
  readonly heads: WireHeadFile[]
  readonly logs: (readonly WireSignedEntry[])[]
  readonly later: WireProof[]
}

export type NodeHeadCheck =
  | { readonly status: 'met' }
  | { readonly status: 'conflict'; readonly code: 'D-ROOT'; readonly reason: string; readonly ids: string[] }
  | { readonly status: 'unmet'; readonly reason: string; readonly need: Need[] }

function uniqueSortedNeeds(list: readonly Need[]): Need[] {
  const byKey = new Map<string, Need>()
  for (const item of list) {
    byKey.set(needKey(item), item)
  }
  return [...byKey.keys()].toSorted(compareUtf8).map((key) => byKey.get(key)!)
}

function keylogNeeds(persons: Iterable<string>): Need[] {
  return [...new Set(persons)].toSorted(compareUtf8).map((person) => ({ kind: 'keylog', person }))
}

function ownersWithoutSlotItem(owners: readonly string[], logs: ReadonlyMap<string, LogState>, slot: string): string[] {
  const none: string[] = []
  for (const owner of new Set(owners)) {
    let found = false
    for (const { entry } of logs.get(owner)?.entries ?? []) {
      if ((entry.anchors ?? []).some((item) => item.slot === slot)) {
        found = true
        break
      }
    }
    if (!found) none.push(owner)
  }
  return none.toSorted(compareUtf8)
}

function nextChangeSlot(project: string, branch: string, chain: string, top: Step): Promise<string> {
  return slotOf({
    kind: 'policy-rotate',
    project,
    branch,
    chain,
    version: top.version + 1,
    previousRotation: top.rotation,
  } as PolicyRotation)
}

/**
 * Ranks a head at a node holder that follows every scope of its root.
 * A revoke tip ends its segment, so its item expects `delegateTop: null` and does not depend on delegate changes.
 */
export function nodeHeadRank(holder: Holder): (head: ScopeHead) => HeadRank {
  const steps = holder.rootSteps
  return (head) => {
    const at = steps.findIndex((step) => step.rotation === head.rootTop)
    if (at < 0) return HEAD_UNMET
    if (at < steps.length - 1) return HEAD_STALE
    let current = true
    for (const item of head.scopes) {
      const known = holder.scopes.find((s) => s.project === item.project && s.branch === item.branch)
      if (known === undefined) return HEAD_UNMET
      if (known.walk.status !== 'valid') return HEAD_UNMET
      const { chain, segments, records } = known.walk
      const tipIndex = chain.indexOf(item.tip)
      if (tipIndex < 0) return HEAD_UNMET
      if (records.get(item.tip)?.kind === 'scope-revoke') {
        if (item.delegateTop !== null) return HEAD_UNMET
        if (tipIndex !== chain.length - 1) current = false
        continue
      }
      const openers = new Set(segments.map((segment) => segment.opener))
      let opener: string | undefined
      for (let i = tipIndex; i >= 0 && opener === undefined; i -= 1) {
        if (openers.has(chain[i]!)) opener = chain[i]
      }
      const delegate = opener === undefined ? undefined : known.delegates.get(opener)
      if (delegate === undefined || delegate.status !== 'valid') return HEAD_UNMET
      if (!delegate.steps.some((step) => step.rotation === item.delegateTop)) return HEAD_UNMET
      if (tipIndex !== chain.length - 1 || delegate.steps.at(-1)!.rotation !== item.delegateTop) current = false
    }
    return current ? HEAD_CURRENT : HEAD_STALE
  }
}

async function computeDelegateTopNeeds(options: {
  readonly root: RootRef
  readonly project: string
  readonly branch: string
  readonly segment: Segment
  readonly steps: readonly Step[]
  readonly delegateTop: string
  readonly delegateBytes: readonly Uint8Array[]
  readonly heldIds: ReadonlySet<string>
  readonly logs: ReadonlyMap<string, LogState>
}): Promise<{ readonly reason: string; readonly need: Need[] }> {
  const { root, project, branch, segment, steps, delegateTop, delegateBytes, heldIds, logs } = options
  const headNeed: Need = { kind: 'head', root }
  const noFetch = () => ({ reason: headNoFetchText('delegate', delegateTop), need: [headNeed] })

  if (!heldIds.has(delegateTop)) {
    return {
      reason: headMissingText('delegate', delegateTop),
      need: [{ kind: 'record', id: delegateTop }],
    }
  }

  const chain = segment.delegate.id
  const bytesById = new Map<string, Uint8Array>()
  const changes = new Map<string, PolicyRotation>()
  const resolves = new Map<string, PolicyResolve>()
  for (const raw of delegateBytes) {
    const id = await recordId('stmt1', raw)
    bytesById.set(id, raw)
    try {
      const change = decodeRotation(raw)
      if (change.project === project && change.branch === branch && change.chain === chain) {
        changes.set(id, change)
      }
      continue
    } catch {
      // Not a policy-rotate record.
    }
    try {
      const resolve = decodeResolve(raw)
      if (resolve.project === project && resolve.branch === branch && resolve.chain === chain) {
        resolves.set(id, resolve)
      }
    } catch {
      // Ignore other bytes.
    }
  }

  let id = delegateTop
  for (let n = 0; ; n += 1) {
    if (n >= SCOPE_LIMITS.carryPath) return noFetch()
    const change = changes.get(id)
    if (change === undefined) {
      if (heldIds.has(id)) return noFetch()
      return {
        reason: headMissingText('delegate', delegateTop),
        need: [{ kind: 'record', id }],
      }
    }
    const before = steps.find((step) => step.rotation === change.previousRotation)
    if (before !== undefined) break
    if (change.previousRotation === null) return noFetch()
    id = change.previousRotation
  }

  const before = steps.find((step) => step.rotation === changes.get(id)!.previousRotation)!
  const context = { project, branch, before, logs, changes, resolves }
  const targetBytes = bytesById.get(id)!
  const result = await checkRotation(targetBytes, context)
  if (result.status !== 'cannot-verify' || !result.need.length) return noFetch()

  const persons = result.need.flatMap((need) => (need.kind === 'keylog' ? [need.person] : []))
  if (persons.length === result.need.length) {
    const counted = await approvedBy(targetBytes, context)
    if (counted.length + new Set(persons).size < before.policy.threshold) return noFetch()
    return {
      reason: headKeylogText('delegate', delegateTop, [...new Set(persons)].toSorted(compareUtf8)),
      need: [...result.need],
    }
  }
  return {
    reason: headMissingText('delegate', delegateTop),
    need: [...result.need],
  }
}

/**
 * Computes whether a node's walks meet `head`, and when unmet returns the sorted deduplicated union
 * of the needs of the head's root part AND every scope that the node follows.
 */
export async function computeNodeHeadNeeds(options: {
  readonly head: ScopeHead
  readonly holder: Holder
  readonly rootPending: readonly Need[]
  readonly rootChanges: ReadonlyMap<string, number>
  readonly rootHeldIds: ReadonlySet<string>
  readonly delegateBytesByPlace: ReadonlyMap<string, readonly Uint8Array[]>
  readonly logs: ReadonlyMap<string, LogState>
}): Promise<NodeHeadCheck> {
  const { head, holder, rootPending, rootChanges, rootHeldIds, delegateBytesByPlace, logs } = options
  const root = holder.root
  const headNeed: Need = { kind: 'head', root }
  const top = holder.rootSteps.at(-1)
  if (!top) {
    return { status: 'unmet', reason: 'The root walk is not valid.', need: [headNeed] }
  }

  const rootNeeds: Need[] = []
  const scopeNeeds: Need[] = []
  let firstReason: string | null = null
  const noteReason = (reason: string) => {
    if (firstReason === null) firstReason = reason
  }

  const rootStep = holder.rootSteps.find((step) => step.rotation === head.rootTop)
  if (rootStep === undefined) {
    const id = head.rootTop!
    const version = rootChanges.get(id)
    if (version !== undefined && version <= top.version) {
      const ours = holder.rootSteps[version - 1]?.rotation ?? null
      const ids = [id, ...(ours ? [ours] : [])].filter((x, idx, arr) => arr.indexOf(x) === idx).toSorted(compareUtf8)
      return {
        status: 'conflict',
        code: 'D-ROOT',
        reason: headRootConflictText(id, ours),
        ids,
      }
    }
    if (version !== undefined) {
      const slot = await nextChangeSlot(root.project, root.branch, root.chain, top)
      const none = ownersWithoutSlotItem(top.policy.owners, logs, slot)
      const pending = rootPending.filter((need) => need.kind !== 'keylog' || !none.includes(need.person))
      noteReason(headMissingText('root', id))
      rootNeeds.push({ kind: 'change', version: top.version + 1 }, ...keylogNeeds(none), ...pending)
    } else if (rootHeldIds.has(id)) {
      noteReason(headNoFetchText('root', id))
      rootNeeds.push(headNeed)
    } else {
      noteReason(headMissingText('root', id))
      rootNeeds.push({ kind: 'record', id })
    }
  } else if (rootStep.version < top.version) {
    // A head anchored to an older step on the root walk is stale and already met.
    return { status: 'met' }
  }

  // Evaluate every listed scope (a node follows every scope of the root) when rootTop matches top,
  // OR also collect scope needs for any listed scope the node does not yet hold when rootTop is unmet.
  const evaluateScopes = rootStep === undefined || rootStep.version === top.version
  if (evaluateScopes) {
    for (const item of head.scopes) {
      const known = holder.scopes.find((s) => s.project === item.project && s.branch === item.branch)
      if (known === undefined) {
        noteReason(headMissingText('record', item.tip))
        scopeNeeds.push({ kind: 'record', id: item.tip })
        continue
      }
      if (known.walk.status !== 'valid') {
        noteReason(known.walk.reason)
        if (known.walk.status === 'cannot-verify' && known.walk.need.length > 0) {
          scopeNeeds.push(...known.walk.need)
        } else {
          scopeNeeds.push(headNeed)
        }
        continue
      }

      const { chain, segments, records, recordIds } = known.walk
      const tipIndex = chain.indexOf(item.tip)
      if (tipIndex < 0) {
        const path: string[] = []
        let at: string | null = item.tip
        let resolvedTip = false
        while (at !== null && !chain.includes(at)) {
          if (path.length >= SCOPE_LIMITS.carryPath) {
            noteReason(headNoFetchText('record', item.tip))
            scopeNeeds.push(headNeed)
            resolvedTip = true
            break
          }
          const rec = records.get(at)
          if (rec === undefined) {
            if (recordIds.has(at)) {
              noteReason(headNoFetchText('record', item.tip))
              scopeNeeds.push(headNeed)
            } else {
              noteReason(headMissingText('record', at))
              scopeNeeds.push({ kind: 'record', id: at })
            }
            resolvedTip = true
            break
          }
          path.push(at)
          at = rec.previous
        }
        if (resolvedTip) continue

        const firstId = path.at(-1)!
        const firstRec = records.get(firstId)!
        if (firstRec.rootVersion > top.version) {
          noteReason(headMissingText('record', firstId))
          scopeNeeds.push({ kind: 'change', version: top.version + 1 })
          continue
        }
        if (firstRec.rootVersion !== top.version) {
          noteReason(headNoFetchText('record', item.tip))
          scopeNeeds.push(headNeed)
          continue
        }
        const prefix = at === null ? [] : chain.slice(0, chain.indexOf(at) + 1)
        if (!(await chainAllows(firstRec, prefix, records))) {
          noteReason(headNoFetchText('record', item.tip))
          scopeNeeds.push(headNeed)
          continue
        }
        const { count, missing } = await scopeApproval(firstId, firstRec, top.policy.owners, logs)
        if (count < top.policy.threshold && missing.length > 0 && count + missing.length >= top.policy.threshold) {
          const persons = missing.toSorted(compareUtf8)
          noteReason(headKeylogText('record', firstId, persons))
          scopeNeeds.push(...keylogNeeds(persons))
        } else {
          noteReason(headNoFetchText('record', item.tip))
          scopeNeeds.push(headNeed)
        }
        continue
      }

      // Tip is on the node's chain.
      if (records.get(item.tip)?.kind === 'scope-revoke') {
        if (item.delegateTop !== null) {
          noteReason(headNoFetchText('delegate', item.delegateTop))
          scopeNeeds.push(headNeed)
        }
        continue
      }

      const openers = new Set(segments.map((segment) => segment.opener))
      let opener: string | undefined
      for (let i = tipIndex; i >= 0 && opener === undefined; i -= 1) {
        if (openers.has(chain[i]!)) opener = chain[i]
      }
      const segment = segments.find((s) => s.opener === opener)
      if (!segment) {
        if (item.delegateTop !== null) {
          noteReason(headNoFetchText('delegate', item.delegateTop))
          scopeNeeds.push(headNeed)
        }
        continue
      }
      const raw = known.delegates.get(segment.opener)
      if (raw === undefined || raw.status !== 'valid') {
        noteReason(raw ? raw.reason : headNoFetchText('delegate', item.delegateTop ?? segment.opener))
        if (raw?.status === 'cannot-verify' && raw.need.length > 0) {
          scopeNeeds.push(...raw.need)
        } else {
          scopeNeeds.push(headNeed)
        }
        continue
      }
      if (raw.steps.some((step) => step.rotation === item.delegateTop)) {
        continue
      }
      const placeKey = JSON.stringify([item.project, item.branch])
      const delBytes = delegateBytesByPlace.get(placeKey) ?? []
      const delResult = await computeDelegateTopNeeds({
        root,
        project: item.project,
        branch: item.branch,
        segment,
        steps: raw.steps,
        delegateTop: item.delegateTop!,
        delegateBytes: delBytes,
        heldIds: recordIds,
        logs,
      })
      noteReason(delResult.reason)
      scopeNeeds.push(...delResult.need)
    }
  }

  const allNeeds = uniqueSortedNeeds([...rootNeeds, ...scopeNeeds])
  if (allNeeds.length > 0 || firstReason !== null) {
    return {
      status: 'unmet',
      reason: firstReason ?? 'This node does not meet the head.',
      need: allNeeds.length > 0 ? allNeeds : [headNeed],
    }
  }
  return { status: 'met' }
}

/**
 * Builds a portable `xpscapes-scope-evidence` JSON document strictly bounded to `<= 2 MiB` UTF-8 bytes
 * in the required 6-stage priority order:
 * 1. Root records and logs of root owners,
 * 2. Scope records on the chain (tip / end record first),
 * 3. Delegate owner changes and resolves,
 * 4. Heads (in exact `keepHeads` order),
 * 5. Other logs (head signers, then delegate owners),
 * 6. Later release proofs from each cut down (`<= 1,025`).
 */
export function buildScopeEvidence(input: {
  readonly root: RootRef
  readonly project: string
  readonly branch: string
  readonly rootRecords: readonly string[]
  readonly rootOwnerLogs: readonly { readonly person: string; readonly log: readonly WireSignedEntry[] }[]
  readonly scopeRecords: readonly string[]
  readonly delegateRecords: readonly string[]
  readonly heads: readonly WireHeadFile[]
  readonly otherLogs: readonly { readonly person: string; readonly log: readonly WireSignedEntry[] }[]
  readonly later: readonly { readonly id: string; readonly proof: WireProof }[]
}): { readonly evidence: WireScopeEvidence; readonly jsonText: string } {
  const evidence: WireScopeEvidence = {
    v: 1,
    kind: 'xpscapes-scope-evidence',
    root: { project: input.root.project, branch: input.root.branch, chain: input.root.chain },
    project: input.project,
    branch: input.branch,
    records: [],
    heads: [],
    logs: [],
    later: [],
  }

  let currentBytes = Buffer.byteLength(JSON.stringify(evidence), 'utf8')
  const limit = SCOPE_LIMITS.evidenceBytes

  const seenRecords = new Set<string>()
  const seenLogs = new Set<string>()
  const seenLater = new Set<string>()

  let byteFull = false

  const tryAddRecord = (recordBase64: string): boolean => {
    if (byteFull) return false
    if (seenRecords.has(recordBase64)) return true
    if (evidence.records.length >= SCOPE_LIMITS.postRecords) return false
    const addedBytes = Buffer.byteLength(JSON.stringify(recordBase64), 'utf8') + (evidence.records.length > 0 ? 1 : 0)
    if (currentBytes + addedBytes > limit) {
      byteFull = true
      return false
    }
    seenRecords.add(recordBase64)
    evidence.records.push(recordBase64)
    currentBytes += addedBytes
    return true
  }

  const tryAddLog = (person: string, log: readonly WireSignedEntry[]): boolean => {
    if (byteFull) return false
    if (seenLogs.has(person)) return true
    if (evidence.logs.length >= MAX_TRUST_LOGS) return false
    const addedBytes = Buffer.byteLength(JSON.stringify(log), 'utf8') + (evidence.logs.length > 0 ? 1 : 0)
    if (currentBytes + addedBytes > limit) {
      byteFull = true
      return false
    }
    seenLogs.add(person)
    evidence.logs.push(log)
    currentBytes += addedBytes
    return true
  }

  const tryAddHead = (head: WireHeadFile): boolean => {
    if (byteFull) return false
    if (evidence.heads.length >= SCOPE_LIMITS.headsPerRoot) return false
    const addedBytes = Buffer.byteLength(JSON.stringify(head), 'utf8') + (evidence.heads.length > 0 ? 1 : 0)
    if (currentBytes + addedBytes > limit) {
      byteFull = true
      return false
    }
    evidence.heads.push(head)
    currentBytes += addedBytes
    return true
  }

  const tryAddLater = (id: string, proof: WireProof): boolean => {
    if (byteFull) return false
    if (seenLater.has(id)) return true
    if (evidence.later.length >= SCOPE_LIMITS.held) return false
    const addedBytes = Buffer.byteLength(JSON.stringify(proof), 'utf8') + (evidence.later.length > 0 ? 1 : 0)
    if (currentBytes + addedBytes > limit) {
      byteFull = true
      return false
    }
    seenLater.add(id)
    evidence.later.push(proof)
    currentBytes += addedBytes
    return true
  }

  // Stage 1: Root records and logs of root owners.
  for (const rec of input.rootRecords) {
    if (!tryAddRecord(rec)) break
  }
  for (const item of input.rootOwnerLogs) {
    if (!tryAddLog(item.person, item.log)) break
  }

  // Stage 2: Scope records on the chain (end record / tip first).
  for (const rec of input.scopeRecords) {
    if (!tryAddRecord(rec)) break
  }

  // Stage 3: Delegate owner changes and resolves.
  for (const rec of input.delegateRecords) {
    if (!tryAddRecord(rec)) break
  }

  // Stage 4: Heads in exact keepHeads order.
  for (const head of input.heads) {
    if (!tryAddHead(head)) break
  }

  // Stage 5: Other logs (head signers, then delegate owners).
  for (const item of input.otherLogs) {
    if (!tryAddLog(item.person, item.log)) break
  }

  // Stage 6: Later releases from each cut down.
  for (const item of input.later) {
    if (!tryAddLater(item.id, item.proof)) break
  }

  const jsonText = JSON.stringify(evidence)
  return { evidence, jsonText }
}
