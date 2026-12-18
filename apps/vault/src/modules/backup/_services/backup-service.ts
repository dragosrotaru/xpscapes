import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { VaultHttpError } from '../../../lib/security.ts'
import { ensurePrivateDir, writePrivateJsonAtomic } from '../../../lib/store.ts'
import { VAULT_KEYSTORE_FORMAT } from '../../vault/_domain/keystore.ts'

export const VAULT_BACKUP_PROTOCOL = 'xpscapes-vault-backup@1'

const PERSISTENT_DIRS = [
  'identity',
  'contacts',
  'records',
  'releases',
  'published-projects',
  'nodes',
  'inbox',
  'vault',
] as const

const PERSISTENT_ROOT_FILES = ['vault-config.json'] as const

const FORBIDDEN_KEY_NAME_RE = /(?:^id_|\.(?:pem|key|p12|pfx)$|_sk$)/i
const PRIVATE_KEY_MARKERS = [
  'BEGIN OPENSSH PRIVATE KEY',
  'BEGIN PRIVATE KEY',
  'BEGIN RSA PRIVATE KEY',
  'BEGIN EC PRIVATE KEY',
  'BEGIN ENCRYPTED PRIVATE KEY',
]

export type VaultBackupFileEntry = {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
}

export type VaultBackupManifest = {
  readonly protocol: typeof VAULT_BACKUP_PROTOCOL
  readonly createdAt: string
  readonly fileCount: number
  readonly totalBytes: number
  readonly encryptedKeystoreVerified: boolean
  readonly files: readonly VaultBackupFileEntry[]
}

export type VaultBackupVerifyResult = {
  readonly ok: boolean
  readonly fileCount: number
  readonly totalBytes: number
  readonly encryptedKeystoreVerified: boolean
  readonly errors: readonly string[]
}

function sha256File(filePath: string): { sha256: string; bytes: number } {
  const buf = readFileSync(filePath)
  return {
    sha256: createHash('sha256').update(buf).digest('hex'),
    bytes: buf.byteLength,
  }
}

function isSafeRelative(rel: string): boolean {
  if (!rel || rel.startsWith('/') || rel.startsWith('\\') || rel.includes('\0')) return false
  const parts = rel.split('/')
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return false
  const top = parts[0]!
  const inAllowedDir = (PERSISTENT_DIRS as readonly string[]).includes(top) && parts.length >= 2
  const isAllowedRootFile = parts.length === 1 && (PERSISTENT_ROOT_FILES as readonly string[]).includes(top)
  return inAllowedDir || isAllowedRootFile
}

function assertNotRawPrivateKey(relPosix: string, filePath: string): void {
  const name = basename(relPosix)
  if (FORBIDDEN_KEY_NAME_RE.test(name)) {
    throw new Error(`Refusing to include potential raw private key file in Vault backup: ${relPosix}`)
  }
  const buf = readFileSync(filePath)
  const headText = buf.subarray(0, Math.min(buf.byteLength, 2048)).toString('utf8')
  for (const marker of PRIVATE_KEY_MARKERS) {
    if (headText.includes(marker)) {
      throw new Error(`Refusing to include raw private key material (${marker}) in Vault backup: ${relPosix}`)
    }
  }
}

function verifyEncryptedKeystoreFile(filePath: string): void {
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as {
    version?: unknown
    format?: unknown
    wraps?: unknown
    ciphertextBase64?: unknown
    nonceBase64?: unknown
    tagBase64?: unknown
  }
  if (
    parsed.version !== 1 ||
    parsed.format !== VAULT_KEYSTORE_FORMAT ||
    !Array.isArray(parsed.wraps) ||
    parsed.wraps.length < 2 ||
    typeof parsed.ciphertextBase64 !== 'string' ||
    typeof parsed.nonceBase64 !== 'string' ||
    typeof parsed.tagBase64 !== 'string'
  ) {
    throw new Error('vault/keystore.v1.json is not a valid double-wrapped AEAD keystore.')
  }
}

function walkFiles(baseDir: string, currentDir: string, out: string[]): void {
  if (!existsSync(currentDir)) return
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue
    const full = join(currentDir, entry.name)
    if (entry.isDirectory()) {
      walkFiles(baseDir, full, out)
    } else if (entry.isFile()) {
      const rel = relative(baseDir, full).split(sep).join('/')
      out.push(rel)
    }
  }
}

function resolveContained(rootDir: string, relPosix: string): string {
  if (!isSafeRelative(relPosix)) {
    throw new Error(`Unsafe or disallowed relative path in Vault backup: ${relPosix}`)
  }
  const absRoot = resolve(rootDir)
  const target = resolve(absRoot, ...relPosix.split('/'))
  if (!target.startsWith(`${absRoot}${sep}`)) {
    throw new Error(`Vault backup path escapes target directory: ${relPosix}`)
  }
  return target
}

/**
 * Creates a private (`0o700`/`0o600`), SHA-256 verified snapshot of persistent `$XPSCAPES_HOME` data
 * (`identity`, `contacts`, `records`, `releases`, `published-projects`, `nodes`, `inbox`, `vault`, `vault-config.json`).
 * Excludes ephemeral `cache/` and `publish-repos/`, ignores symlinks, verifies `keystore.v1.json` is AEAD-encrypted,
 * and refuses any raw SSH/PEM private key material.
 */
export function createVaultBackup(homeDir: string, backupDir: string): VaultBackupManifest {
  const srcRoot = resolve(homeDir)
  const dstRoot = resolve(backupDir)
  const payloadDir = join(dstRoot, 'home')
  ensurePrivateDir(dstRoot)
  ensurePrivateDir(payloadDir)

  const relPaths: string[] = []
  for (const rootFile of PERSISTENT_ROOT_FILES) {
    const full = join(srcRoot, rootFile)
    if (existsSync(full) && statSync(full).isFile()) {
      relPaths.push(rootFile)
    }
  }
  for (const sub of PERSISTENT_DIRS) {
    walkFiles(srcRoot, join(srcRoot, sub), relPaths)
  }
  relPaths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

  const entries: VaultBackupFileEntry[] = []
  let totalBytes = 0
  let encryptedKeystoreVerified = false

  for (const rel of relPaths) {
    const srcFile = resolveContained(srcRoot, rel)
    assertNotRawPrivateKey(rel, srcFile)
    if (rel === 'vault/keystore.v1.json') {
      verifyEncryptedKeystoreFile(srcFile)
      encryptedKeystoreVerified = true
    }
    const dstFile = resolveContained(payloadDir, rel)
    mkdirSync(dirname(dstFile), { recursive: true, mode: 0o700 })
    copyFileSync(srcFile, dstFile)
    chmodSync(dstFile, 0o600)
    const { sha256, bytes } = sha256File(dstFile)
    totalBytes += bytes
    entries.push({ path: rel, bytes, sha256 })
  }

  const manifest: VaultBackupManifest = {
    protocol: VAULT_BACKUP_PROTOCOL,
    createdAt: new Date().toISOString(),
    fileCount: entries.length,
    totalBytes,
    encryptedKeystoreVerified,
    files: entries,
  }
  writePrivateJsonAtomic(join(dstRoot, 'manifest.json'), manifest)
  return manifest
}

/** Verifies every SHA-256 hash, path allowlist, absence of raw private keys, extra files, and keystore AEAD header. */
export function verifyVaultBackup(backupDir: string): VaultBackupVerifyResult {
  const dstRoot = resolve(backupDir)
  const manifestPath = join(dstRoot, 'manifest.json')
  const payloadDir = join(dstRoot, 'home')
  if (!existsSync(manifestPath)) {
    return {
      ok: false,
      fileCount: 0,
      totalBytes: 0,
      encryptedKeystoreVerified: false,
      errors: ['Missing manifest.json in Vault backup directory.'],
    }
  }

  let parsed: Partial<VaultBackupManifest>
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<VaultBackupManifest>
  } catch (err) {
    return {
      ok: false,
      fileCount: 0,
      totalBytes: 0,
      encryptedKeystoreVerified: false,
      errors: [`Invalid manifest.json: ${err instanceof Error ? err.message : String(err)}`],
    }
  }
  if (parsed.protocol !== VAULT_BACKUP_PROTOCOL || !Array.isArray(parsed.files)) {
    return {
      ok: false,
      fileCount: 0,
      totalBytes: 0,
      encryptedKeystoreVerified: false,
      errors: ['Unsupported or malformed Vault backup manifest protocol.'],
    }
  }

  const errors: string[] = []
  const expectedSet = new Set<string>()
  let totalBytes = 0
  let encryptedKeystoreVerified = false

  for (const entry of parsed.files) {
    if (
      !entry ||
      typeof entry.path !== 'string' ||
      typeof entry.sha256 !== 'string' ||
      typeof entry.bytes !== 'number'
    ) {
      errors.push('Malformed file entry in Vault backup manifest.')
      continue
    }
    if (!isSafeRelative(entry.path)) {
      errors.push(`Unsafe or disallowed path in Vault backup manifest: ${entry.path}`)
      continue
    }
    expectedSet.add(entry.path)
    const filePath = resolveContained(payloadDir, entry.path)
    if (!existsSync(filePath) || !statSync(filePath).isFile()) {
      errors.push(`Missing Vault backup file: ${entry.path}`)
      continue
    }
    try {
      assertNotRawPrivateKey(entry.path, filePath)
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err))
      continue
    }
    if (entry.path === 'vault/keystore.v1.json') {
      try {
        verifyEncryptedKeystoreFile(filePath)
        encryptedKeystoreVerified = true
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err))
      }
    }
    const actual = sha256File(filePath)
    totalBytes += actual.bytes
    if (actual.bytes !== entry.bytes || actual.sha256 !== entry.sha256) {
      errors.push(`SHA-256 mismatch for ${entry.path}`)
    }
  }

  const actualFiles: string[] = []
  walkFiles(payloadDir, payloadDir, actualFiles)
  for (const rel of actualFiles) {
    if (!expectedSet.has(rel)) {
      errors.push(`Unexpected extra file not in Vault backup manifest: ${rel}`)
    }
  }

  if (parsed.fileCount !== expectedSet.size) {
    errors.push(`Manifest fileCount (${parsed.fileCount}) does not match entries (${expectedSet.size}).`)
  }
  if (parsed.encryptedKeystoreVerified === true && !encryptedKeystoreVerified) {
    errors.push('Manifest claimed an encrypted keystore, but vault/keystore.v1.json is missing or invalid.')
  }

  return {
    ok: errors.length === 0,
    fileCount: expectedSet.size,
    totalBytes,
    encryptedKeystoreVerified,
    errors,
  }
}

/** Verifies the Vault backup first, then restores all allowlisted files with strict `0o700`/`0o600` permissions. */
export function restoreVaultBackup(
  backupDir: string,
  targetHomeDir: string,
  options: { force?: boolean } = {},
): VaultBackupVerifyResult {
  const checked = verifyVaultBackup(backupDir)
  if (!checked.ok) {
    throw new Error(`Vault backup verification failed:\n${checked.errors.join('\n')}`)
  }

  const targetRoot = resolve(targetHomeDir)
  if (existsSync(targetRoot) && readdirSync(targetRoot).length > 0 && !options.force) {
    throw new Error(`Target Vault home ${targetRoot} is not empty. Pass --force to overwrite.`)
  }
  ensurePrivateDir(targetRoot)

  const manifest = JSON.parse(readFileSync(join(resolve(backupDir), 'manifest.json'), 'utf8')) as VaultBackupManifest
  const payloadDir = join(resolve(backupDir), 'home')
  for (const entry of manifest.files) {
    const srcFile = resolveContained(payloadDir, entry.path)
    const dstFile = resolveContained(targetRoot, entry.path)
    mkdirSync(dirname(dstFile), { recursive: true, mode: 0o700 })
    copyFileSync(srcFile, dstFile)
    chmodSync(dstFile, 0o600)
  }

  return checked
}

const SAFE_SNAPSHOT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export type ManagedVaultBackupSummary = {
  readonly name: string
  readonly path: string
  readonly createdAt: string | null
  readonly ok: boolean
  readonly fileCount: number
  readonly totalBytes: number
  readonly encryptedKeystoreVerified: boolean
  readonly errors: readonly string[]
}

export type ManagedVaultBackupList = {
  readonly backupsDir: string
  readonly backups: readonly ManagedVaultBackupSummary[]
}

export type ManagedVaultBackupCreated = {
  readonly name: string
  readonly path: string
  readonly manifest: VaultBackupManifest
  readonly verified: VaultBackupVerifyResult
}

export type ManagedVaultBackupVerifyReport = VaultBackupVerifyResult & {
  readonly name: string
  readonly path: string
}

export function managedBackupsRoot(homeDir: string): string {
  return join(resolve(homeDir), 'backups')
}

function resolveManagedBackupDir(homeDir: string, name: string): { name: string; dir: string } {
  const trimmed = name.trim()
  if (!SAFE_SNAPSHOT_NAME_RE.test(trimmed) || trimmed.includes('..')) {
    throw new VaultHttpError(400, 'Invalid backup snapshot name.')
  }
  const root = managedBackupsRoot(homeDir)
  const dir = resolve(root, trimmed)
  if (!dir.startsWith(`${root}${sep}`)) {
    throw new VaultHttpError(400, 'Backup snapshot name escapes backups directory.')
  }
  return { name: trimmed, dir }
}

function readBackupCreatedAt(backupDir: string): string | null {
  const manifestPath = join(backupDir, 'manifest.json')
  if (!existsSync(manifestPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { createdAt?: unknown }
    return typeof parsed.createdAt === 'string' ? parsed.createdAt : null
  } catch {
    return null
  }
}

/** Creates a verified local snapshot inside `$XPSCAPES_HOME/backups/` (excluded from `PERSISTENT_DIRS` recursion). */
export function createManagedVaultBackup(homeDir: string): ManagedVaultBackupCreated {
  const backupsDir = managedBackupsRoot(homeDir)
  ensurePrivateDir(backupsDir)
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, '')
    .replace('T', '-')
  const name = `vault-backup-${stamp}-${randomBytes(4).toString('hex')}`
  const { dir } = resolveManagedBackupDir(homeDir, name)
  const manifest = createVaultBackup(homeDir, dir)
  const verified = verifyVaultBackup(dir)
  if (!verified.ok) {
    throw new VaultHttpError(500, `Created backup failed self-verification: ${verified.errors.join('; ')}`)
  }
  return { name, path: dir, manifest, verified }
}

/** Lists and SHA-256 verifies all managed snapshots inside `$XPSCAPES_HOME/backups/`. */
export function listManagedVaultBackups(homeDir: string): ManagedVaultBackupList {
  const backupsDir = managedBackupsRoot(homeDir)
  if (!existsSync(backupsDir)) {
    return { backupsDir, backups: [] }
  }
  const backups: ManagedVaultBackupSummary[] = []
  for (const entry of readdirSync(backupsDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue
    if (!SAFE_SNAPSHOT_NAME_RE.test(entry.name) || entry.name.includes('..')) continue
    const dir = join(backupsDir, entry.name)
    const verified = verifyVaultBackup(dir)
    backups.push({
      name: entry.name,
      path: dir,
      createdAt: readBackupCreatedAt(dir),
      ...verified,
    })
  }
  backups.sort((a, b) => {
    const ka = a.createdAt ?? a.name
    const kb = b.createdAt ?? b.name
    return ka < kb ? 1 : ka > kb ? -1 : 0
  })
  return { backupsDir, backups }
}

/** Verifies one named managed snapshot inside `$XPSCAPES_HOME/backups/`. */
export function verifyManagedVaultBackup(homeDir: string, name: string): ManagedVaultBackupVerifyReport {
  const { name: safeName, dir } = resolveManagedBackupDir(homeDir, name)
  if (!existsSync(dir) || lstatSync(dir).isSymbolicLink() || !statSync(dir).isDirectory()) {
    throw new VaultHttpError(404, `Backup snapshot not found: ${safeName}`)
  }
  const result = verifyVaultBackup(dir)
  return { name: safeName, path: dir, ...result }
}
