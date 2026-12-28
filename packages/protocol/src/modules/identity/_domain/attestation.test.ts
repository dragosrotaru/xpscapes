import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  BLOCKED_SOFTWARE_AAGUIDS,
  DEFAULT_ATTESTATION_ROOTS,
  MAX_ATTESTATION_BLOB_BYTES,
  MAX_ATTESTATION_CERT_BYTES,
  MAX_ATTESTATION_INTERMEDIATES,
  SK_ATTEST_FORMAT,
  ZERO_AAGUID,
  computeClientDataHash,
  decodeSkAttestation,
  parseAuthenticatorData,
  verifyCertificateChain,
  verifySkAttestation,
  type AttestationItem,
  type AttestationResult,
  type AttestationRoot,
  type ClientDataHashMode,
} from './attestation.ts'
import { MAX_CBOR_DEPTH, decodeCanonicalCbor, decodeCborByteString, decodeCoseKey } from './cbor.ts'
import {
  MAX_DER_DEPTH,
  OID_BASIC_CONSTRAINTS,
  OID_FIDO_GEN_CE_AAGUID,
  OID_YUBICO_FIRMWARE_VERSION,
  ecdsaDerToP1363,
  parseX509Certificate,
  readDerElement,
  validateDerTree,
} from './der.ts'
import { attestationChallenge } from './suites.ts'

type VectorRoot = {
  readonly name: string
  readonly derBase64: string
}

type VectorCase = {
  readonly name: string
  readonly previousEntryId: string | null
  readonly application: string
  readonly clientDataHashMode: ClientDataHashMode
  readonly strictRootPolicy: boolean
  readonly item: AttestationItem
  readonly expected:
    | {
        readonly status: 'valid'
        readonly aaguid: string
        readonly format: 'packed' | 'fido-u2f'
        readonly rootName: string
      }
    | { readonly status: 'unrecognized-root'; readonly aaguid: string }
    | { readonly status: 'invalid' }
}

type AttestationVectorFile = {
  readonly version: number
  readonly description: string
  readonly roots: readonly VectorRoot[]
  readonly cases: readonly VectorCase[]
}

const fromBase64 = (b64: string): Uint8Array => Uint8Array.from(Buffer.from(b64, 'base64'))
const toHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')

function nestSeq(levels: number): Uint8Array {
  let cur = Uint8Array.of(0x05, 0x00) // NULL at leaf
  for (let i = 1; i < levels; i++) {
    cur = Uint8Array.from([0x30, cur.length, ...cur])
  }
  return cur
}

function makeBadPadBase64(bytes: Uint8Array): string {
  const b64 = Buffer.from(bytes).toString('base64')
  const idx = b64.indexOf('=')
  if (idx === -1) return b64 + '=='
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const prevChar = b64[idx - 1]!
  const mutated = alphabet[alphabet.indexOf(prevChar) ^ 1]!
  return b64.slice(0, idx - 1) + mutated + b64.slice(idx)
}

const vectorFile = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../../../test-vectors/attestation-v1.json'), 'utf8'),
) as AttestationVectorFile

const vectorRoots: readonly AttestationRoot[] = vectorFile.roots.map((r) => ({
  name: r.name,
  der: fromBase64(r.derBase64),
}))

describe('strict ASN.1 DER parser (der.ts)', () => {
  it('enforces canonical shortest-form DER lengths and bounds', () => {
    // Valid short form: INTEGER 5
    const valid = readDerElement(Uint8Array.of(0x02, 0x01, 0x05), 0)
    expect(valid.tag).toBe(0x02)
    expect(Array.from(valid.value)).toEqual([0x05])

    // Indefinite length 0x80
    expect(() => readDerElement(Uint8Array.of(0x30, 0x80, 0x00, 0x00), 0)).toThrow(/Indefinite-length/)
    // Reserved length 0xff
    expect(() => readDerElement(Uint8Array.of(0x30, 0xff, 0x01), 0)).toThrow(/0xff/)
    // Non-minimal long form 0x81 0x05 (< 128)
    expect(() => readDerElement(Uint8Array.of(0x04, 0x81, 0x05, 1, 2, 3, 4, 5), 0)).toThrow(/short form/)
    // Non-minimal long form 0x81 0x7f (< 128)
    expect(() => readDerElement(Uint8Array.of(0x04, 0x81, 0x7f, ...new Uint8Array(0x7f)), 0)).toThrow(/short form/)
    // Leading zero byte in multi-byte length: 0x82 0x00 0x80
    expect(() => readDerElement(Uint8Array.of(0x04, 0x82, 0x00, 0x80, ...new Uint8Array(0x80)), 0)).toThrow(
      /leading zero/,
    )
    // Truncated value
    expect(() => readDerElement(Uint8Array.of(0x04, 0x05, 1, 2, 3), 0)).toThrow(/cut short/)
    // Trailing bytes caught by parseX509Certificate / ecdsaDerToP1363
    expect(() => parseX509Certificate(Uint8Array.from([...vectorRoots[0]!.der, 0x00]))).toThrow(/trailing bytes/)
  })

  it('enforces recursion depth <= MAX_DER_DEPTH (12)', () => {
    expect(MAX_DER_DEPTH).toBe(12)
    expect(() => validateDerTree(nestSeq(12))).not.toThrow()
    expect(() => validateDerTree(nestSeq(13))).toThrow(/depth/)
  })

  it('rejects non-canonical DER primitives (BOOLEAN, INTEGER, BIT STRING, OID)', () => {
    // Non-DER boolean 0x01
    expect(() => validateDerTree(Uint8Array.of(0x01, 0x01, 0x01))).toThrow(/BOOLEAN/)
    // Non-minimal positive integer: 0x00 0x7f
    expect(() => validateDerTree(Uint8Array.of(0x02, 0x02, 0x00, 0x7f))).toThrow(/Non-minimal positive/)
    // Non-minimal negative integer: 0xff 0x80
    expect(() => validateDerTree(Uint8Array.of(0x02, 0x02, 0xff, 0x80))).toThrow(/Non-minimal negative/)
    // BIT STRING with non-zero unused trailing bits
    expect(() => validateDerTree(Uint8Array.of(0x03, 0x02, 0x03, 0xff))).toThrow(/unused trailing bits/)
    // Non-minimal OID subidentifier starting with 0x80
    expect(() => validateDerTree(Uint8Array.of(0x06, 0x03, 0x2a, 0x80, 0x01))).toThrow(/Non-minimal DER OBJECT/)
  })

  it('parses real X.509 v3 certificates and extracts extensions cleanly', () => {
    const rootP256 = parseX509Certificate(vectorRoots[0]!.der)
    expect(rootP256.version).toBe(2)
    expect(rootP256.spkiAlgorithm).toBe('ecdsa-p256')
    expect(rootP256.outerSigAlgOid).toBe(rootP256.tbsSigAlgOid)
    expect(rootP256.basicConstraints).toEqual({ critical: true, ca: true, pathLenConstraint: null })
    expect(rootP256.keyUsage).toEqual({ keyCertSign: true, cRLSign: false, digitalSignature: false })
    expect(rootP256.extensions.has(OID_BASIC_CONSTRAINTS)).toBe(true)

    const rootRsa = parseX509Certificate(vectorRoots[1]!.der)
    expect(rootRsa.spkiAlgorithm).toBe('rsa')

    const rootP384 = parseX509Certificate(vectorRoots[2]!.der)
    expect(rootP384.spkiAlgorithm).toBe('ecdsa-p384')

    const rootPathLen0 = parseX509Certificate(vectorRoots[3]!.der)
    expect(rootPathLen0.basicConstraints?.pathLenConstraint).toBe(0)

    // Leaf with Yubico firmware OID and leaf with FIDO AAGUID extension
    const yubico570Case = vectorFile.cases.find((c) => c.name === 'valid_yubico_firmware_5_7_0')!
    const yubicoLeaf = parseX509Certificate(
      decodeSkAttestation(fromBase64(yubico570Case.item.blobBase64)).attestationCert,
    )
    expect(yubicoLeaf.yubicoFirmwareVersion).toEqual([5, 7, 0])
    expect(yubicoLeaf.extensions.has(OID_YUBICO_FIRMWARE_VERSION)).toBe(true)

    const directCase = vectorFile.cases.find((c) => c.name === 'valid_packed_sk_ed25519_direct_root_inception')!
    const directLeaf = parseX509Certificate(decodeSkAttestation(fromBase64(directCase.item.blobBase64)).attestationCert)
    expect(directLeaf.fidoAaguid).not.toBeNull()
    expect(toHex(directLeaf.fidoAaguid!)).toBe('112233445566778899aabbccddeeff00')
    expect(directLeaf.extensions.has(OID_FIDO_GEN_CE_AAGUID)).toBe(true)
  })

  it('strictly converts ECDSA DER (r, s) to IEEE P1363 and rejects malformed integers', () => {
    // Valid short r=1, s=2 -> left-padded into 64 bytes
    const shortSig = Uint8Array.of(0x30, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x02)
    const p1363 = ecdsaDerToP1363(shortSig, 32)
    expect(p1363.length).toBe(64)
    expect(p1363[31]).toBe(1)
    expect(p1363[63]).toBe(2)

    // Valid high-bit 32-byte r with canonical 0x00 sign prefix (33 bytes in DER)
    const rHigh = Uint8Array.from([0x00, 0x80, ...new Uint8Array(31).fill(0x11)])
    const sHigh = Uint8Array.from([0x00, 0x81, ...new Uint8Array(31).fill(0x22)])
    const highDer = Uint8Array.from([
      0x30,
      4 + rHigh.length + sHigh.length,
      0x02,
      rHigh.length,
      ...rHigh,
      0x02,
      sHigh.length,
      ...sHigh,
    ])
    const highP1363 = ecdsaDerToP1363(highDer, 32)
    expect(highP1363[0]).toBe(0x80)
    expect(highP1363[32]).toBe(0x81)

    // Negative r
    expect(() => ecdsaDerToP1363(Uint8Array.of(0x30, 0x06, 0x02, 0x01, 0x80, 0x02, 0x01, 0x01), 32)).toThrow(/negative/)
    // Zero s
    expect(() => ecdsaDerToP1363(Uint8Array.of(0x30, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x00), 32)).toThrow(/zero/)
    // Non-minimal leading zero
    expect(() => ecdsaDerToP1363(Uint8Array.of(0x30, 0x07, 0x02, 0x02, 0x00, 0x01, 0x02, 0x01, 0x01), 32)).toThrow(
      /Non-minimal/,
    )
    // Trailing bytes
    expect(() => ecdsaDerToP1363(Uint8Array.of(0x30, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x02, 0x00), 32)).toThrow(
      /trailing bytes/,
    )
    // r >= P256_N (all 0xff)
    const allFf = Uint8Array.from([0x00, ...new Uint8Array(32).fill(0xff)])
    const overOrder = Uint8Array.from([0x30, 4 + allFf.length + 1, 0x02, allFf.length, ...allFf, 0x02, 0x01, 0x01])
    expect(() => ecdsaDerToP1363(overOrder, 32)).toThrow(/curve range/)
  })
})

describe('strict canonical CBOR and COSE_Key decoder (cbor.ts)', () => {
  it('decodes canonical major types 0..5 and enforces shortest encodings', () => {
    expect(decodeCanonicalCbor(Uint8Array.of(0x00))).toBe(0)
    expect(decodeCanonicalCbor(Uint8Array.of(0x17))).toBe(23)
    expect(decodeCanonicalCbor(Uint8Array.of(0x18, 0x18))).toBe(24)
    expect(decodeCanonicalCbor(Uint8Array.of(0x19, 0x01, 0x00))).toBe(256)
    expect(decodeCanonicalCbor(Uint8Array.of(0x1a, 0x00, 0x01, 0x00, 0x00))).toBe(65536)
    expect(decodeCanonicalCbor(Uint8Array.of(0x1b, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00))).toBe(4294967296)
    expect(decodeCanonicalCbor(Uint8Array.of(0x20))).toBe(-1)
    expect(decodeCanonicalCbor(Uint8Array.of(0x26))).toBe(-7)
    expect(decodeCanonicalCbor(Uint8Array.of(0x38, 0x18))).toBe(-25)
    expect(decodeCanonicalCbor(Uint8Array.of(0x62, 0x6f, 0x6b))).toBe('ok')
    expect(Array.from(decodeCborByteString(Uint8Array.of(0x43, 0xaa, 0xbb, 0xcc)))).toEqual([0xaa, 0xbb, 0xcc])

    // Non-minimal argument encodings
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x18, 0x17))).toThrow(/Non-canonical/)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x19, 0x00, 0xff))).toThrow(/Non-canonical/)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x1a, 0x00, 0x00, 0xff, 0xff))).toThrow(/Non-canonical/)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x1b, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff))).toThrow(
      /Non-canonical/,
    )
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x38, 0x17))).toThrow(/Non-canonical/)

    // Indefinite length, floats, tags, simple values, invalid UTF-8, trailing bytes
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x5f, 0xff))).toThrow(/Indefinite-length/)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x9f, 0xff))).toThrow(/Indefinite-length/)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0xf9, 0x00, 0x00))).toThrow(/floats/)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0xf5))).toThrow(/simple values/)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0xc0, 0x60))).toThrow(/tags/)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x62, 0xff, 0xfe))).toThrow(/UTF-8/)
    expect(() => decodeCanonicalCbor(Uint8Array.of(0x01, 0x02))).toThrow(/trailing bytes/)
    expect(() => decodeCborByteString(Uint8Array.of(0x62, 0x61, 0x62))).toThrow(/major type 2/)
  })

  it('enforces bounded nesting depth <= MAX_CBOR_DEPTH (6) and rejects duplicate map keys', () => {
    expect(MAX_CBOR_DEPTH).toBe(6)
    const depth6 = Uint8Array.of(0x81, 0x81, 0x81, 0x81, 0x81, 0x80)
    const depth7 = Uint8Array.of(0x81, 0x81, 0x81, 0x81, 0x81, 0x81, 0x80)
    expect(() => decodeCanonicalCbor(depth6)).not.toThrow()
    expect(() => decodeCanonicalCbor(depth7)).toThrow(/depth/)

    // Duplicate integer map keys: { 1: 2, 1: 3 }
    expect(() => decodeCanonicalCbor(Uint8Array.of(0xa2, 0x01, 0x02, 0x01, 0x03))).toThrow(/duplicate keys/)
    // Duplicate byte-string map keys: { h'aa': 1, h'aa': 2 }
    expect(() => decodeCanonicalCbor(Uint8Array.of(0xa2, 0x41, 0xaa, 0x01, 0x41, 0xaa, 0x02))).toThrow(/duplicate keys/)
  })

  it('decodes canonical P-256 and Ed25519 COSE_Key maps and rejects extra/wrong fields', () => {
    // Valid canonical Ed25519 public key from test vector
    const edPub = Uint8Array.from(
      Buffer.from('dc452c7c5886ae6e624ee06b19cd75adfaa9af2f4d9349ba9142bb9464dafbdc', 'hex'),
    )
    // Valid on-curve P-256 generator G (FIPS 186-4)
    const p256X = Uint8Array.from(
      Buffer.from('6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296', 'hex'),
    )
    const p256Y = Uint8Array.from(
      Buffer.from('4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5', 'hex'),
    )
    const edCose = Uint8Array.from([0xa4, 0x01, 0x01, 0x03, 0x27, 0x20, 0x06, 0x21, 0x58, 0x20, ...edPub])
    const decodedEd = decodeCoseKey(edCose)
    expect(decodedEd.kind).toBe('ed25519')
    if (decodedEd.kind === 'ed25519') expect(decodedEd.publicKey).toEqual(edPub)

    const p256Cose = Uint8Array.from([
      0xa5,
      0x01,
      0x02,
      0x03,
      0x26,
      0x20,
      0x01,
      0x21,
      0x58,
      0x20,
      ...p256X,
      0x22,
      0x58,
      0x20,
      ...p256Y,
    ])
    const decodedP256 = decodeCoseKey(p256Cose)
    expect(decodedP256.kind).toBe('p256')
    if (decodedP256.kind === 'p256') {
      expect(decodedP256.uncompressedPoint[0]).toBe(0x04)
      expect(decodedP256.uncompressedPoint.subarray(1, 33)).toEqual(p256X)
      expect(decodedP256.uncompressedPoint.subarray(33, 65)).toEqual(p256Y)
    }

    // Trailing byte
    expect(() => decodeCoseKey(Uint8Array.from([...edCose, 0x00]))).toThrow(/trailing bytes/)
    // Wrong alg (-7 on OKP)
    const badAlg = edCose.slice()
    badAlg[4] = 0x26
    expect(() => decodeCoseKey(badAlg)).toThrow(/COSE_Key/)
  })
})

describe('offline hardware attestation verifier (attestation.ts)', () => {
  it('freezes constants and keeps DEFAULT_ATTESTATION_ROOTS empty until official vendor roots are pinned', () => {
    expect(SK_ATTEST_FORMAT).toBe('ssh-sk-attest-v01')
    expect(MAX_ATTESTATION_BLOB_BYTES).toBe(8_192)
    expect(MAX_ATTESTATION_INTERMEDIATES).toBe(2)
    expect(MAX_ATTESTATION_CERT_BYTES).toBe(4_096)
    expect(ZERO_AAGUID).toBe('00000000-0000-0000-0000-000000000000')
    expect(Object.isFrozen(DEFAULT_ATTESTATION_ROOTS)).toBe(true)
    expect(DEFAULT_ATTESTATION_ROOTS).toHaveLength(0)
    expect(Object.isFrozen(BLOCKED_SOFTWARE_AAGUIDS)).toBe(true)
    expect(BLOCKED_SOFTWARE_AAGUIDS.length).toBeGreaterThanOrEqual(5)
  })

  it('computes clientDataHash cleanly in both raw and sha256 modes and refuses missing or unknown mode', async () => {
    const challenge = await attestationChallenge(null)
    const raw = await computeClientDataHash(challenge, 'raw')
    const hashed = await computeClientDataHash(challenge, 'sha256')

    expect(toHex(raw)).toBe(toHex(challenge))
    const expectedSha256 = new Uint8Array(await crypto.subtle.digest('SHA-256', challenge as Uint8Array<ArrayBuffer>))
    expect(toHex(hashed)).toBe(toHex(expectedSha256))
    expect(toHex(hashed)).not.toBe(toHex(raw))

    await expect(computeClientDataHash(new Uint8Array(31), 'raw')).rejects.toThrow(/32 bytes/)
    await expect(computeClientDataHash(challenge, undefined as unknown as ClientDataHashMode)).rejects.toThrow(
      /clientDataHashMode/,
    )
    await expect(computeClientDataHash(challenge, 'sha512' as unknown as ClientDataHashMode)).rejects.toThrow(
      /clientDataHashMode/,
    )
  })

  it('verifies 100% of cross-language conformance cases in test-vectors/attestation-v1.json', async () => {
    expect(vectorFile.version).toBe(1)
    expect(vectorFile.roots.length).toBe(4)
    expect(vectorFile.cases.length).toBeGreaterThanOrEqual(50)

    for (const c of vectorFile.cases) {
      const actual: AttestationResult = await verifySkAttestation(c.item, {
        previousEntryId: c.previousEntryId,
        roots: vectorRoots,
        application: c.application,
        clientDataHashMode: c.clientDataHashMode,
        strictRootPolicy: c.strictRootPolicy,
      })

      if (c.expected.status === 'valid') {
        expect([c.name, actual]).toEqual([c.name, c.expected])
      } else if (c.expected.status === 'unrecognized-root') {
        expect([c.name, actual]).toEqual([c.name, c.expected])
      } else {
        expect([c.name, actual.status]).toEqual([c.name, 'invalid'])
        if (actual.status === 'invalid') {
          expect(actual.reason.length).toBeGreaterThan(0)
        }
      }
    }
  })

  it('returns unrecognized-root with default empty roots on valid attestation, and invalid on tampered attestation', async () => {
    const validCase = vectorFile.cases.find((c) => c.name === 'valid_packed_sk_ed25519_direct_root_inception')!
    const resDefault = await verifySkAttestation(validCase.item, {
      previousEntryId: null,
      clientDataHashMode: 'raw',
    })
    expect(resDefault).toEqual({
      status: 'unrecognized-root',
      aaguid: '11223344-5566-7788-99aa-bbccddeeff00',
    })

    const tamperedCase = vectorFile.cases.find((c) => c.name === 'invalid_tampered_enrollment_signature')!
    const resTampered = await verifySkAttestation(tamperedCase.item, {
      previousEntryId: null,
      clientDataHashMode: 'raw',
    })
    expect(resTampered.status).toBe('invalid')
  })

  it('refuses omitted or invalid clientDataHashMode with zero default fallback', async () => {
    const validCase = vectorFile.cases.find((c) => c.name === 'valid_packed_sk_ed25519_direct_root_inception')!

    const resOmitted = await verifySkAttestation(validCase.item, {
      previousEntryId: null,
      roots: vectorRoots,
    } as unknown as Parameters<typeof verifySkAttestation>[1])
    expect(resOmitted.status).toBe('invalid')

    const resBadMode = await verifySkAttestation(validCase.item, {
      previousEntryId: null,
      roots: vectorRoots,
      clientDataHashMode: 'sha512' as unknown as ClientDataHashMode,
    })
    expect(resBadMode.status).toBe('invalid')

    const resEmptyMode = await verifySkAttestation(validCase.item, {
      previousEntryId: null,
      roots: vectorRoots,
      clientDataHashMode: '' as unknown as ClientDataHashMode,
    })
    expect(resEmptyMode.status).toBe('invalid')

    const resNullOptions = await verifySkAttestation(
      validCase.item,
      null as unknown as Parameters<typeof verifySkAttestation>[1],
    )
    expect(resNullOptions.status).toBe('invalid')
  })

  it('rejects non-zero base64 padding bits and oversized intermediates', async () => {
    const validCase = vectorFile.cases.find((c) => c.name === 'valid_packed_sk_ed25519_via_intermediate_inception')!

    // Build a 1-byte padded non-canonical base64 blob with a non-zero unused padding bit
    const badPadBlob = makeBadPadBase64(new Uint8Array([0x01]))
    const resBadPad = await verifySkAttestation(
      { ...validCase.item, blobBase64: badPadBlob },
      { previousEntryId: null, roots: vectorRoots, clientDataHashMode: 'raw' },
    )
    expect(resBadPad.status).toBe('invalid')

    // Oversized intermediate (> 4096 bytes)
    const resBigInter = await verifySkAttestation(
      { ...validCase.item, intermediatesBase64: [Buffer.from(new Uint8Array(4097)).toString('base64')] },
      { previousEntryId: null, roots: vectorRoots, clientDataHashMode: 'raw' },
    )
    expect(resBigInter.status).toBe('invalid')

    // Unexpected stored challengeBase64 field is forbidden by Key Log v2
    const resExtraField = await verifySkAttestation(
      { ...validCase.item, challengeBase64: Buffer.alloc(32).toString('base64') } as AttestationItem,
      { previousEntryId: null, roots: vectorRoots, clientDataHashMode: 'raw' },
    )
    expect(resExtraField.status).toBe('invalid')
  })

  it('detects tampered leaf signature under matching pinned root and tampered intermediate signature', async () => {
    const directCase = vectorFile.cases.find((c) => c.name === 'valid_packed_sk_ed25519_direct_root_inception')!
    const leafDer = decodeSkAttestation(fromBase64(directCase.item.blobBase64)).attestationCert.slice()
    // Flip last byte of leaf signature (inside BIT STRING, preserving DER structure)
    leafDer[leafDer.length - 1]! ^= 0x01
    const resBadLeaf = await verifyCertificateChain(leafDer, [], vectorRoots)
    expect(resBadLeaf.status).toBe('invalid')

    const interCase = vectorFile.cases.find((c) => c.name === 'valid_packed_sk_ed25519_via_intermediate_inception')!
    const leaf2 = decodeSkAttestation(fromBase64(interCase.item.blobBase64)).attestationCert
    const interDer = fromBase64(interCase.item.intermediatesBase64![0]!).slice()
    interDer[interDer.length - 1]! ^= 0x01
    const resBadInter = await verifyCertificateChain(leaf2, [interDer], vectorRoots)
    expect(resBadInter.status).toBe('invalid')

    // Broken chain: pass leaf signed by rootP256 with an intermediate whose subject != leaf.issuer
    const resMismatch = await verifyCertificateChain(
      decodeSkAttestation(fromBase64(directCase.item.blobBase64)).attestationCert,
      [fromBase64(interCase.item.intermediatesBase64![0]!)],
      vectorRoots,
    )
    expect(resMismatch.status).toBe('invalid')
  })

  it('exposes parseAuthenticatorData and enforces ED extension rules and minimum length', () => {
    const directCase = vectorFile.cases.find((c) => c.name === 'valid_packed_sk_ed25519_direct_root_inception')!
    const decoded = decodeSkAttestation(fromBase64(directCase.item.blobBase64))
    const rawAuth = decodeCborByteString(decoded.authenticatorDataCbor)
    const parsed = parseAuthenticatorData(rawAuth)
    expect(parsed.aaguid).toBe('11223344-5566-7788-99aa-bbccddeeff00')
    expect(parsed.coseKey.kind).toBe('ed25519')
    expect(parsed.signCount).toBe(1)
    expect(parsed.extensionsBytes).toBeUndefined()

    // Set ED flag (0x80) without extension bytes -> rejected
    const withEdMissing = rawAuth.slice()
    withEdMissing[32]! |= 0x80
    expect(() => parseAuthenticatorData(withEdMissing)).toThrow(/ED/)

    // Set ED flag (0x80) with valid canonical CTAP2 credProtect + hmac-secret extensions -> accepted
    // { "credProtect": 3, "hmac-secret": true } (both 11-byte text keys, sorted bytewise: "credProtect" < "hmac-secret")
    const extBytes = Uint8Array.from([
      0xa2,
      0x6b,
      ...new TextEncoder().encode('credProtect'),
      0x03,
      0x6b,
      ...new TextEncoder().encode('hmac-secret'),
      0xf5,
    ])
    const withEdValid = new Uint8Array(rawAuth.length + extBytes.length)
    withEdValid.set(rawAuth, 0)
    withEdValid.set(extBytes, rawAuth.length)
    withEdValid[32]! |= 0x80
    const parsedWithEd = parseAuthenticatorData(withEdValid)
    expect(parsedWithEd.extensionsBytes).toEqual(extBytes)

    // Short buffer
    expect(() => parseAuthenticatorData(new Uint8Array(54))).toThrow(/too short/)
  })
})
