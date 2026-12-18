import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { MAX_PROOF, MAX_TRUST_LOGS } from '@xpscapes/scape-core/proof'
import { safeVaultJoin, writePrivateBytesAtomic } from '../../../lib/store.ts'
import { VaultHttpError } from '../../../lib/security.ts'
import { checkpointSegment, type CheckpointsRepo } from './checkpoints-repo.ts'

type Field = 'follow' | 'logs'

/** The same two private, single-field files that the creator CLI reads in the checkpoint folder. */
export class BranchTrustRepo {
  private readonly checkpoints: CheckpointsRepo
  private readonly project: string
  private readonly branch: string

  constructor(checkpoints: CheckpointsRepo, project: string, branch: string) {
    this.checkpoints = checkpoints
    this.project = project
    this.branch = branch
  }

  private path(field: Field) {
    return safeVaultJoin(
      this.checkpoints.dir,
      checkpointSegment(this.project),
      checkpointSegment(this.branch),
      field + '.json',
    )
  }

  private read(field: Field): unknown[] {
    const path = this.path(field)
    if (!existsSync(path)) return []
    try {
      const info = lstatSync(path)
      if (info.isFile() && info.size <= MAX_PROOF) {
        const record = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
        if (record && Object.keys(record).length === 1 && Array.isArray(record[field])) return record[field]
      }
    } catch {
      // Keep file contents and private paths out of errors.
    }
    throw new VaultHttpError(409, 'Cannot read the saved ' + field + ' file for this branch.')
  }

  readState() {
    return {
      checkpoint: this.checkpoints.get(this.project, this.branch),
      follow: this.read('follow'),
      logs: this.read('logs'),
    }
  }

  /** Check persistence limits before any of the associated records change. */
  prepare(field: Field, items: readonly unknown[]) {
    if (field === 'logs' && items.length > MAX_TRUST_LOGS)
      throw new VaultHttpError(409, 'The saved key histories would exceed the branch limit.')
    const bytes = Buffer.from(JSON.stringify({ [field]: items }) + '\n')
    if (bytes.length > MAX_PROOF) throw new VaultHttpError(409, 'The saved ' + field + ' file would exceed 2 MiB.')
    const path = this.path(field)
    return () => writePrivateBytesAtomic(path, bytes)
  }
}
