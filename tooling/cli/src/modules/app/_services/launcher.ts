import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { Env } from '../../shared/_domain/env.ts'
import { Failure } from '../../shared/_domain/failure.ts'
import type { AppStartOptions } from '../_domain/options.ts'

const STARTUP_TIMEOUT_MS = 15_000
const URL_RE = /(http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):[0-9]+)/
const EXPECTED_DESKTOP_PKG = '@xpscapes/desktop'

export type StartedApp = {
  readonly url: string
  readonly host: string
  readonly port: number
  readonly serverPath: string
  readonly stop: () => Promise<void>
  readonly exited: Promise<number | null>
}

function hasMatchingPackageManifest(appDir: string, expectedName: string): boolean {
  const pkgPath = join(appDir, 'package.json')
  if (!existsSync(pkgPath)) return false
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as unknown
    return (
      parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      (parsed as { name?: unknown }).name === expectedName
    )
  } catch {
    return false
  }
}

function searchUpwardsForDesktop(startDir: string): string | undefined {
  let current = resolve(startDir)
  for (let depth = 0; depth < 10; depth++) {
    const appDir = join(current, 'apps', 'desktop')
    const candidate = join(appDir, 'src', 'server.ts')
    if (existsSync(candidate) && hasMatchingPackageManifest(appDir, EXPECTED_DESKTOP_PKG)) {
      return candidate
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return undefined
}

/**
 * Finds `apps/desktop/src/server.ts`, preferring this CLI's own checkout (`moduleDir`) before
 * falling back to `cwd`, and requiring a matching `@xpscapes/desktop` package manifest.
 */
export function findDesktopServer(cwd: string, moduleDir = import.meta.dirname): string | undefined {
  return searchUpwardsForDesktop(moduleDir) ?? searchUpwardsForDesktop(cwd)
}

/** Spawns the Unified App server and waits for a complete newline-terminated ready line. */
export async function launchDesktopServer(
  options: AppStartOptions,
  env: Env,
  overrides: { readonly serverPath?: string; readonly moduleDir?: string } = {},
): Promise<StartedApp> {
  const serverPath = overrides.serverPath ?? findDesktopServer(env.cwd, overrides.moduleDir)
  if (!serverPath) {
    throw new Failure(
      'The Unified App server (apps/desktop/src/server.ts) was not found in this workspace. Run `xpscapes app`, `pnpm desktop`, or `pnpm --dir apps/desktop start` from an XP Scapes repository checkout.',
    )
  }

  const { host, port } = options
  const child = spawn(process.execPath, [serverPath], {
    cwd: env.cwd,
    env: {
      ...env.vars,
      HOST: host,
      PORT: String(port),
      XPS_DESKTOP_HOST: host,
      XPS_DESKTOP_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  const exited = new Promise<number | null>((resolveExit) => {
    child.once('exit', (code) => resolveExit(code))
  })

  const stop = async (): Promise<void> => {
    if (child.exitCode !== null || child.killed) return
    child.kill('SIGTERM')
    await Promise.race([
      exited,
      new Promise<void>((done) => {
        const timer = setTimeout(() => {
          if (child.exitCode === null) child.kill('SIGKILL')
          done()
        }, 5000)
        timer.unref()
      }),
    ])
  }

  const fallbackUrl = `http://${host}:${port}`
  const liveUrl = await new Promise<string>((resolveUrl, rejectStart) => {
    let stdoutAll = ''
    let lineBuf = ''
    let stderrBuf = ''
    let settled = false

    const finish = (err: Error | null, url?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) rejectStart(err)
      else resolveUrl(url!)
    }

    const timer = setTimeout(() => {
      void stop()
      finish(new Failure(`Timed out waiting for the Unified App to start after ${STARTUP_TIMEOUT_MS / 1000}s.`))
    }, STARTUP_TIMEOUT_MS)
    timer.unref()

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdoutAll += chunk
      lineBuf += chunk
      let newlineIdx = lineBuf.indexOf('\n')
      while (newlineIdx !== -1) {
        const completeLine = lineBuf.slice(0, newlineIdx).replace(/\r$/, '')
        lineBuf = lineBuf.slice(newlineIdx + 1)
        const match = URL_RE.exec(completeLine)
        if (match) {
          finish(null, match[1]!)
          return
        }
        newlineIdx = lineBuf.indexOf('\n')
      }
    })

    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderrBuf += chunk
    })

    child.once('error', (error) => {
      finish(new Failure(`Could not start the Unified App: ${error.message}`))
    })

    child.once('exit', (code, signal) => {
      const detail = stderrBuf.trim() || stdoutAll.trim()
      finish(
        new Failure(
          `The Unified App stopped before becoming ready (exit ${code ?? signal ?? 'unknown'})${detail ? `: ${detail}` : '.'}`,
        ),
      )
    })
  })

  const resolvedPort = (() => {
    try {
      const u = new URL(liveUrl)
      return u.port ? Number(u.port) : port
    } catch {
      return port
    }
  })()

  return {
    url: liveUrl || fallbackUrl,
    host,
    port: resolvedPort,
    serverPath,
    stop,
    exited,
  }
}
