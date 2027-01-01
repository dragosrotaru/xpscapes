import { spawn } from 'node:child_process'
import { readArgs } from '../shared/args.ts'
import type { Command, Env } from '../shared/_domain/env.ts'
import { EXIT, Failure } from '../shared/_domain/failure.ts'
import { report } from '../shared/_services/io.ts'
import {
  DEFAULT_APP_HOST,
  DEFAULT_APP_PORT,
  findDesktopServer,
  validateAppPort,
  type AppStartOptions,
} from './_domain/options.ts'

const STARTUP_TIMEOUT_MS = 15_000
const URL_RE = /(http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):[0-9]+)/

const USAGE = `xpscapes app [--port <n>] [--open] [--json]

Starts the XP Scapes Unified App (Vault, Studio & Rig Patchbay, and optional Built-in Local Node)
on loopback ${DEFAULT_APP_HOST} and prints its local address. Runs until you press Ctrl-C.

  --port <n>  TCP port from 0 to 65535 (default: ${DEFAULT_APP_PORT}).
  --open      Open the Unified App URL in your default browser once it starts.
  --json      Print one JSON object when the app is ready.`

export type StartedApp = {
  readonly url: string
  readonly host: string
  readonly port: number
  readonly serverPath: string
  readonly stop: () => Promise<void>
  readonly exited: Promise<number | null>
}

function openBrowser(url: string): void {
  const [program, args]: [string, string[]] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '""', url]]
        : ['xdg-open', [url]]
  try {
    const child = spawn(program, args, { detached: true, stdio: 'ignore', windowsVerbatimArguments: true })
    child.on('error', () => {})
    child.unref()
  } catch {
    // The URL is already printed.
  }
}

/** Parses and validates `xpscapes app` flags without spawning a process. */
export function parseAppArgs(
  argv: readonly string[],
  env: Env,
): { readonly options: AppStartOptions; readonly json: boolean } | undefined {
  const args = readArgs(argv, env.io, USAGE, {
    port: { type: 'string' },
    open: { type: 'boolean' },
  })
  if (!args) return undefined
  const port = validateAppPort(args.text('port'))
  return {
    options: { host: DEFAULT_APP_HOST, port, open: args.flag('open') },
    json: args.flag('json'),
  }
}

/** Starts the Unified App server (`apps/desktop/src/server.ts`) if present in the workspace. */
export async function startUnifiedApp(
  argv: readonly string[],
  env: Env,
  serverOverride?: string,
): Promise<StartedApp | undefined> {
  const parsed = parseAppArgs(argv, env)
  if (!parsed) return undefined

  const serverPath = serverOverride ?? findDesktopServer(env.cwd)
  if (!serverPath) {
    throw new Failure(
      'The Unified App server (apps/desktop/src/server.ts) was not found in this workspace. Run `xpscapes app` or `pnpm desktop` from an XP Scapes repository checkout.',
    )
  }

  const { host, port, open } = parsed.options
  const child = spawn(process.execPath, [serverPath], {
    cwd: env.cwd,
    env: {
      ...env.vars,
      HOST: host,
      PORT: String(port),
      XPSCAPES_DESKTOP_HOST: host,
      XPSCAPES_DESKTOP_PORT: String(port),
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
    let stdoutBuf = ''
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
      stdoutBuf += chunk
      const match = URL_RE.exec(stdoutBuf)
      if (match) finish(null, match[1]!)
    })

    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderrBuf += chunk
    })

    child.once('error', (error) => {
      finish(new Failure(`Could not start the Unified App: ${error.message}`))
    })

    child.once('exit', (code, signal) => {
      const detail = stderrBuf.trim() || stdoutBuf.trim()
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

  const url = liveUrl || fallbackUrl
  report(env.io, parsed.json, { url, host, port: resolvedPort, serverPath }, [
    `XP Scapes Unified App is running at ${url}`,
    'Press Ctrl-C to stop.',
  ])

  // Never open a browser window unless explicitly requested with --open on an interactive terminal.
  if (open && env.terminal) openBrowser(url)

  return { url, host, port: resolvedPort, serverPath, stop, exited }
}

function waitForStopSignal(exited: Promise<number | null>): Promise<void> {
  return new Promise((done) => {
    const cleanup = () => {
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
    }
    const onSignal = () => {
      cleanup()
      done()
    }
    process.on('SIGINT', onSignal)
    process.on('SIGTERM', onSignal)
    void exited.then(() => {
      cleanup()
      done()
    })
  })
}

export const run: Command = async (argv: readonly string[], env: Env) => {
  const started = await startUnifiedApp(argv, env)
  if (!started) return EXIT.ok
  await waitForStopSignal(started.exited)
  env.io.err('Stopping the Unified App.')
  await started.stop()
  return EXIT.ok
}
