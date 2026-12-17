import { closeSync, existsSync, openSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { keyLine, signerAt } from '@xpscapes/protocol/keylog'
import { recordId } from '@xpscapes/protocol/record'
import { readPublicKey, verifySignature, XPSCAPES_APPLICATIONS } from '@xpscapes/protocol/sshsig'
import { createRepository } from '../../../../service.mjs'
import { safeJoin, writeBytesAtomic } from '../../../lib/atomic-fs.ts'
import { decodeBase64Strict, HttpError } from '../../../lib/http.ts'
import {
  assertHumanHardwareDevice,
  formatAllowedSigners,
  type StoredIdentity,
} from '../../identities/_domain/identity.ts'
import type { IdentitiesService } from '../../identities/_services/identities-service.ts'
import {
  decodeRepoCreateRecord,
  REPO_CREATE_NAMESPACE,
  validateRepoName,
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
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'Expected JSON body with recordBytesBase64 and signer.')
    }
    const obj = body as Record<string, unknown>
    const recordBytes = decodeBase64Strict(String(obj.recordBytesBase64 ?? ''), 64 * 1024)
    const signer = obj.signer as Record<string, unknown> | undefined
    if (
      !signer ||
      typeof signer !== 'object' ||
      typeof signer.key !== 'string' ||
      typeof signer.keylog !== 'string' ||
      typeof signer.signature !== 'string'
    ) {
      throw new HttpError(400, 'Missing signer { key, keylog, signature } for repo-create.')
    }

    const record = await decodeRepoCreateRecord(recordBytes, expectedOrigin, now, this.maxClockSkewMs)

    // N1: Atomically claim the repository name on disk BEFORE any async verification or Git initialization.
    const lockPath = safeJoin(this.repo.metaDir, `${record.name}.lock`)
    let lockFd: number
    try {
      lockFd = openSync(lockPath, 'wx', 0o600)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new HttpError(409, `Repository ${record.name} is already being created.`)
      }
      throw error
    }
    try {
      closeSync(lockFd)
      if (this.repo.get(record.name)) {
        throw new HttpError(409, `Repository ${record.name} already exists on this node.`)
      }

      const ownerVerified = await this.identities.verifyStored(record.owner)
      if (!ownerVerified) {
        throw new HttpError(403, 'Repository owner identity is not registered on this node.')
      }

      let normalizedKey: string
      try {
        normalizedKey = keyLine(signer.key)
      } catch {
        throw new HttpError(400, 'Invalid signer public key format.')
      }
      const stmtId = await recordId('stmt1', recordBytes)
      const deviceCheck = signerAt(ownerVerified.state, signer.keylog, normalizedKey, stmtId)
      if (deviceCheck.status !== 'valid') {
        throw new HttpError(403, `Signer device rejected: ${deviceCheck.reason}`)
      }
      assertHumanHardwareDevice(ownerVerified.state, signer.keylog, normalizedKey)
      const sigCheck = await verifySignature(signer.signature, recordBytes, {
        namespace: REPO_CREATE_NAMESPACE,
        key: readPublicKey(normalizedKey).blob,
        application: XPSCAPES_APPLICATIONS,
        present: true,
        verified: true,
      })
      if (sigCheck.status !== 'valid') {
        throw new HttpError(403, `repo-create signature invalid: ${sigCheck.reason ?? sigCheck.status}`)
      }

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
      }
      this.repo.save(meta)
      return meta
    } finally {
      rmSync(lockPath, { force: true })
    }
  }
}
