import { createHash, timingSafeEqual } from 'node:crypto'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { keyLine } from '@xpscapes/protocol/keylog'
import { NAMESPACES, type Signature } from '@xpscapes/protocol/people/records'
import { decodeRecord, encodeRecord } from '@xpscapes/protocol/record'
import { readPublicKey } from '@xpscapes/protocol/sshsig'
import { normalizeVaultNodeOrigin } from '../../../lib/node-url.ts'
import { VaultHttpError } from '../../../lib/security.ts'
import type { VaultKeyBinding } from '../../vault/_domain/key-binding.ts'

export const MEET_PIN_DOMAIN = 'xpscapes:meet-pin@1'
export const MEET_DISPLAY_NAME_MAX_BYTES = 64
export const MEET_URI_MAX_CHARS = 2560

export const RECEIPT_URI_PREFIX = 'XPSCAPES://R/1/'
export const RECEIPT_URI_MAX_BASE32_CHARS = 4096
export const RECEIPT_URI_MAX_INFLATED_BYTES = 65536

export const RECEIPT_TAGS = {
  met: 0x02,
  discovery: 0x03,
  withdraw: 0x04,
} as const

export type ReceiptKind = keyof typeof RECEIPT_TAGS

const TAG_TO_KIND: Readonly<Record<number, ReceiptKind>> = {
  [RECEIPT_TAGS.met]: 'met',
  [RECEIPT_TAGS.discovery]: 'discovery',
  [RECEIPT_TAGS.withdraw]: 'withdraw',
}

const KEYLOG_ID_RE = /^keylog1:[0-9a-f]{64}$/
const B64U_32_RE = /^[A-Za-z0-9_-]{43}$/
const CTRL_CHAR_RE = /\p{Cc}/u
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const BASE32_LOOKUP = new Int8Array(128).fill(-1)
for (let i = 0; i < BASE32_ALPHABET.length; i++) {
  BASE32_LOOKUP[BASE32_ALPHABET.charCodeAt(i)] = i
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

export type MeetPinInput = {
  readonly person: string
  readonly head: string
  readonly vaultKeyId?: string | null
  readonly bindingId?: string | null
}

export type EncodeMeetUriInput =
  | {
      readonly person: string
      readonly pinHash: string
      readonly nodeOrigin: string
      readonly displayName?: string | null
    }
  | {
      readonly person: string
      readonly head: string
      readonly vaultKeyId?: string | null
      readonly bindingId?: string | null
      readonly pinHash?: undefined
      readonly nodeOrigin: string
      readonly displayName?: string | null
    }

export type ParsedMeetUri = {
  readonly kind: 'meet'
  readonly person: string
  readonly personHex: string
  readonly pinHash: string
  readonly nodeOrigin: string
  readonly displayName: string | null
}

export type CompactReceiptInput = {
  readonly kind: ReceiptKind
  readonly bytesBase64: string
  readonly signer: Signature
}

export type ParsedReceiptUri = {
  readonly kind: ReceiptKind
  readonly bytesBase64: string
  readonly signer: Signature
  readonly record: Readonly<Record<string, unknown>>
}

function decodeStrictBase64(input: string, label: string): Buffer {
  const clean = input.replace(/\s+/g, '')
  if (!clean.length || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
    throw new VaultHttpError(400, `Invalid base64 encoding in ${label}.`)
  }
  const buf = Buffer.from(clean, 'base64')
  if (buf.toString('base64') !== clean) {
    throw new VaultHttpError(400, `Non-canonical base64 encoding in ${label}.`)
  }
  return buf
}

function decodeStrictBase64Url32(input: string, label: string): Buffer {
  if (typeof input !== 'string' || !B64U_32_RE.test(input)) {
    throw new VaultHttpError(400, `Meet URI ${label} must be a 43-character unpadded base64url string (32 bytes).`)
  }
  const buf = Buffer.from(input, 'base64url')
  if (buf.byteLength !== 32 || buf.toString('base64url') !== input) {
    throw new VaultHttpError(400, `Meet URI ${label} is not a canonical 32-byte base64url value.`)
  }
  return buf
}

function assertKeylogId(value: string, label: string): string {
  if (typeof value !== 'string' || !KEYLOG_ID_RE.test(value)) {
    throw new VaultHttpError(400, `Invalid ${label}: expected keylog1:<64 lowercase hex>.`)
  }
  return value
}

function validateDisplayName(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'string') {
    throw new VaultHttpError(400, 'Meet URI displayName must be a string.')
  }
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (!trimmed.isWellFormed() || CTRL_CHAR_RE.test(trimmed)) {
    throw new VaultHttpError(400, 'Meet URI displayName contains invalid or control characters.')
  }
  if (Buffer.byteLength(trimmed, 'utf8') > MEET_DISPLAY_NAME_MAX_BYTES) {
    throw new VaultHttpError(400, `Meet URI displayName exceeds ${MEET_DISPLAY_NAME_MAX_BYTES} UTF-8 bytes.`)
  }
  return trimmed
}

/**
 * Computes the canonical `stmt1:` statement ID of a signed `VaultKeyBinding` record
 * (`stmt1:` + SHA-256('xpscapes:stmt1\0' || recordBytes)), matching `@xpscapes/protocol/record`.
 */
export function computeVaultKeyBindingId(binding: VaultKeyBinding): string {
  if (!binding || typeof binding.recordBytesBase64 !== 'string') {
    throw new VaultHttpError(400, 'Malformed vaultKeyBinding for bindingId calculation.')
  }
  const recordBytes = decodeStrictBase64(binding.recordBytesBase64, 'vaultKeyBinding.recordBytesBase64')
  const digest = createHash('sha256').update('xpscapes:stmt1\0', 'utf8').update(recordBytes).digest('hex')
  return `stmt1:${digest}`
}

/**
 * Computes the canonical `UX-13` Meet URI pin hash:
 * `base64url(SHA-256('xpscapes:meet-pin@1\0' || encodeRecord({ v: 1, kind: 'meet-pin', person, head, vaultKeyId, bindingId })))`.
 */
export function computeMeetPinHash(input: MeetPinInput): string {
  const person = assertKeylogId(input.person, 'person')
  const head = assertKeylogId(input.head, 'head')
  const vaultKeyId = input.vaultKeyId ?? null
  const bindingId = input.bindingId ?? null
  if (vaultKeyId !== null && typeof vaultKeyId !== 'string') {
    throw new VaultHttpError(400, 'vaultKeyId must be a string or null.')
  }
  if (bindingId !== null && typeof bindingId !== 'string') {
    throw new VaultHttpError(400, 'bindingId must be a string or null.')
  }
  const payload = encodeRecord({
    v: 1,
    kind: 'meet-pin',
    person,
    head,
    vaultKeyId,
    bindingId,
  })
  return createHash('sha256').update(`${MEET_PIN_DOMAIN}\0`, 'utf8').update(payload).digest('base64url')
}

export function pinHashesEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  return ba.byteLength === bb.byteLength && timingSafeEqual(ba, bb)
}

/**
 * Encodes a Tier 1 online pinned Meet Pointer URI:
 * `xpscapes://meet?p=<personB64u43>&h=<pinHashB64u43>&n=<nodeOrigin>&d=<displayName>`.
 */
export function encodeMeetUri(input: EncodeMeetUriInput): string {
  const person = assertKeylogId(input.person, 'person')
  const personB64u = Buffer.from(person.slice('keylog1:'.length), 'hex').toString('base64url')
  const pinHash =
    typeof input.pinHash === 'string'
      ? (decodeStrictBase64Url32(input.pinHash, 'h'), input.pinHash)
      : computeMeetPinHash({
          person,
          head: input.head,
          vaultKeyId: input.vaultKeyId ?? null,
          bindingId: input.bindingId ?? null,
        })
  const nodeOrigin = normalizeVaultNodeOrigin(input.nodeOrigin)
  const displayName = validateDisplayName(input.displayName)

  const parts = [`p=${personB64u}`, `h=${pinHash}`, `n=${encodeURIComponent(nodeOrigin)}`]
  if (displayName !== null) {
    parts.push(`d=${encodeURIComponent(displayName)}`)
  }
  return `xpscapes://meet?${parts.join('&')}`
}

/**
 * Parses and strictly validates a Tier 1 `xpscapes://meet?...` URI with zero network calls.
 * Validates `p` (32B), `h` (32B), `n` (via `normalizeVaultNodeOrigin`), and `d` (<= 64 UTF-8 bytes).
 */
export function parseMeetUri(raw: string): ParsedMeetUri {
  if (typeof raw !== 'string') {
    throw new VaultHttpError(400, 'Meet URI must be a string.')
  }
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MEET_URI_MAX_CHARS) {
    throw new VaultHttpError(400, `Meet URI must be non-empty and at most ${MEET_URI_MAX_CHARS} characters.`)
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new VaultHttpError(400, 'Malformed Meet URI.')
  }
  if (parsed.protocol !== 'xpscapes:' || parsed.hostname.toLowerCase() !== 'meet') {
    throw new VaultHttpError(400, 'Meet URI must begin with xpscapes://meet?.')
  }
  if (parsed.username || parsed.password || parsed.port || parsed.hash) {
    throw new VaultHttpError(400, 'Meet URI must not contain credentials, port, or fragment.')
  }
  if (parsed.pathname !== '' && parsed.pathname !== '/') {
    throw new VaultHttpError(400, 'Meet URI must not contain a path.')
  }

  const seen = new Set<string>()
  for (const [key] of parsed.searchParams) {
    if (key !== 'p' && key !== 'h' && key !== 'n' && key !== 'd') {
      throw new VaultHttpError(400, `Unexpected query parameter "${key}" in Meet URI.`)
    }
    if (seen.has(key)) {
      throw new VaultHttpError(400, `Duplicate query parameter "${key}" in Meet URI.`)
    }
    seen.add(key)
  }

  const rawP = parsed.searchParams.get('p')
  const rawH = parsed.searchParams.get('h')
  const rawN = parsed.searchParams.get('n')
  const rawD = parsed.searchParams.get('d')

  if (rawP === null || rawH === null || rawN === null) {
    throw new VaultHttpError(400, 'Meet URI requires p, h, and n query parameters.')
  }

  const personBytes = decodeStrictBase64Url32(rawP, 'p')
  const personHex = personBytes.toString('hex')
  const person = `keylog1:${personHex}`

  decodeStrictBase64Url32(rawH, 'h')
  const nodeOrigin = normalizeVaultNodeOrigin(rawN)
  const displayName = validateDisplayName(rawD)

  return {
    kind: 'meet',
    person,
    personHex,
    pinHash: rawH,
    nodeOrigin,
    displayName,
  }
}

/** Encodes bytes as unpadded all-uppercase RFC 4648 Base32 (strictly within QR Alphanumeric charset). */
export function encodeBase32NoPad(bytes: Uint8Array): string {
  let out = ''
  let bits = 0
  let value = 0
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i]!
    bits += 8
    while (bits >= 5) {
      bits -= 5
      out += BASE32_ALPHABET[(value >>> bits) & 0x1f]!
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 0x1f]!
  }
  return out
}

/** Decodes strict unpadded all-uppercase RFC 4648 Base32, refusing > 4096 chars or non-canonical trailing bits. */
export function decodeBase32NoPad(input: string): Buffer {
  if (typeof input !== 'string' || !input.length) {
    throw new VaultHttpError(400, 'Compact receipt Base32 payload is empty.')
  }
  if (input.length > RECEIPT_URI_MAX_BASE32_CHARS) {
    throw new VaultHttpError(
      400,
      `Compact receipt Base32 payload exceeds ${RECEIPT_URI_MAX_BASE32_CHARS} character limit.`,
    )
  }
  const rem = input.length % 8
  if (rem === 1 || rem === 3 || rem === 6) {
    throw new VaultHttpError(400, 'Compact receipt Base32 payload has an invalid unpadded length.')
  }

  const out = Buffer.alloc(Math.floor((input.length * 5) / 8))
  let bits = 0
  let value = 0
  let pos = 0
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i)
    const digit = code < 128 ? BASE32_LOOKUP[code]! : -1
    if (digit < 0) {
      throw new VaultHttpError(400, 'Compact receipt payload must use uppercase RFC 4648 Base32 (A-Z, 2-7) only.')
    }
    value = (value << 5) | digit
    bits += 5
    if (bits >= 8) {
      bits -= 8
      out[pos++] = (value >>> bits) & 0xff
    }
  }
  if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) {
    throw new VaultHttpError(400, 'Compact receipt Base32 payload has non-zero trailing padding bits.')
  }
  return out.subarray(0, pos)
}

class SshReader {
  private at = 0
  private readonly bytes: Uint8Array
  private readonly view: DataView

  constructor(bytes: Uint8Array) {
    this.bytes = bytes
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }

  take(n: number): Uint8Array {
    if (n < 0 || this.at + n > this.bytes.length) {
      throw new VaultHttpError(400, 'Truncated SSHSIG binary signature.')
    }
    const out = this.bytes.subarray(this.at, this.at + n)
    this.at += n
    return out
  }

  u32(): number {
    const start = this.at
    this.take(4)
    return this.view.getUint32(start, false)
  }

  string(): Uint8Array {
    return this.take(this.u32())
  }

  word(): string {
    try {
      return utf8Decoder.decode(this.string())
    } catch {
      throw new VaultHttpError(400, 'Invalid UTF-8 field in SSHSIG binary signature.')
    }
  }

  end(): void {
    if (this.at !== this.bytes.length) {
      throw new VaultHttpError(400, 'Trailing bytes after SSHSIG binary signature.')
    }
  }
}

const SSHSIG_MAGIC = Buffer.from('SSHSIG', 'ascii')

function parseRawSshsig(raw: Uint8Array): { key: string; namespace: string } {
  const reader = new SshReader(raw)
  const magic = reader.take(6)
  if (!Buffer.from(magic.buffer, magic.byteOffset, magic.byteLength).equals(SSHSIG_MAGIC)) {
    throw new VaultHttpError(400, 'Compact receipt signature is not a valid SSHSIG blob.')
  }
  if (reader.u32() !== 1) {
    throw new VaultHttpError(400, 'Unsupported SSHSIG version in compact receipt.')
  }
  const publicKeyBlob = reader.string()
  const namespace = reader.word()
  const reserved = reader.string()
  const hashName = reader.word()
  const sigBlob = reader.string()
  reader.end()

  if (reserved.length !== 0) {
    throw new VaultHttpError(400, 'SSHSIG reserved field must be empty.')
  }
  if (hashName !== 'sha256' && hashName !== 'sha512') {
    throw new VaultHttpError(400, 'Unsupported SSHSIG hash algorithm in compact receipt.')
  }
  if (sigBlob.length === 0) {
    throw new VaultHttpError(400, 'SSHSIG signature field is empty.')
  }

  const pkReader = new SshReader(publicKeyBlob)
  const keyType = pkReader.word()
  const reconstructedKey = `${keyType} ${Buffer.from(publicKeyBlob).toString('base64')}`
  try {
    readPublicKey(reconstructedKey)
  } catch {
    throw new VaultHttpError(400, 'Embedded SSHSIG public key is invalid.')
  }
  return { key: reconstructedKey, namespace }
}

function stripSshsigPem(armored: string): Buffer {
  if (typeof armored !== 'string') {
    throw new VaultHttpError(400, 'Receipt signer.signature must be an armored SSHSIG string.')
  }
  const match = /^\s*-----BEGIN SSH SIGNATURE-----([\s\S]*?)-----END SSH SIGNATURE-----\s*$/.exec(armored)
  if (!match) {
    throw new VaultHttpError(400, 'Missing SSHSIG PEM armor in receipt signature.')
  }
  return decodeStrictBase64(match[1]!, 'SSHSIG signature')
}

function armorSshsigPem(raw: Uint8Array): string {
  const b64 = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('base64')
  const lines: string[] = []
  for (let i = 0; i < b64.length; i += 70) {
    lines.push(b64.slice(i, i + 70))
  }
  return `-----BEGIN SSH SIGNATURE-----\n${lines.join('\n')}\n-----END SSH SIGNATURE-----\n`
}

function decodeAndValidateReceiptRecord(csexpBytes: Uint8Array, expectedKind: ReceiptKind): Record<string, unknown> {
  let decoded: unknown
  try {
    decoded = decodeRecord(csexpBytes)
  } catch {
    throw new VaultHttpError(400, 'Receipt payload is not a valid canonical csexp1 record.')
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new VaultHttpError(400, 'Receipt canonical record must be a map.')
  }
  const rec = decoded as Record<string, unknown>
  if (rec.v !== 1 || rec.kind !== expectedKind) {
    throw new VaultHttpError(400, `Receipt record kind mismatch: expected "${expectedKind}".`)
  }
  return rec
}

/**
 * Encodes a signed `met`, `discovery`, or `withdraw` receipt into a 100% offline single-QR URI:
 * `XPSCAPES://R/1/<BASE32_NO_PAD(deflateRawSync([tag:1][keylogHead:32][csexpLen:u16be][csexpBytes][rawSshsig]))>`.
 */
export function encodeReceiptUri(input: CompactReceiptInput): string {
  const tag = RECEIPT_TAGS[input.kind]
  if (tag === undefined) {
    throw new VaultHttpError(400, 'Receipt kind must be met, discovery, or withdraw.')
  }
  if (!input.signer || typeof input.signer !== 'object') {
    throw new VaultHttpError(400, 'Missing receipt signer object.')
  }
  const keylogHead = assertKeylogId(input.signer.keylog, 'signer.keylog')
  const headBytes = Buffer.from(keylogHead.slice('keylog1:'.length), 'hex')
  const csexpBytes = decodeStrictBase64(input.bytesBase64, 'bytesBase64')
  if (csexpBytes.byteLength === 0 || csexpBytes.byteLength > 0xffff) {
    throw new VaultHttpError(400, 'Receipt csexp1 payload must be between 1 and 65535 bytes.')
  }
  decodeAndValidateReceiptRecord(csexpBytes, input.kind)

  const rawSshsig = stripSshsigPem(input.signer.signature)
  const { key: embeddedKey, namespace } = parseRawSshsig(rawSshsig)
  if (namespace !== NAMESPACES[input.kind]) {
    throw new VaultHttpError(400, `Receipt SSHSIG namespace mismatch: expected ${NAMESPACES[input.kind]}.`)
  }
  let normalizedInputKey: string
  try {
    normalizedInputKey = keyLine(input.signer.key)
  } catch {
    throw new VaultHttpError(400, 'Invalid signer.key public key line.')
  }
  if (normalizedInputKey !== embeddedKey) {
    throw new VaultHttpError(400, 'Receipt signer.key does not match the public key embedded in SSHSIG.')
  }

  const totalLen = 1 + 32 + 2 + csexpBytes.byteLength + rawSshsig.byteLength
  if (totalLen > RECEIPT_URI_MAX_INFLATED_BYTES) {
    throw new VaultHttpError(
      400,
      `Compact receipt binary exceeds ${RECEIPT_URI_MAX_INFLATED_BYTES} byte uncompressed limit.`,
    )
  }
  const compact = Buffer.alloc(totalLen)
  compact[0] = tag
  headBytes.copy(compact, 1)
  compact.writeUInt16BE(csexpBytes.byteLength, 33)
  csexpBytes.copy(compact, 35)
  rawSshsig.copy(compact, 35 + csexpBytes.byteLength)

  const compressed = deflateRawSync(compact, { level: 9 })
  const base32 = encodeBase32NoPad(compressed)
  if (base32.length > RECEIPT_URI_MAX_BASE32_CHARS) {
    throw new VaultHttpError(400, `Compact receipt Base32 exceeds ${RECEIPT_URI_MAX_BASE32_CHARS} character QR limit.`)
  }
  return `${RECEIPT_URI_PREFIX}${base32}`
}

/**
 * Decodes and validates a Tier 2 offline compact receipt URI (`XPSCAPES://R/1/...`) with strict anti-zip-bomb caps:
 * refuses Base32 strings > 4096 chars and inflates with `{ maxOutputLength: 65536 }`.
 */
export function parseReceiptUri(raw: string): ParsedReceiptUri {
  if (typeof raw !== 'string') {
    throw new VaultHttpError(400, 'Receipt URI must be a string.')
  }
  const trimmed = raw.trim()
  if (!trimmed.startsWith(RECEIPT_URI_PREFIX)) {
    throw new VaultHttpError(400, `Offline receipt URI must begin with ${RECEIPT_URI_PREFIX}.`)
  }
  const base32Payload = trimmed.slice(RECEIPT_URI_PREFIX.length)
  if (!base32Payload.length || base32Payload.length > RECEIPT_URI_MAX_BASE32_CHARS) {
    throw new VaultHttpError(
      400,
      `Compact receipt Base32 payload must be 1..${RECEIPT_URI_MAX_BASE32_CHARS} characters.`,
    )
  }

  const compressed = decodeBase32NoPad(base32Payload)
  let compact: Buffer
  try {
    compact = inflateRawSync(compressed, { maxOutputLength: RECEIPT_URI_MAX_INFLATED_BYTES })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ERR_BUFFER_TOO_LARGE') {
      throw new VaultHttpError(
        400,
        `Compact receipt rejected: inflated payload exceeds ${RECEIPT_URI_MAX_INFLATED_BYTES} bytes (zip-bomb guard).`,
      )
    }
    throw new VaultHttpError(400, 'Compact receipt deflate stream is corrupted or invalid.')
  }

  if (compact.byteLength < 1 + 32 + 2 + 1 + 1) {
    throw new VaultHttpError(400, 'Compact receipt binary is truncated.')
  }

  const tag = compact[0]!
  const kind = TAG_TO_KIND[tag]
  if (!kind) {
    throw new VaultHttpError(400, `Unknown compact receipt tag 0x${tag.toString(16).padStart(2, '0')}.`)
  }

  const keylogHead = `keylog1:${compact.subarray(1, 33).toString('hex')}`
  const csexpLen = compact.readUInt16BE(33)
  if (csexpLen === 0 || 35 + csexpLen >= compact.byteLength) {
    throw new VaultHttpError(400, 'Compact receipt csexp length is out of bounds.')
  }

  const csexpBytes = compact.subarray(35, 35 + csexpLen)
  const rawSshsig = compact.subarray(35 + csexpLen)
  const record = decodeAndValidateReceiptRecord(csexpBytes, kind)
  const { key, namespace } = parseRawSshsig(rawSshsig)
  if (namespace !== NAMESPACES[kind]) {
    throw new VaultHttpError(400, `Compact receipt SSHSIG namespace mismatch for "${kind}".`)
  }

  return {
    kind,
    bytesBase64: Buffer.from(csexpBytes).toString('base64'),
    signer: {
      key,
      keylog: keylogHead,
      signature: armorSshsigPem(rawSshsig),
    },
    record,
  }
}

export function isOfflineReceiptUri(raw: string): boolean {
  return typeof raw === 'string' && raw.trim().startsWith(RECEIPT_URI_PREFIX)
}

export function parseMeetOrReceiptUri(raw: string): ParsedMeetUri | ParsedReceiptUri {
  if (isOfflineReceiptUri(raw)) {
    return parseReceiptUri(raw)
  }
  return parseMeetUri(raw)
}
