import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

type Vite = typeof import('vite')

/**
 * Loads Vite from the `node_modules` of a folder of the project. Nothing when the folder has no Vite: an installed
 * tool has none. The bundle of the tool holds [[no-vite.ts]] in place of this file: see [[bundle.ts]].
 */
export async function loadVite(folder: string): Promise<Vite | undefined> {
  // Node also looks in the folders above and in global folders. Only the Vite of this project is right.
  if (!existsSync(join(folder, 'node_modules', 'vite', 'package.json'))) return undefined
  try {
    const file = createRequire(join(folder, 'package.json')).resolve('vite')
    const url = pathToFileURL(file).href
    return (await import(url)) as Vite
  } catch {
    return undefined
  }
}
