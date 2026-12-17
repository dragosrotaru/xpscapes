import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { ensureDir, readJsonOrNull, safeJoin, writeJsonAtomic } from '../../../lib/atomic-fs.ts'
import { HttpError } from '../../../lib/http.ts'

export const CLOSURE_ID_RE = /^closure1:[0-9a-f]{64}$/

export type StoredExpression = {
  readonly id: string
  readonly entry: string
  readonly language: number
  readonly manifest: string
  readonly release: string
  readonly sequence: number
  readonly repo: string
  readonly project: string
  readonly branch: string
  readonly context: readonly string[]
  readonly signals: readonly string[]
  readonly files: Readonly<Record<string, string>>
  readonly indexedAt: string
}

export function closureHexOf(id: string): string {
  if (!CLOSURE_ID_RE.test(id)) {
    throw new HttpError(400, 'Expression ID must be formatted as closure1:<64 lowercase hex>.')
  }
  return id.slice('closure1:'.length)
}

export class ExpressionsRepo {
  readonly dir: string

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'expressions')
    ensureDir(this.dir)
  }

  private pathFor(id: string): string {
    return safeJoin(this.dir, `${closureHexOf(id)}.json`)
  }

  get(id: string): StoredExpression | null {
    return readJsonOrNull<StoredExpression>(this.pathFor(id))
  }

  save(expr: StoredExpression): void {
    writeJsonAtomic(this.pathFor(expr.id), expr)
  }

  list(filter?: { repo?: string; entry?: string }): StoredExpression[] {
    if (!existsSync(this.dir)) return []
    const items: StoredExpression[] = []
    for (const file of readdirSync(this.dir)) {
      if (!/^[0-9a-f]{64}\.json$/.test(file)) continue
      const parsed = readJsonOrNull<StoredExpression>(safeJoin(this.dir, file))
      if (!parsed) continue
      if (filter?.repo && parsed.repo !== filter.repo) continue
      if (filter?.entry && parsed.entry !== filter.entry) continue
      items.push(parsed)
    }
    return items.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  }
}
