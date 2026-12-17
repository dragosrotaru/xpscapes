import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'

/** Resolves `$XPSCAPES_HOME` or `~/.xpscapes` (Shared Contract 1). */
export function resolveXpsHome(override?: string): string {
  return resolve(override ?? process.env.XPSCAPES_HOME ?? join(homedir(), '.xpscapes'))
}

/** Ensures directory exists with strict 0700 permissions. */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
}

export function safeVaultJoin(root: string, ...segments: string[]): string {
  const base = resolve(root)
  const target = resolve(base, ...segments)
  if (target !== base && !target.startsWith(base + sep)) {
    throw new Error('Path escapes local vault home.')
  }
  return target
}

/** Atomically writes bytes with strict 0600 permissions inside 0700 parent directories. */
export function writePrivateBytesAtomic(filePath: string, bytes: Uint8Array): void {
  ensurePrivateDir(dirname(filePath))
  const temp = `${filePath}.tmp.${process.pid}.${randomBytes(8).toString('hex')}`
  try {
    writeFileSync(temp, bytes, { mode: 0o600 })
    chmodSync(temp, 0o600)
    renameSync(temp, filePath)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
}

export function writePrivateJsonAtomic(filePath: string, value: unknown): void {
  const payload = Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8')
  writePrivateBytesAtomic(filePath, payload)
}

export function readJsonIfExists<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null
  return JSON.parse(readFileSync(filePath, 'utf8')) as T
}

export function encodeB64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
}

export function decodeB64(input: string): Uint8Array<ArrayBuffer> {
  const buf = Buffer.from(input, 'base64')
  const ab = new ArrayBuffer(buf.byteLength)
  const out = new Uint8Array(ab)
  out.set(buf)
  return out
}
