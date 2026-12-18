import { createHash } from 'node:crypto'
import { keyLine, signerAt, type LogState } from '@xpscapes/protocol/keylog'
import { recordId } from '@xpscapes/protocol/record'
import { readPublicKey, verifySignature, XPSCAPES_APPLICATION } from '@xpscapes/protocol/sshsig'
import { decodeBase64Strict, encodeBase64, HttpError } from '../../../lib/http.ts'
import { assertHumanHardwareDevice } from '../../identities/_domain/identity.ts'
import {
  readVenueBody,
  venueStatus,
  VENUE_NAMESPACE,
  MAX_VENUE_RECORD_BYTES,
  type VenueRecord,
  type SignedVenueStatement,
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
 * VEN-2: Cryptographically binds `venue1:` directly to the genesis issue bytes (`sequence: 0, previous: null, venue: null`),
 * which commit to `curator`, so no other identity can ever forge or hijack the venue ID.
 */
export function deriveVenueIdFromGenesis(genesisRecordBytes: Uint8Array): string {
  const hex = createHash('sha256').update('xpscapes:venue1\0', 'utf8').update(genesisRecordBytes).digest('hex')
  return `venue1:${hex}`
}

export function isVenueActive(record: VenueRecord, now = new Date()): boolean {
  return venueStatus(record, now) === 'active'
}

export function decodeVenueRecord(bytes: Uint8Array, now = new Date()): VenueRecord {
  try {
    const record = readVenueBody(bytes, now)
    return { ...record, venue: record.venue ?? deriveVenueIdFromGenesis(bytes) }
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : 'Invalid venue record.')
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

  // Leave room for the signed body and JSON framing in each 16-issue page, even with escaped text.
  if (signer.signature.length > 32768 || signer.key.length > 16384)
    throw new HttpError(413, 'Venue signer data is too large.')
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
    application: XPSCAPES_APPLICATION,
    present: true,
    verified: true,
  })
  if (sigCheck.status !== 'valid') {
    throw new HttpError(403, `venue signature invalid: ${sigCheck.reason ?? sigCheck.status}`)
  }

  const now = options.now ?? new Date()
  const record = decodeVenueRecord(recordBytes, now)
  if (venueStatus(record, now) === 'expired') {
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

  const statement: SignedVenueStatement = {
    recordBytesBase64: encodeBase64(recordBytes),
    signer: { key: normalizedKey, keylog: signer.keylog, signature: signer.signature },
  }
  if (Buffer.byteLength(JSON.stringify(statement)) > 120 * 1024)
    throw new HttpError(413, 'Venue statement is too large.')
  return { id: stmtId, record, statement }
}
