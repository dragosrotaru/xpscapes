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

  /**
   * Indexes every valid `.pal` entry in a verified `.scape` package using the canonical
   * `borrow(packageBytes, entry, { pin })` closure ID (`closure1:<sha256>`).
   */
  async indexRelease(options: {
    packageBytes: Uint8Array<ArrayBuffer>
    manifest: string
    releaseId: string
    sequence: number
    repoName: string
    project: string
    branch: string
  }): Promise<string[]> {
    const item = await unpack(options.packageBytes, options.manifest)
    const entryNames: string[] = []
    for (const path of item.files.keys()) {
      if (path.startsWith('content/') && path.endsWith('.pal')) {
        entryNames.push(path.slice('content/'.length, -'.pal'.length))
      }
    }

    const indexed: string[] = []
    const now = new Date().toISOString()
    for (const entry of entryNames.toSorted()) {
      try {
        const part = await borrow(options.packageBytes, entry, { pin: item.id })
        const files: Record<string, string> = {}
        for (const [path, body] of part.files) {
          files[path] = encodeBase64(body)
        }
        const stored: StoredExpression = {
          id: part.id,
          entry,
          language: part.language ?? 2,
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
        }
        this.repo.save(stored)
        indexed.push(part.id)
      } catch {
        // Entries with missing deps or faults are intentionally skipped; borrow() is the sole source of closure1 IDs.
      }
    }
    return indexed
  }
}
