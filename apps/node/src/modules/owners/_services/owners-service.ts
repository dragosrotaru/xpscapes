import { mergeLogs, verifyLog, type LogState, type OfferedLog } from '@xpscapes/protocol/keylog'
import { recordId } from '@xpscapes/protocol/record'
import {
  checkResolve,
  checkRotation,
  decodeResolve,
  decodeRotation,
  followPolicy,
  type Checkpoint,
  type PolicyResolve,
  type PolicyRotation,
  type Step,
  type Walk,
} from '@xpscapes/protocol/rotation'
import { decodeBase64Strict, HttpError } from '../../../lib/http.ts'
import type { WireSignedEntry } from '../../identities/_domain/identity.ts'
import type { IdentitiesService } from '../../identities/_services/identities-service.ts'
import type { OperatorService } from '../../operator/_services/operator-service.ts'
import type { ReleasesRepo } from '../../releases/_repo/releases-repo.ts'
import { allRepoBranches, type RepoBranchTarget, type StoredRepoMeta } from '../../repos/_domain/policy.ts'
import type { ReposService } from '../../repos/_services/repos-service.ts'
import { parseOwnersFileBody } from '../_domain/owners.ts'
import type { OwnersRepo } from '../_repo/owners-repo.ts'

export type BranchPolicyMeta = {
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

export type RegisterOwnersResult = {
  readonly status: 200 | 201
  readonly body: Record<string, unknown>
}

export class OwnersService {
  private readonly repo: OwnersRepo
  private readonly repos: ReposService
  private readonly releasesRepo: ReleasesRepo
  private readonly identities: IdentitiesService
  private readonly operator: OperatorService
  private readonly repoLocks = new Map<string, Promise<unknown>>()

  constructor(options: {
    repo: OwnersRepo
    repos: ReposService
    releasesRepo: ReleasesRepo
    identities: IdentitiesService
    operator: OperatorService
  }) {
    this.repo = options.repo
    this.repos = options.repos
    this.releasesRepo = options.releasesRepo
    this.identities = options.identities
    this.operator = options.operator
  }

  private async withRepoLock<T>(repoName: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.repoLocks.get(repoName) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.then(() => gate)
    this.repoLocks.set(repoName, tail)
    await prev
    try {
      return await fn()
    } finally {
      release()
      if (this.repoLocks.get(repoName) === tail) {
        this.repoLocks.delete(repoName)
      }
    }
  }

  private resolveTargetBranch(meta: StoredRepoMeta, branchParam?: string): RepoBranchTarget {
    const branches = allRepoBranches(meta)
    if (!branchParam) return branches[0]!
    const match = branches.find((b) => b.releaseBranch === branchParam || b.branch === branchParam)
    if (!match) {
      throw new HttpError(404, `Branch ${branchParam} not found on repository ${meta.name}.`)
    }
    return match
  }

  private async loadStoredRecords(
    repoName: string,
    releaseBranch: string,
  ): Promise<{
    readonly rawBytes: Uint8Array<ArrayBuffer>[]
    readonly changes: Map<string, PolicyRotation>
    readonly resolves: Map<string, PolicyResolve>
  }> {
    const encodedList = this.repo.getBranchRecords(repoName, releaseBranch)
    const rawBytes: Uint8Array<ArrayBuffer>[] = []
    const changes = new Map<string, PolicyRotation>()
    const resolves = new Map<string, PolicyResolve>()
    for (const b64 of encodedList) {
      const bytes = decodeBase64Strict(b64, 65_536)
      rawBytes.push(bytes)
      const id = await recordId('stmt1', bytes)
      try {
        changes.set(id, decodeRotation(bytes))
      } catch {
        try {
          resolves.set(id, decodeResolve(bytes))
        } catch {
          // Ignored corrupt entry; walk handles junk cleanly.
        }
      }
    }
    return { rawBytes, changes, resolves }
  }

  private collectPeople(
    target: RepoBranchTarget,
    changes: ReadonlyMap<string, PolicyRotation>,
    extraPeople: readonly string[] = [],
  ): string[] {
    const people = new Set<string>(target.policy.owners)
    for (const p of extraPeople) people.add(p)
    for (const change of changes.values()) {
      for (const owner of change.next.owners) people.add(owner)
      for (const join of change.joins) people.add(join.person)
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

  /** Walks the stored ownership changes for `(meta, target)` using trusted node logs + external `/keys` `follow`. */
  async walkBranch(
    meta: StoredRepoMeta,
    target: RepoBranchTarget,
    options: { checkpoint?: Checkpoint | null } = {},
  ): Promise<{ walk: Walk; follow: string[]; people: string[] }> {
    const { rawBytes, changes } = await this.loadStoredRecords(meta.name, target.releaseBranch)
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
    return { walk, follow, people }
  }

  /**
   * Resolves the active TOP-step owners for `(meta, target)` (used for Git push `xpscapes-owners` and root branch-add).
   * Fails CLOSED (`[]`) on any unresolved walk (`conflict`, `cannot-verify`, `invalid`) so a conflict or missing
   * evidence can NEVER resurrect removed genesis owners.
   */
  async resolveActiveBranchOwners(meta: StoredRepoMeta, target: RepoBranchTarget): Promise<readonly string[]> {
    const { walk } = await this.walkBranch(meta, target)
    if (walk.status === 'valid' && walk.steps.length > 0) {
      return walk.steps.at(-1)!.policy.owners
    }
    return []
  }

  /** Summarizes current policy version/rotation (or conflict) for `GET /api/v1/repos/:name/meta`. */
  async describeBranchPolicy(meta: StoredRepoMeta, target: RepoBranchTarget): Promise<BranchPolicyMeta> {
    const { walk, follow } = await this.walkBranch(meta, target)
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
        },
      }
    }
    return { current: null }
  }

  /**
   * `GET /api/v1/repos/:name/owners?branch=<b>`
   * Serves stored changes/resolves, trusted logs of persons on the branch path, and local L1 fork notices.
   * NEVER serves ignored evidence copies in `logs`.
   */
  async getOwners(
    repoName: string,
    branchParam?: string,
  ): Promise<{
    readonly repo: string
    readonly branch: string
    readonly changes: readonly string[]
    readonly logs: readonly (readonly WireSignedEntry[])[]
    readonly forked: readonly { readonly person: string; readonly at: number }[]
  }> {
    const meta = this.repos.get(repoName)
    if (!meta) throw new HttpError(404, `Repository ${repoName} not found.`)
    const target = this.resolveTargetBranch(meta, branchParam)
    const encodedList = this.repo.getBranchRecords(meta.name, target.releaseBranch)
    const { changes } = await this.loadStoredRecords(meta.name, target.releaseBranch)
    const people = this.collectPeople(target, changes)
    const wireLogs: (readonly WireSignedEntry[])[] = []
    for (const person of people) {
      const stored = this.identities.get(person)
      if (stored) wireLogs.push(stored.log)
    }
    const forked = this.identities.listForkedSummary(people)
    return {
      repo: meta.name,
      branch: target.releaseBranch,
      changes: encodedList,
      logs: wireLogs,
      forked,
    }
  }

  /**
   * `POST /api/v1/repos/:name/owners`
   * Validates `{ record, logs }`, verifies and merges key logs with L1 first-seen semantics (saving conflicting copies
   * strictly as local operator evidence), walks `followPolicy`, checks release cut conflicts (`409`), stores valid or
   * conflicting records, and refreshes Git push `xpscapes-owners` + `xpscapes-signers`.
   */
  async registerOwnersRecord(repoName: string, body: unknown): Promise<RegisterOwnersResult> {
    const meta = this.repos.get(repoName)
    if (!meta) throw new HttpError(404, `Repository ${repoName} not found.`)

    return this.withRepoLock(meta.name, async () => {
      const { recordBase64, recordBytes, parsed, offeredLogs } = parseOwnersFileBody(body)
      const id = await recordId('stmt1', recordBytes)

      const target = allRepoBranches(meta).find(
        (b) => b.project === parsed.project && b.releaseBranch === parsed.branch,
      )
      if (!target) {
        throw new HttpError(
          404,
          `Repository ${meta.name} has no branch configured for (${parsed.project}, ${parsed.branch}).`,
        )
      }

      // 1. Verify every offered key log cryptographically.
      const verifiedOffered: { state: LogState; wire: readonly WireSignedEntry[] }[] = []
      const offeredByHead = new Map<string, { state: LogState; wire: readonly WireSignedEntry[] }>()
      for (let i = 0; i < offeredLogs.length; i += 1) {
        const entry = offeredLogs[i]!
        const checked = await verifyLog(entry.signed)
        if (checked.status !== 'valid') {
          throw new HttpError(400, `Offered key log #${i} invalid at entry ${checked.at}: ${checked.reason}`)
        }
        verifiedOffered.push({ state: checked.state, wire: entry.wire })
        offeredByHead.set(`${checked.state.person}:${checked.state.head}`, { state: checked.state, wire: entry.wire })
      }

      // 2. Load stored records + trusted logs, then merge offered logs via L1 first-seen `mergeLogs`.
      const { rawBytes, changes, resolves } = await this.loadStoredRecords(meta.name, target.releaseBranch)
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
      const combinedBytes = rawBytes.some(
        (b) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('base64') === recordBase64,
      )
        ? rawBytes
        : [...rawBytes, recordBytes]

      const walk = await followPolicy({
        first: target.policy,
        records: combinedBytes,
        logs: merged.logs,
        project: target.project,
        branch: target.releaseBranch,
        follow,
        checkpoint: null,
      })

      if (walk.status === 'invalid') {
        throw new HttpError(403, walk.reason, { status: 'invalid', reason: walk.reason })
      }
      if (walk.status === 'cannot-verify') {
        throw new HttpError(422, walk.reason, { status: 'cannot-verify', reason: walk.reason, need: walk.need })
      }

      const persistLogs = async () => {
        for (const [person, mergedState] of merged.logs) {
          const offered = offeredByHead.get(`${person}:${mergedState.head}`)
          if (!offered) continue
          await this.identities.advanceIfAhead(offered.state, offered.wire, { allowNew: true })
        }
      }

      // Helper to verify the submitted record itself against the step before its version.
      const checkSubmittedAgainst = async (before: Step | undefined) => {
        if (!before) {
          throw new HttpError(403, 'The record does not come after any valid policy step on this branch.', {
            status: 'invalid',
            reason: 'The record does not come after any valid policy step on this branch.',
          })
        }
        const ctx = {
          project: target.project,
          branch: target.releaseBranch,
          before,
          logs: merged.logs,
          changes: allChanges,
          resolves: allResolves,
        }
        if (parsed.kind === 'policy-rotate') {
          const chk = await checkRotation(recordBytes, ctx)
          if (chk.status === 'invalid') {
            throw new HttpError(403, chk.reason, { status: 'invalid', reason: chk.reason })
          }
          if (chk.status === 'cannot-verify') {
            throw new HttpError(422, chk.reason, { status: 'cannot-verify', reason: chk.reason, need: chk.need })
          }
        } else {
          const chk = await checkResolve(recordBytes, ctx)
          if (chk.status === 'invalid') {
            throw new HttpError(403, chk.reason, { status: 'invalid', reason: chk.reason })
          }
          if (chk.status === 'cannot-verify') {
            throw new HttpError(422, chk.reason, { status: 'cannot-verify', reason: chk.reason, need: chk.need })
          }
        }
      }

      if (walk.status === 'conflict') {
        // Verify the submitted record is not junk riding on an unrelated existing conflict:
        // If `id` is one of the conflicting rivals at `walk.version`, it is already proven valid by the walk!
        if (!walk.ids.includes(id)) {
          // Run walk without the new record to obtain the pre-conflict step if possible.
          const preWalk = await followPolicy({
            first: target.policy,
            records: rawBytes,
            logs: merged.logs,
            project: target.project,
            branch: target.releaseBranch,
            follow,
            checkpoint: null,
          })
          const before =
            preWalk.status === 'valid'
              ? preWalk.steps.find((s) => s.version === parsed.version - 1)
              : parsed.version === 2
                ? { version: 1, policy: target.policy, rotation: null, cut: null, warnings: [] }
                : undefined
          await checkSubmittedAgainst(before)
        }
        await persistLogs()
        const { added } = this.repo.addBranchRecord(meta.name, target.releaseBranch, recordBase64)
        await this.repos.syncRepoAccessFilesAsync(meta)
        return {
          status: added ? 201 : 200,
          body: {
            status: 'conflict',
            id,
            repo: meta.name,
            branch: target.releaseBranch,
            version: walk.version,
            ids: walk.ids,
            reason: walk.reason,
          },
        }
      }

      // `walk.status === 'valid'`
      if (parsed.kind === 'policy-rotate') {
        const appliedStep = walk.steps.find((s) => s.rotation === id)
        if (!appliedStep) {
          const before = walk.steps.find((s) => s.version === parsed.version - 1) ?? walk.steps.at(-1)
          await checkSubmittedAgainst(before)
          throw new HttpError(403, 'The change of owners does not take effect on the current branch policy walk.', {
            status: 'invalid',
            reason: 'The change of owners does not take effect on the current branch policy walk.',
          })
        }

        // Check release cut conflict against releases already stored on this branch (`409`).
        const branchReleases = this.releasesRepo
          .getIndex(meta.name)
          .releases.filter((r) => r.releaseBranch === target.releaseBranch)
        if (parsed.effectiveAfter === null) {
          if (branchReleases.length > 0) {
            throw new HttpError(
              409,
              'A release came after the release that the change names. Propose the change again.',
            )
          }
        } else {
          const atFrom = branchReleases.find((r) => r.sequence === parsed.from)
          const atPrev = branchReleases.find((r) => r.sequence === parsed.from - 1)
          if (atFrom || (atPrev && atPrev.id !== parsed.effectiveAfter)) {
            throw new HttpError(
              409,
              'A release came after the release that the change names. Propose the change again.',
            )
          }
        }

        await persistLogs()
        const { added } = this.repo.addBranchRecord(meta.name, target.releaseBranch, recordBase64)
        await this.repos.syncRepoAccessFilesAsync(meta)
        return {
          status: added ? 201 : 200,
          body: {
            status: 'valid',
            id,
            repo: meta.name,
            branch: target.releaseBranch,
            step: {
              version: appliedStep.version,
              policy: appliedStep.policy.id,
              rotation: appliedStep.rotation,
              cut: appliedStep.cut,
              warnings: appliedStep.warnings,
            },
          },
        }
      } else {
        // `parsed.kind === 'policy-resolve'`
        const before = walk.steps.find((s) => s.version === parsed.version - 1)
        await checkSubmittedAgainst(before)
        await persistLogs()
        const { added } = this.repo.addBranchRecord(meta.name, target.releaseBranch, recordBase64)
        await this.repos.syncRepoAccessFilesAsync(meta)
        const top = walk.steps.at(-1)!
        return {
          status: added ? 201 : 200,
          body: {
            status: 'valid',
            id,
            repo: meta.name,
            branch: target.releaseBranch,
            current: {
              version: top.version,
              policy: top.policy.id,
              rotation: top.rotation,
            },
          },
        }
      }
    })
  }
}
