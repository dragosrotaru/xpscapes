import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { ensurePrivateDir, readJsonIfExists, safeVaultJoin, writePrivateJsonAtomic } from '../../../lib/store.ts'

export type StoredCheckpoint = {
  readonly id: string
  readonly sequence: number
  readonly manifest: string
  readonly updatedAt: string
}

export type CheckpointListing = StoredCheckpoint & {
  readonly project: string
  readonly branch: string
}

/** Matches Shared Contract 1: `releases/<encodeURIComponent(project)>/<encodeURIComponent(branch)>/checkpoint.json`. */
export class CheckpointsRepo {
  readonly dir: string

  constructor(homeDir: string) {
    this.dir = join(homeDir, 'releases')
    ensurePrivateDir(this.dir)
  }

  private pathFor(project: string, branch: string): string {
    return safeVaultJoin(this.dir, encodeURIComponent(project), encodeURIComponent(branch), 'checkpoint.json')
  }

  get(project: string, branch: string): StoredCheckpoint | null {
    return readJsonIfExists<StoredCheckpoint>(this.pathFor(project, branch))
  }

  save(project: string, branch: string, checkpoint: StoredCheckpoint): void {
    writePrivateJsonAtomic(this.pathFor(project, branch), checkpoint)
  }

  list(): CheckpointListing[] {
    if (!existsSync(this.dir)) return []
    const items: CheckpointListing[] = []
    for (const encProject of readdirSync(this.dir)) {
      const projDir = safeVaultJoin(this.dir, encProject)
      for (const encBranch of readdirSync(projDir)) {
        const cp = readJsonIfExists<StoredCheckpoint>(safeVaultJoin(projDir, encBranch, 'checkpoint.json'))
        if (!cp) continue
        items.push({
          ...cp,
          project: decodeURIComponent(encProject),
          branch: decodeURIComponent(encBranch),
        })
      }
    }
    return items
  }
}
