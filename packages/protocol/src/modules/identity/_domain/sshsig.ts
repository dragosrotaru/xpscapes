/**
 * Checks a signature in the OpenSSH format (SSHSIG) with WebCrypto only, so a browser and a Node tool check it
 * the same way. The format is in OpenSSH's PROTOCOL.sshsig and PROTOCOL.u2f files.
 *
 * Rules that the tests hold:
 * - The reader already holds the key of the person. The key inside a signature is input from a stranger: it is
 *   compared byte for byte and never trusted.
 * - Each purpose has its own namespace, so a signature for one purpose never passes for another.
 * - A hardware key says in a flags byte if a person touched it (UP) and gave a PIN or a finger (UV). The flags
 *   are inside the signed bytes. `ssh-keygen -Y verify` accepts a signature with no touch; this reader does not,
 *   unless the policy allows it. Only this check makes "a person was present" true.
 * - A hybrid key signs with ML-DSA-44 and Ed25519. Both halves must be good.
 * - Each key has one form (`readKeyBlob`). A second encoding of the same key is refused where a key line, a key
 *   blob or a signature is read, so "the same key" is equality of key lines everywhere.
 * - Each signature has one form (`signatureForm`): the armor that `ssh-keygen -Y sign` writes and signature bytes
 *   in their one form. The reader checks it first and refuses each other spelling with `SIGNATURE_FORM_TEXT`.
 */

export const SK_ED25519 = 'sk-ssh-ed25519@openssh.com'
export const SK_P256 = 'sk-ecdsa-sha2-nistp256@openssh.com'
export const ED25519 = 'ssh-ed25519'
/** The hybrid post-quantum key (ML-DSA-44 and Ed25519), as OpenSSH 10.6 and later name it. */
export const MLDSA44_ED25519 = 'ssh-mldsa44-ed25519'
/** Active Key Log v1 / Policy v1 key types. */
export const KEY_TYPES = [ED25519, SK_ED25519, SK_P256, MLDSA44_ED25519] as const
export type KeyType = (typeof KEY_TYPES)[number]

/** The hybrid NIST Category 3 post-quantum key (ML-DSA-65 and Ed25519). */
export const XPS_MLDSA65_ED25519 = 'xps-mldsa65-ed25519'
/** The lattice-independent NIST Category 3 post-quantum key (SLH-DSA-SHAKE-192s). */
export const XPS_SLHDSA_SHAKE_192S = 'xps-slhdsa-shake-192s'
/** Narrow browser-mediated WebAuthn P-256 passkey (strictly separate from FIDO2 CTAP hardware keys). */
export const WEBAUTHN_SK_P256 = 'webauthn-sk-ecdsa-sha2-nistp256@openssh.com'
/** All key types that this SSHSIG reader can parse and verify. */
export const ALL_KEY_TYPES = [...KEY_TYPES, XPS_MLDSA65_ED25519, XPS_SLHDSA_SHAKE_192S, WEBAUTHN_SK_P256] as const
export type AnyKeyType = (typeof ALL_KEY_TYPES)[number]

/** The one application of a hardware key that signs XP Scapes records: `ssh-keygen -O application=ssh:xpscapes`. */
export const XPSCAPES_APPLICATION = 'ssh:xpscapes'

/** The person touched the key. */
export const PRESENT = 0x01
/** The key checked a PIN or a finger. */
export const VERIFIED = 0x04
/** WebAuthn attested credential data flag (must be clear in assertions). */
const WEBAUTHN_AT = 0x40
/** WebAuthn extension data included flag (must match non-empty extensions). */
const WEBAUTHN_ED = 0x80

/** Strict WebAuthn field byte limits (docs/packages/protocol/suites-and-attestation.md). */
export const MAX_WEBAUTHN_ORIGIN_BYTES = 256
export const MAX_WEBAUTHN_CLIENT_DATA_BYTES = 1024
export const MAX_WEBAUTHN_EXTENSIONS_BYTES = 256

export type Policy = {
  /** The purpose, as `xpscapes-release@1`. A signature for another purpose fails. */
  namespace: string
  /** The public key blob that the reader holds for this person: the base64 field of a `.pub` line, decoded. */
  key: Uint8Array
  /** The application that a hardware key must have, as `XPSCAPES_APPLICATION`. */
  application: string
  /** Require the touch of a hardware key. True unless set to false. */
  present?: boolean
  /** Require a PIN or a finger on a hardware key. */
  verified?: boolean
  /** The highest counter that the reader saw for this key. A signature must have a higher one. */
  counterAbove?: number
  /**
   * Allowed WebAuthn RP IDs (for example `['localhost']`). Defaults to `[]` (refuses all WebAuthn passkeys unless
   * the caller explicitly opts in).
   */
  allowedWebAuthnRpIds?: readonly string[]
}

export type Result =
  | { status: 'valid'; type: AnyKeyType; flags?: number; counter?: number }
  | { status: 'invalid'; reason: string }
  /** The signature can be good, but this reader cannot check one of its parts, as ML-DSA in an older browser. */
  | { status: 'unsupported'; reason: string }

/**
 * The name that OpenSSH 10.5 gave the hybrid type. The two names sign the same bytes, so one key would have two
 * lines. The protocol knows one name and refuses this one with `OLD_HYBRID_TEXT`.
 */
const OLD_HYBRID = 'ssh-mldsa44-ed25519@openssh.com'
const OLD_HYBRID_TEXT = `The key type ${OLD_HYBRID} is not allowed. Make the key again with OpenSSH 10.6 or later.`

const text = new TextEncoder()
// `ignoreBOM` keeps a byte-order mark at the start as a character. A decoder that removes it reads a field with the
// mark and the field without it as one text, so the exact text checks of a key and a signature pass for both.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

class Reader {
  // Plain fields: Node runs the tools with type stripping, which cannot read a parameter property.
  private at = 0
  private readonly bytes: Uint8Array
  private readonly view: DataView
  private readonly what: string
  constructor(bytes: Uint8Array, what = 'signature') {
    this.bytes = bytes
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    this.what = what
  }
  take(n: number): Uint8Array {
    if (n < 0 || this.at + n > this.bytes.length) throw new Error(`The ${this.what} is cut short.`)
    const out = this.bytes.subarray(this.at, this.at + n)
    this.at += n
    return out
  }
  u32(): number {
    const at = this.at
    this.take(4)
    return this.view.getUint32(at)
  }
  string(): Uint8Array {
    return this.take(this.u32())
  }
  word(): string {
    return utf8.decode(this.string())
  }
  byte(): number {
    return this.take(1)[0]!
  }
  end(): void {
    if (this.at !== this.bytes.length) throw new Error(`The ${this.what} has bytes after its end.`)
  }
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

function u32(n: number): Uint8Array {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, n)
  return out
}

/** An SSH string: its length and its bytes. */
function sshString(bytes: Uint8Array | string): Uint8Array {
  const b = typeof bytes === 'string' ? text.encode(bytes) : bytes
  return concat(u32(b.length), b)
}

function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!
  return diff === 0
}

async function digest(algorithm: 'SHA-256' | 'SHA-512', bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest(algorithm, bytes as Uint8Array<ArrayBuffer>))
}

/**
 * A positive SSH `mpint` as a fixed number of bytes, for WebCrypto ECDSA. Only for a number that the form check
 * (`signatureForm`) accepted: a minimal positive integer below the order of the curve, so it fits.
 */
function fixed(mpint: Uint8Array, size: number): Uint8Array {
  const body = mpint[0] === 0 ? mpint.subarray(1) : mpint
  const out = new Uint8Array(size)
  out.set(body, size - body.length)
  return out
}

/** The standard base64 of `bytes`, with `=` padding. */
function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}

/** Standard base64url (RFC 4648 Section 5) with no `=` padding, for WebAuthn challenges. */
function toBase64UrlNoPad(bytes: Uint8Array): string {
  return toBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

/**
 * The bytes of a base64 text in its one form: the standard alphabet, `=` padding, unused bits zero. Else nothing.
 * The text is encoded again and compared, so each other spelling of the same bytes is refused.
 */
export function strictBase64(value: string): Uint8Array | undefined {
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return undefined
  let binary: string
  try {
    binary = atob(value)
  } catch {
    return undefined
  }
  const out = Uint8Array.from(binary, (c) => c.charCodeAt(0))
  return toBase64(out) === value ? out : undefined
}

/** The bytes of the base64 of a key line, in strict canonical RFC 4648 form. */
function keyBase64(textValue: string): Uint8Array {
  const out = strictBase64(textValue)
  if (out === undefined) throw new Error('The key is not base64.')
  return out
}

/** A number from big-endian bytes. */
function big(bytes: Uint8Array): bigint {
  let n = 0n
  for (const byte of bytes) n = (n << 8n) | BigInt(byte)
  return n
}

const ED25519_P = 2n ** 255n - 19n
const P256_P = 2n ** 256n - 2n ** 224n + 2n ** 192n + 2n ** 96n - 1n
const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn

/** The y coordinate of a point of order 8. The 8 points of small order have y = 0, 1, -1 or +-this number. */
const ED25519_Y8 = 0x5fc536d880238b13933c6d305acdfd5f098eff289f4c345b027b2c28f95e826n
const SMALL_ORDER = [0n, 1n, ED25519_P - 1n, ED25519_Y8, ED25519_P - ED25519_Y8]

/**
 * An Ed25519 point in its one encoding: 32 bytes, the y coordinate below the prime, and no sign bit when x is
 * zero (y = 1 or y = -1). Each other encoding names a point that has a canonical encoding too. A point of small
 * order (the identity point, for example) is no key: a signature with S = 0 checks for each message, so any person
 * could sign for it and a key log could name a device that nobody holds.
 */
function edwardsPoint(point: Uint8Array): void {
  if (point.length !== 32) throw new Error('An Ed25519 key must have 32 bytes.')
  const sign = point[31]! >> 7
  const y = big(Uint8Array.from(point, (_, i) => point[31 - i]! & (i === 0 ? 0x7f : 0xff)))
  if (y >= ED25519_P || (sign === 1 && (y === 1n || y === ED25519_P - 1n)))
    throw new Error('The Ed25519 key is not in its one canonical form.')
  if (SMALL_ORDER.includes(y)) throw new Error('The Ed25519 key is a point of small order. Any person can sign for it.')
}

/**
 * A P-256 point in its one encoding: uncompressed (65 bytes, first byte 0x04), each coordinate below the prime,
 * on the curve. A compressed or hybrid point is a second encoding of a point; the point at infinity is no key.
 */
function p256Point(point: Uint8Array): void {
  if (point.length !== 65 || point[0] !== 0x04)
    throw new Error('A P-256 key must have its point uncompressed: 65 bytes that start with 0x04.')
  const x = big(point.subarray(1, 33))
  const y = big(point.subarray(33))
  if (x >= P256_P || y >= P256_P || (y * y - (x * x * x - 3n * x + P256_B)) % P256_P !== 0n)
    throw new Error('The P-256 point is not on the curve.')
}

const WEBAUTHN_RP_ID = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/
const ONLY_DIGITS_AND_DOTS = /^[0-9.]+$/

/**
 * Canonical WebAuthn RP ID: lowercase ASCII DNS hostname, 1 to 253 bytes, each label 1 to 63 bytes,
 * no whitespace, no control characters, no scheme/port/path, and no IP address literal.
 */
function validWebAuthnRpId(rpId: string): boolean {
  return rpId.length > 0 && rpId.length <= 253 && WEBAUTHN_RP_ID.test(rpId) && !ONLY_DIGITS_AND_DOTS.test(rpId)
}

/**
 * Checks that a WebAuthn origin is a canonical serialized HTTP(S) origin with exact host equality to `rpId`:
 * - no credentials, path, trailing slash, query, fragment, whitespace, control bytes, BOM, or default/zero port;
 * - `http:` is permitted only when `rpId === 'localhost'`; all other RP IDs require `https:`;
 * - `url.hostname === rpId` (rejects subdomains and host-spoofing variants).
 */
export function originMatchesRpId(origin: string, rpId: string): boolean {
  if (!validWebAuthnRpId(rpId)) return false
  if (origin.length === 0 || origin.length > MAX_WEBAUTHN_ORIGIN_BYTES) return false
  for (let i = 0; i < origin.length; i++) {
    const code = origin.charCodeAt(i)
    if (code <= 0x20 || code === 0x7f || code === 0xfeff) return false
  }
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  if (url.origin !== origin) return false
  if (url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '')
    return false
  if (url.port === '0') return false
  const allowedProtocol =
    rpId === 'localhost' ? url.protocol === 'http:' || url.protocol === 'https:' : url.protocol === 'https:'
  if (!allowedProtocol) return false
  return url.hostname === rpId
}

const MAX_WEBAUTHN_JSON_DEPTH = 8
const DUPLICATE_JSON_KEY_TEXT = 'The WebAuthn clientDataJSON contains duplicate keys.'

/**
 * Strict RFC 8259 recursive-descent JSON parser with bounded nesting depth and zero duplicate object keys
 * at every nesting level. Rejects BOM, non-RFC whitespace, unescaped control bytes, trailing tokens, and
 * duplicate member names (including Unicode-escaped duplicates).
 */
function parseStrictJson(input: string): unknown {
  let at = 0
  let depth = 0
  const len = input.length

  const skipWs = (): void => {
    while (at < len) {
      const c = input.charCodeAt(at)
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) at++
      else break
    }
  }

  const parseString = (): string => {
    if (input.charCodeAt(at) !== 0x22) throw new Error('expected quote')
    at++
    let out = ''
    while (at < len) {
      const c = input.charCodeAt(at)
      if (c === 0x22) {
        at++
        return out
      }
      if (c < 0x20) throw new Error('unescaped control')
      if (c === 0x5c) {
        at++
        if (at >= len) throw new Error('cut escape')
        const esc = input.charCodeAt(at)
        at++
        if (esc === 0x22) out += '"'
        else if (esc === 0x5c) out += '\\'
        else if (esc === 0x2f) out += '/'
        else if (esc === 0x62) out += '\b'
        else if (esc === 0x66) out += '\f'
        else if (esc === 0x6e) out += '\n'
        else if (esc === 0x72) out += '\r'
        else if (esc === 0x74) out += '\t'
        else if (esc === 0x75) {
          if (at + 4 > len) throw new Error('cut unicode escape')
          const hexText = input.slice(at, at + 4)
          if (!/^[0-9a-fA-F]{4}$/.test(hexText)) throw new Error('bad unicode escape')
          out += String.fromCharCode(parseInt(hexText, 16))
          at += 4
        } else {
          throw new Error('bad escape')
        }
      } else {
        out += input[at]!
        at++
      }
    }
    throw new Error('unterminated string')
  }

  const parseNumber = (): number => {
    const start = at
    if (input.charCodeAt(at) === 0x2d) at++
    if (at >= len) throw new Error('bad number')
    const first = input.charCodeAt(at)
    if (first === 0x30) {
      at++
      if (at < len && input.charCodeAt(at) >= 0x30 && input.charCodeAt(at) <= 0x39) throw new Error('leading zero')
    } else if (first >= 0x31 && first <= 0x39) {
      at++
      while (at < len && input.charCodeAt(at) >= 0x30 && input.charCodeAt(at) <= 0x39) at++
    } else {
      throw new Error('bad number')
    }
    if (at < len && input.charCodeAt(at) === 0x2e) {
      at++
      const fracStart = at
      while (at < len && input.charCodeAt(at) >= 0x30 && input.charCodeAt(at) <= 0x39) at++
      if (at === fracStart) throw new Error('bad fraction')
    }
    if (at < len && (input.charCodeAt(at) === 0x65 || input.charCodeAt(at) === 0x45)) {
      at++
      if (at < len && (input.charCodeAt(at) === 0x2b || input.charCodeAt(at) === 0x2d)) at++
      const expStart = at
      while (at < len && input.charCodeAt(at) >= 0x30 && input.charCodeAt(at) <= 0x39) at++
      if (at === expStart) throw new Error('bad exponent')
    }
    return Number(input.slice(start, at))
  }

  const parseValue = (): unknown => {
    skipWs()
    if (at >= len) throw new Error('unexpected end')
    const c = input.charCodeAt(at)
    if (c === 0x7b) return parseObject()
    if (c === 0x5b) return parseArray()
    if (c === 0x22) return parseString()
    if (c === 0x2d || (c >= 0x30 && c <= 0x39)) return parseNumber()
    if (input.startsWith('true', at)) {
      at += 4
      return true
    }
    if (input.startsWith('false', at)) {
      at += 5
      return false
    }
    if (input.startsWith('null', at)) {
      at += 4
      return null
    }
    throw new Error('unexpected token')
  }

  const parseObject = (): Record<string, unknown> => {
    depth++
    if (depth > MAX_WEBAUTHN_JSON_DEPTH) throw new Error('too deep')
    at++
    skipWs()
    const obj = Object.create(null) as Record<string, unknown>
    const seen = new Set<string>()
    if (at < len && input.charCodeAt(at) === 0x7d) {
      at++
      depth--
      return obj
    }
    while (true) {
      skipWs()
      const key = parseString()
      if (seen.has(key)) throw new Error(DUPLICATE_JSON_KEY_TEXT)
      seen.add(key)
      skipWs()
      if (at >= len || input.charCodeAt(at) !== 0x3a) throw new Error('expected colon')
      at++
      obj[key] = parseValue()
      skipWs()
      if (at >= len) throw new Error('unterminated object')
      const sep = input.charCodeAt(at)
      if (sep === 0x7d) {
        at++
        depth--
        return obj
      }
      if (sep !== 0x2c) throw new Error('expected comma')
      at++
    }
  }

  const parseArray = (): unknown[] => {
    depth++
    if (depth > MAX_WEBAUTHN_JSON_DEPTH) throw new Error('too deep')
    at++
    skipWs()
    const arr: unknown[] = []
    if (at < len && input.charCodeAt(at) === 0x5d) {
      at++
      depth--
      return arr
    }
    while (true) {
      arr.push(parseValue())
      skipWs()
      if (at >= len) throw new Error('unterminated array')
      const sep = input.charCodeAt(at)
      if (sep === 0x5d) {
        at++
        depth--
        return arr
      }
      if (sep !== 0x2c) throw new Error('expected comma')
      at++
    }
  }

  const value = parseValue()
  skipWs()
  if (at !== len) throw new Error('trailing tokens')
  return value
}

/** The parts of a key blob. `key` is the raw public key: the Ed25519 point, the P-256 point or the PQ keys. */
export type KeyParts = { type: string; key: Uint8Array; application?: string }

/**
 * Reads a key blob of a known type in its one form, so one key has one blob and one key line:
 * - the name of OpenSSH 10.5 for the hybrid type is refused (the protocol knows only `MLDSA44_ED25519`);
 * - each field is a 32-bit length and its bytes (the length field has one form), and no byte follows the last
 *   field;
 * - an Ed25519 point (also the Ed25519 half of a hybrid key) is canonical; a P-256 point is uncompressed and on the
 *   curve, and its curve is `nistp256`;
 * - the ML-DSA-44 half of a hybrid key has 1312 bytes, the ML-DSA-65 half has 1952 bytes, and an SLH-DSA-SHAKE-192s
 *   key has 48 bytes;
 * - a WebAuthn passkey key has curve `nistp256`, an uncompressed on-curve P-256 point, and a canonical `rpId`.
 * A blob of another type gives only its type: no signature of such a key ever checks.
 */
export function readKeyBlob(blob: Uint8Array): KeyParts {
  const r = new Reader(blob, 'key')
  const type = r.word()
  if (type === OLD_HYBRID) throw new Error(OLD_HYBRID_TEXT)
  if (type === ED25519 || type === SK_ED25519) {
    const key = r.string()
    edwardsPoint(key)
    const application = type === SK_ED25519 ? r.word() : undefined
    r.end()
    return application === undefined ? { type, key } : { type, key, application }
  }
  if (type === SK_P256) {
    if (r.word() !== 'nistp256') throw new Error('The key uses a curve that is not allowed.')
    const key = r.string()
    p256Point(key)
    const application = r.word()
    r.end()
    return { type, key, application }
  }
  if (type === WEBAUTHN_SK_P256) {
    if (r.word() !== 'nistp256') throw new Error('The key uses a curve that is not allowed.')
    const key = r.string()
    p256Point(key)
    const rpId = r.word()
    r.end()
    if (!validWebAuthnRpId(rpId)) throw new Error('The WebAuthn key has an invalid RP ID.')
    return { type, key, application: rpId }
  }
  if (type === MLDSA44_ED25519) {
    const key = r.string()
    r.end()
    if (key.length !== 1312 + 32) throw new Error('The hybrid key has the wrong size.')
    edwardsPoint(key.subarray(1312))
    return { type, key }
  }
  if (type === XPS_MLDSA65_ED25519) {
    const key = r.string()
    r.end()
    if (key.length !== 1952 + 32) throw new Error('The hybrid key has the wrong size.')
    edwardsPoint(key.subarray(1952))
    return { type, key }
  }
  if (type === XPS_SLHDSA_SHAKE_192S) {
    const key = r.string()
    r.end()
    if (key.length !== 48) throw new Error('The SLH-DSA key has the wrong size.')
    return { type, key }
  }
  return { type, key: blob }
}

/** The key type and the blob of a `.pub` line: `ssh-ed25519 AAAA... comment`. The base64 and blob are in their one form. */
export function readPublicKey(line: string): { type: string; blob: Uint8Array } {
  if (typeof line !== 'string') throw new Error('A public key line has a type and a key.')
  const trimmed = line.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '')
  const [type, data] = trimmed ? trimmed.split(/[ \t\r\n]+/) : []
  if (!type || !data) throw new Error('A public key line has a type and a key.')
  if (type === OLD_HYBRID) throw new Error(OLD_HYBRID_TEXT)
  const blob = keyBase64(data)
  if (readKeyBlob(blob).type !== type) throw new Error('The key does not have the type of its line.')
  return { type, blob }
}

/** The fingerprint as `ssh-keygen -l` shows it: `SHA256:` and the base64 of the hash, with no padding. */
export async function fingerprint(blob: Uint8Array): Promise<string> {
  const hash = await digest('SHA-256', blob)
  return 'SHA256:' + btoa(String.fromCharCode(...hash)).replace(/=+$/, '')
}

/** The refusal of each signature text that is not in its one form (`signatureForm`). */
export const SIGNATURE_FORM_TEXT = 'The signature is not in the form that ssh-keygen writes.'
/** The refusal of `canonicalSignature`. */
export const SIGNER_FORM_TEXT = 'The signer did not write an SSH signature in a known form.'

const BEGIN = '-----BEGIN SSH SIGNATURE-----'
const END = '-----END SSH SIGNATURE-----'
/** The length of a base64 line of the armor, as `ssh-keygen -Y sign` writes it. */
const LINE = 70
const MAGIC = text.encode('SSHSIG')
/** The software P-256 type. It is not an allowed key type, but its signature field has the form of the hardware one. */
const P256 = 'ecdsa-sha2-nistp256'

/** The order of the Ed25519 group: S of a signature is below it. */
const ED25519_L = 2n ** 252n + 27742317777372353535851937790883648493n
/** The order of the P-256 curve. */
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n
/** The highest s of the one form ("low s"). */
const P256_HALF = (P256_N - 1n) / 2n

/**
 * The armor of a signature blob, as `ssh-keygen -Y sign` writes it: the BEGIN line, the standard base64 of the
 * blob in lines of 70 characters (the last line 1 to 70), the END line, and LF after each line.
 */
export function armorSignature(blob: Uint8Array): string {
  const body = toBase64(blob)
  let out = BEGIN + '\n'
  for (let at = 0; at < body.length; at += LINE) out += body.slice(at, at + LINE) + '\n'
  return out + END + '\n'
}

/**
 * The blob of a signature text that is in the one armor form (`armorSignature` of its own blob, byte for byte),
 * else nothing. It does not look inside the blob.
 */
export function signatureBlob(armored: string): Uint8Array | undefined {
  if (typeof armored !== 'string') return undefined
  const head = BEGIN + '\n'
  const tail = '\n' + END + '\n'
  if (!armored.startsWith(head) || !armored.endsWith(tail) || armored.length <= head.length + tail.length)
    return undefined
  const blob = strictBase64(armored.slice(head.length, armored.length - tail.length).replaceAll('\n', ''))
  return blob !== undefined && blob.length > 0 && armorSignature(blob) === armored ? blob : undefined
}

/** Reads the fields of a blob for the form check. Each fault throws; the caller turns it into "not the form". */
class Fields {
  private at = 0
  private readonly bytes: Uint8Array
  constructor(bytes: Uint8Array) {
    this.bytes = bytes
  }
  take(n: number): Uint8Array {
    if (this.at + n > this.bytes.length) throw new Error('short')
    const out = this.bytes.subarray(this.at, this.at + n)
    this.at += n
    return out
  }
  u32(): number {
    const b = this.take(4)
    return ((b[0]! << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!) >>> 0
  }
  string(): Uint8Array {
    return this.take(this.u32())
  }
  rest(): Uint8Array {
    const out = this.bytes.subarray(this.at)
    this.at = this.bytes.length
    return out
  }
  end(): void {
    if (this.at !== this.bytes.length) throw new Error('long')
  }
}

const isName = (bytes: Uint8Array, name: string) => same(bytes, text.encode(name))

/** The outer fields of an SSHSIG blob: magic, version 1, key, namespace, reserved, hash name, signature. */
function blobFields(blob: Uint8Array) {
  const r = new Fields(blob)
  if (!same(r.take(6), MAGIC) || r.u32() !== 1) throw new Error('magic')
  const fields = {
    key: r.string(),
    namespace: r.string(),
    reserved: r.string(),
    hash: r.string(),
    signature: r.string(),
  }
  r.end()
  return fields
}

/** S of an Ed25519 signature (its last 32 bytes, little-endian) is below the group order. */
function edwardsScalar(signature: Uint8Array): boolean {
  return big(signature.subarray(32).toReversed()) < ED25519_L
}

/** A minimal positive SSH integer: no needless zero byte, no top bit in the first byte. */
function minimalPositive(mpint: Uint8Array): boolean {
  if (mpint.length === 0 || mpint[0]! & 0x80) return false
  return mpint[0] !== 0 || (mpint.length > 1 && (mpint[1]! & 0x80) !== 0)
}

/** The integer rule of P-256: r and s minimal and positive, 1 <= r <= n - 1, 1 <= s <= (n - 1) / 2. */
function p256Integers(field: Uint8Array): boolean {
  const r = new Fields(field)
  const rBytes = r.string()
  const sBytes = r.string()
  r.end()
  if (!minimalPositive(rBytes) || !minimalPositive(sBytes)) return false
  const rValue = big(rBytes)
  const sValue = big(sBytes)
  return rValue >= 1n && rValue < P256_N && sValue >= 1n && sValue <= P256_HALF
}

/** The signature field of a blob in its one form, for the types that the reader knows. Another type passes here. */
function signatureFieldForm(field: Uint8Array): boolean {
  const r = new Fields(field)
  const type = r.string()
  if (isName(type, ED25519) || isName(type, SK_ED25519)) {
    const signature = r.string()
    if (isName(type, SK_ED25519)) r.take(5)
    r.end()
    return signature.length === 64 && edwardsScalar(signature)
  }
  if (isName(type, SK_P256) || isName(type, P256)) {
    const integers = r.string()
    if (isName(type, SK_P256)) r.take(5)
    r.end()
    return p256Integers(integers)
  }
  if (isName(type, MLDSA44_ED25519)) {
    const signatures = r.string()
    r.end()
    return signatures.length === 2420 + 64 && edwardsScalar(signatures.subarray(2420))
  }
  if (isName(type, XPS_MLDSA65_ED25519)) {
    const signatures = r.string()
    r.end()
    return signatures.length === 3309 + 64 && edwardsScalar(signatures.subarray(3309))
  }
  if (isName(type, XPS_SLHDSA_SHAKE_192S)) {
    const signature = r.string()
    r.end()
    return signature.length === 16224
  }
  if (isName(type, WEBAUTHN_SK_P256)) {
    const integers = r.string()
    r.take(5) // flags (1 byte) + counter (4 bytes)
    const origin = r.string()
    const clientDataJSON = r.string()
    const extensions = r.string()
    r.end()
    return (
      p256Integers(integers) &&
      origin.length > 0 &&
      origin.length <= MAX_WEBAUTHN_ORIGIN_BYTES &&
      clientDataJSON.length > 0 &&
      clientDataJSON.length <= MAX_WEBAUTHN_CLIENT_DATA_BYTES &&
      extensions.length <= MAX_WEBAUTHN_EXTENSIONS_BYTES
    )
  }
  return true
}

/** The blob of a text in the one form of its armor, its blob and its signature bytes, else nothing. */
function formBlob(armored: string): Uint8Array | undefined {
  const blob = signatureBlob(armored)
  if (blob === undefined) return undefined
  try {
    return signatureFieldForm(blobFields(blob).signature) ? blob : undefined
  } catch {
    return undefined
  }
}

/**
 * True only when the text is in its one form: the armor that `ssh-keygen -Y sign` writes, an SSHSIG blob of
 * version 1 with no byte after its fields, and signature bytes in their one form (an Ed25519 S below the group
 * order; P-256 integers minimal, positive and with a low s). Pure: no key, no message, no clock. The guide:
 * docs/packages/protocol/policy-change.md.
 */
export function signatureForm(armored: string): boolean {
  return formBlob(armored) !== undefined
}

/**
 * Extracts the outer `namespace` and embedded public `key` blob from a one-form SSHSIG armored signature without
 * running any cryptographic verification. Returns `undefined` when the signature fails `signatureForm`.
 */
export function signatureEnvelope(armored: string): { namespace: string; key: Uint8Array } | undefined {
  const blob = formBlob(armored)
  if (blob === undefined) return undefined
  try {
    const fields = blobFields(blob)
    return { namespace: utf8.decode(fields.namespace), key: fields.key }
  } catch {
    return undefined
  }
}

const refuse = () => new Error(SIGNER_FORM_TEXT)

/**
 * A positive integer as a minimal SSH integer. A number below 1 has no such form: it throws, so a P-256 s at or above
 * the order (n - s is then not positive) is refused and never written as other bytes.
 */
function mpintOf(value: bigint): Uint8Array {
  if (value < 1n) throw new Error('not positive')
  let hexText = value.toString(16)
  if (hexText.length % 2) hexText = '0' + hexText
  const bytes = Uint8Array.from(hexText.match(/../g)!, (b) => parseInt(b, 16))
  return bytes[0]! & 0x80 ? concat(Uint8Array.of(0), bytes) : bytes
}

/**
 * The one form of a FRESH signature that this computer just made (the output of `ssh-keygen -Y sign`, or of a
 * signer of the companion app). It takes the BEGIN line, base64 lines of any length, the END line, with LF or
 * CR LF and with or without a final line end, and nothing else. It writes the P-256 integers again as minimal
 * positive integers with a low s (n - s when s is high), and refuses a negative integer. It throws
 * `SIGNER_FORM_TEXT` when the input is not such a text or the result is not `signatureForm`.
 *
 * Never call it on a text of another person (a join of another owner, a proof, a key log): a change of those bytes
 * changes an ID. A reader refuses such a text; nobody repairs it.
 */
export function canonicalSignature(armored: string): string {
  if (typeof armored !== 'string') throw refuse()
  const match =
    /^-----BEGIN SSH SIGNATURE-----\r?\n((?:[A-Za-z0-9+/=]+\r?\n)+)-----END SSH SIGNATURE-----(?:\r?\n)?$/.exec(armored)
  if (!match) throw refuse()
  const blob = strictBase64(match[1]!.replace(/\r?\n/g, ''))
  if (blob === undefined) throw refuse()
  let out = blob
  try {
    const fields = blobFields(blob)
    const r = new Fields(fields.signature)
    const type = r.string()
    if (isName(type, SK_P256) || isName(type, P256) || isName(type, WEBAUTHN_SK_P256)) {
      const integers = new Fields(r.string())
      const rest = isName(type, WEBAUTHN_SK_P256) ? r.rest() : r.take(isName(type, SK_P256) ? 5 : 0)
      r.end()
      const values = [integers.string(), integers.string()].map((mpint) => {
        if (mpint.length > 0 && mpint[0]! & 0x80) throw new Error('negative')
        return big(mpint)
      })
      integers.end()
      const [rValue, sValue] = values as [bigint, bigint]
      const low = sValue > P256_HALF ? P256_N - sValue : sValue
      const signature = concat(
        sshString(type),
        sshString(concat(sshString(mpintOf(rValue)), sshString(mpintOf(low)))),
        rest,
      )
      out = concat(
        MAGIC,
        u32(1),
        sshString(fields.key),
        sshString(fields.namespace),
        sshString(fields.reserved),
        sshString(fields.hash),
        sshString(signature),
      )
    }
  } catch {
    throw refuse()
  }
  const result = armorSignature(out)
  if (!signatureForm(result)) throw refuse()
  return result
}

/**
 * ASN.1 DER SubjectPublicKeyInfo prefix for FIPS 205 SLH-DSA-SHAKE-192s (OID 2.16.840.1.101.3.4.3.28)
 * followed by a 48-byte BIT STRING (`03 31 00` + 48 raw public key bytes = 66 bytes total).
 */
const SLHDSA_SHAKE_192S_SPKI_PREFIX = Uint8Array.from([
  0x30, 0x40, 0x30, 0x0b, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x03, 0x1c, 0x03, 0x31, 0x00,
])

type NodeCryptoModule = {
  createPublicKey: (input: { key: Uint8Array; format: 'der'; type: 'spki' }) => unknown
  verify: (
    algorithm: null,
    data: Uint8Array,
    key: { key: unknown; context?: Uint8Array },
    signature: Uint8Array,
  ) => boolean
}

function getNodeCrypto(): NodeCryptoModule | undefined {
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process
  if (typeof proc?.getBuiltinModule !== 'function') return undefined
  try {
    const mod = proc.getBuiltinModule('node:crypto') as Partial<NodeCryptoModule> | undefined
    if (typeof mod?.createPublicKey === 'function' && typeof mod?.verify === 'function') {
      return mod as NodeCryptoModule
    }
    return undefined
  } catch {
    return undefined
  }
}

let mldsa: Promise<boolean> | undefined
/** True when this WebCrypto can check ML-DSA-44. Node 24 can. Most browsers cannot yet. */
export function hasMlDsa(): Promise<boolean> {
  mldsa ??= crypto.subtle
    .generateKey({ name: 'ML-DSA-44' } as unknown as AlgorithmIdentifier, false, ['sign', 'verify'])
    .then(
      () => true,
      () => false,
    )
  return mldsa
}

let mldsa65Probe: Promise<boolean> | undefined
/** True when this WebCrypto can check ML-DSA-65. Node 24 can. Most browsers cannot yet. */
export function hasMlDsa65(): Promise<boolean> {
  mldsa65Probe ??= crypto.subtle
    .generateKey({ name: 'ML-DSA-65' } as unknown as AlgorithmIdentifier, false, ['sign', 'verify'])
    .then(
      () => true,
      () => false,
    )
  return mldsa65Probe
}

type SlhDsa192Backend = 'webcrypto' | 'node' | 'none'
let slhdsa192Probe: Promise<SlhDsa192Backend> | undefined
function slhDsa192Backend(): Promise<SlhDsa192Backend> {
  slhdsa192Probe ??= crypto.subtle
    .generateKey({ name: 'SLH-DSA-SHAKE-192s' } as unknown as AlgorithmIdentifier, false, ['sign', 'verify'])
    .then(
      () => 'webcrypto' as const,
      () => {
        const nc = getNodeCrypto()
        if (nc === undefined) return 'none' as const
        try {
          const probeKey = nc.createPublicKey({
            key: concat(SLHDSA_SHAKE_192S_SPKI_PREFIX, new Uint8Array(48)),
            format: 'der',
            type: 'spki',
          }) as { asymmetricKeyType?: string }
          return probeKey.asymmetricKeyType === 'slh-dsa-shake-192s' ? ('node' as const) : ('none' as const)
        } catch {
          return 'none' as const
        }
      },
    )
  return slhdsa192Probe
}

/** True when this runtime can check SLH-DSA-SHAKE-192s natively (WebCrypto or Node `node:crypto`). */
export function hasSlhDsa192(): Promise<boolean> {
  return slhDsa192Backend().then((mode) => mode !== 'none')
}

/** A post-quantum signature check that a runtime with no native check brings (ML-DSA-44, ML-DSA-65, or SLH-DSA-192s). */
export type PqVerifyCheck = (
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
  context: Uint8Array,
) => boolean | Promise<boolean>

/** A check of ML-DSA-44 that a runtime with no native check brings, as `provideMldsa44` takes it. */
export type Mldsa44Check = PqVerifyCheck

export type PqVerifiers = {
  readonly mldsa44?: PqVerifyCheck
  readonly mldsa65?: PqVerifyCheck
  readonly slhdsa192?: PqVerifyCheck
}

type PqSlot = keyof PqVerifiers
const PQ_SLOTS: readonly PqSlot[] = ['mldsa44', 'mldsa65', 'slhdsa192']
const PQ_LABEL: Record<PqSlot, string> = {
  mldsa44: 'ML-DSA-44',
  mldsa65: 'ML-DSA-65',
  slhdsa192: 'SLH-DSA-SHAKE-192s',
}

const providedPq: Partial<Record<PqSlot, PqVerifyCheck>> = {}
const checkedPq: Record<PqSlot, boolean> = {
  mldsa44: false,
  mldsa65: false,
  slhdsa192: false,
}

/**
 * Registers fallback post-quantum signature verifiers for runtimes that lack native checks (such as browsers).
 *
 * Security rules:
 * - Native checks always take precedence where available; a native failure is final.
 * - Each algorithm slot (`mldsa44`, `mldsa65`, `slhdsa192`) is lock-once and must be provided before the first check
 *   of a signature of that algorithm, so verification results never depend on later calls.
 * - Validation is atomic across all provided slots: if any slot fails validation, none are registered.
 * - Only strict `true` marks the check valid and strict `false` invalid; any other value, throw, or rejection gives
 *   `unsupported`.
 */
export function providePqVerifiers(verifiers: PqVerifiers): void {
  if (typeof verifiers !== 'object' || verifiers === null || Array.isArray(verifiers))
    throw new TypeError('Post-quantum verifiers must be an object.')
  for (const key of Object.keys(verifiers)) {
    if (!(PQ_SLOTS as readonly string[]).includes(key)) throw new TypeError(`Unknown post-quantum verifier: ${key}.`)
  }
  const entries: [PqSlot, PqVerifyCheck][] = []
  for (const slot of PQ_SLOTS) {
    if (!Object.hasOwn(verifiers, slot)) continue
    const fn: unknown = verifiers[slot]
    if (fn === undefined) continue
    if (typeof fn !== 'function') throw new TypeError(`A check of ${PQ_LABEL[slot]} must be a function.`)
    entries.push([slot, fn as PqVerifyCheck])
  }
  if (entries.length === 0) throw new TypeError('At least one post-quantum verifier function must be provided.')
  for (const [slot] of entries) {
    if (providedPq[slot] !== undefined) throw new Error(`A check of ${PQ_LABEL[slot]} was provided already.`)
  }
  for (const [slot] of entries) {
    if (checkedPq[slot]) throw new Error(`A check of ${PQ_LABEL[slot]} must be provided before the first check.`)
  }
  for (const [slot, fn] of entries) {
    providedPq[slot] = fn
  }
}

/**
 * Gives this reader a check of ML-DSA-44 for a runtime whose WebCrypto has none, as a page in an older browser.
 * Thin wrapper over `providePqVerifiers({ mldsa44: verify })`.
 */
export function provideMldsa44(verify: Mldsa44Check): void {
  if (typeof verify !== 'function') throw new TypeError('A check of ML-DSA-44 must be a function.')
  providePqVerifiers({ mldsa44: verify })
}

const unsupported = (reason = 'This reader cannot check the post-quantum half yet.'): Result => ({
  status: 'unsupported',
  reason,
})

/** Checks an armored SSHSIG signature of `message` against the policy. */
const invalid = (reason: string): Result => ({ status: 'invalid', reason })

async function runProvidedPqCheck(
  check: PqVerifyCheck | undefined,
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
  context: Uint8Array,
  type: AnyKeyType,
  invalidReason: string,
  unsupportedReason?: string,
): Promise<Result> {
  if (check === undefined) return unsupported(unsupportedReason)
  let good: unknown
  try {
    good = await check(publicKey.slice(), message.slice(), signature.slice(), context.slice())
  } catch {
    return unsupported(unsupportedReason)
  }
  // Strict: only `true` is good and only `false` is bad. Each other value says nothing about the signature.
  if (good === true) return { status: 'valid', type }
  if (good === false) return invalid(invalidReason)
  return unsupported(unsupportedReason)
}

async function verifyCompositeHybrid(
  type: typeof MLDSA44_ED25519 | typeof XPS_MLDSA65_ED25519,
  keys: Uint8Array,
  sigs: Uint8Array,
  data: Uint8Array,
  params: {
    readonly pqKeyBytes: number
    readonly pqSigBytes: number
    readonly label: string
    readonly webCryptoAlg: 'ML-DSA-44' | 'ML-DSA-65'
    readonly hasNative: () => Promise<boolean>
    readonly fallback: PqVerifyCheck | undefined
  },
): Promise<Result> {
  // Both keys sign the same bytes: a fixed prefix, a label, an empty context and the SHA-512 of the data.
  // This is the construction of the IETF composite signatures that OpenSSH uses.
  const signed = concat(
    text.encode('CompositeAlgorithmSignatures2025'),
    text.encode(params.label),
    new Uint8Array([0]),
    await digest('SHA-512', data),
  )
  const ed = await crypto.subtle.importKey(
    'raw',
    keys.subarray(params.pqKeyBytes) as Uint8Array<ArrayBuffer>,
    { name: 'Ed25519' },
    false,
    ['verify'],
  )
  if (
    !(await crypto.subtle.verify(
      { name: 'Ed25519' },
      ed,
      sigs.subarray(params.pqSigBytes) as Uint8Array<ArrayBuffer>,
      signed as Uint8Array<ArrayBuffer>,
    ))
  )
    return invalid('The classical half of the signature does not match the message.')
  const ctx = text.encode(params.label)
  if (!(await params.hasNative())) {
    return runProvidedPqCheck(
      params.fallback,
      keys.subarray(0, params.pqKeyBytes),
      signed,
      sigs.subarray(0, params.pqSigBytes),
      ctx,
      type,
      'The post-quantum half of the signature does not match the message.',
    )
  }
  const ml = await crypto.subtle.importKey(
    'raw-public' as 'raw',
    keys.subarray(0, params.pqKeyBytes) as Uint8Array<ArrayBuffer>,
    { name: params.webCryptoAlg } as unknown as AlgorithmIdentifier,
    false,
    ['verify'],
  )
  const verifyParams = { name: params.webCryptoAlg, context: ctx } as unknown as AlgorithmIdentifier
  if (
    !(await crypto.subtle.verify(
      verifyParams,
      ml,
      sigs.subarray(0, params.pqSigBytes) as Uint8Array<ArrayBuffer>,
      signed as Uint8Array<ArrayBuffer>,
    ))
  )
    return invalid('The post-quantum half of the signature does not match the message.')
  return { status: 'valid', type }
}

export async function verifySignature(armored: string, message: Uint8Array, policy: Policy): Promise<Result> {
  try {
    // The form comes first, with one text for each other spelling (docs/packages/protocol/policy-change.md). It is
    // synchronous, so it never delays the lock of `providePqVerifiers` / `provideMldsa44` below.
    const blob = formBlob(armored)
    if (blob === undefined) return invalid(SIGNATURE_FORM_TEXT)
    // Names are bytes: no field of the signature blob is decoded as text. Each name is compared with the bytes of
    // the expected word, so a name that is not UTF-8 gets the text of its own comparison.
    const r = new Reader(blob)
    r.take(10)
    const publicKey = r.string()
    const namespace = r.string()
    const reserved = r.string()
    const hashName = r.string()
    const signature = r.string()
    r.end()
    if (!same(publicKey, policy.key)) return invalid('The signature is from another key.')
    if (namespace.length === 0 || !isName(namespace, policy.namespace))
      return invalid('The signature is for another purpose.')
    if (reserved.length !== 0) return invalid('The signature has data in a reserved field.')
    if (!isName(hashName, 'sha512')) return invalid('The signature uses a hash that is not allowed.')

    // A second form of a key never reaches a check: the key and the type of the signature have one form each.
    const parts = readKeyBlob(publicKey)
    const type = parts.type
    // From here each answer is an answer for a post-quantum signature, also a refusal of its type, so a
    // fallback check for that algorithm cannot be provided after this point. The reader keeps the check that it has
    // now. This comes before the first await: a check that started never uses a check provided after its start.
    let check: PqVerifyCheck | undefined
    if (type === MLDSA44_ED25519) {
      checkedPq.mldsa44 = true
      check = providedPq.mldsa44
    } else if (type === XPS_MLDSA65_ED25519) {
      checkedPq.mldsa65 = true
      check = providedPq.mldsa65
    } else if (type === XPS_SLHDSA_SHAKE_192S) {
      checkedPq.slhdsa192 = true
      check = providedPq.slhdsa192
    }
    const hashed = await digest('SHA-512', message)
    const data = concat(
      text.encode('SSHSIG'),
      sshString(namespace),
      sshString(reserved),
      sshString(hashName),
      sshString(hashed),
    )
    const s = new Reader(signature)
    const signatureType = s.string()
    if (isName(signatureType, OLD_HYBRID)) return invalid(OLD_HYBRID_TEXT)
    if (!isName(signatureType, type)) return invalid('The signature and the key have different types.')

    if (type === ED25519) {
      const sig = s.string()
      s.end()
      const key = await crypto.subtle.importKey(
        'raw',
        parts.key as Uint8Array<ArrayBuffer>,
        { name: 'Ed25519' },
        false,
        ['verify'],
      )
      const good = await crypto.subtle.verify(
        { name: 'Ed25519' },
        key,
        sig as Uint8Array<ArrayBuffer>,
        data as Uint8Array<ArrayBuffer>,
      )
      return good ? { status: 'valid', type } : invalid('The signature does not match the message.')
    }

    if (type === SK_ED25519 || type === SK_P256) {
      const key = await crypto.subtle.importKey(
        'raw',
        parts.key as Uint8Array<ArrayBuffer>,
        type === SK_ED25519 ? { name: 'Ed25519' } : { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify'],
      )
      const algorithm: AlgorithmIdentifier | EcdsaParams =
        type === SK_ED25519 ? { name: 'Ed25519' } : { name: 'ECDSA', hash: 'SHA-256' }
      const application = parts.application!
      const field = s.string()
      const flags = s.byte()
      const counter = s.u32()
      s.end()
      let sig = field
      if (type === SK_P256) {
        const rs = new Reader(field)
        sig = concat(fixed(rs.string(), 32), fixed(rs.string(), 32))
        rs.end()
      }
      if (!policy.application) return invalid('The check names no application for a hardware key.')
      if (application !== policy.application) return invalid(`The key belongs to another application (${application}).`)
      // A hardware key never sees the message: it signs the hash of the application, the flags, the counter
      // and the hash of the data.
      const signed = concat(
        await digest('SHA-256', text.encode(application)),
        new Uint8Array([flags]),
        u32(counter),
        await digest('SHA-256', data),
      )
      const good = await crypto.subtle.verify(
        algorithm,
        key,
        sig as Uint8Array<ArrayBuffer>,
        signed as Uint8Array<ArrayBuffer>,
      )
      if (!good) return invalid('The signature does not match the message.')
      if (policy.present !== false && !(flags & PRESENT)) return invalid('Nobody touched the key.')
      if (policy.verified && !(flags & VERIFIED)) return invalid('The key did not check a PIN or a finger.')
      if (policy.counterAbove !== undefined && counter <= policy.counterAbove)
        return invalid('The counter of the key did not go up. The signature can be a copy.')
      return { status: 'valid', type, flags, counter }
    }

    if (type === WEBAUTHN_SK_P256) {
      const rpId = parts.application!
      const field = s.string()
      const flags = s.byte()
      const counter = s.u32()
      const originBytes = s.string()
      const clientDataBytes = s.string()
      const extensions = s.string()
      s.end()
      const allowedRpIds = Array.isArray(policy.allowedWebAuthnRpIds) ? policy.allowedWebAuthnRpIds : []
      if (!allowedRpIds.includes(rpId)) return invalid(`The WebAuthn RP ID (${rpId}) is not allowed.`)
      if ((flags & PRESENT) === 0) return invalid('Nobody touched the key.')
      if ((flags & VERIFIED) === 0) return invalid('The key did not check a PIN or a finger.')
      if ((flags & WEBAUTHN_AT) !== 0)
        return invalid('The WebAuthn signature must not include attested credential data.')
      const hasEd = (flags & WEBAUTHN_ED) !== 0
      const hasExt = extensions.length > 0
      if (hasEd !== hasExt) return invalid('The WebAuthn extension flag does not match the extensions field.')
      let sigOrigin: string
      try {
        sigOrigin = utf8.decode(originBytes)
      } catch {
        return invalid('The WebAuthn origin is not valid UTF-8.')
      }
      if (!originMatchesRpId(sigOrigin, rpId))
        return invalid(`The WebAuthn origin (${sigOrigin}) does not match the RP ID (${rpId}).`)
      let clientDataText: string
      try {
        clientDataText = utf8.decode(clientDataBytes)
      } catch {
        return invalid('The WebAuthn clientDataJSON is not valid UTF-8.')
      }
      let parsed: unknown
      try {
        parsed = parseStrictJson(clientDataText)
      } catch (error) {
        const reason = error instanceof Error ? error.message : ''
        return invalid(
          reason === DUPLICATE_JSON_KEY_TEXT
            ? DUPLICATE_JSON_KEY_TEXT
            : 'The WebAuthn clientDataJSON is not valid JSON.',
        )
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
        return invalid('The WebAuthn clientDataJSON is not a JSON object.')
      const clientData = parsed as Record<string, unknown>
      if (!Object.hasOwn(clientData, 'type') || clientData.type !== 'webauthn.get')
        return invalid('The WebAuthn clientDataJSON type must be webauthn.get.')
      if (
        !Object.hasOwn(clientData, 'origin') ||
        typeof clientData.origin !== 'string' ||
        clientData.origin !== sigOrigin
      )
        return invalid('The WebAuthn clientDataJSON origin does not match the signature origin.')
      if (Object.hasOwn(clientData, 'crossOrigin') && clientData.crossOrigin !== false)
        return invalid('The WebAuthn signature must not be cross-origin.')
      const expectedChallenge = toBase64UrlNoPad(data)
      if (!Object.hasOwn(clientData, 'challenge') || clientData.challenge !== expectedChallenge)
        return invalid('The WebAuthn challenge does not match the signed data.')
      // Enforce the exact W3C WebAuthn / OpenSSH serialized member order and zero whitespace in the required prefix.
      const requiredPrefix = `{"type":"webauthn.get","challenge":"${expectedChallenge}","origin":"${sigOrigin}"`
      const afterPrefix = clientDataText[requiredPrefix.length]
      if (!clientDataText.startsWith(requiredPrefix) || (afterPrefix !== '}' && afterPrefix !== ','))
        return invalid('The WebAuthn clientDataJSON does not start with the canonical prefix.')
      const rs = new Reader(field)
      const sig = concat(fixed(rs.string(), 32), fixed(rs.string(), 32))
      rs.end()
      const key = await crypto.subtle.importKey(
        'raw',
        parts.key as Uint8Array<ArrayBuffer>,
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify'],
      )
      const signed = concat(
        await digest('SHA-256', text.encode(rpId)),
        new Uint8Array([flags]),
        u32(counter),
        extensions,
        await digest('SHA-256', clientDataBytes),
      )
      const good = await crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        key,
        sig as Uint8Array<ArrayBuffer>,
        signed as Uint8Array<ArrayBuffer>,
      )
      if (!good) return invalid('The signature does not match the message.')
      if (policy.counterAbove !== undefined && counter <= policy.counterAbove)
        return invalid('The counter of the key did not go up. The signature can be a copy.')
      return { status: 'valid', type, flags, counter }
    }

    if (type === MLDSA44_ED25519) {
      const sigs = s.string()
      s.end()
      return verifyCompositeHybrid(type, parts.key, sigs, data, {
        pqKeyBytes: 1312,
        pqSigBytes: 2420,
        label: 'COMPSIG-MLDSA44-Ed25519-SHA512',
        webCryptoAlg: 'ML-DSA-44',
        hasNative: hasMlDsa,
        fallback: check,
      })
    }

    if (type === XPS_MLDSA65_ED25519) {
      const sigs = s.string()
      s.end()
      return verifyCompositeHybrid(type, parts.key, sigs, data, {
        pqKeyBytes: 1952,
        pqSigBytes: 3309,
        label: 'COMPSIG-MLDSA65-Ed25519-SHA512',
        webCryptoAlg: 'ML-DSA-65',
        hasNative: hasMlDsa65,
        fallback: check,
      })
    }

    if (type === XPS_SLHDSA_SHAKE_192S) {
      const sig = s.string()
      s.end()
      const ctx = text.encode(XPS_SLHDSA_SHAKE_192S)
      const backend = await slhDsa192Backend()
      if (backend === 'none') {
        return runProvidedPqCheck(
          check,
          parts.key,
          data,
          sig,
          ctx,
          type,
          'The signature does not match the message.',
          'This reader cannot check the post-quantum signature yet.',
        )
      }
      if (backend === 'webcrypto') {
        const key = await crypto.subtle.importKey(
          'raw-public' as 'raw',
          parts.key as Uint8Array<ArrayBuffer>,
          { name: 'SLH-DSA-SHAKE-192s' } as unknown as AlgorithmIdentifier,
          false,
          ['verify'],
        )
        const verifyParams = { name: 'SLH-DSA-SHAKE-192s', context: ctx } as unknown as AlgorithmIdentifier
        const good = await crypto.subtle.verify(
          verifyParams,
          key,
          sig as Uint8Array<ArrayBuffer>,
          data as Uint8Array<ArrayBuffer>,
        )
        return good ? { status: 'valid', type } : invalid('The signature does not match the message.')
      }
      const nc = getNodeCrypto()
      if (nc === undefined) return unsupported('This reader cannot check the post-quantum signature yet.')
      const spki = concat(SLHDSA_SHAKE_192S_SPKI_PREFIX, parts.key)
      const key = nc.createPublicKey({ key: spki, format: 'der', type: 'spki' })
      const good = nc.verify(null, data, { key, context: ctx }, sig)
      return good ? { status: 'valid', type } : invalid('The signature does not match the message.')
    }
    return invalid(`The key type ${type} is not allowed.`)
  } catch (error) {
    return invalid(error instanceof Error ? error.message : String(error))
  }
}
