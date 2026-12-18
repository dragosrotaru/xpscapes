import { execFileSync } from 'node:child_process'
import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

const TRUSTED_MACOS_DIRS = ['/opt/homebrew/bin', '/usr/local/bin']
const FALLBACK_DIRS = ['/usr/bin', '/bin']

function isExecutableFile(path: string): boolean {
  try {
    const st = statSync(path)
    if (!st.isFile()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function isSafeDir(dir: string): boolean {
  if (!dir || !isAbsolute(dir)) return false
  try {
    const st = statSync(dir)
    if (!st.isDirectory()) return false
    // Skip world-writable directories (unless sticky bit is not set; on Unix refuse 0o002 writable PATH dirs).
    if ((st.mode & 0o002) !== 0) return false
    return true
  } catch {
    return false
  }
}

function searchDirs(): string[] {
  const pathDirs = (process.env.PATH ?? '')
    .split(process.platform === 'win32' ? ';' : ':')
    .map((d) => d.trim())
    .filter(Boolean)
  const ordered =
    process.platform === 'darwin'
      ? [...TRUSTED_MACOS_DIRS, ...pathDirs, ...FALLBACK_DIRS]
      : [...pathDirs, ...FALLBACK_DIRS]
  const seen = new Set<string>()
  const out: string[] = []
  for (const dir of ordered) {
    if (seen.has(dir) || !isSafeDir(dir)) continue
    seen.add(dir)
    out.push(dir)
  }
  return out
}

function runQuick(bin: string, args: readonly string[]): string | null {
  try {
    return execFileSync(bin, [...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string }
    const combined = `${e.stdout ?? ''}${e.stderr ?? ''}`.trim()
    return combined || null
  }
}

/**
 * Checks whether a macOS OpenSSH binary links `libfido2` in its sibling `ssh-sk-helper`.
 * Returns `undefined` on non-macOS hosts or when linkage cannot be inspected.
 */
export function hasMacosFido2Support(sshOrKeygenPath: string): boolean | undefined {
  if (process.platform !== 'darwin') return undefined
  try {
    const real = realpathSync(sshOrKeygenPath)
    const helper =
      real === '/usr/bin/ssh-keygen' || real === '/usr/bin/ssh'
        ? '/usr/libexec/ssh-sk-helper'
        : resolve(dirname(real), '..', 'libexec', 'ssh-sk-helper')
    if (!existsSync(helper)) return undefined
    const otool = runQuick('/usr/bin/otool', ['-L', helper]) ?? runQuick('otool', ['-L', helper]) ?? ''
    return /libfido2/i.test(otool)
  } catch {
    return undefined
  }
}

/**
 * Resolves `ssh-keygen` safely even when launched from macOS Finder (minimal PATH without `/opt/homebrew/bin`).
 * Honors `XPSCAPES_SSH_KEYGEN` first, then prefers the first candidate with macOS `libfido2` support.
 */
export function resolveSshKeygen(): string {
  const override = process.env.XPSCAPES_SSH_KEYGEN?.trim()
  if (override) return override
  const candidates: string[] = []
  for (const dir of searchDirs()) {
    const full = join(dir, 'ssh-keygen')
    if (isExecutableFile(full)) candidates.push(full)
  }
  if (process.platform === 'darwin') {
    for (const candidate of candidates) {
      if (hasMacosFido2Support(candidate) === true) return candidate
    }
  }
  return candidates[0] ?? 'ssh-keygen'
}

/** Resolves `ssh` preferring the matching Homebrew/libfido2 installation on macOS. */
export function resolveSsh(): string {
  const keygenOverride = process.env.XPSCAPES_SSH_KEYGEN?.trim()
  if (keygenOverride) {
    const sibling = join(dirname(keygenOverride), 'ssh')
    if (isExecutableFile(sibling)) return sibling
  }
  const candidates: string[] = []
  for (const dir of searchDirs()) {
    const full = join(dir, 'ssh')
    if (isExecutableFile(full)) candidates.push(full)
  }
  if (process.platform === 'darwin') {
    for (const candidate of candidates) {
      if (hasMacosFido2Support(candidate) === true) return candidate
    }
  }
  return candidates[0] ?? 'ssh'
}

/** Resolves a host binary (`git`, `git-lfs`, `rustc`) safely across Finder and terminal launches. */
export function resolveHostBinary(name: string): string {
  for (const dir of searchDirs()) {
    const full = join(dir, name)
    if (isExecutableFile(full)) return full
  }
  return name
}
