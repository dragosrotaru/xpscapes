/**
 * `xpscapes publish` the whole way against the REAL node: `apps/node/src/app.ts` of this repository, or the app
 * that `XPSCAPES_NODE_APP=<path>` names. When that file is not there, the test does not run.
 *
 * The node runs in this process on 127.0.0.1, on a port that the system chooses. Each client call is
 * asynchronous, so that the node can answer.
 */
import { execFile } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ROOT } from '../../deps.ts'
import { start } from '../../main.ts'
import { makeScape, testEnv, type TestEnv } from '../../testing.ts'
import { sshKeygenSigner } from '../identity/_services/signer.ts'
import { writeScopeRecords, writeStoredRoot } from '../scope/_repo/store.ts'
import { parseRootJson } from '../scope/_schemas/files.ts'
import { fromBase64 } from '../shared/_domain/bytes.ts'
import type { Env } from '../shared/_domain/env.ts'

const exec = promisify(execFile)
const app = process.env.XPSCAPES_NODE_APP ?? join(ROOT, 'apps', 'node', 'src', 'app.ts')

type RealNode = {
  startNode(options: {
    dataDir: string
    host: string
    port: number
    requireHardware: boolean
    rootsPath?: string
  }): Promise<{
    url: string
    origin: string
    syncAllFromPeer(
      peerUrl: string,
    ): Promise<{ results: readonly { repo: string; syncedReleases: number }[]; errors: readonly unknown[] }>
    stop(): Promise<void>
  }>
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

  it('publishes a scoped role project (software:xpscapes-cli) without a policy in xpscapes.json', async () => {
    const sent: string[] = []
    const baseEnv: Env = {
      ...t.env,
      signer: sshKeygenSigner({ vars: t.env.vars, terminal: false, io: t.io }),
      now: () => new Date(),
      fetch: (input, init) => {
        sent.push(`${init?.method ?? 'GET'} ${String(input)}`)
        return globalThis.fetch(input, init)
      },
    }
    const runWith = async (envOverride: Partial<Env>, argv: string[], cwd: string) => {
      t.io.stdout.length = 0
      t.io.stderr.length = 0
      return start(argv, { ...baseEnv, ...envOverride, cwd })
    }
    const out = () => JSON.parse(t.io.stdout.join('\n'))
    const errors = () => t.io.stderr.join('\n')
    const git = (cwd: string, ...args: string[]) => exec('git', args, { cwd, env: { ...t.env.vars } })

    const keys = join(t.dir, 'role-keys')
    mkdirSync(keys, { recursive: true })
    for (const name of ['owner', 'owner-rec', 'head', 'head-rec'])
      await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', join(keys, name)])

    const headHome = join(t.dir, 'head-home')
    mkdirSync(headHome, { recursive: true })
    expect(
      await runWith(
        {},
        ['init', '--software', '--key', join(keys, 'owner'), '--recovery', join(keys, 'owner-rec.pub')],
        t.dir,
      ),
      errors(),
    ).toBe(0)
    expect(
      await runWith(
        { home: headHome },
        ['init', '--software', '--key', join(keys, 'head'), '--recovery', join(keys, 'head-rec.pub')],
        t.dir,
      ),
      errors(),
    ).toBe(0)

    const cerDir = join(t.dir, 'ceremony')
    mkdirSync(cerDir, { recursive: true })
    const rootJsonPath = join(cerDir, 'root.json')
    expect(
      await runWith(
        {},
        [
          'scope',
          'root',
          'xpscapes',
          'root',
          '--heads',
          join(headHome, 'identity', 'keylog.json'),
          '--out',
          rootJsonPath,
        ],
        cerDir,
      ),
      errors(),
    ).toBe(0)
    const parsedRoot = await parseRootJson(readFileSync(rootJsonPath, 'utf8'), rootJsonPath)
    const rootsPath = join(cerDir, 'roots.json')
    writeFileSync(rootsPath, JSON.stringify({ v: 1, roots: [parsedRoot.bootstrap] }))

    expect(
      await runWith(
        {},
        [
          'scope',
          'grant',
          'software:xpscapes-cli',
          'main',
          '--delegate',
          'me',
          '--days',
          '365',
          '--root',
          rootJsonPath,
          '--offline',
          '--json',
        ],
        cerDir,
      ),
      errors(),
    ).toBe(0)
    const grantOut = out() as { file: string; id: string }
    const grantPath = join(cerDir, grantOut.file)
    expect(
      await runWith(
        {},
        ['owners', 'approve', grantPath, '--with', join(keys, 'owner-rec'), '--root', rootJsonPath, '--offline'],
        cerDir,
      ),
      errors(),
    ).toBe(0)
    const grantJson = JSON.parse(readFileSync(grantPath, 'utf8')) as { record: string }
    const grantBytes = fromBase64(grantJson.record)

    // Store root + grant in owner's local scope cache so sign/publish can walk the live grant.
    await writeStoredRoot(baseEnv.home, 'software:xpscapes-cli', 'main', parsedRoot.bootstrap)
    writeScopeRecords(baseEnv.home, 'software:xpscapes-cli', 'main', [grantBytes])

    // Root-acts channel for the head signer.
    const chanDir = join(t.dir, 'root-acts')
    mkdirSync(join(chanDir, 'records'), { recursive: true })
    mkdirSync(join(chanDir, 'logs'), { recursive: true })
    copyFileSync(rootJsonPath, join(chanDir, 'root.json'))
    copyFileSync(grantPath, join(chanDir, 'records', 'grant.json'))
    copyFileSync(join(baseEnv.home, 'identity', 'keylog.json'), join(chanDir, 'logs', 'owner.json'))
    copyFileSync(join(headHome, 'identity', 'keylog.json'), join(chanDir, 'logs', 'head.json'))
    await git(chanDir, 'init', '--initial-branch=main')
    await git(chanDir, 'config', 'user.name', 'Test')
    await git(chanDir, 'config', 'user.email', 'test@example.com')
    await git(chanDir, 'add', '-A')
    await git(chanDir, 'commit', '-m', 'root-acts')

    const { startNode } = (await import(app)) as RealNode
    const node = await startNode({
      dataDir: join(t.dir, 'role-node-data'),
      host: '127.0.0.1',
      port: 0,
      requireHardware: false,
      rootsPath,
    })
    try {
      expect(
        await runWith(
          { home: headHome },
          [
            'scope',
            'head',
            '--channel',
            chanDir,
            '--root',
            join(chanDir, 'root.json'),
            '--node',
            node.url,
            '--days',
            '14',
          ],
          chanDir,
        ),
        errors(),
      ).toBe(0)

      // Role project folder with NO policy in xpscapes.json.
      const roleDir = join(t.dir, 'software-xpscapes-cli')
      mkdirSync(join(roleDir, 'content'), { recursive: true })
      mkdirSync(join(roleDir, 'statements'), { recursive: true })
      writeFileSync(join(roleDir, 'scape.pal'), '(scape "XP Scapes CLI")\n')
      writeFileSync(
        join(roleDir, 'xpscapes.json'),
        JSON.stringify(
          { v: 1, project: 'software:xpscapes-cli', branch: 'main', repo: 'software-xpscapes-cli.git' },
          null,
          2,
        ),
      )
      writeFileSync(join(roleDir, 'statements', 'software.json'), JSON.stringify({ v: 1, version: '0.3.0' }))
      await git(roleDir, 'init', '--initial-branch=main')
      await git(roleDir, 'config', 'user.name', 'Test')
      await git(roleDir, 'config', 'user.email', 'test@example.com')
      await git(roleDir, 'add', '-A')
      await git(roleDir, 'commit', '-m', 'initial')

      const envWithRoot = { bootstrap: parsedRoot.hex }
      expect(await runWith(envWithRoot, ['sign', '--json'], roleDir), errors()).toBe(0)
      const signed = out() as { release: string; package: string; proof: string }

      expect(
        await runWith(
          envWithRoot,
          ['publish', signed.package, '--proof', signed.proof, '--node', node.url, '--json'],
          roleDir,
        ),
        errors(),
      ).toBe(0)
      const published = out() as { release: string; state: string; repo: string }
      expect(published).toMatchObject({ release: signed.release, state: 'created', repo: 'software-xpscapes-cli' })

      // Second run is idempotent with zero writes.
      sent.length = 0
      expect(
        await runWith(
          envWithRoot,
          ['publish', signed.package, '--proof', signed.proof, '--node', node.url, '--json'],
          roleDir,
        ),
        errors(),
      ).toBe(0)
      expect(out().state).toBe('present')
      expect(sent.filter((call) => !call.startsWith('GET '))).toEqual([])
    } finally {
      await node.stop()
    }
  }, 120_000)

  it('publishes with zero extra signing prompts during publish and federates release-created repos to a peer mirror', async () => {
    let signCalls = 0
    const baseSigner = sshKeygenSigner({ vars: t.env.vars, terminal: false, io: t.io })
    const countingSigner = {
      holds: (k: Parameters<typeof baseSigner.holds>[0]) => baseSigner.holds(k),
      refusal: baseSigner.refusal,
      async sign(k: Parameters<typeof baseSigner.sign>[0], ns: string, bytes: Uint8Array) {
        signCalls++
        return baseSigner.sign(k, ns, bytes)
      },
    }
    const env: Env = {
      ...t.env,
      signer: countingSigner,
      now: () => new Date(),
      fetch: globalThis.fetch,
    }
    const run = async (argv: string[], cwd: string) => {
      t.io.stdout.length = 0
      t.io.stderr.length = 0
      return start(argv, { ...env, cwd })
    }
    const out = () => JSON.parse(t.io.stdout.join('\n'))
    const errors = () => t.io.stderr.join('\n')

    const keys = join(t.dir, 'keys')
    for (const name of ['device', 'paper'])
      await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'test', '-f', join(keys, name)])
    expect(
      await run(['init', '--software', '--key', join(keys, 'device'), '--recovery', join(keys, 'paper.pub')], t.dir),
      errors(),
    ).toBe(0)
    const { root } = makeScape(t, 'one-touch-scape')
    expect(await run(['sign', '--json'], root), errors()).toBe(0)
    const signed = out() as { release: string; package: string; proof: string }

    const { startNode } = (await import(app)) as RealNode
    const primary = await startNode({
      dataDir: join(t.dir, 'node-primary'),
      host: '127.0.0.1',
      port: 0,
      requireHardware: false,
    })
    const mirrorNode = await startNode({
      dataDir: join(t.dir, 'node-mirror'),
      host: '127.0.0.1',
      port: 0,
      requireHardware: false,
    })
    try {
      // Reset sign counter right before publish: publish MUST require 0 additional signatures!
      signCalls = 0
      expect(
        await run(['publish', signed.package, '--proof', signed.proof, '--node', primary.url, '--json'], root),
        errors(),
      ).toBe(0)
      expect(signCalls).toBe(0)
      const pub = out() as { release: string; state: string; repo: string }
      expect(pub).toMatchObject({ release: signed.release, state: 'created', repo: 'one-touch-scape' })

      // Verify peer mirror independently validates kind:"release-v1" creationProof and syncs the full repo & release!
      const sync = await mirrorNode.syncAllFromPeer(primary.url)
      expect(sync.errors).toEqual([])
      expect(sync.results.some((r) => r.repo === 'one-touch-scape' && r.syncedReleases === 1)).toBe(true)

      const mirroredReleases = await fetch(`${mirrorNode.origin}/api/v1/repos/one-touch-scape/releases`)
      expect(mirroredReleases.status).toBe(200)
      const body = (await mirroredReleases.json()) as { releases: { id: string; scapeUrl: string }[] }
      expect(body.releases.map((r) => r.id)).toEqual([signed.release])
      const mirroredScape = await fetch(new URL(body.releases[0]!.scapeUrl, mirrorNode.origin))
      expect(mirroredScape.status).toBe(200)
      expect(Buffer.from(await mirroredScape.arrayBuffer()).equals(readFileSync(signed.package))).toBe(true)
    } finally {
      await mirrorNode.stop()
      await primary.stop()
    }
  }, 60_000)
})
