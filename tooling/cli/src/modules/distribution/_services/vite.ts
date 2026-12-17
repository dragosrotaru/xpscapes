import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Logger } from 'vite'

type Vite = typeof import('vite')

/**
 * Loads Vite from the `node_modules` of a folder of the project. Nothing when the folder has no Vite: an installed
 * tool has none. The name of the module is a value that only the running program knows, so the bundler leaves
 * this import as it is and the bundle of the tool does not carry Vite.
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

/** A logger for Vite that keeps its warnings and errors, so that the caller decides what the person sees. */
export function keepingLogger(): Logger & { lines: string[] } {
  const lines: string[] = []
  const logged = new WeakSet<object>()
  const logger: Logger & { lines: string[] } = {
    lines,
    hasWarned: false,
    info: () => undefined,
    warn(message) {
      logger.hasWarned = true
      lines.push(message)
    },
    warnOnce(message) {
      if (!lines.includes(message)) logger.warn(message)
    },
    error(message, options) {
      if (options?.error) logged.add(options.error)
      lines.push(message)
    },
    clearScreen: () => undefined,
    hasErrorLogged: (error) => logged.has(error),
  }
  return logger
}

/** The first line of a message from Vite. Its later lines show source code. */
export const firstLine = (message: string) => message.trim().split('\n')[0]!.trim()
