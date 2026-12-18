import { closeSync, existsSync, openSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createRepository } from '../../../../service.mjs'
import { safeJoin, writeBytesAtomic } from '../../../lib/atomic-fs.ts'
import { HttpError } from '../../../lib/http.ts'
import { formatAllowedSigners, type StoredIdentity } from '../../identities/_domain/identity.ts'
import type { IdentitiesService } from '../../identities/_services/identities-service.ts'
import {
  decodeRepoCreateRecord,
  parseRawRepoCreateProof,
  validateRepoName,
  verifyRepoCreateProof,
  type StoredRepoMeta,
} from '../_domain/policy.ts'
import type { ReposRepo } from '../_repo/repos-repo.ts'

export class ReposService {
  private readonly repo: ReposRepo
  private readonly identities: IdentitiesService
  private readonly maxClockSkewMs: number

  constructor(options: { repo: ReposRepo; identities: IdentitiesService; maxClockSkewMs: number }) {
    this.repo = options.repo
    this.identities = options.identities
    this.maxClockSkewMs = options.maxClockSkewMs
  }

  get(name: string): StoredRepoMeta | null {
    return this.repo.get(validateRepoName(name))
  }

  list(): StoredRepoMeta[] {
    return this.repo.list()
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

  /** Atomically refreshes xpscapes-signers for every bare repo owned by `person` after key rotation. */
  syncOwnerSigners(person: string): void {
    for (const meta of this.repo.list()) {
      if (!meta.policy.owners.includes(person)) continue
      const bareDir = this.barePath(meta)
      if (!existsSync(bareDir)) continue
      const ownerIdentities: StoredIdentity[] = []
      for (const owner of meta.policy.owners) {
        const stored = this.identities.get(owner)
        if (stored) ownerIdentities.push(stored)
      }
      const signersText = formatAllowedSigners(ownerIdentities)
      writeBytesAtomic(join(bareDir, 'xpscapes-signers'), Buffer.from(signersText, 'utf8'), 0o644)
    }
  }

  async create(body: unknown, expectedOrigin: string, now = new Date()): Promise<StoredRepoMeta> {
    const rawParsed = parseRawRepoCreateProof(body)
    const preDecoded = await decodeRepoCreateRecord(rawParsed.recordBytes, expectedOrigin, now, this.maxClockSkewMs)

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
}
