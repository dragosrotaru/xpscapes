/**
 * Strict pure-TypeScript ASN.1 DER and X.509 v1/v3 certificate parser, plus strict ECDSA DER to IEEE P1363
 * signature conversion for WebCrypto verification.
 *
 * Zero external dependencies, zero I/O, zero wall-clock checks.
 */

export const MAX_DER_DEPTH = 12

export const OID_BASIC_CONSTRAINTS = '2.5.29.19'
export const OID_KEY_USAGE = '2.5.29.15'
export const OID_YUBICO_FIRMWARE_VERSION = '1.3.6.1.4.1.41482.3.3'
export const OID_FIDO_GEN_CE_AAGUID = '1.3.6.1.4.1.45724.1.1.4'

export const OID_ECDSA_WITH_SHA256 = '1.2.840.10045.4.3.2'
export const OID_ECDSA_WITH_SHA384 = '1.2.840.10045.4.3.3'
export const OID_RSA_WITH_SHA256 = '1.2.840.113549.1.1.11'
export const OID_RSA_WITH_SHA384 = '1.2.840.113549.1.1.12'

export const OID_EC_PUBLIC_KEY = '1.2.840.10045.2.1'
export const OID_RSA_ENCRYPTION = '1.2.840.113549.1.1.1'
export const OID_SECP256R1 = '1.2.840.10045.3.1.7'
export const OID_SECP384R1 = '1.3.132.0.34'

const TAG_BOOLEAN = 0x01
const TAG_INTEGER = 0x02
const TAG_BIT_STRING = 0x03
const TAG_OCTET_STRING = 0x04
const TAG_NULL = 0x05
const TAG_OID = 0x06
const TAG_UTF8_STRING = 0x0c
const TAG_PRINTABLE_STRING = 0x13
const TAG_IA5_STRING = 0x16
const TAG_UTC_TIME = 0x17
const TAG_GENERALIZED_TIME = 0x18
const TAG_SEQUENCE = 0x30

const TAG_CTX_EXPLICIT_0 = 0xa0
const TAG_CTX_IMPLICIT_1 = 0x81
const TAG_CTX_IMPLICIT_2 = 0x82
const TAG_CTX_EXPLICIT_3 = 0xa3

/** Universal tags that MUST be primitive in DER (ITU-T X.690 Section 10.2). */
const UNIVERSAL_PRIMITIVE_TAGS = new Set([
  TAG_BOOLEAN,
  TAG_INTEGER,
  TAG_BIT_STRING,
  TAG_OCTET_STRING,
  TAG_NULL,
  TAG_OID,
  TAG_UTF8_STRING,
  TAG_PRINTABLE_STRING,
  TAG_IA5_STRING,
  TAG_UTC_TIME,
  TAG_GENERALIZED_TIME,
])

const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n
const P384_N = 0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973n

export type DerElement = {
  /** First tag byte for single-byte tags (or full class/constructed/low-bits header byte). */
  readonly tag: number
  /** True when the ASN.1 constructed bit (0x20) is set. */
  readonly constructed: boolean
  /** Start offset of the TLV inside the backing buffer. */
  readonly start: number
  /** Start offset of the value bytes inside the backing buffer. */
  readonly valueStart: number
  /** Exclusive end offset of the TLV inside the backing buffer. */
  readonly end: number
  /** Exact raw TLV bytes (`tag || length || value`). */
  readonly raw: Uint8Array
  /** Exact value bytes. */
  readonly value: Uint8Array
}

export type SpkiAlgorithm = 'ecdsa-p256' | 'ecdsa-p384' | 'rsa'

export type BasicConstraints = {
  readonly critical: boolean
  readonly ca: boolean
  readonly pathLenConstraint: number | null
}

export type KeyUsage = {
  readonly keyCertSign: boolean
  readonly digitalSignature: boolean
}

export type X509Extension = {
  readonly critical: boolean
  readonly value: Uint8Array
}

export type ParsedX509Certificate = {
  readonly tbsBytes: Uint8Array
  readonly outerSigAlgOid: string
  readonly tbsSigAlgOid: string
  readonly signatureBytes: Uint8Array
  readonly version: 0 | 2
  readonly issuerDer: Uint8Array
  readonly subjectDer: Uint8Array
  readonly spkiDer: Uint8Array
  readonly spkiAlgorithm: SpkiAlgorithm
  readonly basicConstraints: BasicConstraints | null
  readonly keyUsage: KeyUsage | null
  readonly extensions: ReadonlyMap<string, X509Extension>
  readonly yubicoFirmwareVersion: readonly [number, number, number] | null
  readonly fidoAaguid: Uint8Array | null
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!
  return diff === 0
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let out = 0n
  for (const byte of bytes) out = (out << 8n) | BigInt(byte)
  return out
}

/**
 * Reads a single ASN.1 DER TLV starting at `offset` within `[offset, limit)`.
 *
 * Enforces canonical shortest-form DER lengths (rejects indefinite length `0x80`, reserved `0xff`,
 * leading zero bytes in multi-byte lengths, non-minimal long forms such as `0x81 0x05`, and truncation).
 */
export function readDerElement(bytes: Uint8Array, offset: number, limit = bytes.length): DerElement {
  if (offset < 0 || limit > bytes.length || offset >= limit) {
    throw new Error('The DER element is cut short.')
  }
  const start = offset
  let at = offset
  const firstTag = bytes[at++]!
  const constructed = (firstTag & 0x20) !== 0
  const lowBits = firstTag & 0x1f

  if (lowBits === 0x1f) {
    // High-tag-number form: reject non-canonical leading 0x80 or tag number < 31.
    if (at >= limit) throw new Error('The DER high-tag number is cut short.')
    const firstSub = bytes[at]!
    if (firstSub === 0x80) throw new Error('The DER high-tag number is not in minimal form.')
    let tagNum = 0
    let count = 0
    while (true) {
      if (at >= limit) throw new Error('The DER high-tag number is cut short.')
      if (++count > 4) throw new Error('The DER high-tag number is too large.')
      const b = bytes[at++]!
      tagNum = (tagNum << 7) | (b & 0x7f)
      if ((b & 0x80) === 0) break
    }
    if (tagNum < 31) throw new Error('The DER high-tag number must use single-byte form.')
  } else if ((firstTag & 0xc0) === 0) {
    // Universal class single-byte tag: enforce DER primitive/constructed rules.
    if ((lowBits === 0x10 || lowBits === 0x11) && !constructed) {
      throw new Error('DER SEQUENCE and SET tags must be constructed.')
    }
    if (UNIVERSAL_PRIMITIVE_TAGS.has(lowBits) && constructed) {
      throw new Error('A primitive universal DER tag must not be constructed.')
    }
  }

  if (at >= limit) throw new Error('The DER length is cut short.')
  const firstLen = bytes[at++]!
  let length: number
  if (firstLen < 0x80) {
    length = firstLen
  } else if (firstLen === 0x80) {
    throw new Error('Indefinite-length ASN.1 encoding is not allowed in DER.')
  } else if (firstLen === 0xff) {
    throw new Error('Reserved ASN.1 length byte 0xff is not allowed.')
  } else {
    const numBytes = firstLen & 0x7f
    if (numBytes > 4) throw new Error('The DER length field exceeds 4 bytes.')
    if (at + numBytes > limit) throw new Error('The DER length field is cut short.')
    if (bytes[at] === 0) throw new Error('The DER length field has a non-minimal leading zero byte.')
    length = 0
    for (let i = 0; i < numBytes; i++) {
      length = length * 256 + bytes[at++]!
    }
    if (length < 0x80) throw new Error('The DER length field must use short form.')
  }

  const valueStart = at
  const end = valueStart + length
  if (end > limit) throw new Error('The DER element value is cut short.')

  return {
    tag: firstTag,
    constructed,
    start,
    valueStart,
    end,
    raw: bytes.subarray(start, end),
    value: bytes.subarray(valueStart, end),
  }
}

/** Validates canonical DER primitive constraints for known universal tags. */
function validatePrimitiveDer(elem: DerElement): void {
  const { tag, value } = elem
  if (tag === TAG_BOOLEAN) {
    if (value.length !== 1 || (value[0] !== 0x00 && value[0] !== 0xff)) {
      throw new Error('Invalid DER BOOLEAN encoding.')
    }
  } else if (tag === TAG_INTEGER) {
    if (value.length === 0) throw new Error('Empty DER INTEGER.')
    if (value.length > 1) {
      if (value[0] === 0x00 && (value[1]! & 0x80) === 0) {
        throw new Error('Non-minimal positive DER INTEGER.')
      }
      if (value[0] === 0xff && (value[1]! & 0x80) !== 0) {
        throw new Error('Non-minimal negative DER INTEGER.')
      }
    }
  } else if (tag === TAG_BIT_STRING) {
    if (value.length === 0) throw new Error('Empty DER BIT STRING.')
    const unusedBits = value[0]!
    if (unusedBits > 7) throw new Error('Invalid DER BIT STRING unused bits count.')
    if (value.length === 1 && unusedBits !== 0) {
      throw new Error('Empty DER BIT STRING must have 0 unused bits.')
    }
    if (unusedBits > 0 && (value[value.length - 1]! & ((1 << unusedBits) - 1)) !== 0) {
      throw new Error('DER BIT STRING has non-zero unused trailing bits.')
    }
  } else if (tag === TAG_NULL) {
    if (value.length !== 0) throw new Error('DER NULL must have zero length.')
  } else if (tag === TAG_OID) {
    decodeOidValue(value)
  }
}

/**
 * Recursively validates an entire DER tree for canonical lengths, valid primitive encodings,
 * exact boundaries, and bounded nesting depth (`<= MAX_DER_DEPTH`).
 */
export function validateDerTree(bytes: Uint8Array, offset = 0, limit = bytes.length, depth = 1): DerElement {
  if (depth > MAX_DER_DEPTH) {
    throw new Error(`ASN.1 DER nesting depth exceeds maximum (${MAX_DER_DEPTH}).`)
  }
  const elem = readDerElement(bytes, offset, limit)
  if (elem.constructed) {
    let at = elem.valueStart
    while (at < elem.end) {
      const child = validateDerTree(bytes, at, elem.end, depth + 1)
      at = child.end
    }
    if (at !== elem.end) throw new Error('Constructed DER element has misaligned children.')
  } else {
    validatePrimitiveDer(elem)
  }
  return elem
}

/** Reads all direct children of a constructed DER element. */
function readChildren(bytes: Uint8Array, parent: DerElement): DerElement[] {
  const children: DerElement[] = []
  let at = parent.valueStart
  while (at < parent.end) {
    const child = readDerElement(bytes, at, parent.end)
    children.push(child)
    at = child.end
  }
  return children
}

function expectTag(elem: DerElement | undefined, tag: number, what: string): DerElement {
  if (elem === undefined || elem.tag !== tag) {
    throw new Error(`Expected DER ${what}.`)
  }
  return elem
}

/** Decodes a canonical DER OBJECT IDENTIFIER value into dotted-decimal string form. */
export function decodeOidValue(value: Uint8Array): string {
  if (value.length === 0) throw new Error('Empty DER OBJECT IDENTIFIER.')
  if ((value[value.length - 1]! & 0x80) !== 0) {
    throw new Error('Truncated DER OBJECT IDENTIFIER.')
  }
  const arcs: string[] = []
  let at = 0
  let first = true
  while (at < value.length) {
    if (value[at] === 0x80) {
      throw new Error('Non-minimal DER OBJECT IDENTIFIER subidentifier.')
    }
    let acc = 0n
    let bytesRead = 0
    while (at < value.length) {
      if (++bytesRead > 16) throw new Error('DER OBJECT IDENTIFIER subidentifier is too large.')
      const b = value[at++]!
      acc = (acc << 7n) | BigInt(b & 0x7f)
      if ((b & 0x80) === 0) break
    }
    if (first) {
      first = false
      if (acc < 40n) {
        arcs.push('0', acc.toString())
      } else if (acc < 80n) {
        arcs.push('1', (acc - 40n).toString())
      } else {
        arcs.push('2', (acc - 80n).toString())
      }
    } else {
      arcs.push(acc.toString())
    }
  }
  return arcs.join('.')
}

function parseNonNegativeSmallInt(elem: DerElement, what: string): number {
  expectTag(elem, TAG_INTEGER, what)
  validatePrimitiveDer(elem)
  if ((elem.value[0]! & 0x80) !== 0) throw new Error(`${what} must not be negative.`)
  const n = bytesToBigInt(elem.value)
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${what} is too large.`)
  return Number(n)
}

function parseAlgorithmIdentifier(bytes: Uint8Array, elem: DerElement): { oid: string; param: DerElement | undefined } {
  expectTag(elem, TAG_SEQUENCE, 'AlgorithmIdentifier')
  const children = readChildren(bytes, elem)
  if (children.length < 1 || children.length > 2) {
    throw new Error('Invalid AlgorithmIdentifier field count.')
  }
  const oidElem = expectTag(children[0], TAG_OID, 'AlgorithmIdentifier OID')
  const oid = decodeOidValue(oidElem.value)
  return { oid, param: children[1] }
}

function validateSignatureAlgorithmParams(alg: { oid: string; param: DerElement | undefined }): void {
  if (alg.oid === OID_ECDSA_WITH_SHA256 || alg.oid === OID_ECDSA_WITH_SHA384) {
    if (alg.param !== undefined) {
      throw new Error('ECDSA signatureAlgorithm must omit parameters.')
    }
  } else if (alg.oid === OID_RSA_WITH_SHA256 || alg.oid === OID_RSA_WITH_SHA384) {
    expectTag(alg.param, TAG_NULL, 'RSA signatureAlgorithm NULL parameter')
  }
}

function validateValidity(bytes: Uint8Array, elem: DerElement): void {
  expectTag(elem, TAG_SEQUENCE, 'Validity')
  const children = readChildren(bytes, elem)
  if (children.length !== 2) throw new Error('Validity must contain notBefore and notAfter.')
  for (const t of children) {
    if (t.tag !== TAG_UTC_TIME && t.tag !== TAG_GENERALIZED_TIME) {
      throw new Error('Validity time must be UTCTime or GeneralizedTime.')
    }
    const expectedLen = t.tag === TAG_UTC_TIME ? 13 : 15
    if (t.value.length !== expectedLen || t.value[expectedLen - 1] !== 0x5a) {
      throw new Error('Validity time must use canonical UTC Z format.')
    }
    for (let i = 0; i < expectedLen - 1; i++) {
      const c = t.value[i]!
      if (c < 0x30 || c > 0x39) throw new Error('Validity time contains non-digit bytes.')
    }
  }
}

function parseSpkiAlgorithm(bytes: Uint8Array, spkiElem: DerElement): SpkiAlgorithm {
  expectTag(spkiElem, TAG_SEQUENCE, 'SubjectPublicKeyInfo')
  const children = readChildren(bytes, spkiElem)
  if (children.length !== 2) throw new Error('SubjectPublicKeyInfo must have 2 fields.')
  const alg = parseAlgorithmIdentifier(bytes, children[0]!)
  const keyBits = expectTag(children[1], TAG_BIT_STRING, 'subjectPublicKey')
  if (keyBits.value[0] !== 0) throw new Error('subjectPublicKey BIT STRING must have 0 unused bits.')
  const rawKey = keyBits.value.subarray(1)

  if (alg.oid === OID_EC_PUBLIC_KEY) {
    const curveElem = expectTag(alg.param, TAG_OID, 'EC namedCurve OID')
    const curveOid = decodeOidValue(curveElem.value)
    if (curveOid === OID_SECP256R1) {
      if (rawKey.length !== 65 || rawKey[0] !== 0x04) {
        throw new Error('ECDSA P-256 public key must be an uncompressed 65-byte point.')
      }
      return 'ecdsa-p256'
    }
    if (curveOid === OID_SECP384R1) {
      if (rawKey.length !== 97 || rawKey[0] !== 0x04) {
        throw new Error('ECDSA P-384 public key must be an uncompressed 97-byte point.')
      }
      return 'ecdsa-p384'
    }
    throw new Error(`Unsupported EC curve OID: ${curveOid}.`)
  }

  if (alg.oid === OID_RSA_ENCRYPTION) {
    expectTag(alg.param, TAG_NULL, 'RSA algorithm NULL parameter')
    const rsaRoot = validateDerTree(rawKey, 0, rawKey.length, 1)
    if (rsaRoot.end !== rawKey.length) throw new Error('RSA public key has trailing bytes.')
    expectTag(rsaRoot, TAG_SEQUENCE, 'RSAPublicKey')
    const rsaFields = readChildren(rawKey, rsaRoot)
    if (rsaFields.length !== 2) throw new Error('RSAPublicKey must have modulus and exponent.')
    const modElem = expectTag(rsaFields[0], TAG_INTEGER, 'RSA modulus')
    const expElem = expectTag(rsaFields[1], TAG_INTEGER, 'RSA publicExponent')
    if ((modElem.value[0]! & 0x80) !== 0 || (expElem.value[0]! & 0x80) !== 0) {
      throw new Error('RSA modulus and exponent must be positive.')
    }
    const modMag = modElem.value[0] === 0 ? modElem.value.subarray(1) : modElem.value
    if (modMag.length < 256 || (modMag.length === 256 && (modMag[0]! & 0x80) === 0)) {
      throw new Error('RSA key modulus must be at least 2048 bits.')
    }
    const expMag = expElem.value[0] === 0 ? expElem.value.subarray(1) : expElem.value
    if (expMag.length === 0 || (expMag[expMag.length - 1]! & 1) === 0 || (expMag.length === 1 && expMag[0]! < 3)) {
      throw new Error('RSA public exponent must be an odd integer >= 3.')
    }
    return 'rsa'
  }

  throw new Error(`Unsupported SubjectPublicKeyInfo algorithm OID: ${alg.oid}.`)
}

function parseBasicConstraints(ext: X509Extension): BasicConstraints {
  const root = validateDerTree(ext.value, 0, ext.value.length, 1)
  if (root.end !== ext.value.length) throw new Error('BasicConstraints has trailing bytes.')
  expectTag(root, TAG_SEQUENCE, 'BasicConstraints')
  const children = readChildren(ext.value, root)
  let at = 0
  let ca = false
  let pathLenConstraint: number | null = null
  if (at < children.length && children[at]!.tag === TAG_BOOLEAN) {
    ca = children[at]!.value[0] === 0xff
    at++
  }
  if (at < children.length && children[at]!.tag === TAG_INTEGER) {
    if (!ca) throw new Error('BasicConstraints pathLenConstraint is only valid when cA is true.')
    pathLenConstraint = parseNonNegativeSmallInt(children[at]!, 'pathLenConstraint')
    at++
  }
  if (at !== children.length) throw new Error('BasicConstraints has unexpected extra fields.')
  return { critical: ext.critical, ca, pathLenConstraint }
}

function parseKeyUsage(ext: X509Extension): KeyUsage {
  const root = validateDerTree(ext.value, 0, ext.value.length, 1)
  if (root.end !== ext.value.length) throw new Error('KeyUsage has trailing bytes.')
  expectTag(root, TAG_BIT_STRING, 'KeyUsage')
  const unusedBits = root.value[0]!
  const bits = root.value.subarray(1)
  const totalBits = bits.length * 8 - unusedBits
  const hasBit = (bitIndex: number): boolean =>
    bitIndex < totalBits && (bits[bitIndex >> 3]! & (0x80 >> (bitIndex & 7))) !== 0
  return {
    digitalSignature: hasBit(0),
    keyCertSign: hasBit(5),
  }
}

function parseYubicoFirmwareVersion(ext: X509Extension): readonly [number, number, number] {
  if (ext.value.length !== 3) {
    throw new Error('Yubico firmware version extension must be exactly 3 bytes.')
  }
  return Object.freeze([ext.value[0]!, ext.value[1]!, ext.value[2]!] as const)
}

function parseFidoAaguidExtension(ext: X509Extension): Uint8Array {
  if (ext.critical) {
    throw new Error('FIDO id-fido-gen-ce-aaguid extension must not be marked critical.')
  }
  const root = validateDerTree(ext.value, 0, ext.value.length, 1)
  if (root.end !== ext.value.length) throw new Error('FIDO AAGUID extension has trailing bytes.')
  expectTag(root, TAG_OCTET_STRING, 'FIDO AAGUID OCTET STRING')
  if (root.value.length !== 16) {
    throw new Error('FIDO AAGUID extension must wrap exactly 16 bytes.')
  }
  return root.value
}

/**
 * Strictly parses an ASN.1 DER-encoded X.509 v1 or v3 certificate.
 *
 * Enforces canonical DER lengths across the entire certificate tree, zero trailing bytes, bounded depth,
 * exact equality between outer and TBS signature algorithm identifiers, non-duplicate extension OIDs,
 * and strict parsing of BasicConstraints, KeyUsage, Yubico firmware OID, and FIDO AAGUID extension.
 * Does NOT check wall-clock `notBefore`/`notAfter` so archival logs verify deterministically.
 */
export function parseX509Certificate(der: Uint8Array): ParsedX509Certificate {
  if (!(der instanceof Uint8Array) || der.length === 0) {
    throw new Error('Empty X.509 certificate.')
  }
  const certElem = validateDerTree(der, 0, der.length, 1)
  if (certElem.end !== der.length) {
    throw new Error('The X.509 certificate has trailing bytes.')
  }
  expectTag(certElem, TAG_SEQUENCE, 'Certificate')
  const certChildren = readChildren(der, certElem)
  if (certChildren.length !== 3) {
    throw new Error('Certificate must have exactly 3 fields.')
  }

  const tbsElem = expectTag(certChildren[0], TAG_SEQUENCE, 'TBSCertificate')
  const outerSigAlgElem = expectTag(certChildren[1], TAG_SEQUENCE, 'outer signatureAlgorithm')
  const sigBitsElem = expectTag(certChildren[2], TAG_BIT_STRING, 'signatureValue')
  if (sigBitsElem.value[0] !== 0) {
    throw new Error('Certificate signatureValue BIT STRING must have 0 unused bits.')
  }
  const signatureBytes = sigBitsElem.value.subarray(1)
  if (signatureBytes.length === 0) {
    throw new Error('Certificate signatureValue is empty.')
  }
  const outerSigAlg = parseAlgorithmIdentifier(der, outerSigAlgElem)
  validateSignatureAlgorithmParams(outerSigAlg)

  const tbsChildren = readChildren(der, tbsElem)
  let at = 0

  let version: 0 | 2 = 0
  if (at < tbsChildren.length && tbsChildren[at]!.tag === TAG_CTX_EXPLICIT_0) {
    const versionChildren = readChildren(der, tbsChildren[at]!)
    if (versionChildren.length !== 1) throw new Error('Invalid TBSCertificate version wrapper.')
    const v = parseNonNegativeSmallInt(versionChildren[0]!, 'TBSCertificate version')
    if (v !== 2) {
      throw new Error('Explicit TBSCertificate version must be v3 (2).')
    }
    version = 2
    at++
  }

  // serialNumber
  expectTag(tbsChildren[at++], TAG_INTEGER, 'serialNumber')

  // signature (inner AlgorithmIdentifier)
  const tbsSigAlgElem = expectTag(tbsChildren[at++], TAG_SEQUENCE, 'TBS signature AlgorithmIdentifier')
  const tbsSigAlg = parseAlgorithmIdentifier(der, tbsSigAlgElem)
  if (outerSigAlg.oid !== tbsSigAlg.oid || !sameBytes(outerSigAlgElem.raw, tbsSigAlgElem.raw)) {
    throw new Error('Outer and TBS signatureAlgorithm fields do not match.')
  }

  // issuer
  const issuerElem = expectTag(tbsChildren[at++], TAG_SEQUENCE, 'issuer Name')
  if (issuerElem.value.length === 0) {
    throw new Error('Certificate issuer Name must not be empty.')
  }

  // validity (structure validated only; wall-clock notBefore/notAfter intentionally not enforced)
  const validityElem = expectTag(tbsChildren[at++], TAG_SEQUENCE, 'Validity')
  validateValidity(der, validityElem)

  // subject
  const subjectElem = expectTag(tbsChildren[at++], TAG_SEQUENCE, 'subject Name')

  // subjectPublicKeyInfo
  const spkiElem = expectTag(tbsChildren[at++], TAG_SEQUENCE, 'SubjectPublicKeyInfo')
  const spkiAlgorithm = parseSpkiAlgorithm(der, spkiElem)

  // Optional issuerUniqueID [1] and subjectUniqueID [2] (v2/v3 only)
  if (at < tbsChildren.length && tbsChildren[at]!.tag === TAG_CTX_IMPLICIT_1) {
    if (version !== 2) throw new Error('issuerUniqueID is not allowed in X.509 v1 certificates.')
    at++
  }
  if (at < tbsChildren.length && tbsChildren[at]!.tag === TAG_CTX_IMPLICIT_2) {
    if (version !== 2) throw new Error('subjectUniqueID is not allowed in X.509 v1 certificates.')
    at++
  }

  // Optional extensions [3] (v3 only)
  const extensions = new Map<string, X509Extension>()
  if (at < tbsChildren.length && tbsChildren[at]!.tag === TAG_CTX_EXPLICIT_3) {
    if (version !== 2) throw new Error('Extensions are only allowed in X.509 v3 certificates.')
    const extWrapper = readChildren(der, tbsChildren[at++]!)
    if (extWrapper.length !== 1) throw new Error('Invalid extensions wrapper.')
    const extSeq = expectTag(extWrapper[0], TAG_SEQUENCE, 'Extensions SEQUENCE')
    const extItems = readChildren(der, extSeq)
    if (extItems.length === 0) throw new Error('Extensions SEQUENCE must not be empty.')
    for (const item of extItems) {
      expectTag(item, TAG_SEQUENCE, 'Extension')
      const fields = readChildren(der, item)
      let f = 0
      const oidElem = expectTag(fields[f++], TAG_OID, 'Extension OID')
      const oid = decodeOidValue(oidElem.value)
      if (extensions.has(oid)) {
        throw new Error(`Duplicate X.509 extension OID: ${oid}.`)
      }
      let critical = false
      if (f < fields.length && fields[f]!.tag === TAG_BOOLEAN) {
        critical = fields[f++]!.value[0] === 0xff
      }
      const valElem = expectTag(fields[f++], TAG_OCTET_STRING, 'Extension value')
      if (f !== fields.length) throw new Error('Extension has unexpected trailing fields.')
      extensions.set(oid, { critical, value: valElem.value })
    }
  }

  if (at !== tbsChildren.length) {
    throw new Error('TBSCertificate has unexpected trailing fields.')
  }

  const bcExt = extensions.get(OID_BASIC_CONSTRAINTS)
  const kuExt = extensions.get(OID_KEY_USAGE)
  const yubicoExt = extensions.get(OID_YUBICO_FIRMWARE_VERSION)
  const fidoAaguidExt = extensions.get(OID_FIDO_GEN_CE_AAGUID)

  return {
    tbsBytes: tbsElem.raw,
    outerSigAlgOid: outerSigAlg.oid,
    tbsSigAlgOid: tbsSigAlg.oid,
    signatureBytes,
    version,
    issuerDer: issuerElem.raw,
    subjectDer: subjectElem.raw,
    spkiDer: spkiElem.raw,
    spkiAlgorithm,
    basicConstraints: bcExt === undefined ? null : parseBasicConstraints(bcExt),
    keyUsage: kuExt === undefined ? null : parseKeyUsage(kuExt),
    extensions,
    yubicoFirmwareVersion: yubicoExt === undefined ? null : parseYubicoFirmwareVersion(yubicoExt),
    fidoAaguid: fidoAaguidExt === undefined ? null : parseFidoAaguidExtension(fidoAaguidExt),
  }
}

/**
 * Strictly converts a DER-encoded ECDSA signature (`SEQUENCE { r INTEGER, s INTEGER }`) into fixed-width
 * IEEE P1363 format (`r || s`, `2 * coordinateSize` bytes) for WebCrypto ECDSA verification.
 *
 * Rejects non-canonical DER lengths, trailing bytes, negative integers, non-minimal leading zeros,
 * zero coordinates, oversized coordinates, and coordinates >= curve order `n`.
 */
export function ecdsaDerToP1363(der: Uint8Array, coordinateSize: 32 | 48): Uint8Array {
  if (!(der instanceof Uint8Array) || der.length === 0) {
    throw new Error('Empty ECDSA DER signature.')
  }
  const root = validateDerTree(der, 0, der.length, 1)
  if (root.end !== der.length) {
    throw new Error('ECDSA DER signature has trailing bytes.')
  }
  expectTag(root, TAG_SEQUENCE, 'ECDSA signature SEQUENCE')
  const children = readChildren(der, root)
  if (children.length !== 2) {
    throw new Error('ECDSA DER signature must contain exactly r and s.')
  }
  const order = coordinateSize === 32 ? P256_N : P384_N
  const out = new Uint8Array(coordinateSize * 2)

  for (let i = 0; i < 2; i++) {
    const intElem = expectTag(children[i], TAG_INTEGER, i === 0 ? 'ECDSA r' : 'ECDSA s')
    const raw = intElem.value
    if ((raw[0]! & 0x80) !== 0) {
      throw new Error('ECDSA signature integer must not be negative.')
    }
    if (raw.length === 1 && raw[0] === 0) {
      throw new Error('ECDSA signature integer must not be zero.')
    }
    const mag = raw[0] === 0 ? raw.subarray(1) : raw
    if (mag.length === 0 || mag.length > coordinateSize) {
      throw new Error('ECDSA signature integer exceeds curve coordinate width.')
    }
    const value = bytesToBigInt(mag)
    if (value < 1n || value >= order) {
      throw new Error('ECDSA signature integer is out of curve range.')
    }
    out.set(mag, (i + 1) * coordinateSize - mag.length)
  }
  return out
}
