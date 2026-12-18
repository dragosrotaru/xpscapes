import { createHash } from 'node:crypto'
import { keyLine, signerAt, type LogState } from '@xpscapes/protocol/keylog'
import { decodeRecord, recordId } from '@xpscapes/protocol/record'
import { readPublicKey, verifySignature, XPSCAPES_APPLICATIONS } from '@xpscapes/protocol/sshsig'
import { decodeBase64Strict, HttpError } from '../../../lib/http.ts'
import { assertHumanHardwareDevice, PERSON_ID_RE } from '../../identities/_domain/identity.ts'
import { NODE_KEY_RE } from '../../operator/_domain/node-identity.ts'

export const VENUE_NAMESPACE = 'xpscapes-venue@1'
export const VENUE_ID_RE = /^venue1:[0-9a-f]{64}$/
/** VEN-9: Hard 64 KiB cap checked strictly BEFORE signature verification. */
export const MAX_VENUE_RECORD_BYTES = 64 * 1024
export const MAX_VENUE_ITEMS = 64
/** VEN-3: Short 30-day max issue validity so curator removals propagate promptly. */
export const MAX_VENUE_SPAN_MS = 30 * 86_400_000
export const MAX_VENUE_CLOCK_SKEW_MS = 15 * 60 * 1000

const STMT_ID_RE = /^stmt1:[0-9a-f]{64}$/
const MANIFEST_RE = /^sha256:[0-9a-f]{64}$/
const ISO_TIME_RE = /T.*(?:Z|[+-][0-9]{2}:[0-9]{2})$/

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

/**
 * VEN-2: Cryptographically binds `venue1:` directly to the genesis issue bytes (`sequence: 0, previous: null, venue: null`),
 * which commit to `curator`, so no other identity can ever forge or hijack the venue ID.
 */
export function deriveVenueIdFromGenesis(genesisRecordBytes: Uint8Array): string {
  const hex = createHash('sha256').update('xpscapes:venue1\0', 'utf8').update(genesisRecordBytes).digest('hex')
  return `venue1:${hex}`
}

export function isVenueActive(record: VenueRecord, now = new Date()): boolean {
  return now.getTime() < Date.parse(record.expires)
}

function parseVenueItem(raw: unknown): VenueItem {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'Each venue item must be an object.')
  }
  const it = raw as Record<string, unknown>
  const required = ['release', 'project', 'branch', 'manifest', 'author']
  const allowed = new Set([...required, 'title', 'topic', 'note', 'hints'])
  for (const k of Object.keys(it)) {
    if (!allowed.has(k)) throw new HttpError(400, `Unexpected field in venue item: ${k}`)
  }
  for (const k of required) {
    if (!Object.hasOwn(it, k)) throw new HttpError(400, `Missing field in venue item: ${k}`)
  }
  if (typeof it.release !== 'string' || !STMT_ID_RE.test(it.release)) {
    throw new HttpError(400, 'venue item.release must be stmt1:<64 hex>.')
  }
  if (typeof it.project !== 'string' || !it.project.length || it.project.length > 256) {
    throw new HttpError(400, 'Invalid venue item.project.')
  }
  if (typeof it.branch !== 'string' || !it.branch.length || it.branch.length > 256) {
    throw new HttpError(400, 'Invalid venue item.branch.')
  }
  if (typeof it.manifest !== 'string' || !MANIFEST_RE.test(it.manifest)) {
    throw new HttpError(400, 'venue item.manifest must be sha256:<64 hex>.')
  }
  if (typeof it.author !== 'string' || !PERSON_ID_RE.test(it.author)) {
    throw new HttpError(400, 'venue item.author must be keylog1:<64 hex>.')
  }
  let title: string | undefined
  if (it.title !== undefined) {
    if (typeof it.title !== 'string' || !it.title.trim() || it.title.length > 120) {
      throw new HttpError(400, 'venue item.title must be 1..120 characters.')
    }
    title = it.title.trim()
  }
  let topic: string | undefined
  if (it.topic !== undefined) {
    if (typeof it.topic !== 'string' || !it.topic.trim() || it.topic.length > 64) {
      throw new HttpError(400, 'venue item.topic must be 1..64 characters.')
    }
    topic = it.topic.trim()
  }
  let note: string | undefined
  if (it.note !== undefined) {
    if (typeof it.note !== 'string' || it.note.length > 280) {
      throw new HttpError(400, 'venue item.note must be at most 280 characters.')
    }
    note = it.note
  }
  let hints: string[] | undefined
  if (it.hints !== undefined) {
    // VEN-8: Hints MUST be closed `nodekey1:` IDs from the signed registry — NEVER arbitrary URLs (blocks tracking & SSRF)!
    if (!Array.isArray(it.hints) || it.hints.length > 4) {
      throw new HttpError(400, 'venue item.hints must contain at most 4 nodekey1 IDs.')
    }
    hints = []
    for (const h of it.hints) {
      if (typeof h !== 'string' || !NODE_KEY_RE.test(h)) {
        throw new HttpError(400, 'Every venue item hint must be a nodekey1:<64 hex> ID (URLs are forbidden).')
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
    throw new HttpError(400, error instanceof Error ? error.message : 'Invalid venue canonical record.')
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'venue record must be a canonical map.')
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
    throw new HttpError(400, 'venue record must contain exact required fields.')
  }
  if (r.v !== 1 || r.kind !== 'venue') {
    throw new HttpError(400, 'Expected v:1 and kind:"venue".')
  }
  if (typeof r.sequence !== 'number' || !Number.isSafeInteger(r.sequence) || r.sequence < 0) {
    throw new HttpError(400, 'venue sequence must be a non-negative integer.')
  }
  let venueId: string
  let previous: string | null = null
  if (r.sequence === 0) {
    if (r.previous !== null) throw new HttpError(400, 'venue sequence 0 must have previous: null.')
    if (r.venue !== null)
      throw new HttpError(400, 'venue sequence 0 must have venue: null (ID is derived from genesis bytes).')
    venueId = deriveVenueIdFromGenesis(bytes)
  } else {
    if (typeof r.previous !== 'string' || !STMT_ID_RE.test(r.previous)) {
      throw new HttpError(400, 'venue sequence > 0 must reference previous stmt1:<64 hex>.')
    }
    if (typeof r.venue !== 'string' || !VENUE_ID_RE.test(r.venue)) {
      throw new HttpError(400, 'venue sequence > 0 must carry venue1:<64 hex>.')
    }
    venueId = r.venue
    previous = r.previous
  }
  if (typeof r.curator !== 'string' || !PERSON_ID_RE.test(r.curator)) {
    throw new HttpError(400, 'Invalid curator person ID in venue record.')
  }
  if (typeof r.title !== 'string' || !r.title.trim() || r.title.length > 96) {
    throw new HttpError(400, 'venue title must be 1..96 characters.')
  }
  if (typeof r.description !== 'string' || r.description.length > 512) {
    throw new HttpError(400, 'venue description must be at most 512 characters.')
  }
  if (
    typeof r.maxPerAuthor !== 'number' ||
    !Number.isSafeInteger(r.maxPerAuthor) ||
    r.maxPerAuthor < 1 ||
    r.maxPerAuthor > 3
  ) {
    throw new HttpError(400, 'venue maxPerAuthor must be an integer between 1 and 3.')
  }
  if (!Array.isArray(r.items) || r.items.length > MAX_VENUE_ITEMS) {
    throw new HttpError(400, `venue items must be an array of at most ${MAX_VENUE_ITEMS} works.`)
  }
  const items: VenueItem[] = []
  const seenReleases = new Set<string>()
  const seenManifests = new Set<string>()
  const countByAuthor = new Map<string, number>()
  for (const rawItem of r.items) {
    const item = parseVenueItem(rawItem)
    if (seenReleases.has(item.release) || seenManifests.has(item.manifest)) {
      throw new HttpError(400, 'venue items must not contain duplicate release IDs or manifests.')
    }
    seenReleases.add(item.release)
    seenManifests.add(item.manifest)
    const count = (countByAuthor.get(item.author) ?? 0) + 1
    if (count > r.maxPerAuthor) {
      throw new HttpError(400, `Author ${item.author} exceeds venue maxPerAuthor (${r.maxPerAuthor}).`)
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
    throw new HttpError(400, 'Invalid ISO-8601 issued or expires timestamp in venue record.')
  }
  const nowMs = now.getTime()
  const issuedMs = Date.parse(r.issued)
  const expiresMs = Date.parse(r.expires)
  if (issuedMs > nowMs + MAX_VENUE_CLOCK_SKEW_MS) {
    throw new HttpError(400, 'venue issued timestamp is in the future.')
  }
  if (expiresMs <= issuedMs) {
    throw new HttpError(400, 'venue expires must be strictly after issued.')
  }
  if (expiresMs - issuedMs > MAX_VENUE_SPAN_MS || expiresMs - nowMs > MAX_VENUE_SPAN_MS) {
    throw new HttpError(400, 'venue validity window exceeds 30 days.')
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

/**
 * Cryptographically verifies a curator's hardware-signed `xpscapes-venue@1` data program
 * using STRICT VERIFY-BEFORE-PARSE (verifies SSHSIG over raw bytes BEFORE decoding).
 */
export async function verifySignedVenueStatement(
  raw: unknown,
  options: {
    previousVenue?: { readonly id: string; readonly sequence: number; readonly curator: string } | null
    verifyCurator: (person: string) => Promise<{ state: LogState } | null>
    now?: Date
  },
): Promise<{ id: string; record: VenueRecord; statement: SignedVenueStatement }> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'Expected venue statement object with recordBytesBase64 and signer.')
  }
  const obj = raw as Record<string, unknown>
  if (typeof obj.recordBytesBase64 !== 'string' || !obj.signer || typeof obj.signer !== 'object') {
    throw new HttpError(400, 'Malformed venue statement payload.')
  }
  const signer = obj.signer as Record<string, unknown>
  if (typeof signer.key !== 'string' || typeof signer.keylog !== 'string' || typeof signer.signature !== 'string') {
    throw new HttpError(400, 'Malformed signer in venue statement.')
  }

  const recordBytes = decodeBase64Strict(obj.recordBytesBase64, MAX_VENUE_RECORD_BYTES)
  let normalizedKey: string
  let keyBlob: Uint8Array
  try {
    normalizedKey = keyLine(signer.key)
    keyBlob = readPublicKey(normalizedKey).blob
  } catch {
    throw new HttpError(400, 'Invalid signer public key in venue statement.')
  }

  // STRICT VERIFY-BEFORE-PARSE: verify hardware SSHSIG over raw bytes FIRST!
  const sigCheck = await verifySignature(signer.signature, recordBytes, {
    namespace: VENUE_NAMESPACE,
    key: keyBlob,
    application: XPSCAPES_APPLICATIONS,
    present: true,
    verified: true,
  })
  if (sigCheck.status !== 'valid') {
    throw new HttpError(403, `venue signature invalid: ${sigCheck.reason ?? sigCheck.status}`)
  }

  const now = options.now ?? new Date()
  const record = decodeVenueRecord(recordBytes, now)
  if (!isVenueActive(record, now)) {
    throw new HttpError(400, 'venue statement is already expired.')
  }

  const verifiedCurator = await options.verifyCurator(record.curator)
  if (!verifiedCurator) {
    throw new HttpError(403, 'Curator identity key log is not registered on this node.')
  }
  const stmtId = await recordId('stmt1', recordBytes)
  const deviceCheck = signerAt(verifiedCurator.state, signer.keylog, normalizedKey, stmtId)
  if (deviceCheck.status !== 'valid') {
    throw new HttpError(403, `Curator signer device rejected: ${deviceCheck.reason}`)
  }
  assertHumanHardwareDevice(verifiedCurator.state, signer.keylog, normalizedKey)

  if (options.previousVenue) {
    if (record.curator !== options.previousVenue.curator) {
      throw new HttpError(403, 'Venue curator mismatch: another person cannot overwrite this venue1 ID.')
    }
    if (record.sequence !== options.previousVenue.sequence + 1 || record.previous !== options.previousVenue.id) {
      throw new HttpError(
        409,
        `Venue sequence conflict: expected sequence ${options.previousVenue.sequence + 1} with previous ${options.previousVenue.id}.`,
      )
    }
  } else if (record.sequence !== 0 || record.previous !== null) {
    throw new HttpError(409, 'First statement for a venue must have sequence 0 and previous: null.')
  }

  return {
    id: stmtId,
    record,
    statement: {
      recordBytesBase64: obj.recordBytesBase64,
      signer: {
        key: normalizedKey,
        keylog: signer.keylog,
        signature: signer.signature,
      },
    },
  }
}
