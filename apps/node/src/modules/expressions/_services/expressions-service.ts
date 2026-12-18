import { unpack } from '@xpscapes/scape-core/package'
import { borrow } from '@xpscapes/scape-core/reuse'
import { encodeBase64 } from '../../../lib/http.ts'
import {
  parseClosureId,
  type ClosureFilter,
  type ExpressionsRepo,
  type StoredExpression,
  type StoredExpressionSource,
} from '../_repo/expressions-repo.ts'

type BorrowWithIds = Awaited<ReturnType<typeof borrow>> & {
  readonly ids?: {
    readonly 1?: string
    readonly 2?: string
  }
}

export class ExpressionsService {
  private readonly repo: ExpressionsRepo

  constructor(repo: ExpressionsRepo) {
    this.repo = repo
  }

  get(id: string): StoredExpression | null {
    return this.repo.get(id)
  }

  list(filter?: { closure?: ClosureFilter; repo?: string; entry?: string }): StoredExpression[] {
    return this.repo.list(filter)
  }

  listPage(options?: { closure?: ClosureFilter; repo?: string; entry?: string; limit?: number; cursor?: string }): {
    readonly expressions: StoredExpression[]
    readonly total: number
    readonly nextCursor: string | null
  } {
    const all = this.repo.list({
      closure: options?.closure ?? '2',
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
   * Computes canonical `borrow(packageBytes, entry, { pin })` records in memory WITHOUT persisting yet,
   * supporting `.pal`, legacy uppercase `.PAL`, and explicit standalone media entries under `content/`.
   * Emits both `closure1:` and (when provided by scape-core Step 0) `closure2:` records cross-linked via `ids`.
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
      const ext = path.slice(dot).toLowerCase()
      const kind: 'expression' | 'media' = ext === '.pal' ? 'expression' : 'media'
      if (!entries.has(entry) || kind === 'expression') {
        entries.set(entry, kind)
      }
    }

    const records: StoredExpression[] = []
    const now = new Date().toISOString()
    for (const [entry, kind] of [...entries.entries()].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      let part: BorrowWithIds
      try {
        part = (await borrow(options.packageBytes, entry, { pin: item.id })) as BorrowWithIds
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

      const idMap: { 1?: string; 2?: string } = {}
      const primaryParsed = parseClosureId(part.id)
      idMap[primaryParsed.version] = part.id
      if (typeof part.ids?.[1] === 'string') idMap[1] = part.ids[1]
      if (typeof part.ids?.[2] === 'string') idMap[2] = part.ids[2]

      const emittedIds = new Set<string>()
      for (const candidateId of [idMap[1], idMap[2]]) {
        if (!candidateId || emittedIds.has(candidateId)) continue
        emittedIds.add(candidateId)
        const parsed = parseClosureId(candidateId)
        records.push({
          id: candidateId,
          closureVersion: parsed.version,
          ids: { ...idMap },
          kind,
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
          sources: [source],
        })
      }
    }
    return records
  }

  saveAll(records: readonly StoredExpression[]): void {
    for (const record of records) {
      this.repo.save(record)
    }
  }
}
