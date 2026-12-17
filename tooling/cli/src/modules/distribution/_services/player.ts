import { existsSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import type { Logger } from 'vite'
import { ROOT } from '../../../deps.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'
import { PLAYER_PAGES } from '../_domain/layout.ts'
import { firstLine, loadVite } from './vite.ts'

const ONLY_CHECKOUT = 'Only a checkout of the project can build the player.'

/**
 * Builds the pages of the player (control window, TV window, remote) into `outDir` with Vite. Only a checkout
 * of the project can do this: an installed tool carries the built pages.
 */
export async function buildPlayer(outDir: string): Promise<void> {
  await buildPages(outDir)
}

/** The same work as `buildPlayer`. A `logger` keeps the messages of Vite; without one, Vite prints its warnings. */
export async function buildPages(outDir: string, logger?: Logger): Promise<void> {
  const player = join(ROOT, 'apps', 'player')
  const configFile = join(player, 'vite.config.ts')
  if (!existsSync(configFile)) throw new Failure(ONLY_CHECKOUT)
  const vite = await loadVite(player)
  if (!vite) throw new Failure(ONLY_CHECKOUT)
  try {
    await vite.build({
      root: player,
      configFile,
      logLevel: 'warn',
      ...(logger ? { customLogger: logger } : {}),
      build: { outDir, emptyOutDir: true },
    })
  } catch (error) {
    throw new Failure(`The player cannot be built: ${firstLine(reason(error))}`)
  }
  for (const page of PLAYER_PAGES)
    if (lstatSync(join(outDir, page), { throwIfNoEntry: false })?.isFile() !== true)
      throw new Failure(`The build of the player has no ${page}. Check the input pages in apps/player/vite.config.ts.`)
}
