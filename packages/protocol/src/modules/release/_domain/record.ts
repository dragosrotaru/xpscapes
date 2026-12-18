/**
 * The bytes of a signed record, encoded in Layer 0 `csexp1` (Typed Canonical S-Expressions).
 * A record is signed and hashed as these exact bytes, never as a reading of them.
 * Whole numbers only, text in Unicode form NFC, keys sorted by their UTF-8 bytes with strict canonicality.
 */
import {
  canonicalToJson,
  decodeCanonical,
  domainSha256,
  encodeCanonical,
  jsonToCanonical,
} from '../../canonical/_domain/canonical.ts'

export type Value = string | number | boolean | null | readonly Value[] | { readonly [key: string]: Value }

function validateValue(value: Value): void {
  if (value === null || typeof value === 'boolean') return
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error('A record holds whole numbers only.')
    return
  }
  if (typeof value === 'string') {
    if (value.normalize('NFC') !== value) throw new Error('A text of a record must be in the form NFC.')
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) validateValue(item)
    return
  }
  const object = value as { readonly [key: string]: Value }
  for (const key of Object.keys(object)) {
    if (key.normalize('NFC') !== key) throw new Error('A record key must be in the form NFC.')
    validateValue(object[key]!)
  }
}

/** The canonical `csexp1` bytes of a record. */
export function encodeRecord(value: Value): Uint8Array {
  validateValue(value)
  return encodeCanonical(jsonToCanonical(value))
}

/** Reads a `csexp1` record and refuses bytes that are not the canonical form of what they hold. */
export function decodeRecord(bytes: Uint8Array): Value {
  const value = canonicalToJson(decodeCanonical(bytes)) as Value
  validateValue(value)
  const again = encodeRecord(value)
  if (again.length !== bytes.length || again.some((b, i) => b !== bytes[i]))
    throw new Error('The record is not in its canonical form.')
  return value
}

export async function hex(algorithm: 'SHA-256' | 'SHA-384', bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest(algorithm, bytes as Uint8Array<ArrayBuffer>))
  return [...hash].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * The ID of a record: domain-separated SHA-256 matching `layer0/canonical.ts` (`xpscapes:<tag>\0 || bytes`).
 * Keeps statement and keylog IDs cryptographically separate from raw file `sha256:` hashes.
 */
export async function recordId(tag: 'keylog1' | 'stmt1', bytes: Uint8Array): Promise<string> {
  return tag + ':' + (await domainSha256('xpscapes:' + tag, bytes))
}
