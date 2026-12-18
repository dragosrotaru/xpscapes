import { resolve } from 'node:path'
import { readLabel } from '../../deps.ts'
import { VERSION } from '../../version.ts'
import { readArgs } from '../shared/args.ts'
import type { Command, Env } from '../shared/_domain/env.ts'
import { EXIT, reason, wrongUse } from '../shared/_domain/failure.ts'
import { plain } from '../shared/_domain/plain.ts'
import { findScape, readHeader } from '../scape/_repo/folder.ts'
import { MAX_MESSAGE, answer, session, toolResult, type Server } from './_domain/protocol.ts'
import { Refusal, TOOLS, checkCall } from './_domain/tools.ts'
import { scapeTools } from './_services/scape.ts'
import { lines, processStdio, writeLine, type Stdio } from './_services/stdio.ts'

const USAGE = `xpscapes mcp [folder] [--label <text>]

Lets an AI tool read and change the Scape in this folder through MCP, on stdin and stdout. Add this command to
the AI tool as a local MCP server, for example: xpscapes mcp /path/to/scape --label claude

The tools read the entries, write and edit an entry, set a session word, read the history and undo a record. The
player can play the same folder at the same time: each edit shows at once. Each edit goes into the history of
the folder, in .scape-live/history.ndjson. The command needs no identity and no key. A tool cannot approve a
release: only xpscapes sign does that.

  --label <text>   The label of the edits in the history. Without it the tool uses the name that the AI tool
                   gives. A label is a hint, not a proof: each program can give each label.`

const INSTRUCTIONS =
  'These tools read and change the entries, the session words and the history of edits of one Scape folder. ' +
  'Each edit goes into the history of the folder, and an undo is a new edit. ' +
  'A tool cannot approve a release: only the owner signs one with xpscapes sign.'

/** Serves the tools on two streams until the input ends. A test gives its own streams and clock. */
export async function serve(argv: readonly string[], env: Env, stdio: Stdio): Promise<number> {
  const args = readArgs(argv, env.io, USAGE, { label: { type: 'string' } }, { max: 1 })
  if (!args) return EXIT.ok
  if (args.flag('json')) throw wrongUse('xpscapes mcp has no --json: each line on stdout is JSON already.\n' + USAGE)
  const given = args.text('label')
  let label: string | null = null
  if (given !== undefined) {
    try {
      label = readLabel(given)
    } catch {
      label = null
    }
    if (label === null)
      throw wrongUse('Give --label as 1 to 64 letters, digits, spaces and . _ @ : + -, with a letter or a digit first.')
  }
  const root = findScape(resolve(env.cwd, args.positionals[0] ?? '.'))
  const { title } = readHeader(root)
  const tools = scapeTools(root, env.now)

  let connection: ReturnType<typeof session>
  const server: Server = {
    info: { name: 'xpscapes', version: VERSION },
    instructions: INSTRUCTIONS,
    tools: TOOLS,
    invoke(name, input) {
      let by = label
      if (by === null) {
        try {
          by = readLabel(connection.client())
        } catch {
          by = null
        }
      }
      try {
        const result = tools.call(checkCall(name, input), { via: 'tool', by })
        return toolResult(JSON.stringify(result))
      } catch (error) {
        if (error instanceof Refusal) return toolResult(error.message, true)
        env.io.err(`A call of ${plain(name, 40)} stopped on a fault: ${plain(reason(error))}`)
        throw error
      }
    },
  }
  connection = session(server)

  env.io.err(`Serving the tools of ${plain(title)} on stdin and stdout. Each edit goes into its history.`)
  for await (const bytes of lines(stdio.input, MAX_MESSAGE)) {
    const reply = answer(connection, bytes)
    if (reply) await writeLine(stdio.output, JSON.stringify(reply))
  }
  return EXIT.ok
}

export const run: Command = (argv: readonly string[], env: Env) => serve(argv, env, processStdio())
