import { randomBytes } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, opendir, readlink, realpath, rename, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { compareUtf8 } from '@xpscapes/protocol/canonical'
import { MAX_LOCK_BYTES, readLockfileBytes, serializeLockfile, type Lockfile } from '@xpscapes/protocol/lock'
import {
  MAX_PKG_MANIFEST_BYTES,
  readPackageManifest,
  readPackageManifestBytes,
  type PackageManifest,
} from '@xpscapes/protocol/pkg'

export const PKG_MANIFEST_FILENAME = 'xpscapes.pkg.json'
export const LOCKFILE_FILENAME = 'xpscapes.lock.json'
export const MAX_PKG_DIR_FILES = 4096
export const MAX_PKG_DIR_ENTRIES = 8192
export const MAX_PKG_DIR_DEPTH = 32
export const MAX_PKG_DIR_BYTES = 128 * 1024 * 1024
export const MAX_SKILL_DOC_BYTES = 256 * 1024

const READ_CHUNK_BYTES = 16 * 1024

export type PackageDirectoryValidation = {
  readonly ok: boolean
  readonly manifest?: PackageManifest
  readonly files: readonly string[]
  readonly totalBytes: number
  readonly errors: readonly string[]
}

export type ValidatePackageDirectoryOptions = {
  readonly maxFiles?: number
  readonly maxEntries?: number
  readonly maxDepth?: number
  readonly maxBytes?: number
}

function stripTrailingSeparators(dir: string): string {
  if (dir.length <= 1) return dir
  const trimmed = dir.replace(/[/\\]+$/, '')
  return trimmed.length === 0 ? '/' : trimmed
}

function assertPositiveBudget(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw Error(`${name} must be a positive safe integer.`)
  }
  return value
}

async function resolveVerifiedDirectory(dir: string): Promise<string> {
  const normalized = stripTrailingSeparators(dir)
  const dirStat = await lstat(normalized)
  if (dirStat.isSymbolicLink()) {
    throw Error('Refusing symlinked package directory.')
  }
  if (!dirStat.isDirectory()) {
    throw Error('Path is not a directory.')
  }
  return realpath(normalized)
}

function isWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

async function resolveVerifiedRelativeFilePath(root: string, relativePath: string): Promise<string> {
  const parts = relativePath.split('/')
  let current = root
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!
    if (!part || part === '.' || part === '..' || part === '.git' || part.includes('\\')) {
      throw Error(`Invalid relative file path: ${relativePath}`)
    }
    current = join(current, part)
    if (i < parts.length - 1) {
      const segStat = await lstat(current)
      if (segStat.isSymbolicLink() || !segStat.isDirectory()) {
        throw Error(`Path segment is not a real directory: ${relativePath}`)
      }
    }
  }
  return current
}

async function verifyParentAndInode(
  root: string,
  current: string,
  expected: BigIntStats,
  label: string,
): Promise<void> {
  const realParent = await realpath(dirname(current))
  if (!isWithinRoot(root, realParent)) {
    throw Error(`Ancestor directory escaped package root for: ${label}`)
  }
  const pathStat = await lstat(current, { bigint: true })
  if (
    pathStat.isSymbolicLink() ||
    !pathStat.isFile() ||
    pathStat.dev !== expected.dev ||
    pathStat.ino !== expected.ino
  ) {
    throw Error(`File ${label} changed or became a symlink while being accessed.`)
  }
}

/**
 * Stat-only verification for regular non-symlink entrypoints without loading file contents into RAM.
 */
async function verifyRegularFileStat(root: string, relativePath: string, maxBytes: number): Promise<void> {
  const current = await resolveVerifiedRelativeFilePath(root, relativePath)
  let handle
  try {
    handle = await open(current, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ELOOP') throw Error(`Refusing symlink file: ${relativePath}`, { cause: error })
    throw error
  }
  try {
    const st = await handle.stat({ bigint: true })
    if (!st.isFile()) {
      throw Error(`Refusing non-regular file: ${relativePath}`)
    }
    if (st.size > BigInt(maxBytes)) {
      throw Error(`File ${relativePath} exceeds ${maxBytes} bytes.`)
    }
    await verifyParentAndInode(root, current, st, relativePath)
  } finally {
    await handle.close()
  }
}

/**
 * Strictly opens and reads a single regular, non-symlink file inside `root`,
 * enforcing `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, regular file check, byte ceiling,
 * mtime/ctime/inode stability, and ancestor containment.
 */
async function readBoundedRegularFile(root: string, relativePath: string, maxBytes: number): Promise<Uint8Array> {
  const current = await resolveVerifiedRelativeFilePath(root, relativePath)

  let handle
  try {
    handle = await open(current, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ELOOP') throw Error(`Refusing symlink file: ${relativePath}`, { cause: error })
    throw error
  }

  try {
    const first = await handle.stat({ bigint: true })
    if (!first.isFile()) {
      throw Error(`Refusing non-regular file: ${relativePath}`)
    }
    if (first.size > BigInt(maxBytes)) {
      throw Error(`File ${relativePath} exceeds ${maxBytes} bytes.`)
    }
    const chunks: Uint8Array[] = []
    const buf = Buffer.alloc(Math.min(READ_CHUNK_BYTES, Math.max(1, maxBytes)))
    let total = 0
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null)
      if (bytesRead === 0) break
      total += bytesRead
      if (total > maxBytes) {
        throw Error(`File ${relativePath} exceeded ${maxBytes} bytes while reading.`)
      }
      chunks.push(Uint8Array.from(buf.subarray(0, bytesRead)))
    }
    const second = await handle.stat({ bigint: true })
    if (
      second.dev !== first.dev ||
      second.ino !== first.ino ||
      second.size !== first.size ||
      second.size !== BigInt(total) ||
      second.mtimeNs !== first.mtimeNs ||
      second.ctimeNs !== first.ctimeNs
    ) {
      throw Error(`File ${relativePath} changed while being read.`)
    }
    await verifyParentAndInode(root, current, first, relativePath)
    const out = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      out.set(chunk, offset)
      offset += chunk.byteLength
    }
    return out
  } finally {
    await handle.close()
  }
}

/**
 * Atomically writes a bounded file with mode `0o600` (temp file + fsync + rename),
 * refusing to follow or overwrite a symlink at either `dir` or target path.
 */
async function writeAtomicFile(dir: string, filename: string, content: string, maxBytes: number): Promise<void> {
  const root = await resolveVerifiedDirectory(dir)
  const bytes = new TextEncoder().encode(content)
  if (bytes.byteLength > maxBytes) {
    throw Error(`File ${filename} exceeds ${maxBytes} bytes.`)
  }
  const target = join(root, filename)
  try {
    const existing = await lstat(target)
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw Error(`Refusing to overwrite symlink or non-regular file: ${filename}`)
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') throw error
  }

  const tmpName = `.${filename}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`
  const tmpPath = join(root, tmpName)
  let handle
  try {
    handle = await open(
      tmpPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    )
    await handle.writeFile(bytes)
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(tmpPath, target)
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => undefined)
    }
    await unlink(tmpPath).catch(() => undefined)
    throw error
  }
}

export async function readPackageManifestFile(dir: string): Promise<PackageManifest> {
  const root = await resolveVerifiedDirectory(dir)
  const bytes = await readBoundedRegularFile(root, PKG_MANIFEST_FILENAME, MAX_PKG_MANIFEST_BYTES)
  return readPackageManifestBytes(bytes)
}

export async function writePackageManifestFile(dir: string, manifest: PackageManifest): Promise<void> {
  const valid = readPackageManifest(manifest)
  const text = JSON.stringify(valid, null, 2) + '\n'
  await writeAtomicFile(dir, PKG_MANIFEST_FILENAME, text, MAX_PKG_MANIFEST_BYTES)
}

export async function readLockfileFromDir(dir: string): Promise<Lockfile> {
  const root = await resolveVerifiedDirectory(dir)
  const bytes = await readBoundedRegularFile(root, LOCKFILE_FILENAME, MAX_LOCK_BYTES)
  return readLockfileBytes(bytes)
}

export async function writeLockfileToDir(dir: string, lock: Lockfile): Promise<void> {
  const text = serializeLockfile(lock)
  await writeAtomicFile(dir, LOCKFILE_FILENAME, text, MAX_LOCK_BYTES)
}

async function checkSymlinkContained(root: string, linkAbsPath: string, relPath: string): Promise<string | null> {
  const target = await readlink(linkAbsPath)
  if (isAbsolute(target)) {
    return `Symlink escapes package directory via absolute target: ${relPath}`
  }
  const lexicalTarget = resolve(dirname(linkAbsPath), target)
  if (!isWithinRoot(root, lexicalTarget)) {
    return `Symlink escapes package directory: ${relPath}`
  }
  try {
    const resolvedReal = await realpath(linkAbsPath)
    if (!isWithinRoot(root, resolvedReal)) {
      return `Symlink target resolves outside package directory: ${relPath}`
    }
  } catch {
    return `Symlink target is broken or unreadable: ${relPath}`
  }
  return null
}

export async function validatePackageDirectory(
  dir: string,
  options?: ValidatePackageDirectoryOptions,
): Promise<PackageDirectoryValidation> {
  const maxFiles = assertPositiveBudget(options?.maxFiles ?? MAX_PKG_DIR_FILES, 'maxFiles')
  const maxEntries = assertPositiveBudget(options?.maxEntries ?? MAX_PKG_DIR_ENTRIES, 'maxEntries')
  const maxDepth = assertPositiveBudget(options?.maxDepth ?? MAX_PKG_DIR_DEPTH, 'maxDepth')
  const maxBytes = assertPositiveBudget(options?.maxBytes ?? MAX_PKG_DIR_BYTES, 'maxBytes')

  const errors: string[] = []
  const files: string[] = []
  let totalEntries = 0
  let totalBytes = 0
  let manifest: PackageManifest | undefined

  let root: string
  try {
    root = await resolveVerifiedDirectory(dir)
  } catch (error) {
    return {
      ok: false,
      files: [],
      totalBytes: 0,
      errors: [error instanceof Error ? error.message : String(error)],
    }
  }

  try {
    manifest = await readPackageManifestFile(root)
  } catch (error) {
    errors.push(`Invalid ${PKG_MANIFEST_FILENAME}: ${error instanceof Error ? error.message : String(error)}`)
  }

  let limitExceeded = false
  async function walk(currentDir: string, depth: number, before: BigIntStats): Promise<void> {
    if (limitExceeded) return
    if (depth > maxDepth) {
      errors.push(`Package directory exceeds maximum nesting depth (${maxDepth}).`)
      limitExceeded = true
      return
    }
    const stream = await opendir(currentDir)
    const names: string[] = []
    for await (const entry of stream) {
      totalEntries++
      if (totalEntries > maxEntries) {
        errors.push(`Package directory exceeds maximum entry count (${maxEntries}).`)
        limitExceeded = true
        break
      }
      names.push(entry.name)
    }
    if (limitExceeded) return

    const after = await lstat(currentDir, { bigint: true })
    if (!after.isDirectory() || after.isSymbolicLink() || after.dev !== before.dev || after.ino !== before.ino) {
      const relDir = relative(root, currentDir).split(sep).join('/') || '.'
      errors.push(`Directory changed while being walked: ${relDir}`)
      limitExceeded = true
      return
    }

    names.sort(compareUtf8)

    for (const name of names) {
      if (limitExceeded) return
      const fullPath = join(currentDir, name)
      const relPath = relative(root, fullPath).split(sep).join('/')
      const st = await lstat(fullPath, { bigint: true })

      if (depth === 0 && name === '.git' && st.isDirectory() && !st.isSymbolicLink()) {
        continue
      }

      if (st.isSymbolicLink()) {
        const escapeErr = await checkSymlinkContained(root, fullPath, relPath)
        if (escapeErr) errors.push(escapeErr)
        else errors.push(`Symlinks are not allowed inside package directory: ${relPath}`)
        continue
      }

      if (st.isDirectory()) {
        await walk(fullPath, depth + 1, st)
        continue
      }

      if (!st.isFile()) {
        errors.push(`Special non-regular file is not allowed in package directory: ${relPath}`)
        continue
      }

      if (files.length + 1 > maxFiles) {
        errors.push(`Package directory exceeds maximum file count (${maxFiles}).`)
        limitExceeded = true
        return
      }
      totalBytes += Number(st.size)
      if (totalBytes > maxBytes) {
        errors.push(`Package directory exceeds maximum total size (${maxBytes} bytes).`)
        limitExceeded = true
        return
      }
      files.push(relPath)
    }
  }

  try {
    const topStat = await lstat(root, { bigint: true })
    await walk(root, 0, topStat)
  } catch (error) {
    errors.push(`Directory walk failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  const filesSet = new Set(files)

  if (manifest) {
    if (manifest.entrypoints) {
      for (const [key, epPath] of Object.entries(manifest.entrypoints)) {
        if (!filesSet.has(epPath)) {
          errors.push(`Entrypoint "${key}" (${epPath}) is missing from validated package files.`)
          continue
        }
        try {
          await verifyRegularFileStat(root, epPath, maxBytes)
        } catch (error) {
          errors.push(
            `Entrypoint "${key}" (${epPath}) is missing or invalid: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
    }

    if (manifest.kind === 'skill') {
      const skillPath = manifest.entrypoints?.skill ?? 'SKILL.md'
      try {
        const skillBytes = await readBoundedRegularFile(root, skillPath, MAX_SKILL_DOC_BYTES)
        const text = new TextDecoder('utf-8', { fatal: true }).decode(skillBytes)
        if (!text.trim()) {
          errors.push(`Skill document "${skillPath}" must not be empty.`)
        }
      } catch (error) {
        errors.push(
          `Skill package requires a readable "${skillPath}": ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
  }

  return {
    ok: errors.length === 0,
    ...(manifest !== undefined ? { manifest } : {}),
    files: files.toSorted(compareUtf8),
    totalBytes,
    errors,
  }
}
