/**
 * Hybrid Post-Quantum Private Vault & Ciphertext-Hash CAS.
 *
 * NODE-ONLY MODULE: Imports `node:crypto` (Node 24+ native OpenSSL 3.5+ PQC).
 * DO NOT import from browser-bundled viewer/player entrypoints; browsers will use audited WASM once bundled.
 *
 * Security invariants:
 *   - Hybrid PQ KEM from day one against HNDL (custom DER-SPKI SHA3-256 combiner). The one suite is
 *     `hybrid-mlkem1024-x25519@1` (ML-KEM-1024 + X25519, SHA3-256 combiner).
 *   - Wraps a 256-bit (32-byte) random CEK (full 128-bit PQ symmetric margin).
 *   - Encrypts payloads in 64 KiB STREAM chunks with ChaCha20-Poly1305 + per-chunk derived nonces + final flag in AAD.
 *   - Explicit 32-byte key-commitment tag binds CEK + ciphertext header (blocks multi-recipient invisible-salamander attacks).
 *   - Strict separation of ciphertext blob (`cipher1:<sha256>`) and key-envelope object (`env1:<sha256>`):
 *     `cipher1:` and `env1:` hash raw opaque blob bytes (like `sha256:` raw content IDs), whereas signed `stmt1:` /
 *     `keylog1:` / `form1:` IDs use domain-separated `xpscapes:<tag>\0`.
 *     `rewrapVaultEnvelope` changes the recipients WITHOUT changing `cipher1:` by a single byte!
 *   - Never mixes classical-only and PQ recipients on one file.
 *   - The tag of a record holds its version. A reader refuses a record or stanza with a missing, extra or
 *     malformed field.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  decapsulate,
  diffieHellman,
  encapsulate,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
  type KeyObject,
} from 'node:crypto'
import {
  cBytes,
  cInt,
  cList,
  cRecord,
  cStr,
  decodeCanonical,
  encodeCanonical,
  readCanonicalRecord,
  type CanonicalValue,
} from '../../canonical/_domain/canonical.ts'

export const VAULT_KEM_SUITE = 'hybrid-mlkem1024-x25519@1'
export type VaultKemSuite = typeof VAULT_KEM_SUITE

export interface VaultPublicKey {
  readonly suite: VaultKemSuite
  readonly id: string
  readonly x25519Spki: Uint8Array
  readonly mlkemSpki: Uint8Array
}

export interface VaultKeyPair {
  readonly publicKey: VaultPublicKey
  readonly x25519Pkcs8: Uint8Array
  readonly mlkemPkcs8: Uint8Array
}

export interface SealedVaultObject {
  readonly ciphertextId: string
  readonly ciphertextBlob: Uint8Array
  readonly envelopeId: string
  readonly keyEnvelope: Uint8Array
}

export interface PrivateManifestEntry {
  readonly scope: string
  readonly ciphertextId: string
  readonly envelopeId: string
  readonly cipherBytes: number
}

const CHUNK_SIZE = 64 * 1024
const CIPHER_MAGIC = new Uint8Array([0x58, 0x50, 0x56, 0x31]) // "XPV1"

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** The fields of each record, in the sorted order of the canonical bytes. */
const ENVELOPE_FIELDS = ['ciphertextId', 'commitment', 'stanzas']
const STANZA_FIELDS = ['ephX25519', 'pqCiphertext', 'recipientId', 'suite', 'wrapNonce', 'wrappedCek']

function hasFields(fields: ReadonlyMap<string, CanonicalValue>, names: readonly string[]): boolean {
  return fields.size === names.length && names.every((name) => fields.has(name))
}

export function generateVaultKeyPair(): VaultKeyPair {
  const x = generateKeyPairSync('x25519')
  const pq = generateKeyPairSync('ml-kem-1024')
  const x25519Spki = new Uint8Array(x.publicKey.export({ format: 'der', type: 'spki' }))
  const mlkemSpki = new Uint8Array(pq.publicKey.export({ format: 'der', type: 'spki' }))
  const x25519Pkcs8 = new Uint8Array(x.privateKey.export({ format: 'der', type: 'pkcs8' }))
  const mlkemPkcs8 = new Uint8Array(pq.privateKey.export({ format: 'der', type: 'pkcs8' }))
  const id =
    'vaultkey1:' +
    createHash('sha384')
      .update(VAULT_KEM_SUITE, 'utf8')
      .update('\0')
      .update(x25519Spki)
      .update(mlkemSpki)
      .digest('hex')
      .slice(0, 32)
  return {
    publicKey: { suite: VAULT_KEM_SUITE, id, x25519Spki, mlkemSpki },
    x25519Pkcs8,
    mlkemPkcs8,
  }
}

/** Hybrid SHA3-256 combiner: IND-CCA secure if EITHER X25519 OR ML-KEM holds. */
function combineHybridSecret(
  suite: VaultKemSuite,
  pqShared: Uint8Array,
  xShared: Uint8Array,
  pqCiphertext: Uint8Array,
  ephXSpki: Uint8Array,
  recipXSpki: Uint8Array,
): Uint8Array {
  return new Uint8Array(
    createHash('sha3-256')
      .update('xpscapes:hybrid-kem:v1\0', 'utf8')
      .update(suite, 'utf8')
      .update('\0', 'utf8')
      .update(pqShared)
      .update(xShared)
      .update(pqCiphertext)
      .update(ephXSpki)
      .update(recipXSpki)
      .digest(),
  )
}

function deriveChunkNonce(salt: Uint8Array, chunkIndex: number, isFinal: boolean): Uint8Array {
  const info = new Uint8Array(13)
  new TextEncoder().encodeInto('xps-chunk', info)
  new DataView(info.buffer).setUint32(9, chunkIndex, false)
  const key = hkdfSync('sha256', salt, new Uint8Array([isFinal ? 1 : 0]), info, 12)
  return new Uint8Array(key)
}

function computeKeyCommitment(cek: Uint8Array, salt: Uint8Array, ciphertextId: string): Uint8Array {
  return new Uint8Array(
    createHash('sha256')
      .update('xpscapes:vault-commit:v1\0', 'utf8')
      .update(cek)
      .update(salt)
      .update(ciphertextId, 'utf8')
      .digest(),
  )
}

function encryptPayloadChunks(
  plaintext: Uint8Array,
  cek: Uint8Array,
): { ciphertextBlob: Uint8Array; salt: Uint8Array } {
  const salt = new Uint8Array(randomBytes(32))
  const chunks: Uint8Array[] = [CIPHER_MAGIC, salt]
  const totalChunks = Math.max(1, Math.ceil(plaintext.length / CHUNK_SIZE))

  for (let i = 0; i < totalChunks; i++) {
    const start = i * CHUNK_SIZE
    const end = Math.min(plaintext.length, start + CHUNK_SIZE)
    const slice = plaintext.subarray(start, end)
    const isFinal = i === totalChunks - 1
    const nonce = deriveChunkNonce(salt, i, isFinal)
    const aad = new Uint8Array(9)
    aad.set(CIPHER_MAGIC, 0)
    new DataView(aad.buffer).setUint32(4, i, false)
    aad[8] = isFinal ? 1 : 0

    const cipher = createCipheriv('chacha20-poly1305', cek, nonce, { authTagLength: 16 })
    cipher.setAAD(aad, { plaintextLength: slice.length })
    const ct = new Uint8Array(cipher.update(slice))
    const fin = new Uint8Array(cipher.final())
    const tag = new Uint8Array(cipher.getAuthTag())
    const lenBuf = new Uint8Array(4)
    new DataView(lenBuf.buffer).setUint32(0, ct.length + fin.length, false)
    chunks.push(lenBuf, ct, fin, tag)
  }

  let total = 0
  for (const part of chunks) total += part.length
  const out = new Uint8Array(total)
  let off = 0
  for (const part of chunks) {
    out.set(part, off)
    off += part.length
  }
  return { ciphertextBlob: out, salt }
}

function decryptPayloadChunks(
  ciphertextBlob: Uint8Array,
  cek: Uint8Array,
): { plaintext: Uint8Array; salt: Uint8Array } {
  if (ciphertextBlob.length < 36) throw new Error('Truncated vault ciphertext blob.')
  for (let i = 0; i < 4; i++) {
    if (ciphertextBlob[i] !== CIPHER_MAGIC[i]) throw new Error('Invalid vault ciphertext magic.')
  }
  const salt = ciphertextBlob.subarray(4, 36).slice()
  const view = new DataView(ciphertextBlob.buffer, ciphertextBlob.byteOffset, ciphertextBlob.byteLength)
  let pos = 36
  let chunkIndex = 0
  const plainParts: Uint8Array[] = []

  while (pos < ciphertextBlob.length) {
    if (pos + 4 > ciphertextBlob.length) throw new Error('Truncated chunk header.')
    const ctLen = view.getUint32(pos, false)
    if (ctLen > CHUNK_SIZE) throw new Error('Vault chunk exceeds maximum STREAM chunk size.')
    pos += 4
    if (pos + ctLen + 16 > ciphertextBlob.length) throw new Error('Truncated chunk ciphertext or tag.')
    const ct = ciphertextBlob.subarray(pos, pos + ctLen)
    pos += ctLen
    const tag = ciphertextBlob.subarray(pos, pos + 16)
    pos += 16
    const isFinal = pos === ciphertextBlob.length
    const nonce = deriveChunkNonce(salt, chunkIndex, isFinal)
    const aad = new Uint8Array(9)
    aad.set(CIPHER_MAGIC, 0)
    new DataView(aad.buffer).setUint32(4, chunkIndex, false)
    aad[8] = isFinal ? 1 : 0

    const decipher = createDecipheriv('chacha20-poly1305', cek, nonce, { authTagLength: 16 })
    decipher.setAAD(aad, { plaintextLength: ct.length })
    decipher.setAuthTag(tag)
    const p1 = new Uint8Array(decipher.update(ct))
    const p2 = new Uint8Array(decipher.final())
    plainParts.push(p1, p2)
    chunkIndex += 1
  }
  if (chunkIndex === 0) throw new Error('Vault ciphertext contains no authenticated chunks.')

  let total = 0
  for (const p of plainParts) total += p.length
  const plaintext = new Uint8Array(total)
  let off = 0
  for (const p of plainParts) {
    plaintext.set(p, off)
    off += p.length
  }
  return { plaintext, salt }
}

function wrapCekForRecipient(cek: Uint8Array, recipient: VaultPublicKey, commitment: Uint8Array): CanonicalValue {
  const pqPub: KeyObject = createPublicKey({ key: Buffer.from(recipient.mlkemSpki), format: 'der', type: 'spki' })
  const xPub: KeyObject = createPublicKey({ key: Buffer.from(recipient.x25519Spki), format: 'der', type: 'spki' })

  const { ciphertext: pqCtBuf, sharedKey: pqSharedBuf } = encapsulate(pqPub)
  const eph = generateKeyPairSync('x25519')
  const ephSpki = new Uint8Array(eph.publicKey.export({ format: 'der', type: 'spki' }))
  const xShared = new Uint8Array(diffieHellman({ privateKey: eph.privateKey, publicKey: xPub }))

  const kek = combineHybridSecret(
    recipient.suite,
    new Uint8Array(pqSharedBuf),
    xShared,
    new Uint8Array(pqCtBuf),
    ephSpki,
    recipient.x25519Spki,
  )
  const wrapNonce = new Uint8Array(randomBytes(12))
  const cipher = createCipheriv('chacha20-poly1305', kek, wrapNonce, { authTagLength: 16 })
  cipher.setAAD(commitment, { plaintextLength: cek.length })
  const wrappedCek = new Uint8Array(Buffer.concat([cipher.update(cek), cipher.final(), cipher.getAuthTag()]))

  return cRecord('stanza@1', {
    ephX25519: cBytes(ephSpki),
    pqCiphertext: cBytes(new Uint8Array(pqCtBuf)),
    recipientId: cStr(recipient.id),
    suite: cStr(recipient.suite),
    wrapNonce: cBytes(wrapNonce),
    wrappedCek: cBytes(wrappedCek),
  })
}

function buildKeyEnvelopeWithCek(
  cek: Uint8Array,
  ciphertextId: string,
  commitment: Uint8Array,
  recipients: readonly VaultPublicKey[],
): { envelopeId: string; keyEnvelope: Uint8Array } {
  if (recipients.length === 0) throw new Error('Vault requires at least one PQ recipient.')
  for (const r of recipients) {
    if (r.suite !== VAULT_KEM_SUITE) {
      throw new Error(`Unsupported or non-PQ vault suite "${r.suite}".`)
    }
  }
  const stanzas = recipients
    .toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((r) => wrapCekForRecipient(cek, r, commitment))
  const rec = cRecord('vault-envelope@1', {
    ciphertextId: cStr(ciphertextId),
    commitment: cBytes(commitment),
    stanzas: cList(stanzas),
  })
  const keyEnvelope = encodeCanonical(rec)
  return { envelopeId: 'env1:' + sha256Hex(keyEnvelope), keyEnvelope }
}

function unwrapCekFromEnvelope(
  keyEnvelope: Uint8Array,
  recipientKeyPair: VaultKeyPair,
): { cek: Uint8Array; ciphertextId: string; commitment: Uint8Array } {
  const root = decodeCanonical(keyEnvelope)
  const { fields } = readCanonicalRecord(root, 'vault-envelope@1')
  const ctIdVal = fields.get('ciphertextId')
  const commitVal = fields.get('commitment')
  const stanzasVal = fields.get('stanzas')
  if (
    !hasFields(fields, ENVELOPE_FIELDS) ||
    ctIdVal?.kind !== 'str' ||
    commitVal?.kind !== 'bytes' ||
    stanzasVal?.kind !== 'list'
  ) {
    throw new Error('Malformed vault key envelope.')
  }
  const ciphertextId = ctIdVal.value
  const commitment = commitVal.value

  const pqPriv = createPrivateKey({ key: Buffer.from(recipientKeyPair.mlkemPkcs8), format: 'der', type: 'pkcs8' })
  const xPriv = createPrivateKey({ key: Buffer.from(recipientKeyPair.x25519Pkcs8), format: 'der', type: 'pkcs8' })

  for (const item of stanzasVal.items) {
    const sf = readCanonicalRecord(item, 'stanza@1').fields
    const rid = sf.get('recipientId')
    const suiteVal = sf.get('suite')
    const ephVal = sf.get('ephX25519')
    const pqCtVal = sf.get('pqCiphertext')
    const nonceVal = sf.get('wrapNonce')
    const wrappedVal = sf.get('wrappedCek')
    if (
      !hasFields(sf, STANZA_FIELDS) ||
      rid?.kind !== 'str' ||
      suiteVal?.kind !== 'str' ||
      suiteVal.value !== VAULT_KEM_SUITE ||
      ephVal?.kind !== 'bytes' ||
      pqCtVal?.kind !== 'bytes' ||
      nonceVal?.kind !== 'bytes' ||
      wrappedVal?.kind !== 'bytes'
    )
      throw new Error('Malformed vault key stanza.')
    if (rid.value !== recipientKeyPair.publicKey.id) continue
    if (suiteVal.value !== recipientKeyPair.publicKey.suite) {
      throw new Error(`Suite mismatch for recipient ${rid.value}.`)
    }
    const pqShared = new Uint8Array(decapsulate(pqPriv, Buffer.from(pqCtVal.value)))
    const ephPub = createPublicKey({ key: Buffer.from(ephVal.value), format: 'der', type: 'spki' })
    const xShared = new Uint8Array(diffieHellman({ privateKey: xPriv, publicKey: ephPub }))
    const kek = combineHybridSecret(
      recipientKeyPair.publicKey.suite,
      pqShared,
      xShared,
      pqCtVal.value,
      ephVal.value,
      recipientKeyPair.publicKey.x25519Spki,
    )
    if (wrappedVal.value.length < 16) throw new Error('Truncated wrapped CEK.')
    const ct = wrappedVal.value.subarray(0, wrappedVal.value.length - 16)
    const tag = wrappedVal.value.subarray(wrappedVal.value.length - 16)
    const decipher = createDecipheriv('chacha20-poly1305', kek, nonceVal.value, { authTagLength: 16 })
    decipher.setAAD(commitment, { plaintextLength: ct.length })
    decipher.setAuthTag(tag)
    const cek = new Uint8Array(Buffer.concat([decipher.update(ct), decipher.final()]))
    if (cek.length !== 32) throw new Error('Invalid CEK length.')
    return { cek, ciphertextId, commitment }
  }
  throw new Error(`No matching recipient stanza for ${recipientKeyPair.publicKey.id}.`)
}

/** Seal a private Scape blob into separate ciphertext CAS blob (`cipher1:`) and PQ key envelope (`env1:`). */
export function sealVaultObject(plaintext: Uint8Array, recipients: readonly VaultPublicKey[]): SealedVaultObject {
  const cek = new Uint8Array(randomBytes(32))
  const { ciphertextBlob, salt } = encryptPayloadChunks(plaintext, cek)
  const ciphertextId = 'cipher1:' + sha256Hex(ciphertextBlob)
  const commitment = computeKeyCommitment(cek, salt, ciphertextId)
  const { envelopeId, keyEnvelope } = buildKeyEnvelopeWithCek(cek, ciphertextId, commitment, recipients)
  return { ciphertextId, ciphertextBlob, envelopeId, keyEnvelope }
}

/** Open a private Scape blob verifying ciphertext hash, AEAD tags, AND 32-byte key-commitment tag. */
export function openVaultObject(
  ciphertextBlob: Uint8Array,
  keyEnvelope: Uint8Array,
  recipientKeyPair: VaultKeyPair,
): Uint8Array {
  const actualCipherId = 'cipher1:' + sha256Hex(ciphertextBlob)
  const { cek, ciphertextId, commitment } = unwrapCekFromEnvelope(keyEnvelope, recipientKeyPair)
  if (actualCipherId !== ciphertextId) {
    throw new Error(`Ciphertext hash mismatch: expected ${ciphertextId}, got ${actualCipherId}.`)
  }
  const { plaintext, salt } = decryptPayloadChunks(ciphertextBlob, cek)
  const expectedCommitment = computeKeyCommitment(cek, salt, ciphertextId)
  if (!timingSafeEqual(expectedCommitment, commitment)) {
    throw new Error('Key-commitment verification failed (possible multi-recipient key mismatch attack).')
  }
  return plaintext
}

/**
 * Re-wrap a vault's key envelope to new recipients
 * WITHOUT altering a single byte of `ciphertextBlob` or changing its `cipher1:` content ID!
 */
export function rewrapVaultEnvelope(
  oldKeyEnvelope: Uint8Array,
  currentRecipient: VaultKeyPair,
  newRecipients: readonly VaultPublicKey[],
): { ciphertextId: string; envelopeId: string; keyEnvelope: Uint8Array } {
  const { cek, ciphertextId, commitment } = unwrapCekFromEnvelope(oldKeyEnvelope, currentRecipient)
  const { envelopeId, keyEnvelope } = buildKeyEnvelopeWithCek(cek, ciphertextId, commitment, newRecipients)
  return { ciphertextId, envelopeId, keyEnvelope }
}

/** Build a public-safe private-CAS manifest referencing private objects ONLY by ciphertext hash (zero plaintext leaks). */
export function buildPrivateCasManifest(entries: readonly PrivateManifestEntry[]): Uint8Array {
  const sorted = entries
    .toSorted((a, b) => (a.ciphertextId < b.ciphertextId ? -1 : a.ciphertextId > b.ciphertextId ? 1 : 0))
    .map((e) => {
      if (!e.ciphertextId.startsWith('cipher1:'))
        throw new Error('Private manifest must reference cipher1: hashes only.')
      if (!e.envelopeId.startsWith('env1:')) throw new Error('Private manifest envelopeId must use env1: prefix.')
      return cRecord('private-ref@1', {
        cipherBytes: cInt(BigInt(e.cipherBytes)),
        ciphertextId: cStr(e.ciphertextId),
        envelopeId: cStr(e.envelopeId),
        scope: cStr(e.scope),
      })
    })
  return encodeCanonical(cRecord('private-cas-manifest@1', { entries: cList(sorted) }))
}
