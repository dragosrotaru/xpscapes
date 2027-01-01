import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { Env } from '../../shared/_domain/env.ts'
import { Failure } from '../../shared/_domain/failure.ts'
import { formatNodeUrl, type NodeStartOptions } from '../_domain/options.ts'

const STARTUP_TIMEOUT_MS = 15_000
const LISTENING_RE = /listening on (https?:\/\/[^\s]+)/
const EXPECTED_NODE_PKG = '@xpscapes/node'

export type StartedLocalNode = {
  readonly url: string
  readonly healthUrl: string
  readonly host: string
  readonly port: number
  readonly dataDir: string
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

function searchUpwardsForNode(startDir: string): string | undefined {
  let current = resolve(startDir)
  for (let depth = 0; depth < 10; depth++) {
    const appDir = join(current, 'apps', 'node')
    const candidate = join(appDir, 'src', 'server.ts')
    if (existsSync(candidate) && hasMatchingPackageManifest(appDir, EXPECTED_NODE_PKG)) {
      return candidate
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return undefined
}

/**
 * Finds `apps/node/src/server.ts`, preferring this CLI's own checkout (`moduleDir`) before
 * falling back to `cwd`, and requiring a matching `@xpscapes/node` package manifest.
 */
export function findNodeServer(cwd: string, moduleDir = import.meta.dirname): string | undefined {
  return searchUpwardsForNode(moduleDir) ?? searchUpwardsForNode(cwd)
}

/** Spawns a local XP Scapes node process and waits for a complete newline-terminated ready line. */
export async function launchLocalNode(
  options: NodeStartOptions,
  env: Env,
  serverOverride?: string,
): Promise<StartedLocalNode> {
  const serverPath = serverOverride ?? findNodeServer(env.cwd)
  if (!serverPath) {
    throw new Failure(
      'Could not find apps/node/src/server.ts (@xpscapes/node) in this workspace. Run xpscapes node start inside an XP Scapes repository checkout.',
    )
  }

  const childEnv: NodeJS.ProcessEnv = {
    ...env.vars,
    XPS_NODE_HOST: options.host,
    XPS_NODE_PORT: String(options.port),
    XPS_NODE_DATA: options.dataDir,
  }

  const child = spawn(process.execPath, [serverPath], {
    cwd: env.cwd,
    env: childEnv,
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

  const startedUrl = await new Promise<string>((resolveUrl, rejectStart) => {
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
      finish(new Failure(`Timed out waiting for the local node to start after ${STARTUP_TIMEOUT_MS / 1000}s.`))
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
        const match = LISTENING_RE.exec(completeLine)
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
      finish(new Failure(`Could not start the local node: ${error.message}`))
    })

    child.once('exit', (code, signal) => {
      const detail = stderrBuf.trim() || stdoutAll.trim()
      finish(
        new Failure(
          `The local node stopped before becoming ready (exit ${code ?? signal ?? 'unknown'})${detail ? `: ${detail}` : '.'}`,
        ),
      )
    })
  })

  const parsedPort = (() => {
    try {
      const u = new URL(startedUrl)
      return u.port ? Number(u.port) : options.port
    } catch {
      return options.port
    }
  })()

  const url = startedUrl || formatNodeUrl(options.host, parsedPort)
  return {
    url,
    healthUrl: `${url}/api/v1/health`,
    host: options.host,
    port: parsedPort,
    dataDir: options.dataDir,
    stop,
    exited,
  }
}
