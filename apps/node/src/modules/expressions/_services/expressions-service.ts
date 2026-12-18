import { unpack } from '@xpscapes/scape-core/package'
import { borrow } from '@xpscapes/scape-core/reuse'
import { EXTENSION, FILE_TYPES } from '@xpscapes/scape-core/scape/media'
import type { ReleasesRepo } from '../../releases/_repo/releases-repo.ts'
import { encodeBase64 } from '../../../lib/http.ts'
import {
  parseClosureId,
  type ExpressionsRepo,
  type StoredExpression,
  type StoredExpressionSource,
} from '../_repo/expressions-repo.ts'

export class ExpressionsService {
  private readonly repo: ExpressionsRepo

  private readonly releases: ReleasesRepo

  constructor(repo: ExpressionsRepo, releases: ReleasesRepo) {
    this.repo = repo
    this.releases = releases
  }

  // Hide a rewound source without removing the same part from another publisher or the standalone part store.
  // A fresh cache for each request avoids reading one repository's index for every expression it published.
  private visible(items: StoredExpression[], filter?: { repo?: string; entry?: string }) {
    const byRepo = new Map<string, Set<string>>()
    const visible: StoredExpression[] = []
    for (const item of items) {
      const sources = item.sources.filter((source) => {
        let hidden = byRepo.get(source.repo)
        if (!hidden) {
          const index = this.releases.getIndex(source.repo)
          hidden = new Set(index.rewound?.map((release) => release.id))
          if (hidden.size) for (const active of index.releases) hidden.delete(active.id)
          byRepo.set(source.repo, hidden)
        }
        return !hidden.has(source.release)
      })
      if (
        sources.some((s) => (!filter?.repo || filter.repo === s.repo) && (!filter?.entry || filter.entry === s.entry))
      )
        visible.push({ ...item, sources })
    }
    return visible
  }

  get(id: string): StoredExpression | null {
    const item = this.repo.get(id)
    return item ? (this.visible([item])[0] ?? null) : null
  }

  list(filter?: { repo?: string; entry?: string }): StoredExpression[] {
    return this.visible(this.repo.list(filter), filter)
  }

  listPage(options?: { repo?: string; entry?: string; limit?: number; cursor?: string }): {
    readonly expressions: StoredExpression[]
    readonly total: number
    readonly nextCursor: string | null
  } {
    const all = this.list({
      repo: options?.repo,
      entry: options?.entry,
    })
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
   * Computes canonical `borrow(packageBytes, entry, { pin })` `closure2:` records in memory WITHOUT persisting yet,
   * requiring strict lowercase `.pal` for expressions and exact lowercase `FILE_TYPES` extensions for standalone media under `content/`.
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
    const entries = new Map<string, 'expression' | 'media'>()
    for (const path of item.files.keys()) {
      if (!path.startsWith('content/')) continue
      const dot = path.lastIndexOf('.')
      if (dot <= 'content/'.length) continue
      const entry = path.slice('content/'.length, dot)
      const ext = path.slice(dot)
      let kind: 'expression' | 'media'
      if (ext === EXTENSION) {
        kind = 'expression'
      } else if (Object.hasOwn(FILE_TYPES, ext)) {
        kind = 'media'
      } else {
        continue
      }
      if (!entries.has(entry) || kind === 'expression') {
        entries.set(entry, kind)
      }
    }

    const records: StoredExpression[] = []
    const now = new Date().toISOString()
    for (const [entry, kind] of [...entries.entries()].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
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
      parseClosureId(part.id)
      const files: Record<string, string> = {}
      for (const [path, body] of part.files) {
        files[path] = encodeBase64(body)
      }
      const source: StoredExpressionSource = {
        repo: options.repoName,
        release: options.releaseId,
        sequence: options.sequence,
        manifest: item.id,
        project: options.project,
        branch: options.branch,
        entry,
        indexedAt: now,
      }
      records.push({
        id: part.id,
        kind,
        language: part.language,
        context: [...part.context],
        signals: [...part.signals],
        files,
        sources: [source],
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
