import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ensureDir, readJsonOrNull, safeJoin, writeJsonAtomic } from '../../../lib/atomic-fs.ts'
import { HttpError } from '../../../lib/http.ts'
import { validateRepoName } from '../../repos/_domain/policy.ts'
import { MAX_STORED_BRANCH_CHANGES, parseOwnersFileBody, type StoredRepoOwners } from '../_domain/owners.ts'

// A release branch belongs to a particular project. Encoding the pair avoids collisions
// between names with separators and between records for different projects in one store.
const keyOf = (project: string, branch: string) => JSON.stringify([project, branch])

type PreviousStore = { repo: string; branches: Record<string, string[]> }

function broken(): never {
  throw new HttpError(500, 'Cannot read the saved ownership records for this repository.')
}

// Earlier snapshots grouped by branch alone. Recover both fields from each record in
// memory. Only a successful write replaces the old index, in a single atomic operation.
function readIndex(value: StoredRepoOwners | PreviousStore, name: string): StoredRepoOwners {
  if (value.repo !== name) broken()
  if ('histories' in value) {
    if (
      !value.histories ||
      typeof value.histories !== 'object' ||
      Array.isArray(value.histories) ||
      'branches' in value
    )
      broken()
    return value
  }
  if (!value.branches || typeof value.branches !== 'object' || Array.isArray(value.branches)) broken()
  const histories: Record<string, string[]> = {}
  for (const [branch, records] of Object.entries(value.branches)) {
    if (!Array.isArray(records)) broken()
    for (const record of records) {
      let file
      try {
        file = parseOwnersFileBody({ record, logs: [] })
      } catch {
        broken()
      }
      if (file.parsed.branch !== branch) broken()
      const key = keyOf(file.parsed.project, branch)
      const list = (histories[key] ??= [])
      list.push(file.recordBase64)
    }
  }
  return { repo: name, histories }
}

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

  private getRepo(repoName: string): StoredRepoOwners {
    const clean = validateRepoName(repoName)
    const path = this.pathFor(clean)
    const raw = readJsonOrNull<StoredRepoOwners | PreviousStore>(path)
    if (raw === null && !existsSync(path)) return { repo: clean, histories: {} }
    if (!raw || typeof raw !== 'object') broken()
    return readIndex(raw, clean)
  }

  getBranchRecords(repoName: string, project: string, releaseBranch: string): string[] {
    const stored = this.getRepo(repoName)
    const list = stored.histories[keyOf(project, releaseBranch)]
    if (list === undefined) return []
    if (!Array.isArray(list) || list.some((item) => typeof item !== 'string')) broken()
    return [...list]
  }

  addBranchRecord(
    repoName: string,
    releaseBranch: string,
    recordBase64: string,
  ): { readonly added: boolean; readonly records: readonly string[] } {
    const clean = validateRepoName(repoName)
    const current = this.getRepo(clean)
    const { parsed } = parseOwnersFileBody({ record: recordBase64, logs: [] })
    if (releaseBranch !== parsed.branch) broken()
    const key = keyOf(parsed.project, parsed.branch)
    const existing = current.histories[key]
    if (existing !== undefined && (!Array.isArray(existing) || existing.some((entry) => typeof entry !== 'string')))
      broken()
    const items = existing ?? []
    if (items.includes(recordBase64)) {
      return { added: false, records: items }
    }
    if (items.length >= MAX_STORED_BRANCH_CHANGES) {
      throw new HttpError(
        422,
        `Branch ${releaseBranch} already stores the maximum of ${MAX_STORED_BRANCH_CHANGES} ownership records.`,
      )
    }
    const nextList = [...items, recordBase64]
    const updated: StoredRepoOwners = {
      repo: clean,
      histories: {
        ...current.histories,
        [key]: nextList,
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
