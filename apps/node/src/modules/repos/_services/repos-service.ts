import { closeSync, existsSync, openSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createRepository } from '../../../../service.mjs'
import { safeJoin, writeBytesAtomic } from '../../../lib/atomic-fs.ts'
import { HttpError } from '../../../lib/http.ts'
import type { GrantsService } from '../../grants/_services/grants-service.ts'
import { formatAllowedSigners, type StoredIdentity } from '../../identities/_domain/identity.ts'
import type { IdentitiesService } from '../../identities/_services/identities-service.ts'
import type { OperatorService } from '../../operator/_services/operator-service.ts'
import {
  allRepoBranches,
  allRepoOwners,
  decodeRepoCreateRecord,
  parseRawRepoCreateProof,
  validateRepoName,
  verifyRepoBranchProof,
  verifyRepoCreateProof,
  type StoredBranchSpec,
  type StoredRepoMeta,
} from '../_domain/policy.ts'
import type { ReposRepo } from '../_repo/repos-repo.ts'

export class ReposService {
  private readonly repo: ReposRepo
  private readonly identities: IdentitiesService
  private readonly grants?: GrantsService
  private readonly operator?: OperatorService
  private readonly maxClockSkewMs: number

  constructor(options: {
    repo: ReposRepo
    identities: IdentitiesService
    grants?: GrantsService
    operator?: OperatorService
    maxClockSkewMs: number
  }) {
    this.repo = options.repo
    this.identities = options.identities
    this.grants = options.grants
    this.operator = options.operator
    this.maxClockSkewMs = options.maxClockSkewMs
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

  /** Atomically refreshes `xpscapes-owners` and `xpscapes-signers` across all branches of `meta`. */
  syncRepoAccessFiles(meta: StoredRepoMeta): void {
    const bareDir = this.barePath(meta)
    if (!existsSync(bareDir)) return
    const ownerIdentities: StoredIdentity[] = []
    for (const owner of allRepoOwners(meta)) {
      const stored = this.identities.get(owner)
      if (stored) ownerIdentities.push(stored)
    }
    const signersText = formatAllowedSigners(ownerIdentities)
    const ownersLines: string[] = []
    for (const target of allRepoBranches(meta)) {
      for (const owner of target.policy.owners) {
        ownersLines.push(`refs/heads/${target.branch} ${owner}\n`)
      }
    }
    writeBytesAtomic(join(bareDir, 'xpscapes-signers'), Buffer.from(signersText, 'utf8'), 0o644)
    writeBytesAtomic(join(bareDir, 'xpscapes-owners'), Buffer.from(ownersLines.join(''), 'utf8'), 0o644)
  }

  /** Atomically refreshes xpscapes-signers for every bare repo owned by `person` (root or branch) after key rotation. */
  syncOwnerSigners(person: string): void {
    for (const meta of this.repo.list()) {
      if (!allRepoOwners(meta).includes(person)) continue
      this.syncRepoAccessFiles(meta)
    }
  }

  async addBranch(
    repoName: string,
    body: unknown,
    expectedOrigin: string,
    now = new Date(),
  ): Promise<{ meta: StoredRepoMeta; branch: StoredBranchSpec }> {
    const cleanName = validateRepoName(repoName)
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
      const meta = this.repo.get(cleanName)
      if (!meta) {
        throw new HttpError(404, `Repository ${cleanName} not found.`)
      }
      const { record, proof } = await verifyRepoBranchProof(body, {
        expectedRepo: meta.name,
        allowedRootOwners: meta.policy.owners,
        expectedOrigin,
        now,
        maxClockSkewMs: this.maxClockSkewMs,
        verifyOwner: (person) => this.identities.verifyStored(person),
      })
      this.grants?.assertWriteAllowed({ person: record.owner, surface: 'public', now })
      const existingBranches = allRepoBranches(meta)
      if (existingBranches.some((b) => b.branch === record.branch)) {
        throw new HttpError(409, `Branch ${record.branch} already exists on repository ${meta.name}.`)
      }
      if (existingBranches.some((b) => b.project === record.project && b.releaseBranch === record.releaseBranch)) {
        throw new HttpError(
          409,
          `Release stream ${record.project} / ${record.releaseBranch} already exists on repository ${meta.name}.`,
        )
      }
      this.collectOwnerIdentities(record.policy.owners)
      const branchSpec: StoredBranchSpec = {
        branch: record.branch,
        project: record.project,
        releaseBranch: record.releaseBranch,
        policy: record.policy,
        addedAt: now.toISOString(),
        proof,
      }
      const updated: StoredRepoMeta = {
        ...meta,
        branches: [...(meta.branches ?? []), branchSpec],
      }
      this.repo.save(updated)
      this.syncRepoAccessFiles(updated)
      return { meta: updated, branch: branchSpec }
    } finally {
      rmSync(lockPath, { force: true })
    }
  }

  /** Applies an already cryptographically verified mirrored branch specification locally. */
  applyMirroredBranch(meta: StoredRepoMeta, spec: StoredBranchSpec): StoredRepoMeta {
    const existing = allRepoBranches(meta).find((b) => b.branch === spec.branch)
    if (existing) {
      if (
        existing.policy.id !== spec.policy.id ||
        existing.project !== spec.project ||
        existing.releaseBranch !== spec.releaseBranch
      ) {
        throw new HttpError(
          409,
          `Mirrored branch ${spec.branch} conflicts with locally pinned branch policy/project/releaseBranch on ${meta.name}.`,
        )
      }
      return meta
    }
    const updated: StoredRepoMeta = {
      ...meta,
      branches: [...(meta.branches ?? []), spec],
    }
    this.repo.save(updated)
    this.syncRepoAccessFiles(updated)
    return updated
  }

  async create(body: unknown, expectedOrigin: string, now = new Date()): Promise<StoredRepoMeta> {
    const rawParsed = parseRawRepoCreateProof(body)
    const preDecoded = await decodeRepoCreateRecord(rawParsed.recordBytes, expectedOrigin, now, this.maxClockSkewMs)
    this.operator?.assertNotTombstoned('repo', preDecoded.name)
    const run = async (): Promise<StoredRepoMeta> => {
      // N1: Atomically claim the repository name on disk BEFORE any async verification or Git initialization.
      const lockPath = safeJoin(this.repo.metaDir, `${preDecoded.name}.lock`)
      let lockFd: number
      try {
        lockFd = openSync(lockPath, 'wx', 0o600)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new HttpError(409, `Repository ${preDecoded.name} is already being created.`)
        }
        throw error
      }
      try {
        closeSync(lockFd)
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

        const ownerIdentities = this.collectOwnerIdentities(record.policy.owners)
        const repoFile = `${record.name}.git`
        const signers = formatAllowedSigners(ownerIdentities)
        createRepository(this.repo.gitDir, repoFile, {
          owners: { [`refs/heads/${record.branch}`]: [...record.policy.owners] },
          signers,
          mirrors: [this.repo.mirrorsDir],
        })

        const meta: StoredRepoMeta = {
          name: record.name,
          repoFile,
          owner: record.owner,
          branch: record.branch,
          project: record.project,
          releaseBranch: record.releaseBranch,
          policy: record.policy,
          createdAt: now.toISOString(),
          creationProof: proof,
        }
        this.repo.save(meta)
        return meta
      } finally {
        rmSync(lockPath, { force: true })
      }
    }
    return this.grants ? this.grants.withGuestLock(preDecoded.owner, run) : run()
  }
}
