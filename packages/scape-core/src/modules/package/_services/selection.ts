import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { contentPath } from '../../scape/_services/content.ts'
import { fileRole, MAX_BYTES } from '../_domain/package.ts'

/** Accept exact file names only, relative to the selected checkout. */
export function readSelection(root: string, list: unknown) {
  if (!Array.isArray(list) || !list.length || list.length > 8192) throw Error('Supply a JSON list of file paths.')
  const files = new Map<string, Uint8Array<ArrayBuffer>>()
  let total = 0
  for (const path of list) {
    if (typeof path !== 'string' || files.has(path)) throw Error('Invalid or repeated path.')
    fileRole(path)
    const file = contentPath(root, path)
    if (!file) throw Error('Invalid path or symbolic link: ' + path)
    const stat = lstatSync(file)
    total += stat.size
    if (!stat.isFile() || total > MAX_BYTES) throw Error('Invalid file or size: ' + path)
    // O_NONBLOCK: a FIFO put at the path after the lstat opens at once, and the fstat refuses it (an open of a
    // FIFO without it waits for a writer for ever). O_NOFOLLOW refuses a link put there after the lstat.
    let fd: number
    try {
      fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    } catch {
      throw Error('Invalid file or size: ' + path)
    }
    try {
      const info = fstatSync(fd)
      if (!info.isFile() || info.size !== stat.size) throw Error('Invalid file or size: ' + path)
      const bytes = readFileSync(fd)
      if (bytes.byteLength !== stat.size) throw Error('Invalid file or size: ' + path)
      files.set(path, bytes)
    } finally {
      closeSync(fd)
    }
  }
  return files
}
