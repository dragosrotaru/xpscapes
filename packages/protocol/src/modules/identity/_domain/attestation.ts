/**
 * Pure offline hardware attestation verifier for OpenSSH FIDO2 CTAP keys (`ssh-sk-attest-v01`).
 *
 * Zero external dependencies, zero network access, zero wall-clock checks. Uses standard WebCrypto
 * (`crypto.subtle`) so Node 24 and browsers verify attestation chains identically.
 *
 * Protocol specification: `docs/packages/protocol/suites-and-attestation.md`
 * (`Derived-challenge hardware attestation (ssh-sk-attest-v01)`).
 */

import {
  decodeAuthenticatorExtensions,
  decodeCborByteString,
  decodeCoseKeyPrefix,
  MAX_ATTESTATION_EXTENSIONS_BYTES,
  type CosePublicKey,
} from './cbor.ts'
import {
  OID_ECDSA_WITH_SHA256,
  OID_ECDSA_WITH_SHA384,
  OID_RSA_WITH_SHA256,
  OID_RSA_WITH_SHA384,
  UnsupportedAlgorithmError,
  ecdsaDerToP1363,
  parseX509Certificate,
  type ParsedX509Certificate,
} from './der.ts'
import { PRESENT, SK_ED25519, SK_P256, XPSCAPES_APPLICATION, readKeyBlob, readPublicKey } from './sshsig.ts'
import { attestationChallenge, suiteInfo } from './suites.ts'

export type { CosePublicKey, ParsedX509Certificate }

export const SK_ATTEST_FORMAT = 'ssh-sk-attest-v01'
export const MAX_ATTESTATION_BLOB_BYTES = 8_192
export const MAX_ATTESTATION_INTERMEDIATES = 2
export const MAX_ATTESTATION_CERT_BYTES = 4_096

export const ZERO_AAGUID = '00000000-0000-0000-0000-000000000000'

/**
 * Known software, virtual, and password-manager passkey authenticator AAGUIDs that must never be
 * accepted as certified FIDO2 hardware custody (`custodyTier: 3`).
 */
export const BLOCKED_SOFTWARE_AAGUIDS: readonly string[] = Object.freeze([
  '6028b017-b1d4-4c02-b4b3-afcdafc96bb2', // Windows Hello Software Authenticator
  'bada5566-a7aa-401f-bd96-45619a55120d', // 1Password
  'd548826e-79b4-db40-a3d8-11116f7e8349', // Bitwarden
  'fbfc3007-154e-4ecc-8c0b-6e020557d7bd', // Apple iCloud Keychain
  'dd4ec289-e01d-41c9-bb89-70fa845d4bf2', // Apple iCloud Keychain (Managed)
  'ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4', // Google Password Manager
  '531126d6-e717-415c-9320-3d9aa6981239', // Dashlane
])

export type AttestationRoot = {
  /** Human-readable hardware vendor root name. */
  readonly name: string
  /** Exact ASN.1 DER bytes of the pinned root CA certificate. */
  readonly der: Uint8Array
}

/**
 * Default pinned hardware vendor root CA certificates.
 *
 * Intentionally empty until official vendor root bundles (Yubico, Nitrokey, SoloKeys, Feitian,
 * Google Titan) are downloaded, verified, and pinned after owner approval. Callers and conformance
 * suites pass explicit `roots` via `VerifyAttestationOptions`.
 */
export const DEFAULT_ATTESTATION_ROOTS: readonly AttestationRoot[] = Object.freeze([])

export type ClientDataHashMode = 'raw' | 'sha256'

/**
 * Empirically verified `clientDataHashMode` for OpenSSH `ssh-keygen -O challenge=<file>` (`10.6p2` +
 * `libfido2`, verified on real YubiKey 5C NFC `a25342c0-3cdc-4414-8e46-f4807fca511c` against
 * `Yubico U2F Root CA Serial 457200631`): OpenSSH passes the 32-byte challenge via
 * `fido_cred_set_clientdata`, which hashes it once more with SHA-256 (`'sha256'`).
 */
export const OPENSSH_CLIENT_DATA_HASH_MODE: ClientDataHashMode = 'sha256'

export type DecodedSkAttestation = {
  readonly format: typeof SK_ATTEST_FORMAT
  readonly attestationCert: Uint8Array
  readonly enrollmentSignature: Uint8Array
  readonly authenticatorDataCbor: Uint8Array
  readonly reservedFlags: 0
  readonly reserved: Uint8Array
}

export { MAX_ATTESTATION_EXTENSIONS_BYTES }

export type ParsedAuthenticatorData = {
  readonly rpIdHash: Uint8Array
  readonly flags: number
  readonly signCount: number
  readonly aaguidBytes: Uint8Array
  readonly aaguid: string
  readonly credId: Uint8Array
  readonly coseKeyBytes: Uint8Array
  readonly coseKey: CosePublicKey
  readonly extensionsBytes?: Uint8Array
}

export type CertificateChainResult =
  | { readonly status: 'valid'; readonly leaf: ParsedX509Certificate; readonly rootName: string }
  | { readonly status: 'unrecognized-root'; readonly leaf: ParsedX509Certificate }
  | { readonly status: 'cannot-verify'; readonly algorithm: string; readonly reason: string }
  | { readonly status: 'invalid'; readonly reason: string }

export type AttestationItem = {
  readonly key: string
  readonly format: string
  readonly blobBase64: string
  readonly intermediatesBase64?: readonly string[]
}

export type VerifyAttestationOptions = {
  /** `null` for an inception entry, or the exact `keylog1:<64 hex>` ID of the previous entry for a rotation. */
  readonly previousEntryId: string | null
  /** Required mode for OpenSSH `clientDataHash` derivation (`'raw'` or `'sha256'`; never silently defaulted). */
  readonly clientDataHashMode: ClientDataHashMode
  /** Pinned hardware vendor root CA certificates. Defaults to `DEFAULT_ATTESTATION_ROOTS`. */
  readonly roots?: readonly AttestationRoot[]
  /** Expected FIDO application / RP ID. Defaults to `XPSCAPES_APPLICATION` (`"ssh:xpscapes"`). */
  readonly application?: string
  /** Enforce strict vendor firmware policy (rejects pre-5.7 Yubico EUCLEAK firmware OID). Defaults to `true`. */
  readonly strictRootPolicy?: boolean
}

export type AttestationResult =
  | {
      readonly status: 'valid'
      readonly aaguid: string
      readonly format: 'packed' | 'fido-u2f'
      readonly rootName: string
    }
  | { readonly status: 'unrecognized-root'; readonly aaguid: string }
  | { readonly status: 'cannot-verify'; readonly algorithm: string; readonly reason: string }
  | { readonly status: 'invalid'; readonly reason: string }

const FLAG_AT = 0x40
const FLAG_ED = 0x80
const MAX_BASE64_BLOB_CHARS = Math.ceil(MAX_ATTESTATION_BLOB_BYTES / 3) * 4
const MAX_BASE64_CERT_CHARS = Math.ceil(MAX_ATTESTATION_CERT_BYTES / 3) * 4

const utf8Encode = new TextEncoder()
const MAGIC_BYTES = utf8Encode.encode(SK_ATTEST_FORMAT)
const SUPPORTED_X509_SIG_OIDS = new Set([
  OID_ECDSA_WITH_SHA256,
  OID_ECDSA_WITH_SHA384,
  OID_RSA_WITH_SHA256,
  OID_RSA_WITH_SHA384,
])

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!
  return diff === 0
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

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>))
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

function strictBase64(value: string): Uint8Array | undefined {
  if (value.length === 0 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    return undefined
  }
  let binary: string
  try {
    binary = atob(value)
  } catch {
    return undefined
  }
  const out = Uint8Array.from(binary, (c) => c.charCodeAt(0))
  return toBase64(out) === value ? out : undefined
}

function formatAaguid(bytes: Uint8Array): string {
  let hex = ''
  for (let i = 0; i < 16; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0')
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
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
      throw new Error('The attestation blob is cut short.')
    }
    const out = this.bytes.subarray(this.at, this.at + n)
    this.at += n
    return out
  }

  u32(): number {
    const start = this.at
    this.take(4)
    return this.view.getUint32(start)
  }

  string(): Uint8Array {
    return this.take(this.u32())
  }

  end(): void {
    if (this.at !== this.bytes.length) {
      throw new Error('The attestation blob has trailing bytes.')
    }
  }
}

/**
 * Derives the 32-byte FIDO2 `clientDataHash` from the 32-byte derived attestation challenge.
 *
 * Callers must pass `mode` explicitly (`'raw'` or `'sha256'`); this helper never silently defaults
 * so locking empirical OpenSSH `sk-usbhid.c` behavior (`fido_cred_set_clientdata_hash` raw passthrough
 * vs `fido_cred_set_clientdata` SHA-256 re-hash) against a real hardware key vector is explicit at every call site.
 */
export async function computeClientDataHash(challenge: Uint8Array, mode: ClientDataHashMode): Promise<Uint8Array> {
  if (!(challenge instanceof Uint8Array) || challenge.length !== 32) {
    throw new Error('The attestation challenge must be 32 bytes.')
  }
  if (mode === 'raw') return challenge
  if (mode === 'sha256') return sha256(challenge)
  throw new Error('The attestation clientDataHashMode must be "raw" or "sha256".')
}

/**
 * Strictly decodes an OpenSSH `ssh-sk-attest-v01` binary blob per `PROTOCOL.u2f`:
 * `string("ssh-sk-attest-v01") || string(cert) || string(sig) || string(authDataCbor) || uint32(0) || string("")`
 * with zero trailing bytes.
 */
export function decodeSkAttestation(blob: Uint8Array): DecodedSkAttestation {
  if (!(blob instanceof Uint8Array) || blob.length === 0) {
    throw new Error('The attestation blob is empty.')
  }
  if (blob.length > MAX_ATTESTATION_BLOB_BYTES) {
    throw new Error(`The attestation blob exceeds the ${MAX_ATTESTATION_BLOB_BYTES}-byte limit.`)
  }
  const r = new SshReader(blob)
  const magic = r.string()
  if (!sameBytes(magic, MAGIC_BYTES)) {
    throw new Error(`The attestation blob magic must be ${SK_ATTEST_FORMAT}.`)
  }
  const attestationCert = r.string()
  if (attestationCert.length === 0 || attestationCert.length > MAX_ATTESTATION_CERT_BYTES) {
    throw new Error('The attestation certificate has an invalid byte length.')
  }
  const enrollmentSignature = r.string()
  if (enrollmentSignature.length === 0) {
    throw new Error('The attestation enrollment signature is empty.')
  }
  const authenticatorDataCbor = r.string()
  if (authenticatorDataCbor.length === 0) {
    throw new Error('The attestation authenticatorData is empty.')
  }
  const reservedFlags = r.u32()
  if (reservedFlags !== 0) {
    throw new Error('The attestation reservedFlags field must be 0.')
  }
  const reserved = r.string()
  if (reserved.length !== 0) {
    throw new Error('The attestation reserved field must be empty.')
  }
  r.end()
  return {
    format: SK_ATTEST_FORMAT,
    attestationCert,
    enrollmentSignature,
    authenticatorDataCbor,
    reservedFlags: 0,
    reserved,
  }
}

/**
 * Strictly parses raw FIDO2 CTAP2 `authenticatorData` bytes, requiring both `AT` (`0x40`) and
 * `UP` (`0x01`) flags, decoding the canonical CBOR `COSE_Key`, and enforcing either zero trailing
 * bytes (when `ED` is clear) or a strictly canonical CTAP2 CBOR extensions map (when `ED` is set).
 */
export function parseAuthenticatorData(rawAuthData: Uint8Array): ParsedAuthenticatorData {
  if (!(rawAuthData instanceof Uint8Array) || rawAuthData.length < 55) {
    throw new Error('The authenticatorData is too short.')
  }
  const rpIdHash = rawAuthData.subarray(0, 32)
  const flags = rawAuthData[32]!
  if ((flags & FLAG_AT) === 0) {
    throw new Error('The authenticatorData AT (attested credential data) flag is not set.')
  }
  if ((flags & PRESENT) === 0) {
    throw new Error('The authenticatorData UP (user present) flag is not set.')
  }
  const view = new DataView(rawAuthData.buffer, rawAuthData.byteOffset, rawAuthData.byteLength)
  const signCount = view.getUint32(33)
  const aaguidBytes = rawAuthData.subarray(37, 53)
  const aaguid = formatAaguid(aaguidBytes)
  const credIdLen = view.getUint16(53)
  if (credIdLen === 0 || 55 + credIdLen >= rawAuthData.length) {
    throw new Error('The authenticatorData credentialId length is invalid.')
  }
  const credId = rawAuthData.subarray(55, 55 + credIdLen)
  const afterCredId = rawAuthData.subarray(55 + credIdLen)
  const { coseKey, bytesConsumed } = decodeCoseKeyPrefix(afterCredId)
  const coseKeyBytes = afterCredId.subarray(0, bytesConsumed)
  const trailing = afterCredId.subarray(bytesConsumed)
  let extensionsBytes: Uint8Array | undefined
  if ((flags & FLAG_ED) !== 0) {
    decodeAuthenticatorExtensions(trailing)
    extensionsBytes = trailing
  } else if (trailing.length !== 0) {
    throw new Error('The CBOR input has trailing bytes.')
  }
  return {
    rpIdHash,
    flags,
    signCount,
    aaguidBytes,
    aaguid,
    credId,
    coseKeyBytes,
    coseKey,
    ...(extensionsBytes !== undefined ? { extensionsBytes } : {}),
  }
}

/**
 * The signature of `child` under the key of `issuer`. `unsupported` when the algorithm of the signature is none that
 * this reader checks: then the answer is `cannot-verify`, never `invalid` (a genuine certificate is not a forgery).
 */
async function verifyX509Signature(
  child: ParsedX509Certificate,
  issuer: ParsedX509Certificate,
): Promise<'valid' | 'invalid' | 'unsupported'> {
  const oid = child.outerSigAlgOid
  if (oid === OID_ECDSA_WITH_SHA256 || oid === OID_ECDSA_WITH_SHA384) {
    if (issuer.spkiAlgorithm !== 'ecdsa-p256' && issuer.spkiAlgorithm !== 'ecdsa-p384') {
      return 'invalid'
    }
    const namedCurve = issuer.spkiAlgorithm === 'ecdsa-p256' ? 'P-256' : 'P-384'
    const coordSize = issuer.spkiAlgorithm === 'ecdsa-p256' ? 32 : 48
    const hash = oid === OID_ECDSA_WITH_SHA256 ? 'SHA-256' : 'SHA-384'
    let p1363: Uint8Array
    try {
      p1363 = ecdsaDerToP1363(child.signatureBytes, coordSize)
    } catch {
      return 'invalid'
    }
    try {
      const key = await crypto.subtle.importKey(
        'spki',
        issuer.spkiDer as Uint8Array<ArrayBuffer>,
        { name: 'ECDSA', namedCurve },
        false,
        ['verify'],
      )
      const good = await crypto.subtle.verify(
        { name: 'ECDSA', hash },
        key,
        p1363 as Uint8Array<ArrayBuffer>,
        child.tbsBytes as Uint8Array<ArrayBuffer>,
      )
      return good ? 'valid' : 'invalid'
    } catch {
      return 'invalid'
    }
  }

  if (oid === OID_RSA_WITH_SHA256 || oid === OID_RSA_WITH_SHA384) {
    if (issuer.spkiAlgorithm !== 'rsa') {
      return 'invalid'
    }
    const hash = oid === OID_RSA_WITH_SHA256 ? 'SHA-256' : 'SHA-384'
    try {
      const key = await crypto.subtle.importKey(
        'spki',
        issuer.spkiDer as Uint8Array<ArrayBuffer>,
        { name: 'RSASSA-PKCS1-v1_5', hash },
        false,
        ['verify'],
      )
      const good = await crypto.subtle.verify(
        { name: 'RSASSA-PKCS1-v1_5' },
        key,
        child.signatureBytes as Uint8Array<ArrayBuffer>,
        child.tbsBytes as Uint8Array<ArrayBuffer>,
      )
      return good ? 'valid' : 'invalid'
    } catch {
      return 'invalid'
    }
  }

  return 'unsupported'
}

const invalidResult = (reason: string) => ({ status: 'invalid' as const, reason })
const cannotVerifyResult = (algorithm: string, reason: string) => ({
  status: 'cannot-verify' as const,
  algorithm,
  reason,
})
const unsupportedSignature = (child: ParsedX509Certificate) =>
  cannotVerifyResult(child.outerSigAlgOid, `Unsupported X.509 signature algorithm OID: ${child.outerSigAlgOid}.`)

/**
 * Verifies an X.509 DER attestation certificate chain offline against pinned root CAs.
 *
 * Enforces certificate size and chain-length bounds, strict ASN.1 DER parsing, `CA: false` on the leaf,
 * `CA: true` + `KeyUsage.keyCertSign` + `pathLenConstraint` on intermediates and roots, exact raw DER
 * issuer/subject chain matching, and WebCrypto cryptographic signatures (ECDSA P-256/SHA-256,
 * ECDSA P-384/SHA-384, RSASSA-PKCS1-v1_5/SHA-256 & SHA-384). Intentionally skips wall-clock
 * `notBefore`/`notAfter` checks so archival key logs verify deterministically years later.
 */
export async function verifyCertificateChain(
  leafDer: Uint8Array,
  intermediatesDer: readonly Uint8Array[] = [],
  roots: readonly AttestationRoot[] = DEFAULT_ATTESTATION_ROOTS,
): Promise<CertificateChainResult> {
  if (!(leafDer instanceof Uint8Array) || leafDer.length === 0 || leafDer.length > MAX_ATTESTATION_CERT_BYTES) {
    return invalidResult('The attestation leaf certificate exceeds bounds or is empty.')
  }
  if (!Array.isArray(intermediatesDer) || intermediatesDer.length > MAX_ATTESTATION_INTERMEDIATES) {
    return invalidResult(`At most ${MAX_ATTESTATION_INTERMEDIATES} intermediate certificates are allowed.`)
  }
  if (!Array.isArray(roots)) {
    return invalidResult('The pinned attestation roots list must be an array.')
  }
  for (const der of intermediatesDer) {
    if (!(der instanceof Uint8Array) || der.length === 0 || der.length > MAX_ATTESTATION_CERT_BYTES) {
      return invalidResult('An intermediate certificate exceeds bounds or is empty.')
    }
  }

  let leaf: ParsedX509Certificate
  try {
    leaf = parseX509Certificate(leafDer)
  } catch (error) {
    if (error instanceof UnsupportedAlgorithmError) {
      return cannotVerifyResult(error.algorithm, error.message)
    }
    return invalidResult(error instanceof Error ? error.message : 'The attestation leaf certificate is malformed.')
  }

  if (sameBytes(leaf.issuerDer, leaf.subjectDer)) {
    return invalidResult('The attestation leaf certificate must not be self-issued.')
  }
  if (leaf.basicConstraints !== null && leaf.basicConstraints.ca) {
    return invalidResult('The attestation leaf certificate must not have BasicConstraints CA=true.')
  }
  if (leaf.keyUsage !== null && leaf.keyUsage.keyCertSign) {
    return invalidResult('The attestation leaf certificate must not have KeyUsage keyCertSign.')
  }
  if (leaf.keyUsage !== null && leaf.keyUsage.cRLSign) {
    return invalidResult('The attestation leaf certificate must not have KeyUsage cRLSign.')
  }
  if (leaf.keyUsage !== null && !leaf.keyUsage.digitalSignature) {
    return invalidResult('The attestation leaf certificate KeyUsage does not permit digitalSignature.')
  }

  const seenSubjects: Uint8Array[] = [leaf.subjectDer]
  const intermediates: ParsedX509Certificate[] = []
  for (let j = 0; j < intermediatesDer.length; j++) {
    let cert: ParsedX509Certificate
    try {
      cert = parseX509Certificate(intermediatesDer[j]!)
    } catch (error) {
      if (error instanceof UnsupportedAlgorithmError) {
        return cannotVerifyResult(error.algorithm, error.message)
      }
      return invalidResult(error instanceof Error ? error.message : 'An intermediate certificate is malformed.')
    }
    if (sameBytes(cert.issuerDer, cert.subjectDer)) {
      return invalidResult('An intermediate CA certificate must not be self-issued.')
    }
    for (const seen of seenSubjects) {
      if (sameBytes(cert.subjectDer, seen)) {
        return invalidResult('The certificate chain contains a duplicate subject or cycle.')
      }
    }
    seenSubjects.push(cert.subjectDer)
    if (cert.basicConstraints === null || !cert.basicConstraints.ca) {
      return invalidResult('An intermediate CA certificate is missing BasicConstraints CA=true.')
    }
    if (cert.keyUsage === null || !cert.keyUsage.keyCertSign) {
      return invalidResult('An intermediate CA certificate is missing KeyUsage keyCertSign.')
    }
    if (cert.basicConstraints.pathLenConstraint !== null && j > cert.basicConstraints.pathLenConstraint) {
      return invalidResult('The certificate chain exceeds an intermediate CA pathLenConstraint.')
    }
    intermediates.push(cert)
  }

  const chain: readonly ParsedX509Certificate[] = [leaf, ...intermediates]
  for (let i = 0; i < chain.length - 1; i++) {
    const child = chain[i]!
    const issuer = chain[i + 1]!
    if (!sameBytes(child.issuerDer, issuer.subjectDer)) {
      return invalidResult('The certificate chain issuer does not match the parent subject.')
    }
    // The first link that fails gives the answer, in the order of the chain (as the Rust reader).
    const signature = await verifyX509Signature(child, issuer)
    if (signature === 'unsupported') return unsupportedSignature(child)
    if (signature === 'invalid') {
      return invalidResult('A certificate signature in the attestation chain is invalid.')
    }
  }

  const top = chain[chain.length - 1]!
  for (const seen of seenSubjects) {
    if (sameBytes(top.issuerDer, seen)) {
      return invalidResult('The certificate chain contains a cycle.')
    }
  }

  const parsedRoots: { root: AttestationRoot; cert: ParsedX509Certificate }[] = []
  for (const root of roots) {
    if (
      typeof root !== 'object' ||
      root === null ||
      typeof root.name !== 'string' ||
      root.name.length === 0 ||
      !(root.der instanceof Uint8Array) ||
      root.der.length === 0 ||
      root.der.length > MAX_ATTESTATION_CERT_BYTES
    ) {
      return invalidResult('A pinned root CA entry is malformed or exceeds bounds.')
    }
    try {
      parsedRoots.push({ root, cert: parseX509Certificate(root.der) })
    } catch (error) {
      if (error instanceof UnsupportedAlgorithmError) {
        return cannotVerifyResult(error.algorithm, error.message)
      }
      return invalidResult(error instanceof Error ? error.message : 'A pinned root CA certificate is malformed.')
    }
  }

  let matchedSubject = false
  for (const { root, cert: rootCert } of parsedRoots) {
    if (!sameBytes(top.issuerDer, rootCert.subjectDer)) continue
    matchedSubject = true
    const signature = await verifyX509Signature(top, rootCert)
    // The algorithm is that of the signature of `top`: no other root with this subject can check it either.
    if (signature === 'unsupported') return unsupportedSignature(top)
    if (signature === 'valid') {
      if (rootCert.basicConstraints === null || !rootCert.basicConstraints.ca) {
        return invalidResult('The pinned root CA certificate is missing BasicConstraints CA=true.')
      }
      if (rootCert.keyUsage === null || !rootCert.keyUsage.keyCertSign) {
        return invalidResult('The pinned root CA certificate is missing KeyUsage keyCertSign.')
      }
      if (
        rootCert.basicConstraints.pathLenConstraint !== null &&
        intermediates.length > rootCert.basicConstraints.pathLenConstraint
      ) {
        return invalidResult('The certificate chain exceeds the root CA pathLenConstraint.')
      }
      return { status: 'valid', leaf, rootName: root.name }
    }
  }

  if (matchedSubject) {
    return invalidResult('The certificate signature does not verify under the matching pinned root CA.')
  }

  if (!SUPPORTED_X509_SIG_OIDS.has(top.outerSigAlgOid)) {
    return cannotVerifyResult(top.outerSigAlgOid, `Unsupported X.509 signature algorithm OID: ${top.outerSigAlgOid}.`)
  }
  if (top.outerSigAlgOid === OID_ECDSA_WITH_SHA256 || top.outerSigAlgOid === OID_ECDSA_WITH_SHA384) {
    try {
      ecdsaDerToP1363(top.signatureBytes, 48)
    } catch {
      return invalidResult('The top certificate ECDSA signature is not canonical DER.')
    }
  } else if (top.signatureBytes.length < 256) {
    return invalidResult('The top certificate RSA signature is shorter than a 2048-bit modulus.')
  }

  return { status: 'unrecognized-root', leaf }
}

async function verifyEnrollmentSignature(
  leaf: ParsedX509Certificate,
  signatureBytes: Uint8Array,
  rawAuthData: Uint8Array,
  authData: ParsedAuthenticatorData,
  clientDataHash: Uint8Array,
): Promise<'packed' | 'fido-u2f' | null> {
  let key: CryptoKey
  let verifyAlg: AlgorithmIdentifier | EcdsaParams
  let normalizedSig: Uint8Array

  try {
    if (leaf.spkiAlgorithm === 'ecdsa-p256') {
      normalizedSig = ecdsaDerToP1363(signatureBytes, 32)
      key = await crypto.subtle.importKey(
        'spki',
        leaf.spkiDer as Uint8Array<ArrayBuffer>,
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify'],
      )
      verifyAlg = { name: 'ECDSA', hash: 'SHA-256' }
    } else if (leaf.spkiAlgorithm === 'ecdsa-p384') {
      normalizedSig = ecdsaDerToP1363(signatureBytes, 48)
      key = await crypto.subtle.importKey(
        'spki',
        leaf.spkiDer as Uint8Array<ArrayBuffer>,
        { name: 'ECDSA', namedCurve: 'P-384' },
        false,
        ['verify'],
      )
      verifyAlg = { name: 'ECDSA', hash: 'SHA-384' }
    } else {
      normalizedSig = signatureBytes
      key = await crypto.subtle.importKey(
        'spki',
        leaf.spkiDer as Uint8Array<ArrayBuffer>,
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify'],
      )
      verifyAlg = { name: 'RSASSA-PKCS1-v1_5' }
    }
  } catch {
    return null
  }

  // 1. FIDO2 CTAP2 packed attestation: rawAuthData || clientDataHash
  const packedSigned = concat(rawAuthData, clientDataHash)
  try {
    const packedValid = await crypto.subtle.verify(
      verifyAlg,
      key,
      normalizedSig as Uint8Array<ArrayBuffer>,
      packedSigned as Uint8Array<ArrayBuffer>,
    )
    if (packedValid) return 'packed'
  } catch {
    return null
  }

  // 2. CTAP1 / FIDO U2F attestation (P-256 credential + P-256 leaf cert, no CTAP2 extensions):
  //    0x00 || rpIdHash[32] || clientDataHash[32] || credId || 0x04 || x[32] || y[32]
  if ((authData.flags & FLAG_ED) === 0 && authData.coseKey.kind === 'p256' && leaf.spkiAlgorithm === 'ecdsa-p256') {
    const u2fSigned = concat(
      Uint8Array.of(0x00),
      authData.rpIdHash,
      clientDataHash,
      authData.credId,
      authData.coseKey.uncompressedPoint,
    )
    try {
      const u2fValid = await crypto.subtle.verify(
        verifyAlg,
        key,
        normalizedSig as Uint8Array<ArrayBuffer>,
        u2fSigned as Uint8Array<ArrayBuffer>,
      )
      if (u2fValid) return 'fido-u2f'
    } catch {
      return null
    }
  }

  return null
}

function isPre57YubicoFirmware(version: readonly [number, number, number]): boolean {
  const [major, minor] = version
  return major < 5 || (major === 5 && minor < 7)
}

/**
 * Verifies a Key Log `v: 2` hardware attestation item (`ssh-sk-attest-v01`) completely offline.
 *
 * Returns:
 * - `{ status: 'valid', aaguid, format, rootName }` when every cryptographic, policy, and pinned-root check passes.
 * - `{ status: 'unrecognized-root', aaguid }` ONLY when every internal chain signature, leaf/CA constraint,
 *   authenticatorData check, AAGUID check, firmware policy check, COSE_Key match, and enrollment signature
 *   passes, and the sole unverified fact is that the top root CA is absent from `options.roots`.
 * - `{ status: 'invalid', reason }` on any structural, cryptographic, policy, or binding failure.
 */
export async function verifySkAttestation(
  item: AttestationItem,
  options: VerifyAttestationOptions,
): Promise<AttestationResult> {
  if (typeof item !== 'object' || item === null || Array.isArray(item)) {
    return invalidResult('The attestation item must be an object.')
  }
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    return invalidResult('The attestation verification options must be an object.')
  }
  if (options.clientDataHashMode !== 'raw' && options.clientDataHashMode !== 'sha256') {
    return invalidResult('The attestation clientDataHashMode must be explicitly set to "raw" or "sha256".')
  }
  if (options.strictRootPolicy !== undefined && typeof options.strictRootPolicy !== 'boolean') {
    return invalidResult('The attestation strictRootPolicy option must be a boolean.')
  }
  if (options.roots !== undefined && !Array.isArray(options.roots)) {
    return invalidResult('The attestation roots option must be an array.')
  }
  for (const field of Object.keys(item)) {
    if (field !== 'key' && field !== 'format' && field !== 'blobBase64' && field !== 'intermediatesBase64') {
      return invalidResult(`Unexpected attestation item field: ${field}.`)
    }
  }
  if (item.format !== SK_ATTEST_FORMAT) {
    return invalidResult(`The attestation format must be ${SK_ATTEST_FORMAT}.`)
  }
  if (typeof item.key !== 'string') {
    return invalidResult('The attestation key must be a string.')
  }
  const info = suiteInfo(item.key)
  if (info === undefined || !info.attestedCapable) {
    return invalidResult('Only FIDO2 CTAP hardware key suites can carry hardware attestation.')
  }

  const expectedApplication = options.application ?? XPSCAPES_APPLICATION
  if (typeof expectedApplication !== 'string' || expectedApplication.length === 0) {
    return invalidResult('The expected hardware application must be a non-empty string.')
  }

  let keyParts: ReturnType<typeof readKeyBlob>
  try {
    const { type, blob } = readPublicKey(item.key)
    if (`${type} ${toBase64(blob)}` !== item.key) {
      return invalidResult('The attestation key must be a canonical .pub line with no comment.')
    }
    keyParts = readKeyBlob(blob)
  } catch (error) {
    return invalidResult(error instanceof Error ? error.message : 'The attestation public key is invalid.')
  }

  if (keyParts.application !== expectedApplication) {
    return invalidResult(`The key belongs to another application (${keyParts.application ?? 'none'}).`)
  }

  if (typeof item.blobBase64 !== 'string' || item.blobBase64.length > MAX_BASE64_BLOB_CHARS) {
    return invalidResult(
      `The attestation blobBase64 is missing or exceeds the ${MAX_ATTESTATION_BLOB_BYTES}-byte limit.`,
    )
  }
  const blob = strictBase64(item.blobBase64)
  if (blob === undefined) {
    return invalidResult('The attestation blobBase64 is not canonical RFC 4648 base64.')
  }
  if (blob.length > MAX_ATTESTATION_BLOB_BYTES) {
    return invalidResult(`The attestation blob exceeds the ${MAX_ATTESTATION_BLOB_BYTES}-byte limit.`)
  }

  const intermediatesDer: Uint8Array[] = []
  if (item.intermediatesBase64 !== undefined) {
    if (
      !Array.isArray(item.intermediatesBase64) ||
      item.intermediatesBase64.length < 1 ||
      item.intermediatesBase64.length > MAX_ATTESTATION_INTERMEDIATES
    ) {
      return invalidResult(
        `When present, intermediatesBase64 must contain 1 to ${MAX_ATTESTATION_INTERMEDIATES} certificates.`,
      )
    }
    for (const encoded of item.intermediatesBase64) {
      if (typeof encoded !== 'string' || encoded.length > MAX_BASE64_CERT_CHARS) {
        return invalidResult(`An intermediate certificate exceeds the ${MAX_ATTESTATION_CERT_BYTES}-byte limit.`)
      }
      const der = strictBase64(encoded)
      if (der === undefined) {
        return invalidResult('An intermediate certificate is not canonical RFC 4648 base64.')
      }
      if (der.length === 0 || der.length > MAX_ATTESTATION_CERT_BYTES) {
        return invalidResult(`An intermediate certificate exceeds the ${MAX_ATTESTATION_CERT_BYTES}-byte limit.`)
      }
      intermediatesDer.push(der)
    }
  }

  let decoded: DecodedSkAttestation
  try {
    decoded = decodeSkAttestation(blob)
  } catch (error) {
    return invalidResult(error instanceof Error ? error.message : 'The attestation blob is malformed.')
  }

  const roots = options.roots ?? DEFAULT_ATTESTATION_ROOTS
  const chainResult = await verifyCertificateChain(decoded.attestationCert, intermediatesDer, roots)
  if (chainResult.status === 'invalid') {
    return invalidResult(chainResult.reason)
  }
  if (chainResult.status === 'cannot-verify') {
    return cannotVerifyResult(chainResult.algorithm, chainResult.reason)
  }
  const { leaf } = chainResult

  let rawAuthData: Uint8Array
  try {
    rawAuthData = decodeCborByteString(decoded.authenticatorDataCbor)
  } catch (error) {
    return invalidResult(
      error instanceof Error ? error.message : 'The attestation authenticatorData CBOR is malformed.',
    )
  }

  let authData: ParsedAuthenticatorData
  try {
    authData = parseAuthenticatorData(rawAuthData)
  } catch (error) {
    return invalidResult(error instanceof Error ? error.message : 'The attestation authenticatorData is malformed.')
  }

  const expectedRpIdHash = await sha256(utf8Encode.encode(expectedApplication))
  if (!sameBytes(authData.rpIdHash, expectedRpIdHash)) {
    return invalidResult('The authenticatorData rpIdHash does not match the expected application.')
  }

  if (authData.aaguid === ZERO_AAGUID) {
    return invalidResult('The authenticator AAGUID must not be all-zero.')
  }
  if (BLOCKED_SOFTWARE_AAGUIDS.includes(authData.aaguid)) {
    return invalidResult(`The authenticator AAGUID (${authData.aaguid}) is a blocked software authenticator.`)
  }
  if (leaf.fidoAaguid !== null && !sameBytes(leaf.fidoAaguid, authData.aaguidBytes)) {
    return invalidResult('The leaf certificate FIDO AAGUID extension does not match authenticatorData.')
  }

  const strictRootPolicy = options.strictRootPolicy !== false
  if (strictRootPolicy && leaf.yubicoFirmwareVersion !== null && isPre57YubicoFirmware(leaf.yubicoFirmwareVersion)) {
    return invalidResult('The YubiKey attestation certificate reports pre-5.7 firmware affected by EUCLEAK.')
  }

  if (keyParts.type === SK_P256) {
    if (authData.coseKey.kind !== 'p256' || !sameBytes(authData.coseKey.uncompressedPoint, keyParts.key)) {
      return invalidResult('The COSE_Key P-256 public key does not match the attested device key.')
    }
  } else if (keyParts.type === SK_ED25519) {
    if (authData.coseKey.kind !== 'ed25519' || !sameBytes(authData.coseKey.publicKey, keyParts.key)) {
      return invalidResult('The COSE_Key Ed25519 public key does not match the attested device key.')
    }
  } else {
    return invalidResult(`Unsupported attested key suite: ${keyParts.type}.`)
  }

  let clientDataHash: Uint8Array
  try {
    const challenge = await attestationChallenge(options.previousEntryId)
    clientDataHash = await computeClientDataHash(challenge, options.clientDataHashMode)
  } catch (error) {
    return invalidResult(error instanceof Error ? error.message : 'Could not derive the attestation challenge.')
  }

  const verifiedFormat = await verifyEnrollmentSignature(
    leaf,
    decoded.enrollmentSignature,
    rawAuthData,
    authData,
    clientDataHash,
  )
  if (verifiedFormat === null) {
    return invalidResult('The attestation enrollment signature does not match the leaf certificate.')
  }

  if (chainResult.status === 'unrecognized-root') {
    return { status: 'unrecognized-root', aaguid: authData.aaguid }
  }

  return {
    status: 'valid',
    aaguid: authData.aaguid,
    format: verifiedFormat,
    rootName: chainResult.rootName,
  }
}
