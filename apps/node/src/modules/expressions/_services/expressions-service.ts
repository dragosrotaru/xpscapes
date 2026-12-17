import { unpack } from '@xpscapes/scape-core/package'
import { borrow } from '@xpscapes/scape-core/reuse'
import { encodeBase64 } from '../../../lib/http.ts'
import type { ExpressionsRepo, StoredExpression } from '../_repo/expressions-repo.ts'

export class ExpressionsService {
  private readonly repo: ExpressionsRepo

  constructor(repo: ExpressionsRepo) {
    this.repo = repo
  }

  get(id: string): StoredExpression | null {
    return this.repo.get(id)
  }

  list(filter?: { repo?: string; entry?: string }): StoredExpression[] {
    return this.repo.list(filter)
  }

  listPage(options?: { repo?: string; entry?: string; limit?: number; cursor?: string }): {
    readonly expressions: StoredExpression[]
    readonly total: number
    readonly nextCursor: string | null
  } {
    const all = this.repo.list({ repo: options?.repo, entry: options?.entry })
    const total = all.length
    if (options?.limit === undefined && options?.cursor === undefined) {
      return { expressions: all, total, nextCursor: null }
    }
    const limit = Math.min(200, Math.max(1, Math.floor(options.limit ?? 50)))
    const cursor = options.cursor
    const filtered = cursor ? all.filter((item) => item.id > cursor) : all
    const page = filtered.slice(0, limit)
    const hasMore = filtered.length > page.length
    const nextCursor = hasMore && page.length > 0 ? page.at(-1)!.id : null
    return { expressions: page, total, nextCursor }
  }

  /**
   * Computes canonical `borrow(packageBytes, entry, { pin })` expression records in memory
   * WITHOUT persisting them yet, so callers commit the release index first and never leave
   * dangling expression records pointing to an unpublished release.
   */
  async extractRelease(options: {
    packageBytes: Uint8Array<ArrayBuffer>
    manifest: string
    releaseId: string
    sequence: number
    repoName: string
    project: string
    branch: string
  }): Promise<StoredExpression[]> {
    const item = await unpack(options.packageBytes, options.manifest)
    const entryNames: string[] = []
    for (const path of item.files.keys()) {
      if (path.startsWith('content/') && path.endsWith('.pal')) {
        entryNames.push(path.slice('content/'.length, -'.pal'.length))
      }
    }

    const records: StoredExpression[] = []
    const now = new Date().toISOString()
    for (const entry of entryNames.toSorted()) {
      let part: Awaited<ReturnType<typeof borrow>>
      try {
        part = await borrow(options.packageBytes, entry, { pin: item.id })
      } catch (err) {
        process.stderr.write(
          `xpscapes-node: skipped non-borrowable entry ${options.repoName}/${entry}: ${err instanceof Error ? err.message : String(err)}\n`,
        )
        continue
      }
      if (typeof part.language !== 'number' || !Number.isInteger(part.language)) {
        continue
      }
      const files: Record<string, string> = {}
      for (const [path, body] of part.files) {
        files[path] = encodeBase64(body)
      }
      records.push({
        id: part.id,
        entry,
        language: part.language,
        manifest: item.id,
        release: options.releaseId,
        sequence: options.sequence,
        repo: options.repoName,
        project: options.project,
        branch: options.branch,
        context: [...part.context],
        signals: [...part.signals],
        files,
        indexedAt: now,
      })
    }
    return records
  }

  saveAll(records: readonly StoredExpression[]): void {
    for (const record of records) {
      this.repo.save(record)
    }
  }
}
