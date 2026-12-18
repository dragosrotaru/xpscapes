import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ensureDir, readJsonOrNull, safeJoin, writeJsonAtomic } from '../../../lib/atomic-fs.ts'
import { HttpError } from '../../../lib/http.ts'
import { validateRepoName } from '../../repos/_domain/policy.ts'
import { MAX_STORED_BRANCH_CHANGES, type StoredRepoOwners } from '../_domain/owners.ts'

/**
 * Persists per-repository, per-branch policy-rotation & policy-resolve records under `dataDir/meta/owners/<repo>.json`.
 * Because this lives inside `meta/`, `createNodeBackup()` automatically snapshots and SHA-256 verifies it.
 */
export class OwnersRepo {
  readonly dir: string

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'meta', 'owners')
    ensureDir(this.dir)
  }

  private pathFor(repoName: string): string {
    return safeJoin(this.dir, `${validateRepoName(repoName)}.json`)
  }

  getRepo(repoName: string): StoredRepoOwners {
    const clean = validateRepoName(repoName)
    return readJsonOrNull<StoredRepoOwners>(this.pathFor(clean)) ?? { repo: clean, branches: {} }
  }

  getBranchRecords(repoName: string, releaseBranch: string): string[] {
    const stored = this.getRepo(repoName)
    const list = stored.branches[releaseBranch]
    return Array.isArray(list) ? [...list] : []
  }

  addBranchRecord(
    repoName: string,
    releaseBranch: string,
    recordBase64: string,
  ): { readonly added: boolean; readonly records: readonly string[] } {
    const clean = validateRepoName(repoName)
    const current = this.getRepo(clean)
    const existing = current.branches[releaseBranch] ?? []
    if (existing.includes(recordBase64)) {
      return { added: false, records: existing }
    }
    if (existing.length >= MAX_STORED_BRANCH_CHANGES) {
      throw new HttpError(
        422,
        `Branch ${releaseBranch} already stores the maximum of ${MAX_STORED_BRANCH_CHANGES} ownership records.`,
      )
    }
    const nextList = [...existing, recordBase64]
    const updated: StoredRepoOwners = {
      repo: clean,
      branches: {
        ...current.branches,
        [releaseBranch]: nextList,
      },
    }
    writeJsonAtomic(this.pathFor(clean), updated)
    return { added: true, records: nextList }
  }

  deleteRepo(repoName: string): boolean {
    const file = this.pathFor(repoName)
    if (!existsSync(file)) return false
    rmSync(file, { force: true })
    return true
  }
}
