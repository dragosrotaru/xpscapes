/**
 * A change of keys against the REAL node, with real key files and the real ssh-keygen. The node runs in this
 * process on 127.0.0.1, on a port that the system chooses. Without `apps/node/src/app.ts` in this repository,
 * and without `XPSCAPES_NODE_APP=<path>`, the test does not run.
 */
import { execFile } from 'node:child_process'
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ROOT } from '../../deps.ts'
import { start } from '../../main.ts'
import { makeScape, testEnv, type TestEnv } from '../../testing.ts'
import type { Env } from '../shared/_domain/env.ts'
import { loadIdentity } from './_repo/home.ts'
import { sshKeygenSigner } from './_services/signer.ts'

const exec = promisify(execFile)
const app = process.env.XPSCAPES_NODE_APP ?? join(ROOT, 'apps', 'node', 'src', 'app.ts')

type RealNode = {
  startNode(options: {
    dataDir: string
    host: string
    port: number
    requireHardware: boolean
  }): Promise<{ url: string; origin: string; stop(): Promise<void> }>
}

let t: TestEnv
beforeEach(() => {
  t = testEnv()
})
afterEach(() => t.cleanup())

describe.runIf(existsSync(app))('xpscapes rotate against the real node', () => {
  it('moves a person to a new key: the node takes the new key and refuses the removed one', async () => {
    const env: Env = {
      ...t.env,
      signer: sshKeygenSigner({ vars: t.env.vars, terminal: false, io: t.io }),
      // The node checks the time of a signed request against its own clock.
      now: () => new Date(),
      fetch: globalThis.fetch,
    }
    const run = async (argv: string[], cwd: string, home = t.env.home) => {
      t.io.stdout.length = 0
      t.io.stderr.length = 0
      return start(argv, { ...env, cwd, home })
    }
    const out = () => JSON.parse(t.io.stdout.join('\n'))
    const errors = () => t.io.stderr.join('\n')
    const git = (cwd: string, ...args: string[]) => exec('git', args, { cwd, env: { ...t.env.vars } })
    type Signed = { release: string; package: string; proof: string; sequence: number }

    const keys = join(t.dir, 'keys')
    for (const name of ['device', 'paper', 'device2', 'paper2'])
      await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'test', '-f', join(keys, name)])
    const init = ['init', '--software', '--key', join(keys, 'device'), '--recovery', join(keys, 'paper.pub')]
    expect(await run(init, t.dir), errors()).toBe(0)
    const { root } = makeScape(t, 'night-walk')
    expect(await run(['sign', '--json'], root), errors()).toBe(0)
    const first = out() as Signed

    const { startNode } = (await import(app)) as RealNode
    const node = await startNode({
      dataDir: join(t.dir, 'node-data'),
      host: '127.0.0.1',
      port: 0,
      requireHardware: false,
    })
    try {
      const publish = (release: Signed, cwd = root, home = t.env.home) =>
        run(['publish', release.package, '--proof', release.proof, '--node', node.url, '--json'], cwd, home)
      const index = async () => {
        const answer = await fetch(`${node.origin}/api/v1/repos/night-walk/releases`)
        expect(answer.status).toBe(200)
        return ((await answer.json()) as { releases: { id: string }[] }).releases.map((item) => item.id)
      }
      const headOnNode = async (person: string) => {
        const answer = await fetch(`${node.origin}/api/v1/identities/${encodeURIComponent(person)}`)
        expect(answer.status).toBe(200)
        return ((await answer.json()) as { head: string }).head
      }

      expect(await publish(first), errors()).toBe(0)
      const before = await loadIdentity(t.env.home)
      expect(await headOnNode(before.config.person)).toBe(before.state.head)

      // Someone takes a copy of the computer before the change: the old key, the old key log, the project.
      const thiefHome = join(t.dir, 'thief-home')
      const thiefRoot = join(t.dir, 'thief-night-walk')
      cpSync(t.env.home, thiefHome, { recursive: true })
      cpSync(root, thiefRoot, { recursive: true })

      // The person changes to a new key with the recovery key. The command tells the node at once.
      const rotate = ['rotate', '--software', '--with', join(keys, 'paper'), '--key', join(keys, 'device2')]
      const more = ['--recovery', join(keys, 'paper2.pub'), '--keep-proofs', join(root, 'releases')]
      expect(await run([...rotate, ...more, '--node', node.url, '--json'], t.dir), errors()).toBe(0)
      expect(out()).toMatchObject({ added: 1, removed: 1, kept: [first.release], sent: [{ state: 'stored' }] })
      const after = await loadIdentity(t.env.home)
      expect(after.state.person).toBe(before.state.person)
      expect(await headOnNode(after.config.person)).toBe(after.state.head)

      // The removed key signs a release under the old key log. The tool of the thief and the node both refuse it.
      writeFileSync(join(thiefRoot, 'content', 'tempo.pal'), '66\n')
      await git(thiefRoot, 'commit', '--quiet', '-am', 'Not from the owner')
      expect(await run(['sign', '--json'], thiefRoot, thiefHome), errors()).toBe(0)
      const forged = out() as Signed
      expect(await publish(forged, thiefRoot, thiefHome)).toBe(1)
      expect(errors()).toContain('newer than yours')
      const direct = await fetch(`${node.origin}/api/v1/repos/night-walk/uploads`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ proof: JSON.parse(readFileSync(forged.proof, 'utf8')) as unknown }),
      })
      expect(direct.status).toBeGreaterThanOrEqual(400)
      expect(direct.status).toBeLessThan(500)
      expect(await index()).toEqual([first.release])

      // The old release stays valid, and the next release of the person carries the new key.
      expect(await run(['verify', first.package, '--proof', first.proof], root), errors()).toBe(0)
      writeFileSync(join(root, 'content', 'tempo.pal'), '120\n')
      await git(root, 'commit', '--quiet', '-am', 'Faster')
      expect(await run(['sign', '--json'], root), errors()).toBe(0)
      const second = out() as Signed
      expect(second.sequence).toBe(1)
      expect(await publish(second), errors()).toBe(0)
      expect(out()).toMatchObject({ release: second.release, state: 'created', sequence: 1 })
      expect(await index()).toEqual([first.release, second.release])
      // The signed push of the new key reached the node.
      const head = (await git(root, 'rev-parse', 'HEAD')).stdout.trim()
      const { stdout: refs } = await exec('git', ['ls-remote', `${node.origin}/git/night-walk.git`], {
        env: { ...t.env.vars },
      })
      expect(refs).toContain(`${head}\trefs/heads/main`)
    } finally {
      await node.stop()
    }
  }, 120_000)
})
