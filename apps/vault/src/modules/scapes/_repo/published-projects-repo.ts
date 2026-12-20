import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { OwnerPolicy } from '@xpscapes/protocol/release'
import { ensurePrivateDir, readJsonIfExists, safeVaultJoin, writePrivateJsonAtomic } from '../../../lib/store.ts'
import { validatePublishRepoName, type GitObjectFormat } from '../_domain/publish.ts'

export type PublishedProjectRecord = {
  readonly repo: string
  readonly project: string
  readonly branch: string
  readonly releaseBranch: string
  readonly policy: OwnerPolicy
  readonly nodeUrl: string
  readonly createdAt: string
  readonly objectFormat?: GitObjectFormat
}

function isStoredRecord(raw: unknown): raw is PublishedProjectRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const obj = raw as Record<string, unknown>
  return (
    typeof obj.repo === 'string' &&
    typeof obj.project === 'string' &&
    typeof obj.branch === 'string' &&
    typeof obj.releaseBranch === 'string' &&
    typeof obj.nodeUrl === 'string' &&
    typeof obj.createdAt === 'string' &&
    (obj.objectFormat === undefined || obj.objectFormat === 'sha1' || obj.objectFormat === 'sha256') &&
    Boolean(obj.policy && typeof obj.policy === 'object' && !Array.isArray(obj.policy))
  )
}

/**
 * Stores per-repo published project metadata under `$XPSCAPES_HOME/published-projects/<repo>.json`
 * with strict `0o700` directory and `0o600` file permissions.
 */
export class PublishedProjectsRepo {
  readonly dir: string

  constructor(homeDir: string) {
    this.dir = join(homeDir, 'published-projects')
    ensurePrivateDir(this.dir)
  }

  pathFor(repo: string): string {
    const clean = validatePublishRepoName(repo)
    return safeVaultJoin(this.dir, `${clean}.json`)
  }

  get(repo: string): PublishedProjectRecord | null {
    const clean = validatePublishRepoName(repo)
    const raw = readJsonIfExists<unknown>(this.pathFor(clean))
    if (!isStoredRecord(raw)) return null
    if (raw.repo !== clean) return null
    return raw
  }

  save(record: PublishedProjectRecord): void {
    const clean = validatePublishRepoName(record.repo)
    writePrivateJsonAtomic(this.pathFor(clean), {
      ...record,
      repo: clean,
    })
  }

  list(): PublishedProjectRecord[] {
    if (!existsSync(this.dir)) return []
    const records: PublishedProjectRecord[] = []
    for (const file of readdirSync(this.dir)) {
      if (!file.endsWith('.json')) continue
      const raw = readJsonIfExists<unknown>(safeVaultJoin(this.dir, file))
      if (isStoredRecord(raw)) records.push(raw)
    }
    return records.toSorted((a, b) => (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0))
  }
}
