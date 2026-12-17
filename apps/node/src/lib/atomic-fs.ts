import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'

export function ensureDir(dir: string, mode = 0o755): void {
  mkdirSync(dir, { recursive: true, mode })
}

/** Ensures `target` stays strictly inside `root` without path traversal. */
export function safeJoin(root: string, ...segments: string[]): string {
  const base = resolve(root)
  const target = resolve(base, ...segments)
  if (target !== base && !target.startsWith(base + sep)) {
    throw new Error('Path escapes storage root.')
  }
  return target
}

/** Writes bytes to a unique sibling temp file and atomically renames into place. */
export function writeBytesAtomic(filePath: string, bytes: Uint8Array, mode = 0o644): void {
  const dir = dirname(filePath)
  ensureDir(dir)
  const tempPath = `${filePath}.tmp.${process.pid}.${randomBytes(8).toString('hex')}`
  try {
    writeFileSync(tempPath, bytes, { mode })
    renameSync(tempPath, filePath)
  } catch (error) {
    rmSync(tempPath, { force: true })
    throw error
  }
}

/** Serializes JSON cleanly and writes it via temp-file + atomic rename. */
export function writeJsonAtomic(filePath: string, value: unknown, mode = 0o644): void {
  const payload = Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8')
  writeBytesAtomic(filePath, payload, mode)
}

export function readJsonOrNull<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null
  return JSON.parse(readFileSync(filePath, 'utf8')) as T
}
