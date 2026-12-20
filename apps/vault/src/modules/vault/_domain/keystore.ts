import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'
import type { VaultKemSuite } from '@xpscapes/protocol/vault'

export const VAULT_KEYSTORE_FORMAT = 'xpscapes-vault-keystore@1'
export const MIN_SECRET_LENGTH = 8
export const DEFAULT_SCRYPT_N = 131_072
export const MIN_SCRYPT_N = 16_384
export const MAX_SCRYPT_N = 262_144
export const MIN_SCRYPT_R = 1
export const MAX_SCRYPT_R = 16
export const MIN_SCRYPT_P = 1
export const MAX_SCRYPT_P = 8
export const SCRYPT_MAXMEM = 256 * 1024 * 1024
const TEST_MIN_SCRYPT_N = 1024
const SCRYPT_R = 8
const SCRYPT_P = 1
const KEY_BYTES = 32
const NONCE_BYTES = 12
const SALT_BYTES = 16

export class InvalidScryptParamsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidScryptParamsError'
  }
}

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
  readonly weak?: boolean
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

export function validateScryptParams(
  params: { readonly N: unknown; readonly r: unknown; readonly p: unknown },
  options?: { readonly minN?: number },
): void {
  const minN = options?.minN ?? MIN_SCRYPT_N
  if (
    typeof minN !== 'number' ||
    !Number.isInteger(minN) ||
    minN < TEST_MIN_SCRYPT_N ||
    minN > MIN_SCRYPT_N ||
    (minN & (minN - 1)) !== 0
  ) {
    throw new InvalidScryptParamsError(`Invalid minimum scrypt N bound: ${String(minN)}.`)
  }
  if (
    typeof params.N !== 'number' ||
    !Number.isInteger(params.N) ||
    params.N < minN ||
    params.N > MAX_SCRYPT_N ||
    (params.N & (params.N - 1)) !== 0
  ) {
    throw new InvalidScryptParamsError(
      `Invalid scrypt N parameter: must be a power of 2 in [${minN}, ${MAX_SCRYPT_N}].`,
    )
  }
  if (
    typeof params.r !== 'number' ||
    !Number.isInteger(params.r) ||
    params.r < MIN_SCRYPT_R ||
    params.r > MAX_SCRYPT_R
  ) {
    throw new InvalidScryptParamsError(
      `Invalid scrypt r parameter: must be an integer in [${MIN_SCRYPT_R}, ${MAX_SCRYPT_R}].`,
    )
  }
  if (
    typeof params.p !== 'number' ||
    !Number.isInteger(params.p) ||
    params.p < MIN_SCRYPT_P ||
    params.p > MAX_SCRYPT_P
  ) {
    throw new InvalidScryptParamsError(
      `Invalid scrypt p parameter: must be an integer in [${MIN_SCRYPT_P}, ${MAX_SCRYPT_P}].`,
    )
  }
  const opensslMem = 128 * params.r * (params.N + 2) + 128 * params.r * params.p
  const scaledCost = 128 * params.N * params.r * params.p
  if (opensslMem > SCRYPT_MAXMEM || scaledCost > SCRYPT_MAXMEM) {
    throw new InvalidScryptParamsError(`Invalid scrypt parameters: memory cost exceeds ${SCRYPT_MAXMEM} bytes.`)
  }
}

export function isWeakWrap(wrap: EncryptedWrap, targetN = DEFAULT_SCRYPT_N): boolean {
  return wrap.kdf === 'scrypt' && (wrap.N < targetN || wrap.r < SCRYPT_R || wrap.p < SCRYPT_P)
}

export function countWeakWraps(store: EncryptedVaultKeystore, targetN = DEFAULT_SCRYPT_N): number {
  return store.wraps.filter((w) => isWeakWrap(w, targetN)).length
}

export function toPublicWrapSummary(wrap: EncryptedWrap, targetN = DEFAULT_SCRYPT_N): PublicWrapSummary {
  return {
    id: wrap.id,
    kind: wrap.kind,
    label: wrap.label,
    createdAt: wrap.createdAt,
    weak: isWeakWrap(wrap, targetN),
  }
}

function deriveWrapKey(
  secret: string,
  salt: Buffer,
  N: number,
  r: number,
  p: number,
  options?: { readonly minN?: number },
): Buffer {
  validateScryptParams({ N, r, p }, options)
  return scryptSync(Buffer.from(secret, 'utf8'), salt, KEY_BYTES, { N, r, p, maxmem: SCRYPT_MAXMEM })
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
  const minN = options.scryptN !== undefined ? TEST_MIN_SCRYPT_N : MIN_SCRYPT_N
  const salt = randomBytes(SALT_BYTES)
  const wrappingKey = deriveWrapKey(options.secret, salt, N, SCRYPT_R, SCRYPT_P, { minN })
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

/** Re-wraps an existing wrap slot in place with fresh salt/nonce and upgraded scrypt cost, preserving id/kind/label. */
export function rewrapSlot(options: {
  existing: EncryptedWrap
  masterKey: Buffer
  secret: string
  scryptN?: number
}): EncryptedWrap {
  if (typeof options.secret !== 'string' || !options.secret.length) {
    throw new Error('Provide an unlock passphrase to upgrade this wrap.')
  }
  const N = options.scryptN ?? DEFAULT_SCRYPT_N
  const minN = options.scryptN !== undefined ? TEST_MIN_SCRYPT_N : MIN_SCRYPT_N
  const salt = randomBytes(SALT_BYTES)
  const wrappingKey = deriveWrapKey(options.secret, salt, N, SCRYPT_R, SCRYPT_P, { minN })
  try {
    const aad = `xpscapes-vault-wrap@1|${options.existing.id}|${options.existing.kind}`
    const sealed = encryptAead(wrappingKey, options.masterKey, aad)
    return {
      id: options.existing.id,
      kind: options.existing.kind,
      label: options.existing.label,
      kdf: 'scrypt',
      N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      saltBase64: salt.toString('base64'),
      nonceBase64: sealed.nonceBase64,
      ciphertextBase64: sealed.ciphertextBase64,
      tagBase64: sealed.tagBase64,
      createdAt: options.existing.createdAt,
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

function assertValidKeystoreWraps(store: EncryptedVaultKeystore, minN: number): void {
  if (
    store.version !== 1 ||
    store.format !== VAULT_KEYSTORE_FORMAT ||
    !Array.isArray(store.wraps) ||
    !store.wraps.length
  ) {
    throw new Error('Unrecognized or corrupted vault keystore format.')
  }
  for (const wrap of store.wraps) {
    if (!wrap || typeof wrap !== 'object') {
      throw new InvalidScryptParamsError('Malformed vault wrap entry.')
    }
    if (wrap.kdf !== 'scrypt') continue
    validateScryptParams(wrap, { minN })
    if (typeof wrap.saltBase64 !== 'string' || !wrap.saltBase64.length) {
      throw new InvalidScryptParamsError('Malformed vault wrap salt.')
    }
  }
}

/** Finds every wrap slot index whose secret decrypts to `expectedMasterKey`. Enforces scrypt DoS bounds first. */
export function findMatchingWrapIndices(
  store: EncryptedVaultKeystore,
  secret: string,
  expectedMasterKey: Buffer,
  options?: { readonly minScryptN?: number },
): number[] {
  const minN = options?.minScryptN ?? MIN_SCRYPT_N
  assertValidKeystoreWraps(store, minN)
  if (typeof secret !== 'string' || !secret.length) {
    throw new Error('Provide an unlock passphrase.')
  }
  const matched: number[] = []
  for (let i = 0; i < store.wraps.length; i += 1) {
    const wrap = store.wraps[i]!
    if (wrap.kdf !== 'scrypt') continue
    const salt = Buffer.from(wrap.saltBase64, 'base64')
    const wrappingKey = deriveWrapKey(secret, salt, wrap.N, wrap.r, wrap.p, { minN })
    try {
      const aad = `xpscapes-vault-wrap@1|${wrap.id}|${wrap.kind}`
      const candidate = decryptAead(wrappingKey, wrap, aad)
      try {
        if (candidate.byteLength === expectedMasterKey.byteLength && timingSafeEqual(candidate, expectedMasterKey)) {
          matched.push(i)
        }
      } finally {
        candidate.fill(0)
      }
    } catch {
      // Try next wrap
    } finally {
      wrappingKey.fill(0)
    }
  }
  return matched
}

/** Unlocks an AEAD vault keystore using any valid wrap secret and returns decrypted keypairs + live masterKey. */
export function unlockEncryptedKeystore(
  store: EncryptedVaultKeystore,
  secret: string,
  options?: { readonly minScryptN?: number; readonly targetScryptN?: number },
): {
  masterKey: Buffer
  payload: KeystorePayload
  matchedWrap: PublicWrapSummary
  matchedWrapIndex: number
} {
  const minN = options?.minScryptN ?? MIN_SCRYPT_N
  const targetN = options?.targetScryptN ?? DEFAULT_SCRYPT_N
  assertValidKeystoreWraps(store, minN)
  if (typeof secret !== 'string' || !secret.length) {
    throw new Error('Provide an unlock passphrase.')
  }

  let masterKey: Buffer | null = null
  let matchedWrap: PublicWrapSummary | null = null
  let matchedWrapIndex = -1

  for (let i = 0; i < store.wraps.length; i += 1) {
    const wrap = store.wraps[i]!
    if (wrap.kdf !== 'scrypt') continue
    const salt = Buffer.from(wrap.saltBase64, 'base64')
    const wrappingKey = deriveWrapKey(secret, salt, wrap.N, wrap.r, wrap.p, { minN })
    try {
      const aad = `xpscapes-vault-wrap@1|${wrap.id}|${wrap.kind}`
      const candidate = decryptAead(wrappingKey, wrap, aad)
      if (candidate.byteLength === KEY_BYTES) {
        masterKey = candidate
        matchedWrap = toPublicWrapSummary(wrap, targetN)
        matchedWrapIndex = i
        break
      }
      candidate.fill(0)
    } catch {
      // Try next wrap
    } finally {
      wrappingKey.fill(0)
    }
  }

  if (!masterKey || !matchedWrap || matchedWrapIndex < 0) {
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
      return { masterKey, payload, matchedWrap, matchedWrapIndex }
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

export function summarizeWraps(store: EncryptedVaultKeystore, targetN = DEFAULT_SCRYPT_N): PublicWrapSummary[] {
  return store.wraps.map((w) => toPublicWrapSummary(w, targetN))
}
