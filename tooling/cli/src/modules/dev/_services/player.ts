import { lstatSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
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

function locate(vars: Readonly<Record<string, string | undefined>>): Found | undefined {
  const chosen = vars.XPSCAPES_PLAYER
  if (chosen !== undefined) {
    if (!isAbsolute(chosen) || !hasPages(chosen))
      throw new Failure('XPSCAPES_PLAYER must be the full path of a folder with index.html. Correct it or remove it.')
    return { folder: chosen, checkout: false }
  }
  // The installed tool: bin/xpscapes.mjs beside player/. In the bundle this folder is bin/.
  const installed = join(import.meta.dirname, '..', 'player')
  if (hasPages(installed)) return { folder: installed, checkout: false }
  // A checkout of the project builds the pages on demand, into the dist folder of the tool.
  if (lstatSync(join(ROOT, 'apps', 'player', 'vite.config.ts'), { throwIfNoEntry: false })?.isFile())
    return { folder: join(ROOT, 'tooling', 'cli', 'dist', 'player'), checkout: true }
  return undefined
}

/** The folder of the player pages, or nothing when this install has no player. */
export function findPlayer(vars: Readonly<Record<string, string | undefined>>): string | undefined {
  return locate(vars)?.folder
}

/** The folder of the player pages. A checkout builds them when they are missing or when `rebuild` is true. */
export async function ensurePlayer(
  vars: Readonly<Record<string, string | undefined>>,
  io: Io,
  rebuild: boolean,
): Promise<string> {
  const found = locate(vars)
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
