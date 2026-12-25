import { compareUtf8 } from '@xpscapes/protocol/canonical'
import { mergeLogs, type LogState, type OfferedLog } from '@xpscapes/protocol/keylog'
import { recordId } from '@xpscapes/protocol/record'
import type { OwnerPolicy, ReleaseSignature } from '@xpscapes/protocol/release'
import {
  checkResolve,
  checkRotation,
  decodeResolve,
  decodeRotation,
  followPolicy,
  MAX_RECORDS,
  type PolicyResolve,
  type PolicyRotation,
  type Step,
  type Walk,
} from '@xpscapes/protocol/rotation'
import {
  chainAllows,
  countedHeads,
  countedSigners,
  decodeGrant,
  decodeHead,
  followScope,
  HEAD_UNMET,
  headLive,
  headPlaces,
  keepHeads,
  knownItems,
  mayKeep,
  poolHeads,
  rawDelegateWalks,
  reachesThreshold,
  readerOf,
  roleNameText,
  SCOPE_LIMITS,
  scopeApproval,
  topHeadSigners,
  verifyScoped,
  type HeadFile,
  type Holder,
  type HolderScope,
  type RootRef,
  type ScopeCheck,
  type ScopeCheckpoint,
  type ScopeGrant,
  type ScopeHead,
  type ScopeRevoke,
  type ScopeWalk,
  type Segment,
} from '@xpscapes/protocol/scope'
import { MAX_TRUST_LOGS } from '@xpscapes/scape-core/proof'
import { decodeBase64Strict, encodeBase64, EXACT_UTF8, HttpError } from '../../../lib/http.ts'
import type { WireSignedEntry } from '../../identities/_domain/identity.ts'
import type { IdentitiesService } from '../../identities/_services/identities-service.ts'
import { orderedOwnersRecords } from '../../owners/_domain/owners.ts'
import { parseWireProof, type StoredReleaseEntry, type WireProof } from '../../releases/_domain/release-record.ts'
import type { ReleasesRepo } from '../../releases/_repo/releases-repo.ts'
import { allRepoBranches } from '../../repos/_domain/policy.ts'
import type { ReposRepo } from '../../repos/_repo/repos-repo.ts'
import { buildScopeEvidence, computeNodeHeadNeeds, nodeHeadRank } from '../_domain/head-needs.ts'
import type { PinnedRoot } from '../_domain/roots.ts'
import {
  parseScopeHeadPostBody,
  parseScopePostBody,
  parseScopeQuery,
  type ParsedOfferedLog,
  type ParsedScopeRecordItem,
} from '../_domain/scope-body.ts'
import { delegateBucketKey, scopeBucketKey, type ScopeRepo, type WireHeadFile } from '../_repo/scope-repo.ts'
import type { RootsService } from './roots-service.ts'

export type RegisterScopeRecordResult = {
  readonly status: 200 | 201 | 409
  readonly body: Record<string, unknown>
}

export type RegisterScopeHeadResult = {
  readonly status: 200
  readonly body: Record<string, unknown>
}

export type ScopeBranchDisplay = {
  readonly policyId: string
  readonly scope: {
    readonly root: RootRef
    readonly delegate: OwnerPolicy | null
  }
  readonly current: {
    readonly policy: string
    readonly version: number
    readonly rotation: string | null
    readonly follow: readonly string[]
  } | null
  readonly conflict?: {
    readonly version: number
    readonly ids: readonly string[]
    readonly reason: string
  }
}

export type LiveScopeResolution = {
  readonly pinned: PinnedRoot
  readonly root: RootRef
  readonly walk: ScopeWalk
  readonly openSegment: Segment | null
  readonly delegateTop: Step | null
  readonly boundedSteps: readonly Step[]
  readonly conflict?: {
    readonly version: number
    readonly ids: readonly string[]
    readonly reason: string
  }
}

type VerifiedOfferedLog = {
  readonly state: LogState
  readonly wire: readonly WireSignedEntry[]
}

const SAME_ROOT = (a: RootRef, b: RootRef) => a.project === b.project && a.branch === b.branch && a.chain === b.chain

function rootRefOf(pinned: PinnedRoot): RootRef {
  return { project: pinned.project, branch: pinned.branch, chain: pinned.chain }
}

function wireHeadToHeadFile(wire: WireHeadFile): HeadFile {
  return {
    bytes: decodeBase64Strict(wire.bytes, SCOPE_LIMITS.recordBytes),
    signatures: wire.signatures,
  }
}

function headFileToWireHead(file: HeadFile): WireHeadFile {
  return {
    bytes: encodeBase64(file.bytes),
    signatures: file.signatures.map((s) => ({ person: s.person, key: s.key, signature: s.signature })),
  }
}

function tryDecodeRotation(bytes: Uint8Array): PolicyRotation | null {
  try {
    return decodeRotation(bytes)
  } catch {
    return null
  }
}

function tryDecodeResolve(bytes: Uint8Array): PolicyResolve | null {
  try {
    return decodeResolve(bytes)
  } catch {
    return null
  }
}

function tryDecodeGrant(bytes: Uint8Array): ScopeGrant | null {
  try {
    return decodeGrant(bytes)
  } catch {
    return null
  }
}

async function decodeOwnerMaps(encodedList: readonly string[]): Promise<{
  readonly rawBytes: Uint8Array<ArrayBuffer>[]
  readonly changes: Map<string, PolicyRotation>
  readonly resolves: Map<string, PolicyResolve>
  readonly encoded: Map<string, string>
}> {
  const rawBytes: Uint8Array<ArrayBuffer>[] = []
  const changes = new Map<string, PolicyRotation>()
  const resolves = new Map<string, PolicyResolve>()
  const encoded = new Map<string, string>()
  for (const b64 of encodedList) {
    const bytes = decodeBase64Strict(b64, SCOPE_LIMITS.recordBytes)
    rawBytes.push(bytes)
    const id = await recordId('stmt1', bytes)
    encoded.set(id, b64)
    const rot = tryDecodeRotation(bytes)
    if (rot) {
      changes.set(id, rot)
      continue
    }
    const res = tryDecodeResolve(bytes)
    if (res) resolves.set(id, res)
  }
  return { rawBytes, changes, resolves, encoded }
}

/**
 * Selects up to `MAX_RECORDS` deduplicated records for walking one scope, prioritizing
 * root records, scope records (newest root versions first), then delegate records.
 */
function selectWalkRecords(
  rootBytes: readonly Uint8Array<ArrayBuffer>[],
  scopeBytes: readonly Uint8Array<ArrayBuffer>[],
  delegateBytes: readonly Uint8Array<ArrayBuffer>[],
): Uint8Array<ArrayBuffer>[] {
  const out: Uint8Array<ArrayBuffer>[] = []
  const pushAll = (list: readonly Uint8Array<ArrayBuffer>[]) => {
    for (const item of list) {
      if (out.length >= MAX_RECORDS) break
      out.push(item)
    }
  }
  pushAll(rootBytes)
  pushAll([...scopeBytes].toReversed())
  pushAll(delegateBytes)
  return out
}

/**
 * Computes the bounded delegate steps of an open segment (stopping before any out-of-bounds step).
 */
async function boundedOpenDelegateSteps(options: {
  readonly segment: Segment
  readonly delegateBytes: readonly Uint8Array[]
  readonly logs: ReadonlyMap<string, LogState>
  readonly project: string
  readonly branch: string
}): Promise<
  | { readonly status: 'valid'; readonly steps: readonly Step[] }
  | { readonly status: 'conflict'; readonly version: number; readonly ids: readonly string[]; readonly reason: string }
  | { readonly status: 'other' }
> {
  const { segment, delegateBytes, logs, project, branch } = options
  const raw = await followPolicy({
    first: segment.delegate,
    records: delegateBytes,
    logs,
    project,
    branch,
    follow: [],
  })
  if (raw.status === 'conflict') {
    return { status: 'conflict', version: raw.version, ids: raw.ids, reason: raw.reason }
  }
  if (raw.status !== 'valid') {
    return { status: 'other' }
  }
  const byId = new Map<string, Uint8Array>()
  for (const bytes of delegateBytes) {
    byId.set(await recordId('stmt1', bytes), bytes)
  }
  const steps: Step[] = [raw.steps[0]!]
  const bounds = segment.rotation
  for (const step of raw.steps.slice(1)) {
    const cut = step.cut!
    const changeBytes = byId.get(step.rotation!)
    if (!changeBytes) break
    const change = tryDecodeRotation(changeBytes)
    if (!change) break
    const inside =
      bounds !== null &&
      cut.from >= segment.start &&
      step.policy.owners.every((owner) => bounds.allowedOwners.includes(owner)) &&
      step.policy.threshold >= bounds.minThreshold &&
      step.policy.headSigners === undefined &&
      change.carryDelegations.length === 0
    if (!inside) break
    steps.push(step)
  }
  return { status: 'valid', steps }
}

/**
 * Coordinates pinned roots, scope grants/revokes, delegate owner changes, pooled heads,
 * evidence assembly (`GET /api/v1/scope`), and scoped release verification.
 */
export class ScopeService {
  private readonly roots: RootsService
  private readonly repo: ScopeRepo
  private readonly identities: IdentitiesService
  private readonly reposRepo: ReposRepo
  private readonly releasesRepo: ReleasesRepo
  private readonly now: () => Date
  private onScopeChanged?: (project: string, branch: string) => Promise<void>
  private readonly rootLocks = new Map<string, Promise<unknown>>()

  constructor(options: {
    roots: RootsService
    repo: ScopeRepo
    identities: IdentitiesService
    reposRepo: ReposRepo
    releasesRepo: ReleasesRepo
    now?: () => Date
    onScopeChanged?: (project: string, branch: string) => Promise<void>
  }) {
    this.roots = options.roots
    this.repo = options.repo
    this.identities = options.identities
    this.reposRepo = options.reposRepo
    this.releasesRepo = options.releasesRepo
    this.now = options.now ?? (() => new Date())
    this.onScopeChanged = options.onScopeChanged
  }

  setOnScopeChanged(cb: (project: string, branch: string) => Promise<void>): void {
    this.onScopeChanged = cb
  }

  private async withRootLock<T>(rootChain: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.rootLocks.get(rootChain) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.then(() => gate)
    this.rootLocks.set(rootChain, tail)
    await prev
    try {
      return await fn()
    } finally {
      release()
      if (this.rootLocks.get(rootChain) === tail) {
        this.rootLocks.delete(rootChain)
      }
    }
  }

  private async verifyOfferedLogs(offered: readonly ParsedOfferedLog[]): Promise<VerifiedOfferedLog[]> {
    const out: VerifiedOfferedLog[] = []
    for (let i = 0; i < offered.length; i += 1) {
      const entry = offered[i]!
      const checked = await this.identities.verifyOffered(entry.signed)
      if (checked.status !== 'valid') {
        throw new HttpError(400, `Offered key log #${i} invalid at entry ${checked.at}: ${checked.reason}`)
      }
      out.push({ state: checked.state, wire: entry.wire })
    }
    return out
  }

  private collectPeopleFromStored(
    pinned: PinnedRoot,
    encodedRecords: readonly string[],
    heads: readonly WireHeadFile[],
    extraPeople: readonly string[] = [],
  ): string[] {
    const people = new Set<string>(pinned.first.owners)
    for (const hs of pinned.first.headSigners?.owners ?? []) people.add(hs)
    for (const p of extraPeople) people.add(p)

    for (const b64 of encodedRecords) {
      let bytes: Uint8Array
      try {
        bytes = decodeBase64Strict(b64, SCOPE_LIMITS.recordBytes)
      } catch {
        continue
      }
      const rot = tryDecodeRotation(bytes)
      if (rot) {
        for (const o of rot.next.owners) people.add(o)
        for (const hs of rot.next.headSigners?.owners ?? []) people.add(hs)
        continue
      }
      const grant = tryDecodeGrant(bytes)
      if (grant) {
        for (const o of grant.delegate.owners) people.add(o)
        for (const ao of grant.rotation?.allowedOwners ?? []) people.add(ao)
      }
    }

    for (const head of heads) {
      for (const sig of head.signatures) people.add(sig.person)
      try {
        const decoded = decodeHead(wireHeadToHeadFile(head))
        for (const s of decoded.signers) people.add(s)
      } catch {
        // Ignore unreadable head while collecting people.
      }
    }
    return [...people].toSorted(compareUtf8)
  }

  /**
   * Loads trusted key logs for `people` under `pinned`, combining root bootstrap inception entries
   * with verified stored identity logs (advancing when stored logs are ahead of bootstrap).
   */
  private async loadTrustedLogs(
    pinned: PinnedRoot,
    people: readonly string[],
  ): Promise<{
    readonly states: Map<string, LogState>
    readonly wireByPerson: Map<string, readonly WireSignedEntry[]>
  }> {
    const states = new Map<string, LogState>()
    const wireByPerson = new Map<string, readonly WireSignedEntry[]>()

    const bootstrapByPerson = new Map<string, { state: LogState; wire: readonly WireSignedEntry[] }>()
    for (let i = 0; i < pinned.logs.length; i += 1) {
      const state = pinned.logs[i]!
      const bootEntry = pinned.bootstrap.logs[i]!
      const wire: readonly WireSignedEntry[] = [{ bytes: bootEntry.bytes, signatures: [...bootEntry.signatures] }]
      bootstrapByPerson.set(state.person, { state, wire })
    }

    const wanted = new Set<string>([...people, ...bootstrapByPerson.keys()])
    for (const person of wanted) {
      const boot = bootstrapByPerson.get(person)
      const stored = await this.identities.verifyStored(person)
      if (stored && boot) {
        const merged = mergeLogs(new Map([[person, boot.state]]), [{ state: stored.state, source: 'stored' }])
        const state = merged.logs.get(person)!
        states.set(person, state)
        wireByPerson.set(person, state.head === stored.state.head ? stored.record.log : boot.wire)
      } else if (stored) {
        states.set(person, stored.state)
        wireByPerson.set(person, stored.record.log)
      } else if (boot) {
        states.set(person, boot.state)
        wireByPerson.set(person, boot.wire)
      }
    }

    return { states, wireByPerson }
  }

  private mergeWithOfferedLogs(
    trusted: ReadonlyMap<string, LogState>,
    verifiedOffered: readonly VerifiedOfferedLog[],
    sourceLabel: string,
  ): {
    readonly logs: Map<string, LogState>
    readonly advancing: Map<string, { readonly state: LogState; readonly wire: readonly WireSignedEntry[] }>
  } {
    const offeredInput: OfferedLog[] = verifiedOffered.map((entry, idx) => ({
      state: entry.state,
      source: `${sourceLabel} #${idx}`,
    }))
    const merged = mergeLogs(trusted, offeredInput)
    for (const fork of merged.forked) {
      const mine = trusted.get(fork.person)
      if (!mine) continue
      for (const offered of verifiedOffered) {
        if (offered.state.person !== fork.person) continue
        if (offered.state.head !== mine.head) {
          this.identities.recordForkedEvidence(mine, offered.state, offered.wire, sourceLabel, fork.at)
        }
      }
    }

    const advancing = new Map<string, { readonly state: LogState; readonly wire: readonly WireSignedEntry[] }>()
    for (const [person, state] of merged.logs) {
      const n = state.entries.length
      const matched = verifiedOffered.find(
        (entry) => entry.state.person === person && entry.state.entries[n - 1]?.id === state.head,
      )
      if (!matched) continue
      advancing.set(person, { state, wire: matched.wire.slice(0, n) })
    }
    return { logs: merged.logs, advancing }
  }

  private async commitAdvancingLogs(
    advancing: ReadonlyMap<string, { readonly state: LogState; readonly wire: readonly WireSignedEntry[] }>,
  ): Promise<void> {
    for (const [, entry] of advancing) {
      await this.identities.advanceIfAhead(entry.state, entry.wire, {
        allowNew: true,
        skipHardwareCheck: true,
      })
    }
  }

  private async buildNodeHolder(
    pinned: PinnedRoot,
    logs: ReadonlyMap<string, LogState>,
    extraPlaces: readonly { readonly project: string; readonly branch: string }[] = [],
  ): Promise<{
    readonly holder: Holder
    readonly rootWalk: Walk
    readonly rootChanges: Map<string, number>
    readonly rootHeldIds: Set<string>
    readonly delegateBytesByPlace: Map<string, readonly Uint8Array[]>
  }> {
    const store = this.repo.readRootStore(pinned.chain)
    const rootBytes = store.rootRecords.map((b64) => decodeBase64Strict(b64, SCOPE_LIMITS.recordBytes))
    const rootWalk = await followPolicy({
      first: pinned.first,
      records: rootBytes,
      logs,
      project: pinned.project,
      branch: pinned.branch,
      follow: [],
    })

    const rootChanges = new Map<string, number>()
    const rootHeldIds = new Set<string>()
    for (const bytes of rootBytes) {
      const id = await recordId('stmt1', bytes)
      rootHeldIds.add(id)
      const rot = tryDecodeRotation(bytes)
      if (rot && rot.project === pinned.project && rot.branch === pinned.branch && rot.chain === pinned.chain) {
        rootChanges.set(id, rot.version)
      }
    }

    const placeMap = new Map<string, { readonly project: string; readonly branch: string }>()
    for (const place of this.repo.listScopePlaces(pinned.chain)) {
      placeMap.set(JSON.stringify([place.project, place.branch]), place)
    }
    for (const place of extraPlaces) {
      placeMap.set(JSON.stringify([place.project, place.branch]), place)
    }
    const places = [...placeMap.values()].toSorted(
      (a, b) => compareUtf8(a.project, b.project) || compareUtf8(a.branch, b.branch),
    )

    const pin = { project: pinned.project, branch: pinned.branch, first: pinned.first }
    const scopes: HolderScope[] = []
    const delegateBytesByPlace = new Map<string, readonly Uint8Array[]>()

    for (const { project, branch } of places) {
      const listing = this.repo.listAllRecordsForScope(pinned.chain, project, branch)
      const scopeBytes = listing.scopeRecords.map((b64) => decodeBase64Strict(b64, SCOPE_LIMITS.recordBytes))
      const delBytes = listing.delegateRecords.map((b64) => decodeBase64Strict(b64, SCOPE_LIMITS.recordBytes))
      delegateBytesByPlace.set(JSON.stringify([project, branch]), delBytes)
      const walkRecords = selectWalkRecords(rootBytes, scopeBytes, delBytes)
      const walk = await followScope({
        pin,
        records: walkRecords,
        heads: [],
        logs,
        project,
        branch,
        follow: [],
      })
      const delegates = await rawDelegateWalks(walk, {
        records: delBytes,
        logs,
        project,
        branch,
        follow: [],
      })
      scopes.push({ project, branch, walk, delegates })
    }

    return {
      holder: {
        root: rootRefOf(pinned),
        rootSteps: rootWalk.status === 'valid' ? rootWalk.steps : [],
        scopes,
      },
      rootWalk,
      rootChanges,
      rootHeldIds,
      delegateBytesByPlace,
    }
  }

  private async recountStoredHeadsLocked(
    pinned: PinnedRoot,
    logs: ReadonlyMap<string, LogState>,
    now: Date,
    persist: boolean,
  ): Promise<readonly WireHeadFile[]> {
    const store = this.repo.readRootStore(pinned.chain)
    if (!store.heads.length) return []
    const headFiles = store.heads.map(wireHeadToHeadFile)
    const decodedHeads: ScopeHead[] = []
    for (const file of headFiles) {
      try {
        decodedHeads.push(decodeHead(file))
      } catch {
        // Skip unreadable head.
      }
    }
    const { holder, rootWalk } = await this.buildNodeHolder(pinned, logs, headPlaces(decodedHeads))
    // Keep stored heads unchanged whenever the root walk is not valid.
    if (rootWalk.status !== 'valid') {
      return store.heads
    }
    const known = knownItems(headFiles)
    const counted = await countedHeads(headFiles, holder, logs, now, known)
    const kept = keepHeads(counted, nodeHeadRank(holder))
    const nextWire = kept.map((item) => headFileToWireHead({ bytes: item.bytes, signatures: item.signatures }))
    if (persist) {
      this.repo.replaceHeads(pinned.chain, nextWire)
    }
    return nextWire
  }

  private async notifyAffectedScopesForRoot(pinned: PinnedRoot): Promise<void> {
    if (!this.onScopeChanged) return
    for (const place of this.repo.listScopePlaces(pinned.chain)) {
      await this.onScopeChanged(place.project, place.branch)
    }
  }

  private async ingestRootOwnerRecordLocked(
    pinned: PinnedRoot,
    item: ParsedScopeRecordItem,
    verifiedOffered: readonly VerifiedOfferedLog[],
    sourceLabel: string,
  ): Promise<RegisterScopeRecordResult> {
    const record = item.decoded.record as PolicyRotation | PolicyResolve
    const id = await recordId('stmt1', item.recordBytes)
    const store = this.repo.readRootStore(pinned.chain)
    if (store.rootRecords.includes(item.recordBase64)) {
      return { status: 200, body: { status: 'stored', id, kind: record.kind, root: rootRefOf(pinned) } }
    }

    const offeredPeople = verifiedOffered.map((o) => o.state.person)
    const people = this.collectPeopleFromStored(
      pinned,
      [...store.rootRecords, item.recordBase64],
      store.heads,
      offeredPeople,
    )
    const { states: trusted } = await this.loadTrustedLogs(pinned, people)
    const { logs: mergedLogs, advancing } = this.mergeWithOfferedLogs(trusted, verifiedOffered, sourceLabel)

    const { rawBytes, changes, resolves } = await decodeOwnerMaps(store.rootRecords)
    const allChanges = new Map(changes)
    const allResolves = new Map(resolves)
    if (record.kind === 'policy-rotate') allChanges.set(id, record)
    else allResolves.set(id, record)

    const walk = await followPolicy({
      first: pinned.first,
      records: [...rawBytes, item.recordBytes],
      logs: mergedLogs,
      project: pinned.project,
      branch: pinned.branch,
      follow: [],
    })

    if (walk.status === 'invalid') {
      throw new HttpError(403, walk.reason, { code: 'D-ROOT', text: walk.reason, status: 'invalid' })
    }
    if (walk.status === 'cannot-verify') {
      throw new HttpError(422, walk.reason, {
        code: 'D-ROOT',
        text: walk.reason,
        need: walk.need,
        status: 'cannot-verify',
      })
    }
    if (walk.status === 'conflict') {
      if (walk.ids.includes(id)) {
        this.repo.addRootRecord(pinned.chain, item.recordBase64)
        await this.commitAdvancingLogs(advancing)
        await this.notifyAffectedScopesForRoot(pinned)
        return {
          status: 409,
          body: {
            status: 'conflict',
            code: 'D-ROOT',
            text: walk.reason,
            reason: walk.reason,
            ids: walk.ids,
            version: walk.version,
            id,
            root: rootRefOf(pinned),
          },
        }
      }
      throw new HttpError(409, walk.reason, {
        code: 'D-ROOT',
        text: walk.reason,
        ids: walk.ids,
        version: walk.version,
        status: 'conflict',
      })
    }

    if (record.kind === 'policy-rotate') {
      const step = walk.steps.find((s) => s.rotation === id)
      if (step) {
        this.repo.addRootRecord(pinned.chain, item.recordBase64)
        await this.commitAdvancingLogs(advancing)
        await this.recountStoredHeadsLocked(pinned, mergedLogs, this.now(), true)
        await this.notifyAffectedScopesForRoot(pinned)
        return {
          status: 201,
          body: {
            status: 'valid',
            id,
            kind: record.kind,
            root: rootRefOf(pinned),
            step: { version: step.version, policy: step.policy.id, rotation: step.rotation },
          },
        }
      }
      const top = walk.steps.at(-1)!
      if (record.version > top.version + 1) {
        const msg = `The change of owners requires root version ${top.version + 1} first.`
        throw new HttpError(422, msg, {
          code: 'D-ROOT',
          text: msg,
          need: [{ kind: 'change', version: top.version + 1 }],
          status: 'cannot-verify',
        })
      }
      const before = walk.steps.find((s) => s.version === record.version - 1)
      if (!before) {
        throw new HttpError(403, 'The change of owners does not follow the root policy walk.', {
          code: 'D-ROOT',
          text: 'The change of owners does not follow the root policy walk.',
          status: 'invalid',
        })
      }
      const checked = await checkRotation(item.recordBytes, {
        project: pinned.project,
        branch: pinned.branch,
        before,
        logs: mergedLogs,
        changes: allChanges,
        resolves: allResolves,
      })
      if (checked.status === 'invalid') {
        throw new HttpError(403, checked.reason, { code: 'D-ROOT', text: checked.reason, status: 'invalid' })
      }
      if (checked.status === 'cannot-verify') {
        throw new HttpError(422, checked.reason, {
          code: 'D-ROOT',
          text: checked.reason,
          need: checked.need,
          status: 'cannot-verify',
        })
      }
      throw new HttpError(403, 'The change of owners is not on the root walk.', {
        code: 'D-ROOT',
        text: 'The change of owners is not on the root walk.',
        status: 'invalid',
      })
    }

    // policy-resolve for root
    const top = walk.steps.at(-1)!
    if (record.version > top.version + 1) {
      const msg = `The resolve record requires root version ${top.version + 1} first.`
      throw new HttpError(422, msg, {
        code: 'D-ROOT',
        text: msg,
        need: [{ kind: 'change', version: top.version + 1 }],
        status: 'cannot-verify',
      })
    }
    const before = walk.steps.find((s) => s.version === record.version - 1)
    if (!before) {
      throw new HttpError(403, 'The resolve record does not follow the root policy walk.', {
        code: 'D-ROOT',
        text: 'The resolve record does not follow the root policy walk.',
        status: 'invalid',
      })
    }
    const checked = await checkResolve(item.recordBytes, {
      project: pinned.project,
      branch: pinned.branch,
      before,
      logs: mergedLogs,
      changes: allChanges,
      resolves: allResolves,
    })
    if (checked.status === 'invalid') {
      throw new HttpError(403, checked.reason, { code: 'D-ROOT', text: checked.reason, status: 'invalid' })
    }
    if (checked.status === 'cannot-verify') {
      throw new HttpError(422, checked.reason, {
        code: 'D-ROOT',
        text: checked.reason,
        need: checked.need,
        status: 'cannot-verify',
      })
    }
    this.repo.addRootRecord(pinned.chain, item.recordBase64)
    await this.commitAdvancingLogs(advancing)
    await this.recountStoredHeadsLocked(pinned, mergedLogs, this.now(), true)
    await this.notifyAffectedScopesForRoot(pinned)
    return {
      status: 201,
      body: { status: 'valid', id, kind: record.kind, root: rootRefOf(pinned) },
    }
  }

  private async ingestGrantOrRevokeLocked(
    pinned: PinnedRoot,
    item: ParsedScopeRecordItem,
    verifiedOffered: readonly VerifiedOfferedLog[],
    sourceLabel: string,
  ): Promise<RegisterScopeRecordResult> {
    const record = item.decoded.record as ScopeGrant | ScopeRevoke
    const id = await recordId('stmt1', item.recordBytes)
    const bucketKey = {
      rootProject: pinned.project,
      rootBranch: pinned.branch,
      rootChain: pinned.chain,
      rootVersion: record.rootVersion,
      project: record.project,
      branch: record.branch,
    }
    const store = this.repo.readRootStore(pinned.chain)
    const existingBucket =
      store.scopeRecords[
        scopeBucketKey(
          bucketKey.rootProject,
          bucketKey.rootBranch,
          bucketKey.rootChain,
          bucketKey.rootVersion,
          bucketKey.project,
          bucketKey.branch,
        )
      ] ?? []
    if (existingBucket.includes(item.recordBase64)) {
      return {
        status: 200,
        body: {
          status: 'stored',
          id,
          kind: record.kind,
          root: rootRefOf(pinned),
          project: record.project,
          branch: record.branch,
        },
      }
    }

    const listing = this.repo.listAllRecordsForScope(pinned.chain, record.project, record.branch)
    const offeredPeople = verifiedOffered.map((o) => o.state.person)
    const people = this.collectPeopleFromStored(
      pinned,
      [...listing.rootRecords, ...listing.scopeRecords, ...listing.delegateRecords, item.recordBase64],
      listing.heads,
      offeredPeople,
    )
    const { states: trusted } = await this.loadTrustedLogs(pinned, people)
    const { logs: mergedLogs, advancing } = this.mergeWithOfferedLogs(trusted, verifiedOffered, sourceLabel)

    const rootBytes = listing.rootRecords.map((b64) => decodeBase64Strict(b64, SCOPE_LIMITS.recordBytes))
    const scopeBytes = listing.scopeRecords.map((b64) => decodeBase64Strict(b64, SCOPE_LIMITS.recordBytes))
    const walkRecords = selectWalkRecords(rootBytes, [...scopeBytes, item.recordBytes], [])

    const walk = await followScope({
      pin: { project: pinned.project, branch: pinned.branch, first: pinned.first },
      records: walkRecords,
      heads: [],
      logs: mergedLogs,
      project: record.project,
      branch: record.branch,
      follow: [],
    })

    if (walk.status === 'invalid') {
      throw new HttpError(403, walk.reason, { code: walk.code, text: walk.reason, status: 'invalid' })
    }
    if (walk.status === 'cannot-verify') {
      throw new HttpError(422, walk.reason, {
        code: walk.code,
        text: walk.reason,
        need: walk.need,
        status: 'cannot-verify',
      })
    }
    if (walk.status === 'conflict') {
      if (walk.ids.includes(id)) {
        this.repo.addScopeRecord(bucketKey, item.recordBase64)
        await this.commitAdvancingLogs(advancing)
        await this.recountStoredHeadsLocked(pinned, mergedLogs, this.now(), true)
        await this.onScopeChanged?.(record.project, record.branch)
        return {
          status: 409,
          body: {
            status: 'conflict',
            code: walk.code,
            text: walk.reason,
            reason: walk.reason,
            ids: walk.ids,
            id,
            root: rootRefOf(pinned),
            project: record.project,
            branch: record.branch,
          },
        }
      }
      throw new HttpError(409, walk.reason, {
        code: walk.code,
        text: walk.reason,
        ids: walk.ids,
        status: 'conflict',
      })
    }

    if (walk.status !== 'valid') {
      throw new HttpError(500, 'Unexpected scope walk status.')
    }

    if (walk.chain.includes(id)) {
      this.repo.addScopeRecord(bucketKey, item.recordBase64)
      await this.commitAdvancingLogs(advancing)
      await this.recountStoredHeadsLocked(pinned, mergedLogs, this.now(), true)
      await this.onScopeChanged?.(record.project, record.branch)
      return {
        status: 201,
        body: {
          status: 'valid',
          id,
          kind: record.kind,
          root: rootRefOf(pinned),
          project: record.project,
          branch: record.branch,
          tip: walk.chain.at(-1) ?? null,
        },
      }
    }

    // Record was not placed on the chain: classify invalid (403) vs cannot-verify (422).
    const top = walk.rootSteps.at(-1)!
    if (record.rootVersion > top.version) {
      const msg = `The record targets root version ${record.rootVersion}, above this node's top version ${top.version}.`
      throw new HttpError(422, msg, {
        code: 'D-ROOT',
        text: msg,
        need: [{ kind: 'change', version: top.version + 1 }],
        status: 'cannot-verify',
      })
    }
    if (record.rootVersion < top.version) {
      const msg = `The record is for older root version ${record.rootVersion} and is not carried on the chain.`
      throw new HttpError(403, msg, { code: 'D-DROPPED', text: msg, status: 'invalid' })
    }
    if (walk.ended !== null) {
      const msg = `The root change ${walk.ended} ended the chain for ${record.project} ${record.branch}.`
      throw new HttpError(403, msg, { code: 'D-DROPPED', text: msg, status: 'invalid' })
    }
    if (record.previous !== null && !walk.chain.includes(record.previous)) {
      if (!walk.recordIds.has(record.previous)) {
        const msg = `This node does not hold the previous record ${record.previous}.`
        throw new HttpError(422, msg, {
          code: 'D-NONE',
          text: msg,
          need: [{ kind: 'record', id: record.previous }],
          status: 'cannot-verify',
        })
      }
      const msg = `The previous record ${record.previous} is not on the chain.`
      throw new HttpError(403, msg, { code: 'D-NONE', text: msg, status: 'invalid' })
    }

    const prefix = record.previous === null ? [] : walk.chain.slice(0, walk.chain.indexOf(record.previous) + 1)
    if (!(await chainAllows(record, prefix, walk.records))) {
      const msg = `The record ${id} does not follow the chain rules for ${record.project} ${record.branch}.`
      throw new HttpError(403, msg, { code: 'D-CUT', text: msg, status: 'invalid' })
    }

    const { count, missing } = await scopeApproval(id, record, top.policy.owners, mergedLogs)
    if (count < top.policy.threshold) {
      if (missing.length > 0 && count + missing.length >= top.policy.threshold) {
        const persons = missing.toSorted(compareUtf8)
        const msg = `${count} of ${top.policy.threshold} owners of the root approved ${id}. Newer key logs are needed for: ${persons.join(', ')}.`
        throw new HttpError(422, msg, {
          code: 'D-NONE',
          text: msg,
          need: persons.map((person) => ({ kind: 'keylog', person })),
          status: 'cannot-verify',
        })
      }
      const msg = `${count} of ${top.policy.threshold} owners of the root approved ${id}; the record cannot reach threshold.`
      throw new HttpError(403, msg, { code: 'D-NONE', text: msg, status: 'invalid' })
    }

    const msg = `The record ${id} is not on the chain for ${record.project} ${record.branch}.`
    throw new HttpError(403, msg, { code: 'D-NONE', text: msg, status: 'invalid' })
  }

  private async ingestDelegateOwnerRecordLocked(
    pinned: PinnedRoot,
    segment: Segment,
    item: ParsedScopeRecordItem,
    verifiedOffered: readonly VerifiedOfferedLog[],
    sourceLabel: string,
  ): Promise<RegisterScopeRecordResult> {
    const record = item.decoded.record as PolicyRotation | PolicyResolve
    const id = await recordId('stmt1', item.recordBytes)
    const delKey = { project: record.project, branch: record.branch, delegateChain: record.chain }
    const store = this.repo.readRootStore(pinned.chain)
    const existingBucket =
      store.delegateRecords[delegateBucketKey(delKey.project, delKey.branch, delKey.delegateChain)] ?? []
    if (existingBucket.includes(item.recordBase64)) {
      return {
        status: 200,
        body: {
          status: 'stored',
          id,
          kind: record.kind,
          project: record.project,
          branch: record.branch,
          chain: record.chain,
        },
      }
    }

    const listing = this.repo.listAllRecordsForScope(pinned.chain, record.project, record.branch)
    const offeredPeople = verifiedOffered.map((o) => o.state.person)
    const people = this.collectPeopleFromStored(
      pinned,
      [...listing.rootRecords, ...listing.scopeRecords, ...existingBucket, item.recordBase64],
      listing.heads,
      offeredPeople,
    )
    const { states: trusted } = await this.loadTrustedLogs(pinned, people)
    const { logs: mergedLogs, advancing } = this.mergeWithOfferedLogs(trusted, verifiedOffered, sourceLabel)

    const { rawBytes, changes, resolves } = await decodeOwnerMaps(existingBucket)
    const allChanges = new Map(changes)
    const allResolves = new Map(resolves)
    if (record.kind === 'policy-rotate') allChanges.set(id, record)
    else allResolves.set(id, record)

    const walk = await followPolicy({
      first: segment.delegate,
      records: [...rawBytes, item.recordBytes],
      logs: mergedLogs,
      project: record.project,
      branch: record.branch,
      follow: [],
    })

    if (walk.status === 'invalid') {
      throw new HttpError(403, walk.reason, { code: 'D-RELEASE', text: walk.reason, status: 'invalid' })
    }
    if (walk.status === 'cannot-verify') {
      throw new HttpError(422, walk.reason, {
        code: 'D-RELEASE',
        text: walk.reason,
        need: walk.need,
        status: 'cannot-verify',
      })
    }
    if (walk.status === 'conflict') {
      if (walk.ids.includes(id)) {
        this.repo.addDelegateRecord(pinned.chain, delKey, item.recordBase64)
        await this.commitAdvancingLogs(advancing)
        await this.recountStoredHeadsLocked(pinned, mergedLogs, this.now(), true)
        await this.onScopeChanged?.(record.project, record.branch)
        return {
          status: 409,
          body: {
            status: 'conflict',
            code: 'D-RELEASE',
            text: walk.reason,
            reason: walk.reason,
            ids: walk.ids,
            version: walk.version,
            id,
            project: record.project,
            branch: record.branch,
            chain: record.chain,
          },
        }
      }
      throw new HttpError(409, walk.reason, {
        code: 'D-RELEASE',
        text: walk.reason,
        ids: walk.ids,
        version: walk.version,
        status: 'conflict',
      })
    }

    if (record.kind === 'policy-rotate') {
      const step = walk.steps.find((s) => s.rotation === id)
      if (step) {
        this.repo.addDelegateRecord(pinned.chain, delKey, item.recordBase64)
        await this.commitAdvancingLogs(advancing)
        await this.recountStoredHeadsLocked(pinned, mergedLogs, this.now(), true)
        await this.onScopeChanged?.(record.project, record.branch)
        return {
          status: 201,
          body: {
            status: 'valid',
            id,
            kind: record.kind,
            project: record.project,
            branch: record.branch,
            chain: record.chain,
            step: { version: step.version, policy: step.policy.id, rotation: step.rotation },
          },
        }
      }
      const top = walk.steps.at(-1)!
      if (record.version > top.version + 1) {
        const msg = `The delegate change of owners requires version ${top.version + 1} first.`
        throw new HttpError(422, msg, {
          code: 'D-RELEASE',
          text: msg,
          need: [{ kind: 'change', version: top.version + 1 }],
          status: 'cannot-verify',
        })
      }
      const before = walk.steps.find((s) => s.version === record.version - 1)
      if (!before) {
        throw new HttpError(403, 'The delegate change of owners does not follow the delegate walk.', {
          code: 'D-RELEASE',
          text: 'The delegate change of owners does not follow the delegate walk.',
          status: 'invalid',
        })
      }
      const checked = await checkRotation(item.recordBytes, {
        project: record.project,
        branch: record.branch,
        before,
        logs: mergedLogs,
        changes: allChanges,
        resolves: allResolves,
      })
      if (checked.status === 'invalid') {
        throw new HttpError(403, checked.reason, { code: 'D-RELEASE', text: checked.reason, status: 'invalid' })
      }
      if (checked.status === 'cannot-verify') {
        throw new HttpError(422, checked.reason, {
          code: 'D-RELEASE',
          text: checked.reason,
          need: checked.need,
          status: 'cannot-verify',
        })
      }
      throw new HttpError(403, 'The delegate change of owners is not on the delegate walk.', {
        code: 'D-RELEASE',
        text: 'The delegate change of owners is not on the delegate walk.',
        status: 'invalid',
      })
    }

    // policy-resolve for delegate
    const top = walk.steps.at(-1)!
    if (record.version > top.version + 1) {
      const msg = `The delegate resolve record requires version ${top.version + 1} first.`
      throw new HttpError(422, msg, {
        code: 'D-RELEASE',
        text: msg,
        need: [{ kind: 'change', version: top.version + 1 }],
        status: 'cannot-verify',
      })
    }
    const before = walk.steps.find((s) => s.version === record.version - 1)
    if (!before) {
      throw new HttpError(403, 'The delegate resolve record does not follow the delegate walk.', {
        code: 'D-RELEASE',
        text: 'The delegate resolve record does not follow the delegate walk.',
        status: 'invalid',
      })
    }
    const checked = await checkResolve(item.recordBytes, {
      project: record.project,
      branch: record.branch,
      before,
      logs: mergedLogs,
      changes: allChanges,
      resolves: allResolves,
    })
    if (checked.status === 'invalid') {
      throw new HttpError(403, checked.reason, { code: 'D-RELEASE', text: checked.reason, status: 'invalid' })
    }
    if (checked.status === 'cannot-verify') {
      throw new HttpError(422, checked.reason, {
        code: 'D-RELEASE',
        text: checked.reason,
        need: checked.need,
        status: 'cannot-verify',
      })
    }
    this.repo.addDelegateRecord(pinned.chain, delKey, item.recordBase64)
    await this.commitAdvancingLogs(advancing)
    await this.recountStoredHeadsLocked(pinned, mergedLogs, this.now(), true)
    await this.onScopeChanged?.(record.project, record.branch)
    return {
      status: 201,
      body: {
        status: 'valid',
        id,
        kind: record.kind,
        project: record.project,
        branch: record.branch,
        chain: record.chain,
      },
    }
  }

  private async findPinnedSegmentForDelegate(
    project: string,
    branch: string,
    delegateChain: string,
    verifiedOffered: readonly VerifiedOfferedLog[],
    preferredRoot?: PinnedRoot,
  ): Promise<{ readonly pinned: PinnedRoot; readonly segment: Segment } | null> {
    const candidates = preferredRoot ? [preferredRoot] : this.roots.listRoots()
    const offeredPeople = verifiedOffered.map((o) => o.state.person)
    for (const pinned of candidates) {
      const listing = this.repo.listAllRecordsForScope(pinned.chain, project, branch)
      const people = this.collectPeopleFromStored(
        pinned,
        [...listing.rootRecords, ...listing.scopeRecords],
        [],
        offeredPeople,
      )
      const { states: trusted } = await this.loadTrustedLogs(pinned, people)
      const merged = mergeLogs(
        trusted,
        verifiedOffered.map((o, idx) => ({ state: o.state, source: `lookup #${idx}` })),
      )
      const rootBytes = listing.rootRecords.map((b64) => decodeBase64Strict(b64, SCOPE_LIMITS.recordBytes))
      const scopeBytes = listing.scopeRecords.map((b64) => decodeBase64Strict(b64, SCOPE_LIMITS.recordBytes))
      const walk = await followScope({
        pin: { project: pinned.project, branch: pinned.branch, first: pinned.first },
        records: selectWalkRecords(rootBytes, scopeBytes, []),
        heads: [],
        logs: merged.logs,
        project,
        branch,
        follow: [],
      })
      if (walk.status !== 'valid') continue
      const segment = walk.segments.find((s) => s.delegate.id === delegateChain)
      if (segment) {
        return { pinned, segment }
      }
    }
    return null
  }

  private async ingestParsedRecordUnlocked(
    item: ParsedScopeRecordItem,
    verifiedOffered: readonly VerifiedOfferedLog[],
    sourceLabel: string,
    expectedRoot?: PinnedRoot,
  ): Promise<RegisterScopeRecordResult> {
    if (item.decoded.kind === 'scope-grant' || item.decoded.kind === 'scope-revoke') {
      const record = item.decoded.record
      const pinned = this.roots.getByChain(record.root.chain)
      if (!pinned || !SAME_ROOT(rootRefOf(pinned), record.root)) {
        throw new HttpError(422, `This node pins no root for ${record.project}.`, {
          code: 'D-NO-ROOT',
          text: `This node pins no root for ${record.project}.`,
        })
      }
      if (expectedRoot && pinned.chain !== expectedRoot.chain) {
        throw new HttpError(422, `The record targets root ${record.root.chain}, not ${expectedRoot.chain}.`, {
          code: 'D-ROOT',
          text: `The record targets root ${record.root.chain}, not ${expectedRoot.chain}.`,
        })
      }
      return expectedRoot
        ? this.ingestGrantOrRevokeLocked(pinned, item, verifiedOffered, sourceLabel)
        : this.withRootLock(pinned.chain, () =>
            this.ingestGrantOrRevokeLocked(pinned, item, verifiedOffered, sourceLabel),
          )
    }

    const record = item.decoded.record
    const reader = readerOf(record.project)
    if (reader === 'bad') {
      throw new HttpError(400, roleNameText(record.project))
    }
    if (reader === 'plain') {
      const pinned = this.roots.getByChain(record.chain)
      if (!pinned || pinned.project !== record.project || pinned.branch !== record.branch) {
        const msg = `This node pins no root for ${record.project} ${record.branch} ${record.chain}.`
        throw new HttpError(422, msg, { code: 'D-NO-ROOT', text: msg })
      }
      if (expectedRoot && pinned.chain !== expectedRoot.chain) {
        throw new HttpError(422, `The record targets root ${record.chain}, not ${expectedRoot.chain}.`, {
          code: 'D-ROOT',
          text: `The record targets root ${record.chain}, not ${expectedRoot.chain}.`,
        })
      }
      return expectedRoot
        ? this.ingestRootOwnerRecordLocked(pinned, item, verifiedOffered, sourceLabel)
        : this.withRootLock(pinned.chain, () =>
            this.ingestRootOwnerRecordLocked(pinned, item, verifiedOffered, sourceLabel),
          )
    }

    // Role-project policy-rotate / policy-resolve: chain must be the delegate of a segment on the node's chain.
    if (!this.roots.hasAnyRoots()) {
      throw new HttpError(422, `This node pins no root for ${record.project}.`, {
        code: 'D-NO-ROOT',
        text: `This node pins no root for ${record.project}.`,
      })
    }
    const found = await this.findPinnedSegmentForDelegate(
      record.project,
      record.branch,
      record.chain,
      verifiedOffered,
      expectedRoot,
    )
    if (!found) {
      const msg = `No segment on this node's chain for ${record.project} ${record.branch} delegates to ${record.chain}.`
      throw new HttpError(422, msg, { code: 'D-NONE', text: msg })
    }
    if (expectedRoot) {
      return this.ingestDelegateOwnerRecordLocked(found.pinned, found.segment, item, verifiedOffered, sourceLabel)
    }
    return this.withRootLock(found.pinned.chain, async () => {
      const rechecked = await this.findPinnedSegmentForDelegate(
        record.project,
        record.branch,
        record.chain,
        verifiedOffered,
        found.pinned,
      )
      if (!rechecked) {
        const msg = `No segment on this node's chain for ${record.project} ${record.branch} delegates to ${record.chain}.`
        throw new HttpError(422, msg, { code: 'D-NONE', text: msg })
      }
      return this.ingestDelegateOwnerRecordLocked(
        rechecked.pinned,
        rechecked.segment,
        item,
        verifiedOffered,
        sourceLabel,
      )
    })
  }

  /**
   * `POST /api/v1/scope`
   * Validates `{ record, logs }`, verifies and stores the record only when the walk places it on the chain
   * or as a valid rival (`409` with rival evidence).
   */
  async registerScopeRecord(body: unknown): Promise<RegisterScopeRecordResult> {
    const parsed = parseScopePostBody(body)
    const verifiedOffered = await this.verifyOfferedLogs(parsed.offeredLogs)
    return this.ingestParsedRecordUnlocked(parsed, verifiedOffered, 'POST /api/v1/scope')
  }

  /**
   * `POST /api/v1/scope/heads`
   * Validates `{ head, records, logs }`, applies each record in order, merges logs, checks root pin,
   * pooled head-signer threshold, clock bounds, and whether the node's walk meets the head (returning
   * `422 { code: 'D-HEAD-NEED', need }` with the union of root and followed-scope needs when unmet).
   */
  async registerScopeHead(body: unknown, nowOverride?: Date): Promise<RegisterScopeHeadResult> {
    const parsed = parseScopeHeadPostBody(body)
    const now = nowOverride ?? this.now()
    const pinned = this.roots.getByChain(parsed.head.root.chain)
    if (!pinned || !SAME_ROOT(rootRefOf(pinned), parsed.head.root)) {
      const msg = `This node pins no root for ${parsed.head.root.project} ${parsed.head.root.branch} ${parsed.head.root.chain}.`
      throw new HttpError(422, msg, { code: 'D-NO-ROOT', text: msg })
    }
    const verifiedOffered = await this.verifyOfferedLogs(parsed.offeredLogs)

    return this.withRootLock(pinned.chain, async () => {
      // 1. Process each accompanying record in given order by the POST /api/v1/scope rule.
      let deferred: ParsedScopeRecordItem[] = []
      for (const rec of parsed.records) {
        try {
          await this.ingestParsedRecordUnlocked(rec, verifiedOffered, 'POST /api/v1/scope/heads', pinned)
        } catch (error) {
          // Records awaiting missing dependencies do not block computing the head's exact D-HEAD-NEED union,
          // while bad form (400) or invalid records (403) refuse the request immediately.
          if (error instanceof HttpError && error.status === 422) {
            deferred.push(rec)
            continue
          }
          throw error
        }
      }
      // Retry deferred records while progress is made (e.g. dependency appeared later in the same batch).
      while (deferred.length > 0) {
        const nextDeferred: ParsedScopeRecordItem[] = []
        let progressed = false
        for (const rec of deferred) {
          try {
            await this.ingestParsedRecordUnlocked(rec, verifiedOffered, 'POST /api/v1/scope/heads', pinned)
            progressed = true
          } catch (error) {
            if (error instanceof HttpError && error.status === 422) {
              nextDeferred.push(rec)
              continue
            }
            throw error
          }
        }
        deferred = nextDeferred
        if (!progressed) break
      }
      // Handle a multi-record carry path delivered together when the root rotation carrying it is already stored.
      if (deferred.length > 1) {
        const byPlace = new Map<string, ParsedScopeRecordItem[]>()
        for (const rec of deferred) {
          if (rec.decoded.kind !== 'scope-grant' && rec.decoded.kind !== 'scope-revoke') continue
          if (!SAME_ROOT(rootRefOf(pinned), rec.decoded.record.root)) continue
          const key = JSON.stringify([rec.decoded.record.project, rec.decoded.record.branch])
          const list = byPlace.get(key) ?? []
          list.push(rec)
          byPlace.set(key, list)
        }
        for (const group of byPlace.values()) {
          if (group.length < 2) continue
          const first = group[0]!.decoded.record as ScopeGrant | ScopeRevoke
          const listing = this.repo.listAllRecordsForScope(pinned.chain, first.project, first.branch)
          const offeredPeople = verifiedOffered.map((o) => o.state.person)
          const groupPeople = this.collectPeopleFromStored(
            pinned,
            [...listing.rootRecords, ...listing.scopeRecords, ...group.map((g) => g.recordBase64)],
            listing.heads,
            offeredPeople,
          )
          const { states: groupTrusted } = await this.loadTrustedLogs(pinned, groupPeople)
          const { logs: groupLogs, advancing: groupAdvancing } = this.mergeWithOfferedLogs(
            groupTrusted,
            verifiedOffered,
            'POST /api/v1/scope/heads',
          )
          const rootBytes = listing.rootRecords.map((b64) => decodeBase64Strict(b64, SCOPE_LIMITS.recordBytes))
          const scopeBytes = listing.scopeRecords.map((b64) => decodeBase64Strict(b64, SCOPE_LIMITS.recordBytes))
          const walk = await followScope({
            pin: { project: pinned.project, branch: pinned.branch, first: pinned.first },
            records: selectWalkRecords(rootBytes, [...scopeBytes, ...group.map((g) => g.recordBytes)], []),
            heads: [],
            logs: groupLogs,
            project: first.project,
            branch: first.branch,
            follow: [],
          })
          if (walk.status === 'valid') {
            let storedAny = false
            for (const rec of group) {
              const recId = await recordId('stmt1', rec.recordBytes)
              if (!walk.chain.includes(recId)) continue
              const r = rec.decoded.record as ScopeGrant | ScopeRevoke
              this.repo.addScopeRecord(
                {
                  rootProject: pinned.project,
                  rootBranch: pinned.branch,
                  rootChain: pinned.chain,
                  rootVersion: r.rootVersion,
                  project: r.project,
                  branch: r.branch,
                },
                rec.recordBase64,
              )
              storedAny = true
            }
            if (storedAny) {
              await this.commitAdvancingLogs(groupAdvancing)
              await this.onScopeChanged?.(first.project, first.branch)
            }
          }
        }
      }

      // 2. Load stored records + heads and merge all offered logs.
      const store = this.repo.readRootStore(pinned.chain)
      const allEncoded: string[] = [
        ...store.rootRecords,
        ...Object.values(store.scopeRecords).flat(),
        ...Object.values(store.delegateRecords).flat(),
      ]
      const offeredPeople = verifiedOffered.map((o) => o.state.person)
      const people = this.collectPeopleFromStored(pinned, allEncoded, [...store.heads, parsed.wireHead], offeredPeople)
      const { states: trusted } = await this.loadTrustedLogs(pinned, people)
      const { logs: mergedLogs, advancing } = this.mergeWithOfferedLogs(
        trusted,
        verifiedOffered,
        'POST /api/v1/scope/heads',
      )

      const storedHeadFiles = store.heads.map(wireHeadToHeadFile)
      const decodedStoredHeads: ScopeHead[] = []
      for (const file of storedHeadFiles) {
        try {
          decodedStoredHeads.push(decodeHead(file))
        } catch {
          // Ignore unreadable stored head.
        }
      }
      const followedPlaces = headPlaces([parsed.head, ...decodedStoredHeads])
      const { holder, rootWalk, rootChanges, rootHeldIds, delegateBytesByPlace } = await this.buildNodeHolder(
        pinned,
        mergedLogs,
        followedPlaces,
      )

      if (rootWalk.status === 'conflict') {
        throw new HttpError(409, rootWalk.reason, {
          code: 'D-ROOT',
          text: rootWalk.reason,
          ids: rootWalk.ids,
          status: 'conflict',
        })
      }
      if (rootWalk.status === 'cannot-verify') {
        throw new HttpError(422, rootWalk.reason, {
          code: 'D-ROOT',
          text: rootWalk.reason,
          need: rootWalk.need,
          status: 'cannot-verify',
        })
      }
      if (rootWalk.status !== 'valid') {
        throw new HttpError(403, rootWalk.reason, {
          code: 'D-ROOT',
          text: rootWalk.reason,
          status: 'invalid',
        })
      }

      // 3. Signature pooling against any stored copy of the exact same head bytes.
      const headId = await recordId('stmt1', parsed.headFile.bytes)
      const sameBytesCopies: HeadFile[] = []
      for (const file of storedHeadFiles) {
        if ((await recordId('stmt1', file.bytes)) === headId) {
          sameBytesCopies.push(file)
        }
      }
      const pooledList = await poolHeads([...sameBytesCopies, parsed.headFile], holder.root)
      const pooled = pooledList[0]!
      const signers = topHeadSigners(holder.rootSteps)
      const known = knownItems(storedHeadFiles)
      const count = await countedSigners(pooled.head, pooled.signatures, mergedLogs, signers, known)
      if (!reachesThreshold(count, signers)) {
        const msg = 'The head does not meet the threshold of the root head signers.'
        throw new HttpError(403, msg, { code: 'D-NO-HEAD', text: msg })
      }

      // 4. Clock bounds check: now < expires <= now + 30 days + 15 minutes.
      if (!headLive(parsed.head, now)) {
        const msg = 'The head has ended or ends more than 30 days after the node clock.'
        throw new HttpError(422, msg, { code: 'D-NO-HEAD', text: msg })
      }

      // 5. Walk-meets-head check: compute exact union of needs across root + all followed scopes when unmet.
      const rankFn = nodeHeadRank(holder)
      if (rankFn(parsed.head) === HEAD_UNMET) {
        const check = await computeNodeHeadNeeds({
          head: parsed.head,
          holder,
          rootPending: rootWalk.pending,
          rootChanges,
          rootHeldIds,
          delegateBytesByPlace,
          logs: mergedLogs,
        })
        if (check.status === 'conflict') {
          throw new HttpError(409, check.reason, {
            code: check.code,
            text: check.reason,
            ids: check.ids,
          })
        }
        const need = check.status === 'unmet' ? check.need : [{ kind: 'head' as const, root: holder.root }]
        const reason = check.status === 'unmet' ? check.reason : 'This node does not meet the head.'
        throw new HttpError(422, reason, {
          code: 'D-HEAD-NEED',
          text: reason,
          need,
        })
      }

      // 6. Accept: recount all stored heads + posted head with keepHeads, persist kept items only, and commit logs.
      const allCounted = await countedHeads([...storedHeadFiles, parsed.headFile], holder, mergedLogs, now, known)
      const kept = keepHeads(allCounted, rankFn)
      const nextWire = kept.map((item) => headFileToWireHead({ bytes: item.bytes, signatures: item.signatures }))
      this.repo.replaceHeads(pinned.chain, nextWire)
      await this.commitAdvancingLogs(advancing)

      return {
        status: 200,
        body: {
          status: 'taken',
          id: headId,
          kept: kept.some((item) => item.id === headId),
          heads: nextWire.length,
        },
      }
    })
  }

  private async collectLaterProofsForScope(
    project: string,
    branch: string,
    walk: ScopeWalk,
    delegateStepsByOpener: ReadonlyMap<string, readonly Step[]>,
  ): Promise<{ readonly id: string; readonly proof: WireProof }[]> {
    const out: { readonly id: string; readonly proof: WireProof }[] = []
    const seen = new Set<string>()

    const matchingRepos = this.reposRepo
      .list()
      .filter((meta) => allRepoBranches(meta).some((b) => b.project === project && b.releaseBranch === branch))

    for (const meta of matchingRepos) {
      const index = this.releasesRepo.getIndex(meta.name)
      const allEntries = [...index.releases, ...(index.rewound ?? [])].filter(
        (entry) => entry.project === project && entry.releaseBranch === branch,
      )
      if (!allEntries.length) continue

      const entryById = new Map(allEntries.map((entry) => [entry.id, entry]))
      const activeBySeq = new Map(
        index.releases
          .filter((entry) => entry.project === project && entry.releaseBranch === branch)
          .map((entry) => [entry.sequence, entry]),
      )

      const readProofForEntry = (releaseHex: string): WireProof | null => {
        const raw = this.releasesRepo.readArtifact(this.releasesRepo.releaseProofPath(meta.name, releaseHex))
        if (!raw) return null
        try {
          const parsed = JSON.parse(EXACT_UTF8.decode(raw)) as unknown
          return parseWireProof(parsed).wire
        } catch {
          return null
        }
      }

      // Gather cut starting points (highest sequence first): segment ends, segment starts-1, delegate cuts, and latest tip.
      const cutStarts: { readonly id: string; readonly sequence: number }[] = []
      if (walk.status === 'valid') {
        for (const segment of walk.segments) {
          if (segment.end !== null && segment.endId !== null) {
            cutStarts.push({ id: segment.endId, sequence: segment.end })
          }
          if (segment.after !== null && segment.start > 0) {
            cutStarts.push({ id: segment.after, sequence: segment.start - 1 })
          }
          const dSteps = delegateStepsByOpener.get(segment.opener) ?? []
          for (const step of dSteps) {
            if (step.cut?.effectiveAfter) {
              cutStarts.push({ id: step.cut.effectiveAfter, sequence: step.cut.from - 1 })
            }
          }
        }
      }
      const activeList = index.releases.filter((e) => e.project === project && e.releaseBranch === branch)
      const tip = activeList.at(-1)
      if (tip) {
        cutStarts.push({ id: tip.id, sequence: tip.sequence })
      }
      cutStarts.sort((a, b) => b.sequence - a.sequence || compareUtf8(a.id, b.id))

      for (const start of cutStarts) {
        let curId: string | null = start.id
        let steps = 0
        while (curId !== null && steps <= SCOPE_LIMITS.later && out.length < SCOPE_LIMITS.held) {
          if (seen.has(curId)) break
          const entry: StoredReleaseEntry | undefined = entryById.get(curId) ?? activeBySeq.get(start.sequence - steps)
          if (!entry) break
          const proof = readProofForEntry(entry.releaseHex)
          if (!proof) break
          seen.add(entry.id)
          out.push({ id: entry.id, proof })
          curId = entry.previous
          steps += 1
        }
      }
    }

    return out
  }

  /**
   * `GET /api/v1/scope?rootProject=&rootBranch=&chain=&project=&branch=`
   * Returns a valid compact JSON evidence file (`<= 2 MiB`, `Cache-Control: no-store`, heads in `keepHeads` order).
   */
  async getScopeEvidence(searchParams: URLSearchParams, nowOverride?: Date): Promise<string> {
    const query = parseScopeQuery(searchParams)
    const now = nowOverride ?? this.now()
    const pinned = this.roots.getByChain(query.root.chain)
    if (!pinned || !SAME_ROOT(rootRefOf(pinned), query.root)) {
      throw new HttpError(
        404,
        `Pinned root ${query.root.project} ${query.root.branch} ${query.root.chain} not found on this node.`,
      )
    }

    const listing = this.repo.listAllRecordsForScope(pinned.chain, query.project, query.branch)
    const store = this.repo.readRootStore(pinned.chain)
    const allRootScopeEncoded = [
      ...store.rootRecords,
      ...Object.values(store.scopeRecords).flat(),
      ...Object.values(store.delegateRecords).flat(),
    ]
    const people = this.collectPeopleFromStored(pinned, allRootScopeEncoded, listing.heads)
    const { states: logs, wireByPerson } = await this.loadTrustedLogs(pinned, people)

    // Stage 1: Root records (ordered) and logs of root owners.
    const rootMaps = await decodeOwnerMaps(listing.rootRecords)
    const orderedRootRecords = orderedOwnersRecords(rootMaps.changes, rootMaps.resolves, rootMaps.encoded)
    const orderedRootSet = new Set(orderedRootRecords)
    const stage1RootRecords = [...orderedRootRecords, ...listing.rootRecords.filter((r) => !orderedRootSet.has(r))]

    const rootOwnerSet = new Set<string>(pinned.first.owners)
    const headSignerSet = new Set<string>(pinned.first.headSigners?.owners ?? [])
    for (const rot of rootMaps.changes.values()) {
      for (const o of rot.next.owners) rootOwnerSet.add(o)
      for (const hs of rot.next.headSigners?.owners ?? []) headSignerSet.add(hs)
    }
    const rootOwnerLogs = [...rootOwnerSet].toSorted(compareUtf8).flatMap((person) => {
      const log = wireByPerson.get(person)
      return log ? [{ person, log }] : []
    })

    // Stage 2: Scope records on the chain (end record / tip first), then any remaining stored scope records.
    const scopeBytes = listing.scopeRecords.map((b64) => decodeBase64Strict(b64, SCOPE_LIMITS.recordBytes))
    const scopeBase64ById = new Map<string, string>()
    for (let i = 0; i < listing.scopeRecords.length; i += 1) {
      scopeBase64ById.set(await recordId('stmt1', scopeBytes[i]!), listing.scopeRecords[i]!)
    }
    const delBytes = listing.delegateRecords.map((b64) => decodeBase64Strict(b64, SCOPE_LIMITS.recordBytes))
    const walk = await followScope({
      pin: { project: pinned.project, branch: pinned.branch, first: pinned.first },
      records: selectWalkRecords(rootMaps.rawBytes, scopeBytes, delBytes),
      heads: [],
      logs,
      project: query.project,
      branch: query.branch,
      follow: [],
    })

    const stage2ScopeRecords: string[] = []
    const seenStage2 = new Set<string>()
    const addStage2 = (b64: string | undefined) => {
      if (!b64 || seenStage2.has(b64)) return
      seenStage2.add(b64)
      stage2ScopeRecords.push(b64)
    }
    if (walk.status === 'valid') {
      for (const id of [...walk.chain].toReversed()) {
        addStage2(scopeBase64ById.get(id))
      }
    } else if (walk.status === 'conflict') {
      for (const id of walk.ids) {
        addStage2(scopeBase64ById.get(id))
      }
    }
    for (const b64 of [...listing.scopeRecords].toReversed()) {
      addStage2(b64)
    }

    // Stage 3: Delegate owner changes/resolves (ordered per chain).
    const delMaps = await decodeOwnerMaps(listing.delegateRecords)
    const orderedDelRecords = orderedOwnersRecords(delMaps.changes, delMaps.resolves, delMaps.encoded)
    const orderedDelSet = new Set(orderedDelRecords)
    const stage3DelegateRecords = [
      ...orderedDelRecords,
      ...listing.delegateRecords.filter((r) => !orderedDelSet.has(r)),
    ]

    // Stage 4: Heads in exact keepHeads order.
    const stage4Heads = await this.recountStoredHeadsLocked(pinned, logs, now, false)

    // Stage 5: Other logs (head signers first, then delegate owners).
    const delegateOwnerSet = new Set<string>()
    for (const b64 of listing.scopeRecords) {
      const g = tryDecodeGrant(decodeBase64Strict(b64, SCOPE_LIMITS.recordBytes))
      if (g) {
        for (const o of g.delegate.owners) delegateOwnerSet.add(o)
        for (const ao of g.rotation?.allowedOwners ?? []) delegateOwnerSet.add(ao)
      }
    }
    for (const rot of delMaps.changes.values()) {
      for (const o of rot.next.owners) delegateOwnerSet.add(o)
    }
    const otherPeople = [
      ...[...headSignerSet].filter((p) => !rootOwnerSet.has(p)).toSorted(compareUtf8),
      ...[...delegateOwnerSet].filter((p) => !rootOwnerSet.has(p) && !headSignerSet.has(p)).toSorted(compareUtf8),
    ]
    const otherLogs = otherPeople.flatMap((person) => {
      const log = wireByPerson.get(person)
      return log ? [{ person, log }] : []
    })

    // Stage 6: Later releases from each cut down (<= 1,025).
    const delegateStepsByOpener = new Map<string, readonly Step[]>()
    if (walk.status === 'valid') {
      const rawDelegates = await rawDelegateWalks(walk, {
        records: delBytes,
        logs,
        project: query.project,
        branch: query.branch,
        follow: [],
      })
      for (const [opener, dWalk] of rawDelegates) {
        if (dWalk.status === 'valid') delegateStepsByOpener.set(opener, dWalk.steps)
      }
    }
    const later = await this.collectLaterProofsForScope(query.project, query.branch, walk, delegateStepsByOpener)

    const { jsonText } = buildScopeEvidence({
      root: rootRefOf(pinned),
      project: query.project,
      branch: query.branch,
      rootRecords: stage1RootRecords,
      rootOwnerLogs,
      scopeRecords: stage2ScopeRecords,
      delegateRecords: stage3DelegateRecords,
      heads: stage4Heads,
      otherLogs,
      later,
    })
    return jsonText
  }

  /**
   * Resolves the live open segment and bounded delegate top step for a role project `(project, branch)`.
   * Searches `preferredRoot` when provided, or scans all pinned roots to locate the active grant.
   */
  async resolveLiveScope(
    project: string,
    branch: string,
    preferredRoot?: RootRef,
  ): Promise<LiveScopeResolution | null> {
    const candidates = preferredRoot
      ? (() => {
          const p = this.roots.getByChain(preferredRoot.chain)
          return p && SAME_ROOT(rootRefOf(p), preferredRoot) ? [p] : []
        })()
      : this.roots.listRoots()

    let fallback: LiveScopeResolution | null = null
    for (const pinned of candidates) {
      const listing = this.repo.listAllRecordsForScope(pinned.chain, project, branch)
      const people = this.collectPeopleFromStored(
        pinned,
        [...listing.rootRecords, ...listing.scopeRecords, ...listing.delegateRecords],
        listing.heads,
      )
      const { states: logs } = await this.loadTrustedLogs(pinned, people)
      const rootBytes = listing.rootRecords.map((b64) => decodeBase64Strict(b64, SCOPE_LIMITS.recordBytes))
      const scopeBytes = listing.scopeRecords.map((b64) => decodeBase64Strict(b64, SCOPE_LIMITS.recordBytes))
      const delBytes = listing.delegateRecords.map((b64) => decodeBase64Strict(b64, SCOPE_LIMITS.recordBytes))

      const walk = await followScope({
        pin: { project: pinned.project, branch: pinned.branch, first: pinned.first },
        records: selectWalkRecords(rootBytes, scopeBytes, delBytes),
        heads: [],
        logs,
        project,
        branch,
        follow: [],
      })

      if (walk.status === 'conflict') {
        fallback ??= {
          pinned,
          root: rootRefOf(pinned),
          walk,
          openSegment: null,
          delegateTop: null,
          boundedSteps: [],
          conflict: { version: 0, ids: walk.ids, reason: walk.reason },
        }
        continue
      }
      if (walk.status !== 'valid' || walk.ended !== null) {
        fallback ??= {
          pinned,
          root: rootRefOf(pinned),
          walk,
          openSegment: null,
          delegateTop: null,
          boundedSteps: [],
        }
        continue
      }

      const last = walk.segments.at(-1)
      const openSegment = last && last.closedBy === null ? last : null
      if (!openSegment) {
        fallback = {
          pinned,
          root: rootRefOf(pinned),
          walk,
          openSegment: null,
          delegateTop: null,
          boundedSteps: [],
        }
        if (preferredRoot) return fallback
        continue
      }

      const bounded = await boundedOpenDelegateSteps({
        segment: openSegment,
        delegateBytes: delBytes,
        logs,
        project,
        branch,
      })
      if (bounded.status === 'conflict') {
        return {
          pinned,
          root: rootRefOf(pinned),
          walk,
          openSegment,
          delegateTop: null,
          boundedSteps: [],
          conflict: { version: bounded.version, ids: bounded.ids, reason: bounded.reason },
        }
      }
      if (bounded.status !== 'valid' || bounded.steps.length === 0) {
        return {
          pinned,
          root: rootRefOf(pinned),
          walk,
          openSegment,
          delegateTop: null,
          boundedSteps: [],
        }
      }
      return {
        pinned,
        root: rootRefOf(pinned),
        walk,
        openSegment,
        delegateTop: bounded.steps.at(-1)!,
        boundedSteps: bounded.steps,
      }
    }
    return fallback
  }

  /** Resolves active top-step delegate owners for Git push access files (fail-closed `[]` when revoked/ended/conflict). */
  async resolveActiveOwners(project: string, branch: string, preferredRoot?: RootRef): Promise<readonly string[]> {
    const resolved = await this.resolveLiveScope(project, branch, preferredRoot)
    if (!resolved || !resolved.delegateTop) return []
    return resolved.delegateTop.policy.owners
  }

  /** Builds catalog & `/meta` display info (`policyId = root.chain`, `scope: { root, delegate }`) for a role branch. */
  async describeBranchScope(
    project: string,
    branch: string,
    preferredRoot?: RootRef,
  ): Promise<ScopeBranchDisplay | null> {
    const resolved = await this.resolveLiveScope(project, branch, preferredRoot)
    const root = resolved?.root ?? preferredRoot
    if (!root) return null
    const top = resolved?.delegateTop ?? null
    return {
      policyId: root.chain,
      scope: {
        root: { project: root.project, branch: root.branch, chain: root.chain },
        delegate: top ? top.policy : null,
      },
      current: top
        ? {
            policy: top.policy.id,
            version: top.version,
            rotation: top.rotation,
            follow: [],
          }
        : null,
      ...(resolved?.conflict ? { conflict: resolved.conflict } : {}),
    }
  }

  /**
   * Runs `followScope` + `verifyScoped` with the node clock for a role-project release publish/upload.
   * Maps non-verified answers to exact HTTP codes and `{ code, text }` bodies:
   * - `invalid` -> `403`
   * - `conflict` -> `409`
   * - `cannot-verify` -> `422`
   */
  async verifyScopedRelease(options: {
    readonly project: string
    readonly branch: string
    readonly preferredRoot?: RootRef
    readonly recordBytes: Uint8Array
    readonly signatures: readonly ReleaseSignature[]
    readonly checkpoint: ScopeCheckpoint | null
    readonly held: readonly Uint8Array[]
    readonly later: readonly Uint8Array[]
    readonly now?: Date
  }): Promise<{
    readonly pinned: PinnedRoot
    readonly check: Extract<ScopeCheck, { status: 'verified' }>
    readonly walk: Extract<ScopeWalk, { status: 'valid' }>
    readonly expectedFirstSequence: number
  }> {
    if (!this.roots.hasAnyRoots()) {
      const msg = `This node pins no root for ${options.project}.`
      throw new HttpError(422, msg, { code: 'D-NO-ROOT', text: msg })
    }
    const pinned = options.preferredRoot
      ? (() => {
          const p = this.roots.getByChain(options.preferredRoot.chain)
          return p && SAME_ROOT(rootRefOf(p), options.preferredRoot) ? p : null
        })()
      : ((await this.resolveLiveScope(options.project, options.branch))?.pinned ??
        (this.roots.listRoots().length === 1 ? this.roots.listRoots()[0]! : null))
    if (!pinned) {
      const msg = `This node pins no root for ${options.project}.`
      throw new HttpError(422, msg, { code: 'D-NO-ROOT', text: msg })
    }

    const now = options.now ?? this.now()
    const listing = this.repo.listAllRecordsForScope(pinned.chain, options.project, options.branch)
    const people = this.collectPeopleFromStored(
      pinned,
      [...listing.rootRecords, ...listing.scopeRecords, ...listing.delegateRecords],
      listing.heads,
      options.signatures.map((s) => s.person),
    )
    const { states: logs } = await this.loadTrustedLogs(pinned, people)
    const rootBytes = listing.rootRecords.map((b64) => decodeBase64Strict(b64, SCOPE_LIMITS.recordBytes))
    const scopeBytes = listing.scopeRecords.map((b64) => decodeBase64Strict(b64, SCOPE_LIMITS.recordBytes))
    const delBytes = listing.delegateRecords.map((b64) => decodeBase64Strict(b64, SCOPE_LIMITS.recordBytes))
    const headFiles = listing.heads.map(wireHeadToHeadFile)

    const walk = await followScope({
      pin: { project: pinned.project, branch: pinned.branch, first: pinned.first },
      records: selectWalkRecords(rootBytes, scopeBytes, delBytes),
      heads: headFiles,
      logs,
      project: options.project,
      branch: options.branch,
      follow: [],
    })

    const checked = await verifyScoped(options.recordBytes, options.signatures, walk, {
      checkpoint: options.checkpoint,
      now,
      held: options.held,
      later: options.later,
      expected: { project: options.project, branch: options.branch },
    })

    if (checked.status === 'invalid') {
      throw new HttpError(403, checked.reason, {
        code: checked.code,
        text: checked.reason,
        ...(checked.reset !== undefined ? { reset: checked.reset } : {}),
      })
    }
    if (checked.status === 'conflict') {
      throw new HttpError(409, checked.reason, {
        code: checked.code,
        text: checked.reason,
        ids: checked.ids,
      })
    }
    if (checked.status === 'cannot-verify') {
      throw new HttpError(422, checked.reason, {
        code: checked.code,
        text: checked.reason,
        need: checked.need,
        ...(checked.reset !== undefined ? { reset: checked.reset } : {}),
        ...(checked.expiry !== undefined ? { expiry: checked.expiry } : {}),
      })
    }
    if (!mayKeep(checked, now)) {
      const msg = `The verification window ended at ${checked.usableUntil ?? 'now'}. Verify again.`
      throw new HttpError(422, msg, { code: 'D-USABLE', text: msg })
    }
    if (walk.status !== 'valid') {
      throw new HttpError(500, 'Verified scope check produced a non-valid walk.')
    }
    const seg = walk.segments.find((s) => s.opener === checked.checkpoint.segment)
    return {
      pinned,
      check: checked,
      walk,
      expectedFirstSequence: seg?.start ?? 0,
    }
  }

  /** Builds a scoped preview trust object (`trust/<releaseHex>.trust.json`) compatible with `openScoped` / `openRelease`. */
  async buildScopedPreviewTrust(
    pinned: PinnedRoot,
    project: string,
    branch: string,
    nowOverride?: Date,
  ): Promise<Record<string, unknown>> {
    const now = nowOverride ?? this.now()
    const listing = this.repo.listAllRecordsForScope(pinned.chain, project, branch)
    const people = this.collectPeopleFromStored(
      pinned,
      [...listing.rootRecords, ...listing.scopeRecords, ...listing.delegateRecords],
      listing.heads,
    )
    const { states: logs, wireByPerson } = await this.loadTrustedLogs(pinned, people)
    const heads = await this.recountStoredHeadsLocked(pinned, logs, now, false)

    const rootMaps = await decodeOwnerMaps(listing.rootRecords)
    const delMaps = await decodeOwnerMaps(listing.delegateRecords)
    const changes: string[] = []
    const seen = new Set<string>()
    for (const rec of [
      ...orderedOwnersRecords(rootMaps.changes, rootMaps.resolves, rootMaps.encoded),
      ...listing.rootRecords,
      ...listing.scopeRecords,
      ...orderedOwnersRecords(delMaps.changes, delMaps.resolves, delMaps.encoded),
      ...listing.delegateRecords,
    ]) {
      if (seen.has(rec) || changes.length >= MAX_RECORDS) continue
      seen.add(rec)
      changes.push(rec)
    }

    const wireLogs: (readonly WireSignedEntry[])[] = []
    for (const person of people) {
      if (wireLogs.length >= MAX_TRUST_LOGS) break
      const log = wireByPerson.get(person)
      if (log) wireLogs.push(log)
    }

    return {
      project,
      branch,
      policy: pinned.first,
      logs: wireLogs,
      changes,
      follow: [],
      root: rootRefOf(pinned),
      heads,
    }
  }
}
