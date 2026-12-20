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
import { readOwnersFacts } from './_services/owners.ts'
import { probeHost } from './_services/probe.ts'
import { locateScape, readScapeFacts } from './_services/scape.ts'
import { readScopeDoctorChecks } from './_services/scope.ts'

const USAGE = `xpscapes doctor [folder] [--strict] [--json]

Checks three things and changes nothing:
  This computer   the versions of Node, Git and OpenSSH, the ssh-keygen that xpscapes signs with,
                  and the post-quantum checks of Node.
  Your identity   the key log in your private folder and the key files that it names.
  This Scape      scape.pal, the entries in content/, the project file, the changes of owners in
                  releases/ (files that cannot be read or do not belong, copies of a key log that differ,
                  an open or stale change, two changes of one version, a choice in follow.json that is not
                  used), Git and the files that a package leaves out. The command checks the Scape in the
                  folder, or the Scape around this folder. A check fails when xpscapes sign refuses for that
                  reason.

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
  const root = locateScape(env.cwd, args.positionals[0])
  const signing = root !== undefined && 'value' in root
  const checks = [...hostChecks(await probe(env.vars), identity.state !== 'none'), ...identityChecks(identity, signing)]
  if (root !== undefined) {
    const person = identity.state === 'loaded' ? identity.person : undefined
    let facts: Awaited<ReturnType<typeof readScapeFacts>> | undefined
    if ('value' in root) {
      facts = await readScapeFacts(root.value)
      const owners = await readOwnersFacts(env, root.value)
      if (owners) facts.owners = owners
    }
    checks.push(...scapeChecks(facts ? { value: facts } : (root as { fault: string }), person))
  }
  checks.push(...(await readScopeDoctorChecks(env, root !== undefined && 'value' in root ? root.value : undefined)))
  const summary = summarize(checks)
  report(env.io, args.flag('json'), summary, lines(summary))
  return exitCode(summary, args.flag('strict'))
}

export const run: Command = (argv, env) => doctor(argv, env)
