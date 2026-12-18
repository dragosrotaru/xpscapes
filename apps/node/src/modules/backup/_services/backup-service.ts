import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { ensureDir, writeJsonAtomic } from '../../../lib/atomic-fs.ts'

export const BACKUP_PROTOCOL = 'xpscapes-node-backup@1'
const PERSISTENT_DIRS = [
  'identities',
  'meta',
  'git',
  'mirrors',
  'releases',
  'expressions',
  'vault',
  'operator',
  'grants',
  'venues',
] as const

export type BackupFileEntry = {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
}

export type BackupManifest = {
  readonly protocol: typeof BACKUP_PROTOCOL
  readonly createdAt: string
  readonly fileCount: number
  readonly totalBytes: number
  readonly files: readonly BackupFileEntry[]
}

export type BackupVerifyResult = {
  readonly ok: boolean
  readonly fileCount: number
  readonly totalBytes: number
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
  return true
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
    throw new Error(`Unsafe relative path in backup: ${relPosix}`)
  }
  const absRoot = resolve(rootDir)
  const target = resolve(absRoot, ...relPosix.split('/'))
  if (!target.startsWith(`${absRoot}${sep}`)) {
    throw new Error(`Backup path escapes target directory: ${relPosix}`)
  }
  return target
}

/**
 * Creates a self-contained snapshot of all persistent node folders (`identities`, `meta`, `git`,
 * `mirrors`, `releases`, `expressions`, `vault`) plus a SHA-256 `manifest.json`.
 */
export function createNodeBackup(dataDir: string, backupDir: string): BackupManifest {
  const srcRoot = resolve(dataDir)
  const dstRoot = resolve(backupDir)
  const payloadDir = join(dstRoot, 'data')
  ensureDir(payloadDir)

  const relPaths: string[] = []
  for (const sub of PERSISTENT_DIRS) {
    walkFiles(srcRoot, join(srcRoot, sub), relPaths)
  }
  relPaths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

  const entries: BackupFileEntry[] = []
  let totalBytes = 0
  for (const rel of relPaths) {
    const srcFile = resolveContained(srcRoot, rel)
    const dstFile = resolveContained(payloadDir, rel)
    mkdirSync(dirname(dstFile), { recursive: true })
    copyFileSync(srcFile, dstFile)
    const { sha256, bytes } = sha256File(dstFile)
    totalBytes += bytes
    entries.push({ path: rel, bytes, sha256 })
  }

  const manifest: BackupManifest = {
    protocol: BACKUP_PROTOCOL,
    createdAt: new Date().toISOString(),
    fileCount: entries.length,
    totalBytes,
    files: entries,
  }
  writeJsonAtomic(join(dstRoot, 'manifest.json'), manifest)
  return manifest
}

/** Verifies every file listed in `manifest.json` and detects missing, tampered, or extra unexpected files. */
export function verifyNodeBackup(backupDir: string): BackupVerifyResult {
  const dstRoot = resolve(backupDir)
  const manifestPath = join(dstRoot, 'manifest.json')
  const payloadDir = join(dstRoot, 'data')
  if (!existsSync(manifestPath)) {
    return { ok: false, fileCount: 0, totalBytes: 0, errors: ['Missing manifest.json in backup directory.'] }
  }

  let parsed: Partial<BackupManifest>
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<BackupManifest>
  } catch (err) {
    return {
      ok: false,
      fileCount: 0,
      totalBytes: 0,
      errors: [`Invalid manifest.json: ${err instanceof Error ? err.message : String(err)}`],
    }
  }
  if (parsed.protocol !== BACKUP_PROTOCOL || !Array.isArray(parsed.files)) {
    return { ok: false, fileCount: 0, totalBytes: 0, errors: ['Unsupported or malformed backup manifest protocol.'] }
  }

  const errors: string[] = []
  const expectedSet = new Set<string>()
  let totalBytes = 0

  for (const entry of parsed.files) {
    if (
      !entry ||
      typeof entry.path !== 'string' ||
      typeof entry.sha256 !== 'string' ||
      typeof entry.bytes !== 'number'
    ) {
      errors.push('Malformed file entry in manifest.')
      continue
    }
    if (!isSafeRelative(entry.path)) {
      errors.push(`Unsafe path in manifest: ${entry.path}`)
      continue
    }
    expectedSet.add(entry.path)
    const filePath = resolveContained(payloadDir, entry.path)
    if (!existsSync(filePath) || !statSync(filePath).isFile()) {
      errors.push(`Missing backup file: ${entry.path}`)
      continue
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
      errors.push(`Unexpected extra file not in manifest: ${rel}`)
    }
  }

  if (parsed.fileCount !== expectedSet.size) {
    errors.push(`Manifest fileCount (${parsed.fileCount}) does not match entries (${expectedSet.size}).`)
  }

  return {
    ok: errors.length === 0,
    fileCount: expectedSet.size,
    totalBytes,
    errors,
  }
}

/** Verifies the backup first, then restores all files into `targetDataDir` (refusing non-empty unless `force`). */
export function restoreNodeBackup(
  backupDir: string,
  targetDataDir: string,
  options: { force?: boolean } = {},
): BackupVerifyResult {
  const checked = verifyNodeBackup(backupDir)
  if (!checked.ok) {
    throw new Error(`Backup verification failed:\n${checked.errors.join('\n')}`)
  }

  const targetRoot = resolve(targetDataDir)
  if (existsSync(targetRoot) && readdirSync(targetRoot).length > 0 && !options.force) {
    throw new Error(`Target data directory ${targetRoot} is not empty. Pass --force to overwrite.`)
  }
  ensureDir(targetRoot)

  const manifest = JSON.parse(readFileSync(join(resolve(backupDir), 'manifest.json'), 'utf8')) as BackupManifest
  const payloadDir = join(resolve(backupDir), 'data')
  for (const entry of manifest.files) {
    const srcFile = resolveContained(payloadDir, entry.path)
    const dstFile = resolveContained(targetRoot, entry.path)
    mkdirSync(dirname(dstFile), { recursive: true })
    copyFileSync(srcFile, dstFile)
  }

  return checked
}
