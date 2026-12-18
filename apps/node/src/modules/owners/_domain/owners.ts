import type { Signed } from '@xpscapes/protocol/keylog'
import {
  decodeResolve,
  decodeRotation,
  MAX_CHANGES,
  MAX_RESOLVE_BYTES,
  MAX_ROTATION_BYTES,
  type PolicyResolve,
  type PolicyRotation,
} from '@xpscapes/protocol/rotation'
import { decodeBase64Strict, HttpError } from '../../../lib/http.ts'
import { parseWireLog, type WireSignedEntry } from '../../identities/_domain/identity.ts'

export const MAX_OWNERS_FILE_BYTES = 2 * 1024 * 1024
export const MAX_RECORD_BASE64_CHARS = 87_384
export const MAX_OFFERED_LOGS_PER_FILE = 32
export const MAX_STORED_BRANCH_CHANGES = MAX_CHANGES

export type ParsedOwnersFile = {
  readonly recordBase64: string
  readonly recordBytes: Uint8Array<ArrayBuffer>
  readonly parsed: PolicyRotation | PolicyResolve
  readonly offeredLogs: readonly {
    readonly wire: readonly WireSignedEntry[]
    readonly signed: readonly Signed[]
  }[]
}

export type StoredRepoOwners = {
  readonly repo: string
  readonly branches: Record<string, readonly string[]>
}

/**
 * Strictly validates an owners-file JSON payload `{ record, logs }` (exact 2 keys):
 * - `record`: base64 canonical `policy-rotate` or `policy-resolve` (<= 87 384 chars, <= 65 536 decoded bytes)
 * - `logs`: at most 32 wire key logs (1..=128 entries, <= 16 sigs each)
 */
export function parseOwnersFileBody(body: unknown): ParsedOwnersFile {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'Expected JSON object { record, logs }.')
  }
  const obj = body as Record<string, unknown>
  const keys = Object.keys(obj)
  if (keys.length !== 2 || !Object.hasOwn(obj, 'record') || !Object.hasOwn(obj, 'logs')) {
    throw new HttpError(400, 'Owners file must contain exactly two fields: "record" and "logs".')
  }
  if (typeof obj.record !== 'string' || !obj.record.length || obj.record.length > MAX_RECORD_BASE64_CHARS) {
    throw new HttpError(
      400,
      `Owners record must be a non-empty base64 string of at most ${MAX_RECORD_BASE64_CHARS} chars.`,
    )
  }
  const recordBytes = decodeBase64Strict(obj.record, Math.max(MAX_ROTATION_BYTES, MAX_RESOLVE_BYTES))
  const recordBase64 = Buffer.from(recordBytes.buffer, recordBytes.byteOffset, recordBytes.byteLength).toString(
    'base64',
  )

  let parsed: PolicyRotation | PolicyResolve
  try {
    parsed = decodeRotation(recordBytes)
  } catch (rotErr) {
    try {
      parsed = decodeResolve(recordBytes)
    } catch {
      throw new HttpError(
        400,
        rotErr instanceof Error
          ? rotErr.message
          : 'The record is neither a valid change of owners nor a resolve record.',
      )
    }
  }

  if (!Array.isArray(obj.logs) || obj.logs.length > MAX_OFFERED_LOGS_PER_FILE) {
    throw new HttpError(400, `Owners file logs must be an array of at most ${MAX_OFFERED_LOGS_PER_FILE} key logs.`)
  }
  const offeredLogs = obj.logs.map((raw) => parseWireLog(raw))
  return { recordBase64, recordBytes, parsed, offeredLogs }
}
