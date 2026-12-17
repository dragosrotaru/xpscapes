import { randomBytes } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { own, type Bytes } from '../_domain/bytes.ts'
import { Failure, reason } from '../_domain/failure.ts'
import { plain } from '../_domain/plain.ts'

/** Makes a private folder: only the person can read it. */
export function privateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 })
}

/** Reads a file that is at most `limit` bytes. A link or a folder in its place is refused. */
export function readLimited(path: string, limit: number, what: string): Bytes {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) throw new Failure(`There is no ${what} at ${path}.`)
  if (!stat.isFile()) throw new Failure(`The ${what} at ${path} is not a plain file.`)
  if (stat.size > limit) throw new Failure(`The ${what} at ${path} is too large.`)
  return own(readFileSync(path))
}

/** Reads a text file. A file that is not UTF-8 text is refused with a plain message. */
export function readText(path: string, limit: number, what: string): string {
  const bytes = readLimited(path, limit, what)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new Failure(`The ${what} at ${path} is not a text file.`)
  }
}

export function readJson(path: string, limit: number, what: string): unknown {
  const content = readText(path, limit, what)
  try {
    return JSON.parse(content)
  } catch (error) {
    // The message of the parser quotes the file. A file of another person must not write on the terminal.
    throw new Failure(`The ${what} at ${path} is not JSON: ${plain(reason(error), 120)}`)
  }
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
