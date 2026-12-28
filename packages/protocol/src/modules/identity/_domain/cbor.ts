/**
 * Strict pure-TypeScript canonical RFC 8949 CBOR decoder, CBOR byte-string unwrapper, and COSE_Key decoder
 * for FIDO2 CTAP2 hardware attestation (`ssh-sk-attest-v01`).
 *
 * Enforces definite-length items, shortest-form argument encodings, bounded nesting depth (`<= 6`),
 * strict RFC 8949 deterministic bytewise map key ordering (zero duplicates or out-of-order keys),
 * zero floats/tags/simple values, valid UTF-8 text strings, valid on-curve COSE_Key points,
 * and zero trailing bytes.
 */

export const MAX_CBOR_DEPTH = 6
export const MAX_ATTESTATION_EXTENSIONS_BYTES = 256
const MAX_EXTENSION_CBOR_DEPTH = 3

export type CborValue = number | Uint8Array | string | CborValue[] | Map<CborValue, CborValue>
export type CborExtensionValue =
  | number
  | boolean
  | Uint8Array
  | string
  | CborExtensionValue[]
  | Map<CborExtensionValue, CborExtensionValue>

export type CosePublicKey =
  | { readonly kind: 'p256'; readonly uncompressedPoint: Uint8Array }
  | { readonly kind: 'ed25519'; readonly publicKey: Uint8Array }

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

const P256_P = 2n ** 256n - 2n ** 224n + 2n ** 192n + 2n ** 96n - 1n
const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn

const ED25519_P = 2n ** 255n - 19n
const ED25519_D = 0x52036cee2b6ffe738cc740797779e89800700a4d4141d8ab75eb4dca135978a3n
const ED25519_Y8 = 0x5fc536d880238b13933c6d305acdfd5f098eff289f4c345b027b2c28f95e826n
const ED25519_SMALL_ORDER = [0n, 1n, ED25519_P - 1n, ED25519_Y8, ED25519_P - ED25519_Y8]

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.length, b.length)
  for (let i = 0; i < len; i++) {
    const diff = a[i]! - b[i]!
    if (diff !== 0) return diff
  }
  return a.length - b.length
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let out = 0n
  for (const byte of bytes) out = (out << 8n) | BigInt(byte)
  return out
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n
  let b = ((base % mod) + mod) % mod
  let e = exp
  while (e > 0n) {
    if ((e & 1n) === 1n) result = (result * b) % mod
    b = (b * b) % mod
    e >>= 1n
  }
  return result
}

function validateP256Point(xBytes: Uint8Array, yBytes: Uint8Array): void {
  const x = bytesToBigInt(xBytes)
  const y = bytesToBigInt(yBytes)
  if (x >= P256_P || y >= P256_P) {
    throw new Error('EC2 P-256 COSE_Key coordinate exceeds curve prime.')
  }
  const lhs = (y * y) % P256_P
  const rhs = (((((x * x) % P256_P) * x - 3n * x + P256_B) % P256_P) + P256_P) % P256_P
  if (lhs !== rhs) {
    throw new Error('EC2 P-256 COSE_Key point is not on the curve.')
  }
}

function validateEd25519Point(point: Uint8Array): void {
  const sign = point[31]! >> 7
  const y = bytesToBigInt(Uint8Array.from(point, (_, i) => point[31 - i]! & (i === 0 ? 0x7f : 0xff)))
  if (y >= ED25519_P || (sign === 1 && (y === 1n || y === ED25519_P - 1n))) {
    throw new Error('OKP Ed25519 COSE_Key point is not in canonical form.')
  }
  if (ED25519_SMALL_ORDER.includes(y)) {
    throw new Error('OKP Ed25519 COSE_Key point is a point of small order.')
  }
  const y2 = (y * y) % ED25519_P
  const u = (y2 - 1n + ED25519_P) % ED25519_P
  const v = (ED25519_D * y2 + 1n) % ED25519_P
  if (modPow((u * v) % ED25519_P, (ED25519_P - 1n) >> 1n, ED25519_P) !== 1n) {
    throw new Error('OKP Ed25519 COSE_Key point is not on the curve.')
  }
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

function decodeItem(
  bytes: Uint8Array,
  pos: number,
  depth: number,
  maxDepth: number,
  allowBooleans: boolean,
): { value: CborExtensionValue; next: number } {
  if (pos >= bytes.length) throw new Error('The CBOR input is cut short.')
  const initial = bytes[pos++]!
  const major = initial >> 5
  const ai = initial & 0x1f

  if (major === 6) {
    throw new Error('CBOR tags are not allowed.')
  }
  if (major === 7) {
    if (allowBooleans && ai === 20) return { value: false, next: pos }
    if (allowBooleans && ai === 21) return { value: true, next: pos }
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
    if (nextDepth > maxDepth) {
      throw new Error(`CBOR nesting depth exceeds maximum (${maxDepth}).`)
    }
    if (arg > bytes.length - next) throw new Error('The CBOR array is cut short.')
    const out: CborExtensionValue[] = []
    let at = next
    for (let i = 0; i < arg; i++) {
      const item = decodeItem(bytes, at, nextDepth, maxDepth, allowBooleans)
      out.push(item.value)
      at = item.next
    }
    return { value: out, next: at }
  }

  // major === 5 (map)
  const nextDepth = depth + 1
  if (nextDepth > maxDepth) {
    throw new Error(`CBOR nesting depth exceeds maximum (${maxDepth}).`)
  }
  if (arg > Math.floor((bytes.length - next) / 2)) throw new Error('The CBOR map is cut short.')
  const out = new Map<CborExtensionValue, CborExtensionValue>()
  let prevKeyBytes: Uint8Array | null = null
  let at = next
  for (let i = 0; i < arg; i++) {
    const keyStart = at
    const keyItem = decodeItem(bytes, at, nextDepth, maxDepth, allowBooleans)
    const rawKeyBytes = bytes.subarray(keyStart, keyItem.next)
    if (prevKeyBytes !== null) {
      const cmp = compareBytes(prevKeyBytes, rawKeyBytes)
      if (cmp === 0) {
        throw new Error('The CBOR map contains duplicate keys.')
      }
      if (cmp > 0) {
        throw new Error('The CBOR map keys are not in canonical RFC 8949 deterministic order.')
      }
    }
    prevKeyBytes = rawKeyBytes
    const valItem = decodeItem(bytes, keyItem.next, nextDepth, maxDepth, allowBooleans)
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
  const { value, next } = decodeItem(bytes, 0, 0, MAX_CBOR_DEPTH, false)
  if (next !== bytes.length) {
    throw new Error('The CBOR input has trailing bytes.')
  }
  return value as CborValue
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

function validateCoseKeyMap(decoded: CborExtensionValue): CosePublicKey {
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
    validateP256Point(x, y)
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
    validateEd25519Point(x)
    return { kind: 'ed25519', publicKey: x }
  }

  throw new Error('Unsupported COSE_Key key type.')
}

/**
 * Strictly decodes a canonical CBOR `COSE_Key` at the start of `bytes`, returning the decoded key
 * and the exact number of bytes consumed so callers can verify either zero trailing bytes (when
 * `ED` is clear) or canonical trailing CTAP2 extensions (when `ED` is set).
 */
export function decodeCoseKeyPrefix(bytes: Uint8Array): { coseKey: CosePublicKey; bytesConsumed: number } {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new Error('Empty CBOR input.')
  }
  const { value, next } = decodeItem(bytes, 0, 0, MAX_CBOR_DEPTH, false)
  return { coseKey: validateCoseKeyMap(value), bytesConsumed: next }
}

/**
 * Strictly decodes a canonical CBOR `COSE_Key` with zero trailing bytes.
 *
 * Accepts only the two FIDO2 CTAP hardware key suites used by XP Scapes:
 * - EC2 P-256 (`kty: 2, alg: -7, crv: 1, x: 32 bytes, y: 32 bytes`)
 * - OKP Ed25519 (`kty: 1, alg: -8, crv: 6, x: 32 bytes`)
 */
export function decodeCoseKey(bytes: Uint8Array): CosePublicKey {
  const { coseKey, bytesConsumed } = decodeCoseKeyPrefix(bytes)
  if (bytesConsumed !== bytes.length) {
    throw new Error('The CBOR input has trailing bytes.')
  }
  return coseKey
}

/**
 * Strictly decodes canonical CTAP2 `authenticatorData` extension bytes when the `ED` (`0x80`) flag is set.
 * Requires a non-empty RFC 8949 canonical CBOR map (`1..256` bytes) whose top-level keys are non-empty
 * UTF-8 text strings, with bounded nesting depth (`<= 3`), booleans (`false`/`true`) allowed for
 * standard FIDO2 extensions (`credProtect`, `hmac-secret`, `minPinLength`), and zero trailing bytes.
 */
export function decodeAuthenticatorExtensions(bytes: Uint8Array): Map<string, CborExtensionValue> {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new Error('The authenticatorData ED flag is set but extension data is missing.')
  }
  if (bytes.length > MAX_ATTESTATION_EXTENSIONS_BYTES) {
    throw new Error(`The authenticatorData extension data exceeds ${MAX_ATTESTATION_EXTENSIONS_BYTES} bytes.`)
  }
  if (bytes[0]! >> 5 !== 5) {
    throw new Error('The authenticatorData extension data must be a CBOR map.')
  }
  const { value, next } = decodeItem(bytes, 0, 0, MAX_EXTENSION_CBOR_DEPTH, true)
  if (next !== bytes.length) {
    throw new Error('The authenticatorData extension data has trailing bytes.')
  }
  if (!(value instanceof Map) || value.size === 0) {
    throw new Error('The authenticatorData extension map must not be empty.')
  }
  const out = new Map<string, CborExtensionValue>()
  for (const [k, v] of value) {
    if (typeof k !== 'string' || k.length === 0) {
      throw new Error('The authenticatorData extension keys must be non-empty UTF-8 text strings.')
    }
    out.set(k, v)
  }
  return out
}
