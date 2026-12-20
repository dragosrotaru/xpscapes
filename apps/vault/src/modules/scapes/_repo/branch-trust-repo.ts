import { lstatSync, readFileSync } from 'node:fs'
import { folderName } from '@xpscapes/protocol/scope'
import { MAX_PROOF, MAX_TRUST_LOGS } from '@xpscapes/scape-core/proof'
import { safeVaultJoin, writePrivateBytesAtomic } from '../../../lib/store.ts'
import { VaultHttpError } from '../../../lib/security.ts'
import type { CheckpointsRepo } from './checkpoints-repo.ts'

type Field = 'follow' | 'logs'
const EXACT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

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
    return safeVaultJoin(this.checkpoints.dir, folderName(this.project), folderName(this.branch), field + '.json')
  }

  private read(field: Field): unknown[] {
    const path = this.path(field)
    let info
    try {
      info = lstatSync(path)
    } catch (error) {
      if (typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT') {
        return []
      }
      throw new VaultHttpError(409, 'Cannot read the saved ' + field + ' file for this branch.')
    }
    try {
      if (info.isFile() && info.size <= MAX_PROOF) {
        const raw = readFileSync(path)
        if (raw.byteLength <= MAX_PROOF) {
          const record = JSON.parse(EXACT_UTF8.decode(raw)) as Record<string, unknown>
          if (record && Object.keys(record).length === 1 && Array.isArray(record[field])) return record[field]
        }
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
