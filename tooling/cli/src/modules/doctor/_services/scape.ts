import { lstatSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { inventoryDirectory, readContent } from '../../../deps.ts'
import { reason } from '../../shared/_domain/failure.ts'
import { findScape, readHeader, readProjectFile } from '../../scape/_repo/folder.ts'
import type { Read, ScapeFacts } from '../_domain/checks.ts'

const isDir = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true

/**
 * The root of the Scape to check. With a folder argument, a folder with no Scape is a fault. With no folder
 * argument and no Scape around the current folder, there is nothing to check.
 */
export function locateScape(cwd: string, folder?: string): Read<string> | undefined {
  if (folder === undefined) {
    try {
      return { value: findScape(cwd) }
    } catch {
      return undefined
    }
  }
  const path = resolve(cwd, folder)
  if (!isDir(path)) return { fault: `There is no folder at ${path}. Give the folder of a Scape.` }
  try {
    return { value: findScape(path) }
  } catch (error) {
    return { fault: reason(error) }
  }
}

/** True when the folder or a folder above it holds `.git`: a folder, or a file of a linked worktree. */
function inGit(root: string): boolean {
  for (let folder = root; ; folder = dirname(folder)) {
    if (lstatSync(join(folder, '.git'), { throwIfNoEntry: false })) return true
    if (dirname(folder) === folder) return false
  }
}

function attempt<T>(read: () => T): Read<T> {
  try {
    return { value: read() }
  } catch (error) {
    return { fault: reason(error) }
  }
}

/** Reads the facts of a Scape folder. It changes nothing. */
export function readScapeFacts(root: string): ScapeFacts {
  return {
    root,
    header: attempt(() => readHeader(root)),
    content: attempt(() => {
      const { texts, assets } = readContent(join(root, 'content'))
      return { texts: { ...texts }, assets }
    }),
    plugins: isDir(join(root, 'plugins')),
    leftOut: attempt(() => {
      const inventory = inventoryDirectory(root)
      return [...inventory.unplayable, ...inventory.program, ...inventory.author].toSorted()
    }),
    project: attempt(() => readProjectFile(root)),
    git: inGit(root),
  }
}
