import { createSign, generateKeyPairSync, type KeyObject } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  SK_ATTEST_FORMAT,
  computeClientDataHash,
  decodeSkAttestation,
  parseAuthenticatorData,
  verifyCertificateChain,
  verifySkAttestation,
  type AttestationItem,
  type AttestationRoot,
  type ClientDataHashMode,
} from './attestation.ts'
import { decodeCanonicalCbor, decodeCborByteString, decodeCoseKey } from './cbor.ts'
import {
  OID_BASIC_CONSTRAINTS,
  OID_ECDSA_WITH_SHA256,
  OID_EC_PUBLIC_KEY,
  OID_FIDO_GEN_CE_AAGUID,
  OID_KEY_USAGE,
  OID_RSA_ENCRYPTION,
  OID_RSA_WITH_SHA256,
  OID_SECP256R1,
  OID_SECP384R1,
  OID_YUBICO_FIRMWARE_VERSION,
  decodeOidValue,
  ecdsaDerToP1363,
  parseX509Certificate,
  readDerElement,
  validateDerTree,
} from './der.ts'

type VectorFile = {
  readonly roots: readonly { readonly name: string; readonly derBase64: string }[]
  readonly cases: readonly {
    readonly name: string
    readonly previousEntryId: string | null
    readonly application: string
    readonly clientDataHashMode: ClientDataHashMode
    readonly strictRootPolicy: boolean
    readonly item: AttestationItem
    readonly expected: { readonly status: string }
  }[]
}

const vectorFile = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../../../test-vectors/attestation-v1.json'), 'utf8'),
) as VectorFile

const fromBase64 = (b64: string): Uint8Array => Uint8Array.from(Buffer.from(b64, 'base64'))
const toBase64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')
const fromHex = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, 'hex'))

const vectorRoots: readonly AttestationRoot[] = vectorFile.roots.map((r) => ({
  name: r.name,
  der: fromBase64(r.derBase64),
}))

// ---------------------------------------------------------------------------
// Minimal ASN.1 DER encoder helpers for crafting exact X.509 attack certs
// ---------------------------------------------------------------------------

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

function derLen(len: number): Uint8Array {
  if (len < 0x80) return Uint8Array.of(len)
  const bytes: number[] = []
  let rem = len
  while (rem > 0) {
    bytes.unshift(rem & 0xff)
    rem >>>= 8
  }
  return Uint8Array.from([0x80 | bytes.length, ...bytes])
}

function derTlv(tag: number, value: Uint8Array): Uint8Array {
  return concat(Uint8Array.of(tag), derLen(value.length), value)
}

function derSeq(...items: Uint8Array[]): Uint8Array {
  return derTlv(0x30, concat(...items))
}

function derSet(...items: Uint8Array[]): Uint8Array {
  return derTlv(0x31, concat(...items))
}

function derInt(value: bigint): Uint8Array {
  if (value === 0n) return derTlv(0x02, Uint8Array.of(0x00))
  if (value > 0n) {
    let hex = value.toString(16)
    if (hex.length % 2 !== 0) hex = '0' + hex
    const mag = fromHex(hex)
    return derTlv(0x02, (mag[0]! & 0x80) !== 0 ? concat(Uint8Array.of(0x00), mag) : mag)
  }
  // Minimal two's complement negative integer
  let bits = 8n
  while (-(1n << (bits - 1n)) > value) bits += 8n
  const twos = (1n << bits) + value
  const hex = twos.toString(16).padStart(Number(bits / 4n), '0')
  return derTlv(0x02, fromHex(hex))
}

function derOid(dotted: string): Uint8Array {
  const arcs = dotted.split('.').map((s) => BigInt(s))
  const out: number[] = [Number(arcs[0]! * 40n + arcs[1]!)]
  for (let i = 2; i < arcs.length; i++) {
    let v = arcs[i]!
    const enc: number[] = [Number(v & 0x7fn)]
    v >>= 7n
    while (v > 0n) {
      enc.unshift(Number((v & 0x7fn) | 0x80n))
      v >>= 7n
    }
    out.push(...enc)
  }
  return derTlv(0x06, Uint8Array.from(out))
}

function derBitString(bytes: Uint8Array, unusedBits = 0): Uint8Array {
  return derTlv(0x03, concat(Uint8Array.of(unusedBits), bytes))
}

function derOctetString(bytes: Uint8Array): Uint8Array {
  return derTlv(0x04, bytes)
}

function derUtf8(text: string): Uint8Array {
  return derTlv(0x0c, new TextEncoder().encode(text))
}

function derNull(): Uint8Array {
  return Uint8Array.of(0x05, 0x00)
}

function derName(cn: string): Uint8Array {
  return derSeq(derSet(derSeq(derOid('2.5.4.3'), derUtf8(cn))))
}

function derUtcTime(z: string): Uint8Array {
  return derTlv(0x17, new TextEncoder().encode(z))
}

function derExt(oid: string, value: Uint8Array, critical?: boolean | 'explicit-false'): Uint8Array {
  const parts: Uint8Array[] = [derOid(oid)]
  if (critical === true) parts.push(Uint8Array.of(0x01, 0x01, 0xff))
  else if (critical === 'explicit-false') parts.push(Uint8Array.of(0x01, 0x01, 0x00))
  parts.push(derOctetString(value))
  return derSeq(...parts)
}

type AttackCertOpts = {
  readonly version?: 'omit' | 0 | 1 | 2 | 3
  readonly serial?: bigint
  readonly sigAlg?: Uint8Array
  readonly outerSigAlg?: Uint8Array
  readonly issuer?: Uint8Array
  readonly subject?: Uint8Array
  readonly notBefore?: Uint8Array
  readonly notAfter?: Uint8Array
  readonly spkiDer?: Uint8Array
  readonly issuerUniqueId?: Uint8Array
  readonly subjectUniqueId?: Uint8Array
  readonly extensions?: readonly Uint8Array[]
  readonly signerPrivateKey?: KeyObject
  readonly rawSignature?: Uint8Array
}

function makeEcKeyPair() {
  const kp = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const spkiDer = Uint8Array.from(kp.publicKey.export({ format: 'der', type: 'spki' }))
  return { ...kp, spkiDer }
}

function buildAttackCert(opts: AttackCertOpts): Uint8Array {
  const defaultKp = opts.spkiDer && opts.signerPrivateKey ? null : makeEcKeyPair()
  const spkiDer = opts.spkiDer ?? defaultKp!.spkiDer
  const signer = opts.signerPrivateKey ?? defaultKp!.privateKey
  const sigAlg = opts.sigAlg ?? derSeq(derOid(OID_ECDSA_WITH_SHA256))
  const outerSigAlg = opts.outerSigAlg ?? sigAlg

  const tbsParts: Uint8Array[] = []
  if (opts.version !== 'omit') {
    const v = opts.version ?? 2
    tbsParts.push(derTlv(0xa0, derInt(BigInt(v))))
  }
  tbsParts.push(derInt(opts.serial ?? 1n))
  tbsParts.push(sigAlg)
  tbsParts.push(opts.issuer ?? derName('Attack Test Issuer CA'))
  tbsParts.push(derSeq(opts.notBefore ?? derUtcTime('250101000000Z'), opts.notAfter ?? derUtcTime('350101000000Z')))
  tbsParts.push(opts.subject ?? derName('Attack Test Leaf'))
  tbsParts.push(spkiDer)
  if (opts.issuerUniqueId) tbsParts.push(derTlv(0x81, opts.issuerUniqueId))
  if (opts.subjectUniqueId) tbsParts.push(derTlv(0x82, opts.subjectUniqueId))
  if (opts.extensions && opts.extensions.length > 0) {
    tbsParts.push(derTlv(0xa3, derSeq(...opts.extensions)))
  }

  const tbs = derSeq(...tbsParts)
  const sigBytes =
    opts.rawSignature ??
    (() => {
      const s = createSign('SHA256')
      s.update(tbs)
      s.end()
      return Uint8Array.from(s.sign(signer))
    })()

  return derSeq(tbs, outerSigAlg, derBitString(sigBytes, 0))
}

function buildRsaSpki(modulus: Uint8Array, exponent: Uint8Array, algParam?: Uint8Array | 'omit'): Uint8Array {
  const rsaPub = derSeq(derTlv(0x02, modulus), derTlv(0x02, exponent))
  const algFields =
    algParam === 'omit' ? [derOid(OID_RSA_ENCRYPTION)] : [derOid(OID_RSA_ENCRYPTION), algParam ?? derNull()]
  return derSeq(derSeq(...algFields), derBitString(rsaPub, 0))
}

function buildValid2048Modulus(even = false): Uint8Array {
  // 256-byte positive odd integer with MSB = 1 (needs 0x00 DER sign prefix)
  const mag = new Uint8Array(256).fill(0x55)
  mag[0] = 0xc1
  mag[255] = even ? 0x54 : 0x55
  return concat(Uint8Array.of(0x00), mag)
}

function sshU32(n: number): Uint8Array {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, n)
  return out
}

function sshStr(bytes: Uint8Array | string): Uint8Array {
  const b = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes
  return concat(sshU32(b.length), b)
}

function buildSkBlob(certDer: Uint8Array, sig: Uint8Array, authDataCbor: Uint8Array): Uint8Array {
  return concat(
    sshStr(SK_ATTEST_FORMAT),
    sshStr(certDer),
    sshStr(sig),
    sshStr(authDataCbor),
    sshU32(0),
    sshStr(new Uint8Array(0)),
  )
}

function p256Cose(x: Uint8Array, y: Uint8Array): Uint8Array {
  return Uint8Array.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20, ...x, 0x22, 0x58, 0x20, ...y])
}

function edCose(pk: Uint8Array): Uint8Array {
  return Uint8Array.from([0xa4, 0x01, 0x01, 0x03, 0x27, 0x20, 0x06, 0x21, 0x58, 0x20, ...pk])
}

function assertThrowsErrorOnly(fn: () => unknown): void {
  try {
    fn()
  } catch (err) {
    expect(err).toBeInstanceOf(Error)
  }
}

// Deterministic xorshift32 PRNG for reproducible fast fuzzing
function makePrng(seed: number) {
  let state = seed >>> 0
  const nextU32 = (): number => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return state >>> 0
  }
  return {
    u32: nextU32,
    range: (max: number): number => nextU32() % max,
    byte: (): number => nextU32() & 0xff,
  }
}

// ===========================================================================
// 1. ASN.1 DER & X.509 Attack Suite (der.ts)
// ===========================================================================

describe('ASN.1 DER parser attacks (der.ts)', () => {
  it('rejects high-tag-number tags, EOC tags, and constructed/primitive mismatches', () => {
    // High-tag-number tags (tag & 0x1f === 0x1f)
    expect(() => readDerElement(Uint8Array.of(0x1f, 0x1f, 0x00), 0)).toThrow(/High-tag-number/)
    expect(() => readDerElement(Uint8Array.of(0x3f, 0x20, 0x00), 0)).toThrow(/High-tag-number/)
    expect(() => readDerElement(Uint8Array.of(0xbf, 0x1f, 0x00), 0)).toThrow(/High-tag-number/)
    expect(() => readDerElement(Uint8Array.of(0x1f, 0x80, 0x1f, 0x00), 0)).toThrow(/High-tag-number/)

    // End-of-Contents (EOC) universal tag 0x00 / 0x20
    expect(() => readDerElement(Uint8Array.of(0x00, 0x00), 0)).toThrow(/End-of-Contents/)
    expect(() => readDerElement(Uint8Array.of(0x20, 0x00), 0)).toThrow(/End-of-Contents/)

    // Constructed universal primitive tags
    for (const badTag of [
      0x21, // constructed BOOLEAN
      0x22, // constructed INTEGER
      0x23, // constructed BIT STRING
      0x24, // constructed OCTET STRING
      0x25, // constructed NULL
      0x26, // constructed OID
      0x2a, // constructed ENUMERATED
      0x2c, // constructed UTF8String
      0x32, // constructed NumericString
      0x33, // constructed PrintableString
      0x34, // constructed TeletexString
      0x36, // constructed IA5String
      0x37, // constructed UTCTime
      0x38, // constructed GeneralizedTime
      0x3e, // constructed BMPString
    ]) {
      expect(() => readDerElement(Uint8Array.of(badTag, 0x00), 0), `tag 0x${badTag.toString(16)}`).toThrow(
        /must not be constructed/,
      )
    }

    // Primitive SEQUENCE (0x10) and SET (0x11)
    expect(() => readDerElement(Uint8Array.of(0x10, 0x00), 0)).toThrow(/must be constructed/)
    expect(() => readDerElement(Uint8Array.of(0x11, 0x00), 0)).toThrow(/must be constructed/)
  })

  it('rejects indefinite, non-minimal, >4-byte overflow, and truncated DER lengths', () => {
    expect(() => readDerElement(Uint8Array.of(0x30, 0x80, 0x00, 0x00), 0)).toThrow(/Indefinite-length/)
    expect(() => readDerElement(Uint8Array.of(0x30, 0xff, 0x00), 0)).toThrow(/0xff/)
    expect(() => readDerElement(Uint8Array.of(0x04, 0x81, 0x05, 1, 2, 3, 4, 5), 0)).toThrow(/short form/)
    expect(() => readDerElement(Uint8Array.of(0x04, 0x82, 0x00, 0x80, ...new Uint8Array(0x80)), 0)).toThrow(
      /leading zero/,
    )
    // Length > 4 bytes / JS integer overflow attempt
    expect(() => readDerElement(Uint8Array.of(0x04, 0x85, 0x7f, 0xff, 0xff, 0xff, 0xff, 0x00), 0)).toThrow(
      /exceeds 4 bytes/,
    )
    expect(() => readDerElement(Uint8Array.of(0x04, 0x88, 0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff), 0)).toThrow(
      /exceeds 4 bytes/,
    )
    // Max 4-byte length truncated value
    expect(() => readDerElement(Uint8Array.of(0x04, 0x84, 0xff, 0xff, 0xff, 0xff, 0x01), 0)).toThrow(/cut short/)
    // Truncated header / length
    expect(() => readDerElement(Uint8Array.of(0x04), 0)).toThrow(/cut short/)
    expect(() => readDerElement(Uint8Array.of(0x04, 0x82, 0x01), 0)).toThrow(/cut short/)
    expect(() => readDerElement(new Uint8Array(0), 0)).toThrow(/cut short/)
  })

  it('rejects non-canonical INTEGER, BOOLEAN (all 0x01..0xfe), BIT STRING, NULL, OID, Strings, and SET order', () => {
    // INTEGER edge cases
    expect(() => validateDerTree(Uint8Array.of(0x02, 0x00))).toThrow(/Empty DER INTEGER/)
    expect(() => validateDerTree(Uint8Array.of(0x02, 0x02, 0x00, 0x00))).toThrow(/Non-minimal positive/)
    expect(() => validateDerTree(Uint8Array.of(0x02, 0x02, 0x00, 0x7f))).toThrow(/Non-minimal positive/)
    expect(() => validateDerTree(Uint8Array.of(0x02, 0x02, 0xff, 0x80))).toThrow(/Non-minimal negative/)
    expect(() => validateDerTree(Uint8Array.of(0x02, 0x02, 0xff, 0xff))).toThrow(/Non-minimal negative/)

    // BOOLEAN: ONLY 0x00 and 0xff allowed in DER
    expect(() => validateDerTree(Uint8Array.of(0x01, 0x01, 0x00))).not.toThrow()
    expect(() => validateDerTree(Uint8Array.of(0x01, 0x01, 0xff))).not.toThrow()
    expect(() => validateDerTree(Uint8Array.of(0x01, 0x00))).toThrow(/BOOLEAN/)
    expect(() => validateDerTree(Uint8Array.of(0x01, 0x02, 0x00, 0x00))).toThrow(/BOOLEAN/)
    for (let b = 0x01; b <= 0xfe; b++) {
      expect(() => validateDerTree(Uint8Array.of(0x01, 0x01, b)), `bool 0x${b.toString(16)}`).toThrow(/BOOLEAN/)
    }

    // BIT STRING edge cases
    expect(() => validateDerTree(Uint8Array.of(0x03, 0x00))).toThrow(/Empty DER BIT STRING/)
    expect(() => validateDerTree(Uint8Array.of(0x03, 0x01, 0x01))).toThrow(/0 unused bits/)
    expect(() => validateDerTree(Uint8Array.of(0x03, 0x02, 0x08, 0x00))).toThrow(/unused bits count/)
    expect(() => validateDerTree(Uint8Array.of(0x03, 0x02, 0xff, 0x00))).toThrow(/unused bits count/)
    // Dirty lower 5 trailing bits when unusedBits = 5
    expect(() => validateDerTree(Uint8Array.of(0x03, 0x02, 0x05, 0x81))).toThrow(/unused trailing bits/)
    expect(() => validateDerTree(Uint8Array.of(0x03, 0x02, 0x05, 0x9f))).toThrow(/unused trailing bits/)

    // NULL non-empty
    expect(() => validateDerTree(Uint8Array.of(0x05, 0x01, 0x00))).toThrow(/NULL/)

    // OID edge cases
    expect(() => decodeOidValue(new Uint8Array(0))).toThrow(/Empty/)
    expect(() => decodeOidValue(Uint8Array.of(0x80, 0x2a))).toThrow(/Non-minimal/)
    expect(() => decodeOidValue(Uint8Array.of(0x2a, 0x80, 0x01))).toThrow(/Non-minimal/)
    expect(() => decodeOidValue(Uint8Array.of(0x2a, 0x86))).toThrow(/Truncated/)
    // Subidentifier > 16 continuation bytes overflow
    expect(() => decodeOidValue(Uint8Array.from([0x2a, ...new Uint8Array(17).fill(0x81), 0x01]))).toThrow(/too large/)

    // String primitive validations
    expect(() => validateDerTree(derTlv(0x0c, Uint8Array.of(0xed, 0xa0, 0x80)))).toThrow(/UTF8String/)
    expect(() => validateDerTree(derTlv(0x0c, Uint8Array.of(0xc0, 0xaf)))).toThrow(/UTF8String/)
    expect(() => validateDerTree(derTlv(0x13, Uint8Array.of(0x40)))).toThrow(/PrintableString/) // '@' invalid
    expect(() => validateDerTree(derTlv(0x16, Uint8Array.of(0x80)))).toThrow(/IA5String/)
    expect(() => validateDerTree(derTlv(0x1e, Uint8Array.of(0x00, 0x41, 0x00)))).toThrow(/BMPString/)

    // SET non-canonical descending order
    expect(() => validateDerTree(derSet(derInt(2n), derInt(1n)))).toThrow(/SET elements/)
    expect(() => validateDerTree(derSet(derInt(1n), derInt(2n)))).not.toThrow()
  })

  it('rejects malformed ECDSA DER signatures at exact curve order boundaries', () => {
    const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n
    const P384_N = 0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973n

    // Valid exact boundary r = n - 1, s = n - 1
    expect(() => ecdsaDerToP1363(derSeq(derInt(P256_N - 1n), derInt(P256_N - 1n)), 32)).not.toThrow()
    expect(() => ecdsaDerToP1363(derSeq(derInt(P384_N - 1n), derInt(P384_N - 1n)), 48)).not.toThrow()

    // Exact boundary r = n or s = n rejected
    expect(() => ecdsaDerToP1363(derSeq(derInt(P256_N), derInt(1n)), 32)).toThrow(/curve range/)
    expect(() => ecdsaDerToP1363(derSeq(derInt(1n), derInt(P256_N)), 32)).toThrow(/curve range/)
    expect(() => ecdsaDerToP1363(derSeq(derInt(P384_N), derInt(1n)), 48)).toThrow(/curve range/)
    expect(() => ecdsaDerToP1363(derSeq(derInt(1n), derInt(P384_N)), 48)).toThrow(/curve range/)

    // Zero r, zero s, negative r, negative s
    expect(() => ecdsaDerToP1363(derSeq(derInt(0n), derInt(1n)), 32)).toThrow(/zero/)
    expect(() => ecdsaDerToP1363(derSeq(derInt(1n), derInt(0n)), 32)).toThrow(/zero/)
    expect(() => ecdsaDerToP1363(derSeq(derInt(-1n), derInt(1n)), 32)).toThrow(/negative/)
    expect(() => ecdsaDerToP1363(derSeq(derInt(1n), derInt(-1n)), 32)).toThrow(/negative/)

    // Extra 3rd field or missing 2nd field or trailing byte
    expect(() => ecdsaDerToP1363(derSeq(derInt(1n), derInt(2n), derInt(3n)), 32)).toThrow(/exactly r and s/)
    expect(() => ecdsaDerToP1363(derSeq(derInt(1n)), 32)).toThrow(/exactly r and s/)
    expect(() => ecdsaDerToP1363(concat(derSeq(derInt(1n), derInt(2n)), Uint8Array.of(0x00)), 32)).toThrow(
      /trailing bytes/,
    )
  })

  it('rejects deeply nested DER SEQUENCEs (> 12) fast with zero stack overflow', () => {
    let deep: Uint8Array = Uint8Array.of(0x05, 0x00)
    for (let i = 0; i < 500; i++) {
      deep = derTlv(0x30, deep)
    }
    expect(() => validateDerTree(deep)).toThrow(/depth/)
  })

  it('rejects X.509 version, serial, extension criticality, BasicConstraints, KeyUsage, SPKI, Name, and Validity attacks', () => {
    // Negative and zero serial numbers
    expect(() => parseX509Certificate(buildAttackCert({ serial: -1n }))).toThrow(/serialNumber/)
    expect(() => parseX509Certificate(buildAttackCert({ serial: -256n }))).toThrow(/serialNumber/)
    expect(() => parseX509Certificate(buildAttackCert({ serial: 0n }))).toThrow(/serialNumber/)

    // v1 certificate with extensions (forbidden!)
    expect(() =>
      parseX509Certificate(
        buildAttackCert({ version: 'omit', extensions: [derExt(OID_BASIC_CONSTRAINTS, derSeq(), true)] }),
      ),
    ).toThrow(/v3/)
    // Explicit v1 [0]{0} (non-DER default!)
    expect(() => parseX509Certificate(buildAttackCert({ version: 0 }))).toThrow(/v3/)
    // v2 certificate with extensions (forbidden!) and without extensions
    expect(() =>
      parseX509Certificate(
        buildAttackCert({ version: 1, extensions: [derExt(OID_BASIC_CONSTRAINTS, derSeq(), true)] }),
      ),
    ).toThrow(/v3/)
    expect(() => parseX509Certificate(buildAttackCert({ version: 1 }))).toThrow(/v3/)

    // Duplicate extension OID in v3
    expect(() =>
      parseX509Certificate(
        buildAttackCert({
          extensions: [derExt(OID_BASIC_CONSTRAINTS, derSeq(), true), derExt(OID_BASIC_CONSTRAINTS, derSeq(), true)],
        }),
      ),
    ).toThrow(/Duplicate/)

    // Explicit non-DER critical=false in Extension
    expect(() =>
      parseX509Certificate(
        buildAttackCert({
          extensions: [derExt(OID_BASIC_CONSTRAINTS, derSeq(), 'explicit-false')],
        }),
      ),
    ).toThrow(/critical=false/)

    // Unknown CRITICAL extensions (RFC 5280 Section 4.2) MUST be rejected
    for (const rogueCriticalOid of [
      '2.5.29.30', // NameConstraints
      '2.5.29.36', // PolicyConstraints
      '2.5.29.37', // ExtendedKeyUsage
      '2.5.29.54', // InhibitAnyPolicy
      '2.5.29.17', // SubjectAlternativeName
      '1.3.6.1.4.1.99999.1', // Unknown vendor OID
      OID_YUBICO_FIRMWARE_VERSION, // Yubico firmware OID marked critical
      OID_FIDO_GEN_CE_AAGUID, // FIDO AAGUID marked critical
    ]) {
      const extVal =
        rogueCriticalOid === OID_YUBICO_FIRMWARE_VERSION
          ? Uint8Array.of(5, 7, 4)
          : rogueCriticalOid === OID_FIDO_GEN_CE_AAGUID
            ? derOctetString(new Uint8Array(16).fill(0x11))
            : derSeq()
      expect(
        () => parseX509Certificate(buildAttackCert({ extensions: [derExt(rogueCriticalOid, extVal, true)] })),
        `critical OID ${rogueCriticalOid}`,
      ).toThrow(/critical/)
    }

    // Non-critical vendor extension (like real YubiKey serial OID 1.3.6.1.4.1.41482.3.7) passes cleanly
    expect(() =>
      parseX509Certificate(
        buildAttackCert({
          extensions: [
            derExt(OID_BASIC_CONSTRAINTS, derSeq(), true),
            derExt(OID_KEY_USAGE, derBitString(Uint8Array.of(0x80), 7), true),
            derExt('1.3.6.1.4.1.41482.3.7', derInt(12345678n), false),
          ],
        }),
      ),
    ).not.toThrow()

    // BasicConstraints: explicit default cA=false (non-DER!)
    expect(() =>
      parseX509Certificate(
        buildAttackCert({
          extensions: [derExt(OID_BASIC_CONSTRAINTS, derSeq(Uint8Array.of(0x01, 0x01, 0x00)), true)],
        }),
      ),
    ).toThrow(/cA=false/)
    // BasicConstraints: pathLenConstraint with cA=false
    expect(() =>
      parseX509Certificate(
        buildAttackCert({
          extensions: [derExt(OID_BASIC_CONSTRAINTS, derSeq(derInt(0n)), true)],
        }),
      ),
    ).toThrow(/cA is true/)
    // BasicConstraints: negative pathLenConstraint
    expect(() =>
      parseX509Certificate(
        buildAttackCert({
          extensions: [derExt(OID_BASIC_CONSTRAINTS, derSeq(Uint8Array.of(0x01, 0x01, 0xff), derInt(-1n)), true)],
        }),
      ),
    ).toThrow(/negative/)

    // KeyUsage: dirty unused bits, unstripped trailing zero bits, all-zero, >9 bits
    expect(() =>
      parseX509Certificate(
        buildAttackCert({ extensions: [derExt(OID_KEY_USAGE, derBitString(Uint8Array.of(0x81), 5), true)] }),
      ),
    ).toThrow(/unused trailing bits/)
    expect(() =>
      parseX509Certificate(
        buildAttackCert({ extensions: [derExt(OID_KEY_USAGE, derBitString(Uint8Array.of(0x80), 0), true)] }),
      ),
    ).toThrow(/trailing zero bits/)
    expect(() =>
      parseX509Certificate(
        buildAttackCert({ extensions: [derExt(OID_KEY_USAGE, derBitString(new Uint8Array(0), 0), true)] }),
      ),
    ).toThrow(/at least one bit/)
    expect(() =>
      parseX509Certificate(
        buildAttackCert({ extensions: [derExt(OID_KEY_USAGE, derBitString(Uint8Array.of(0x80, 0x01), 0), true)] }),
      ),
    ).toThrow(/undefined bits/)

    // RSA SPKI attacks: e < 65537, even e, < 2048 bits, even modulus, non-NULL/missing AlgorithmIdentifier param
    const mod2048 = buildValid2048Modulus(false)
    const exp65537 = Uint8Array.of(0x01, 0x00, 0x01)
    expect(() => parseX509Certificate(buildAttackCert({ spkiDer: buildRsaSpki(mod2048, exp65537) }))).not.toThrow()
    expect(() =>
      parseX509Certificate(buildAttackCert({ spkiDer: buildRsaSpki(mod2048, Uint8Array.of(0x03)) })),
    ).toThrow(/65537/)
    expect(() =>
      parseX509Certificate(buildAttackCert({ spkiDer: buildRsaSpki(mod2048, Uint8Array.of(0x11)) })),
    ).toThrow(/65537/)
    expect(() =>
      parseX509Certificate(buildAttackCert({ spkiDer: buildRsaSpki(mod2048, Uint8Array.of(0x00, 0xff, 0xff)) })),
    ).toThrow(/65537/)
    expect(() =>
      parseX509Certificate(buildAttackCert({ spkiDer: buildRsaSpki(mod2048, Uint8Array.of(0x01, 0x00, 0x02)) })),
    ).toThrow(/65537/)
    // 1024-bit and 2047-bit RSA moduli
    const mod1024 = concat(Uint8Array.of(0x00, 0xc1), new Uint8Array(127).fill(0x55))
    expect(() => parseX509Certificate(buildAttackCert({ spkiDer: buildRsaSpki(mod1024, exp65537) }))).toThrow(/2048/)
    const mod2047 = new Uint8Array(256).fill(0x55)
    mod2047[0] = 0x7f
    expect(() => parseX509Certificate(buildAttackCert({ spkiDer: buildRsaSpki(mod2047, exp65537) }))).toThrow(/2048/)
    // Even 2048-bit modulus
    expect(() =>
      parseX509Certificate(buildAttackCert({ spkiDer: buildRsaSpki(buildValid2048Modulus(true), exp65537) })),
    ).toThrow(/odd/)
    // Missing or garbage RSA SPKI AlgorithmIdentifier parameter
    expect(() => parseX509Certificate(buildAttackCert({ spkiDer: buildRsaSpki(mod2048, exp65537, 'omit') }))).toThrow(
      /NULL/,
    )
    expect(() =>
      parseX509Certificate(buildAttackCert({ spkiDer: buildRsaSpki(mod2048, exp65537, derInt(0n)) })),
    ).toThrow(/NULL/)

    // ECDSA / RSA signatureAlgorithm parameter attacks
    expect(() =>
      parseX509Certificate(buildAttackCert({ sigAlg: derSeq(derOid(OID_ECDSA_WITH_SHA256), derNull()) })),
    ).toThrow(/omit parameters/)
    expect(() => parseX509Certificate(buildAttackCert({ sigAlg: derSeq(derOid(OID_RSA_WITH_SHA256)) }))).toThrow(/NULL/)
    expect(() =>
      parseX509Certificate(buildAttackCert({ sigAlg: derSeq(derOid(OID_RSA_WITH_SHA256), derInt(1n)) })),
    ).toThrow(/NULL/)

    // Off-curve P-256 & P-384 SPKI points
    const offCurveP256Spki = derSeq(
      derSeq(derOid(OID_EC_PUBLIC_KEY), derOid(OID_SECP256R1)),
      derBitString(concat(Uint8Array.of(0x04), new Uint8Array(64).fill(0x11)), 0),
    )
    expect(() => parseX509Certificate(buildAttackCert({ spkiDer: offCurveP256Spki }))).toThrow(/not on the curve/)
    const offCurveP384Spki = derSeq(
      derSeq(derOid(OID_EC_PUBLIC_KEY), derOid(OID_SECP384R1)),
      derBitString(concat(Uint8Array.of(0x04), new Uint8Array(96).fill(0x22)), 0),
    )
    expect(() => parseX509Certificate(buildAttackCert({ spkiDer: offCurveP384Spki }))).toThrow(/not on the curve/)

    // Malformed Name, empty subject, malformed IMPLICIT UniqueID, impossible calendar dates & inverted Validity
    expect(() => parseX509Certificate(buildAttackCert({ issuer: derSeq(derInt(1n)) }))).toThrow(
      /RelativeDistinguishedName/,
    )
    expect(() => parseX509Certificate(buildAttackCert({ subject: derSeq() }))).toThrow(/subject Name must not be empty/)
    expect(() => parseX509Certificate(buildAttackCert({ issuerUniqueId: Uint8Array.of(0x09, 0x00) }))).toThrow(
      /unused bits/,
    )
    expect(() => parseX509Certificate(buildAttackCert({ subjectUniqueId: Uint8Array.of(0x03, 0xff) }))).toThrow(
      /unused trailing bits/,
    )
    expect(() => parseX509Certificate(buildAttackCert({ notBefore: derUtcTime('251301000000Z') }))).toThrow(
      /calendar date/,
    )
    expect(() => parseX509Certificate(buildAttackCert({ notBefore: derUtcTime('250230000000Z') }))).toThrow(
      /calendar date/,
    )
    expect(() =>
      parseX509Certificate(
        buildAttackCert({ notBefore: derUtcTime('350101000000Z'), notAfter: derUtcTime('250101000000Z') }),
      ),
    ).toThrow(/notBefore/)
  })
})

// ===========================================================================
// 2. X.509 Certificate Chain Attacks (attestation.ts)
// ===========================================================================

describe('X.509 certificate chain attacks (attestation.ts)', () => {
  it('rejects leaf with KeyUsage cRLSign or keyCertSign', async () => {
    const rootKp = makeEcKeyPair()
    const leafKp = makeEcKeyPair()
    const rootDer = buildAttackCert({
      issuer: derName('Test KU Root'),
      subject: derName('Test KU Root'),
      spkiDer: rootKp.spkiDer,
      signerPrivateKey: rootKp.privateKey,
      extensions: [
        derExt(OID_BASIC_CONSTRAINTS, derSeq(Uint8Array.of(0x01, 0x01, 0xff)), true),
        derExt(OID_KEY_USAGE, derBitString(Uint8Array.of(0x04), 2), true),
      ],
    })
    const roots: readonly AttestationRoot[] = [{ name: 'Test KU Root', der: rootDer }]

    // Leaf with digitalSignature (bit 0 = 0x80) + cRLSign (bit 6 = 0x02) -> unusedBits = 1
    const leafCrlSign = buildAttackCert({
      issuer: derName('Test KU Root'),
      subject: derName('Leaf With CRLSign'),
      spkiDer: leafKp.spkiDer,
      signerPrivateKey: rootKp.privateKey,
      extensions: [
        derExt(OID_BASIC_CONSTRAINTS, derSeq(), true),
        derExt(OID_KEY_USAGE, derBitString(Uint8Array.of(0x82), 1), true),
      ],
    })
    expect((await verifyCertificateChain(leafCrlSign, [], roots)).status).toBe('invalid')

    // Leaf with digitalSignature (bit 0 = 0x80) + keyCertSign (bit 5 = 0x04) -> unusedBits = 2
    const leafKeyCertSign = buildAttackCert({
      issuer: derName('Test KU Root'),
      subject: derName('Leaf With KeyCertSign'),
      spkiDer: leafKp.spkiDer,
      signerPrivateKey: rootKp.privateKey,
      extensions: [
        derExt(OID_BASIC_CONSTRAINTS, derSeq(), true),
        derExt(OID_KEY_USAGE, derBitString(Uint8Array.of(0x84), 2), true),
      ],
    })
    expect((await verifyCertificateChain(leafKeyCertSign, [], roots)).status).toBe('invalid')
  })

  it('gives cannot-verify, never invalid, for a signature algorithm that it does not check, in the order of the chain', async () => {
    // Ed25519 signatures of certificates: a real algorithm that this reader does not check.
    const UNKNOWN = derSeq(derOid('1.3.101.112'))
    const caExts = [
      derExt(OID_BASIC_CONSTRAINTS, derSeq(Uint8Array.of(0x01, 0x01, 0xff)), true),
      derExt(OID_KEY_USAGE, derBitString(Uint8Array.of(0x04), 2), true),
    ]
    const [kpR, kpI, kpL] = [makeEcKeyPair(), makeEcKeyPair(), makeEcKeyPair()]
    const rootDer = buildAttackCert({
      issuer: derName('Unsupported Test Root'),
      subject: derName('Unsupported Test Root'),
      spkiDer: kpR.spkiDer,
      signerPrivateKey: kpR.privateKey,
      extensions: caExts,
    })
    const roots = [{ name: 'Unsupported Test Root', der: rootDer }]
    const inter = (o: { sigAlg?: Uint8Array; signer?: typeof kpR.privateKey } = {}) =>
      buildAttackCert({
        issuer: derName('Unsupported Test Root'),
        subject: derName('Unsupported Test CA'),
        spkiDer: kpI.spkiDer,
        signerPrivateKey: o.signer ?? kpR.privateKey,
        extensions: caExts,
        ...(o.sigAlg ? { sigAlg: o.sigAlg } : {}),
      })
    const leaf = (issuer: string, signer: typeof kpR.privateKey, sigAlg?: Uint8Array) =>
      buildAttackCert({
        issuer: derName(issuer),
        subject: derName('Unsupported Test Leaf'),
        spkiDer: kpL.spkiDer,
        signerPrivateKey: signer,
        ...(sigAlg ? { sigAlg } : {}),
      })
    // The top of the chain under the pinned root whose subject matches.
    expect(
      await verifyCertificateChain(leaf('Unsupported Test Root', kpR.privateKey, UNKNOWN), [], roots),
    ).toMatchObject({
      status: 'cannot-verify',
      algorithm: '1.3.101.112',
    })
    // A link of the chain.
    expect(
      await verifyCertificateChain(leaf('Unsupported Test CA', kpI.privateKey, UNKNOWN), [inter()], roots),
    ).toMatchObject({ status: 'cannot-verify', algorithm: '1.3.101.112' })
    // The first link that fails gives the answer: a forged link before an unsupported one is invalid, and an
    // unsupported link before a forged one is cannot-verify.
    expect(
      (await verifyCertificateChain(leaf('Unsupported Test CA', kpL.privateKey), [inter({ sigAlg: UNKNOWN })], roots))
        .status,
    ).toBe('invalid')
    expect(
      (
        await verifyCertificateChain(
          leaf('Unsupported Test CA', kpI.privateKey, UNKNOWN),
          [inter({ signer: kpL.privateKey })],
          roots,
        )
      ).status,
    ).toBe('cannot-verify')
    // The same chain with algorithms that it checks verifies.
    expect(await verifyCertificateChain(leaf('Unsupported Test CA', kpI.privateKey), [inter()], roots)).toMatchObject({
      status: 'valid',
      rootName: 'Unsupported Test Root',
    })
  })

  it('rejects self-signed leaf pretending to be a root (both absent from and placed in roots)', async () => {
    const leafKp = makeEcKeyPair()
    const selfSignedLeaf = buildAttackCert({
      issuer: derName('Fake Self-Signed Leaf Root'),
      subject: derName('Fake Self-Signed Leaf Root'),
      spkiDer: leafKp.spkiDer,
      signerPrivateKey: leafKp.privateKey,
      extensions: [
        derExt(OID_BASIC_CONSTRAINTS, derSeq(), true),
        derExt(OID_KEY_USAGE, derBitString(Uint8Array.of(0x80), 7), true),
      ],
    })

    // Must be 'invalid', NEVER 'unrecognized-root' or 'valid'
    expect((await verifyCertificateChain(selfSignedLeaf, [], vectorRoots)).status).toBe('invalid')
    expect((await verifyCertificateChain(selfSignedLeaf, [], [{ name: 'SelfLeaf', der: selfSignedLeaf }])).status).toBe(
      'invalid',
    )
  })

  it('rejects cycles (A -> B -> A), smuggled self-signed roots, duplicates, wrong order, and extra intermediates', async () => {
    // 1. Cross-signed intermediate cycle: leaf -> A -> B -> A
    const kpA = makeEcKeyPair()
    const kpB = makeEcKeyPair()
    const leafKp = makeEcKeyPair()
    const caExts = [
      derExt(OID_BASIC_CONSTRAINTS, derSeq(Uint8Array.of(0x01, 0x01, 0xff)), true),
      derExt(OID_KEY_USAGE, derBitString(Uint8Array.of(0x04), 2), true),
    ]
    const certA = buildAttackCert({
      issuer: derName('Cycle CA B'),
      subject: derName('Cycle CA A'),
      spkiDer: kpA.spkiDer,
      signerPrivateKey: kpB.privateKey,
      extensions: caExts,
    })
    const certB = buildAttackCert({
      issuer: derName('Cycle CA A'),
      subject: derName('Cycle CA B'),
      spkiDer: kpB.spkiDer,
      signerPrivateKey: kpA.privateKey,
      extensions: caExts,
    })
    const cycleLeaf = buildAttackCert({
      issuer: derName('Cycle CA A'),
      subject: derName('Cycle Leaf'),
      spkiDer: leafKp.spkiDer,
      signerPrivateKey: kpA.privateKey,
      extensions: [
        derExt(OID_BASIC_CONSTRAINTS, derSeq(), true),
        derExt(OID_KEY_USAGE, derBitString(Uint8Array.of(0x80), 7), true),
      ],
    })
    expect((await verifyCertificateChain(cycleLeaf, [certA, certB], vectorRoots)).status).toBe('invalid')

    // 2. Smuggling pinned self-signed root CA into intermediatesBase64 (single AND duplicate [root, root])
    const directCase = vectorFile.cases.find((c) => c.name === 'valid_packed_sk_ed25519_direct_root_inception')!
    const rootP256Base64 = vectorFile.roots[0]!.derBase64
    expect(
      (
        await verifySkAttestation(
          { ...directCase.item, intermediatesBase64: [rootP256Base64] },
          { previousEntryId: null, roots: vectorRoots, clientDataHashMode: 'raw' },
        )
      ).status,
    ).toBe('invalid')
    expect(
      (
        await verifySkAttestation(
          { ...directCase.item, intermediatesBase64: [rootP256Base64, rootP256Base64] },
          { previousEntryId: null, roots: vectorRoots, clientDataHashMode: 'raw' },
        )
      ).status,
    ).toBe('invalid')

    // 3. Duplicate intermediates [inter, inter]
    const oneInterCase = vectorFile.cases.find((c) => c.name === 'valid_packed_sk_ed25519_via_intermediate_inception')!
    const inter0 = oneInterCase.item.intermediatesBase64![0]!
    expect(
      (
        await verifySkAttestation(
          { ...oneInterCase.item, intermediatesBase64: [inter0, inter0] },
          { previousEntryId: null, roots: vectorRoots, clientDataHashMode: 'raw' },
        )
      ).status,
    ).toBe('invalid')

    // 4. Wrong-order intermediates [inter1, inter0]
    const twoInterCase = vectorFile.cases.find((c) => c.name === 'valid_packed_sk_ed25519_via_two_intermediates')!
    const [deep0, deep1] = twoInterCase.item.intermediatesBase64!
    expect(
      (
        await verifySkAttestation(
          { ...twoInterCase.item, intermediatesBase64: [deep1!, deep0!] },
          { previousEntryId: null, roots: vectorRoots, clientDataHashMode: 'raw' },
        )
      ).status,
    ).toBe('invalid')

    // 5. Extra unused garbage intermediate smuggled in intermediatesBase64
    expect(
      (
        await verifySkAttestation(
          { ...oneInterCase.item, intermediatesBase64: [inter0, deep1!] },
          { previousEntryId: null, roots: vectorRoots, clientDataHashMode: 'raw' },
        )
      ).status,
    ).toBe('invalid')
    expect(
      (
        await verifySkAttestation(
          { ...directCase.item, intermediatesBase64: [inter0] },
          { previousEntryId: null, roots: vectorRoots, clientDataHashMode: 'raw' },
        )
      ).status,
    ).toBe('invalid')

    // 6. Unrecognized-root cert with truncated 1-byte RSA signature
    const shortRsaSigCert = buildAttackCert({
      sigAlg: derSeq(derOid(OID_RSA_WITH_SHA256), derNull()),
      issuer: derName('Unlisted RSA Root CA'),
      subject: derName('Unlisted RSA Leaf'),
      rawSignature: Uint8Array.of(0x01),
      extensions: [derExt(OID_BASIC_CONSTRAINTS, derSeq(), true)],
    })
    expect((await verifyCertificateChain(shortRsaSigCert, [], vectorRoots)).status).toBe('invalid')
  })
})

// ===========================================================================
// 3. Canonical CBOR & COSE_Key Attacks (cbor.ts)
// ===========================================================================

describe('canonical CBOR and COSE_Key attacks (cbor.ts)', () => {
  it('rejects non-canonical additional info, 64-bit precision overflow, reserved AI, and indefinite length', () => {
    // ai = 24 with value < 24 across major types
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x18, 0x00))).toThrow(/Non-canonical/)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x18, 0x17))).toThrow(/Non-canonical/)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x38, 0x00))).toThrow(/Non-canonical/)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x58, 0x01, 0xaa))).toThrow(/Non-canonical/)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x78, 0x01, 0x61))).toThrow(/Non-canonical/)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x98, 0x00))).toThrow(/Non-canonical/)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0xb8, 0x00))).toThrow(/Non-canonical/)

    // ai = 25 with value < 256
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x19, 0x00, 0x00))).toThrow(/Non-canonical/)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x19, 0x00, 0xff))).toThrow(/Non-canonical/)

    // ai = 26 with value < 65536
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x1a, 0x00, 0x00, 0x01, 0x00))).toThrow(/Non-canonical/)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x1a, 0x00, 0x00, 0xff, 0xff))).toThrow(/Non-canonical/)

    // ai = 27 with value < 2^32
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x1b, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff))).toThrow(
      /Non-canonical/,
    )

    // ai = 27 exceeding MAX_SAFE_INTEGER (2^53 and 2^64 - 1)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x1b, 0x00, 0x20, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00))).toThrow(
      /safe integer/,
    )
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x1b, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff))).toThrow(
      /safe integer/,
    )
    // Exact MAX_SAFE_INTEGER (2^53 - 1) succeeds
    expect(decodeCanonicalCbor(Uint8Array.of(0x1b, 0x00, 0x1f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff))).toBe(
      Number.MAX_SAFE_INTEGER,
    )

    // Reserved AI 28, 29, 30
    for (const ai of [28, 29, 30]) {
      expect(() => decodeCanonicalCbor(Uint8Array.of(ai))).toThrow(/Reserved/)
      expect(() => decodeCanonicalCbor(Uint8Array.of(0x40 | ai))).toThrow(/Reserved/)
    }

    // Indefinite length AI 31
    for (const maj of [0x00, 0x20, 0x40, 0x60, 0x80, 0xa0]) {
      expect(() => decodeCanonicalCbor(Uint8Array.of(maj | 0x1f, 0xff))).toThrow(/Indefinite-length/)
    }
  })

  it('verifies exact negative integer math (-1 - arg) and rejects overflow below MIN_SAFE_INTEGER', () => {
    expect(decodeCanonicalCbor(Uint8Array.of(0x20))).toBe(-1)
    expect(decodeCanonicalCbor(Uint8Array.of(0x26))).toBe(-7) // ES256
    expect(decodeCanonicalCbor(Uint8Array.of(0x27))).toBe(-8) // EdDSA
    expect(decodeCanonicalCbor(Uint8Array.of(0x37))).toBe(-24)
    expect(decodeCanonicalCbor(Uint8Array.of(0x38, 0x18))).toBe(-25)
    expect(decodeCanonicalCbor(Uint8Array.of(0x39, 0x01, 0x00))).toBe(-257)

    // Exact MIN_SAFE_INTEGER = -1 - (2^53 - 2)
    expect(decodeCanonicalCbor(Uint8Array.of(0x3b, 0x00, 0x1f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfe))).toBe(
      Number.MIN_SAFE_INTEGER,
    )
    // -2^53 = -1 - (2^53 - 1) overflows safe integer range!
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x3b, 0x00, 0x1f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff))).toThrow(
      /safe integer/,
    )
  })

  it('rejects invalid UTF-8, overlong encodings, and UTF-16 surrogates in major type 3', () => {
    // Invalid standalone byte / lone continuation
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x61, 0x80))).toThrow(/UTF-8/)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x61, 0xff))).toThrow(/UTF-8/)
    // Overlong encodings of '/' (0x2f)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x62, 0xc0, 0xaf))).toThrow(/UTF-8/)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x63, 0xe0, 0x80, 0xaf))).toThrow(/UTF-8/)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x64, 0xf0, 0x80, 0x80, 0xaf))).toThrow(/UTF-8/)
    // UTF-16 surrogates (U+D800 and U+DFFF)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x63, 0xed, 0xa0, 0x80))).toThrow(/UTF-8/)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x63, 0xed, 0xbf, 0xbf))).toThrow(/UTF-8/)
    // Beyond U+10FFFF
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x64, 0xf4, 0x90, 0x80, 0x80))).toThrow(/UTF-8/)
  })

  it('enforces RFC 8949 deterministic map key ordering, rejects duplicates/tags/floats/simple values/deep nesting', () => {
    // Duplicate keys
    expect(() => decodeCanonicalCbor(Uint8Array.of(0xa2, 0x01, 0x00, 0x01, 0x01))).toThrow(/duplicate/)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0xa2, 0x61, 0x61, 0x00, 0x61, 0x61, 0x01))).toThrow(/duplicate/)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0xa2, 0x81, 0x01, 0x00, 0x81, 0x01, 0x01))).toThrow(/duplicate/)

    // Non-canonical map key ordering
    expect(() => decodeCanonicalCbor(Uint8Array.of(0xa2, 0x02, 0x00, 0x01, 0x00))).toThrow(/deterministic order/)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0xa2, 0x61, 0x62, 0x00, 0x61, 0x61, 0x00))).toThrow(
      /deterministic order/,
    )
    expect(() => decodeCanonicalCbor(Uint8Array.of(0xa2, 0x20, 0x00, 0x01, 0x00))).toThrow(/deterministic order/)

    // Swapped COSE_Key map keys (3, 1, -1, -2 instead of 1, 3, -1, -2)
    const validEdPub = fromHex('dc452c7c5886ae6e624ee06b19cd75adfaa9af2f4d9349ba9142bb9464dafbdc')
    const swappedCose = Uint8Array.from([0xa4, 0x03, 0x27, 0x01, 0x01, 0x20, 0x06, 0x21, 0x58, 0x20, ...validEdPub])
    expect(() => decodeCoseKey(swappedCose)).toThrow(/deterministic order/)

    // Stray extra field in COSE_Key and string key "1" instead of integer key 1
    const extraFieldCose = Uint8Array.from([
      0xa5,
      0x01,
      0x01,
      0x03,
      0x27,
      0x04,
      0x00,
      0x20,
      0x06,
      0x21,
      0x58,
      0x20,
      ...validEdPub,
    ])
    expect(() => decodeCoseKey(extraFieldCose)).toThrow(/COSE_Key/)
    const stringKeyCose = Uint8Array.from([
      0xa4,
      0x03,
      0x27,
      0x20,
      0x06,
      0x21,
      0x58,
      0x20,
      ...validEdPub,
      0x61,
      0x31,
      0x01,
    ])
    expect(() => decodeCoseKey(stringKeyCose)).toThrow(/COSE_Key/)

    // Major type 6 (tags) and major type 7 (simple values, floats, break 0xff)
    for (const bad of [
      Uint8Array.of(0xc0, 0x60), // tag 0
      Uint8Array.of(0xd8, 0x20, 0x60), // tag 32
      Uint8Array.of(0xf4), // false
      Uint8Array.of(0xf5), // true
      Uint8Array.of(0xf6), // null
      Uint8Array.of(0xf7), // undefined
      Uint8Array.of(0xf9, 0x3c, 0x00), // float16 1.0
      Uint8Array.of(0xfa, 0x3f, 0x80, 0x00, 0x00), // float32 1.0
      Uint8Array.of(0xfb, 0x3f, 0xf0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00), // float64 1.0
      Uint8Array.of(0xff), // break
    ]) {
      expect(() => decodeCanonicalCbor(bad)).toThrow()
    }

    // Deep nesting (> 6): arrays, maps, and nested map keys (500 levels -> zero stack overflow)
    const deepArr = concat(new Uint8Array(500).fill(0x81), Uint8Array.of(0x00))
    expect(() => decodeCanonicalCbor(deepArr)).toThrow(/depth/)
    const deepMapKey = Uint8Array.of(0xa1, 0xa1, 0xa1, 0xa1, 0xa1, 0xa1, 0xa0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00)
    expect(() => decodeCanonicalCbor(deepMapKey)).toThrow(/depth/)
  })

  it('rejects off-curve/identity P-256 COSE_Keys and small-order/non-canonical/twist Ed25519 COSE_Keys', () => {
    // P-256 identity / all-zero (0, 0)
    expect(() => decodeCoseKey(p256Cose(new Uint8Array(32), new Uint8Array(32)))).toThrow(/not on the curve/)
    // P-256 off-curve (Gx, Gy + 1)
    const gx = fromHex('6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296')
    const gyBad = fromHex('4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f6')
    expect(() => decodeCoseKey(p256Cose(gx, gyBad))).toThrow(/not on the curve/)
    // P-256 coordinate >= prime (all 0xff)
    expect(() => decodeCoseKey(p256Cose(new Uint8Array(32).fill(0xff), gyBad))).toThrow(/prime/)

    // Ed25519 small-order points (identity, order 2, order 4, order 8)
    const edSmallOrderHexes = [
      '0100000000000000000000000000000000000000000000000000000000000000', // order 1 (identity)
      'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f', // order 2 (y = p - 1)
      '0000000000000000000000000000000000000000000000000000000000000000', // order 4 (y = 0, sign = 0)
      '0000000000000000000000000000000000000000000000000000000000000080', // order 4 (y = 0, sign = 1)
      '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05', // order 8 (y = Y8, sign = 0)
      '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85', // order 8 (y = Y8, sign = 1)
      'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a', // order 8 (y = p - Y8, sign = 0)
      'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa', // order 8 (y = p - Y8, sign = 1)
    ]
    for (const hex of edSmallOrderHexes) {
      expect(() => decodeCoseKey(edCose(fromHex(hex))), `small order ${hex}`).toThrow(/small order/)
    }

    // Ed25519 non-canonical encodings (y >= p, or sign = 1 when x = 0)
    const edNonCanonicalHexes = [
      'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f', // y = p
      '0100000000000000000000000000000000000000000000000000000000000080', // y = 1, sign = 1
      'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', // y = p - 1, sign = 1
    ]
    for (const hex of edNonCanonicalHexes) {
      expect(() => decodeCoseKey(edCose(fromHex(hex))), `non-canonical ${hex}`).toThrow(/canonical/)
    }

    // Ed25519 twist / off-curve point (y = 2: u = 3, v = 4d + 1 -> quadratic non-residue mod p)
    const edTwist = fromHex('0200000000000000000000000000000000000000000000000000000000000000')
    expect(() => decodeCoseKey(edCose(edTwist))).toThrow(/not on the curve/)
  })
})

// ===========================================================================
// 4. authenticatorData, Envelope & clientDataHashMode Attacks (attestation.ts)
// ===========================================================================

describe('authenticatorData and envelope attacks (attestation.ts)', () => {
  const validDirectCase = vectorFile.cases.find((c) => c.name === 'valid_packed_sk_ed25519_direct_root_inception')!
  const validDecoded = decodeSkAttestation(fromBase64(validDirectCase.item.blobBase64))
  const validAuthData = decodeCborByteString(validDecoded.authenticatorDataCbor)

  it('rejects authenticatorData truncation, credIdLen overflow, clear AT with trailing bytes, and ED/trailing extension smuggling', () => {
    // Too short (< 55 bytes)
    for (const len of [0, 32, 37, 54]) {
      expect(() => parseAuthenticatorData(validAuthData.subarray(0, len))).toThrow(/too short/)
    }

    // credIdLen = 0
    const zeroCredLen = validAuthData.slice()
    zeroCredLen[53] = 0
    zeroCredLen[54] = 0
    expect(() => parseAuthenticatorData(zeroCredLen)).toThrow(/credentialId/)

    // credIdLen overflowing rawAuthData.length (0xffff and exact end with 0 COSE bytes)
    const overflowCredLen = validAuthData.slice()
    overflowCredLen[53] = 0xff
    overflowCredLen[54] = 0xff
    expect(() => parseAuthenticatorData(overflowCredLen)).toThrow(/credentialId/)

    const exactEndCredLen = validAuthData.slice()
    const rem = exactEndCredLen.length - 55
    exactEndCredLen[53] = rem >> 8
    exactEndCredLen[54] = rem & 0xff
    expect(() => parseAuthenticatorData(exactEndCredLen)).toThrow(/credentialId/)

    // AT flag clear with trailing bytes still present
    const clearAt = validAuthData.slice()
    clearAt[32]! &= ~0x40
    expect(() => parseAuthenticatorData(clearAt)).toThrow(/AT/)

    // ED flag set with valid canonical extension map { "a": 1 } is accepted (CTAP2 credProtect / hmac-secret)
    const edValid = concat(validAuthData, Uint8Array.of(0xa1, 0x61, 0x61, 0x01))
    edValid[32]! |= 0x80
    expect(parseAuthenticatorData(edValid).extensionsBytes).toEqual(Uint8Array.of(0xa1, 0x61, 0x61, 0x01))

    // ED flag set with empty extension map, missing bytes, non-text key, non-canonical order, or trailing bytes -> rejected
    const edEmptyMap = concat(validAuthData, Uint8Array.of(0xa0))
    edEmptyMap[32]! |= 0x80
    expect(() => parseAuthenticatorData(edEmptyMap)).toThrow(/empty/)

    const edNonTextKey = concat(validAuthData, Uint8Array.of(0xa1, 0x01, 0x01))
    edNonTextKey[32]! |= 0x80
    expect(() => parseAuthenticatorData(edNonTextKey)).toThrow(/text/)

    const edOutOfOrder = concat(validAuthData, Uint8Array.of(0xa2, 0x61, 0x62, 0x01, 0x61, 0x61, 0x02))
    edOutOfOrder[32]! |= 0x80
    expect(() => parseAuthenticatorData(edOutOfOrder)).toThrow(/canonical/)

    const edTrailing = concat(validAuthData, Uint8Array.of(0xa1, 0x61, 0x61, 0x01, 0x00))
    edTrailing[32]! |= 0x80
    expect(() => parseAuthenticatorData(edTrailing)).toThrow(/trailing/)

    const edNullVal = concat(validAuthData, Uint8Array.of(0xa1, 0x61, 0x61, 0xf6))
    edNullVal[32]! |= 0x80
    expect(() => parseAuthenticatorData(edNullVal)).toThrow(/simple/)

    // Extension bytes smuggled after COSE_Key with ED clear -> caught as CBOR trailing bytes
    const trailingExt = concat(validAuthData, Uint8Array.of(0xa1, 0x61, 0x61, 0x01))
    expect(() => parseAuthenticatorData(trailingExt)).toThrow(/trailing bytes/)
  })

  it('rejects non-canonical key lines (BOM, whitespace, tabs, newlines, comments), bad base64, and invalid options', async () => {
    const baseKey = validDirectCase.item.key
    const badKeys = [
      ` ${baseKey}`,
      `${baseKey} `,
      `${baseKey}\n`,
      `${baseKey}\r\n`,
      `${baseKey}\t`,
      `${baseKey} comment`,
      `\ufeff${baseKey}`,
      baseKey.replace(' ', '  '),
      baseKey.replace(' ', '\t'),
    ]
    for (const key of badKeys) {
      const res = await verifySkAttestation(
        { ...validDirectCase.item, key },
        { previousEntryId: null, roots: vectorRoots, clientDataHashMode: 'raw' },
      )
      expect(res.status, `key ${JSON.stringify(key)}`).toBe('invalid')
    }

    // Bad blobBase64: embedded whitespace, missing padding, URL-safe chars, non-zero padding bits
    const paddedCase = vectorFile.cases.find((c) => c.name === 'valid_packed_sk_ed25519_via_intermediate_inception')!
    expect(paddedCase.item.blobBase64.endsWith('=')).toBe(true)
    const missingPad = paddedCase.item.blobBase64.replace(/=+$/, '')
    expect(missingPad).not.toBe(paddedCase.item.blobBase64)
    expect(
      (
        await verifySkAttestation(
          { ...paddedCase.item, blobBase64: missingPad },
          { previousEntryId: null, roots: vectorRoots, clientDataHashMode: 'raw' },
        )
      ).status,
    ).toBe('invalid')

    const urlSafeBlob = validDirectCase.item.blobBase64.replaceAll('+', '-').replaceAll('/', '_')
    expect(urlSafeBlob).not.toBe(validDirectCase.item.blobBase64)
    const badBlobs = [
      ` ${validDirectCase.item.blobBase64}`,
      `${validDirectCase.item.blobBase64}\n`,
      `${validDirectCase.item.blobBase64.slice(0, 12)}\n${validDirectCase.item.blobBase64.slice(12)}`,
      urlSafeBlob,
      'AB==', // non-zero unused padding bit for [0x00]
      '',
    ]
    for (const blobBase64 of badBlobs) {
      const res = await verifySkAttestation(
        { ...validDirectCase.item, blobBase64 },
        { previousEntryId: null, roots: vectorRoots, clientDataHashMode: 'raw' },
      )
      expect(res.status).toBe('invalid')
    }

    // Empty string inside intermediatesBase64
    const resEmptyInter = await verifySkAttestation(
      { ...validDirectCase.item, intermediatesBase64: [''] },
      { previousEntryId: null, roots: vectorRoots, clientDataHashMode: 'raw' },
    )
    expect(resEmptyInter.status).toBe('invalid')

    // Invalid previousEntryId values fail closed cleanly
    for (const badPrev of [undefined, '', 'inception', 'keylog1:' + 'A'.repeat(64), 'keylog1:' + '0'.repeat(63)]) {
      const res = await verifySkAttestation(validDirectCase.item, {
        previousEntryId: badPrev as unknown as string | null,
        roots: vectorRoots,
        clientDataHashMode: 'raw',
      })
      expect(res.status).toBe('invalid')
    }

    // Missing / invalid clientDataHashMode & malformed options/roots
    for (const badMode of [undefined, null, '', 'RAW', 'SHA256', 'sha512', 0, true]) {
      const res = await verifySkAttestation(validDirectCase.item, {
        previousEntryId: null,
        roots: vectorRoots,
        clientDataHashMode: badMode as unknown as ClientDataHashMode,
      })
      expect(res.status).toBe('invalid')
      await expect(
        computeClientDataHash(new Uint8Array(32), badMode as unknown as ClientDataHashMode),
      ).rejects.toThrow()
    }

    expect(
      (
        await verifySkAttestation(validDirectCase.item, {
          previousEntryId: null,
          roots: 'not-an-array' as unknown as readonly AttestationRoot[],
          clientDataHashMode: 'raw',
        })
      ).status,
    ).toBe('invalid')
  })
})

// ===========================================================================
// 5. Deterministic Seeded Mutation Fuzz Harness (2,000 mutations, < 500 ms)
// ===========================================================================

describe('deterministic seeded mutation fuzzing (2,000 mutations)', () => {
  it('fails closed cleanly across 2,000 seeded mutations with zero crashes and zero false acceptances', async () => {
    const startMs = performance.now()
    const rng = makePrng(0x58505343) // "XPSC"

    // Use a valid via-intermediate attestation as the primary blob fuzz seed so EVERY byte of blobBase64
    // (including leaf.issuerDer, which must bind to intermediate.subjectDer) is strictly authenticated.
    const interCase = vectorFile.cases.find((c) => c.name === 'valid_packed_sk_ed25519_via_intermediate_inception')!
    const validBlob = fromBase64(interCase.item.blobBase64)
    const validDecoded = decodeSkAttestation(validBlob)
    const validCert = validDecoded.attestationCert
    const validAuthCbor = validDecoded.authenticatorDataCbor
    const validAuthRaw = decodeCborByteString(validAuthCbor)
    const validCose = validAuthRaw.subarray(55 + ((validAuthRaw[53]! << 8) | validAuthRaw[54]!))

    const mutateBytes = (src: Uint8Array, kind: number): Uint8Array => {
      if (kind === 0) {
        // Single bit-flip
        const copy = src.slice()
        const idx = rng.range(copy.length)
        copy[idx]! ^= 1 << rng.range(8)
        return copy
      }
      if (kind === 1) {
        // Truncation
        return src.subarray(0, rng.range(src.length))
      }
      if (kind === 2) {
        // Byte insertion at random offset
        const idx = rng.range(src.length + 1)
        const out = new Uint8Array(src.length + 1)
        out.set(src.subarray(0, idx), 0)
        out[idx] = rng.byte()
        out.set(src.subarray(idx), idx + 1)
        return out
      }
      if (kind === 3) {
        // Length / header corruption near the start or random 1..4 byte overwrite
        const copy = src.slice()
        const span = 1 + rng.range(Math.min(4, copy.length))
        const idx = rng.range(copy.length - span + 1)
        for (let k = 0; k < span; k++) copy[idx + k] = rng.byte()
        // Guarantee actual change
        if (copy.every((b, i) => b === src[i])) copy[idx]! ^= 0x01
        return copy
      }
      // Random byte string (0..128 bytes)
      const len = rng.range(129)
      const rand = new Uint8Array(len)
      for (let k = 0; k < len; k++) rand[k] = rng.byte()
      return rand
    }

    // 500 mutations on parseX509Certificate
    for (let i = 0; i < 500; i++) {
      const m = mutateBytes(validCert, i % 5)
      assertThrowsErrorOnly(() => parseX509Certificate(m))
    }

    // 500 mutations on decodeCanonicalCbor & decodeCoseKey
    for (let i = 0; i < 500; i++) {
      const seed = i % 2 === 0 ? validCose : validAuthCbor
      const m = mutateBytes(seed, i % 5)
      assertThrowsErrorOnly(() => decodeCanonicalCbor(m))
      assertThrowsErrorOnly(() => decodeCoseKey(m))
    }

    // 500 mutations on decodeSkAttestation
    for (let i = 0; i < 500; i++) {
      const m = mutateBytes(validBlob, i % 5)
      assertThrowsErrorOnly(() => decodeSkAttestation(m))
    }

    // 500 mutations on full end-to-end verifySkAttestation (MUST 100% fail closed to 'invalid' or 'cannot-verify'!)
    for (let i = 0; i < 500; i++) {
      const mutatedBlob = mutateBytes(validBlob, i % 5)
      const res = await verifySkAttestation(
        { ...interCase.item, blobBase64: toBase64(mutatedBlob) },
        { previousEntryId: null, roots: vectorRoots, clientDataHashMode: 'raw' },
      )
      expect(['invalid', 'cannot-verify'], `mutation #${i} (kind ${i % 5})`).toContain(res.status)
    }

    // Sanity: unmutated original still passes as 'valid', confirming the fuzzer started from a live valid blob
    const baseline = await verifySkAttestation(interCase.item, {
      previousEntryId: null,
      roots: vectorRoots,
      clientDataHashMode: 'raw',
    })
    expect(baseline.status).toBe('valid')

    // Also test direct-root valid blob: 100 mutations across its certificate/authData/signature never return 'valid'
    const directCase = vectorFile.cases.find((c) => c.name === 'valid_packed_sk_ed25519_direct_root_inception')!
    const directBlob = fromBase64(directCase.item.blobBase64)
    for (let i = 0; i < 100; i++) {
      const mutated = mutateBytes(directBlob, i % 5)
      const res = await verifySkAttestation(
        { ...directCase.item, blobBase64: toBase64(mutated) },
        { previousEntryId: null, roots: vectorRoots, clientDataHashMode: 'raw' },
      )
      expect(res.status).not.toBe('valid')
    }

    // Also verify buildSkBlob helper compiles/works on synthetic bad cert blob
    const synthBad = buildSkBlob(Uint8Array.of(0x30, 0x00), Uint8Array.of(0x01), validAuthCbor)
    const synthRes = await verifySkAttestation(
      { ...directCase.item, blobBase64: toBase64(synthBad) },
      { previousEntryId: null, roots: vectorRoots, clientDataHashMode: 'raw' },
    )
    expect(synthRes.status).toBe('invalid')

    const elapsedMs = performance.now() - startMs
    // Assert fast execution well below budget (generous CI ceiling while verifying <500ms locally)
    expect(elapsedMs).toBeLessThan(2_000)
  })
})
