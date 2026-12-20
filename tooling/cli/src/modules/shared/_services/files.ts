import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { own, type Bytes } from '../_domain/bytes.ts'
import { Failure } from '../_domain/failure.ts'

/** Makes a private folder: only the person can read it. */
export function privateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 })
}

/**
 * Reads a file that is at most `limit` bytes. A link or a folder in its place is refused. The file is opened
 * once with no follow of a link, checked, and read from that open file with a limit: a program that puts a link
 * or an endless file at the path between a check and the read gets nothing more.
 */
export function readLimited(path: string, limit: number, what: string): Bytes {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) throw new Failure(`There is no ${what} at ${path}.`)
  if (!stat.isFile()) throw new Failure(`The ${what} at ${path} is not a plain file.`)
  if (stat.size > limit) throw new Failure(`The ${what} at ${path} is too large.`)
  let fd: number
  try {
    // O_NONBLOCK: an open of a FIFO returns at once, and the check below refuses it.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') throw new Failure(`There is no ${what} at ${path}.`)
    if (code === 'ELOOP') throw new Failure(`The ${what} at ${path} is not a plain file.`)
    throw error
  }
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) throw new Failure(`The ${what} at ${path} is not a plain file.`)
    if (info.size > limit) throw new Failure(`The ${what} at ${path} is too large.`)
    // One buffer for the size that the open file has, and small steps when the file grows during the read.
    const chunks: Buffer[] = []
    let length = 0
    while (length <= limit) {
      const chunk = Buffer.alloc(Math.min(limit + 1 - length, chunks.length ? 64 * 1024 : info.size + 1))
      const count = readSync(fd, chunk, 0, chunk.length, length)
      if (count === 0) break
      chunks.push(chunk.subarray(0, count))
      length += count
    }
    if (length > limit) throw new Failure(`The ${what} at ${path} is too large.`)
    return own(Buffer.concat(chunks, length))
  } finally {
    closeSync(fd)
  }
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** Reads a text file. A file that is not UTF-8 text is refused with a plain message. */
export function readText(path: string, limit: number, what: string): string {
  const bytes = readLimited(path, limit, what)
  try {
    return UTF8.decode(bytes)
  } catch {
    throw new Failure(`The ${what} at ${path} is not a text file.`)
  }
}

/**
 * The JSON value of a text. The message of `JSON.parse` holds an excerpt of the text: a file or an answer of
 * another person must not write on the terminal. So the refusal is a plain text that names `what` only.
 */
export function parseJson(content: string, what: string): unknown {
  try {
    return JSON.parse(content)
  } catch {
    throw new Failure(`The ${what} is not valid JSON.`)
  }
}

export function readJson(path: string, limit: number, what: string): unknown {
  return parseJson(readText(path, limit, what), `${what} at ${path}`)
}

/** Writes a new file. An existing file stays as it is: the tools never overwrite a result. */
export function writeNew(path: string, data: Uint8Array | string, mode = 0o644): void {
  try {
    writeFileSync(path, data, { flag: 'wx', mode })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new Failure(`${path} is there already. Choose a new name or move the old file.`)
    throw error
  }
}

/** Replaces a file in one step, so a stop in the middle never leaves half a file. */
export function writeWhole(path: string, data: Uint8Array | string, mode = 0o600): void {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const part = join(dir, '.' + randomBytes(8).toString('hex') + '.part')
  try {
    writeFileSync(part, data, { flag: 'wx', mode })
    chmodSync(part, mode)
    renameSync(part, path)
  } catch (error) {
    rmSync(part, { force: true })
    throw error
  }
}

export function jsonText(value: unknown): string {
  return JSON.stringify(value, null, 2) + '\n'
}
