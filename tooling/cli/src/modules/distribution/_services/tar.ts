import { crc32, gunzipSync } from 'node:zlib'
import { sameBytes } from '../../shared/_domain/bytes.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'

/**
 * A gzip tar archive in the ustar form, as `npm pack` writes it. The same entries give the same bytes on each
 * computer: the order is fixed, the archive holds no time, no owner and no folder entry, and the gzip container
 * holds the tar bytes without compression. The output of zlib changes with its version and with the processor,
 * so the writer does not use it.
 */

export type TarEntry = { path: string; data: Uint8Array; mode: 0o644 | 0o755 }

const BLOCK = 512
const NAME = 100
const PREFIX = 155
/** The largest size that 11 octal digits can hold. */
const MAX_SIZE = 0o77777777777
/** The largest archive that `untarGzip` unpacks. */
const MAX_UNPACKED = 512 * 1024 * 1024

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

/** The bytes of a path in the two header fields. A path that does not fit, or that can leave a folder, is refused. */
function splitPath(path: string): { name: Uint8Array; prefix: Uint8Array } {
  const refuse = (why: string) => new Failure(`The archive cannot hold the path ${JSON.stringify(path)}: ${why}`)
  if (!path.length) throw refuse('it is empty.')
  if (path.startsWith('/')) throw refuse('it starts with "/".')
  if (path.includes('\\')) throw refuse('it holds a backslash.')
  if (path.includes('\0')) throw refuse('it holds a zero byte.')
  for (const part of path.split('/')) {
    if (part === '..') throw refuse('it holds "..".')
    if (part === '' || part === '.') throw refuse('it holds an empty part or ".".')
  }
  const bytes = encoder.encode(path)
  if (decoder.decode(bytes) !== path) throw refuse('it is not UTF-8.')
  if (bytes.length <= NAME) return { name: bytes, prefix: new Uint8Array(0) }
  // The first "/" that leaves a name of at most 100 bytes. The prefix before it must be at most 155 bytes.
  for (let at = 0; at < bytes.length; at++) {
    if (bytes[at] !== 0x2f) continue
    if (bytes.length - at - 1 > NAME) continue
    if (at > PREFIX) break
    return { name: bytes.subarray(at + 1), prefix: bytes.subarray(0, at) }
  }
  throw refuse('it is too long for a tar header.')
}

/** Writes `value` as octal digits and a zero byte into a field of `width` bytes. */
function octal(header: Uint8Array, at: number, width: number, value: number): void {
  const digits = value.toString(8).padStart(width - 1, '0')
  if (digits.length > width - 1) throw new Failure('A value is too large for a tar header.')
  header.set(encoder.encode(digits), at)
  header[at + width - 1] = 0
}

function makeHeader(path: string, mode: number, size: number): Uint8Array {
  if (size > MAX_SIZE) throw new Failure(`The file ${path} is too large for the archive.`)
  const { name, prefix } = splitPath(path)
  const out = new Uint8Array(BLOCK)
  out.set(name, 0)
  octal(out, 100, 8, mode)
  octal(out, 108, 8, 0) // uid
  octal(out, 116, 8, 0) // gid
  octal(out, 124, 12, size)
  octal(out, 136, 12, 0) // mtime
  out.fill(0x20, 148, 156) // The checksum counts its own field as spaces.
  out[156] = 0x30 // A plain file.
  out.set(encoder.encode('ustar'), 257) // A zero byte ends the magic text.
  out.set(encoder.encode('00'), 263)
  // The names of the user and the group (265 to 328) and the device numbers stay empty.
  out.set(prefix, 345)
  const sum = out.reduce((total, byte) => total + byte, 0)
  octal(out, 148, 7, sum)
  out[155] = 0x20
  return out
}

const byPath = (a: TarEntry, b: TarEntry) => Buffer.compare(encoder.encode(a.path), encoder.encode(b.path))

/** The tar bytes of the entries, sorted by path in byte order. */
function tar(entries: readonly TarEntry[]): Uint8Array {
  const sorted = entries.toSorted(byPath)
  const parts: Uint8Array[] = []
  let total = 0
  for (const [at, entry] of sorted.entries()) {
    if (at > 0 && sorted[at - 1]!.path === entry.path) throw new Failure(`The archive holds ${entry.path} twice.`)
    if (entry.mode !== 0o644 && entry.mode !== 0o755) throw new Failure(`The mode of ${entry.path} is not 644 or 755.`)
    const head = makeHeader(entry.path, entry.mode, entry.data.byteLength)
    const padded = Math.ceil(entry.data.byteLength / BLOCK) * BLOCK
    parts.push(head, entry.data, new Uint8Array(padded - entry.data.byteLength))
    total += BLOCK + padded
  }
  // Two empty blocks end the archive.
  parts.push(new Uint8Array(2 * BLOCK))
  total += 2 * BLOCK
  const out = new Uint8Array(total)
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.byteLength
  }
  return out
}

/** The most bytes in one stored deflate block. */
const STORED_MAX = 65535
/** The gzip header: deflate, no flags, time 0, no extra flags, system 255 ("unknown"). */
const GZIP_HEADER = [0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255] as const

/** A gzip container that holds `data` in stored deflate blocks, with no compression. */
function storedGzip(data: Uint8Array): Uint8Array {
  const blocks = Math.max(1, Math.ceil(data.length / STORED_MAX))
  const out = new Uint8Array(GZIP_HEADER.length + blocks * 5 + data.length + 8)
  const view = new DataView(out.buffer)
  out.set(GZIP_HEADER)
  let at = GZIP_HEADER.length
  for (let block = 0; block < blocks; block++) {
    const chunk = data.subarray(block * STORED_MAX, (block + 1) * STORED_MAX)
    // One header byte: BFINAL on the last block, BTYPE 00 (stored). Then LEN and NLEN, little-endian.
    out[at] = block === blocks - 1 ? 1 : 0
    view.setUint16(at + 1, chunk.length, true)
    view.setUint16(at + 3, ~chunk.length & 0xffff, true)
    out.set(chunk, at + 5)
    at += 5 + chunk.length
  }
  view.setUint32(at, crc32(data), true)
  view.setUint32(at + 4, data.length % 2 ** 32, true)
  return out
}

/** A gzip tar archive of the entries. */
export function tarGzip(entries: readonly TarEntry[]): Uint8Array {
  return storedGzip(tar(entries))
}

/** The text of a header field, up to its first zero byte. */
function field(header: Uint8Array, at: number, width: number): string {
  const bytes = header.subarray(at, at + width)
  const end = bytes.indexOf(0)
  return decoder.decode(end < 0 ? bytes : bytes.subarray(0, end))
}

function readOctal(header: Uint8Array, at: number, width: number): number {
  const value = field(header, at, width)
  if (!/^[0-7]{1,11}$/.test(value)) throw new Failure('The archive has a header with a wrong number.')
  return Number.parseInt(value, 8)
}

/**
 * Reads an archive that `tarGzip` wrote. Anything that `tarGzip` does not write is refused: compressed gzip
 * data, another order, another header, a link, a folder entry or bytes after the end.
 */
export function untarGzip(bytes: Uint8Array): TarEntry[] {
  const gzipHeader = [0x1f, 0x8b, 8, 0, 0, 0, 0, 0]
  if (bytes.length < 18 || gzipHeader.some((byte, at) => bytes[at] !== byte) || bytes[9] !== 255)
    throw new Failure('The file is not an archive of this tool: its gzip header is wrong.')
  let raw: Uint8Array
  try {
    raw = new Uint8Array(gunzipSync(bytes, { maxOutputLength: MAX_UNPACKED }))
  } catch (error) {
    throw new Failure(`The archive cannot be unpacked: ${reason(error)}`)
  }
  // The writer stores the data in blocks with no compression.
  if (!sameBytes(storedGzip(raw), bytes))
    throw new Failure('The archive holds gzip data that this tool does not write.')
  const entries: TarEntry[] = []
  let at = 0
  for (;;) {
    if (at + BLOCK > raw.length) throw new Failure('The archive ends in the middle of an entry.')
    const head = raw.subarray(at, at + BLOCK)
    if (head.every((byte) => byte === 0)) break
    let path: string
    try {
      const name = field(head, 0, NAME)
      const prefix = field(head, 345, PREFIX)
      path = prefix ? prefix + '/' + name : name
    } catch {
      throw new Failure('The archive has a path that is not UTF-8.')
    }
    const mode = readOctal(head, 100, 8)
    if (mode !== 0o644 && mode !== 0o755) throw new Failure(`The mode of ${path} in the archive is not 644 or 755.`)
    const size = readOctal(head, 124, 12)
    const start = at + BLOCK
    if (start + size > raw.length) throw new Failure(`The archive ends inside ${path}.`)
    entries.push({ path, data: raw.slice(start, start + size), mode })
    at = start + Math.ceil(size / BLOCK) * BLOCK
  }
  // The writer must give exactly these bytes again. This refuses every header field, order or end that differs.
  if (!sameBytes(tar(entries), raw)) throw new Failure('The archive holds data that this tool does not write.')
  return entries
}
