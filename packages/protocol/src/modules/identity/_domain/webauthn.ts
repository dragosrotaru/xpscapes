/**
 * Pure browser- and Node-compatible WebAuthn SSHSIG encoding helpers.
 *
 * Uses WebCrypto only (zero Node-only APIs) so browsers and Node produce identical canonical
 * `webauthn-sk-ecdsa-sha2-nistp256@openssh.com` public keys and one-form SSHSIG signatures.
 */

import { readDerElement } from './der.ts'
import {
  MAX_WEBAUTHN_CLIENT_DATA_BYTES,
  MAX_WEBAUTHN_EXTENSIONS_BYTES,
  MAX_WEBAUTHN_ORIGIN_BYTES,
  PRESENT,
  VERIFIED,
  WEBAUTHN_SK_P256,
  armorSignature,
  canonicalSignature,
  originMatchesRpId,
  readKeyBlob,
  readPublicKey,
} from './sshsig.ts'

const TAG_INTEGER = 0x02
const TAG_SEQUENCE = 0x30
const WEBAUTHN_AT = 0x40
const WEBAUTHN_ED = 0x80
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n

const text = new TextEncoder()
const MAGIC = text.encode('SSHSIG')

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

function sshString(bytes: Uint8Array | string): Uint8Array {
  const b = typeof bytes === 'string' ? text.encode(bytes) : bytes
  return concat(u32(b.length), b)
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

/** Standard base64url (RFC 4648 Section 5) with no `=` padding, for WebAuthn challenges. */
export function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function big(bytes: Uint8Array): bigint {
  let n = 0n
  for (const byte of bytes) n = (n << 8n) | BigInt(byte)
  return n
}

function unsignedToMpint(unsigned: Uint8Array): Uint8Array {
  if (unsigned.length === 0) throw new Error('ECDSA integer is empty.')
  return unsigned[0]! & 0x80 ? concat(Uint8Array.of(0), unsigned) : unsigned
}

/**
 * Computes the exact `SSHSIG` preimage bytes that a WebAuthn assertion signs as its `challenge`:
 * `SSHSIG || sshString(namespace) || sshString("") || sshString("sha512") || sshString(SHA-512(message))`.
 */
export async function sshsigPreimage(message: Uint8Array, namespace: string): Promise<Uint8Array> {
  if (!(message instanceof Uint8Array)) throw new Error('The message must be a Uint8Array.')
  if (typeof namespace !== 'string' || namespace.length === 0)
    throw new Error('The SSHSIG namespace must be a non-empty string.')
  const hashed = new Uint8Array(await crypto.subtle.digest('SHA-512', message as Uint8Array<ArrayBuffer>))
  return concat(MAGIC, sshString(namespace), sshString(''), sshString('sha512'), sshString(hashed))
}

/**
 * Encodes an uncompressed 65-byte P-256 point (`0x04 || x || y`) and canonical RP ID into the exact
 * one-form `webauthn-sk-ecdsa-sha2-nistp256@openssh.com <base64>` public key line, validating round-trip
 * through `readPublicKey`.
 */
export function encodeWebAuthnPublicKey(uncompressedPoint65: Uint8Array, rpId: string): string {
  if (
    !(uncompressedPoint65 instanceof Uint8Array) ||
    uncompressedPoint65.length !== 65 ||
    uncompressedPoint65[0] !== 0x04
  )
    throw new Error('A P-256 key must have its point uncompressed: 65 bytes that start with 0x04.')
  if (typeof rpId !== 'string' || rpId.length === 0) throw new Error('The WebAuthn RP ID must be a non-empty string.')
  const blob = concat(
    sshString(WEBAUTHN_SK_P256),
    sshString('nistp256'),
    sshString(uncompressedPoint65),
    sshString(rpId),
  )
  const line = `${WEBAUTHN_SK_P256} ${toBase64(blob)}`
  const roundTrip = readPublicKey(line)
  if (roundTrip.type !== WEBAUTHN_SK_P256 || toBase64(roundTrip.blob) !== line.slice(WEBAUTHN_SK_P256.length + 1)) {
    throw new Error('The encoded WebAuthn public key failed canonical round-trip validation.')
  }
  return line
}

function parsePositiveDerInt(val: Uint8Array, label: string): Uint8Array {
  if (val.length === 0) throw new Error(`The DER ECDSA ${label} integer is empty.`)
  if ((val[0]! & 0x80) !== 0) throw new Error(`The DER ECDSA ${label} integer must be positive.`)
  if (val[0] === 0x00) {
    if (val.length === 1 || (val[1]! & 0x80) === 0) {
      throw new Error(`The DER ECDSA ${label} integer is not minimally encoded.`)
    }
  }
  const unsigned = val[0] === 0x00 ? val.subarray(1) : val
  if (unsigned.length === 0 || unsigned.length > 32) {
    throw new Error(`The DER ECDSA ${label} integer is out of P-256 range.`)
  }
  const numeric = big(unsigned)
  if (numeric < 1n || numeric >= P256_N) {
    throw new Error(`The DER ECDSA ${label} integer is out of P-256 range.`)
  }
  return unsigned.slice()
}

/**
 * Strictly parses an ASN.1 DER ECDSA signature (`SEQUENCE { INTEGER r, INTEGER s }`, the format returned by
 * WebAuthn `response.signature`) into minimal unsigned big-endian `r` and `s` byte arrays in `[1, P256_N - 1]`.
 */
export function derEcdsaToRawRS(derSig: Uint8Array): { r: Uint8Array; s: Uint8Array } {
  if (!(derSig instanceof Uint8Array) || derSig.length === 0) {
    throw new Error('The DER ECDSA signature is empty.')
  }
  const seq = readDerElement(derSig, 0, derSig.length)
  if (seq.tag !== TAG_SEQUENCE || seq.end !== derSig.length) {
    throw new Error('The DER ECDSA signature must be a single ASN.1 SEQUENCE with no trailing bytes.')
  }
  const rElem = readDerElement(derSig, seq.valueStart, seq.end)
  const sElem = readDerElement(derSig, rElem.end, seq.end)
  if (rElem.tag !== TAG_INTEGER || sElem.tag !== TAG_INTEGER || sElem.end !== seq.end) {
    throw new Error('The DER ECDSA signature must contain exactly two ASN.1 INTEGER values.')
  }

  return {
    r: parsePositiveDerInt(rElem.value, 'r'),
    s: parsePositiveDerInt(sElem.value, 's'),
  }
}

export type EncodeWebAuthnSignatureParams = {
  readonly publicKeyLine: string
  readonly namespace: string
  readonly authenticatorData: Uint8Array
  readonly clientDataJSON: Uint8Array
  readonly signatureDer: Uint8Array
  readonly origin: string
}

/**
 * Encodes a browser WebAuthn assertion into a canonical one-form `webauthn-sk-ecdsa-sha2-nistp256@openssh.com`
 * SSHSIG armored signature, enforcing minimal positive low-`s` P-256 integers via `canonicalSignature`.
 */
export function encodeWebAuthnSignature(params: EncodeWebAuthnSignatureParams): string {
  const { publicKeyLine, namespace, authenticatorData, clientDataJSON, signatureDer, origin } = params
  if (typeof namespace !== 'string' || namespace.length === 0) {
    throw new Error('The SSHSIG namespace must be a non-empty string.')
  }
  const parsedKey = readPublicKey(publicKeyLine)
  if (parsedKey.type !== WEBAUTHN_SK_P256) {
    throw new Error(`Expected a ${WEBAUTHN_SK_P256} public key line.`)
  }
  const rpId = readKeyBlob(parsedKey.blob).application ?? ''
  if (typeof origin !== 'string' || origin.length === 0) {
    throw new Error('The WebAuthn origin must be a non-empty string.')
  }
  if (!originMatchesRpId(origin, rpId)) {
    throw new Error(`The WebAuthn origin (${origin}) does not match the RP ID (${rpId}).`)
  }
  const originBytes = text.encode(origin)
  if (originBytes.length > MAX_WEBAUTHN_ORIGIN_BYTES) {
    throw new Error(`The WebAuthn origin exceeds ${MAX_WEBAUTHN_ORIGIN_BYTES} bytes.`)
  }
  if (
    !(clientDataJSON instanceof Uint8Array) ||
    clientDataJSON.length === 0 ||
    clientDataJSON.length > MAX_WEBAUTHN_CLIENT_DATA_BYTES
  ) {
    throw new Error(`The WebAuthn clientDataJSON must be 1 to ${MAX_WEBAUTHN_CLIENT_DATA_BYTES} bytes.`)
  }
  if (!(authenticatorData instanceof Uint8Array) || authenticatorData.length < 37) {
    throw new Error('The WebAuthn authenticatorData must be at least 37 bytes.')
  }

  const flags = authenticatorData[32]!
  if ((flags & PRESENT) === 0) {
    throw new Error('The WebAuthn authenticatorData UP (user present) flag must be set.')
  }
  if ((flags & VERIFIED) === 0) {
    throw new Error('The WebAuthn authenticatorData UV (user verified) flag must be set.')
  }
  if ((flags & WEBAUTHN_AT) !== 0) {
    throw new Error('The WebAuthn authenticatorData must not include attested credential data (AT flag).')
  }
  const counter = new DataView(
    authenticatorData.buffer,
    authenticatorData.byteOffset,
    authenticatorData.byteLength,
  ).getUint32(33)
  const extensions = authenticatorData.subarray(37)
  if (extensions.length > MAX_WEBAUTHN_EXTENSIONS_BYTES) {
    throw new Error(`The WebAuthn extensions exceed ${MAX_WEBAUTHN_EXTENSIONS_BYTES} bytes.`)
  }
  const hasEd = (flags & WEBAUTHN_ED) !== 0
  const hasExtensions = extensions.length > 0
  if (hasEd !== hasExtensions) {
    throw new Error('The WebAuthn authenticatorData ED flag must match whether extensions are present.')
  }

  const { r, s } = derEcdsaToRawRS(signatureDer)
  const rsField = concat(sshString(unsignedToMpint(r)), sshString(unsignedToMpint(s)))
  const innerSignature = concat(
    sshString(WEBAUTHN_SK_P256),
    sshString(rsField),
    Uint8Array.of(flags),
    u32(counter),
    sshString(originBytes),
    sshString(clientDataJSON),
    sshString(extensions),
  )
  const blob = concat(
    MAGIC,
    u32(1),
    sshString(parsedKey.blob),
    sshString(namespace),
    sshString(''),
    sshString('sha512'),
    sshString(innerSignature),
  )
  return canonicalSignature(armorSignature(blob))
}
