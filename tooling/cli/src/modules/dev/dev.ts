import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readArgs, wholeNumber } from '../shared/args.ts'
import type { Command, Env } from '../shared/_domain/env.ts'
import { plain } from '../shared/_domain/plain.ts'
import { report } from '../shared/_services/io.ts'
import { findScape, readHeader } from '../scape/_repo/folder.ts'
import { ensurePlayer } from './_services/player.ts'
import { startDev } from './_services/server.ts'

const USAGE = `xpscapes dev [folder] [--port <n>] [--lan] [--no-open] [--rebuild] [--json]

Plays the Scape in this folder with the player: the control window, the TV window and the phone remote. An edit
of a file in content/ shows at once, and an edit in the player writes the file. The command runs until you
press Ctrl-C.

The address that the command prints holds a key for this run. A page that opens without the key cannot read or
change the Scape. Keep the address to yourself: a program with the key can change the files of the Scape.

With --lan, the server has no key, and each program on this computer can connect and change the files of the
Scape. With --lan, each device on this network can do this too.

  --port <n>   Use this port. Without it the command takes the first free port from 5181 to 5230.
  --lan        Let other devices on this network connect, with no key. Without it only programs on this computer
               with the key can connect.
  --no-open    Do not open the browser.
  --rebuild    Build the player pages again. Only a checkout of the project can do this.
  --json       Print one JSON object when the server is ready.`

// On this computer only, /live needs the key of this run. The key is in the address only, never in this line.
const KEY_NOTE =
  'The address holds a key for this run. Only a page or a program with the key can read or change this Scape.'
// With --lan there is no key. The server checks only the Host and Origin headers, and a program that is not a
// browser sets them freely.
const LOCAL_WARNING =
  'While the command runs, each program on this computer can connect and change the files of this Scape.'
const LAN_WARNING = 'Each device on this network can also connect and change the files of this Scape.'

export type Playing = {
  title: string
  url: string
  port: number
  root: string
  player: string
  close: () => Promise<void>
}

/** Opens a URL in the browser of the person. A fault is no reason to stop: the person can open the URL. */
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
    // The URL is printed already.
  }
}

/** Starts the server and prints where it plays. It does not wait for a stop. Nothing on `--help`. */
export async function startPlaying(argv: readonly string[], env: Env): Promise<Playing | undefined> {
  const args = readArgs(
    argv,
    env.io,
    USAGE,
    {
      port: { type: 'string' },
      lan: { type: 'boolean' },
      'no-open': { type: 'boolean' },
      rebuild: { type: 'boolean' },
    },
    { max: 1 },
  )
  if (!args) return undefined
  const port = wholeNumber(args.text('port'), 'port', 0, 65535)
  const lan = args.flag('lan')
  const root = findScape(resolve(env.cwd, args.positionals[0] ?? '.'))
  const { title } = readHeader(root)
  if (existsSync(join(root, 'plugins')))
    env.io.err('This Scape has its own operations in plugins/. This player has the stock operations only.')
  const player = await ensurePlayer(env.vars, env.io, args.flag('rebuild'))
  const dev = await startDev({ root, player, host: lan ? '0.0.0.0' : '127.0.0.1', port })
  if (lan) {
    env.io.err(LOCAL_WARNING)
    env.io.err(LAN_WARNING)
  } else env.io.err(KEY_NOTE)
  report(env.io, args.flag('json'), { title, url: dev.url, port: dev.port, root, player }, [
    `Playing ${plain(title)} at ${dev.url}`,
  ])
  if (!args.flag('no-open') && env.terminal) openBrowser(dev.url)
  return { title, root, player, ...dev }
}

/** Waits for Ctrl-C or a stop from the system. */
function stopSignal(): Promise<void> {
  return new Promise((done) => {
    const stop = () => {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
      done()
    }
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
  })
}

export const run: Command = async (argv: readonly string[], env: Env) => {
  const playing = await startPlaying(argv, env)
  if (!playing) return 0
  await stopSignal()
  env.io.err('Stopping the player.')
  await playing.close()
  return 0
}
