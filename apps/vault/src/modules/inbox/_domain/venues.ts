import { createHash } from 'node:crypto'
import { keyLine, signerAt, type LogState } from '@xpscapes/protocol/keylog'
import { recordId } from '@xpscapes/protocol/record'
import { readPublicKey, verifySignature, XPSCAPES_APPLICATION } from '@xpscapes/protocol/sshsig'
import { isHardwareSuite } from '@xpscapes/protocol/suites'
import { VaultHttpError } from '../../../lib/security.ts'

import {
  readVenueBody,
  venueStatus,
  VENUE_NAMESPACE,
  MAX_VENUE_RECORD_BYTES,
  type VenueRecord,
  type SignedVenueStatement,
  MAX_VENUE_HISTORY,
  type VenueItem,
} from '@xpscapes/protocol/people/venue'
export {
  VENUE_NAMESPACE,
  VENUE_ID_RE,
  MAX_VENUE_RECORD_BYTES,
  MAX_VENUE_ITEMS,
  MAX_VENUE_HISTORY,
  MAX_VENUE_SPAN_MS,
  MAX_VENUE_CLOCK_SKEW_MS,
  type VenueItem,
  type VenueRecord,
  type SignedVenueStatement,
} from '@xpscapes/protocol/people/venue'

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

export function decodeVenueRecord(bytes: Uint8Array, now = new Date()): VenueRecord {
  try {
    const record = readVenueBody(bytes, now)
    return { ...record, venue: record.venue ?? deriveVenueIdFromGenesis(bytes) }
  } catch (error) {
    throw new VaultHttpError(400, error instanceof Error ? error.message : 'Invalid venue record.')
  }
}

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
  if (!isHardwareSuite(normalizedKey)) {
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
    expectedIds?: readonly string[]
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
    if (options.expectedIds && (options.expectedIds.length !== statements.length || step.id !== options.expectedIds[i]))
      throw new VaultHttpError(409, 'Venue issue does not match its advertised ID.')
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
  const now = options.now ?? new Date()
  const nowMs = now.getTime()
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
      venueStatus(v.record, now) === 'active',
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
