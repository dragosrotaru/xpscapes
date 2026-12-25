import { mergeLogs, type LogState, type OfferedLog } from '@xpscapes/protocol/keylog'
import { recordId } from '@xpscapes/protocol/record'
import {
  followPolicy,
  type Checkpoint,
  type PolicyResolve,
  type PolicyRotation,
  type Walk,
} from '@xpscapes/protocol/rotation'
import { readerOf, type RootRef } from '@xpscapes/protocol/scope'
import type { OwnerPolicy } from '@xpscapes/protocol/release'
import { MAX_TRUST_LOGS } from '@xpscapes/scape-core/proof'
import { encodeBase64, HttpError } from '../../../lib/http.ts'
import type { WireSignedEntry } from '../../identities/_domain/identity.ts'
import type { IdentitiesService } from '../../identities/_services/identities-service.ts'
import type { OperatorService } from '../../operator/_services/operator-service.ts'
import type { ReleasesRepo } from '../../releases/_repo/releases-repo.ts'
import { allRepoBranches, type RepoBranchTarget, type StoredRepoMeta } from '../../repos/_domain/policy.ts'
import type { ReposService } from '../../repos/_services/repos-service.ts'
import type { ScopeService } from '../../scope/_services/scope-service.ts'
import {
  MAX_OWNERS_FILE_BYTES,
  MAX_STORED_BRANCH_CHANGES,
  conflictForChoice,
  orderedOwnersRecords,
  parseOwnersFileBody,
  retainedEvidence,
  sharedPolicy,
} from '../_domain/owners.ts'
import type { OwnersRepo } from '../_repo/owners-repo.ts'

export type BranchPolicyMeta = {
  readonly policyId?: string
  readonly scope?: {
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
    readonly previousPolicy?: string
  }
}

export type RegisterOwnersResult = {
  readonly status: 200 | 201
  readonly body: Record<string, unknown>
}

type WireLog = readonly WireSignedEntry[]

function tooLarge(): never {
  throw new HttpError(422, 'The changes of owners of this branch do not fit a trust file.')
}

const jsonByteLength = (value: unknown) => Buffer.byteLength(JSON.stringify(value, null, 2) + '\n')

export class OwnersService {
  private readonly repo: OwnersRepo
  private readonly repos: ReposService
  private readonly releasesRepo: ReleasesRepo
  private readonly identities: IdentitiesService
  private readonly operator: OperatorService
  private readonly scope?: ScopeService
  private readonly repoLocks = new Map<string, Promise<unknown>>()

  constructor(options: {
    repo: OwnersRepo
    repos: ReposService
    releasesRepo: ReleasesRepo
    identities: IdentitiesService
    operator: OperatorService
    scope?: ScopeService
  }) {
    this.repo = options.repo
    this.repos = options.repos
    this.releasesRepo = options.releasesRepo
    this.identities = options.identities
    this.operator = options.operator
    this.scope = options.scope
  }

  async withRepoLock<T>(repoName: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.repoLocks.get(repoName) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.then(() => gate)
    this.repoLocks.set(repoName, tail)
    await prev
    try {
      // A separate local admin process can also change the release index or the branch's follow list.
      return await this.repos.withRepoLock(repoName, fn)
    } finally {
      release()
      if (this.repoLocks.get(repoName) === tail) {
        this.repoLocks.delete(repoName)
      }
    }
  }

  resolveTargetBranch(meta: StoredRepoMeta, branchParam?: string): RepoBranchTarget {
    const branches = allRepoBranches(meta)
    const matches =
      branchParam === undefined
        ? [branches[0]!]
        : branches.filter((b) => b.releaseBranch === branchParam || b.branch === branchParam)
    const target = matches[0]
    if (!target) throw new HttpError(404, 'Branch not found on this repository.')
    // Older repositories could have two projects using the same release ID, or a ref shadowing it.
    if (
      matches.length !== 1 ||
      branches.some(
        (other) =>
          other !== target && (other.releaseBranch === target.releaseBranch || other.branch === target.releaseBranch),
      )
    )
      throw new HttpError(409, 'The ownership records do not identify one branch of this repository.')
    return target
  }

  private async loadStoredRecords(
    repoName: string,
    target: RepoBranchTarget,
  ): Promise<{
    readonly encoded: Map<string, string>
    readonly rawBytes: Uint8Array<ArrayBuffer>[]
    readonly changes: Map<string, PolicyRotation>
    readonly resolves: Map<string, PolicyResolve>
  }> {
    if (!target.policy) {
      throw new HttpError(409, 'Use /api/v1/scope.')
    }
    const encodedList = this.repo.getBranchRecords(repoName, target.project, target.releaseBranch)
    if (encodedList.length > MAX_STORED_BRANCH_CHANGES) tooLarge()
    const encoded = new Map<string, string>()
    const rawBytes: Uint8Array<ArrayBuffer>[] = []
    const changes = new Map<string, PolicyRotation>()
    const resolves = new Map<string, PolicyResolve>()
    for (const b64 of encodedList) {
      let file
      try {
        file = parseOwnersFileBody({ record: b64, logs: [] })
      } catch {
        throw new HttpError(500, 'A stored ownership record is unreadable.')
      }
      const { recordBytes: bytes, parsed } = file
      if (
        parsed.project !== target.project ||
        parsed.branch !== target.releaseBranch ||
        parsed.chain !== target.policy.id
      )
        throw new HttpError(500, 'A stored ownership record belongs to another project, branch, or policy chain.')
      rawBytes.push(bytes)
      const id = await recordId('stmt1', bytes)
      encoded.set(id, file.recordBase64)
      if (parsed.kind === 'policy-rotate') changes.set(id, parsed)
      else resolves.set(id, parsed)
    }
    return { rawBytes, changes, resolves, encoded }
  }

  private collectPeople(
    target: RepoBranchTarget,
    changes: ReadonlyMap<string, PolicyRotation>,
    extraPeople: readonly string[] = [],
  ): string[] {
    const people = new Set<string>(target.policy?.owners ?? [])
    for (const p of extraPeople) people.add(p)
    for (const change of changes.values()) {
      for (const owner of change.next.owners) people.add(owner)
    }
    return [...people].toSorted()
  }

  private async loadTrustedLogs(people: readonly string[]): Promise<Map<string, LogState>> {
    const trusted = new Map<string, LogState>()
    for (const person of people) {
      const stored = await this.identities.verifyStored(person)
      if (stored) trusted.set(person, stored.state)
    }
    return trusted
  }

  /** Validate a local operator choice against the verified branch, without writing operator pins. */
  async planFollow(meta: StoredRepoMeta, target: RepoBranchTarget, id: string) {
    if (!target.policy) throw new HttpError(409, 'Use /api/v1/scope.')
    const { rawBytes, changes, resolves } = await this.loadStoredRecords(meta.name, target)
    const logs = await this.loadTrustedLogs(this.collectPeople(target, changes))
    const follow = this.operator.getBranchFollow(meta.name, target.releaseBranch)
    const conflict = await conflictForChoice(
      id,
      {
        first: target.policy,
        records: rawBytes,
        logs,
        project: target.project,
        branch: target.releaseBranch,
        follow,
      },
      changes,
      resolves,
    )
    if (!conflict) throw new Error('Choose a rival in a current ownership conflict on this branch.')
    return {
      version: conflict.version,
      rivals: conflict.ids,
      follow: [...follow.filter((pick) => !conflict.ids.includes(pick)), id],
    }
  }

  /** Walks the stored ownership changes for `(meta, target)` using trusted node logs + external `/keys` `follow`. */
  async walkBranch(
    meta: StoredRepoMeta,
    target: RepoBranchTarget,
    options: { checkpoint?: Checkpoint | null } = {},
  ): Promise<{
    walk: Walk
    follow: string[]
    people: string[]
    logs: Map<string, LogState>
    records: Uint8Array<ArrayBuffer>[]
    previousPolicy?: string
  }> {
    if (!target.policy) throw new HttpError(409, 'Use /api/v1/scope.')
    // Refuse ambiguous aliases in older metadata before resolving Git access or accepting a release.
    this.resolveTargetBranch(meta, target.releaseBranch)
    const { rawBytes, changes, resolves } = await this.loadStoredRecords(meta.name, target)
    const people = this.collectPeople(target, changes)
    const logs = await this.loadTrustedLogs(people)
    const follow = this.operator.getBranchFollow(meta.name, target.releaseBranch)
    const walk = await followPolicy({
      first: target.policy,
      records: rawBytes,
      logs,
      project: target.project,
      branch: target.releaseBranch,
      follow,
      checkpoint: options.checkpoint ?? null,
    })
    return { walk, follow, people, logs, records: rawBytes, previousPolicy: sharedPolicy(walk, changes, resolves) }
  }

  /**
   * Resolves the active TOP-step owners for `(meta, target)` (used for Git push `xpscapes-owners` and root branch-add).
   * Fails CLOSED (`[]`) on any unresolved walk (`conflict`, `cannot-verify`, `invalid`) so a conflict or missing
   * evidence can NEVER resurrect removed genesis owners.
   */
  async resolveActiveBranchOwners(meta: StoredRepoMeta, target: RepoBranchTarget): Promise<readonly string[]> {
    if (readerOf(target.project) === 'scope' || !target.policy) {
      if (!this.scope) return []
      return this.scope.resolveActiveOwners(target.project, target.releaseBranch, target.root)
    }
    const { walk } = await this.walkBranch(meta, target)
    if (walk.status === 'valid' && walk.steps.length > 0) {
      return walk.steps.at(-1)!.policy.owners
    }
    return []
  }

  /** Summarizes current policy version/rotation (or conflict) for `GET /api/v1/repos/:name/meta`. */
  async describeBranchPolicy(meta: StoredRepoMeta, target: RepoBranchTarget): Promise<BranchPolicyMeta> {
    if (readerOf(target.project) === 'scope' || !target.policy) {
      const described = await this.scope?.describeBranchScope(target.project, target.releaseBranch, target.root)
      if (!described) {
        return {
          ...(target.root ? { policyId: target.root.chain, scope: { root: target.root, delegate: null } } : {}),
          current: null,
        }
      }
      return described
    }
    const { walk, follow, previousPolicy } = await this.walkBranch(meta, target)
    if (walk.status === 'valid' && walk.steps.length > 0) {
      const top = walk.steps.at(-1)!
      return {
        current: {
          policy: top.policy.id,
          version: top.version,
          rotation: top.rotation,
          follow,
        },
      }
    }
    if (walk.status === 'conflict') {
      return {
        current: null,
        conflict: {
          version: walk.version,
          ids: walk.ids,
          reason: walk.reason,
          previousPolicy,
        },
      }
    }
    return { current: null }
  }

  // Size the identical envelope used by GET, including sendJson's indentation and final newline.
  // Check the logs that POST would advance, without mutating the trusted identity store.
  private report(
    repo: string,
    target: RepoBranchTarget,
    changes: string[],
    people: string[],
    advancing?: ReadonlyMap<string, WireLog>,
  ) {
    if (changes.length > MAX_STORED_BRANCH_CHANGES) tooLarge()
    // POST must fit the entire reply. For GET a person's history may have grown
    // independently since the branch was last written. Keep every ownership record.
    const strict = advancing !== undefined
    const forks = this.identities.listForkedSummary(people)
    if (strict && forks.length > MAX_TRUST_LOGS) tooLarge()
    const forked = forks.slice(0, MAX_TRUST_LOGS)
    const skipped = new Set(forks.slice(MAX_TRUST_LOGS).map((fork) => fork.person))
    const logs: WireLog[] = []
    const included: string[] = []
    const report = { repo, branch: target.releaseBranch, changes, logs, forked }
    let size = jsonByteLength(report)
    // Measure one item at the same indentation as sendJson. A second item also adds a comma.
    const emptyBytes = jsonByteLength({ logs: [] })
    const oneBytes = jsonByteLength({ logs: [null] })
    for (const person of people) {
      const raw = advancing?.get(person) ?? this.identities.get(person)?.log
      if (!raw || skipped.has(person)) continue
      if (logs.length === MAX_TRUST_LOGS) {
        if (strict) tooLarge()
        skipped.add(person)
        continue
      }
      const log = raw.map(({ bytes: entryBytes, signatures }) => ({
        bytes: encodeBase64(Buffer.from(entryBytes, 'base64')),
        signatures,
      }))
      const cost = logs.length
        ? jsonByteLength({ logs: [null, log] }) - oneBytes
        : jsonByteLength({ logs: [log] }) - emptyBytes
      if (size + cost > MAX_OWNERS_FILE_BYTES) {
        if (strict) tooLarge()
        skipped.add(person)
        continue
      }
      size += cost
      logs.push(log)
      included.push(person)
    }
    if (!skipped.size) {
      if (size > MAX_OWNERS_FILE_BYTES) tooLarge()
      return report
    }
    // Leave room for the names, too. Never send a partial key history.
    for (;;) {
      const answer = { ...report, logsLeftOut: [...skipped].toSorted() }
      if (jsonByteLength(answer) <= MAX_OWNERS_FILE_BYTES) return answer
      const last = included.pop()
      if (last === undefined) tooLarge()
      logs.pop()
      skipped.add(last)
    }
  }

  async getOwners(repoName: string, branchParam?: string) {
    const meta = this.repos.get(repoName)
    if (!meta) throw new HttpError(404, `Repository ${repoName} not found.`)
    const target = this.resolveTargetBranch(meta, branchParam)
    if (readerOf(target.project) === 'scope' || !target.policy) {
      throw new HttpError(409, 'Use /api/v1/scope.')
    }
    const { changes, resolves, encoded } = await this.loadStoredRecords(meta.name, target)
    return this.report(
      meta.name,
      target,
      orderedOwnersRecords(changes, resolves, encoded),
      this.collectPeople(target, changes),
    )
  }

  /**
   * `POST /api/v1/repos/:name/owners`
   * Validates `{ record, logs }`, verifies and merges key logs with L1 first-seen semantics (saving conflicting copies
   * strictly as local operator evidence), walks `followPolicy`, checks release cut conflicts (`409`), stores valid or
   * conflicting records, and refreshes Git push `xpscapes-owners` + `xpscapes-signers`.
   */
  async registerOwnersRecord(repoName: string, body: unknown): Promise<RegisterOwnersResult> {
    const repo = this.repos.get(repoName)
    if (!repo) throw new HttpError(404, `Repository ${repoName} not found.`)

    return this.withRepoLock(repo.name, async () => {
      const meta = this.repos.get(repo.name)
      if (!meta) throw new HttpError(404, `Repository ${repoName} not found.`)
      const file = parseOwnersFileBody(body)
      const { recordBase64, recordBytes, parsed, offeredLogs } = file
      const reader = readerOf(parsed.project)
      if (reader === 'scope') {
        throw new HttpError(409, 'Use /api/v1/scope.')
      }
      if (reader === 'bad') {
        throw new HttpError(400, 'The project uses a reserved role prefix with an invalid name.')
      }
      const id = await recordId('stmt1', recordBytes)

      const target = this.resolveTargetBranch(meta, parsed.branch)
      if (readerOf(target.project) === 'scope' || !target.policy) {
        throw new HttpError(409, 'Use /api/v1/scope.')
      }
      if (target.releaseBranch !== parsed.branch || target.project !== parsed.project)
        throw new HttpError(
          404,
          `Repository ${meta.name} has no branch configured for (${parsed.project}, ${parsed.branch}).`,
        )
      if (parsed.chain !== target.policy.id) {
        throw new HttpError(422, 'The ownership record belongs to another policy chain.')
      }
      const identity = { id, repo: meta.name, branch: target.releaseBranch }
      const { rawBytes, changes, resolves, encoded } = await this.loadStoredRecords(meta.name, target)
      // A retry is a read, even if newer signatures, releases or a resolution have since arrived.
      if (encoded.has(id)) return { status: 200, body: { status: 'stored', ...identity } }
      if (encoded.size >= MAX_STORED_BRANCH_CHANGES) tooLarge()

      // 1. Verify every offered key log cryptographically.
      const verifiedOffered: { state: LogState; wire: readonly WireSignedEntry[] }[] = []
      for (let i = 0; i < offeredLogs.length; i += 1) {
        const entry = offeredLogs[i]!
        const checked = await this.identities.verifyOffered(entry.signed)
        if (checked.status !== 'valid') {
          throw new HttpError(400, `Offered key log #${i} invalid at entry ${checked.at}: ${checked.reason}`)
        }
        verifiedOffered.push({ state: checked.state, wire: entry.wire })
      }

      // 2. Load stored records + trusted logs, then merge offered logs via L1 first-seen `mergeLogs`.
      const allChanges = new Map(changes)
      const allResolves = new Map(resolves)
      if (parsed.kind === 'policy-rotate') allChanges.set(id, parsed)
      else allResolves.set(id, parsed)

      const offeredPeople = verifiedOffered.map((o) => o.state.person)
      const people = this.collectPeople(target, allChanges, offeredPeople)
      const trusted = await this.loadTrustedLogs(people)
      const offeredInput: OfferedLog[] = verifiedOffered.map((o, idx) => ({
        state: o.state,
        source: `POST /owners #${idx}`,
      }))
      const merged = mergeLogs(trusted, offeredInput)

      // Record L1 conflicts strictly as local operator evidence (NEVER overwrite trusted logs!).
      for (const fork of merged.forked) {
        const mine = trusted.get(fork.person)
        if (!mine) continue
        for (const offered of verifiedOffered) {
          if (offered.state.person !== fork.person) continue
          if (offered.state.head !== mine.head) {
            this.identities.recordForkedEvidence(mine, offered.state, offered.wire, `POST /owners (${id})`, fork.at)
          }
        }
      }

      // 3. Walk `followPolicy` without checkpoint (including the newly submitted record).
      const follow = this.operator.getBranchFollow(meta.name, target.releaseBranch)
      const input = {
        first: target.policy,
        records: [...rawBytes, recordBytes],
        logs: merged.logs,
        project: target.project,
        branch: target.releaseBranch,
        follow,
        checkpoint: null,
      }
      const walk = await followPolicy(input)

      if (walk.status === 'invalid') {
        throw new HttpError(403, walk.reason, { status: 'invalid', reason: walk.reason })
      }
      if (walk.status === 'cannot-verify') {
        throw new HttpError(422, walk.reason, { status: 'cannot-verify', reason: walk.reason, need: walk.need })
      }

      const step = walk.status === 'valid' ? walk.steps.find((s) => s.rotation === id) : undefined
      let result: Record<string, unknown>
      if (step && parsed.kind === 'policy-rotate') {
        // A mirror may already have the matching release at the cut. Older index entries have no rotation.
        for (const release of this.releasesRepo.getIndex(meta.name).releases) {
          if (release.project !== target.project || release.releaseBranch !== target.releaseBranch) continue
          if (
            (release.sequence === parsed.from && release.rotation !== id) ||
            (release.sequence === parsed.from - 1 && release.id !== parsed.effectiveAfter)
          )
            throw new HttpError(
              409,
              'A release came after the release that the change names. Propose the change again.',
            )
        }
        result = { status: 'valid', step: { ...step, policy: step.policy.id } }
      } else if (walk.status === 'conflict' && walk.ids.includes(id)) {
        result = walk
      } else {
        // A local operator's pick must not hide other valid rivals from readers with their own choices.
        const rival =
          parsed.kind === 'policy-rotate' &&
          follow.some((pick) => allChanges.get(pick)?.version === parsed.version) &&
          (await conflictForChoice(id, input, allChanges, allResolves))
        const current =
          parsed.kind === 'policy-resolve'
            ? await followPolicy({ ...input, records: rawBytes, logs: trusted })
            : undefined
        result = rival
          ? { status: 'stored' }
          : await retainedEvidence(file, id, target.policy, walk, merged.logs, allChanges, allResolves, current)
      }

      const advancing = new Map<string, WireLog>()
      for (const [person, state] of merged.logs) {
        if (trusted.get(person)?.head === state.head) continue
        // Two newer copies may agree up to an approval but differ later. Store only their verified common prefix.
        const n = state.entries.length
        const offered = verifiedOffered.find(
          ({ state: copy }) => copy.person === person && copy.entries[n - 1]?.id === state.head,
        )
        if (offered) advancing.set(person, offered.wire.slice(0, n))
      }
      const branchPeople = this.collectPeople(target, allChanges)
      const next = [...encoded.values(), recordBase64]
      this.report(meta.name, target, next, branchPeople, advancing)
      for (const [person, wire] of advancing)
        await this.identities.advanceIfAhead(merged.logs.get(person)!, wire, { allowNew: true })
      // Another identity update may have completed during verification.
      this.report(meta.name, target, next, branchPeople, new Map())
      this.repo.addBranchRecord(meta.name, target.releaseBranch, recordBase64)
      await this.repos.syncRepoAccessFilesAsync(meta)
      return { status: 201, body: { ...result, ...identity } }
    })
  }
}
