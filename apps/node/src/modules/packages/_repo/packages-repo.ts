import { randomBytes } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { ensureDir, safeJoin } from '../../../lib/atomic-fs.ts'
import { HttpError } from '../../../lib/http.ts'
import { MAX_PACKAGE_HISTORY, PKG_ID_RE, type PackageRecord, type SignedPackageStatement } from '../_domain/package.ts'

export type StoredPackageIssue = {
  readonly id: string
  readonly record: PackageRecord
  readonly statement: SignedPackageStatement
  readonly savedAt: string
}

export type StoredPackage = StoredPackageIssue & {
  readonly history: readonly StoredPackageIssue[]
}

const FILE_RE = /^[a-f0-9]{64}\.json$/
export const MAX_STORED_PACKAGES = 10_000
const MAX_STORED_PACKAGE_FILE_BYTES = 16 * 1024 * 1024

function readRegularJsonBounded<T>(filePath: string, maxBytes: number): T | null {
  let fd: number
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ELOOP') return null
    throw error
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.size > maxBytes) return null
    const raw = readFileSync(fd, 'utf8')
    if (Buffer.byteLength(raw, 'utf8') > maxBytes) return null
    return JSON.parse(raw) as T
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

function writeJsonAtomicStrict(filePath: string, value: unknown): void {
  const dir = dirname(filePath)
  ensureDir(dir, 0o700)
  const payload = Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8')
  const tempPath = `${filePath}.tmp.${process.pid}.${randomBytes(8).toString('hex')}`
  let fd: number | undefined
  try {
    fd = openSync(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    writeFileSync(fd, payload)
    fchmodSync(fd, 0o600)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(tempPath, filePath)
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close error during cleanup
      }
    }
    rmSync(tempPath, { force: true })
    throw error
  }
}

function isValidStoredPackage(stored: StoredPackage | null, expectedId: string): stored is StoredPackage {
  if (
    !stored ||
    typeof stored.id !== 'string' ||
    stored.record?.package !== expectedId ||
    !Array.isArray(stored.history) ||
    stored.history.length === 0 ||
    stored.history.length > MAX_PACKAGE_HISTORY ||
    stored.history.length !== stored.record.sequence + 1 ||
    stored.history.at(-1)?.id !== stored.id
  ) {
    return false
  }
  return true
}

export class PackagesRepo {
  readonly dir: string
  private readonly cache = new Map<string, StoredPackage>()

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'packages')
    ensureDir(this.dir, 0o700)
    this.reload()
  }

  private packagePath(pkgId: string): string {
    if (!PKG_ID_RE.test(pkgId)) {
      throw new HttpError(400, 'Package ID must be formatted as pkg1:<64 hex>.')
    }
    const hex = pkgId.slice('pkg1:'.length)
    return safeJoin(this.dir, `${hex}.json`)
  }

  /** Bounded, symlink-safe reload from `dataDir/packages/` on startup. */
  reload(): void {
    this.cache.clear()
    const dirStat = lstatSync(this.dir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(`Packages storage directory ${this.dir} must be a real directory.`)
    }
    const files = readdirSync(this.dir).toSorted()
    let loaded = 0
    for (const file of files) {
      if (loaded >= MAX_STORED_PACKAGES) break
      if (!FILE_RE.test(file)) continue
      const fullPath = safeJoin(this.dir, file)
      let st
      try {
        st = lstatSync(fullPath)
      } catch {
        continue
      }
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_STORED_PACKAGE_FILE_BYTES) continue
      const expectedId = 'pkg1:' + file.slice(0, -5)
      const stored = readRegularJsonBounded<StoredPackage>(fullPath, MAX_STORED_PACKAGE_FILE_BYTES)
      if (!isValidStoredPackage(stored, expectedId)) continue
      this.cache.set(expectedId, stored)
      loaded += 1
    }
  }

  get(pkgId: string): StoredPackage | null {
    this.packagePath(pkgId)
    return this.cache.get(pkgId) ?? null
  }

  save(stored: StoredPackage): void {
    const pkgId = stored.record.package
    const file = this.packagePath(pkgId)
    if (!this.cache.has(pkgId) && this.cache.size >= MAX_STORED_PACKAGES) {
      throw new HttpError(503, 'Node storage limit reached.')
    }
    if (existsSync(file)) {
      const st = lstatSync(file)
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new HttpError(500, 'Refusing to overwrite symlink or non-regular package file.')
      }
    }
    writeJsonAtomicStrict(file, stored)
    this.cache.set(pkgId, stored)
  }

  delete(pkgId: string): boolean {
    const file = this.packagePath(pkgId)
    const hadCache = this.cache.delete(pkgId)
    if (!existsSync(file)) return hadCache
    rmSync(file, { force: true })
    return true
  }

  list(): StoredPackage[] {
    return [...this.cache.values()]
  }
}
