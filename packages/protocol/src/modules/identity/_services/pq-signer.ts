/**
 * Node 24 native software post-quantum key generation and canonical SSHSIG signing.
 *
 * NODE-ONLY MODULE: Imports `node:crypto`, `node:fs`, and `node:path`.
 * Supports NIST Category 3 suites:
 * - `xps-mldsa65-ed25519` (composite ML-DSA-65 + Ed25519, context `COMPSIG-MLDSA65-Ed25519-SHA512`)
 * - `xps-slhdsa-shake-192s` (stateless hash-based SLH-DSA-SHAKE-192s, context `xps-slhdsa-shake-192s`)
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  scryptSync,
  sign,
  type KeyObject,
} from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname } from 'node:path'
import { keyLine } from '../_domain/keylog.ts'
import {
  armorSignature,
  canonicalSignature,
  readPublicKey,
  verifySignature,
  XPS_MLDSA65_ED25519,
  XPS_SLHDSA_SHAKE_192S,
  XPSCAPES_APPLICATION,
} from '../_domain/sshsig.ts'

export const PQ_KEY_FILE_FORMAT = 'xpscapes-pq-key@1'

export type PqKeySuite = typeof XPS_MLDSA65_ED25519 | typeof XPS_SLHDSA_SHAKE_192S

export type ScryptKdfParams = {
  readonly name: 'scrypt'
  readonly N: number
  readonly r: number
  readonly p: number
  readonly saltBase64: string
}

type Hybrid65KeyMaterial = {
  readonly mldsa65Pkcs8Base64: string
  readonly ed25519Pkcs8Base64: string
}

type SlhDsa192KeyMaterial = {
  readonly slhdsa192Pkcs8Base64: string
}

type PlainPqKeyFile = {
  readonly format: typeof PQ_KEY_FILE_FORMAT
  readonly suite: PqKeySuite
  readonly publicKey: string
  readonly cipher: 'none'
  readonly keys: Hybrid65KeyMaterial | SlhDsa192KeyMaterial
}

type EncryptedPqKeyFile = {
  readonly format: typeof PQ_KEY_FILE_FORMAT
  readonly suite: PqKeySuite
  readonly publicKey: string
  readonly cipher: 'aes-256-gcm'
  readonly kdf: ScryptKdfParams
  readonly ivBase64: string
  readonly tagBase64: string
  readonly ciphertextBase64: string
}

type ParsedPqKeyFile = PlainPqKeyFile | EncryptedPqKeyFile

const LABEL_65 = 'COMPSIG-MLDSA65-Ed25519-SHA512'
const MAX_PQ_KEY_FILE_BYTES = 64 * 1024
const SCRYPT_DEFAULT_N = 131_072
const SCRYPT_DEFAULT_R = 8
const SCRYPT_DEFAULT_P = 1
const SCRYPT_MIN_N = 16_384
const SCRYPT_MAX_N = 2_097_152
const SCRYPT_MIN_R = 1
const SCRYPT_MAX_R = 32
const SCRYPT_MIN_P = 1
const SCRYPT_MAX_P = 8
const SCRYPT_MAXMEM = 256 * 1024 * 1024
const SALT_BYTES = 16
const IV_BYTES = 12
const TAG_BYTES = 16
const AES_KEY_BYTES = 32

/** DER SPKI prefix for ML-DSA-65 (OID 2.16.840.1.101.3.4.3.18) + 1952 raw public key bytes (1974 bytes total). */
const MLDSA65_SPKI_PREFIX = Buffer.from('308207b2300b0609608648016503040312038207a100', 'hex')
/** DER SPKI prefix for Ed25519 (OID 1.3.101.112) + 32 raw public key bytes (44 bytes total). */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
/** DER SPKI prefix for SLH-DSA-SHAKE-192s (OID 2.16.840.1.101.3.4.3.28) + 48 raw public key bytes (66 bytes total). */
const SLHDSA_192S_SPKI_PREFIX = Buffer.from('3040300b060960864801650304031c033100', 'hex')

const STRICT_BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/

function u32(n: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n)
  return b
}

function sshStr(value: Buffer | Uint8Array | string): Buffer {
  const body = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value)
  return Buffer.concat([u32(body.length), body])
}

function sha512(bytes: Uint8Array): Buffer {
  return createHash('sha512').update(bytes).digest()
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function decodeStrictBase64(value: unknown, label: string): Buffer {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0 || !STRICT_BASE64_RE.test(value)) {
    throw new Error(`Invalid base64 encoding for ${label}.`)
  }
  const out = Buffer.from(value, 'base64')
  if (out.toString('base64') !== value) {
    throw new Error(`Non-canonical base64 encoding for ${label}.`)
  }
  return out
}

function assertValidFilePath(filePath: string): void {
  if (typeof filePath !== 'string' || filePath.trim().length === 0 || /[\0\r\n]/.test(filePath)) {
    throw new Error('PQ key file path must be a non-empty path without control characters.')
  }
}

function writeFileAtomic(filePath: string, bytes: Buffer, mode: number): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const temp = `${filePath}.tmp.${process.pid}.${randomBytes(8).toString('hex')}`
  try {
    writeFileSync(temp, bytes, { mode })
    chmodSync(temp, mode)
    renameSync(temp, filePath)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
}

function readBoundedFileUtf8(filePath: string): string {
  const fd = openSync(filePath, 'r')
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) {
      throw new Error('PQ key path is not a regular file.')
    }
    if (stat.size > MAX_PQ_KEY_FILE_BYTES) {
      throw new Error(`PQ key file exceeds ${MAX_PQ_KEY_FILE_BYTES} bytes.`)
    }
    const buf = Buffer.allocUnsafe(stat.size + 1)
    let total = 0
    while (total < buf.length) {
      const read = readSync(fd, buf, total, buf.length - total, null)
      if (read === 0) break
      total += read
    }
    if (total > MAX_PQ_KEY_FILE_BYTES) {
      throw new Error(`PQ key file exceeds ${MAX_PQ_KEY_FILE_BYTES} bytes.`)
    }
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf.subarray(0, total))
  } finally {
    closeSync(fd)
  }
}

function extractRawPublicKey(pub: KeyObject, prefix: Buffer, rawLen: number, label: string): Buffer {
  const spki = pub.export({ type: 'spki', format: 'der' })
  if (spki.length !== prefix.length + rawLen || !spki.subarray(0, prefix.length).equals(prefix)) {
    throw new Error(`Unexpected ${label} SPKI layout.`)
  }
  return spki.subarray(prefix.length)
}

function encodeHybrid65PublicKey(mlPub: KeyObject, edPub: KeyObject): string {
  const mlRaw = extractRawPublicKey(mlPub, MLDSA65_SPKI_PREFIX, 1952, 'ML-DSA-65')
  const edRaw = extractRawPublicKey(edPub, ED25519_SPKI_PREFIX, 32, 'Ed25519')
  const blob = Buffer.concat([sshStr(XPS_MLDSA65_ED25519), sshStr(Buffer.concat([mlRaw, edRaw]))])
  return keyLine(`${XPS_MLDSA65_ED25519} ${blob.toString('base64')}`)
}

function encodeSlhDsa192PublicKey(slhPub: KeyObject): string {
  const raw = extractRawPublicKey(slhPub, SLHDSA_192S_SPKI_PREFIX, 48, 'SLH-DSA-SHAKE-192s')
  const blob = Buffer.concat([sshStr(XPS_SLHDSA_SHAKE_192S), sshStr(raw)])
  return keyLine(`${XPS_SLHDSA_SHAKE_192S} ${blob.toString('base64')}`)
}

function validateScryptKdf(raw: unknown): { params: ScryptKdfParams; salt: Buffer } {
  if (!isPlainObject(raw)) {
    throw new Error('Encrypted PQ key file is missing a valid kdf object.')
  }
  const keys = Object.keys(raw)
  if (
    keys.length !== 5 ||
    !Object.hasOwn(raw, 'name') ||
    !Object.hasOwn(raw, 'N') ||
    !Object.hasOwn(raw, 'r') ||
    !Object.hasOwn(raw, 'p') ||
    !Object.hasOwn(raw, 'saltBase64')
  ) {
    throw new Error('Encrypted PQ key file has unexpected kdf fields.')
  }
  if (raw.name !== 'scrypt') {
    throw new Error(`Unsupported PQ key KDF: ${String(raw.name)}.`)
  }
  const N = raw.N
  const r = raw.r
  const p = raw.p
  if (
    typeof N !== 'number' ||
    !Number.isSafeInteger(N) ||
    N < SCRYPT_MIN_N ||
    N > SCRYPT_MAX_N ||
    (N & (N - 1)) !== 0
  ) {
    throw new Error(`Invalid scrypt cost N: must be a power of 2 >= ${SCRYPT_MIN_N}.`)
  }
  if (typeof r !== 'number' || !Number.isSafeInteger(r) || r < SCRYPT_MIN_R || r > SCRYPT_MAX_R) {
    throw new Error(`Invalid scrypt block size r: must be in [${SCRYPT_MIN_R}, ${SCRYPT_MAX_R}].`)
  }
  if (typeof p !== 'number' || !Number.isSafeInteger(p) || p < SCRYPT_MIN_P || p > SCRYPT_MAX_P) {
    throw new Error(`Invalid scrypt parallelization p: must be in [${SCRYPT_MIN_P}, ${SCRYPT_MAX_P}].`)
  }
  const memoryBytes = 128 * r * (N + 2) + 128 * r * p
  if (!Number.isSafeInteger(memoryBytes) || memoryBytes > SCRYPT_MAXMEM) {
    throw new Error('scrypt parameters exceed the 256 MiB memory limit.')
  }
  const salt = decodeStrictBase64(raw.saltBase64, 'kdf.saltBase64')
  if (salt.length < 16 || salt.length > 64) {
    throw new Error('scrypt salt must be between 16 and 64 bytes.')
  }
  return {
    params: {
      name: 'scrypt',
      N,
      r,
      p,
      saltBase64: raw.saltBase64 as string,
    },
    salt,
  }
}

/** Canonical JSON AAD binding format, suite, publicKey, cipher, and kdf parameters. */
function buildPqKeyAad(header: {
  readonly format: typeof PQ_KEY_FILE_FORMAT
  readonly suite: PqKeySuite
  readonly publicKey: string
  readonly cipher: 'aes-256-gcm'
  readonly kdf: ScryptKdfParams
}): Buffer {
  return Buffer.from(
    JSON.stringify({
      cipher: header.cipher,
      format: header.format,
      kdf: {
        N: header.kdf.N,
        name: header.kdf.name,
        p: header.kdf.p,
        r: header.kdf.r,
        saltBase64: header.kdf.saltBase64,
      },
      publicKey: header.publicKey,
      suite: header.suite,
    }),
    'utf8',
  )
}

function validateKeyMaterial(suite: PqKeySuite, raw: unknown): Hybrid65KeyMaterial | SlhDsa192KeyMaterial {
  if (!isPlainObject(raw)) {
    throw new Error('PQ key material must be an object.')
  }
  const fields = Object.keys(raw)
  if (suite === XPS_MLDSA65_ED25519) {
    if (
      fields.length !== 2 ||
      !Object.hasOwn(raw, 'mldsa65Pkcs8Base64') ||
      !Object.hasOwn(raw, 'ed25519Pkcs8Base64') ||
      typeof raw.mldsa65Pkcs8Base64 !== 'string' ||
      typeof raw.ed25519Pkcs8Base64 !== 'string'
    ) {
      throw new Error('xps-mldsa65-ed25519 key material must contain mldsa65Pkcs8Base64 and ed25519Pkcs8Base64.')
    }
    return {
      mldsa65Pkcs8Base64: raw.mldsa65Pkcs8Base64,
      ed25519Pkcs8Base64: raw.ed25519Pkcs8Base64,
    }
  }
  if (
    fields.length !== 1 ||
    !Object.hasOwn(raw, 'slhdsa192Pkcs8Base64') ||
    typeof raw.slhdsa192Pkcs8Base64 !== 'string'
  ) {
    throw new Error('xps-slhdsa-shake-192s key material must contain slhdsa192Pkcs8Base64.')
  }
  return {
    slhdsa192Pkcs8Base64: raw.slhdsa192Pkcs8Base64,
  }
}

function parsePqKeyFile(filePath: string): ParsedPqKeyFile {
  assertValidFilePath(filePath)
  let raw: unknown
  try {
    raw = JSON.parse(readBoundedFileUtf8(filePath))
  } catch (error) {
    throw new Error(`Invalid PQ key file: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  if (!isPlainObject(raw)) {
    throw new Error('PQ key file must contain a JSON object.')
  }
  if (raw.format !== PQ_KEY_FILE_FORMAT) {
    throw new Error(`Unsupported PQ key file format: expected ${PQ_KEY_FILE_FORMAT}.`)
  }
  if (raw.suite !== XPS_MLDSA65_ED25519 && raw.suite !== XPS_SLHDSA_SHAKE_192S) {
    throw new Error(`Unsupported PQ key suite: ${String(raw.suite)}.`)
  }
  const suite: PqKeySuite = raw.suite
  if (typeof raw.publicKey !== 'string') {
    throw new Error('PQ key file is missing publicKey.')
  }
  let canonicalPublicKey: string
  let parsedPub: { type: string; blob: Uint8Array }
  try {
    canonicalPublicKey = keyLine(raw.publicKey)
    parsedPub = readPublicKey(canonicalPublicKey)
  } catch (error) {
    throw new Error(
      `PQ key file contains an invalid publicKey: ${error instanceof Error ? error.message : String(error)}`,
      {
        cause: error,
      },
    )
  }
  if (canonicalPublicKey !== raw.publicKey) {
    throw new Error('PQ key file publicKey must be in canonical keyLine form.')
  }
  if (parsedPub.type !== suite) {
    throw new Error(`PQ key file publicKey type (${parsedPub.type}) does not match suite (${suite}).`)
  }

  const topKeys = Object.keys(raw)
  if (raw.cipher === 'none') {
    if (topKeys.length !== 5 || !Object.hasOwn(raw, 'keys')) {
      throw new Error('Plain PQ key file must contain exact fields: format, suite, publicKey, cipher, keys.')
    }
    return {
      format: PQ_KEY_FILE_FORMAT,
      suite,
      publicKey: canonicalPublicKey,
      cipher: 'none',
      keys: validateKeyMaterial(suite, raw.keys),
    }
  }
  if (raw.cipher === 'aes-256-gcm') {
    if (
      topKeys.length !== 8 ||
      !Object.hasOwn(raw, 'kdf') ||
      !Object.hasOwn(raw, 'ivBase64') ||
      !Object.hasOwn(raw, 'tagBase64') ||
      !Object.hasOwn(raw, 'ciphertextBase64')
    ) {
      throw new Error(
        'Encrypted PQ key file must contain exact fields: format, suite, publicKey, cipher, kdf, ivBase64, tagBase64, ciphertextBase64.',
      )
    }
    const { params } = validateScryptKdf(raw.kdf)
    const iv = decodeStrictBase64(raw.ivBase64, 'ivBase64')
    const tag = decodeStrictBase64(raw.tagBase64, 'tagBase64')
    decodeStrictBase64(raw.ciphertextBase64, 'ciphertextBase64')
    if (iv.length !== IV_BYTES) {
      throw new Error(`Invalid AES-256-GCM IV length: expected ${IV_BYTES} bytes.`)
    }
    if (tag.length !== TAG_BYTES) {
      throw new Error(`Invalid AES-256-GCM tag length: expected ${TAG_BYTES} bytes.`)
    }
    return {
      format: PQ_KEY_FILE_FORMAT,
      suite,
      publicKey: canonicalPublicKey,
      cipher: 'aes-256-gcm',
      kdf: params,
      ivBase64: raw.ivBase64 as string,
      tagBase64: raw.tagBase64 as string,
      ciphertextBase64: raw.ciphertextBase64 as string,
    }
  }
  throw new Error(`Unsupported PQ key cipher: ${String(raw.cipher)}.`)
}

function decryptKeyMaterial(
  record: EncryptedPqKeyFile,
  passphrase: string | undefined,
): Hybrid65KeyMaterial | SlhDsa192KeyMaterial {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new Error('Passphrase required to unlock encrypted PQ key file.')
  }
  const { params, salt } = validateScryptKdf(record.kdf)
  const iv = decodeStrictBase64(record.ivBase64, 'ivBase64')
  const tag = decodeStrictBase64(record.tagBase64, 'tagBase64')
  const ciphertext = decodeStrictBase64(record.ciphertextBase64, 'ciphertextBase64')
  const derivedKey = scryptSync(passphrase, salt, AES_KEY_BYTES, {
    N: params.N,
    r: params.r,
    p: params.p,
    maxmem: SCRYPT_MAXMEM,
  })
  let plaintext: Buffer | undefined
  try {
    const decipher = createDecipheriv('aes-256-gcm', derivedKey, iv, { authTagLength: TAG_BYTES })
    decipher.setAAD(
      buildPqKeyAad({
        format: record.format,
        suite: record.suite,
        publicKey: record.publicKey,
        cipher: record.cipher,
        kdf: params,
      }),
    )
    decipher.setAuthTag(tag)
    try {
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    } catch (error) {
      throw new Error('Failed to decrypt PQ key file: wrong passphrase or tampered key file.', { cause: error })
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(plaintext))
    } catch (error) {
      throw new Error('Decrypted PQ key payload is not valid JSON.', { cause: error })
    }
    return validateKeyMaterial(record.suite, parsed)
  } finally {
    derivedKey.fill(0)
    plaintext?.fill(0)
  }
}

/**
 * Generates a Node 24 native software PQ signing keypair (`xps-mldsa65-ed25519` or `xps-slhdsa-shake-192s`),
 * atomically writes the private key JSON (`0o600`) and `.pub` sidecar (`0o644`), and returns their paths and
 * canonical public key line.
 *
 * Passphrase encryption (`aes-256-gcm` + scrypt) is required by default. Unencrypted (`cipher: 'none'`) output
 * requires explicit opt-in via `allowUnencrypted: true`.
 */
export async function generatePqKeyFile(options: {
  readonly suite: PqKeySuite
  readonly filePath: string
  readonly passphrase?: string
  readonly allowUnencrypted?: boolean
}): Promise<{ readonly publicKey: string; readonly privatePath: string; readonly publicPath: string }> {
  assertValidFilePath(options.filePath)
  const suite = options.suite
  if (suite !== XPS_MLDSA65_ED25519 && suite !== XPS_SLHDSA_SHAKE_192S) {
    throw new Error(`Unsupported PQ suite for key generation: ${String(suite)}.`)
  }
  if (options.passphrase !== undefined && typeof options.passphrase !== 'string') {
    throw new Error('Passphrase must be a string when provided.')
  }
  if ((!options.passphrase || options.passphrase.length === 0) && options.allowUnencrypted !== true) {
    throw new Error(
      'Refusing to create an unencrypted PQ key file without explicit allowUnencrypted: true. Provide a passphrase.',
    )
  }

  let publicKey: string
  let keyMaterial: Hybrid65KeyMaterial | SlhDsa192KeyMaterial

  if (suite === XPS_MLDSA65_ED25519) {
    const ml = generateKeyPairSync('ml-dsa-65' as unknown as 'ed25519')
    const ed = generateKeyPairSync('ed25519')
    publicKey = encodeHybrid65PublicKey(ml.publicKey, ed.publicKey)
    const mldsa65Der = ml.privateKey.export({ type: 'pkcs8', format: 'der' })
    const ed25519Der = ed.privateKey.export({ type: 'pkcs8', format: 'der' })
    keyMaterial = {
      mldsa65Pkcs8Base64: mldsa65Der.toString('base64'),
      ed25519Pkcs8Base64: ed25519Der.toString('base64'),
    }
    mldsa65Der.fill(0)
    ed25519Der.fill(0)
  } else {
    const slh = generateKeyPairSync('slh-dsa-shake-192s' as unknown as 'ed25519')
    publicKey = encodeSlhDsa192PublicKey(slh.publicKey)
    const slhDer = slh.privateKey.export({ type: 'pkcs8', format: 'der' })
    keyMaterial = {
      slhdsa192Pkcs8Base64: slhDer.toString('base64'),
    }
    slhDer.fill(0)
  }

  let fileObject: ParsedPqKeyFile
  if (options.passphrase && options.passphrase.length > 0) {
    const salt = randomBytes(SALT_BYTES)
    const iv = randomBytes(IV_BYTES)
    const kdf: ScryptKdfParams = {
      name: 'scrypt',
      N: SCRYPT_DEFAULT_N,
      r: SCRYPT_DEFAULT_R,
      p: SCRYPT_DEFAULT_P,
      saltBase64: salt.toString('base64'),
    }
    const derivedKey = scryptSync(options.passphrase, salt, AES_KEY_BYTES, {
      N: kdf.N,
      r: kdf.r,
      p: kdf.p,
      maxmem: SCRYPT_MAXMEM,
    })
    const plaintext = Buffer.from(JSON.stringify(keyMaterial), 'utf8')
    try {
      const cipher = createCipheriv('aes-256-gcm', derivedKey, iv, { authTagLength: TAG_BYTES })
      cipher.setAAD(
        buildPqKeyAad({
          format: PQ_KEY_FILE_FORMAT,
          suite,
          publicKey,
          cipher: 'aes-256-gcm',
          kdf,
        }),
      )
      const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
      const tag = cipher.getAuthTag()
      fileObject = {
        format: PQ_KEY_FILE_FORMAT,
        suite,
        publicKey,
        cipher: 'aes-256-gcm',
        kdf,
        ivBase64: iv.toString('base64'),
        tagBase64: tag.toString('base64'),
        ciphertextBase64: ciphertext.toString('base64'),
      }
    } finally {
      derivedKey.fill(0)
      plaintext.fill(0)
    }
  } else {
    fileObject = {
      format: PQ_KEY_FILE_FORMAT,
      suite,
      publicKey,
      cipher: 'none',
      keys: keyMaterial,
    }
  }

  const privatePath = options.filePath
  const publicPath = `${filePathWithPub(options.filePath)}`
  const privatePayload = Buffer.from(JSON.stringify(fileObject, null, 2) + '\n', 'utf8')
  const publicPayload = Buffer.from(`${publicKey}\n`, 'utf8')
  try {
    writeFileAtomic(privatePath, privatePayload, 0o600)
    writeFileAtomic(publicPath, publicPayload, 0o644)
  } finally {
    privatePayload.fill(0)
  }

  return { publicKey, privatePath, publicPath }
}

function filePathWithPub(filePath: string): string {
  return `${filePath}.pub`
}

/**
 * Bounded peek that returns true only when `filePath` is a regular file containing JSON with
 * `format === 'xpscapes-pq-key@1'`. Never throws on missing, unreadable, binary, or OpenSSH files.
 */
export function isPqKeyFile(filePath: string): boolean {
  if (typeof filePath !== 'string' || filePath.trim().length === 0 || /[\0\r\n]/.test(filePath)) {
    return false
  }
  try {
    const text = readBoundedFileUtf8(filePath)
    if (!text.trimStart().startsWith('{')) return false
    const parsed: unknown = JSON.parse(text)
    return isPlainObject(parsed) && parsed.format === PQ_KEY_FILE_FORMAT
  } catch {
    return false
  }
}

/** Reads and validates a PQ key file header and returns its suite, canonical public key, and cipher mode. */
export function readPqKeyHeader(filePath: string): {
  readonly suite: PqKeySuite
  readonly publicKey: string
  readonly cipher: 'none' | 'aes-256-gcm'
} {
  const record = parsePqKeyFile(filePath)
  return { suite: record.suite, publicKey: record.publicKey, cipher: record.cipher }
}

/** Reads and validates a PQ key file header and returns its canonical `keyLine` public key. */
export function readPqKeyPublic(filePath: string): string {
  return parsePqKeyFile(filePath).publicKey
}

/**
 * Signs `bytes` under SSHSIG `namespace` using a Node 24 native PQ key file, verifies any `.pub` sidecar
 * against the embedded `publicKey`, produces canonical one-form SSHSIG armor, and self-verifies via
 * `verifySignature` before returning.
 */
export async function signWithPqKeyFile(options: {
  readonly keyPath: string
  readonly bytes: Uint8Array
  readonly namespace: string
  readonly passphrase?: string
  readonly requireEncrypted?: boolean
}): Promise<{ readonly key: string; readonly signature: string }> {
  assertValidFilePath(options.keyPath)
  if (!(options.bytes instanceof Uint8Array)) {
    throw new Error('bytes must be a Uint8Array.')
  }
  if (typeof options.namespace !== 'string' || options.namespace.length === 0) {
    throw new Error('namespace must be a non-empty string.')
  }

  const record = parsePqKeyFile(options.keyPath)
  if (options.requireEncrypted === true && record.cipher !== 'aes-256-gcm') {
    throw new Error(
      'Unencrypted PQ key files (cipher: "none") are not accepted. Encrypt the PQ key file with a passphrase.',
    )
  }

  const sidecarPath = filePathWithPub(options.keyPath)
  if (existsSync(sidecarPath)) {
    let sidecarKey: string
    try {
      sidecarKey = keyLine(readFileSync(sidecarPath, 'utf8'))
    } catch (error) {
      throw new Error(`Invalid PQ .pub sidecar: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      })
    }
    if (sidecarKey !== record.publicKey) {
      throw new Error('PQ key .pub sidecar does not match the publicKey inside the private key file.')
    }
  }

  const material = record.cipher === 'none' ? record.keys : decryptKeyMaterial(record, options.passphrase)

  const pubBlob = Buffer.from(readPublicKey(record.publicKey).blob)
  const data = Buffer.concat([
    Buffer.from('SSHSIG'),
    sshStr(options.namespace),
    sshStr(''),
    sshStr('sha512'),
    sshStr(sha512(options.bytes)),
  ])

  let innerSignature: Buffer

  if (record.suite === XPS_MLDSA65_ED25519) {
    const hybrid = material as Hybrid65KeyMaterial
    const mlDer = decodeStrictBase64(hybrid.mldsa65Pkcs8Base64, 'mldsa65Pkcs8Base64')
    const edDer = decodeStrictBase64(hybrid.ed25519Pkcs8Base64, 'ed25519Pkcs8Base64')
    try {
      const mlKey = createPrivateKey({ key: mlDer, format: 'der', type: 'pkcs8' })
      const edKey = createPrivateKey({ key: edDer, format: 'der', type: 'pkcs8' })
      if (mlKey.asymmetricKeyType !== ('ml-dsa-65' as unknown as string) || edKey.asymmetricKeyType !== 'ed25519') {
        throw new Error('PQ key material contains an unexpected key algorithm.')
      }
      const derivedPublic = encodeHybrid65PublicKey(createPublicKey(mlKey), createPublicKey(edKey))
      if (derivedPublic !== record.publicKey) {
        throw new Error('Decrypted PQ private keys do not match the declared publicKey.')
      }
      const signed = Buffer.concat([
        Buffer.from('CompositeAlgorithmSignatures2025'),
        Buffer.from(LABEL_65),
        Buffer.from([0]),
        sha512(data),
      ])
      const mlSig = sign(null, signed, {
        key: mlKey,
        context: Buffer.from(LABEL_65),
      } as unknown as KeyObject)
      const edSig = sign(null, signed, edKey)
      innerSignature = Buffer.concat([sshStr(XPS_MLDSA65_ED25519), sshStr(Buffer.concat([mlSig, edSig]))])
    } finally {
      mlDer.fill(0)
      edDer.fill(0)
    }
  } else {
    const slh = material as SlhDsa192KeyMaterial
    const slhDer = decodeStrictBase64(slh.slhdsa192Pkcs8Base64, 'slhdsa192Pkcs8Base64')
    try {
      const slhKey = createPrivateKey({ key: slhDer, format: 'der', type: 'pkcs8' })
      if (slhKey.asymmetricKeyType !== ('slh-dsa-shake-192s' as unknown as string)) {
        throw new Error('PQ key material contains an unexpected key algorithm.')
      }
      const derivedPublic = encodeSlhDsa192PublicKey(createPublicKey(slhKey))
      if (derivedPublic !== record.publicKey) {
        throw new Error('Decrypted PQ private key does not match the declared publicKey.')
      }
      const slhSig = sign(null, data, {
        key: slhKey,
        context: Buffer.from(XPS_SLHDSA_SHAKE_192S),
      } as unknown as KeyObject)
      innerSignature = Buffer.concat([sshStr(XPS_SLHDSA_SHAKE_192S), sshStr(slhSig)])
    } finally {
      slhDer.fill(0)
    }
  }

  const outerBlob = Buffer.concat([
    Buffer.from('SSHSIG'),
    u32(1),
    sshStr(pubBlob),
    sshStr(options.namespace),
    sshStr(''),
    sshStr('sha512'),
    sshStr(innerSignature),
  ])
  const signature = canonicalSignature(armorSignature(outerBlob))

  const check = await verifySignature(signature, options.bytes, {
    namespace: options.namespace,
    key: pubBlob,
    application: XPSCAPES_APPLICATION,
    present: true,
    verified: true,
  })
  if (check.status !== 'valid') {
    throw new Error(`PQ signature self-verification failed: ${check.reason}`)
  }

  return { key: record.publicKey, signature }
}
