import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { CLOSURE_ID } from '@xpscapes/scape-core/closure'
import { ensureDir, readJsonOrNull, safeJoin, writeJsonAtomic } from '../../../lib/atomic-fs.ts'
import { HttpError } from '../../../lib/http.ts'

export const CLOSURE_ID_RE = CLOSURE_ID

export type StoredExpressionSource = {
  readonly repo: string
  readonly release: string
  readonly sequence: number
  readonly manifest: string
  readonly project: string
  readonly branch: string
  readonly entry: string
  readonly indexedAt: string
}

export type StoredExpression = {
  readonly id: string // closure2:<64 hex>
  readonly kind: 'expression' | 'media'
  readonly language: number
  readonly context: readonly string[]
  readonly signals: readonly string[]
  readonly files: Readonly<Record<string, string>>
  readonly sources: readonly StoredExpressionSource[] // non-empty
}

export function parseClosureId(id: string): { hex: string } {
  if (!CLOSURE_ID.test(id)) throw new HttpError(400, 'Expression ID must be formatted as closure2:<64 hex>.')
  return { hex: id.slice('closure2:'.length) }
}

export function closureHexOf(id: string): string {
  return parseClosureId(id).hex
}

function sourceKey(s: StoredExpressionSource): string {
  return `${s.repo}|${s.release}|${s.manifest}|${s.entry}`
}

function validateExpression(raw: StoredExpression): StoredExpression {
  parseClosureId(raw.id)
  if (raw.kind !== 'expression' && raw.kind !== 'media') {
    throw new HttpError(400, 'Expression kind must be expression or media.')
  }
  if (!Array.isArray(raw.sources) || raw.sources.length === 0) {
    throw new HttpError(400, 'Expression record must include a non-empty sources array.')
  }
  return {
    id: raw.id,
    kind: raw.kind,
    language: raw.language,
    context: [...raw.context],
    signals: [...raw.signals],
    files: { ...raw.files },
    sources: [...raw.sources],
  }
}

export class ExpressionsRepo {
  readonly dir: string

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'expressions')
    ensureDir(this.dir)
  }

  private pathFor(id: string): string {
    const { hex } = parseClosureId(id)
    return safeJoin(this.dir, `${hex}.json`)
  }

  get(id: string): StoredExpression | null {
    const record = readJsonOrNull<StoredExpression>(this.pathFor(id))
    return record ? validateExpression(record) : null
  }

  /**
   * Saves a canonical `closure2:` part record while keeping part identity separate from publisher sources:
   * - Existing publisher entries in `sources[]` keep their order (`sources[0]` stays the first publisher).
   * - Subsequent repositories or releases publishing the same part append deduplicated entries to `sources[]`.
   */
  save(incoming: StoredExpression): StoredExpression {
    const valid = validateExpression(incoming)
    const existing = this.get(valid.id)
    if (!existing) {
      writeJsonAtomic(this.pathFor(valid.id), valid)
      return valid
    }

    const mergedSources = [...existing.sources]
    const seen = new Set(mergedSources.map(sourceKey))
    for (const s of valid.sources) {
      const key = sourceKey(s)
      if (!seen.has(key)) {
        seen.add(key)
        mergedSources.push(s)
      }
    }

    const merged: StoredExpression = {
      ...existing,
      sources: mergedSources,
    }
    writeJsonAtomic(this.pathFor(merged.id), merged)
    return merged
  }

  list(filter?: { repo?: string; entry?: string }): StoredExpression[] {
    if (!existsSync(this.dir)) return []
    const items: StoredExpression[] = []
    for (const file of readdirSync(this.dir)) {
      if (!/^[0-9a-f]{64}\.json$/.test(file)) continue
      const parsed = readJsonOrNull<StoredExpression>(safeJoin(this.dir, file))
      if (!parsed || typeof parsed.id !== 'string') continue
      let item: StoredExpression
      try {
        item = validateExpression(parsed)
      } catch {
        continue
      }
      if (filter?.repo && !item.sources.some((s) => s.repo === filter.repo)) continue
      if (filter?.entry && !item.sources.some((s) => s.entry === filter.entry)) continue
      items.push(item)
    }
    return items.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  }
}
