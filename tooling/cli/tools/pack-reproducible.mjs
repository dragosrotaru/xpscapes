import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { crc32, gunzipSync, gzipSync } from 'node:zlib'

export const PACKAGE_NAME = 'xpscapes-cli'
export const NODE_ENGINE = '>=24.7'
export const INDEX_FILE = 'xpscapes-cli.json'

const TAR_BLOCK = 512
const TAR_NAME_MAX = 100
const TAR_PREFIX_MAX = 155
/** Largest value representable in 11 octal digits (ustar size and mtime fields). */
const TAR_MAX_OCTAL_11 = 0o77777777777
const STORED_BLOCK_MAX = 65535
const MAX_FILES = 10_000
const MAX_FILE_BYTES = 64 * 1024 * 1024
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/
const UINT_RE = /^(?:0|[1-9][0-9]*)$/
const GZIP_UNIX_OS = 3
const GZIP_UNKNOWN_OS = 255

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

export function compareUtf8(a, b) {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
}

export function archiveFilename(version) {
  validateVersion(version)
  return `${PACKAGE_NAME}-${version}.tgz`
}

export function validateVersion(version) {
  if (typeof version !== 'string' || version.length > 80 || !VERSION_RE.test(version)) {
    throw new Error(`Invalid CLI version "${String(version)}". Expected semantic version like 0.3.0.`)
  }
  return version
}

function parseEpochValue(raw, label) {
  let num
  if (typeof raw === 'number') {
    num = raw
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!UINT_RE.test(trimmed)) {
      throw new Error(`Invalid ${label} "${raw}". Expected a non-negative integer Unix timestamp.`)
    }
    num = Number(trimmed)
  } else {
    throw new Error(`Invalid ${label}. Expected a non-negative integer Unix timestamp.`)
  }
  if (!Number.isSafeInteger(num) || num < 0 || num > TAR_MAX_OCTAL_11) {
    throw new Error(`Invalid ${label} "${String(raw)}". Must be between 0 and ${TAR_MAX_OCTAL_11}.`)
  }
  return num
}

/**
 * Resolves the deterministic tar mtime in seconds:
 * 1. Explicit `epoch` (`--epoch`)
 * 2. `SOURCE_DATE_EPOCH` environment variable
 * 3. Git `HEAD` commit timestamp (`git log -1 --format=%ct`)
 * 4. Fixed epoch `0` (never wall-clock `Date.now()`)
 */
export function resolveSourceDateEpoch({ epoch, env = process.env, cwd = process.cwd() } = {}) {
  if (epoch !== undefined && epoch !== null && epoch !== '') {
    return parseEpochValue(epoch, 'epoch')
  }
  if (env.SOURCE_DATE_EPOCH !== undefined && env.SOURCE_DATE_EPOCH !== '') {
    return parseEpochValue(env.SOURCE_DATE_EPOCH, 'SOURCE_DATE_EPOCH')
  }
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%ct'], {
      cwd,
      encoding: 'utf8',
      env: {
        PATH: env.PATH ?? process.env.PATH ?? '',
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_NOSYSTEM: '1',
      },
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (UINT_RE.test(out)) {
      return parseEpochValue(out, 'git HEAD timestamp')
    }
  } catch {
    // Not inside a Git repository with commits; fall back to fixed epoch 0.
  }
  return 0
}

/**
 * Validates a POSIX relative tar entry path and rejects traversals, leading slashes, backslashes,
 * NUL bytes, empty or dot segments, and non-UTF-8 strings.
 */
export function validateTarPath(entryPath, { isDirectory = false } = {}) {
  if (typeof entryPath !== 'string' || !entryPath.length) {
    throw new Error('Tar entry path must be a non-empty string.')
  }
  if (entryPath.startsWith('/')) {
    throw new Error(`Refused unsafe tar path "${entryPath}": starts with "/".`)
  }
  if (entryPath.includes('\\')) {
    throw new Error(`Refused unsafe tar path "${entryPath}": contains a backslash.`)
  }
  if (entryPath.includes('\0')) {
    throw new Error(`Refused unsafe tar path "${entryPath}": contains a NUL byte.`)
  }
  const normalized = isDirectory && entryPath.endsWith('/') ? entryPath.slice(0, -1) : entryPath
  if (!normalized.length) {
    throw new Error(`Refused unsafe tar path "${entryPath}": empty after trimming trailing slash.`)
  }
  for (const part of normalized.split('/')) {
    if (part === '..') {
      throw new Error(`Refused unsafe tar path "${entryPath}": contains "..".`)
    }
    if (part === '' || part === '.') {
      throw new Error(`Refused unsafe tar path "${entryPath}": contains an empty segment or ".".`)
    }
  }
  const bytes = encoder.encode(entryPath)
  if (decoder.decode(bytes) !== entryPath) {
    throw new Error(`Refused unsafe tar path "${entryPath}": not valid UTF-8.`)
  }
  return isDirectory ? `${normalized}/` : normalized
}

function splitUstarPath(entryPath) {
  const bytes = encoder.encode(entryPath)
  if (bytes.length <= TAR_NAME_MAX) {
    return { name: bytes, prefix: new Uint8Array(0) }
  }
  for (let at = 0; at < bytes.length; at++) {
    if (bytes[at] !== 0x2f) continue
    if (bytes.length - at - 1 > TAR_NAME_MAX) continue
    if (at > TAR_PREFIX_MAX) break
    return { name: bytes.subarray(at + 1), prefix: bytes.subarray(0, at) }
  }
  throw new Error(`Tar path "${entryPath}" exceeds ustar header limits (prefix<=155, name<=100).`)
}

function writeOctal(header, offset, width, value) {
  const digits = value.toString(8).padStart(width - 1, '0')
  if (digits.length > width - 1) {
    throw new Error(`Value ${value} does not fit in ${width - 1} octal digits.`)
  }
  header.set(encoder.encode(digits), offset)
  header[offset + width - 1] = 0
}

function normalizeEntryMode(mode, isDirectory) {
  if (isDirectory) return 0o755
  if (typeof mode !== 'number' || !Number.isInteger(mode) || mode < 0 || mode > 0o7777) {
    throw new Error(`Invalid file mode "${String(mode)}".`)
  }
  if ((mode & 0o7000) !== 0) {
    throw new Error(`Refused special permission bits in mode 0o${mode.toString(8)}.`)
  }
  return (mode & 0o111) !== 0 ? 0o755 : 0o644
}

function makeUstarHeader({ path, mode, size, mtime, isDirectory }) {
  if (!Number.isSafeInteger(size) || size < 0 || size > TAR_MAX_OCTAL_11) {
    throw new Error(`Invalid size ${size} for tar entry "${path}".`)
  }
  const { name, prefix } = splitUstarPath(path)
  const header = new Uint8Array(TAR_BLOCK)
  header.set(name, 0)
  writeOctal(header, 100, 8, mode)
  writeOctal(header, 108, 8, 0) // uid = 0
  writeOctal(header, 116, 8, 0) // gid = 0
  writeOctal(header, 124, 12, size)
  writeOctal(header, 136, 12, mtime)
  header.fill(0x20, 148, 156) // Checksum field counted as ASCII spaces
  header[156] = isDirectory ? 0x35 : 0x30 // '5' dir, '0' regular file
  header.set(encoder.encode('ustar'), 257) // "ustar\0"
  header.set(encoder.encode('00'), 263) // POSIX ustar version "00"
  // uname (265..296), gname (297..328), devmajor (329..336), devminor (337..344) remain NUL ("").
  header.set(prefix, 345)
  let sum = 0
  for (let i = 0; i < TAR_BLOCK; i++) sum += header[i]
  writeOctal(header, 148, 7, sum)
  header[155] = 0x20
  return header
}

/**
 * Builds a deterministic POSIX ustar tar archive:
 * - UTF-8 byte-order sorted POSIX entry paths
 * - Fixed mtime from `epoch`
 * - uid = 0, gid = 0, uname = "", gname = ""
 * - Normalized modes (0o755 for dirs/executables, 0o644 for regular files)
 */
export function createDeterministicTar(entries, { epoch = 0 } = {}) {
  const mtime = parseEpochValue(epoch, 'epoch')
  if (!Array.isArray(entries)) {
    throw new Error('Tar entries must be an array.')
  }
  const normalized = entries.map((entry) => {
    if (!entry || typeof entry !== 'object') {
      throw new Error('Each tar entry must be an object.')
    }
    const isDirectory = entry.type === 'directory'
    const path = validateTarPath(entry.path, { isDirectory })
    const mode = normalizeEntryMode(entry.mode ?? (isDirectory ? 0o755 : 0o644), isDirectory)
    const data = isDirectory ? new Uint8Array(0) : entry.data
    if (!(data instanceof Uint8Array)) {
      throw new Error(`Tar entry "${path}" data must be a Uint8Array.`)
    }
    return { path, mode, data, isDirectory }
  })

  const sorted = normalized.toSorted((a, b) => compareUtf8(a.path, b.path))

  const chunks = []
  let total = 0
  for (let i = 0; i < sorted.length; i++) {
    const entry = sorted[i]
    if (i > 0 && sorted[i - 1].path === entry.path) {
      throw new Error(`Duplicate tar entry path "${entry.path}".`)
    }
    const header = makeUstarHeader({
      path: entry.path,
      mode: entry.mode,
      size: entry.data.byteLength,
      mtime,
      isDirectory: entry.isDirectory,
    })
    const paddedSize = Math.ceil(entry.data.byteLength / TAR_BLOCK) * TAR_BLOCK
    chunks.push(header, entry.data)
    if (paddedSize > entry.data.byteLength) {
      chunks.push(new Uint8Array(paddedSize - entry.data.byteLength))
    }
    total += TAR_BLOCK + paddedSize
  }
  // Two 512-byte zero blocks terminate the tar stream.
  chunks.push(new Uint8Array(2 * TAR_BLOCK))
  total += 2 * TAR_BLOCK

  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function storedGzip(data) {
  const blocks = Math.max(1, Math.ceil(data.byteLength / STORED_BLOCK_MAX))
  const out = new Uint8Array(10 + blocks * 5 + data.byteLength + 8)
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  out.set([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, GZIP_UNKNOWN_OS], 0)
  let offset = 10
  for (let block = 0; block < blocks; block++) {
    const chunk = data.subarray(block * STORED_BLOCK_MAX, (block + 1) * STORED_BLOCK_MAX)
    out[offset] = block === blocks - 1 ? 1 : 0
    view.setUint16(offset + 1, chunk.byteLength, true)
    view.setUint16(offset + 3, ~chunk.byteLength & 0xffff, true)
    out.set(chunk, offset + 5)
    offset += 5 + chunk.byteLength
  }
  view.setUint32(offset, crc32(data), true)
  view.setUint32(offset + 4, data.byteLength >>> 0, true)
  return out
}

/**
 * Wraps tar bytes in a deterministic gzip container:
 * - `format: 'gzip'` (default): `zlib.gzipSync` with zeroed gzip header `mtime` bytes [4..7]
 *   and normalized OS byte [9] = 3 (UNIX).
 * - `format: 'stored'`: uncompressed RFC 1952 stored deflate blocks with OS byte [9] = 255
 *   (byte-identical to `tooling/cli/build.ts` when `epoch = 0`).
 */
export function deterministicGzip(tarBytes, { format = 'gzip', level = 9 } = {}) {
  if (!(tarBytes instanceof Uint8Array)) {
    throw new Error('tarBytes must be a Uint8Array.')
  }
  if (format === 'stored') {
    return storedGzip(tarBytes)
  }
  if (format !== 'gzip') {
    throw new Error(`Unsupported format "${String(format)}". Expected "gzip" or "stored".`)
  }
  const zipped = new Uint8Array(gzipSync(tarBytes, { level }))
  if (zipped.byteLength < 18 || zipped[0] !== 0x1f || zipped[1] !== 0x8b || zipped[2] !== 8 || zipped[3] !== 0) {
    throw new Error('Unexpected gzip header from zlib.gzipSync.')
  }
  // Zero gzip header mtime bytes [4..7] and normalize OS byte [9] to UNIX (3).
  zipped[4] = 0
  zipped[5] = 0
  zipped[6] = 0
  zipped[7] = 0
  zipped[9] = GZIP_UNIX_OS
  return zipped
}

function readTarField(header, offset, width) {
  const slice = header.subarray(offset, offset + width)
  const nul = slice.indexOf(0)
  try {
    return decoder.decode(nul < 0 ? slice : slice.subarray(0, nul))
  } catch (error) {
    throw new Error('Tar header contains invalid UTF-8 bytes.', { cause: error })
  }
}

function readTarOctal(header, offset, width, fieldName) {
  const text = readTarField(header, offset, width).trim()
  if (!text.length) return 0
  if (!/^[0-7]{1,11}$/.test(text)) {
    throw new Error(`Invalid octal field "${fieldName}" in tar header.`)
  }
  return Number.parseInt(text, 8)
}

/**
 * Built-in zero-dependency `.tgz` reader that verifies gzip header, ustar checksums, path safety,
 * and rejects symlinks, hardlinks, special device entries, and trailing garbage.
 */
export function readTarGz(tgzBytes) {
  if (!(tgzBytes instanceof Uint8Array) || tgzBytes.byteLength < 18) {
    throw new Error('Archive is too small to be a gzip file.')
  }
  if (tgzBytes[0] !== 0x1f || tgzBytes[1] !== 0x8b || tgzBytes[2] !== 8) {
    throw new Error('Archive does not start with a valid gzip header.')
  }
  const headerView = new DataView(tgzBytes.buffer, tgzBytes.byteOffset, tgzBytes.byteLength)
  const gzipMeta = {
    flags: tgzBytes[3],
    mtime: headerView.getUint32(4, true),
    xfl: tgzBytes[8],
    os: tgzBytes[9],
  }
  let raw
  try {
    raw = new Uint8Array(gunzipSync(tgzBytes, { maxOutputLength: MAX_ARCHIVE_BYTES }))
  } catch (error) {
    throw new Error(`Archive failed gzip decompression: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    })
  }
  if (raw.byteLength < 2 * TAR_BLOCK || raw.byteLength % TAR_BLOCK !== 0) {
    throw new Error('Unpacked tar stream is not a valid multiple of 512 bytes.')
  }

  const entries = []
  let offset = 0
  let sawEnd = false
  while (offset < raw.byteLength) {
    const header = raw.subarray(offset, offset + TAR_BLOCK)
    if (header.every((byte) => byte === 0)) {
      if (offset + 2 * TAR_BLOCK > raw.byteLength) {
        throw new Error('Tar archive is missing its two-block zero trailer.')
      }
      for (let rest = offset; rest < raw.byteLength; rest++) {
        if (raw[rest] !== 0) {
          throw new Error('Tar archive contains unexpected non-zero trailing bytes after EOF.')
        }
      }
      sawEnd = true
      break
    }
    const storedChecksum = readTarOctal(header, 148, 8, 'checksum')
    let computedChecksum = 0
    for (let i = 0; i < TAR_BLOCK; i++) {
      computedChecksum += i >= 148 && i < 156 ? 0x20 : header[i]
    }
    if (storedChecksum !== computedChecksum) {
      throw new Error('Tar entry header failed checksum verification.')
    }
    const magic = readTarField(header, 257, 6)
    if (magic !== 'ustar' && magic !== 'ustar ') {
      throw new Error(`Unsupported tar header magic "${magic}".`)
    }
    const name = readTarField(header, 0, TAR_NAME_MAX)
    const prefix = readTarField(header, 345, TAR_PREFIX_MAX)
    const rawPath = prefix ? `${prefix}/${name}` : name
    const typeByte = header[156]
    const isFile = typeByte === 0x30 || typeByte === 0
    const isDirectory = typeByte === 0x35
    if (!isFile && !isDirectory) {
      throw new Error(
        `Refused unsupported or unsafe tar entry type "${String.fromCharCode(typeByte)}" at "${rawPath}".`,
      )
    }
    const path = validateTarPath(rawPath, { isDirectory })
    const mode = readTarOctal(header, 100, 8, 'mode')
    const uid = readTarOctal(header, 108, 8, 'uid')
    const gid = readTarOctal(header, 116, 8, 'gid')
    const size = readTarOctal(header, 124, 12, 'size')
    const mtime = readTarOctal(header, 136, 12, 'mtime')
    const uname = readTarField(header, 265, 32)
    const gname = readTarField(header, 297, 32)
    if (isDirectory && size !== 0) {
      throw new Error(`Directory entry "${path}" has non-zero size ${size}.`)
    }
    const dataStart = offset + TAR_BLOCK
    const paddedSize = Math.ceil(size / TAR_BLOCK) * TAR_BLOCK
    if (dataStart + paddedSize > raw.byteLength) {
      throw new Error(`Tar archive ends inside entry "${path}".`)
    }
    for (let pad = dataStart + size; pad < dataStart + paddedSize; pad++) {
      if (raw[pad] !== 0) {
        throw new Error(`Tar entry "${path}" has non-zero block padding.`)
      }
    }
    entries.push({
      path,
      type: isDirectory ? 'directory' : 'file',
      mode,
      uid,
      gid,
      uname,
      gname,
      mtime,
      size,
      data: raw.slice(dataStart, dataStart + size),
    })
    offset = dataStart + paddedSize
  }
  if (!sawEnd) {
    throw new Error('Tar archive ended without zero-block trailer.')
  }
  return { gzip: gzipMeta, entries }
}

function collectDeclaredBins(pkg) {
  const bins = new Set()
  const add = (target) => {
    if (typeof target !== 'string' || !target.length) return
    const cleaned = target.replace(/^\.\//, '')
    bins.add(validateTarPath(cleaned))
  }
  if (typeof pkg.bin === 'string') {
    add(pkg.bin)
  } else if (pkg.bin && typeof pkg.bin === 'object' && !Array.isArray(pkg.bin)) {
    for (const target of Object.values(pkg.bin)) add(target)
  }
  return bins
}

/**
 * Walks a CLI staging directory without following symlinks, rejecting any symlink or special file,
 * and returns normalized tar entries ready for `createDeterministicTar`.
 */
export function readStagingDirectory(sourceDir, { prefix = 'package', includeDirs = false } = {}) {
  const absRoot = resolve(sourceDir)
  const rootStat = lstatSync(absRoot)
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Source path "${sourceDir}" must be a plain directory (symlinks are refused).`)
  }
  const cleanPrefix = validateTarPath(prefix)
  const pkgPath = join(absRoot, 'package.json')
  const pkgStat = lstatSync(pkgPath, { throwIfNoEntry: false })
  if (!pkgStat || pkgStat.isSymbolicLink() || !pkgStat.isFile()) {
    throw new Error(`Staging directory "${sourceDir}" must contain a plain package.json file.`)
  }
  let pkg
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  } catch (error) {
    throw new Error(`Invalid JSON in ${pkgPath}: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    })
  }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    throw new Error('Staging package.json must be a JSON object.')
  }
  const declaredBins = collectDeclaredBins(pkg)
  const entries = []
  const seenFiles = new Set()

  const walk = (dir, relDir) => {
    const names = readdirSync(dir).toSorted(compareUtf8)
    for (const name of names) {
      const fullPath = join(dir, name)
      const relPosix = relDir ? `${relDir}/${name}` : name
      const stat = lstatSync(fullPath)
      if (stat.isSymbolicLink()) {
        throw new Error(`Refused symlink inside staging directory: "${relPosix}".`)
      }
      if (stat.isDirectory()) {
        if (includeDirs) {
          entries.push({ path: `${cleanPrefix}/${relPosix}/`, type: 'directory', mode: 0o755, data: new Uint8Array(0) })
        }
        walk(fullPath, relPosix)
      } else if (stat.isFile()) {
        if (entries.length >= MAX_FILES) {
          throw new Error(`Staging directory exceeds maximum of ${MAX_FILES} entries.`)
        }
        if (stat.size > MAX_FILE_BYTES) {
          throw new Error(`File "${relPosix}" exceeds maximum size of ${MAX_FILE_BYTES} bytes.`)
        }
        const data = new Uint8Array(readFileSync(fullPath))
        const mode = declaredBins.has(relPosix) || (stat.mode & 0o111) !== 0 ? 0o755 : 0o644
        entries.push({ path: `${cleanPrefix}/${relPosix}`, type: 'file', mode, data })
        seenFiles.add(relPosix)
      } else {
        throw new Error(`Refused special file inside staging directory: "${relPosix}".`)
      }
    }
  }

  walk(absRoot, '')
  for (const binPath of declaredBins) {
    if (!seenFiles.has(binPath)) {
      throw new Error(`Declared bin target "${binPath}" is missing from staging directory.`)
    }
  }
  return { pkg, entries }
}

function checkOutputFolder(outDir) {
  for (let current = resolve(outDir); ; current = dirname(current)) {
    const st = statSync(current, { throwIfNoEntry: false })
    if (st) {
      if (!st.isDirectory()) throw new Error(`Output path "${current}" is not a directory.`)
      return
    }
    if (dirname(current) === current) return
  }
}

function writeReleaseSetAtomically(outDir, files) {
  checkOutputFolder(outDir)
  const absOut = resolve(outDir)
  mkdirSync(absOut, { recursive: true })
  const targets = files.map((file) => join(absOut, file.name))
  for (const target of targets) {
    const st = lstatSync(target, { throwIfNoEntry: false })
    if (st && !st.isFile() && !st.isSymbolicLink()) {
      throw new Error(`Target "${target}" is not a plain file.`)
    }
  }
  const tag = randomBytes(8).toString('hex')
  const staged = []
  const backups = new Map()
  const placed = []
  try {
    for (const file of files) {
      const part = join(absOut, `.${file.name}.${tag}.part`)
      writeFileSync(part, file.data, { flag: 'wx', mode: 0o644 })
      chmodSync(part, 0o644)
      staged.push(part)
    }
    for (let i = 0; i < targets.length; i++) {
      if (!lstatSync(targets[i], { throwIfNoEntry: false })) continue
      const backup = join(absOut, `.${files[i].name}.${tag}.old`)
      renameSync(targets[i], backup)
      backups.set(targets[i], backup)
    }
    for (let i = targets.length - 1; i >= 0; i--) {
      renameSync(staged[i], targets[i])
      placed.push(targets[i])
    }
  } catch (error) {
    for (const target of placed) {
      if (!backups.has(target)) rmSync(target, { force: true })
    }
    for (const [target, backup] of backups) {
      try {
        renameSync(backup, target)
      } catch {
        // Best-effort rollback for remaining backups.
      }
    }
    for (const part of staged) rmSync(part, { force: true })
    throw error
  }
  for (const backup of backups.values()) rmSync(backup, { force: true })
  return targets
}

export function buildReleaseManifest(version, sha256, bytes) {
  const file = archiveFilename(version)
  return {
    name: PACKAGE_NAME,
    version,
    file,
    sha256,
    bytes,
    node: NODE_ENGINE,
    install: `npm install -g ./${file}`,
  }
}

export function formatChecksumLine(sha256, file) {
  return `${sha256}  ${file}\n`
}

/**
 * Packs a CLI staging directory into a deterministic `.tgz`, `.tgz.sha256`, and `xpscapes-cli.json`.
 */
export function packReproducibleDirectory({
  sourceDir,
  outDir,
  version,
  epoch,
  prefix = 'package',
  format = 'gzip',
  includeDirs = false,
  env = process.env,
  cwd = process.cwd(),
}) {
  const { pkg, entries } = readStagingDirectory(sourceDir, { prefix, includeDirs })
  const resolvedVersion = validateVersion(version ?? pkg.version)
  const resolvedEpoch = resolveSourceDateEpoch({ epoch, env, cwd })
  const tarBytes = createDeterministicTar(entries, { epoch: resolvedEpoch })
  const archive = deterministicGzip(tarBytes, { format })
  const sha256 = createHash('sha256').update(archive).digest('hex')
  const file = archiveFilename(resolvedVersion)
  const manifest = buildReleaseManifest(resolvedVersion, sha256, archive.byteLength)
  const files = writeReleaseSetAtomically(outDir, [
    { name: file, data: archive },
    { name: `${file}.sha256`, data: encoder.encode(formatChecksumLine(sha256, file)) },
    { name: INDEX_FILE, data: encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`) },
  ])
  return {
    files,
    file,
    version: resolvedVersion,
    sha256,
    bytes: archive.byteLength,
    epoch: resolvedEpoch,
    format,
    manifest,
  }
}

/**
 * Normalizes an existing `.tgz` archive in memory into deterministic tar + gzip bytes.
 */
export function normalizeTarGz(
  tgzBytes,
  { epoch, format = 'gzip', includeDirs = false, env = process.env, cwd = process.cwd() } = {},
) {
  const { entries } = readTarGz(tgzBytes)
  const pkgEntry = entries.find((entry) => entry.type === 'file' && entry.path === 'package/package.json')
  let pkg = null
  let declaredBins = new Set()
  if (pkgEntry) {
    pkg = JSON.parse(decoder.decode(pkgEntry.data))
    declaredBins = collectDeclaredBins(pkg)
  }
  const filtered = entries
    .filter((entry) => includeDirs || entry.type === 'file')
    .map((entry) => {
      const rel = entry.path.startsWith('package/') ? entry.path.slice('package/'.length) : entry.path
      const mode =
        entry.type === 'directory' ? 0o755 : declaredBins.has(rel) || (entry.mode & 0o111) !== 0 ? 0o755 : 0o644
      return { path: entry.path, type: entry.type, mode, data: entry.data }
    })
  const resolvedEpoch = resolveSourceDateEpoch({ epoch, env, cwd })
  const tarBytes = createDeterministicTar(filtered, { epoch: resolvedEpoch })
  const archive = deterministicGzip(tarBytes, { format })
  const sha256 = createHash('sha256').update(archive).digest('hex')
  return {
    archive,
    sha256,
    bytes: archive.byteLength,
    epoch: resolvedEpoch,
    format,
    version: pkg?.version,
  }
}

function stageFromCheckoutBuild(repoRoot) {
  const buildScript = join(repoRoot, 'tooling', 'cli', 'build.ts')
  const stageRoot = mkdtempSync(join(tmpdir(), 'xpscapes-repro-stage-'))
  try {
    const builtOut = join(stageRoot, 'built')
    execFileSync(process.execPath, [buildScript, '--out', builtOut], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const meta = JSON.parse(readFileSync(join(builtOut, INDEX_FILE), 'utf8'))
    const builtTgz = readFileSync(join(builtOut, meta.file))
    const { entries } = readTarGz(builtTgz)
    const packageDir = join(stageRoot, 'package')
    mkdirSync(packageDir, { recursive: true })
    for (const entry of entries) {
      if (!entry.path.startsWith('package/')) {
        throw new Error(`Unexpected entry outside package/: "${entry.path}".`)
      }
      const rel = entry.path.slice('package/'.length)
      const dest = join(packageDir, rel)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, entry.data)
      chmodSync(dest, entry.mode)
    }
    return { stageRoot, packageDir, version: meta.version }
  } catch (error) {
    rmSync(stageRoot, { recursive: true, force: true })
    throw error
  }
}

function copyTreeWithDivergentMetadata(srcDir, destDir, { reverseOrder, baseEpochSec, fileMode, execMode }) {
  const { entries } = readStagingDirectory(srcDir, { prefix: 'stage' })
  const ordered = reverseOrder ? entries.toReversed() : entries
  mkdirSync(destDir, { recursive: true })
  for (let i = 0; i < ordered.length; i++) {
    const entry = ordered[i]
    const rel = entry.path.slice('stage/'.length)
    const target = join(destDir, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, entry.data)
    chmodSync(target, entry.mode === 0o755 ? execMode : fileMode)
    const stamp = baseEpochSec + i * 73
    utimesSync(target, stamp, stamp)
  }
}

/**
 * Copies a CLI staging tree into two temp directories with different paths, different file
 * modification times separated by hours, opposite creation order, and different permission masks,
 * then asserts that both builds produce byte-identical `.tgz`, `.tgz.sha256`, and manifest files.
 */
export function verifyTwoEnvironmentBuild({
  sourceDir,
  epoch,
  format = 'gzip',
  env = process.env,
  cwd = process.cwd(),
}) {
  const resolvedEpoch = resolveSourceDateEpoch({ epoch, env, cwd })
  const sandbox = mkdtempSync(join(tmpdir(), 'xpscapes-two-env-'))
  try {
    const dirA = join(sandbox, 'env-alpha-build')
    const dirB = join(sandbox, 'completely-different-beta', 'nested', 'cli-tree')
    const outA = join(sandbox, 'out-alpha')
    const outB = join(sandbox, 'out-beta')

    // Divergent mtimes separated by 18 hours + different umasks + reversed file insertion order.
    copyTreeWithDivergentMetadata(sourceDir, dirA, {
      reverseOrder: false,
      baseEpochSec: 1_700_000_000,
      fileMode: 0o664,
      execMode: 0o775,
    })
    copyTreeWithDivergentMetadata(sourceDir, dirB, {
      reverseOrder: true,
      baseEpochSec: 1_700_064_800,
      fileMode: 0o600,
      execMode: 0o700,
    })

    const resA = packReproducibleDirectory({ sourceDir: dirA, outDir: outA, epoch: resolvedEpoch, format, env, cwd })
    const resB = packReproducibleDirectory({ sourceDir: dirB, outDir: outB, epoch: resolvedEpoch, format, env, cwd })

    const bytesA = readFileSync(join(outA, resA.file))
    const bytesB = readFileSync(join(outB, resB.file))
    if (Buffer.compare(bytesA, bytesB) !== 0) {
      throw new Error(`Reproducibility mismatch: ${resA.sha256} !== ${resB.sha256}.`)
    }
    const sumA = readFileSync(join(outA, `${resA.file}.sha256`), 'utf8')
    const sumB = readFileSync(join(outB, `${resB.file}.sha256`), 'utf8')
    const manifestA = readFileSync(join(outA, INDEX_FILE), 'utf8')
    const manifestB = readFileSync(join(outB, INDEX_FILE), 'utf8')
    if (sumA !== sumB || manifestA !== manifestB) {
      throw new Error('Reproducibility mismatch in checksum or manifest output.')
    }
    return {
      identical: true,
      file: resA.file,
      version: resA.version,
      sha256: resA.sha256,
      bytes: resA.bytes,
      epoch: resolvedEpoch,
      format,
    }
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
}

const USAGE = `node tooling/cli/tools/pack-reproducible.mjs [options]

Builds or normalizes a deterministic, byte-for-byte reproducible xpscapes-cli tarball,
its SHA-256 digest file, and its xpscapes-cli.json manifest.

Options:
  --source <dir>       Pack a CLI staging directory containing package.json and CLI files
  --normalize <file>   Normalize an existing .tgz archive into deterministic tar+gzip bytes
  --out <dir>          Output directory (default: tooling/cli/dist)
  --epoch <seconds>    Fixed tar mtime in Unix seconds (default: SOURCE_DATE_EPOCH, git HEAD, or 0)
  --format <mode>      "gzip" (default, UNIX gzip mtime=0 OS=3) or "stored" (uncompressed deflate)
  --version <semver>   Override package version
  --verify             Run a two-directory reproducibility check with divergent paths and mtimes
  --json               Print JSON summary to stdout
  -h, --help           Show this help text`

function runCli(argv) {
  const cliDir = dirname(dirname(fileURLToPath(import.meta.url)))
  const repoRoot = resolve(cliDir, '..', '..')
  const cleanedArgv = argv[0] === '--' ? argv.slice(1) : argv
  const { values } = parseArgs({
    args: cleanedArgv,
    options: {
      source: { type: 'string' },
      normalize: { type: 'string' },
      out: { type: 'string' },
      epoch: { type: 'string' },
      format: { type: 'string', default: 'gzip' },
      version: { type: 'string' },
      verify: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: false,
    strict: true,
  })

  if (values.help) {
    process.stdout.write(`${USAGE}\n`)
    return
  }
  if (values.source && values.normalize) {
    throw new Error('Pass either --source or --normalize, not both.')
  }

  const outDir = values.out ? resolve(values.out) : join(cliDir, 'dist')
  const format = values.format ?? 'gzip'
  if (format !== 'gzip' && format !== 'stored') {
    throw new Error(`Unsupported format "${String(format)}". Expected "gzip" or "stored".`)
  }

  if (values.normalize) {
    const raw = new Uint8Array(readFileSync(resolve(values.normalize)))
    const result = normalizeTarGz(raw, { epoch: values.epoch, format, cwd: repoRoot })
    const resolvedVersion = validateVersion(values.version ?? result.version)
    const file = archiveFilename(resolvedVersion)
    const manifest = buildReleaseManifest(resolvedVersion, result.sha256, result.bytes)
    const files = writeReleaseSetAtomically(outDir, [
      { name: file, data: result.archive },
      { name: `${file}.sha256`, data: encoder.encode(formatChecksumLine(result.sha256, file)) },
      { name: INDEX_FILE, data: encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`) },
    ])
    const output = {
      files,
      file,
      version: resolvedVersion,
      sha256: result.sha256,
      bytes: result.bytes,
      epoch: result.epoch,
      format,
      manifest,
    }
    process.stdout.write(
      values.json
        ? `${JSON.stringify(output, null, 2)}\n`
        : `${[...files, `${output.bytes} bytes`, `sha256 ${output.sha256}`].join('\n')}\n`,
    )
    return
  }

  let staged = null
  try {
    const sourceDir = values.source ? resolve(values.source) : (staged = stageFromCheckoutBuild(repoRoot)).packageDir
    if (values.verify) {
      const report = verifyTwoEnvironmentBuild({
        sourceDir,
        epoch: values.epoch,
        format,
        cwd: repoRoot,
      })
      process.stdout.write(
        values.json
          ? `${JSON.stringify(report, null, 2)}\n`
          : `PASS two-environment reproducible build\n  file   ${report.file}\n  bytes  ${report.bytes}\n  epoch  ${report.epoch}\n  format ${report.format}\n  sha256 ${report.sha256}\n`,
      )
      return
    }
    const result = packReproducibleDirectory({
      sourceDir,
      outDir,
      version: values.version,
      epoch: values.epoch,
      format,
      cwd: repoRoot,
    })
    process.stdout.write(
      values.json
        ? `${JSON.stringify(result, null, 2)}\n`
        : `${[...result.files, `${result.bytes} bytes`, `sha256 ${result.sha256}`].join('\n')}\n`,
    )
  } finally {
    if (staged) rmSync(staged.stageRoot, { recursive: true, force: true })
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  try {
    runCli(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
