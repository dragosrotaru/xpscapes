import { createHash } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { VaultHttpError } from '../../../lib/security.ts'
import { ensurePrivateDir, readJsonIfExists, safeVaultJoin, writePrivateJsonAtomic } from '../../../lib/store.ts'

export type StoredCheckpoint = {
  readonly project: string
  readonly branch: string
  readonly policy: string
  readonly id: string
  readonly sequence: number
  readonly manifest: string
  readonly updatedAt: string
}

export type CheckpointListing = StoredCheckpoint

/**
 * V1: Keep `encodeURIComponent(id)` for normal lowercase IDs <= 100 chars, and fall back to
 * `sha256-<hex>` whenever an ID contains uppercase characters or exceeds 100 chars so
 * case-insensitive filesystems cannot alias two different projects or branches to one folder.
 */
export function checkpointSegment(id: string): string {
  if (id !== '' && id !== '.' && id !== '..' && id.length <= 100 && !/[A-Z]/.test(id)) {
    return encodeURIComponent(id)
  }
  return 'sha256-' + createHash('sha256').update(id, 'utf8').digest('hex')
}

export class CheckpointsRepo {
  readonly dir: string

  constructor(homeDir: string) {
    this.dir = join(homeDir, 'releases')
    ensurePrivateDir(this.dir)
  }

  private pathFor(project: string, branch: string): string {
    return safeVaultJoin(this.dir, checkpointSegment(project), checkpointSegment(branch), 'checkpoint.json')
  }

  get(project: string, branch: string): StoredCheckpoint | null {
    const raw = readJsonIfExists<Partial<StoredCheckpoint>>(this.pathFor(project, branch))
    if (!raw || typeof raw.id !== 'string' || typeof raw.sequence !== 'number' || typeof raw.manifest !== 'string') {
      return null
    }
    if ((raw.project && raw.project !== project) || (raw.branch && raw.branch !== branch)) {
      throw new VaultHttpError(
        409,
        `Checkpoint file mismatch: stored (${raw.project ?? '?'}, ${raw.branch ?? '?'}) differs from requested (${project}, ${branch}).`,
      )
    }
    return {
      project: raw.project ?? project,
      branch: raw.branch ?? branch,
      policy: raw.policy ?? '',
      id: raw.id,
      sequence: raw.sequence,
      manifest: raw.manifest,
      updatedAt: raw.updatedAt ?? '',
    }
  }

  /** V1: Strictly enforce policy pinning and forward-only monotonic checkpoint advancement. */
  save(project: string, branch: string, checkpoint: StoredCheckpoint): void {
    const existing = this.get(project, branch)
    if (existing) {
      if (existing.policy && checkpoint.policy && existing.policy !== checkpoint.policy) {
        throw new VaultHttpError(409, 'Checkpoint policy mismatch: refusing to switch ownership policy.')
      }
      if (checkpoint.sequence < existing.sequence) {
        throw new VaultHttpError(409, 'Checkpoint rollback refused: sequence is behind stored checkpoint.')
      }
      if (checkpoint.sequence === existing.sequence && checkpoint.id !== existing.id) {
        throw new VaultHttpError(409, 'Checkpoint conflict refused: same sequence names a different release ID.')
      }
    }
    writePrivateJsonAtomic(this.pathFor(project, branch), {
      ...checkpoint,
      project,
      branch,
    })
  }

  list(): CheckpointListing[] {
    if (!existsSync(this.dir)) return []
    const items: CheckpointListing[] = []
    for (const encProject of readdirSync(this.dir)) {
      const projDir = safeVaultJoin(this.dir, encProject)
      for (const encBranch of readdirSync(projDir)) {
        const raw = readJsonIfExists<Partial<StoredCheckpoint>>(safeVaultJoin(projDir, encBranch, 'checkpoint.json'))
        if (
          !raw ||
          typeof raw.id !== 'string' ||
          typeof raw.sequence !== 'number' ||
          typeof raw.manifest !== 'string'
        ) {
          continue
        }
        items.push({
          project: raw.project ?? decodeURIComponent(encProject),
          branch: raw.branch ?? decodeURIComponent(encBranch),
          policy: raw.policy ?? '',
          id: raw.id,
          sequence: raw.sequence,
          manifest: raw.manifest,
          updatedAt: raw.updatedAt ?? '',
        })
      }
    }
    return items
  }
}
