import { lstatSync, readFileSync } from 'node:fs'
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
    files.set(path, readFileSync(file))
  }
  return files
}
