import type { Command } from '../shared/_domain/env.ts'
import { EXIT, wrongUse } from '../shared/_domain/failure.ts'
import { approve } from './approve.ts'
import { drop } from './drop.ts'
import { follow } from './follow.ts'
import { join } from './join.ts'
import { propose } from './propose.ts'
import { status } from './status.ts'

const USAGE = `xpscapes owners [<action>] [options]

Changes the owners of a project, one branch at a time. The owners of the policy now approve each change in
their key logs, with their recovery key. Each reader walks from the first policy in xpscapes.json through the
changes in releases/owners-*.json.

  status    Show the owners now, an open change and what it waits for. The default action.
  propose   An owner proposes a change: new owners, removed owners, a threshold, key types.
  join      A new owner joins a change with a device of each key type.
  approve   An owner of the policy before approves a change or a resolve record with the recovery key.
  drop      End a change: delete its file, or write a resolve record that drops it.
  follow    Choose one of two changes of one version for this computer.

Run xpscapes owners <action> --help for the options of an action.`

const ACTIONS: Readonly<Record<string, Command>> = { status, propose, join, approve, drop, follow }

export const run: Command = async (argv, env) => {
  const [action, ...rest] = argv
  if (action === '--help' || action === '-h') {
    env.io.out(USAGE)
    return EXIT.ok
  }
  // `xpscapes owners` and `xpscapes owners --json` are the status.
  if (action === undefined || action.startsWith('-')) return status(argv, env)
  const chosen = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : undefined
  if (!chosen) throw wrongUse(USAGE)
  return chosen(rest, env)
}
