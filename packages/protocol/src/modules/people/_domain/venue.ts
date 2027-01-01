import { decodeRecord } from '../../release/_domain/record.ts'
import { parseIsoMs } from '../../../lib/iso.ts'
import {
  PKG_KINDS,
  PKG_SLUG_RE,
  PKG_TAG_RE,
  SPDX_LICENSE_RE,
  parseSemver,
  type PackageKind,
} from '../../ecosystem/_domain/pkg.ts'

export const VENUE_NAMESPACE = 'xpscapes-venue@1'
export const VENUE_ID_RE = /^venue1:[0-9a-f]{64}$/
/** VEN-9: Hard 64 KiB cap checked strictly BEFORE signature verification. */
export const MAX_VENUE_RECORD_BYTES = 64 * 1024
export const MAX_VENUE_ITEMS = 64
export const MAX_VENUE_HISTORY = 128
/** VEN-3: Short 30-day max issue validity so curator removals propagate promptly. */
export const MAX_VENUE_SPAN_MS = 30 * 86_400_000
export const MAX_VENUE_CLOCK_SKEW_MS = 15 * 60 * 1000

const PERSON_ID_RE = /^keylog1:[0-9a-f]{64}$/
const NODE_KEY_RE = /^nodekey1:[0-9a-f]{64}$/
const STMT_ID_RE = /^stmt1:[0-9a-f]{64}$/
const MANIFEST_RE = /^sha256:[0-9a-f]{64}$/
const PKG_KIND_SET: ReadonlySet<string> = new Set(PKG_KINDS)
export const MAX_VENUE_ITEM_TAGS = 12

export type VenueItem = {
  readonly release: string
  readonly project: string
  readonly branch: string
  readonly manifest: string
  readonly author: string
  readonly title?: string
  readonly topic?: string
  readonly note?: string
  readonly hints?: readonly string[]
  readonly kind?: PackageKind
  readonly slug?: string
  readonly version?: string
  readonly license?: string
  readonly tags?: readonly string[]
}

/** Semantic artifact kind of a venue item; omitted items default to `'scape'` for backwards compatibility. */
export function venueItemKind(item: Pick<VenueItem, 'kind'>): PackageKind {
  return item.kind ?? 'scape'
}

export type VenueRecord = VenueBody & { readonly venue: string }

export type VenueBody = {
  readonly v: 1
  readonly kind: 'venue'
  readonly venue: string | null
  readonly sequence: number
  readonly previous: string | null
  readonly curator: string
  readonly title: string
  readonly description: string
  readonly maxPerAuthor: number
  readonly items: readonly VenueItem[]
  readonly issued: string
  readonly expires: string
}

export type SignedVenueStatement = {
  readonly recordBytesBase64: string
  readonly signer: {
    readonly key: string
    readonly keylog: string
    readonly signature: string
  }
}

function safeText(value: string) {
  return !/[\p{Cc}\p{Bidi_Control}]/u.test(value)
}

/** Accept a small clock difference on receipt. Only display issues inside their actual service window. */
export function venueStatus(record: Pick<VenueBody, 'issued' | 'expires'>, now: Date) {
  const at = now.getTime()
  const start = Date.parse(record.issued)
  const end = Date.parse(record.expires)
  if (!(at < end) || !(start < end)) return 'expired'
  return at < start ? 'scheduled' : 'active'
}
function parseVenueItem(raw: unknown): VenueItem {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Error('Each venue item must be an object.')
  }
  const it = raw as Record<string, unknown>
  const required = ['release', 'project', 'branch', 'manifest', 'author']
  const allowed = new Set([
    ...required,
    'title',
    'topic',
    'note',
    'hints',
    'kind',
    'slug',
    'version',
    'license',
    'tags',
  ])
  for (const k of Object.keys(it)) {
    if (!allowed.has(k)) throw Error(`Unexpected field in venue item: ${k}`)
  }
  for (const k of required) {
    if (!Object.hasOwn(it, k)) throw Error(`Missing field in venue item: ${k}`)
  }
  if (typeof it.release !== 'string' || !STMT_ID_RE.test(it.release)) {
    throw Error('venue item.release must be stmt1:<64 hex>.')
  }
  if (typeof it.project !== 'string' || !it.project.length || it.project.length > 256) {
    throw Error('Invalid venue item.project.')
  }
  if (typeof it.branch !== 'string' || !it.branch.length || it.branch.length > 256) {
    throw Error('Invalid venue item.branch.')
  }
  if (typeof it.manifest !== 'string' || !MANIFEST_RE.test(it.manifest)) {
    throw Error('venue item.manifest must be sha256:<64 hex>.')
  }
  if (typeof it.author !== 'string' || !PERSON_ID_RE.test(it.author)) {
    throw Error('venue item.author must be keylog1:<64 hex>.')
  }
  let title: string | undefined
  if (it.title !== undefined) {
    if (typeof it.title !== 'string' || !it.title.trim() || it.title.length > 120) {
      throw Error('venue item.title must be 1..120 characters.')
    }
    title = it.title.trim()
  }
  let topic: string | undefined
  if (it.topic !== undefined) {
    if (typeof it.topic !== 'string' || !it.topic.trim() || it.topic.length > 64) {
      throw Error('venue item.topic must be 1..64 characters.')
    }
    topic = it.topic.trim()
  }
  let note: string | undefined
  if (it.note !== undefined) {
    if (typeof it.note !== 'string' || it.note.length > 280) {
      throw Error('venue item.note must be at most 280 characters.')
    }
    note = it.note
  }
  let hints: string[] | undefined
  if (it.hints !== undefined) {
    // VEN-8: Hints MUST be closed `nodekey1:` IDs from the signed registry — NEVER arbitrary URLs (blocks tracking & SSRF)!
    if (!Array.isArray(it.hints) || it.hints.length > 4) {
      throw Error('venue item.hints must contain at most 4 nodekey1 IDs.')
    }
    hints = []
    for (const h of it.hints) {
      if (typeof h !== 'string' || !NODE_KEY_RE.test(h)) {
        throw Error('Every venue item hint must be a nodekey1:<64 hex> ID (URLs are forbidden).')
      }
      hints.push(h)
    }
  }
  let kind: PackageKind | undefined
  if (it.kind !== undefined) {
    if (typeof it.kind !== 'string' || !PKG_KIND_SET.has(it.kind)) {
      throw Error('venue item.kind must be a valid package kind.')
    }
    kind = it.kind as PackageKind
  }
  let slug: string | undefined
  if (it.slug !== undefined) {
    if (typeof it.slug !== 'string' || !PKG_SLUG_RE.test(it.slug)) {
      throw Error('venue item.slug must be a valid package slug.')
    }
    slug = it.slug
  }
  let version: string | undefined
  if (it.version !== undefined) {
    if (typeof it.version !== 'string') {
      throw Error('venue item.version must be a strict SemVer string.')
    }
    version = parseSemver(it.version).raw
  }
  let license: string | undefined
  if (it.license !== undefined) {
    if (typeof it.license !== 'string' || !SPDX_LICENSE_RE.test(it.license)) {
      throw Error('venue item.license must be a valid SPDX identifier.')
    }
    license = it.license
  }
  let tags: string[] | undefined
  if (it.tags !== undefined) {
    if (!Array.isArray(it.tags) || it.tags.length > MAX_VENUE_ITEM_TAGS) {
      throw Error(`venue item.tags must contain at most ${MAX_VENUE_ITEM_TAGS} tags.`)
    }
    const seenTags = new Set<string>()
    tags = []
    for (const tag of it.tags) {
      if (typeof tag !== 'string' || !PKG_TAG_RE.test(tag)) {
        throw Error('Each venue item tag must match /^[a-z0-9][a-z0-9-]{0,31}$/.')
      }
      if (seenTags.has(tag)) throw Error(`Duplicate venue item tag: ${tag}`)
      seenTags.add(tag)
      tags.push(tag)
    }
  }
  for (const field of [it.project, it.branch, title, topic, note]) {
    if (field !== undefined && !safeText(field)) throw Error('Venue item text contains control characters.')
  }
  if (!it.project.trim() || !it.branch.trim()) throw Error('A project and branch must be named.')
  return {
    release: it.release,
    project: it.project,
    branch: it.branch,
    manifest: it.manifest,
    author: it.author,
    ...(title !== undefined ? { title } : {}),
    ...(topic !== undefined ? { topic } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(hints !== undefined ? { hints } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(slug !== undefined ? { slug } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(license !== undefined ? { license } : {}),
    ...(tags !== undefined ? { tags } : {}),
  }
}

/** Parsing checks the wire fields. Only the caller can establish the curator signature and continuity. */
export function readVenueBody(bytes: Uint8Array, now: Date): VenueBody {
  if (bytes.byteLength > MAX_VENUE_RECORD_BYTES) throw Error('Venue record exceeds 64 KiB.')
  const raw: unknown = decodeRecord(bytes)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Error('venue record must be a canonical map.')
  }
  const r = raw as Record<string, unknown>
  const required = [
    'v',
    'kind',
    'venue',
    'sequence',
    'previous',
    'curator',
    'title',
    'description',
    'maxPerAuthor',
    'items',
    'issued',
    'expires',
  ]
  if (Object.keys(r).length !== required.length || !required.every((k) => Object.hasOwn(r, k))) {
    throw Error('venue record must contain exact required fields.')
  }
  if (r.v !== 1 || r.kind !== 'venue') {
    throw Error('Expected v:1 and kind:"venue".')
  }
  if (typeof r.sequence !== 'number' || !Number.isSafeInteger(r.sequence) || r.sequence < 0) {
    throw Error('venue sequence must be a non-negative integer.')
  }
  if (r.sequence >= MAX_VENUE_HISTORY) throw Error(`The venue history exceeds ${MAX_VENUE_HISTORY} issues.`)
  let venueId: string | null
  let previous: string | null = null
  if (r.sequence === 0) {
    if (r.previous !== null) throw Error('venue sequence 0 must have previous: null.')
    if (r.venue !== null) throw Error('venue sequence 0 must have venue: null (ID is derived from genesis bytes).')
    venueId = null
  } else {
    if (typeof r.previous !== 'string' || !STMT_ID_RE.test(r.previous)) {
      throw Error('venue sequence > 0 must reference previous stmt1:<64 hex>.')
    }
    if (typeof r.venue !== 'string' || !VENUE_ID_RE.test(r.venue)) {
      throw Error('venue sequence > 0 must carry venue1:<64 hex>.')
    }
    venueId = r.venue
    previous = r.previous
  }
  if (typeof r.curator !== 'string' || !PERSON_ID_RE.test(r.curator)) {
    throw Error('Invalid curator person ID in venue record.')
  }
  if (typeof r.title !== 'string' || !r.title.trim() || r.title.length > 96) {
    throw Error('venue title must be 1..96 characters.')
  }
  if (typeof r.description !== 'string' || r.description.length > 512) {
    throw Error('venue description must be at most 512 characters.')
  }
  if (!safeText(r.title) || !safeText(r.description)) throw Error('Venue text contains control characters.')
  if (
    typeof r.maxPerAuthor !== 'number' ||
    !Number.isSafeInteger(r.maxPerAuthor) ||
    r.maxPerAuthor < 1 ||
    r.maxPerAuthor > 3
  ) {
    throw Error('venue maxPerAuthor must be an integer between 1 and 3.')
  }
  if (!Array.isArray(r.items) || r.items.length > MAX_VENUE_ITEMS) {
    throw Error(`venue items must be an array of at most ${MAX_VENUE_ITEMS} works.`)
  }
  const items: VenueItem[] = []
  const seenReleases = new Set<string>()
  const seenManifests = new Set<string>()
  const countByAuthor = new Map<string, number>()
  for (const rawItem of r.items) {
    const item = parseVenueItem(rawItem)
    if (seenReleases.has(item.release) || seenManifests.has(item.manifest)) {
      throw Error('venue items must not contain duplicate release IDs or manifests.')
    }
    seenReleases.add(item.release)
    seenManifests.add(item.manifest)
    const count = (countByAuthor.get(item.author) ?? 0) + 1
    if (count > r.maxPerAuthor) {
      throw Error(`Author ${item.author} exceeds venue maxPerAuthor (${r.maxPerAuthor}).`)
    }
    countByAuthor.set(item.author, count)
    items.push(item)
  }

  const issued = parseIsoMs(r.issued, 'venue.issued')
  const expires = parseIsoMs(r.expires, 'venue.expires')
  const nowMs = now.getTime()
  if (!Number.isFinite(nowMs)) throw Error('Invalid time for checking the venue.')
  const issuedMs = issued.ms
  const expiresMs = expires.ms
  if (issuedMs > nowMs + MAX_VENUE_CLOCK_SKEW_MS) {
    throw Error('venue issued timestamp is in the future.')
  }
  if (expiresMs <= issuedMs) {
    throw Error('venue expires must be strictly after issued.')
  }
  if (expiresMs - issuedMs > MAX_VENUE_SPAN_MS) {
    throw Error('venue validity window exceeds 30 days.')
  }

  return {
    v: 1,
    kind: 'venue',
    venue: venueId,
    sequence: r.sequence,
    previous,
    curator: r.curator,
    title: r.title.trim(),
    description: r.description,
    maxPerAuthor: r.maxPerAuthor,
    items,
    issued: issued.iso,
    expires: expires.iso,
  }
}
