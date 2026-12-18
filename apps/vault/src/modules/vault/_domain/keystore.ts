import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync } from 'node:crypto'
import type { VaultKemSuite } from '@xpscapes/protocol/vault'

export const VAULT_KEYSTORE_FORMAT = 'xpscapes-vault-keystore@1'
export const MIN_SECRET_LENGTH = 8
export const DEFAULT_SCRYPT_N = 16_384
const SCRYPT_R = 8
const SCRYPT_P = 1
const KEY_BYTES = 32
const NONCE_BYTES = 12
const SALT_BYTES = 16

export type KeystorePublicKey = {
  readonly suite: VaultKemSuite
  readonly id: string
  readonly x25519SpkiBase64: string
  readonly mlkemSpkiBase64: string
}

export type KeystoreKeyPair = KeystorePublicKey & {
  readonly x25519Pkcs8Base64: string
  readonly mlkemPkcs8Base64: string
}

export type KeystorePayload = {
  readonly current: KeystoreKeyPair
  readonly retired: readonly KeystoreKeyPair[]
}

export type WrapKind = 'primary' | 'recovery' | 'device'

export type EncryptedWrap = {
  readonly id: string
  readonly kind: WrapKind
  readonly label: string
  readonly kdf: 'scrypt'
  readonly N: number
  readonly r: number
  readonly p: number
  readonly saltBase64: string
  readonly nonceBase64: string
  readonly ciphertextBase64: string
  readonly tagBase64: string
  readonly createdAt: string
}

export type PublicWrapSummary = {
  readonly id: string
  readonly kind: WrapKind
  readonly label: string
  readonly createdAt: string
}

export type EncryptedVaultKeystore = {
  readonly version: 1
  readonly format: typeof VAULT_KEYSTORE_FORMAT
  readonly publicKey: KeystorePublicKey
  readonly retiredKeyIds: readonly string[]
  readonly nonceBase64: string
  readonly ciphertextBase64: string
  readonly tagBase64: string
  readonly wraps: readonly EncryptedWrap[]
  readonly updatedAt: string
}

function toPublicOnly(pair: KeystoreKeyPair): KeystorePublicKey {
  return {
    suite: pair.suite,
    id: pair.id,
    x25519SpkiBase64: pair.x25519SpkiBase64,
    mlkemSpkiBase64: pair.mlkemSpkiBase64,
  }
}

function encryptAead(
  key: Buffer,
  plaintext: Buffer,
  aad: string,
): {
  nonceBase64: string
  ciphertextBase64: string
  tagBase64: string
} {
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 })
  cipher.setAAD(Buffer.from(aad, 'utf8'), { plaintextLength: plaintext.byteLength })
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    nonceBase64: nonce.toString('base64'),
    ciphertextBase64: ciphertext.toString('base64'),
    tagBase64: tag.toString('base64'),
  }
}

function decryptAead(
  key: Buffer,
  encoded: { nonceBase64: string; ciphertextBase64: string; tagBase64: string },
  aad: string,
): Buffer {
  const nonce = Buffer.from(encoded.nonceBase64, 'base64')
  const ciphertext = Buffer.from(encoded.ciphertextBase64, 'base64')
  const tag = Buffer.from(encoded.tagBase64, 'base64')
  if (nonce.byteLength !== NONCE_BYTES || tag.byteLength !== 16) {
    throw new Error('Malformed AEAD envelope.')
  }
  const decipher = createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 })
  decipher.setAAD(Buffer.from(aad, 'utf8'), { plaintextLength: ciphertext.byteLength })
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

function deriveWrapKey(secret: string, salt: Buffer, N: number, r: number, p: number): Buffer {
  return scryptSync(Buffer.from(secret, 'utf8'), salt, KEY_BYTES, { N, r, p, maxmem: 128 * 1024 * 1024 })
}

export function validateSecret(secret: string, label: string): void {
  if (typeof secret !== 'string' || secret.trim().length < MIN_SECRET_LENGTH) {
    throw new Error(`${label} must be at least ${MIN_SECRET_LENGTH} characters.`)
  }
}

export function wrapMasterKey(options: {
  masterKey: Buffer
  secret: string
  kind: WrapKind
  label: string
  scryptN?: number
}): EncryptedWrap {
  validateSecret(options.secret, options.label || 'Vault unlock secret')
  const id = `wrap1:${randomUUID()}`
  const N = options.scryptN ?? DEFAULT_SCRYPT_N
  const salt = randomBytes(SALT_BYTES)
  const wrappingKey = deriveWrapKey(options.secret, salt, N, SCRYPT_R, SCRYPT_P)
  try {
    const aad = `xpscapes-vault-wrap@1|${id}|${options.kind}`
    const sealed = encryptAead(wrappingKey, options.masterKey, aad)
    return {
      id,
      kind: options.kind,
      label: options.label.trim() || options.kind,
      kdf: 'scrypt',
      N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      saltBase64: salt.toString('base64'),
      nonceBase64: sealed.nonceBase64,
      ciphertextBase64: sealed.ciphertextBase64,
      tagBase64: sealed.tagBase64,
      createdAt: new Date().toISOString(),
    }
  } finally {
    wrappingKey.fill(0)
  }
}

function encryptPayload(
  masterKey: Buffer,
  payload: KeystorePayload,
): { nonceBase64: string; ciphertextBase64: string; tagBase64: string } {
  const aad = `${VAULT_KEYSTORE_FORMAT}|${payload.current.id}`
  const plain = Buffer.from(JSON.stringify(payload), 'utf8')
  try {
    return encryptAead(masterKey, plain, aad)
  } finally {
    plain.fill(0)
  }
}

/**
 * Creates a ChaCha20-Poly1305 AEAD vault keystore wrapped under at least two independent secrets
 * (primary unlock secret + recovery secret) so losing one wrap cannot destroy the vault.
 */
export function createEncryptedKeystore(options: {
  current: KeystoreKeyPair
  retired?: readonly KeystoreKeyPair[]
  primarySecret: string
  primaryLabel?: string
  recoverySecret: string
  recoveryLabel?: string
  scryptN?: number
}): { keystore: EncryptedVaultKeystore; masterKey: Buffer } {
  validateSecret(options.primarySecret, 'Primary unlock passphrase')
  validateSecret(options.recoverySecret, 'Recovery passphrase')
  if (options.primarySecret === options.recoverySecret) {
    throw new Error('Primary and recovery passphrases must be independent and distinct.')
  }

  const masterKey = randomBytes(KEY_BYTES)
  const payload: KeystorePayload = {
    current: options.current,
    retired: options.retired ?? [],
  }
  const sealed = encryptPayload(masterKey, payload)
  const primaryWrap = wrapMasterKey({
    masterKey,
    secret: options.primarySecret,
    kind: 'primary',
    label: options.primaryLabel?.trim() || 'Primary Passphrase',
    scryptN: options.scryptN,
  })
  const recoveryWrap = wrapMasterKey({
    masterKey,
    secret: options.recoverySecret,
    kind: 'recovery',
    label: options.recoveryLabel?.trim() || 'Recovery Passphrase',
    scryptN: options.scryptN,
  })

  return {
    masterKey,
    keystore: {
      version: 1,
      format: VAULT_KEYSTORE_FORMAT,
      publicKey: toPublicOnly(options.current),
      retiredKeyIds: payload.retired.map((r) => r.id),
      nonceBase64: sealed.nonceBase64,
      ciphertextBase64: sealed.ciphertextBase64,
      tagBase64: sealed.tagBase64,
      wraps: [primaryWrap, recoveryWrap],
      updatedAt: new Date().toISOString(),
    },
  }
}

/** Unlocks an AEAD vault keystore using any valid wrap secret and returns decrypted keypairs + live masterKey. */
export function unlockEncryptedKeystore(
  store: EncryptedVaultKeystore,
  secret: string,
): {
  masterKey: Buffer
  payload: KeystorePayload
  matchedWrap: PublicWrapSummary
} {
  if (
    store.version !== 1 ||
    store.format !== VAULT_KEYSTORE_FORMAT ||
    !Array.isArray(store.wraps) ||
    !store.wraps.length
  ) {
    throw new Error('Unrecognized or corrupted vault keystore format.')
  }
  if (typeof secret !== 'string' || !secret.length) {
    throw new Error('Provide an unlock passphrase.')
  }

  let masterKey: Buffer | null = null
  let matchedWrap: PublicWrapSummary | null = null

  for (const wrap of store.wraps) {
    if (wrap.kdf !== 'scrypt') continue
    const salt = Buffer.from(wrap.saltBase64, 'base64')
    const wrappingKey = deriveWrapKey(secret, salt, wrap.N, wrap.r, wrap.p)
    try {
      const aad = `xpscapes-vault-wrap@1|${wrap.id}|${wrap.kind}`
      const candidate = decryptAead(wrappingKey, wrap, aad)
      if (candidate.byteLength === KEY_BYTES) {
        masterKey = candidate
        matchedWrap = { id: wrap.id, kind: wrap.kind, label: wrap.label, createdAt: wrap.createdAt }
        break
      }
      candidate.fill(0)
    } catch {
      // Try next wrap
    } finally {
      wrappingKey.fill(0)
    }
  }

  if (!masterKey || !matchedWrap) {
    throw new Error('Invalid vault unlock passphrase.')
  }

  try {
    const aad = `${VAULT_KEYSTORE_FORMAT}|${store.publicKey.id}`
    const plain = decryptAead(masterKey, store, aad)
    try {
      const payload = JSON.parse(plain.toString('utf8')) as KeystorePayload
      if (!payload?.current?.id || payload.current.id !== store.publicKey.id) {
        throw new Error('Decrypted keystore public key mismatch.')
      }
      return { masterKey, payload, matchedWrap }
    } finally {
      plain.fill(0)
    }
  } catch (err) {
    masterKey.fill(0)
    throw err
  }
}

/** Re-encrypts an updated payload (e.g. after rotating the PQ keypair) under the live masterKey and existing wraps. */
export function reencryptKeystorePayload(
  store: EncryptedVaultKeystore,
  masterKey: Buffer,
  nextPayload: KeystorePayload,
): EncryptedVaultKeystore {
  const sealed = encryptPayload(masterKey, nextPayload)
  return {
    ...store,
    publicKey: toPublicOnly(nextPayload.current),
    retiredKeyIds: nextPayload.retired.map((r) => r.id),
    nonceBase64: sealed.nonceBase64,
    ciphertextBase64: sealed.ciphertextBase64,
    tagBase64: sealed.tagBase64,
    updatedAt: new Date().toISOString(),
  }
}

export function summarizeWraps(store: EncryptedVaultKeystore): PublicWrapSummary[] {
  return store.wraps.map((w) => ({ id: w.id, kind: w.kind, label: w.label, createdAt: w.createdAt }))
}
