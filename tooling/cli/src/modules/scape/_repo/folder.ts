import { existsSync, lstatSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { readContent, readScape, readSelection, type Header } from '../../../deps.ts'
import type { Bytes } from '../../shared/_domain/bytes.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'
import { jsonText, readJson, writeWhole } from '../../shared/_services/files.ts'
import { PROJECT_FILE, readProject, type Project } from '../_schemas/project.ts'

/** A Scape folder: `scape.pal` with the title, and the entries and media in `content/`. */

const isFile = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isFile() === true
const isDir = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true

export function isScape(folder: string): boolean {
  return isFile(join(folder, 'scape.pal')) && isDir(join(folder, 'content'))
}

/** The Scape that holds `start`: the folder itself, or the nearest folder above it. */
export function findScape(start: string): string {
  let folder = resolve(start)
  for (;;) {
    if (isScape(folder)) return folder
    const parent = dirname(folder)
    if (parent === folder)
      throw new Failure(
        'No Scape here. Run this command in a folder with scape.pal and content/, or make one with xpscapes new.',
      )
    folder = parent
  }
}

/** The title, the language and the capabilities of the Scape. */
export function readHeader(root: string): Header {
  try {
    return readScape(root)
  } catch (error) {
    throw new Failure(`Check scape.pal: ${reason(error)}`)
  }
}

const STATEMENT_FILE = /^[a-z0-9_-]+\.(cbor|stmt|json)$/

/**
 * The files of a package of this folder, as sorted paths from its root: `scape.pal`, each entry and media file
 * that the player reads in `content/`, and each public record in `statements/`. Nothing else travels: no
 * notes, no project file, no programs.
 */
export function selectionPaths(root: string): string[] {
  let files: Map<string, string>
  try {
    files = readContent(join(root, 'content')).files
  } catch (error) {
    throw new Failure(`Check content/: ${reason(error)}`)
  }
  const paths = ['scape.pal', ...[...files.values()].map((path) => relative(root, path).split(sep).join('/'))]
  const statements = join(root, 'statements')
  if (isDir(statements))
    for (const item of readdirSync(statements, { withFileTypes: true }))
      if (item.isFile() && STATEMENT_FILE.test(item.name)) paths.push('statements/' + item.name)
  return paths.toSorted()
}

/** Reads the files of a selection. A link, a wrong name or a file that is too large is refused. */
export function readFiles(root: string, paths: readonly string[]): Map<string, Bytes> {
  try {
    return readSelection(root, [...paths])
  } catch (error) {
    throw new Failure(`The files cannot be packed: ${reason(error)}`)
  }
}

export function readProjectFile(root: string): Project | undefined {
  const path = join(root, PROJECT_FILE)
  if (!existsSync(path)) return undefined
  try {
    return readProject(readJson(path, 256 * 1024, 'project file'))
  } catch (error) {
    if (error instanceof Failure) throw error
    throw new Failure(`Check ${PROJECT_FILE}: ${reason(error)}`)
  }
}

export function writeProjectFile(root: string, project: Project): void {
  writeWhole(join(root, PROJECT_FILE), jsonText(readProject(project)), 0o644)
}
