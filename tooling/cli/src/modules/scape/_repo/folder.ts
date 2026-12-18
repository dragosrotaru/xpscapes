import { existsSync, lstatSync, readdirSync, statSync, type Dirent } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { NAME, isPackedPath, readContent, readScape, readSelection, type Header } from '../../../deps.ts'
import type { Bytes } from '../../shared/_domain/bytes.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'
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
  // An open of a FIFO for a read waits for a writer: a stat (no open) comes before the read. It follows a link,
  // as the read does.
  const stat = statSync(join(root, 'scape.pal'), { throwIfNoEntry: false })
  if (stat && (stat.isFIFO() || stat.isSocket() || stat.isBlockDevice() || stat.isCharacterDevice()))
    throw new Failure('Check scape.pal: it is not a plain file.')
  try {
    return readScape(root)
  } catch (error) {
    throw new Failure(`Check scape.pal: ${reason(error)}`)
  }
}

/** The kind of a FIFO, a socket or a device, from its folder entry (no open), or undefined for other kinds. */
function specialKind(item: Dirent): string | undefined {
  if (item.isFIFO()) return 'a FIFO'
  if (item.isSocket()) return 'a socket'
  if (item.isBlockDevice() || item.isCharacterDevice()) return 'a device'
  return undefined
}

/**
 * Refuses a FIFO, a socket and a device in the folders that a package reads: `content/` and its folders that the
 * player reads, and `statements/`. The kind comes from the folder entry (an lstat), so the tool never opens such a
 * file: an open of a FIFO for a read waits for a writer for ever. A link is not followed here.
 */
function refuseSpecial(root: string): void {
  const walk = (folder: string, deep: boolean) => {
    if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return
    for (const item of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, item.name)
      const kind = specialKind(item)
      if (kind !== undefined) {
        const shown = plain(relative(root, path).split(sep).join('/'))
        throw new Failure(
          `${shown} is ${kind}. A package holds only plain files, and the tool does not open such a file. ` +
            'Remove it or move it out of the Scape, then run the command again.',
        )
      }
      // The same folders as the walk of the player (readContent): a folder with a name of an entry.
      if (deep && item.isDirectory() && NAME.test(item.name)) walk(path, true)
    }
  }
  walk(join(root, 'content'), true)
  walk(join(root, 'statements'), false)
}

/**
 * The files of a package of this folder, as sorted paths from its root: `scape.pal`, each entry and media file
 * that the player reads in `content/`, and each public record in `statements/`. Nothing else travels: no
 * notes, no project file, no programs. A FIFO, a socket or a device in `content/` or `statements/` is refused.
 * The names are those of `isPackedPath` (the walk of `content/` uses it too): the dirty check of `sign` uses the
 * same predicate to find a file of the commit that the package lacks.
 */
export function selectionPaths(root: string): string[] {
  refuseSpecial(root)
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
      if (item.isFile() && isPackedPath('statements/' + item.name)) paths.push('statements/' + item.name)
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
