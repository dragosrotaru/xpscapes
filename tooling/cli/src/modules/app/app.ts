import { spawn } from 'node:child_process'
import { readArgs } from '../shared/args.ts'
import type { Command, Env } from '../shared/_domain/env.ts'
import { EXIT } from '../shared/_domain/failure.ts'
import { report } from '../shared/_services/io.ts'
import {
  DEFAULT_APP_HOST,
  DEFAULT_APP_PORT,
  isSafeLoopbackAppUrl,
  validateAppPort,
  type AppStartOptions,
} from './_domain/options.ts'
import { launchDesktopServer, type StartedApp } from './_services/launcher.ts'

const USAGE = `xpscapes app [--port <n>] [--open] [--json]

Starts the XP Scapes Unified App (Vault, Studio & Rig Patchbay, and optional Built-in Local Node)
on loopback ${DEFAULT_APP_HOST} and prints its local address. Runs until you press Ctrl-C.

  --port <n>  TCP port from 0 to 65535 (default: ${DEFAULT_APP_PORT}).
  --open      Open the Unified App URL in your default browser once it starts.
  --json      Print one JSON object when the app is ready.`

export type { StartedApp } from './_services/launcher.ts'

function openBrowser(url: string): void {
  if (!isSafeLoopbackAppUrl(url)) return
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
  overrides: { readonly serverPath?: string; readonly moduleDir?: string } = {},
): Promise<StartedApp | undefined> {
  const parsed = parseAppArgs(argv, env)
  if (!parsed) return undefined

  const started = await launchDesktopServer(parsed.options, env, overrides)
  report(
    env.io,
    parsed.json,
    { url: started.url, host: started.host, port: started.port, serverPath: started.serverPath },
    [`XP Scapes Unified App is running at ${started.url}`, 'Press Ctrl-C to stop.'],
  )

  // Never open a browser window unless explicitly requested with --open on an interactive terminal.
  if (parsed.options.open && env.terminal) openBrowser(started.url)

  return started
}

export type AppStopReason = { readonly signalled: true } | { readonly signalled: false; readonly code: number | null }

export function waitForAppStopOrExit(exited: Promise<number | null>): Promise<AppStopReason> {
  return new Promise((done) => {
    const cleanup = () => {
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
    }
    const onSignal = () => {
      cleanup()
      done({ signalled: true })
    }
    process.on('SIGINT', onSignal)
    process.on('SIGTERM', onSignal)
    void exited.then((code) => {
      cleanup()
      done({ signalled: false, code })
    })
  })
}

export function exitCodeForAppStop(reason: AppStopReason): number {
  if (reason.signalled) return EXIT.ok
  return reason.code === 0 ? EXIT.ok : EXIT.failed
}

export const run: Command = async (argv: readonly string[], env: Env) => {
  const started = await startUnifiedApp(argv, env)
  if (!started) return EXIT.ok
  const stopped = await waitForAppStopOrExit(started.exited)
  if (stopped.signalled) {
    env.io.err('Stopping the Unified App.')
    await started.stop()
  } else if (stopped.code !== 0) {
    env.io.err(`The Unified App exited unexpectedly (code ${stopped.code ?? 'unknown'}).`)
  }
  return exitCodeForAppStop(stopped)
}
