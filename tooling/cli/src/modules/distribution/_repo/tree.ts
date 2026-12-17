import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Bytes } from '../../shared/_domain/bytes.ts'
import { Failure } from '../../shared/_domain/failure.ts'
import { readLimited } from '../../shared/_services/files.ts'

/** The largest file of the built player that the download carries. */
const MAX_FILE = 64 * 1024 * 1024
/** The most files of the built player. */
const MAX_FILES = 10_000

/**
 * Every plain file in a folder and its subfolders, as paths with "/" from the folder. A link or another special
 * file is refused, so the walk never leaves the folder.
 */
export function readTree(root: string): { path: string; data: Bytes }[] {
  const out: { path: string; data: Bytes }[] = []
  const walk = (dir: string, prefix: string) => {
    for (const name of readdirSync(dir).toSorted()) {
      const path = join(dir, name)
      const stat = lstatSync(path)
      if (stat.isDirectory()) walk(path, prefix + name + '/')
      else if (stat.isFile()) {
        if (out.length >= MAX_FILES) throw new Failure(`${root} holds more than ${MAX_FILES} files.`)
        out.push({ path: prefix + name, data: readLimited(path, MAX_FILE, 'file of the player') })
      } else throw new Failure(`${path} is not a plain file or a folder. The download carries only plain files.`)
    }
  }
  walk(root, '')
  return out
}
