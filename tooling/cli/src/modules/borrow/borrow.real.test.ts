/**
 * `xpscapes borrow <closure ID>` against the REAL node. Give its app with
 * `XPSCAPES_NODE_APP=<path of apps/node/src/app.ts>`. Without it, and without `apps/node/src/app.ts` in this
 * repository, the test does not run.
 *
 * The node runs in this process on 127.0.0.1, on a port that the system chooses. Each client call is
 * asynchronous, so that the node can answer.
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ROOT } from '../../deps.ts'
import { start } from '../../main.ts'
import { makeScape, testEnv, type TestEnv } from '../../testing.ts'
import { loadIdentity } from '../identity/_repo/home.ts'
import { sshKeygenSigner } from '../identity/_services/signer.ts'
import { trustToJson } from '../release/_schemas/proof.ts'
import { readProjectFile } from '../scape/_repo/folder.ts'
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

type Listed = { id: string; entry: string; manifest: string; release: string; sequence: number }

const SWELL = `(define swell
  :length (bars 4)
  :depth (range 0 0.5 0.35 0.01)
  (- 0.5 (* depth (cos (* 2 pi (/ bars length))))))
`

let t: TestEnv
beforeEach(() => {
  t = testEnv()
})
afterEach(() => t.cleanup())

describe.runIf(existsSync(app))('xpscapes borrow <closure ID> against the real node', () => {
  it('copies a published expression by its ID, static and with --trust dynamic, and refuses an unknown ID', async () => {
    const env: Env = {
      ...t.env,
      signer: sshKeygenSigner({ vars: t.env.vars, terminal: false, io: t.io }),
      // The node checks the time of a signed request against its own clock.
      now: () => new Date(),
      fetch: (input, init) => globalThis.fetch(input, init),
    }
    const run = async (argv: string[], cwd: string) => {
      t.io.stdout.length = 0
      t.io.stderr.length = 0
      return start(argv, { ...env, cwd })
    }
    const out = () => JSON.parse(t.io.stdout.join('\n'))
    const errors = () => t.io.stderr.join('\n')

    // An identity with a real key file, and a Scape whose picture reads an entry, which reads a word.
    const keys = join(t.dir, 'keys')
    for (const name of ['device', 'paper'])
      await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'test', '-f', join(keys, name)])
    const init = ['init', '--software', '--key', join(keys, 'device'), '--recovery', join(keys, 'paper.pub')]
    expect(await run(init, t.dir), errors()).toBe(0)
    const { root } = makeScape(t, 'dawn-song', {
      'content/picture.pal': '(rings :glow control/glow)\n',
      'content/control/glow.pal': '(swell)\n',
      'content/words/swell.pal': SWELL,
      'content/tempo.pal': '96\n',
    })
    expect(await run(['sign', '--json'], root), errors()).toBe(0)
    const signed = out() as { release: string; package: string; proof: string; manifest: string }

    // The Scape that receives the expression.
    const host = join(t.dir, 'night')
    mkdirSync(join(host, 'content'), { recursive: true })
    writeFileSync(join(host, 'scape.pal'), '(scape "Night")\n')
    writeFileSync(join(host, 'content', 'tempo.pal'), '120\n')

    const { startNode } = (await import(app)) as RealNode
    const node = await startNode({
      dataDir: join(t.dir, 'node-data'),
      host: '127.0.0.1',
      port: 0,
      requireHardware: false,
    })
    try {
      const publish = ['publish', signed.package, '--proof', signed.proof, '--node', node.url, '--json']
      expect(await run(publish, root), errors()).toBe(0)
      const { repo } = out() as { repo: string }

      // The ID that the node lists for the picture.
      const listing = await fetch(`${node.origin}/api/v1/expressions?repo=${encodeURIComponent(repo)}`)
      expect(listing.status).toBe(200)
      const { expressions } = (await listing.json()) as { expressions: Listed[] }
      const listed = expressions.find((item) => item.entry === 'picture')
      expect(listed, JSON.stringify(expressions.map((item) => item.entry))).toBeDefined()
      const id = listed!.id
      expect(listed).toMatchObject({ manifest: signed.manifest, release: signed.release, sequence: 0 })

      // Static: the files arrive, and the record names the closure and the manifest.
      expect(await run(['borrow', id, '--node', node.url, '--json'], host), errors()).toBe(0)
      const first = out()
      expect(first).toMatchObject({
        reference: { mode: '@static', entry: 'picture', manifest: signed.manifest, closure: id },
        added: ['control/glow', 'picture', 'words/swell'],
        node: node.url,
        repo,
      })
      expect(readFileSync(join(host, 'content/picture.pal'), 'utf8')).toBe('(rings :glow control/glow)\n')
      expect(readFileSync(join(host, 'content/control/glow.pal'), 'utf8')).toBe('(swell)\n')
      expect(readFileSync(join(host, 'content/words/swell.pal'), 'utf8')).toBe(SWELL)
      expect(readFileSync(join(host, 'content/tempo.pal'), 'utf8')).toBe('120\n')
      expect(readFileSync(join(host, first.record), 'utf8')).toBe(
        `{"borrowed":true,"mode":"@static","entry":"picture","manifest":"${signed.manifest}","closure":"${id}"}`,
      )

      // Dynamic: the trust file of the person, from the project file and the key log, as verify makes it.
      const project = readProjectFile(root)!
      const identity = await loadIdentity(t.env.home)
      const trust = join(t.dir, 'my-trust.json')
      writeFileSync(
        trust,
        JSON.stringify(
          trustToJson({
            project: project.project,
            branch: project.branch,
            policy: project.policy!,
            logs: [identity.log],
          }),
        ),
      )
      expect(await run(['borrow', id, '--node', node.url, '--trust', trust, '--json'], host), errors()).toBe(0)
      const second = out()
      expect(second.reference).toEqual({
        mode: '@dynamic',
        entry: 'picture',
        manifest: signed.manifest,
        closure: id,
        project: project.project,
        branch: project.branch,
        release: signed.release,
        sequence: 0,
      })
      expect(second).toMatchObject({ added: [], changed: [], node: node.url, repo })
      expect(readdirSync(join(host, 'statements')).toSorted()).toEqual(
        [first.record, second.record].map((file: string) => file.slice('statements/'.length)).toSorted(),
      )

      // The same part by its closure2 ID. The node lists it only when the request asks for version 2. The tool
      // compares it with the closure2 ID that it calculates here, and the record holds the version of today.
      const second2 = await fetch(`${node.origin}/api/v1/expressions?closure=2&repo=${encodeURIComponent(repo)}`)
      expect(second2.status).toBe(200)
      const listed2 = ((await second2.json()) as { expressions: Listed[] }).expressions.find(
        (item) => item.entry === 'picture',
      )
      expect(listed2?.id).toMatch(/^closure2:[0-9a-f]{64}$/)
      expect(expressions.every((item) => item.id.startsWith('closure1:'))).toBe(true)
      expect(await run(['borrow', listed2!.id, '--node', node.url, '--dry-run', '--json'], host), errors()).toBe(0)
      expect(out()).toMatchObject({
        reference: { mode: '@static', entry: 'picture', manifest: signed.manifest, closure: id },
        added: [],
        changed: [],
      })
      // A closure2 ID that the node does not have.
      const wrong = listed2!.id.replace(/.$/, (last) => (last === '0' ? '1' : '0'))
      expect(await run(['borrow', wrong, '--node', node.url], host)).toBe(1)
      expect(errors()).toContain('The node has no expression with this ID.')

      // An ID that the node does not have.
      expect(await run(['borrow', 'closure1:' + '0'.repeat(64), '--node', node.url], host)).toBe(1)
      expect(errors()).toContain('The node has no expression with this ID.')
    } finally {
      await node.stop()
    }
  }, 120_000)
})
