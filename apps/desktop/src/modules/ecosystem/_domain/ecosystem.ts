import {
  PKG_KINDS,
  PKG_RUNTIMES,
  PKG_TAG_RE,
  REFERENCE_KINDS,
  isOpenSpdxLicense,
  isSafeMultilineText,
  isSafeSingleLineText,
  parsePackageRef,
  validateHttpsUrl,
  type AttributionSource,
  type PackageAttribution,
  type PackageKind,
  type PackageManifest,
  type PackageReference,
  type PackageRuntime,
  type ReferenceKind,
} from '@xpscapes/protocol/pkg'
import {
  MAX_PROMPT_PACKAGES,
  MAX_PROMPT_SKILLS,
  MAX_PROMPT_TAGS,
  MAX_PROMPT_TEXT_LEN,
  PROMPT_VISIBILITIES,
  type PromptVisibility,
} from '@xpscapes/protocol/prompt'
import type { AttributionRollup } from '@xpscapes/scape-core/ecosystem/attribution'
import type { ActiveNodeTarget } from '../../local-node/_domain/node-mode.ts'
import type { HydratedVenue } from '../../local-node/_services/local-node-controller.ts'

export const MAX_LOCAL_PROMPTS = 200
export const MAX_LOCAL_PROMPTS_BYTES = 512 * 1024
export const LOCAL_PROMPT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

const PKG_KIND_SET: ReadonlySet<string> = new Set(PKG_KINDS)
const PKG_RUNTIME_SET: ReadonlySet<string> = new Set(PKG_RUNTIMES)
const REF_KIND_SET: ReadonlySet<string> = new Set(REFERENCE_KINDS)
const VISIBILITY_SET: ReadonlySet<string> = new Set(PROMPT_VISIBILITIES)
const SAFE_SKILL_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/

export type DesktopLibraryPackage = {
  readonly id: string
  readonly name: string
  readonly kind: PackageKind
  readonly version: string
  readonly title: string
  readonly description: string
  readonly runtime: PackageRuntime
  readonly license: string
  readonly isOpenLicense: boolean
  readonly attribution: PackageAttribution
  readonly authorId: string | null
  readonly tags: readonly string[]
  readonly capabilities: readonly string[]
  readonly references: readonly PackageReference[]
  readonly venueId: string | null
  readonly venueTitle: string | null
  readonly pkgId: string | null
  readonly releaseId: string | null
  readonly tree: string | null
  readonly manifestDigest: string | null
  readonly installRef: string
  readonly installCommand: string
  readonly installed: boolean
  readonly source: 'installed' | 'venue' | 'node-package'
}

export type DesktopLibrarySnapshot = {
  readonly reachable: boolean
  readonly mode: ActiveNodeTarget['mode']
  readonly label: string
  readonly activeNodeUrl: string | null
  readonly activeFolderPath: string | null
  readonly localManifest: PackageManifest | null
  readonly installed: readonly DesktopLibraryPackage[]
  readonly available: readonly DesktopLibraryPackage[]
  readonly attributions: AttributionRollup
  readonly venues: readonly { readonly id: string | null; readonly title: string; readonly count: number }[]
  readonly fetchedAt: string
  readonly note?: string
}

export type DesktopPromptEntry = {
  readonly id: string
  readonly title: string | null
  readonly text: string
  readonly tags: readonly string[]
  readonly skills: readonly string[]
  readonly packages: readonly string[]
  readonly visibility: PromptVisibility
  readonly authorLabel: string
  readonly authorId: string | null
  readonly channelTitle: string | null
  readonly attachment: {
    readonly slug: string | null
    readonly title: string | null
    readonly release: string | null
    readonly manifest: string | null
  } | null
  readonly createdAt: string
  readonly source: 'local' | 'venue' | 'node'
}

export type DesktopPromptTryHandoff = {
  readonly id: string | null
  readonly title: string | null
  readonly text: string
  readonly skills: readonly string[]
  readonly packages: readonly string[]
  readonly stagedAt: string
}

export type DesktopPromptsSnapshot = {
  readonly reachable: boolean
  readonly mode: ActiveNodeTarget['mode']
  readonly label: string
  readonly activeNodeUrl: string | null
  readonly local: readonly DesktopPromptEntry[]
  readonly channel: readonly DesktopPromptEntry[]
  readonly activeTry: DesktopPromptTryHandoff | null
  readonly fetchedAt: string
  readonly note?: string
}

export type ValidatedLocalPromptDraft = {
  readonly title: string | null
  readonly text: string
  readonly tags: readonly string[]
  readonly skills: readonly string[]
  readonly packages: readonly string[]
  readonly visibility: PromptVisibility
}

function safeSingleLine(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().normalize('NFC')
  if (!trimmed || trimmed.length > maxLen || !isSafeSingleLineText(trimmed)) return null
  return trimmed
}

function safeMultiline(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== 'string') return null
  const normalized = raw.replace(/\r\n?/g, '\n').trim().normalize('NFC')
  if (!normalized || normalized.length > maxLen || !isSafeMultilineText(normalized)) return null
  return normalized
}

export function sanitizeHttpsUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  try {
    return validateHttpsUrl(raw.trim(), 'url')
  } catch {
    return undefined
  }
}

export function defaultRuntimeForKind(kind: PackageKind): PackageRuntime {
  switch (kind) {
    case 'skill':
    case 'prompt':
      return 'markdown'
    case 'plugin':
      return 'ts'
    case 'content':
      return 'data'
    case 'expression':
    case 'scape':
      return 'pal'
  }
}

function shortId(value: string): string {
  return value.length > 22 ? `${value.slice(0, 15)}…${value.slice(-4)}` : value
}

function sanitizeSources(raw: unknown): AttributionSource[] {
  if (!Array.isArray(raw)) return []
  const out: AttributionSource[] = []
  for (const item of raw.slice(0, 32)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const obj = item as Record<string, unknown>
    const label = safeSingleLine(obj.label, 160)
    const license = safeSingleLine(obj.license, 64)
    if (!label || !license) continue
    const author = safeSingleLine(obj.author, 120)
    const hasUrl = obj.url !== undefined && obj.url !== null
    const url = hasUrl ? sanitizeHttpsUrl(obj.url) : undefined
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
    const obj = item as Record<string, unknown>
    const kind = typeof obj.kind === 'string' && REF_KIND_SET.has(obj.kind) ? (obj.kind as ReferenceKind) : null
    const title = safeSingleLine(obj.title, 160)
    if (!kind || !title) continue
    const publisher = safeSingleLine(obj.publisher, 120)
    const notes = safeSingleLine(obj.notes, 400)
    if (kind === 'package') {
      const ref = safeSingleLine(obj.ref, 160)
      if (!ref) continue
      out.push({
        kind,
        title,
        ref,
        ...(publisher ? { publisher } : {}),
        ...(notes ? { notes } : {}),
      })
    } else {
      const url = sanitizeHttpsUrl(obj.url)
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

function sanitizeStringArray(raw: unknown, max: number, maxLen: number): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of raw) {
    const clean = safeSingleLine(entry, maxLen)
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= max) break
  }
  return out
}

export function buildInstallRef(input: {
  readonly pkgId?: string | null
  readonly authorId?: string | null
  readonly channel?: string | null
  readonly name: string
}): string {
  if (input.channel) {
    const candidate = `@${input.channel}/${input.name}`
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

export function sanitizeRemotePackage(raw: unknown): DesktopLibraryPackage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const recordObj =
    obj.record && typeof obj.record === 'object' && !Array.isArray(obj.record)
      ? (obj.record as Record<string, unknown>)
      : obj
  const manifestObj =
    obj.manifest && typeof obj.manifest === 'object' && !Array.isArray(obj.manifest)
      ? (obj.manifest as Record<string, unknown>)
      : recordObj.manifest && typeof recordObj.manifest === 'object' && !Array.isArray(recordObj.manifest)
        ? (recordObj.manifest as Record<string, unknown>)
        : obj

  const name = safeSingleLine(manifestObj.name ?? obj.name ?? obj.slug, 64)
  const rawKind = manifestObj.kind ?? obj.kind
  if (!name || typeof rawKind !== 'string' || !PKG_KIND_SET.has(rawKind)) return null
  const kind = rawKind as PackageKind

  const version = safeSingleLine(manifestObj.version ?? obj.version, 64) ?? '0.1.0'
  const title = safeSingleLine(manifestObj.title ?? obj.title, 120) ?? name
  const description = safeSingleLine(manifestObj.description ?? obj.description, 512) ?? ''
  const rawRuntime = manifestObj.runtime ?? obj.runtime
  const runtime: PackageRuntime =
    typeof rawRuntime === 'string' && PKG_RUNTIME_SET.has(rawRuntime)
      ? (rawRuntime as PackageRuntime)
      : defaultRuntimeForKind(kind)
  const license = safeSingleLine(manifestObj.license ?? obj.license, 64) ?? 'Unlicensed'

  const authorId = safeSingleLine(recordObj.author ?? obj.author, 80)
  const rawAttr =
    manifestObj.attribution && typeof manifestObj.attribution === 'object' && !Array.isArray(manifestObj.attribution)
      ? (manifestObj.attribution as Record<string, unknown>)
      : null
  const authorName =
    safeSingleLine(rawAttr?.author, 120) ?? (authorId ? shortId(authorId) : null) ?? 'Independent Creator'
  const person = safeSingleLine(rawAttr?.person, 80) ?? (authorId?.startsWith('keylog1:') ? authorId : null)
  const sources = sanitizeSources(rawAttr?.sources)
  const attribution: PackageAttribution = {
    author: authorName,
    ...(person ? { person } : {}),
    ...(sources.length > 0 ? { sources } : {}),
  }

  const pkgId = safeSingleLine(obj.package ?? recordObj.package, 80)
  const releaseId = safeSingleLine(obj.id ?? obj.release, 80)
  const tree = safeSingleLine(recordObj.tree ?? obj.tree, 80)
  const manifestDigest = safeSingleLine(obj.manifestDigest, 80)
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
    authorId: person ?? authorId,
    tags: sanitizeStringArray(manifestObj.tags ?? obj.tags, 16, 32),
    capabilities: sanitizeStringArray(manifestObj.capabilities ?? obj.capabilities, 32, 96),
    references: sanitizeReferences(manifestObj.references ?? obj.references),
    venueId: null,
    venueTitle: null,
    pkgId,
    releaseId,
    tree,
    manifestDigest,
    installRef,
    installCommand: `xpscapes pkg add ${installRef}`,
    installed: false,
    source: 'node-package',
  }
}

export function venuesToDesktopLibraryPackages(venues: readonly HydratedVenue[]): DesktopLibraryPackage[] {
  const out: DesktopLibraryPackage[] = []
  for (const venue of venues) {
    for (const item of venue.items) {
      if (item.kind === 'scape') continue
      const name =
        item.slug ??
        (item.project ?? item.title)
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, '-')
          .replace(/^-+|-+$/g, '') ??
        'package'
      const license = item.license ?? 'Unlicensed'
      const installRef = buildInstallRef({ authorId: item.author, name })
      out.push({
        id: `${venue.venue ?? venue.id ?? 'venue'}:${item.release ?? name}`,
        name,
        kind: item.kind,
        version: item.version ?? '1.0.0',
        title: item.title,
        description: item.note ?? '',
        runtime: defaultRuntimeForKind(item.kind),
        license,
        isOpenLicense: isOpenSpdxLicense(license),
        attribution: {
          author: item.author ? shortId(item.author) : 'Curated Creator',
          ...(item.author && item.author.startsWith('keylog1:') ? { person: item.author } : {}),
        },
        authorId: item.author,
        tags: item.tags.length > 0 ? item.tags : item.topic ? [item.topic.toLowerCase()] : [],
        capabilities: [],
        references: [],
        venueId: venue.venue ?? venue.id,
        venueTitle: venue.title,
        pkgId: null,
        releaseId: item.release,
        tree: null,
        manifestDigest: item.manifest,
        installRef,
        installCommand: `xpscapes pkg add ${installRef}`,
        installed: false,
        source: 'venue',
      })
    }
  }
  return out
}

export function mergeDesktopLibraryPackages(
  venuePackages: readonly DesktopLibraryPackage[],
  nodePackages: readonly DesktopLibraryPackage[],
  installedRefs: ReadonlySet<string>,
): DesktopLibraryPackage[] {
  const byKey = new Map<string, DesktopLibraryPackage>()
  const keyFor = (p: DesktopLibraryPackage) => p.releaseId ?? p.pkgId ?? `${p.authorId ?? ''}:${p.name}:${p.version}`

  for (const vp of venuePackages) {
    byKey.set(keyFor(vp), { ...vp, installed: installedRefs.has(vp.installRef) || installedRefs.has(vp.name) })
  }

  for (const np of nodePackages) {
    if (np.kind === 'scape') continue
    const key = keyFor(np)
    const match =
      byKey.get(key) ??
      [...byKey.values()].find((v) => v.name === np.name && (!v.authorId || v.authorId === np.authorId))
    const isInstalled = installedRefs.has(np.installRef) || installedRefs.has(np.name)
    if (match) {
      byKey.set(keyFor(match), {
        ...np,
        venueId: match.venueId,
        venueTitle: match.venueTitle,
        description: np.description || match.description,
        tags: np.tags.length > 0 ? np.tags : match.tags,
        installed: isInstalled,
      })
    } else {
      byKey.set(key, { ...np, installed: isInstalled })
    }
  }

  return [...byKey.values()].toSorted((a, b) => a.title.localeCompare(b.title))
}

function validateRefList(raw: unknown, field: string, max: number): string[] {
  if (raw === undefined || raw === null) return []
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : null
  if (!list) throw new Error(`${field} must be an array of package references.`)
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of list) {
    if (typeof item !== 'string') throw new Error(`${field} entries must be strings.`)
    const trimmed = item.trim().normalize('NFC')
    if (!trimmed) continue
    if (!isSafeSingleLineText(trimmed) || trimmed.length > 160) {
      throw new Error(`${field} contains an invalid reference.`)
    }
    try {
      parsePackageRef(trimmed)
    } catch {
      if (!SAFE_SKILL_SLUG_RE.test(trimmed)) {
        throw new Error(`Invalid package reference in ${field}: "${trimmed}".`)
      }
    }
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length > max) {
      throw new Error(`${field} must contain at most ${max} references.`)
    }
  }
  return out
}

function validateTags(raw: unknown): string[] {
  if (raw === undefined || raw === null) return []
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,\s]+/) : null
  if (!list) throw new Error('tags must be an array of lowercase tags.')
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of list) {
    if (typeof item !== 'string') throw new Error('Each tag must be a string.')
    const trimmed = item.trim().toLowerCase()
    if (!trimmed) continue
    if (!PKG_TAG_RE.test(trimmed)) {
      throw new Error(`Invalid tag "${trimmed}". Tags must match /^[a-z0-9][a-z0-9-]{0,31}$/.`)
    }
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length > MAX_PROMPT_TAGS) {
      throw new Error(`At most ${MAX_PROMPT_TAGS} tags are allowed.`)
    }
  }
  return out
}

/**
 * Strictly validates a local prompt draft using `@xpscapes/protocol/prompt` bounds & character safety rules.
 */
export function validateDesktopPromptInput(body: Record<string, unknown>): ValidatedLocalPromptDraft {
  if (typeof body.text !== 'string') {
    throw new Error('Provide prompt "text".')
  }
  const text = body.text.replace(/\r\n?/g, '\n').trim().normalize('NFC')
  if (!text) {
    throw new Error('Prompt text must not be empty.')
  }
  if (text.length > MAX_PROMPT_TEXT_LEN) {
    throw new Error(`Prompt text exceeds the ${MAX_PROMPT_TEXT_LEN}-character limit.`)
  }
  if (!isSafeMultilineText(text)) {
    throw new Error('Prompt text contains forbidden control or bidirectional formatting characters.')
  }

  let title: string | null = null
  if (body.title !== undefined && body.title !== null && body.title !== '') {
    if (typeof body.title !== 'string') throw new Error('Prompt title must be a string.')
    const t = body.title.trim().normalize('NFC')
    if (t.length > 120 || !isSafeSingleLineText(t)) {
      throw new Error('Prompt title must be 1..120 safe single-line characters.')
    }
    title = t
  }

  let visibility: PromptVisibility = 'private'
  if (body.visibility !== undefined && body.visibility !== null && body.visibility !== '') {
    if (typeof body.visibility !== 'string' || !VISIBILITY_SET.has(body.visibility)) {
      throw new Error('Prompt visibility must be "private", "circle", or "venue".')
    }
    visibility = body.visibility as PromptVisibility
  }

  const tags = validateTags(body.tags)
  const skills = validateRefList(body.skills, 'skills', MAX_PROMPT_SKILLS)
  const packages = validateRefList(body.packages, 'packages', MAX_PROMPT_PACKAGES)

  return { title, text, tags, skills, packages, visibility }
}

export function validateTryHandoffInput(body: Record<string, unknown>): DesktopPromptTryHandoff {
  const validated = validateDesktopPromptInput({
    title: body.title,
    text: body.text ?? body.prompt,
    skills: body.skills,
    packages: body.packages,
    visibility: 'private',
  })
  const id =
    typeof body.id === 'string' && body.id.trim().length > 0 && body.id.trim().length <= 128 ? body.id.trim() : null
  return {
    id,
    title: validated.title,
    text: validated.text,
    skills: validated.skills,
    packages: validated.packages,
    stagedAt: new Date().toISOString(),
  }
}

function sanitizeSkillRefList(raw: unknown, max: number): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of raw) {
    const clean = safeSingleLine(entry, 160)
    if (!clean || seen.has(clean)) continue
    try {
      parsePackageRef(clean)
    } catch {
      if (!SAFE_SKILL_SLUG_RE.test(clean)) continue
    }
    seen.add(clean)
    out.push(clean)
    if (out.length >= max) break
  }
  return out
}

export function sanitizeRemotePrompt(raw: unknown): DesktopPromptEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const record =
    obj.record && typeof obj.record === 'object' && !Array.isArray(obj.record)
      ? (obj.record as Record<string, unknown>)
      : obj

  const text = safeMultiline(record.text, MAX_PROMPT_TEXT_LEN)
  if (!text) return null
  const id = safeSingleLine(obj.prompt ?? obj.id ?? record.id, 96) ?? `node-${text.slice(0, 24)}`
  const title = safeSingleLine(record.title, 120)
  const authorId = safeSingleLine(record.author ?? obj.author, 80)
  const rawVis = record.visibility ?? obj.visibility
  const visibility: PromptVisibility =
    typeof rawVis === 'string' && VISIBILITY_SET.has(rawVis) ? (rawVis as PromptVisibility) : 'venue'
  const createdAt = safeSingleLine(record.issued ?? obj.issued ?? obj.createdAt, 64) ?? ''

  let attachment: DesktopPromptEntry['attachment'] = null
  if (record.attachment && typeof record.attachment === 'object' && !Array.isArray(record.attachment)) {
    const a = record.attachment as Record<string, unknown>
    const slug = safeSingleLine(a.slug, 64)
    const aTitle = safeSingleLine(a.title, 120)
    const release = safeSingleLine(a.release, 80)
    const manifest = safeSingleLine(a.manifest, 80)
    if (slug || release || manifest) {
      attachment = { slug, title: aTitle, release, manifest }
    }
  }

  return {
    id,
    title,
    text,
    tags: sanitizeStringArray(record.tags, MAX_PROMPT_TAGS, 32),
    skills: sanitizeSkillRefList(record.skills, MAX_PROMPT_SKILLS),
    packages: sanitizeSkillRefList(record.packages, MAX_PROMPT_PACKAGES),
    visibility,
    authorLabel: authorId ? shortId(authorId) : 'Channel Author',
    authorId,
    channelTitle: safeSingleLine(obj.channelTitle, 120),
    attachment,
    createdAt,
    source: 'node',
  }
}

export function venuesToDesktopPrompts(venues: readonly HydratedVenue[]): DesktopPromptEntry[] {
  const out: DesktopPromptEntry[] = []
  for (const venue of venues) {
    for (const item of venue.items) {
      if (item.kind !== 'prompt') continue
      const text = safeMultiline(item.note ?? item.title, MAX_PROMPT_TEXT_LEN)
      if (!text) continue
      out.push({
        id: `${venue.venue ?? venue.id ?? 'venue'}:${item.release ?? item.title}`,
        title: item.title,
        text,
        tags: item.tags.length > 0 ? item.tags : item.topic ? [item.topic.toLowerCase()] : [],
        skills: [],
        packages: [],
        visibility: 'venue',
        authorLabel: item.author ? shortId(item.author) : 'Curated Creator',
        authorId: item.author,
        channelTitle: venue.title,
        attachment: null,
        createdAt: '',
        source: 'venue',
      })
    }
  }
  return out
}
