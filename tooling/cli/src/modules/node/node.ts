import { readArgs } from '../shared/args.ts'
import type { Command, Env } from '../shared/_domain/env.ts'
import { EXIT, wrongUse } from '../shared/_domain/failure.ts'
import { report } from '../shared/_services/io.ts'
import {
  DEFAULT_NODE_HOST,
  DEFAULT_NODE_PORT,
  DEFAULT_NODE_URL,
  formatNodeStatusLines,
  validateNodeDataDir,
  validateNodeHost,
  validateNodePort,
  validateStatusUrl,
  type NodeStartOptions,
} from './_domain/options.ts'
import { launchLocalNode, type StartedLocalNode } from './_services/launcher.ts'
import { queryNodeStatus } from './_services/status.ts'

const USAGE = `xpscapes node <subcommand> [options]

Run a local XP Scapes node on your computer or check the health of a local or official node.

Subcommands:
  start   Start a local XP Scapes node (default: ${DEFAULT_NODE_URL})
  status  Check /api/v1/health, /api/v1/catalog, and /api/v1/venues on a node

Run xpscapes node <subcommand> --help for details.`

const START_USAGE = `xpscapes node start [--host <host>] [--port <n>] [--data <dir>] [--json]

Starts a local XP Scapes node (apps/node) on your machine and runs until you press Ctrl-C.
Defaults strictly to loopback (${DEFAULT_NODE_HOST}) so only programs on this computer can reach it.

  --host <host>  Address to bind (default: ${DEFAULT_NODE_HOST}).
  --port <n>     TCP port from 0 to 65535 (default: ${DEFAULT_NODE_PORT}; 0 picks a free port).
  --data <dir>   Folder for node storage (default: <XPSCAPES_HOME>/node-data).
  --json         Print one JSON object when the node is ready.`

const STATUS_USAGE = `xpscapes node status [--url <url>] [--json]

Checks a local or official XP Scapes node and prints a plain-language summary of its health,
protocol version, repositories, releases, and active Curated Venues.

  --url <url>  Node origin to check (default: ${DEFAULT_NODE_URL}).
               Official nodes: https://ulysses.xpscapes.net
                               https://odysseus.xpscapes.org
  --json       Print the status summary as JSON.`

/** Parses and validates `xpscapes node start` arguments without spawning a process. */
export function parseNodeStartArgs(
  argv: readonly string[],
  env: Env,
): { readonly options: NodeStartOptions; readonly json: boolean } | undefined {
  const args = readArgs(argv, env.io, START_USAGE, {
    host: { type: 'string' },
    port: { type: 'string' },
    data: { type: 'string' },
  })
  if (!args) return undefined
  const host = validateNodeHost(args.text('host'))
  const port = validateNodePort(args.text('port'))
  const dataDir = validateNodeDataDir(args.text('data'), env.cwd, env.home)
  return { options: { host, port, dataDir }, json: args.flag('json') }
}

/** Starts a local node and prints its startup banner; returns handle for tests or signal shutdown. */
export async function startNodeCommand(
  argv: readonly string[],
  env: Env,
  serverOverride?: string,
): Promise<StartedLocalNode | undefined> {
  const parsed = parseNodeStartArgs(argv, env)
  if (!parsed) return undefined

  const started = await launchLocalNode(parsed.options, env, serverOverride)
  report(
    env.io,
    parsed.json,
    {
      url: started.url,
      healthUrl: started.healthUrl,
      host: started.host,
      port: started.port,
      dataDir: started.dataDir,
    },
    [
      `XP Scapes local node is running.`,
      `  URL:    ${started.url}`,
      `  Health: ${started.healthUrl}`,
      `  Data:   ${started.dataDir}`,
      `Press Ctrl-C to stop.`,
    ],
  )
  return started
}

export type StopReason = { readonly signalled: true } | { readonly signalled: false; readonly code: number | null }

export function waitForStopOrExit(exited: Promise<number | null>): Promise<StopReason> {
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

export function exitCodeForStop(reason: StopReason): number {
  if (reason.signalled) return EXIT.ok
  return reason.code === 0 ? EXIT.ok : EXIT.failed
}

async function runStatus(argv: readonly string[], env: Env): Promise<number> {
  const args = readArgs(argv, env.io, STATUS_USAGE, {
    url: { type: 'string' },
  })
  if (!args) return EXIT.ok
  const url = validateStatusUrl(args.text('url'))
  const summary = await queryNodeStatus(url, env)
  report(env.io, args.flag('json'), summary, formatNodeStatusLines(summary))
  return summary.healthy ? EXIT.ok : EXIT.failed
}

export const run: Command = async (argv: readonly string[], env: Env) => {
  const [sub, ...rest] = argv
  if (sub === undefined || sub === 'help' || sub === '--help' || sub === '-h') {
    env.io.out(USAGE)
    return sub === undefined ? EXIT.usage : EXIT.ok
  }
  if (sub === 'status') {
    return runStatus(rest, env)
  }
  if (sub === 'start') {
    const started = await startNodeCommand(rest, env)
    if (!started) return EXIT.ok
    const stopped = await waitForStopOrExit(started.exited)
    if (stopped.signalled) {
      env.io.err('Stopping the local node.')
      await started.stop()
    } else if (stopped.code !== 0) {
      env.io.err(`The local node exited unexpectedly (code ${stopped.code ?? 'unknown'}).`)
    }
    return exitCodeForStop(stopped)
  }
  throw wrongUse(`xpscapes node has no subcommand ${sub}.\n${USAGE}`)
}
