import { closeSync, existsSync, openSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { readerOf } from '@xpscapes/protocol/scope'
import { createRepository } from '../../../../service.mjs'
import { safeJoin, writeBytesAtomic } from '../../../lib/atomic-fs.ts'
import { HttpError } from '../../../lib/http.ts'
import type { GrantsService } from '../../grants/_services/grants-service.ts'
import { formatAllowedSigners, type StoredIdentity } from '../../identities/_domain/identity.ts'
import type { IdentitiesService } from '../../identities/_services/identities-service.ts'
import type { OperatorService } from '../../operator/_services/operator-service.ts'
import type { RootsService } from '../../scope/_services/roots-service.ts'
import type { ScopeService } from '../../scope/_services/scope-service.ts'
import {
  allRepoBranches,
  allRepoOwners,
  assertUnambiguousBranches,
  decodeRepoCreateRecord,
  DEFAULT_GIT_OBJECT_FORMAT,
  parseOptionalBodyObjectFormat,
  parseRawRepoCreateProof,
  ROLE_REPO_OWNER_ERROR,
  validateRepoName,
  verifyReleaseRepoCreateProof,
  verifyRepoBranchProof,
  verifyRepoCreateProof,
  type GitObjectFormat,
  type RepoBranchTarget,
  type StoredBranchSpec,
  type StoredRepoMeta,
} from '../_domain/policy.ts'
import type { ReposRepo } from '../_repo/repos-repo.ts'

export type BranchOwnersResolver = (meta: StoredRepoMeta, target: RepoBranchTarget) => Promise<readonly string[]>

export class ReposService {
  private readonly repo: ReposRepo
  private readonly identities: IdentitiesService
  private readonly grants?: GrantsService
  private readonly operator?: OperatorService
  private readonly roots?: RootsService
  private readonly scope?: ScopeService
  private readonly maxClockSkewMs: number
  private resolveBranchOwners?: BranchOwnersResolver

  constructor(options: {
    repo: ReposRepo
    identities: IdentitiesService
    grants?: GrantsService
    operator?: OperatorService
    roots?: RootsService
    scope?: ScopeService
    maxClockSkewMs: number
    resolveBranchOwners?: BranchOwnersResolver
  }) {
    this.repo = options.repo
    this.identities = options.identities
    this.grants = options.grants
    this.operator = options.operator
    this.roots = options.roots
    this.scope = options.scope
    this.maxClockSkewMs = options.maxClockSkewMs
    this.resolveBranchOwners = options.resolveBranchOwners
  }

  setBranchOwnersResolver(resolver: BranchOwnersResolver): void {
    this.resolveBranchOwners = resolver
  }

  get(name: string): StoredRepoMeta | null {
    const clean = validateRepoName(name)
    this.operator?.assertNotTombstoned('repo', clean)
    return this.repo.get(clean)
  }

  list(): StoredRepoMeta[] {
    return this.repo.list().filter((m) => !this.operator?.isTombstoned('repo', m.name))
  }

  barePath(meta: StoredRepoMeta): string {
    return safeJoin(this.repo.gitDir, meta.repoFile)
  }

  mirrorPath(meta: StoredRepoMeta): string {
    return safeJoin(this.repo.mirrorsDir, meta.repoFile)
  }

  private collectOwnerIdentities(owners: readonly string[]): StoredIdentity[] {
    const list: StoredIdentity[] = []
    for (const person of owners) {
      const id = this.identities.get(person)
      if (!id) {
        throw new HttpError(400, `Policy owner ${person} is not registered on this node yet.`)
      }
      list.push(id)
    }
    return list
  }

  /** Atomically refreshes `xpscapes-owners` and `xpscapes-signers` across all branches of `meta` (supports rotated TOP-step owners). */
  syncRepoAccessFiles(meta: StoredRepoMeta, resolvedByBranch?: ReadonlyMap<string, readonly string[]>): void {
    const bareDir = this.barePath(meta)
    if (!existsSync(bareDir)) return
    const allOwners = new Set<string>()
    const ownersLines: string[] = []
    for (const target of allRepoBranches(meta)) {
      const activeOwners = resolvedByBranch?.get(target.branch) ?? target.policy?.owners ?? []
      for (const owner of activeOwners) {
        allOwners.add(owner)
        ownersLines.push(`refs/heads/${target.branch} ${owner}\n`)
      }
    }
    const ownerIdentities: StoredIdentity[] = []
    for (const owner of allOwners) {
      const stored = this.identities.get(owner)
      if (stored) ownerIdentities.push(stored)
    }
    const signersText = formatAllowedSigners(ownerIdentities)
    writeBytesAtomic(join(bareDir, 'xpscapes-signers'), Buffer.from(signersText, 'utf8'), 0o644)
    writeBytesAtomic(join(bareDir, 'xpscapes-owners'), Buffer.from(ownersLines.join(''), 'utf8'), 0o644)
  }

  /** Resolves each branch's TOP-step owners (via `OwnersService` when wired) and atomically refreshes Git push access files. */
  async syncRepoAccessFilesAsync(meta: StoredRepoMeta): Promise<void> {
    if (!this.resolveBranchOwners) {
      this.syncRepoAccessFiles(meta)
      return
    }
    const resolved = new Map<string, readonly string[]>()
    for (const target of allRepoBranches(meta)) {
      const owners = await this.resolveBranchOwners(meta, target)
      resolved.set(target.branch, owners)
    }
    this.syncRepoAccessFiles(meta, resolved)
  }

  /** Atomically refreshes xpscapes-signers for every bare repo owned by `person` (first or rotated step) after key rotation. */
  syncOwnerSigners(person: string): void {
    if (this.resolveBranchOwners) {
      void this.syncOwnerSignersAsync(person)
      return
    }
    for (const meta of this.repo.list()) {
      if (!allRepoOwners(meta).includes(person)) continue
      this.syncRepoAccessFiles(meta)
    }
  }

  async syncOwnerSignersAsync(person: string): Promise<void> {
    for (const meta of this.repo.list()) {
      if (!this.resolveBranchOwners) {
        if (!allRepoOwners(meta).includes(person)) continue
        this.syncRepoAccessFiles(meta)
        continue
      }
      // Always re-resolve and refresh access files across repos so an incoming or rival owner's key-log update
      // that makes a branch walk valid or unresolved (conflict -> []) immediately updates xpscapes-owners/signers.
      const resolved = new Map<string, readonly string[]>()
      for (const target of allRepoBranches(meta)) {
        const owners = await this.resolveBranchOwners(meta, target)
        resolved.set(target.branch, owners)
      }
      this.syncRepoAccessFiles(meta, resolved)
    }
  }

  /** Refreshes Git access files for every repository hosting a branch for `(project, branch)`. */
  async syncScopedReposAsync(project: string, branch: string): Promise<void> {
    for (const meta of this.repo.list()) {
      if (!allRepoBranches(meta).some((t) => t.project === project && t.releaseBranch === branch)) continue
      await this.syncRepoAccessFilesAsync(meta)
    }
  }

  /** Creation, local branch additions and mirror updates share the same repository lock. */
  async withRepoLock<T>(cleanName: string, update: () => Promise<T> | T): Promise<T> {
    const lockPath = safeJoin(this.repo.metaDir, `${cleanName}.lock`)
    let lockFd: number
    try {
      lockFd = openSync(lockPath, 'wx', 0o600)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new HttpError(409, `Repository ${cleanName} is currently locked by another update.`)
      }
      throw error
    }
    try {
      closeSync(lockFd)
      return await update()
    } finally {
      rmSync(lockPath, { force: true })
    }
  }

  async addBranch(
    repoName: string,
    body: unknown,
    expectedOrigin: string,
    now = new Date(),
  ): Promise<{ meta: StoredRepoMeta; branch: StoredBranchSpec }> {
    const cleanName = validateRepoName(repoName)
    return this.withRepoLock(cleanName, async () => {
      const meta = this.repo.get(cleanName)
      if (!meta) {
        throw new HttpError(404, `Repository ${cleanName} not found.`)
      }
      const rootTarget = allRepoBranches(meta)[0]!
      const allowedRootOwners = this.resolveBranchOwners
        ? await this.resolveBranchOwners(meta, rootTarget)
        : (meta.policy?.owners ?? [])
      const { record, proof } = await verifyRepoBranchProof(body, {
        expectedRepo: meta.name,
        allowedRootOwners,
        expectedOrigin,
        now,
        maxClockSkewMs: this.maxClockSkewMs,
        verifyOwner: (person) => this.identities.verifyStored(person),
      })
      this.grants?.assertWriteAllowed({ person: record.owner, surface: 'public', now })
      assertUnambiguousBranches([...allRepoBranches(meta), record])

      let branchSpec: StoredBranchSpec
      if (readerOf(record.project) === 'scope') {
        if (!this.roots?.hasAnyRoots()) {
          throw new HttpError(422, `This node pins no root for ${record.project}.`)
        }
        const live = await this.scope?.resolveLiveScope(record.project, record.releaseBranch)
        if (!live || !live.delegateTop || !live.delegateTop.policy.owners.includes(record.owner)) {
          throw new HttpError(403, ROLE_REPO_OWNER_ERROR)
        }
        branchSpec = {
          branch: record.branch,
          project: record.project,
          releaseBranch: record.releaseBranch,
          root: live.root,
          addedAt: now.toISOString(),
          proof,
        }
      } else {
        this.collectOwnerIdentities(record.policy!.owners)
        branchSpec = {
          branch: record.branch,
          project: record.project,
          releaseBranch: record.releaseBranch,
          policy: record.policy!,
          addedAt: now.toISOString(),
          proof,
        }
      }
      const updated: StoredRepoMeta = {
        ...meta,
        branches: [...(meta.branches ?? []), branchSpec],
      }
      this.repo.save(updated)
      await this.syncRepoAccessFilesAsync(updated)
      return { meta: updated, branch: branchSpec }
    })
  }

  /** Applies an already cryptographically verified mirrored branch specification locally, preserving rotated TOP-step owners. */
  async applyMirroredBranch(meta: StoredRepoMeta, spec: StoredBranchSpec): Promise<StoredRepoMeta> {
    return this.withRepoLock(meta.name, async () => {
      // A local branch may have been added while the mirror fetched and checked the peer's evidence.
      const current = this.get(meta.name)
      if (!current || JSON.stringify(current.creationProof) !== JSON.stringify(meta.creationProof))
        throw new HttpError(409, `Repository ${meta.name} changed during mirroring.`)
      const targets = allRepoBranches(current)
      assertUnambiguousBranches(targets)
      const existing = targets.find((b) => b.branch === spec.branch)
      if (existing) {
        if (
          (existing.policy?.id ?? null) !== (spec.policy?.id ?? null) ||
          (existing.root?.chain ?? null) !== (spec.root?.chain ?? null) ||
          existing.project !== spec.project ||
          existing.releaseBranch !== spec.releaseBranch
        ) {
          throw new HttpError(
            409,
            `Mirrored branch ${spec.branch} conflicts with locally pinned branch policy/project/releaseBranch on ${meta.name}.`,
          )
        }
        return current
      }
      assertUnambiguousBranches([...targets, spec])
      const updated = { ...current, branches: [...(current.branches ?? []), spec] }
      this.repo.save(updated)
      await this.syncRepoAccessFilesAsync(updated)
      return updated
    })
  }

  async create(body: unknown, expectedOrigin: string, now = new Date()): Promise<StoredRepoMeta> {
    const bodyObjectFormat = parseOptionalBodyObjectFormat(body)
    const rawParsed = parseRawRepoCreateProof(body)
    const preDecoded = await decodeRepoCreateRecord(rawParsed.recordBytes, expectedOrigin, now, this.maxClockSkewMs)
    if (
      preDecoded.objectFormat !== undefined &&
      bodyObjectFormat !== undefined &&
      preDecoded.objectFormat !== bodyObjectFormat
    ) {
      throw new HttpError(400, 'objectFormat in request body does not match signed repo-create record.')
    }
    this.operator?.assertNotTombstoned('repo', preDecoded.name)
    const run = () =>
      this.withRepoLock(preDecoded.name, async () => {
        if (this.repo.get(preDecoded.name)) {
          throw new HttpError(409, `Repository ${preDecoded.name} already exists on this node.`)
        }

        const { record, proof } = await verifyRepoCreateProof(body, {
          expectedOrigin,
          now,
          maxClockSkewMs: this.maxClockSkewMs,
          verifyOwner: (person) => this.identities.verifyStored(person),
        })
        this.grants?.assertWriteAllowed({ person: record.owner, surface: 'public', addRepos: 1, now })

        const objectFormat = record.objectFormat ?? bodyObjectFormat ?? DEFAULT_GIT_OBJECT_FORMAT
        const repoFile = `${record.name}.git`
        if (readerOf(record.project) === 'scope') {
          if (!this.roots?.hasAnyRoots()) {
            throw new HttpError(422, `This node pins no root for ${record.project}.`)
          }
          const live = await this.scope?.resolveLiveScope(record.project, record.releaseBranch)
          if (!live || !live.delegateTop || !live.delegateTop.policy.owners.includes(record.owner)) {
            throw new HttpError(403, ROLE_REPO_OWNER_ERROR)
          }
          const liveOwners = live.delegateTop.policy.owners
          const ownerIdentities: StoredIdentity[] = []
          for (const person of liveOwners) {
            const stored = this.identities.get(person)
            if (stored) ownerIdentities.push(stored)
          }
          const signers = formatAllowedSigners(ownerIdentities)
          createRepository(this.repo.gitDir, repoFile, {
            owners: { [`refs/heads/${record.branch}`]: [...liveOwners] },
            signers,
            mirrors: [this.repo.mirrorsDir],
            objectFormat,
          })
          const meta: StoredRepoMeta = {
            name: record.name,
            repoFile,
            owner: record.owner,
            branch: record.branch,
            project: record.project,
            releaseBranch: record.releaseBranch,
            objectFormat,
            root: live.root,
            createdAt: now.toISOString(),
            creationProof: proof,
          }
          this.repo.save(meta)
          return meta
        }

        const ownerIdentities = this.collectOwnerIdentities(record.policy!.owners)
        const signers = formatAllowedSigners(ownerIdentities)
        createRepository(this.repo.gitDir, repoFile, {
          owners: { [`refs/heads/${record.branch}`]: [...record.policy!.owners] },
          signers,
          mirrors: [this.repo.mirrorsDir],
          objectFormat,
        })

        const meta: StoredRepoMeta = {
          name: record.name,
          repoFile,
          owner: record.owner,
          branch: record.branch,
          project: record.project,
          releaseBranch: record.releaseBranch,
          objectFormat,
          policy: record.policy!,
          createdAt: now.toISOString(),
          creationProof: proof,
        }
        this.repo.save(meta)
        return meta
      })
    return this.grants ? this.grants.withGuestLock(preDecoded.owner, run) : run()
  }

  /**
   * Creates a plain repository authorized directly by a verified release proof (`kind: "release-v1"`),
   * or returns the existing repository when it already matches the same `(project, branch, releaseBranch, policy)`.
   */
  async createFromRelease(
    input: {
      name: string
      owner: string
      branch: string
      project: string
      releaseBranch: string
      objectFormat?: GitObjectFormat
      policy?: unknown
      proof: unknown
    },
    now = new Date(),
  ): Promise<StoredRepoMeta> {
    const cleanName = validateRepoName(input.name)
    this.operator?.assertNotTombstoned('repo', cleanName)
    const run = () =>
      this.withRepoLock(cleanName, async () => {
        const { record, proof } = await verifyReleaseRepoCreateProof(
          {
            kind: 'release-v1',
            name: cleanName,
            owner: input.owner,
            branch: input.branch,
            project: input.project,
            releaseBranch: input.releaseBranch,
            ...(input.objectFormat ? { objectFormat: input.objectFormat } : {}),
            policy: input.policy,
            proof: input.proof,
          },
          {
            verifyOwner: (person) => this.identities.verifyStored(person),
            requireHardware: this.identities.requireHardware,
          },
        )
        const existing = this.repo.get(cleanName)
        if (existing) {
          if (
            existing.project !== record.project ||
            existing.branch !== record.branch ||
            existing.releaseBranch !== record.releaseBranch ||
            (existing.policy?.id ?? null) !== (record.policy?.id ?? null)
          ) {
            throw new HttpError(409, `Repository ${cleanName} already exists with a different project or policy.`)
          }
          return existing
        }

        this.grants?.assertWriteAllowed({ person: record.owner, surface: 'public', addRepos: 1, now })
        const objectFormat = record.objectFormat ?? DEFAULT_GIT_OBJECT_FORMAT
        const repoFile = `${record.name}.git`
        const ownerIdentities = this.collectOwnerIdentities(record.policy!.owners)
        const signers = formatAllowedSigners(ownerIdentities)
        createRepository(this.repo.gitDir, repoFile, {
          owners: { [`refs/heads/${record.branch}`]: [...record.policy!.owners] },
          signers,
          mirrors: [this.repo.mirrorsDir],
          objectFormat,
        })
        const meta: StoredRepoMeta = {
          name: record.name,
          repoFile,
          owner: record.owner,
          branch: record.branch,
          project: record.project,
          releaseBranch: record.releaseBranch,
          objectFormat,
          policy: record.policy!,
          createdAt: now.toISOString(),
          creationProof: proof,
        }
        this.repo.save(meta)
        return meta
      })
    return this.grants ? this.grants.withGuestLock(input.owner, run) : run()
  }
}
