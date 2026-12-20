import type { Command } from '../shared/_domain/env.ts'
import { EXIT, wrongUse } from '../shared/_domain/failure.ts'
import { fetchScope } from './_actions/fetch.ts'
import { grant } from './_actions/grant.ts'
import { head } from './_actions/head.ts'
import { renew } from './_actions/renew.ts'
import { revoke } from './_actions/revoke.ts'
import { root } from './_actions/root.ts'
import { status } from './_actions/status.ts'

export const USAGE = `xpscapes scope <action> [options]

Manage a root place and its scopes (software:<name> and registry:<name>):

  root     Make root.json from root owner and head signer key logs.
  grant    Write a grant record file for a role project (<= 399 days).
  renew    Renew a live grant (or all live grants with --all).
  revoke   Write a revoke record file that ends a live grant.
  head     Sign and post a scope head from the root-acts channel and nodes.
  fetch    Fetch and validate scope evidence from nodes (writes only --out).
  status   Show the chain, segments, grant end, head end, usableUntil, and warnings.

Run xpscapes scope <action> --help for the options of each action.`

const ACTIONS: Readonly<Record<string, Command>> = {
  root,
  grant,
  renew,
  revoke,
  head,
  fetch: fetchScope,
  status,
}

export const run: Command = async (argv, env) => {
  const [first, ...rest] = argv
  if (first === undefined || first === 'help' || first === '--help' || first === '-h') {
    env.io.out(USAGE)
    return first === undefined ? EXIT.usage : EXIT.ok
  }
  const action = Object.hasOwn(ACTIONS, first) ? ACTIONS[first] : undefined
  if (!action) throw wrongUse(`xpscapes scope has no action ${first}.\n\n${USAGE}`)
  return action(rest, env)
}
