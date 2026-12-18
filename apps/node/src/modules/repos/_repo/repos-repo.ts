import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ensureDir, readJsonOrNull, safeJoin, writeJsonAtomic } from '../../../lib/atomic-fs.ts'
import { validateRepoName, type StoredRepoMeta } from '../_domain/policy.ts'

export class ReposRepo {
  readonly metaDir: string
  readonly gitDir: string
  readonly mirrorsDir: string

  constructor(dataDir: string) {
    this.metaDir = join(dataDir, 'meta', 'repos')
    this.gitDir = join(dataDir, 'git')
    this.mirrorsDir = join(dataDir, 'mirrors')
    ensureDir(this.metaDir)
    ensureDir(this.gitDir)
    ensureDir(this.mirrorsDir)
  }

  private metaPath(name: string): string {
    return safeJoin(this.metaDir, `${validateRepoName(name)}.json`)
  }

  get(name: string): StoredRepoMeta | null {
    return readJsonOrNull<StoredRepoMeta>(this.metaPath(name))
  }

  save(meta: StoredRepoMeta): void {
    writeJsonAtomic(this.metaPath(meta.name), meta)
  }

  delete(name: string): boolean {
    const clean = validateRepoName(name)
    const metaFile = this.metaPath(clean)
    const existed = existsSync(metaFile)
    rmSync(metaFile, { force: true })
    rmSync(safeJoin(this.gitDir, `${clean}.git`), { recursive: true, force: true })
    rmSync(safeJoin(this.mirrorsDir, `${clean}.git`), { recursive: true, force: true })
    return existed
  }

  list(): StoredRepoMeta[] {
    if (!existsSync(this.metaDir)) return []
    const items: StoredRepoMeta[] = []
    for (const file of readdirSync(this.metaDir)) {
      if (!file.endsWith('.json')) continue
      const parsed = readJsonOrNull<StoredRepoMeta>(safeJoin(this.metaDir, file))
      if (parsed) items.push(parsed)
    }
    return items.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  }
}
