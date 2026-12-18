import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { CLOSURE_ID, closureVersion, type ClosureVersion } from '@xpscapes/scape-core/closure'
import { ensureDir, readJsonOrNull, safeJoin, writeJsonAtomic } from '../../../lib/atomic-fs.ts'
import { HttpError } from '../../../lib/http.ts'

export const CLOSURE_ID_RE = CLOSURE_ID
export type { ClosureVersion }
export type ClosureFilter = '1' | '2' | 'all'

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
  readonly id: string
  readonly closureVersion: ClosureVersion
  readonly ids?: {
    readonly 1?: string
    readonly 2?: string
  }
  readonly kind?: 'expression' | 'media'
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
  readonly sources?: readonly StoredExpressionSource[]
}

export function parseClosureId(id: string): { prefix: 'closure1' | 'closure2'; version: ClosureVersion; hex: string } {
  const version = closureVersion(id)
  if (version === undefined) {
    throw new HttpError(400, 'Expression ID must be formatted as closure1:<64 hex> or closure2:<64 hex>.')
  }
  const prefix = version === 2 ? 'closure2' : 'closure1'
  return {
    prefix,
    version,
    hex: id.slice(`${prefix}:`.length),
  }
}

export function closureHexOf(id: string): string {
  return parseClosureId(id).hex
}

function primarySourceOf(expr: StoredExpression): StoredExpressionSource {
  return {
    repo: expr.repo,
    release: expr.release,
    sequence: expr.sequence,
    manifest: expr.manifest,
    project: expr.project,
    branch: expr.branch,
    entry: expr.entry,
    indexedAt: expr.indexedAt,
  }
}

function sourceKey(s: StoredExpressionSource): string {
  return `${s.repo}|${s.release}|${s.manifest}|${s.entry}`
}

function normalizeLoaded(raw: StoredExpression): StoredExpression {
  const parsed = parseClosureId(raw.id)
  const sources = Array.isArray(raw.sources) && raw.sources.length > 0 ? raw.sources : [primarySourceOf(raw)]
  return {
    ...raw,
    closureVersion: raw.closureVersion ?? parsed.version,
    ids: raw.ids ?? { [parsed.version]: raw.id },
    kind: raw.kind ?? 'expression',
    sources,
  }
}

export class ExpressionsRepo {
  readonly dir: string
  readonly v1Dir: string
  readonly v2Dir: string

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'expressions')
    this.v1Dir = join(this.dir, 'closure1')
    this.v2Dir = join(this.dir, 'closure2')
    ensureDir(this.dir)
    ensureDir(this.v1Dir)
    ensureDir(this.v2Dir)
  }

  private pathFor(id: string): string {
    const parsed = parseClosureId(id)
    return safeJoin(parsed.version === 2 ? this.v2Dir : this.v1Dir, `${parsed.hex}.json`)
  }

  private legacyV1PathFor(hex: string): string {
    return safeJoin(this.dir, `${hex}.json`)
  }

  get(id: string): StoredExpression | null {
    const parsed = parseClosureId(id)
    const modern = readJsonOrNull<StoredExpression>(this.pathFor(id))
    if (modern) return normalizeLoaded(modern)
    if (parsed.version === 1) {
      const legacy = readJsonOrNull<StoredExpression>(this.legacyV1PathFor(parsed.hex))
      if (legacy) return normalizeLoaded(legacy)
    }
    return null
  }

  /**
   * Saves a part record while keeping part identity separate from publisher sources:
   * - The FIRST publisher's top-level fields (`repo`, `release`, `manifest`, `entry`, etc.) are NEVER overwritten.
   * - Subsequent repositories or releases publishing the same part append deduplicated entries to `sources[]`.
   */
  save(incoming: StoredExpression): StoredExpression {
    const normalized = normalizeLoaded(incoming)
    const existing = this.get(normalized.id)
    if (!existing) {
      writeJsonAtomic(this.pathFor(normalized.id), normalized)
      return normalized
    }

    const mergedSources = [...(existing.sources ?? [primarySourceOf(existing)])]
    const seen = new Set(mergedSources.map(sourceKey))
    for (const s of normalized.sources ?? [primarySourceOf(normalized)]) {
      const key = sourceKey(s)
      if (!seen.has(key)) {
        seen.add(key)
        mergedSources.push(s)
      }
    }

    const merged: StoredExpression = {
      ...existing,
      ids: {
        ...existing.ids,
        ...normalized.ids,
      },
      sources: mergedSources,
    }
    writeJsonAtomic(this.pathFor(merged.id), merged)
    return merged
  }

  private readDirRecords(dir: string, into: Map<string, StoredExpression>): void {
    if (!existsSync(dir)) return
    for (const file of readdirSync(dir)) {
      if (!/^[0-9a-f]{64}\.json$/.test(file)) continue
      const parsed = readJsonOrNull<StoredExpression>(safeJoin(dir, file))
      if (!parsed || typeof parsed.id !== 'string') continue
      try {
        const normalized = normalizeLoaded(parsed)
        if (!into.has(normalized.id)) into.set(normalized.id, normalized)
      } catch {
        // Ignore malformed files
      }
    }
  }

  list(filter?: { closure?: ClosureFilter; repo?: string; entry?: string }): StoredExpression[] {
    const closure = filter?.closure ?? '1'
    const byId = new Map<string, StoredExpression>()
    if (closure === '1' || closure === 'all') {
      this.readDirRecords(this.v1Dir, byId)
      this.readDirRecords(this.dir, byId)
    }
    if (closure === '2' || closure === 'all') {
      this.readDirRecords(this.v2Dir, byId)
    }

    const items: StoredExpression[] = []
    for (const item of byId.values()) {
      if (closure === '1' && item.closureVersion !== 1) continue
      if (closure === '2' && item.closureVersion !== 2) continue
      if (filter?.repo) {
        const matchesRepo = item.repo === filter.repo || (item.sources ?? []).some((s) => s.repo === filter.repo)
        if (!matchesRepo) continue
      }
      if (filter?.entry) {
        const matchesEntry = item.entry === filter.entry || (item.sources ?? []).some((s) => s.entry === filter.entry)
        if (!matchesEntry) continue
      }
      items.push(item)
    }
    return items.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  }
}
