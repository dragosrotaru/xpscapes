import { createHash } from 'node:crypto'
import { keyLine, signerAt, type LogState } from '@xpscapes/protocol/keylog'
import { decodeRecord, recordId } from '@xpscapes/protocol/record'
import { readPublicKey, verifySignature, XPSCAPES_APPLICATION } from '@xpscapes/protocol/sshsig'
import { VaultHttpError } from '../../../lib/security.ts'

export const VENUE_NAMESPACE = 'xpscapes-venue@1'
export const VENUE_ID_RE = /^venue1:[0-9a-f]{64}$/
/** VEN-9: Hard 64 KiB cap checked strictly BEFORE signature verification. */
export const MAX_VENUE_RECORD_BYTES = 64 * 1024
export const MAX_VENUE_ITEMS = 64
export const MAX_VENUE_HISTORY = 256
/** VEN-3: Short 30-day max issue validity so curator removals propagate promptly. */
export const MAX_VENUE_SPAN_MS = 30 * 86_400_000
export const MAX_VENUE_CLOCK_SKEW_MS = 15 * 60 * 1000

const PERSON_ID_RE = /^keylog1:[0-9a-f]{64}$/
const NODE_KEY_RE = /^nodekey1:[0-9a-f]{64}$/
const STMT_ID_RE = /^stmt1:[0-9a-f]{64}$/
const MANIFEST_RE = /^sha256:[0-9a-f]{64}$/
const ISO_TIME_RE = /T.*(?:Z|[+-][0-9]{2}:[0-9]{2})$/

/**
 * Reader-local Curated Venue display defaults (not wire fields; backed by adversarial simulation):
 * - Zero newness boost; zero global reputation score; purely local attenuate/mute.
 */
export const VENUE_ATTENTION_DEFAULTS = {
  totalVenueSlots: 12,
  compactVenueSlots: 8,
  perVenueSlots: 3,
  maxVenueShare: 0.25,
  authorDedupWindowMs: 7 * 86_400_000,
} as const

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
}

export type VenueRecord = {
  readonly v: 1
  readonly kind: 'venue'
  readonly venue: string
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

export type StoredSubscribedVenue = {
  readonly id: string
  readonly record: VenueRecord
  readonly statement: SignedVenueStatement
  readonly nodeUrl?: string
  readonly subscribedAt: string
  readonly muted: boolean
  /** Local attenuation multiplier (1 = full cap, 0 = muted, 0.5 = halved cap). Strictly on-device. */
  readonly attenuation: number
}

export type SelectedVenueWork = VenueItem & {
  readonly venueId: string
  readonly venueTitle: string
  readonly curator: string
  /** VEN-1: Venue items carry ZERO ownership trust until verified against reader's own pins/contacts. */
  readonly ownershipConfirmed: false
}

export function deriveVenueIdFromGenesis(genesisRecordBytes: Uint8Array): string {
  const hex = createHash('sha256').update('xpscapes:venue1\0', 'utf8').update(genesisRecordBytes).digest('hex')
  return `venue1:${hex}`
}

function decodeBase64Bounded(raw: string, maxBytes: number): Uint8Array<ArrayBuffer> {
  if (!raw || raw.length > Math.ceil((maxBytes * 4) / 3) + 8) {
    throw new VaultHttpError(400, 'Invalid or oversized base64 field.')
  }
  const buf = Buffer.from(raw, 'base64')
  if (buf.byteLength > maxBytes) throw new VaultHttpError(400, 'Venue record exceeds size cap.')
  const ab = new ArrayBuffer(buf.byteLength)
  const out = new Uint8Array(ab)
  out.set(buf)
  return out
}

function parseVenueItem(raw: unknown): VenueItem {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new VaultHttpError(400, 'Each venue item must be an object.')
  }
  const it = raw as Record<string, unknown>
  const required = ['release', 'project', 'branch', 'manifest', 'author']
  const allowed = new Set([...required, 'title', 'topic', 'note', 'hints'])
  for (const k of Object.keys(it)) {
    if (!allowed.has(k)) throw new VaultHttpError(400, `Unexpected field in venue item: ${k}`)
  }
  for (const k of required) {
    if (!Object.hasOwn(it, k)) throw new VaultHttpError(400, `Missing field in venue item: ${k}`)
  }
  if (typeof it.release !== 'string' || !STMT_ID_RE.test(it.release)) {
    throw new VaultHttpError(400, 'venue item.release must be stmt1:<64 hex>.')
  }
  if (typeof it.project !== 'string' || !it.project.length || it.project.length > 256) {
    throw new VaultHttpError(400, 'Invalid venue item.project.')
  }
  if (typeof it.branch !== 'string' || !it.branch.length || it.branch.length > 256) {
    throw new VaultHttpError(400, 'Invalid venue item.branch.')
  }
  if (typeof it.manifest !== 'string' || !MANIFEST_RE.test(it.manifest)) {
    throw new VaultHttpError(400, 'venue item.manifest must be sha256:<64 hex>.')
  }
  if (typeof it.author !== 'string' || !PERSON_ID_RE.test(it.author)) {
    throw new VaultHttpError(400, 'venue item.author must be keylog1:<64 hex>.')
  }
  let title: string | undefined
  if (it.title !== undefined) {
    if (typeof it.title !== 'string' || !it.title.trim() || it.title.length > 120) {
      throw new VaultHttpError(400, 'Invalid venue item.title.')
    }
    title = it.title.trim()
  }
  let topic: string | undefined
  if (it.topic !== undefined) {
    if (typeof it.topic !== 'string' || !it.topic.trim() || it.topic.length > 64) {
      throw new VaultHttpError(400, 'Invalid venue item.topic.')
    }
    topic = it.topic.trim()
  }
  let note: string | undefined
  if (it.note !== undefined) {
    if (typeof it.note !== 'string' || it.note.length > 280) {
      throw new VaultHttpError(400, 'Invalid venue item.note.')
    }
    note = it.note
  }
  let hints: string[] | undefined
  if (it.hints !== undefined) {
    // VEN-8: Closed list of nodekey1 IDs only — never URLs (prevents tracking beacons & SSRF)!
    if (!Array.isArray(it.hints) || it.hints.length > 4) {
      throw new VaultHttpError(400, 'venue item.hints must have at most 4 nodekey1 IDs.')
    }
    hints = []
    for (const h of it.hints) {
      if (typeof h !== 'string' || !NODE_KEY_RE.test(h)) {
        throw new VaultHttpError(400, 'venue item.hints must contain nodekey1:<64 hex> IDs only (URLs forbidden).')
      }
      hints.push(h)
    }
  }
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
  }
}

export function decodeVenueRecord(bytes: Uint8Array, now = new Date()): VenueRecord {
  let raw: unknown
  try {
    raw = decodeRecord(bytes)
  } catch (error) {
    throw new VaultHttpError(400, error instanceof Error ? error.message : 'Invalid venue canonical record.')
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new VaultHttpError(400, 'venue record must be a canonical map.')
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
    throw new VaultHttpError(400, 'venue record must contain exact required fields.')
  }
  if (r.v !== 1 || r.kind !== 'venue') throw new VaultHttpError(400, 'Expected v:1 and kind:"venue".')
  if (typeof r.sequence !== 'number' || !Number.isSafeInteger(r.sequence) || r.sequence < 0) {
    throw new VaultHttpError(400, 'Invalid venue sequence.')
  }
  let venueId: string
  let previous: string | null = null
  if (r.sequence === 0) {
    if (r.previous !== null) throw new VaultHttpError(400, 'Invalid venue previous pointer.')
    if (r.venue !== null) throw new VaultHttpError(400, 'venue sequence 0 must have venue: null.')
    venueId = deriveVenueIdFromGenesis(bytes)
  } else {
    if (typeof r.previous !== 'string' || !STMT_ID_RE.test(r.previous)) {
      throw new VaultHttpError(400, 'Invalid venue previous pointer.')
    }
    if (typeof r.venue !== 'string' || !VENUE_ID_RE.test(r.venue)) {
      throw new VaultHttpError(400, 'Invalid venue1 ID.')
    }
    venueId = r.venue
    previous = r.previous
  }
  if (typeof r.curator !== 'string' || !PERSON_ID_RE.test(r.curator)) {
    throw new VaultHttpError(400, 'Invalid curator person ID.')
  }
  if (typeof r.title !== 'string' || !r.title.trim() || r.title.length > 96) {
    throw new VaultHttpError(400, 'Invalid venue title.')
  }
  if (typeof r.description !== 'string' || r.description.length > 512) {
    throw new VaultHttpError(400, 'Invalid venue description.')
  }
  if (
    typeof r.maxPerAuthor !== 'number' ||
    !Number.isSafeInteger(r.maxPerAuthor) ||
    r.maxPerAuthor < 1 ||
    r.maxPerAuthor > 3
  ) {
    throw new VaultHttpError(400, 'venue maxPerAuthor must be 1..3.')
  }
  if (!Array.isArray(r.items) || r.items.length > MAX_VENUE_ITEMS) {
    throw new VaultHttpError(400, `venue items exceeds ${MAX_VENUE_ITEMS}.`)
  }
  const items: VenueItem[] = []
  const seenRel = new Set<string>()
  const seenMan = new Set<string>()
  const countByAuthor = new Map<string, number>()
  for (const rawItem of r.items) {
    const item = parseVenueItem(rawItem)
    if (seenRel.has(item.release) || seenMan.has(item.manifest)) {
      throw new VaultHttpError(400, 'Duplicate release or manifest in venue items.')
    }
    seenRel.add(item.release)
    seenMan.add(item.manifest)
    const count = (countByAuthor.get(item.author) ?? 0) + 1
    if (count > r.maxPerAuthor) {
      throw new VaultHttpError(400, 'Venue item list exceeds maxPerAuthor.')
    }
    countByAuthor.set(item.author, count)
    items.push(item)
  }
  if (
    typeof r.issued !== 'string' ||
    !ISO_TIME_RE.test(r.issued) ||
    !Number.isFinite(Date.parse(r.issued)) ||
    typeof r.expires !== 'string' ||
    !ISO_TIME_RE.test(r.expires) ||
    !Number.isFinite(Date.parse(r.expires))
  ) {
    throw new VaultHttpError(400, 'Invalid issued/expires timestamp in venue.')
  }
  const nowMs = now.getTime()
  const issuedMs = Date.parse(r.issued)
  const expiresMs = Date.parse(r.expires)
  if (issuedMs > nowMs + MAX_VENUE_CLOCK_SKEW_MS) throw new VaultHttpError(400, 'Venue issued in the future.')
  if (expiresMs <= issuedMs || expiresMs - issuedMs > MAX_VENUE_SPAN_MS || expiresMs - nowMs > MAX_VENUE_SPAN_MS) {
    throw new VaultHttpError(400, 'Venue validity span invalid or exceeds 30 days.')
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
    issued: r.issued,
    expires: r.expires,
  }
}

/** Strict verify-before-parse verification of a curator-signed `xpscapes-venue@1` statement on the reader's device. */
export async function verifySignedVenueStatement(
  raw: unknown,
  options: {
    curatorState: LogState
    previousVenue?: {
      readonly id: string
      readonly venue: string
      readonly sequence: number
      readonly curator: string
    } | null
    allowExpired?: boolean
    now?: Date
  },
): Promise<{ id: string; record: VenueRecord; statement: SignedVenueStatement }> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new VaultHttpError(400, 'Expected venue statement { recordBytesBase64, signer }.')
  }
  const obj = raw as Record<string, unknown>
  if (typeof obj.recordBytesBase64 !== 'string' || !obj.signer || typeof obj.signer !== 'object') {
    throw new VaultHttpError(400, 'Malformed venue statement.')
  }
  const signer = obj.signer as Record<string, unknown>
  if (typeof signer.key !== 'string' || typeof signer.keylog !== 'string' || typeof signer.signature !== 'string') {
    throw new VaultHttpError(400, 'Malformed venue signer.')
  }
  const recordBytes = decodeBase64Bounded(obj.recordBytesBase64, MAX_VENUE_RECORD_BYTES)
  let normalizedKey: string
  let keyBlob: Uint8Array
  try {
    normalizedKey = keyLine(signer.key)
    keyBlob = readPublicKey(normalizedKey).blob
  } catch {
    throw new VaultHttpError(400, 'Invalid venue signer key.')
  }
  if (!normalizedKey.startsWith('sk-')) {
    throw new VaultHttpError(403, 'Curated venue statements must be signed by a human hardware key.')
  }

  const sigCheck = await verifySignature(signer.signature, recordBytes, {
    namespace: VENUE_NAMESPACE,
    key: keyBlob,
    application: XPSCAPES_APPLICATION,
    present: true,
    verified: true,
  })
  if (sigCheck.status !== 'valid') {
    throw new VaultHttpError(403, `Venue signature invalid: ${sigCheck.reason ?? sigCheck.status}`)
  }

  const now = options.now ?? new Date()
  const record = decodeVenueRecord(recordBytes, now)
  if (record.curator !== options.curatorState.person) {
    throw new VaultHttpError(403, 'Venue curator does not match provided verified key log.')
  }
  if (!options.allowExpired && now.getTime() >= Date.parse(record.expires)) {
    throw new VaultHttpError(400, 'Curated venue statement has expired.')
  }
  const stmtId = await recordId('stmt1', recordBytes)
  const devCheck = signerAt(options.curatorState, signer.keylog, normalizedKey, stmtId)
  if (devCheck.status !== 'valid') {
    throw new VaultHttpError(403, `Curator device rejected: ${devCheck.reason}`)
  }

  if (options.previousVenue) {
    if (record.venue !== options.previousVenue.venue) {
      throw new VaultHttpError(403, 'Venue ID mismatch against subscribed venue.')
    }
    if (record.curator !== options.previousVenue.curator) {
      throw new VaultHttpError(403, 'Venue curator mismatch against subscribed venue.')
    }
    if (record.sequence < options.previousVenue.sequence) {
      throw new VaultHttpError(409, 'Venue rollback rejected.')
    }
    if (record.sequence === options.previousVenue.sequence && stmtId !== options.previousVenue.id) {
      throw new VaultHttpError(409, 'Venue equivocation conflict at same sequence.')
    }
    if (
      record.sequence !== options.previousVenue.sequence &&
      (record.sequence !== options.previousVenue.sequence + 1 || record.previous !== options.previousVenue.id)
    ) {
      throw new VaultHttpError(
        409,
        `Venue chain jump/fork rejected: expected sequence ${options.previousVenue.sequence + 1} linking to ${options.previousVenue.id}.`,
      )
    }
  } else if (record.sequence !== 0) {
    throw new VaultHttpError(409, 'Venue subscription must start at sequence 0 (genesis).')
  }

  return {
    id: stmtId,
    record,
    statement: {
      recordBytesBase64: obj.recordBytesBase64,
      signer: { key: normalizedKey, keylog: signer.keylog, signature: signer.signature },
    },
  }
}

/**
 * Atomically verifies a complete genesis-to-tip venue history chain (`seq 0..N`) before saving anything.
 * Allows expired historical ancestors (`0..N-1`) ONLY as cryptographic continuity proofs leading to an active tip (`N`),
 * enforces monotonic continuity against any already-subscribed local tip, and rejects forks, gaps, or oversized histories.
 */
export async function verifySignedVenueChain(
  statements: readonly unknown[],
  options: {
    curatorState: LogState
    existingVenue?: {
      readonly id: string
      readonly venue: string
      readonly sequence: number
      readonly curator: string
    } | null
    now?: Date
  },
): Promise<{ id: string; record: VenueRecord; statement: SignedVenueStatement }> {
  if (!Array.isArray(statements) || statements.length === 0) {
    throw new VaultHttpError(400, 'Venue history chain must contain at least one statement.')
  }
  if (statements.length > MAX_VENUE_HISTORY) {
    throw new VaultHttpError(400, `Venue history chain exceeds maximum of ${MAX_VENUE_HISTORY} issues.`)
  }
  const now = options.now ?? new Date()
  const verifiedSteps: { id: string; record: VenueRecord; statement: SignedVenueStatement }[] = []
  let prev: {
    readonly id: string
    readonly venue: string
    readonly sequence: number
    readonly curator: string
  } | null = null

  for (let i = 0; i < statements.length; i += 1) {
    const isTip = i === statements.length - 1
    const step = await verifySignedVenueStatement(statements[i], {
      curatorState: options.curatorState,
      previousVenue: prev,
      allowExpired: !isTip,
      now,
    })
    if (step.record.sequence !== i) {
      throw new VaultHttpError(
        409,
        `Venue history chain must advance sequentially from 0 (got ${step.record.sequence} at index ${i}).`,
      )
    }
    verifiedSteps.push(step)
    prev = {
      id: step.id,
      venue: step.record.venue,
      sequence: step.record.sequence,
      curator: step.record.curator,
    }
  }

  const tip = verifiedSteps.at(-1)!
  if (options.existingVenue) {
    if (tip.record.venue !== options.existingVenue.venue || tip.record.curator !== options.existingVenue.curator) {
      throw new VaultHttpError(403, 'Venue history chain does not match subscribed venue or curator.')
    }
    if (tip.record.sequence < options.existingVenue.sequence) {
      throw new VaultHttpError(409, 'Venue rollback rejected.')
    }
    const anchor = verifiedSteps[options.existingVenue.sequence]
    if (!anchor || anchor.id !== options.existingVenue.id) {
      throw new VaultHttpError(409, 'Venue equivocation conflict: history chain diverges from subscribed issue.')
    }
  }

  return tip
}

/**
 * Pure on-device Curated Venue selector:
 * - Day-rotated round-robin across active unmuted venues (SIM-7; zero newness or popularity boost)
 * - Hard per-venue cap: `Math.min(perVenueSlots, Math.max(1, Math.floor(totalSlots * maxVenueShare * attenuation)))`
 * - Permanent content deduplication on `manifest`
 * - Per-venue author deduplication so a malicious venue can NEVER suppress honest authors in another venue or Following (VEN-5)
 * - Every item is tagged `ownershipConfirmed: false` until verified against reader's own pins/contacts (VEN-1).
 */
export function chooseVenues(
  venues: readonly StoredSubscribedVenue[],
  options: {
    readonly totalSlots?: number
    readonly perVenueSlots?: number
    readonly maxVenueShare?: number
    readonly authorDedupWindowMs?: number
    readonly mutedAuthors: ReadonlySet<string>
    readonly mutedRoutes: ReadonlySet<string>
    readonly alreadySelectedContent?: ReadonlySet<string>
    readonly shownContent?: ReadonlySet<string>
    readonly recentAuthors?: ReadonlyMap<string, number>
    readonly now?: Date
  },
): SelectedVenueWork[] {
  const nowMs = (options.now ?? new Date()).getTime()
  const totalSlots = Math.max(0, options.totalSlots ?? VENUE_ATTENTION_DEFAULTS.totalVenueSlots)
  const perVenueSlots = Math.max(1, options.perVenueSlots ?? VENUE_ATTENTION_DEFAULTS.perVenueSlots)
  const maxVenueShare = options.maxVenueShare ?? VENUE_ATTENTION_DEFAULTS.maxVenueShare
  const authorWindowMs = options.authorDedupWindowMs ?? VENUE_ATTENTION_DEFAULTS.authorDedupWindowMs

  const active = venues.filter(
    (v) =>
      !v.muted &&
      v.attenuation > 0 &&
      !options.mutedAuthors.has(v.record.curator) &&
      !options.mutedRoutes.has(v.record.venue) &&
      nowMs < Date.parse(v.record.expires),
  )
  if (active.length === 0 || totalSlots === 0) return []

  const seenContent = new Set<string>([...(options.alreadySelectedContent ?? []), ...(options.shownContent ?? [])])
  const offset = Math.floor(nowMs / 86_400_000) % active.length
  const rotated = [...active.slice(offset), ...active.slice(0, offset)]

  const globalRecentAuthors = new Set<string>()
  for (const [author, seenAt] of options.recentAuthors ?? []) {
    if (nowMs - seenAt < authorWindowMs) globalRecentAuthors.add(author)
  }

  const shareCap = Math.max(1, Math.floor(totalSlots * maxVenueShare))
  const venueCaps = new Map<string, number>()
  const venueUsed = new Map<string, number>()
  const venueCursors = new Map<string, number>()
  const venueSeenAuthors = new Map<string, Set<string>>()
  for (const v of rotated) {
    const baseCap = Math.min(perVenueSlots, shareCap)
    const cap = Math.max(1, Math.floor(baseCap * Math.min(1, v.attenuation)))
    venueCaps.set(v.record.venue, cap)
    venueUsed.set(v.record.venue, 0)
    venueCursors.set(v.record.venue, 0)
    venueSeenAuthors.set(v.record.venue, new Set(globalRecentAuthors))
  }

  const selected: SelectedVenueWork[] = []
  let madeProgress = true
  while (madeProgress && selected.length < totalSlots) {
    madeProgress = false
    for (const v of rotated) {
      if (selected.length >= totalSlots) break
      const used = venueUsed.get(v.record.venue) ?? 0
      const cap = venueCaps.get(v.record.venue) ?? 0
      if (used >= cap) continue

      const blockedInVenue = venueSeenAuthors.get(v.record.venue)!
      let cursor = venueCursors.get(v.record.venue) ?? 0
      let picked: VenueItem | null = null
      while (cursor < v.record.items.length) {
        const candidate = v.record.items[cursor]!
        cursor += 1
        if (seenContent.has(candidate.manifest) || seenContent.has(candidate.release)) continue
        if (options.mutedAuthors.has(candidate.author) || blockedInVenue.has(candidate.author)) continue
        if (candidate.topic && options.mutedRoutes.has(`${v.record.venue} ${candidate.topic}`)) continue
        picked = candidate
        break
      }
      venueCursors.set(v.record.venue, cursor)
      if (!picked) continue

      seenContent.add(picked.manifest)
      seenContent.add(picked.release)
      blockedInVenue.add(picked.author)
      venueUsed.set(v.record.venue, used + 1)
      selected.push({
        ...picked,
        venueId: v.record.venue,
        venueTitle: v.record.title,
        curator: v.record.curator,
        ownershipConfirmed: false,
      })
      madeProgress = true
    }
  }
  return selected
}
