import { existsSync, lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Logger, Plugin } from 'vite'
import { ROOT } from '../../../deps.ts'
import { plain } from '../../shared/_domain/plain.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'
import { PLAYER_PAGES, isPlayerFile } from '../_domain/layout.ts'
import { firstLine } from './logger.ts'
import { loadVite } from './vite.ts'

const ONLY_CHECKOUT = 'Only a checkout of the project can build the player.'

/**
 * Builds the pages of the player (control window, TV window, remote) into `outDir` with Vite. Only a checkout
 * of the project can do this: an installed tool carries the built pages.
 */
export async function buildPlayer(outDir: string): Promise<void> {
  await buildPages(outDir)
}

export type PageOptions = {
  /** Keeps the messages of Vite. Without one, Vite prints its warnings. */
  logger?: Logger
  /**
   * Builds only what the download can carry: the three pages and their assets, made from tracked source. The
   * config of the player can name a public folder and more pages. A Scape checkout keeps unpublished files
   * there, so the download build uses neither. Each file that the build writes is then checked.
   */
  forDownload?: boolean
  /** The folder of the player. The default is apps/player of this checkout. */
  player?: string
}

/** The same work as `buildPlayer`, with options. */
export async function buildPages(outDir: string, options: PageOptions = {}): Promise<void> {
  const { logger, forDownload = false, player = join(ROOT, 'apps', 'player') } = options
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
      ...(forDownload ? { publicDir: false as const, plugins: [onlyPages(player)] } : {}),
      build: { outDir, emptyOutDir: true, ...(forDownload ? { copyPublicDir: false } : {}) },
    })
  } catch (error) {
    throw new Failure(`The player cannot be built: ${firstLine(reason(error))}`)
  }
  for (const page of PLAYER_PAGES)
    if (lstatSync(join(outDir, page), { throwIfNoEntry: false })?.isFile() !== true)
      throw new Failure(`The build of the player has no ${page}. Check the input pages in apps/player/vite.config.ts.`)
  if (forDownload) checkDownloadFiles(outDir)
}

/**
 * A plugin that sets the input pages to the three pages and turns off the public folder. The options of the
 * build join the arrays of the config file, so only a change of the config after the merge can replace them.
 */
function onlyPages(player: string): Plugin {
  return {
    name: 'xpscapes-download-pages',
    enforce: 'post',
    config(config) {
      config.publicDir = false
      config.build = {
        ...config.build,
        copyPublicDir: false,
        rolldownOptions: { ...config.build?.rolldownOptions, input: PLAYER_PAGES.map((page) => join(player, page)) },
      }
    },
  }
}

/** Refuses a build that holds a file other than a page or a built asset, or a link or another special file. */
function checkDownloadFiles(outDir: string): void {
  for (const path of readdirSync(outDir, { recursive: true, encoding: 'utf8' }).toSorted()) {
    const stat = lstatSync(join(outDir, path))
    if (stat.isDirectory() && path === 'assets') continue
    if (!stat.isFile() || !isPlayerFile(path))
      throw new Failure(
        `The build of the player wrote ${plain(path)}. The download carries only the pages and their assets.`,
      )
  }
}
