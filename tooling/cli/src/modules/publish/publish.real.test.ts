/**
 * `xpscapes publish` the whole way against the REAL node. The node is not on this branch yet: give its app with
 * `XPSCAPES_NODE_APP=<path of apps/node/src/app.ts>`. Without it, and without `apps/node/src/app.ts` in this
 * repository, the test does not run.
 *
 * The node runs in this process on 127.0.0.1, on a port that the system chooses. Each client call is
 * asynchronous, so that the node can answer.
 */
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ROOT } from '../../deps.ts'
import { start } from '../../main.ts'
import { makeScape, testEnv, type TestEnv } from '../../testing.ts'
import { sshKeygenSigner } from '../identity/_services/signer.ts'
import type { Env } from '../shared/_domain/env.ts'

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

describe.runIf(existsSync(app))('xpscapes publish against the real node', () => {
  it('publishes a release, changes nothing on a second run, takes the next release and refuses a rollback', async () => {
    const sent: string[] = []
    const env: Env = {
      ...t.env,
      signer: sshKeygenSigner({ vars: t.env.vars, terminal: false, io: t.io }),
      // The node checks the time of a signed request against its own clock.
      now: () => new Date(),
      fetch: (input, init) => {
        sent.push(`${init?.method ?? 'GET'} ${String(input)}`)
        return globalThis.fetch(input, init)
      },
    }
    const run = async (argv: string[], cwd: string) => {
      t.io.stdout.length = 0
      t.io.stderr.length = 0
      return start(argv, { ...env, cwd })
    }
    const out = () => JSON.parse(t.io.stdout.join('\n'))
    const errors = () => t.io.stderr.join('\n')
    const git = (cwd: string, ...args: string[]) => exec('git', args, { cwd, env: { ...t.env.vars } })

    // An identity with a real key file, and a Scape with one commit.
    const keys = join(t.dir, 'keys')
    for (const name of ['device', 'paper'])
      await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'test', '-f', join(keys, name)])
    const init = ['init', '--software', '--key', join(keys, 'device'), '--recovery', join(keys, 'paper.pub')]
    expect(await run(init, t.dir), errors()).toBe(0)
    const { root } = makeScape(t, 'night-walk')
    expect(await run(['sign', '--json'], root), errors()).toBe(0)
    const first = out() as { release: string; package: string; proof: string }

    const { startNode } = (await import(app)) as RealNode
    const node = await startNode({
      dataDir: join(t.dir, 'node-data'),
      host: '127.0.0.1',
      port: 0,
      requireHardware: false,
    })
    try {
      const publish = (release: { package: string; proof: string }) =>
        run(['publish', release.package, '--proof', release.proof, '--node', node.url, '--json'], root)
      const index = async () => {
        const answer = await fetch(`${node.origin}/api/v1/repos/night-walk/releases`)
        expect(answer.status).toBe(200)
        return ((await answer.json()) as { releases: { id: string }[] }).releases.map((item) => item.id)
      }

      // The first release.
      expect(await publish(first), errors()).toBe(0)
      const result = out()
      expect(result).toMatchObject({ release: first.release, state: 'created', repo: 'night-walk' })
      expect(await index()).toEqual([first.release])
      const served = await fetch(result.scapeUrl)
      expect(served.status).toBe(200)
      expect(Buffer.from(await served.arrayBuffer()).equals(readFileSync(first.package))).toBe(true)
      const head = (await git(root, 'rev-parse', 'HEAD')).stdout.trim()
      const { stdout: refs } = await exec('git', ['ls-remote', `${node.origin}/git/night-walk.git`], {
        env: { ...t.env.vars },
      })
      expect(refs).toContain(`${head}\trefs/heads/main`)
      expect(result.gitUrl).toBe(`${node.origin}/git/night-walk.git`)

      // A second run changes nothing.
      sent.length = 0
      expect(await publish(first), errors()).toBe(0)
      expect(out().state).toBe('present')
      expect(sent.filter((call) => !call.startsWith('GET '))).toEqual([])
      expect(await index()).toEqual([first.release])

      // The next release. Publish stored the checkpoint, so sign makes release 1.
      writeFileSync(join(root, 'content', 'tempo.pal'), '120\n')
      await git(root, 'commit', '--quiet', '-am', 'Faster')
      expect(await run(['sign', '--json'], root), errors()).toBe(0)
      const second = out() as { release: string; package: string; proof: string; sequence: number }
      expect(second.sequence).toBe(1)
      expect(await publish(second), errors()).toBe(0)
      expect(out()).toMatchObject({ release: second.release, state: 'created', sequence: 1 })
      expect(await index()).toEqual([first.release, second.release])

      // The first release again is a rollback: the local check refuses it before any request.
      sent.length = 0
      expect(await publish(first)).toBe(1)
      expect(errors()).toContain('not the next one after your last published release')
      expect(errors()).toContain('The step "local check" failed')
      expect(sent).toEqual([])
      expect(await index()).toEqual([first.release, second.release])
    } finally {
      await node.stop()
    }
  }, 120_000)
})
