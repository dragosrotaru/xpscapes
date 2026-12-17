import { lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { contentPath, fileRole } from '../../../deps.ts'
import { sameBytes } from '../../shared/_domain/bytes.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'
import { readLimited, writeWhole } from '../../shared/_services/files.ts'

/** The writes of a borrow in `content/` of the receiving Scape. */

export type Plan = {
  /** Each file to write: the package path, the full path and the bytes. */
  writes: { path: string; target: string; bytes: Uint8Array }[]
  /** Each old file with the name of a borrowed file and another extension. Only --replace removes it. */
  removals: { path: string; target: string }[]
}

/** The name of a content file: its path in `content/` with no extension. */
export function contentName(path: string): string {
  return path.slice('content/'.length, path.lastIndexOf('.'))
}

function target(root: string, path: string): string {
  let role: string
  try {
    role = fileRole(path)
  } catch (error) {
    throw new Failure(`The source gives the path ${path}, which is not allowed: ${reason(error)}`)
  }
  if (role !== 'entry' && role !== 'media')
    throw new Failure(`The source gives ${path}, which is not an entry or a media file. Check the source.`)
  const full = contentPath(root, path)
  if (full === undefined)
    throw new Failure(`${path} passes through a link in this Scape. Replace the link with a plain folder or file.`)
  return full
}

/**
 * Refuses a write onto a file or into a folder that the package does not hold under this exact name. A disk that
 * ignores letter case (the default on macOS) finds `content/Notes.pal` at `content/notes.pal`. The player never
 * reads `Notes`, and a write there replaces the file of the person.
 */
function checkFree(root: string, path: string, hostPaths: readonly string[]): void {
  const parts = path.split('/')
  let folder = root
  for (const [index, part] of parts.entries()) {
    const here = join(folder, part)
    if (!lstatSync(here, { throwIfNoEntry: false })) return
    const names = readdirSync(folder)
    if (!names.includes(part)) {
      const other = names.find((name) => name.toLowerCase() === part.toLowerCase()) ?? part
      const shown = plain([...parts.slice(0, index), other].join('/'))
      throw new Failure(`${shown} is in the way of ${path}. Rename or move it.`)
    }
    folder = here
  }
  if (!hostPaths.includes(path))
    throw new Failure(`${path} is there, but it is not a file of this Scape. Rename or move it.`)
}

/**
 * Checks each path before the first write. `hostPaths` are the package paths of the receiving folder, so an
 * old file with the same name and another extension is found.
 */
export function planWrites(root: string, files: ReadonlyMap<string, Uint8Array>, hostPaths: readonly string[]): Plan {
  const writes: Plan['writes'] = []
  const removals: Plan['removals'] = []
  for (const [path, bytes] of files) {
    writes.push({ path, target: target(root, path), bytes })
    checkFree(root, path, hostPaths)
    const name = contentName(path)
    for (const old of hostPaths)
      if (old.startsWith('content/') && old !== path && contentName(old) === name)
        removals.push({ path: old, target: target(root, old) })
  }
  return { writes, removals }
}

/** True when the file holds these exact bytes. */
function holds(path: string, bytes: Uint8Array): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  return (
    stat?.isFile() === true && stat.size === bytes.byteLength && sameBytes(readLimited(path, stat.size, 'file'), bytes)
  )
}

/** Removes the old files and writes the new ones. A file that holds the same bytes stays as it is. */
export function applyWrites(plan: Plan): { written: string[]; removed: string[] } {
  const written: string[] = []
  const removed: string[] = []
  for (const item of plan.removals) {
    rmSync(item.target, { force: true })
    removed.push(item.path)
  }
  for (const item of plan.writes) {
    if (holds(item.target, item.bytes)) continue
    // Make the folders here: writeWhole makes a missing folder private, and content must stay readable.
    mkdirSync(dirname(item.target), { recursive: true })
    writeWhole(item.target, item.bytes, 0o644)
    written.push(item.path)
  }
  return { written, removed }
}
