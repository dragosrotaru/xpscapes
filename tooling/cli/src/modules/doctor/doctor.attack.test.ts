/**
 * Attacks on the Git row of `xpscapes doctor` (the guide docs/tooling/cli.md, 'What `sign` refuses'): the same reader
 * and texts as `xpscapes sign`, no program from a setting, no control character on the terminal, and each spelling of a
 * partial clone.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { REQUIRED_NODE_PQC } from '../../deps.ts'
import { git, makeScape, testEnv, type TestEnv } from '../../testing.ts'
import type { Check, ComputerProbe } from './_domain/checks.ts'
import { doctor } from './doctor.ts'

const SLOW = 120_000

const GOOD: ComputerProbe = {
  node: 'v24.13.0',
  git: 'git version 2.56.1',
  openssh: 'OpenSSH_10.6p1',
  gitLfs: null,
  rustc: 'rustc 1.93.1',
  nodePqcAlgorithms: [...REQUIRED_NODE_PQC],
  sshKeyTypes: ['sk-ssh-ed25519@openssh.com', 'ssh-mldsa44-ed25519'],
  sshFidoProvider: true,
  sshKeygen: { value: { path: '/opt/openssh/bin/ssh-keygen', version: 'OpenSSH_10.6p1' } },
  ssh: '/opt/openssh/bin/ssh',
  mlDsa: true,
}

let t: TestEnv
beforeEach(() => {
  t = testEnv()
})
afterEach(() => t.cleanup())

const run = (argv: string[], cwd: string) => doctor(argv, { ...t.env, cwd }, async () => GOOD)
const output = () => t.io.stdout.splice(0).join('\n')
const row = (id: string) => (JSON.parse(output()) as { checks: Check[] }).checks.filter((check) => check.id === id)

describe('xpscapes doctor: the Git repository of the Scape', () => {
  it(
    'gives S4 for a HEAD whose commit object is missing, not "no commit yet"',
    async () => {
      const { root } = makeScape(t, 'night-walk')
      const head = git(t, root, 'rev-parse', 'HEAD')
      rmSync(join(root, '.git', 'objects', head.slice(0, 2), head.slice(2)), { force: true })
      expect(await run(['--json'], root)).toBe(1)
      const [repository] = row('repository')
      expect(repository).toMatchObject({ status: 'fail' })
      expect(repository!.detail).toBe(
        `The clone does not hold all objects of commit ${head}, or one is damaged. The tool does not fetch them. ` +
          'Run git fsck. Make a full clone with no --filter, and sign there.',
      )
    },
    SLOW,
  )

  it(
    'warns about a partial clone for each spelling of a true promisor setting',
    async () => {
      const { root } = makeScape(t, 'night-walk')
      for (const value of ['true', 'TRUE', 'yes', 'on', '1']) {
        git(t, root, 'config', 'remote.origin.promisor', value)
        await run(['--json'], root)
        expect(
          row('partial-clone').map((check) => check.status),
          value,
        ).toEqual(['warn'])
      }
      for (const value of ['false', 'no', '0']) {
        git(t, root, 'config', 'remote.origin.promisor', value)
        await run(['--json'], root)
        expect(row('partial-clone'), value).toEqual([])
      }
    },
    SLOW,
  )

  it(
    'starts no program that a setting of the repository names',
    async () => {
      const { root } = makeScape(t, 'night-walk')
      const marker = join(t.dir, 'marker')
      const script = join(t.dir, 'program')
      writeFileSync(script, `#!/bin/sh\ntouch ${marker}\n`)
      chmodSync(script, 0o755)
      for (const [key, value] of [
        ['core.fsmonitor', script],
        ['core.pager', script],
        ['core.hooksPath', t.dir],
        ['pager.config', script],
        ['remote.origin.promisor', 'true'],
        ['remote.origin.url', 'ext::sh -c touch% ' + marker],
        ['protocol.ext.allow', 'always'],
      ])
        git(t, root, 'config', key!, value!)
      writeFileSync(join(t.dir, 'post-index-change'), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 })
      await run(['--json'], root)
      expect(row('repository')).toMatchObject([{ status: 'ok' }])
      expect(existsSync(marker)).toBe(false)
    },
    SLOW,
  )

  it(
    'shows a larger repository whose folder has control characters through plain()',
    async () => {
      const parent = join(t.dir, 'all\x1b[2J')
      mkdirSync(parent)
      git(t, parent, 'init', '-q', '-b', 'main')
      const { root } = makeScape(t, 'night-walk')
      rmSync(join(root, '.git'), { recursive: true })
      renameSync(root, join(parent, 'night-walk'))
      expect(await run([], join(parent, 'night-walk'))).toBe(1)
      const text = output()
      expect(text).toContain('[FAIL] Git repository - The Scape is in the Git repository at ')
      expect(text).toContain('all?[2J')
      expect(text).not.toContain('\x1b')
      expect(readFileSync(join(parent, 'night-walk', 'scape.pal'), 'utf8')).toContain('Night Walk')
    },
    SLOW,
  )
})
