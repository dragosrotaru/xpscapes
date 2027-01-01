import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { wholeNumber } from '../../shared/args.ts'

export const DEFAULT_APP_HOST = '127.0.0.1'
export const DEFAULT_APP_PORT = 4190

export type AppStartOptions = {
  readonly host: string
  readonly port: number
  readonly open: boolean
}

/** Validates `--port` for `xpscapes app` in range 0..65535. Defaults to 4190. */
export function validateAppPort(raw: string | undefined): number {
  return wholeNumber(raw, 'port', 0, 65535) ?? DEFAULT_APP_PORT
}

function searchUpwards(startDir: string, relativeTarget: string): string | undefined {
  let current = resolve(startDir)
  for (let depth = 0; depth < 10; depth++) {
    const candidate = join(current, relativeTarget)
    if (existsSync(candidate)) return candidate
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return undefined
}

/** Finds `apps/desktop/src/server.ts` from the current workspace or repository checkout. */
export function findDesktopServer(cwd: string, moduleDir = import.meta.dirname): string | undefined {
  return (
    searchUpwards(cwd, join('apps', 'desktop', 'src', 'server.ts')) ??
    searchUpwards(moduleDir, join('apps', 'desktop', 'src', 'server.ts'))
  )
}
