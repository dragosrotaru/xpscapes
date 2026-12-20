/**
 * Strict pure-TypeScript canonical RFC 8949 CBOR decoder, CBOR byte-string unwrapper, and COSE_Key decoder
 * for FIDO2 CTAP2 hardware attestation (`ssh-sk-attest-v01`).
 *
 * Enforces definite-length items, shortest-form argument encodings, bounded nesting depth (`<= 6`),
 * zero duplicate map keys, zero floats/tags/simple values, valid UTF-8 text strings, and zero trailing bytes.
 */

export const MAX_CBOR_DEPTH = 6

export type CborValue = number | Uint8Array | string | CborValue[] | Map<CborValue, CborValue>

export type CosePublicKey =
  | { readonly kind: 'p256'; readonly uncompressedPoint: Uint8Array }
  | { readonly kind: 'ed25519'; readonly publicKey: Uint8Array }

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function toHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0')
  }
  return out
}

function readUintArg(bytes: Uint8Array, pos: number, ai: number): { value: number; next: number } {
  if (ai < 24) {
    return { value: ai, next: pos }
  }
  if (ai === 24) {
    if (pos + 1 > bytes.length) throw new Error('The CBOR 1-byte argument is cut short.')
    const v = bytes[pos]!
    if (v < 24) throw new Error('Non-canonical CBOR 1-byte argument.')
    return { value: v, next: pos + 1 }
  }
  if (ai === 25) {
    if (pos + 2 > bytes.length) throw new Error('The CBOR 2-byte argument is cut short.')
    const v = (bytes[pos]! << 8) | bytes[pos + 1]!
    if (v < 256) throw new Error('Non-canonical CBOR 2-byte argument.')
    return { value: v, next: pos + 2 }
  }
  if (ai === 26) {
    if (pos + 4 > bytes.length) throw new Error('The CBOR 4-byte argument is cut short.')
    const v = ((bytes[pos]! << 24) | (bytes[pos + 1]! << 16) | (bytes[pos + 2]! << 8) | bytes[pos + 3]!) >>> 0
    if (v < 65536) throw new Error('Non-canonical CBOR 4-byte argument.')
    return { value: v, next: pos + 4 }
  }
  if (ai === 27) {
    if (pos + 8 > bytes.length) throw new Error('The CBOR 8-byte argument is cut short.')
    const hi = ((bytes[pos]! << 24) | (bytes[pos + 1]! << 16) | (bytes[pos + 2]! << 8) | bytes[pos + 3]!) >>> 0
    const lo = ((bytes[pos + 4]! << 24) | (bytes[pos + 5]! << 16) | (bytes[pos + 6]! << 8) | bytes[pos + 7]!) >>> 0
    if (hi === 0) throw new Error('Non-canonical CBOR 8-byte argument.')
    const big = (BigInt(hi) << 32n) | BigInt(lo)
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('CBOR integer exceeds safe integer range.')
    }
    return { value: Number(big), next: pos + 8 }
  }
  if (ai === 31) {
    throw new Error('Indefinite-length CBOR is not allowed.')
  }
  throw new Error('Reserved CBOR additional information is not allowed.')
}

function decodeItem(bytes: Uint8Array, pos: number, depth: number): { value: CborValue; next: number } {
  if (pos >= bytes.length) throw new Error('The CBOR input is cut short.')
  const initial = bytes[pos++]!
  const major = initial >> 5
  const ai = initial & 0x1f

  if (major === 6) {
    throw new Error('CBOR tags are not allowed.')
  }
  if (major === 7) {
    throw new Error('CBOR floats and simple values are not allowed.')
  }

  const { value: arg, next } = readUintArg(bytes, pos, ai)

  if (major === 0) {
    return { value: arg, next }
  }

  if (major === 1) {
    if (arg > Number.MAX_SAFE_INTEGER - 1) {
      throw new Error('CBOR negative integer exceeds safe integer range.')
    }
    return { value: -1 - arg, next }
  }

  if (major === 2) {
    if (arg > bytes.length - next) throw new Error('The CBOR byte string is cut short.')
    return { value: bytes.subarray(next, next + arg), next: next + arg }
  }

  if (major === 3) {
    if (arg > bytes.length - next) throw new Error('The CBOR text string is cut short.')
    const raw = bytes.subarray(next, next + arg)
    let decoded: string
    try {
      decoded = utf8.decode(raw)
    } catch {
      throw new Error('The CBOR text string is not valid UTF-8.')
    }
    return { value: decoded, next: next + arg }
  }

  if (major === 4) {
    const nextDepth = depth + 1
    if (nextDepth > MAX_CBOR_DEPTH) {
      throw new Error(`CBOR nesting depth exceeds maximum (${MAX_CBOR_DEPTH}).`)
    }
    if (arg > bytes.length - next) throw new Error('The CBOR array is cut short.')
    const out: CborValue[] = []
    let at = next
    for (let i = 0; i < arg; i++) {
      const item = decodeItem(bytes, at, nextDepth)
      out.push(item.value)
      at = item.next
    }
    return { value: out, next: at }
  }

  // major === 5 (map)
  const nextDepth = depth + 1
  if (nextDepth > MAX_CBOR_DEPTH) {
    throw new Error(`CBOR nesting depth exceeds maximum (${MAX_CBOR_DEPTH}).`)
  }
  if (arg * 2 > bytes.length - next) throw new Error('The CBOR map is cut short.')
  const out = new Map<CborValue, CborValue>()
  const seenKeys = new Set<string>()
  let at = next
  for (let i = 0; i < arg; i++) {
    const keyStart = at
    const keyItem = decodeItem(bytes, at, nextDepth)
    const rawKeyHex = toHex(bytes.subarray(keyStart, keyItem.next))
    if (seenKeys.has(rawKeyHex)) {
      throw new Error('The CBOR map contains duplicate keys.')
    }
    seenKeys.add(rawKeyHex)
    const valItem = decodeItem(bytes, keyItem.next, nextDepth)
    out.set(keyItem.value, valItem.value)
    at = valItem.next
  }
  return { value: out, next: at }
}

/**
 * Strictly decodes a single canonical RFC 8949 CBOR value (major types 0..5 only) with zero trailing bytes.
 */
export function decodeCanonicalCbor(bytes: Uint8Array): CborValue {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new Error('Empty CBOR input.')
  }
  const { value, next } = decodeItem(bytes, 0, 0)
  if (next !== bytes.length) {
    throw new Error('The CBOR input has trailing bytes.')
  }
  return value
}

/**
 * Strictly unwraps a single canonical CBOR definite-length byte string (major type 2) with zero trailing bytes,
 * as used by OpenSSH `ssh-sk-attest-v01` to wrap `authenticatorData`.
 */
export function decodeCborByteString(bytes: Uint8Array): Uint8Array {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new Error('Empty CBOR byte string.')
  }
  if (bytes[0]! >> 5 !== 2) {
    throw new Error('Expected a CBOR byte string (major type 2).')
  }
  const decoded = decodeCanonicalCbor(bytes)
  if (!(decoded instanceof Uint8Array)) {
    throw new Error('Expected a CBOR byte string.')
  }
  return decoded
}

/**
 * Strictly decodes a canonical CBOR `COSE_Key` with zero trailing bytes.
 *
 * Accepts only the two FIDO2 CTAP hardware key suites used by XP Scapes:
 * - EC2 P-256 (`kty: 2, alg: -7, crv: 1, x: 32 bytes, y: 32 bytes`)
 * - OKP Ed25519 (`kty: 1, alg: -8, crv: 6, x: 32 bytes`)
 */
export function decodeCoseKey(bytes: Uint8Array): CosePublicKey {
  const decoded = decodeCanonicalCbor(bytes)
  if (!(decoded instanceof Map)) {
    throw new Error('COSE_Key must be a CBOR map.')
  }
  const kty = decoded.get(1)
  const alg = decoded.get(3)
  const crv = decoded.get(-1)

  if (kty === 2) {
    if (decoded.size !== 5 || alg !== -7 || crv !== 1) {
      throw new Error('Unsupported or malformed EC2 COSE_Key parameters.')
    }
    const x = decoded.get(-2)
    const y = decoded.get(-3)
    if (!(x instanceof Uint8Array) || x.length !== 32 || !(y instanceof Uint8Array) || y.length !== 32) {
      throw new Error('EC2 P-256 COSE_Key x and y coordinates must each be 32 bytes.')
    }
    const uncompressedPoint = new Uint8Array(65)
    uncompressedPoint[0] = 0x04
    uncompressedPoint.set(x, 1)
    uncompressedPoint.set(y, 33)
    return { kind: 'p256', uncompressedPoint }
  }

  if (kty === 1) {
    if (decoded.size !== 4 || alg !== -8 || crv !== 6) {
      throw new Error('Unsupported or malformed OKP COSE_Key parameters.')
    }
    const x = decoded.get(-2)
    if (!(x instanceof Uint8Array) || x.length !== 32) {
      throw new Error('OKP Ed25519 COSE_Key public key must be 32 bytes.')
    }
    return { kind: 'ed25519', publicKey: x }
  }

  throw new Error('Unsupported COSE_Key key type.')
}
