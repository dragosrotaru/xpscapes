import { lstatSync } from 'node:fs'
import { dirname, isAbsolute, join, sep } from 'node:path'
import { ROOT } from '../../../deps.ts'
import { buildPlayer } from '../../distribution/_services/player.ts'
import { Failure } from '../../shared/_domain/failure.ts'
import type { Io } from '../../shared/_services/io.ts'

/**
 * The built pages of the player: the control window, the TV window, the remote and their assets. The pages
 * fetch the Scape from /live at run time, so one built copy plays each Scape.
 */

type Found = { folder: string; checkout: boolean }

const hasPages = (folder: string) => lstatSync(join(folder, 'index.html'), { throwIfNoEntry: false })?.isFile() === true

/** The end of the path of this source file. The bundle runs as bin/xpscapes.mjs and never ends so. */
const SOURCE = sep + join('modules', 'dev', '_services', 'player.ts')

/**
 * `file` is the running file. Only this source file in a checkout looks for the checkout. An installed tool never
 * looks above its install folder: another person may write there.
 */
function locate(vars: Readonly<Record<string, string | undefined>>, file: string): Found | undefined {
  const chosen = vars.XPSCAPES_PLAYER
  if (chosen !== undefined) {
    if (!isAbsolute(chosen) || !hasPages(chosen))
      throw new Failure('XPSCAPES_PLAYER must be the full path of a folder with index.html. Correct it or remove it.')
    return { folder: chosen, checkout: false }
  }
  // The installed tool: bin/xpscapes.mjs beside player/. In the bundle this folder is bin/.
  const installed = join(dirname(file), '..', 'player')
  if (hasPages(installed)) return { folder: installed, checkout: false }
  if (!file.endsWith(SOURCE)) return undefined
  // A checkout of the project builds the pages on demand, into the dist folder of the tool.
  if (lstatSync(join(ROOT, 'apps', 'player', 'vite.config.ts'), { throwIfNoEntry: false })?.isFile())
    return { folder: join(ROOT, 'tooling', 'cli', 'dist', 'player'), checkout: true }
  return undefined
}

/** The folder of the player pages, or nothing when this install has no player. */
export function findPlayer(
  vars: Readonly<Record<string, string | undefined>>,
  file = import.meta.filename,
): string | undefined {
  return locate(vars, file)?.folder
}

/** The folder of the player pages. A checkout builds them when they are missing or when `rebuild` is true. */
export async function ensurePlayer(
  vars: Readonly<Record<string, string | undefined>>,
  io: Io,
  rebuild: boolean,
  file = import.meta.filename,
): Promise<string> {
  const found = locate(vars, file)
  if (!found) throw new Failure('The player files are missing from this install. Install the tool again.')
  if (!found.checkout) {
    if (rebuild)
      throw new Failure('Only a checkout of the project can build the player. Run the command without --rebuild.')
    return found.folder
  }
  if (rebuild || !hasPages(found.folder)) {
    io.err(`Building the player pages in ${found.folder}.`)
    await buildPlayer(found.folder)
    if (!hasPages(found.folder))
      throw new Failure(`The build wrote no index.html in ${found.folder}. Run the command again with --rebuild.`)
  }
  return found.folder
}
