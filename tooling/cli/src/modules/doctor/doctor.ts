import { readArgs } from '../shared/args.ts'
import type { Command, Env } from '../shared/_domain/env.ts'
import { report } from '../shared/_services/io.ts'
import {
  exitCode,
  hostChecks,
  identityChecks,
  lines,
  scapeChecks,
  summarize,
  type ComputerProbe,
} from './_domain/checks.ts'
import { readIdentityFacts } from './_services/identity.ts'
import { probeHost } from './_services/probe.ts'
import { locateScape, readScapeFacts } from './_services/scape.ts'

const USAGE = `xpscapes doctor [folder] [--strict] [--json]

Checks three things and changes nothing:
  This computer   the versions of Node, Git and OpenSSH, the ssh-keygen that xpscapes signs with,
                  and the post-quantum checks of Node.
  Your identity   the key log in your private folder and the key files that it names.
  This Scape      scape.pal, the entries in content/, the project file and Git. The command checks
                  the Scape in the folder, or the Scape around this folder.

Each check gives PASS, WARN or FAIL. The exit code is 1 when a check fails. With --strict, the exit
code is also 1 when a check warns. The command never uses the network.`

/** Runs the checks. A test gives its own probe of the computer. */
export async function doctor(
  argv: readonly string[],
  env: Env,
  probe: (vars: Env['vars']) => Promise<ComputerProbe> = probeHost,
): Promise<number> {
  const args = readArgs(argv, env.io, USAGE, { strict: { type: 'boolean' } }, { max: 1 })
  if (!args) return 0
  const identity = await readIdentityFacts(env.home)
  const checks = [...hostChecks(await probe(env.vars)), ...identityChecks(identity)]
  const root = locateScape(env.cwd, args.positionals[0])
  if (root !== undefined) {
    const person = identity.state === 'loaded' ? identity.person : undefined
    checks.push(...scapeChecks('value' in root ? { value: readScapeFacts(root.value) } : root, person))
  }
  const summary = summarize(checks)
  report(env.io, args.flag('json'), summary, lines(summary))
  return exitCode(summary, args.flag('strict'))
}

export const run: Command = (argv, env) => doctor(argv, env)
