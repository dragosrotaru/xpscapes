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
export const KEY_TYPES = [ED25519, SK_ED25519, SK_P256, MLDSA44_ED25519] as const
export type KeyType = (typeof KEY_TYPES)[number]

/** The one application of a hardware key that signs XP Scapes records: `ssh-keygen -O application=ssh:xpscapes`. */
export const XPSCAPES_APPLICATION = 'ssh:xpscapes'

/** The person touched the key. */
export const PRESENT = 0x01
/** The key checked a PIN or a finger. */
export const VERIFIED = 0x04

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
}

export type Result =
  | { status: 'valid'; type: KeyType; flags?: number; counter?: number }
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

/** The bytes of the base64 of a key line. */
function keyBase64(textValue: string): Uint8Array {
  const clean = textValue.replace(/\s+/g, '')
  let binary: string | undefined
  try {
    if (/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) binary = atob(clean)
  } catch {
    // The text below names the key, never a sentence of the runtime.
  }
  if (binary === undefined) throw new Error('The key is not base64.')
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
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

/** The parts of a key blob. `key` is the raw public key: the Ed25519 point, the P-256 point or the hybrid keys. */
export type KeyParts = { type: string; key: Uint8Array; application?: string }

/**
 * Reads a key blob of a known type in its one form, so one key has one blob and one key line:
 * - the name of OpenSSH 10.5 for the hybrid type is refused (the protocol knows only `MLDSA44_ED25519`);
 * - each field is a 32-bit length and its bytes (the length field has one form), and no byte follows the last
 *   field;
 * - an Ed25519 point (also the Ed25519 half of a hybrid key) is canonical; a P-256 point is uncompressed and on the
 *   curve, and its curve is `nistp256`;
 * - the ML-DSA-44 half of a hybrid key has 1312 bytes, and each byte string of that size is a different key.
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
  if (type === MLDSA44_ED25519) {
    const key = r.string()
    r.end()
    if (key.length !== 1312 + 32) throw new Error('The hybrid key has the wrong size.')
    edwardsPoint(key.subarray(1312))
    return { type, key }
  }
  return { type, key: blob }
}

/** The key type and the blob of a `.pub` line: `ssh-ed25519 AAAA... comment`. The blob is in its one form. */
export function readPublicKey(line: string): { type: string; blob: Uint8Array } {
  const [type, data] = line.trim().split(/\s+/)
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

/** The standard base64 of `bytes`, with `=` padding. */
function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}

/**
 * The bytes of a base64 text in its one form: the standard alphabet, `=` padding, unused bits zero. Else nothing.
 * The text is encoded again and compared, so each other spelling of the same bytes is refused.
 */
function strictBase64(value: string): Uint8Array | undefined {
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return undefined
  const binary = atob(value)
  const out = Uint8Array.from(binary, (c) => c.charCodeAt(0))
  return toBase64(out) === value ? out : undefined
}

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
    if (isName(type, SK_P256) || isName(type, P256)) {
      const integers = new Fields(r.string())
      const rest = r.take(isName(type, SK_P256) ? 5 : 0)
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

/** A check of ML-DSA-44 that a runtime with no native check brings, as `provideMldsa44` takes it. */
export type Mldsa44Check = (
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
  context: Uint8Array,
) => boolean | Promise<boolean>

let provided: Mldsa44Check | undefined
let checked = false

/**
 * Gives this reader a check of ML-DSA-44 for a runtime whose WebCrypto has none, as a page in an older browser.
 * The reader calls it only when `hasMlDsa()` is false; a native check always decides where there is one. Only a
 * result of `true` makes the post-quantum half good, and `false` makes it bad. Each other value, a throw or a
 * rejected promise gives `unsupported`. Give it one time, before the first check of a hybrid signature, so an
 * answer of this reader never depends on a later call.
 */
export function provideMldsa44(verify: Mldsa44Check): void {
  // The order of the refusals: a value that is not a function, then a second call, then a call after a check.
  if (typeof verify !== 'function') throw new TypeError('A check of ML-DSA-44 must be a function.')
  if (provided !== undefined) throw new Error('A check of ML-DSA-44 was provided already.')
  if (checked) throw new Error('A check of ML-DSA-44 must be provided before the first check.')
  provided = verify
}

const unsupported = (): Result => ({
  status: 'unsupported',
  reason: 'This reader cannot check the post-quantum half yet.',
})

/** Checks an armored SSHSIG signature of `message` against the policy. */
const invalid = (reason: string): Result => ({ status: 'invalid', reason })

export async function verifySignature(armored: string, message: Uint8Array, policy: Policy): Promise<Result> {
  try {
    // The form comes first, with one text for each other spelling (docs/packages/protocol/policy-change.md). It is
    // synchronous, so it never delays the lock of `provideMldsa44` below.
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
    // From here each answer is an answer for a hybrid signature, also a refusal of its type, so a
    // check of ML-DSA-44 cannot be provided after this point. The reader keeps the check that it has now. This
    // comes before the first await: a check that started never uses a check that was provided after its start.
    if (type === MLDSA44_ED25519) checked = true
    const check = provided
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

    if (type === MLDSA44_ED25519) {
      const keys = parts.key
      const sigs = s.string()
      s.end()
      // Both keys sign the same bytes: a fixed prefix, a label, an empty context and the SHA-512 of the data.
      // This is the construction of the IETF composite signatures that OpenSSH uses.
      const label = 'COMPSIG-MLDSA44-Ed25519-SHA512'
      const signed = concat(
        text.encode('CompositeAlgorithmSignatures2025'),
        text.encode(label),
        new Uint8Array([0]),
        await digest('SHA-512', data),
      )
      const ed = await crypto.subtle.importKey(
        'raw',
        keys.subarray(1312) as Uint8Array<ArrayBuffer>,
        { name: 'Ed25519' },
        false,
        ['verify'],
      )
      if (
        !(await crypto.subtle.verify(
          { name: 'Ed25519' },
          ed,
          sigs.subarray(2420) as Uint8Array<ArrayBuffer>,
          signed as Uint8Array<ArrayBuffer>,
        ))
      )
        return invalid('The classical half of the signature does not match the message.')
      if (!(await hasMlDsa())) {
        if (check === undefined) return unsupported()
        // The provided check gets the four inputs of the native check below, each as a copy of its own:
        // - the ML-DSA-44 public key: the first 1312 bytes of the hybrid key;
        // - the message: the signed bytes of the composite construction (prefix, label, 0, SHA-512 of the data);
        // - the signature: the first 2420 bytes of the hybrid signature;
        // - the context: the bytes of the label.
        let good: unknown
        try {
          good = await check(keys.slice(0, 1312), signed.slice(), sigs.slice(0, 2420), text.encode(label))
        } catch {
          return unsupported()
        }
        // Strict: only `true` is good and only `false` is bad. Each other value says nothing about the signature.
        if (good === true) return { status: 'valid', type }
        if (good === false) return invalid('The post-quantum half of the signature does not match the message.')
        return unsupported()
      }
      const ml = await crypto.subtle.importKey(
        'raw-public' as 'raw',
        keys.subarray(0, 1312) as Uint8Array<ArrayBuffer>,
        { name: 'ML-DSA-44' } as unknown as AlgorithmIdentifier,
        false,
        ['verify'],
      )
      const params = { name: 'ML-DSA-44', context: text.encode(label) } as unknown as AlgorithmIdentifier
      if (
        !(await crypto.subtle.verify(
          params,
          ml,
          sigs.subarray(0, 2420) as Uint8Array<ArrayBuffer>,
          signed as Uint8Array<ArrayBuffer>,
        ))
      )
        return invalid('The post-quantum half of the signature does not match the message.')
      return { status: 'valid', type }
    }
    return invalid(`The key type ${type} is not allowed.`)
  } catch (error) {
    return invalid(error instanceof Error ? error.message : String(error))
  }
}
