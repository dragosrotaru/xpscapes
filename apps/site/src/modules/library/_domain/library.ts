import {
  PKG_KINDS,
  isOpenSpdxLicense,
  parsePackageRef,
  validateHttpsUrl,
  type AttributionSource,
  type PackageAttribution,
  type PackageKind,
  type PackageReference,
  type PackageRuntime,
  type ReferenceKind,
} from '../../../../../../packages/protocol/src/modules/ecosystem/_domain/pkg.ts'
import { sanitizeNodeOrigin } from '../../explore/_domain/scape-route.ts'
import type { Venue } from '../../explore/_services/venues.ts'

export type LibraryKindFilter = 'all' | 'skill' | 'expression' | 'content' | 'plugin' | 'prompt'

export const LIBRARY_KIND_FILTERS: readonly { readonly id: LibraryKindFilter; readonly label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'skill', label: 'Skills' },
  { id: 'expression', label: 'Expressions' },
  { id: 'content', label: 'Content' },
  { id: 'plugin', label: 'Plugins' },
  { id: 'prompt', label: 'Prompts' },
] as const

const KIND_LABELS: Readonly<Record<PackageKind, string>> = {
  scape: 'Scape',
  plugin: 'Plugin',
  expression: 'Expression',
  content: 'Content',
  skill: 'Skill',
  prompt: 'Prompt',
}

const VALID_KINDS: ReadonlySet<string> = new Set(PKG_KINDS)
const VALID_FILTER_KINDS: ReadonlySet<string> = new Set(LIBRARY_KIND_FILTERS.map((f) => f.id))
const VALID_RUNTIMES: ReadonlySet<string> = new Set(['pal', 'ts', 'rust', 'wasm', 'markdown', 'data'])
const VALID_REFERENCE_KINDS: ReadonlySet<string> = new Set([
  'docs',
  'manual',
  'spec',
  'video',
  'repo',
  'article',
  'package',
])

export type LibraryPackageItem = {
  readonly id: string
  readonly name: string
  readonly kind: PackageKind
  readonly version: string
  readonly title: string
  readonly description: string
  readonly runtime?: PackageRuntime
  readonly license: string
  readonly isOpenLicense: boolean
  readonly attribution: PackageAttribution
  readonly authorId?: string
  readonly tags: readonly string[]
  readonly capabilities: readonly string[]
  readonly references: readonly PackageReference[]
  readonly venueId?: string
  readonly venueTitle?: string
  readonly channelAlias?: string
  readonly pkgId?: string
  readonly releaseId?: string
  readonly tree?: string
  readonly manifestDigest?: string
  readonly installRef: string
  readonly installCommand: string
  readonly sourceKind: 'venue' | 'node-package'
}

export function kindLabel(kind: PackageKind): string {
  return KIND_LABELS[kind] ?? 'Scape'
}

export function defaultRuntimeForKind(kind: PackageKind): PackageRuntime {
  switch (kind) {
    case 'skill':
      return 'markdown'
    case 'plugin':
      return 'ts'
    case 'content':
      return 'data'
    case 'prompt':
      return 'markdown'
    case 'expression':
    case 'scape':
      return 'pal'
  }
}

/**
 * Strictly validates external reference and source URLs using the protocol's `validateHttpsUrl`.
 * Rejects `http:`, `javascript:`, `data:`, `file:`, credentials, whitespace, control, and bidi chars.
 */
export function sanitizeReferenceUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  try {
    return validateHttpsUrl(raw.trim(), 'url')
  } catch {
    return undefined
  }
}

function safeText(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > maxLen) return undefined
  if (/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(trimmed)) return undefined
  return trimmed
}

function sanitizeSources(raw: unknown): AttributionSource[] {
  if (!Array.isArray(raw)) return []
  const out: AttributionSource[] = []
  for (const item of raw.slice(0, 32)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const s = item as Record<string, unknown>
    const label = safeText(s.label, 160)
    const license = safeText(s.license, 64)
    if (!label || !license) continue
    const author = safeText(s.author, 120)
    const hasUrl = s.url !== undefined && s.url !== null
    const url = hasUrl ? sanitizeReferenceUrl(s.url) : undefined
    if (hasUrl && !url) continue
    out.push({
      label,
      license,
      ...(author ? { author } : {}),
      ...(url ? { url } : {}),
    })
  }
  return out
}

function sanitizeReferences(raw: unknown): PackageReference[] {
  if (!Array.isArray(raw)) return []
  const out: PackageReference[] = []
  for (const item of raw.slice(0, 32)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const r = item as Record<string, unknown>
    const kind = typeof r.kind === 'string' && VALID_REFERENCE_KINDS.has(r.kind) ? (r.kind as ReferenceKind) : null
    const title = safeText(r.title, 160)
    if (!kind || !title) continue
    const publisher = safeText(r.publisher, 120)
    const notes = safeText(r.notes, 400)
    if (kind === 'package') {
      const ref = safeText(r.ref, 160)
      if (!ref) continue
      out.push({
        kind,
        title,
        ref,
        ...(publisher ? { publisher } : {}),
        ...(notes ? { notes } : {}),
      })
    } else {
      const url = sanitizeReferenceUrl(r.url)
      if (!url) continue
      out.push({
        kind,
        title,
        url,
        ...(publisher ? { publisher } : {}),
        ...(notes ? { notes } : {}),
      })
    }
  }
  return out
}

function sanitizeStringList(raw: unknown, max: number, maxLen: number): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of raw) {
    const val = safeText(entry, maxLen)
    if (!val || seen.has(val)) continue
    seen.add(val)
    out.push(val)
    if (out.length >= max) break
  }
  return out
}

export function buildInstallRef(input: {
  readonly pkgId?: string
  readonly authorId?: string
  readonly channelAlias?: string
  readonly name: string
}): string {
  if (input.channelAlias) {
    const candidate = `@${input.channelAlias}/${input.name}`
    try {
      parsePackageRef(candidate)
      return candidate
    } catch {
      // fall through
    }
  }
  if (input.authorId) {
    const candidate = `${input.authorId}/${input.name}`
    try {
      parsePackageRef(candidate)
      return candidate
    } catch {
      // fall through
    }
  }
  if (input.pkgId) {
    try {
      parsePackageRef(input.pkgId)
      return input.pkgId
    } catch {
      // fall through
    }
  }
  return input.name
}

export function buildInstallCommand(installRef: string): string {
  return `xpscapes pkg add ${installRef}`
}

export function shortKeyId(value?: string): string {
  if (!value) return '—'
  if (value.length > 22) return `${value.slice(0, 15)}…${value.slice(-4)}`
  return value
}

export function sanitizeNodePackageRecord(raw: unknown): LibraryPackageItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const manifestObj =
    obj.manifest && typeof obj.manifest === 'object' && !Array.isArray(obj.manifest)
      ? (obj.manifest as Record<string, unknown>)
      : obj.record &&
          typeof obj.record === 'object' &&
          !Array.isArray(obj.record) &&
          (obj.record as Record<string, unknown>).manifest &&
          typeof (obj.record as Record<string, unknown>).manifest === 'object'
        ? ((obj.record as Record<string, unknown>).manifest as Record<string, unknown>)
        : obj

  const recordObj =
    obj.record && typeof obj.record === 'object' && !Array.isArray(obj.record)
      ? (obj.record as Record<string, unknown>)
      : obj

  const name = safeText(manifestObj.name ?? obj.name ?? obj.slug, 64)
  const rawKind = manifestObj.kind ?? obj.kind
  if (!name || typeof rawKind !== 'string' || !VALID_KINDS.has(rawKind)) return null
  const kind = rawKind as PackageKind

  const version = safeText(manifestObj.version ?? obj.version, 64) ?? '0.1.0'
  const title = safeText(manifestObj.title ?? obj.title, 120) ?? name
  const description = safeText(manifestObj.description ?? obj.description, 512) ?? ''
  const rawRuntime = manifestObj.runtime ?? obj.runtime
  const runtime =
    typeof rawRuntime === 'string' && VALID_RUNTIMES.has(rawRuntime)
      ? (rawRuntime as PackageRuntime)
      : defaultRuntimeForKind(kind)
  const license = safeText(manifestObj.license ?? obj.license, 64) ?? 'Unlicensed'

  const authorId = safeText(recordObj.author ?? obj.author, 80)
  const rawAttr =
    manifestObj.attribution && typeof manifestObj.attribution === 'object' && !Array.isArray(manifestObj.attribution)
      ? (manifestObj.attribution as Record<string, unknown>)
      : null
  const authorName =
    safeText(rawAttr?.author, 120) ?? (authorId ? shortKeyId(authorId) : undefined) ?? 'Independent Creator'
  const person = safeText(rawAttr?.person, 80) ?? (authorId?.startsWith('keylog1:') ? authorId : undefined)
  const sources = sanitizeSources(rawAttr?.sources)
  const attribution: PackageAttribution = {
    author: authorName,
    ...(person ? { person } : {}),
    ...(sources.length > 0 ? { sources } : {}),
  }

  const pkgId = safeText(obj.package ?? recordObj.package, 80)
  const releaseId = safeText(obj.id ?? obj.release, 80)
  const tree = safeText(recordObj.tree ?? obj.tree, 80)
  const manifestDigest = safeText(obj.manifestDigest, 80)
  const installRef = buildInstallRef({ pkgId, authorId: person ?? authorId, name })

  return {
    id: pkgId ?? releaseId ?? `${name}@${version}`,
    name,
    kind,
    version,
    title,
    description,
    runtime,
    license,
    isOpenLicense: isOpenSpdxLicense(license),
    attribution,
    ...(person || authorId ? { authorId: person ?? authorId } : {}),
    tags: sanitizeStringList(manifestObj.tags ?? obj.tags, 16, 32),
    capabilities: sanitizeStringList(manifestObj.capabilities ?? obj.capabilities, 32, 96),
    references: sanitizeReferences(manifestObj.references ?? obj.references),
    ...(pkgId ? { pkgId } : {}),
    ...(releaseId ? { releaseId } : {}),
    ...(tree ? { tree } : {}),
    ...(manifestDigest ? { manifestDigest } : {}),
    installRef,
    installCommand: buildInstallCommand(installRef),
    sourceKind: 'node-package',
  }
}

export function venueItemsToLibraryPackages(venues: readonly Venue[]): LibraryPackageItem[] {
  const items: LibraryPackageItem[] = []
  for (const venue of venues) {
    for (const item of venue.items) {
      const kind: PackageKind = item.kind ?? 'scape'
      if (kind === 'scape') continue
      const name =
        (item.slug ??
          item.project
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, '-')
            .replace(/^-+|-+$/g, '')) ||
        'package'
      const version = item.version ?? '1.0.0'
      const license = item.license ?? 'Unlicensed'
      const installRef = buildInstallRef({ authorId: item.author, name })
      items.push({
        id: `${venue.id}:${item.release}`,
        name,
        kind,
        version,
        title: item.title ?? item.project,
        description: item.note ?? '',
        runtime: defaultRuntimeForKind(kind),
        license,
        isOpenLicense: isOpenSpdxLicense(license),
        attribution: {
          author: shortKeyId(item.author),
          person: item.author,
        },
        authorId: item.author,
        tags: item.tags ? [...item.tags] : item.topic ? [item.topic.toLowerCase()] : [],
        capabilities: [],
        references: [],
        venueId: venue.id,
        venueTitle: venue.title,
        releaseId: item.release,
        manifestDigest: item.manifest,
        installRef,
        installCommand: buildInstallCommand(installRef),
        sourceKind: 'venue',
      })
    }
  }
  return items
}

/**
 * Merges Venue-distributed items with full `/api/v1/packages` manifests from the same subscribed node.
 * Keeps Venue provenance (`venueId`, `venueTitle`) while enriching with full attribution & references.
 */
export function mergeLibraryPackages(
  venuePackages: readonly LibraryPackageItem[],
  nodePackages: readonly LibraryPackageItem[],
): LibraryPackageItem[] {
  const byKey = new Map<string, LibraryPackageItem>()

  const keyFor = (item: LibraryPackageItem) =>
    item.releaseId ?? item.pkgId ?? `${item.authorId ?? ''}:${item.name}:${item.version}`

  for (const vp of venuePackages) {
    byKey.set(keyFor(vp), vp)
  }

  for (const np of nodePackages) {
    if (np.kind === 'scape') continue
    const key = keyFor(np)
    const matchByKey = byKey.get(key)
    const matchBySlug =
      matchByKey ??
      [...byKey.values()].find(
        (existing) => existing.name === np.name && (!existing.authorId || existing.authorId === np.authorId),
      )

    if (matchBySlug) {
      const existingKey = keyFor(matchBySlug)
      byKey.set(existingKey, {
        ...np,
        venueId: matchBySlug.venueId,
        venueTitle: matchBySlug.venueTitle,
        channelAlias: matchBySlug.channelAlias,
        description: np.description || matchBySlug.description,
        tags: np.tags.length > 0 ? np.tags : matchBySlug.tags,
      })
    } else {
      byKey.set(key, np)
    }
  }

  return [...byKey.values()].toSorted((a, b) => a.title.localeCompare(b.title))
}

export function filterLibraryPackages(
  items: readonly LibraryPackageItem[],
  filter: {
    readonly kind?: LibraryKindFilter
    readonly query?: string
    readonly venueId?: string | null
  },
): LibraryPackageItem[] {
  const kind = filter.kind ?? 'all'
  const needle = (filter.query ?? '').trim().toLowerCase()
  const venueId = filter.venueId ?? null

  return items.filter((item) => {
    if (kind !== 'all' && item.kind !== kind) return false
    if (venueId && item.venueId !== venueId) return false
    if (!needle) return true
    const haystack = [
      item.title,
      item.name,
      item.description,
      item.license,
      item.attribution.author,
      item.venueTitle ?? '',
      ...item.tags,
      ...item.capabilities,
    ]
      .join(' ')
      .toLowerCase()
    return haystack.includes(needle)
  })
}

export type ParsedLibraryQuery = {
  readonly query: string
  readonly kind: LibraryKindFilter
  readonly node: ReturnType<typeof sanitizeNodeOrigin>
}

export function parseLibraryQueryParams(search: string): ParsedLibraryQuery {
  const params = new URLSearchParams(search)
  const rawQ = params.get('q') ?? ''
  const query = rawQ
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, '')
    .trim()
    .slice(0, 120)
  const rawKind = (params.get('kind') ?? 'all').trim().toLowerCase()
  const kind: LibraryKindFilter = VALID_FILTER_KINDS.has(rawKind) ? (rawKind as LibraryKindFilter) : 'all'
  const node = sanitizeNodeOrigin(params.get('node'))
  return { query, kind, node }
}

export function libraryHref(options: {
  readonly query?: string
  readonly kind?: PackageKind | LibraryKindFilter
  readonly origin?: string | null
}): string {
  const params = new URLSearchParams()
  if (options.query?.trim()) params.set('q', options.query.trim().slice(0, 120))
  if (options.kind && options.kind !== 'all' && options.kind !== 'scape' && VALID_FILTER_KINDS.has(options.kind)) {
    params.set('kind', options.kind)
  }
  const sanitized = sanitizeNodeOrigin(options.origin)
  if (sanitized.status === 'valid' && !sanitized.isOfficial) {
    params.set('node', sanitized.origin)
  }
  const qs = params.toString()
  return qs ? `/library?${qs}` : '/library'
}
