import { createHash } from 'node:crypto'

export type Bytes = Uint8Array<ArrayBuffer>

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export function utf8(value: string): Bytes {
  return encoder.encode(value)
}

/** Exact UTF-8 byte length of a string. */
export function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8')
}

/** Reads UTF-8 and refuses bytes that are not UTF-8. */
export function text(bytes: Uint8Array): string {
  return decoder.decode(bytes)
}

/** A copy with its own buffer, as WebCrypto and the package functions ask. */
export function own(bytes: Uint8Array): Bytes {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy
}

export function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
}

/** Reads standard base64 with padding. Any other spelling of the same bytes is refused. */
export function fromBase64(value: string): Bytes {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) throw Error('The text is not base64.')
  const bytes = own(Buffer.from(value, 'base64'))
  if (toBase64(bytes) !== value) throw Error('The text is not base64 in its usual form.')
  return bytes
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && a.every((byte, at) => byte === b[at])
}
