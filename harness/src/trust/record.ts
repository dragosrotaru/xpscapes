/**
 * The bytes of a signed record. A record is signed and hashed as these exact bytes, never as a reading of them.
 *
 * Until the Layer 0 codec is chosen, a record is canonical JSON: keys in order, no spaces, UTF-8, whole numbers
 * only, text in Unicode form NFC. Only this file knows the encoding, so the codec can replace it in one place.
 */

export type Value = string | number | boolean | null | readonly Value[] | { readonly [key: string]: Value }

const text = new TextEncoder()

function canonical(value: Value): string {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    // A whole number has one way to be written. A fraction or a huge number has several.
    if (!Number.isSafeInteger(value)) throw new Error('A record holds whole numbers only.')
    return String(value)
  }
  if (typeof value === 'string') {
    if (value.normalize('NFC') !== value) throw new Error('A text of a record must be in the form NFC.')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  const object = value as { readonly [key: string]: Value }
  const keys = Object.keys(object).toSorted()
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonical(object[key]!)).join(',') + '}'
}

/** The canonical bytes of a record. */
export function encodeRecord(value: Value): Uint8Array {
  return text.encode(canonical(value))
}

/** Reads a record and refuses bytes that are not the canonical form of what they hold. */
export function decodeRecord(bytes: Uint8Array): Value {
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as Value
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
 * The ID of a record: a tag for its kind and the SHA-256 of its bytes. The tag keeps a statement ID apart from
 * the ID of a file with the same bytes.
 */
export async function recordId(tag: 'keylog1' | 'stmt1', bytes: Uint8Array): Promise<string> {
  return tag + ':' + (await hex('SHA-256', bytes))
}
