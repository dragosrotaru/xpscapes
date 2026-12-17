import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { KEYLOG_NAMESPACE, RELEASE_NAMESPACE, encodeEntry, encodeRelease, recordId } from '../../deps.ts'
import { testKey } from '../../deps.testing.ts'
import { start } from '../../main.ts'
import { testEnv, type TestEnv } from '../../testing.ts'
import { inceptionEntry } from '../identity/_domain/entry.ts'
import { readKeyFile, type KeyFile } from '../identity/_domain/keys.ts'
import { checkpointFile, saveIdentity } from '../identity/_repo/home.ts'
import { signChecked, sshKeygenSigner, type Signer } from '../identity/_services/signer.ts'
import { packFolder } from '../package/pack.ts'
import { proofToJson } from '../release/_schemas/proof.ts'
import { writeProjectFile } from '../scape/_repo/folder.ts'
import { makePolicy, type Project } from '../scape/_schemas/project.ts'
import type { Env } from '../shared/_domain/env.ts'
import { startFakeNode, type FakeNode, type Recorded } from './testing.ts'

const exec = promisify(execFile)
const REPO = 'night-walk.git'

let t: TestEnv
let node: FakeNode | undefined

beforeEach(() => {
  t = testEnv()
})
afterEach(async () => {
  await node?.stop()
  node = undefined
  t.cleanup()
})

type Fixture = {
  env: Env
  scape: string
  packageFile: string
  proofFile: string
  person: string
  project: Project
  /** The ID of the release. */
  id: string
  manifest: string
  commit: string
}

/**
 * A person with an identity, a Scape folder with a project file, a package and a signed proof. `real` uses a
 * real Ed25519 key file and the real ssh-keygen, so that Git can sign a push. `git` commits the Scape.
 */
async function fixture(options: { real?: boolean; git?: boolean; commit?: string; manifest?: string } = {}) {
  let key: KeyFile
  let signer: Signer = t.env.signer
  if (options.real) {
    const path = join(t.dir, 'keys', 'real')
    await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path], { env: { ...t.env.vars } })
    key = readKeyFile(path)
    signer = sshKeygenSigner({ vars: t.env.vars, terminal: false, io: t.io })
  } else key = t.hardware('primary')

  const entry = await inceptionEntry([key.line], [testKey().publicKey])
  const bytes = encodeEntry(entry)
  const log = [{ bytes, signatures: [await signChecked(signer, key, KEYLOG_NAMESPACE, bytes)] }]
  const person = await recordId('keylog1', bytes)
  saveIdentity(t.env.home, { person, label: 'Test', primaryKeyPath: key.path, nodes: [] }, log)

  const scape = join(t.dir, 'night')
  mkdirSync(join(scape, 'content'), { recursive: true })
  writeFileSync(join(scape, 'scape.pal'), '(scape "Night Walk")\n')
  writeFileSync(join(scape, 'content', 'tempo.pal'), '96\n')
  const project: Project = {
    v: 1,
    project: 'project1:' + '1'.repeat(32),
    branch: 'main',
    repo: REPO,
    policy: makePolicy({ owners: [person], threshold: 1 }),
  }
  writeProjectFile(scape, project)
  let commit = options.commit ?? 'a'.repeat(40)
  if (options.git) {
    const git = (...args: string[]) => exec('git', args, { cwd: scape, env: { ...t.env.vars } })
    await git('init', '--quiet', '-b', 'main')
    await git('add', '--all')
    await git('commit', '--quiet', '-m', 'Night Walk')
    commit = options.commit ?? (await git('rev-parse', 'HEAD')).stdout.trim()
  }

  const packed = await packFolder(scape)
  const manifest = options.manifest ?? packed.id
  const release = encodeRelease({
    v: 1,
    kind: 'release',
    project: project.project,
    branch: project.branch,
    commit: { algorithm: 'sha1', id: commit },
    manifest,
    previous: null,
    sequence: 0,
    policy: project.policy!.id,
    signers: [{ person, keylog: person }],
  })
  const signature = await signChecked(signer, key, RELEASE_NAMESPACE, release)
  const proofFile = join(t.dir, 'night.proof.json')
  writeFileSync(
    proofFile,
    JSON.stringify(proofToJson({ bytes: release, signatures: [{ person, key: key.line, signature }] })),
  )
  const packageFile = join(t.dir, 'night.scape')
  writeFileSync(packageFile, packed.data)
  const made: Fixture = {
    env: { ...t.env, cwd: scape, signer, fetch: globalThis.fetch },
    scape,
    packageFile,
    proofFile,
    person,
    project,
    id: await recordId('stmt1', release),
    manifest: packed.id,
    commit,
  }
  return made
}

const publish = (f: Fixture, ...argv: string[]) =>
  start(['publish', f.packageFile, '--proof', f.proofFile, '--node', node?.url ?? 'http://127.0.0.1:9', ...argv], f.env)
const errors = () => t.io.stderr.join('\n')
const output = () => JSON.parse(t.io.stdout.join('\n'))
const calls = (n: FakeNode) => n.requests.map((r) => `${r.method} ${r.path}`)
const checkpoint = (f: Fixture) => checkpointFile(t.env.home, f.project.project, f.project.branch)
const isRelease = (r: Recorded) => r.method === 'POST' && r.path === `/api/v1/repos/${REPO}/releases`

async function bareHead(gitRoot: string): Promise<string | undefined> {
  try {
    const { stdout } = await exec('git', ['-C', join(gitRoot, REPO), 'rev-parse', '--verify', 'refs/heads/main'], {
      env: { ...t.env.vars },
    })
    return stdout.trim()
  } catch {
    return undefined
  }
}

async function gitNode(): Promise<{ node: FakeNode; gitRoot: string }> {
  const gitRoot = join(t.dir, 'served')
  mkdirSync(gitRoot)
  node = await startFakeNode({ gitRoot })
  return { node, gitRoot }
}

describe('xpscapes publish', () => {
  it('sends the key log, the repository, a signed push and the release, then remembers the release', async () => {
    const { node: served, gitRoot } = await gitNode()
    const f = await fixture({ real: true, git: true })
    expect(await publish(f, '--json'), errors()).toBe(0)

    expect(calls(served)).toEqual([
      'GET /health',
      `GET /api/v1/identities/${encodeURIComponent(f.person)}`,
      'POST /api/v1/identities',
      `GET /api/v1/repos/${REPO}/releases`,
      'POST /api/v1/repos',
      `POST /api/v1/repos/${REPO}/releases`,
      `GET /api/v1/repos/${REPO}/releases`,
    ])
    // The client sends only the fields that the protocol names.
    const [create] = served.requests.filter((r) => r.path === '/api/v1/repos')
    expect(Object.keys(create!.body as object).toSorted()).toEqual([
      'key',
      'keylog',
      'owner',
      'requestBytes',
      'signature',
    ])
    expect(Object.keys(served.requests.find(isRelease)!.body as object).toSorted()).toEqual([
      'packageBase64',
      'policy',
      'proof',
    ])

    expect(served.identities.has(f.person)).toBe(true)
    expect(served.repos.get(REPO)?.owner).toBe(f.person)
    expect(served.repos.get(REPO)?.releases.map((r) => r.id)).toEqual([f.id])
    expect(await bareHead(gitRoot)).toBe(f.commit)

    const result = output()
    expect(result).toMatchObject({ release: f.id, state: 'created', manifest: f.manifest, commit: f.commit })
    expect(result.package).toBe(`${served.url}/api/v1/repos/${REPO}/packages/${f.manifest.slice(7)}.scape`)
    expect(result.proof).toBe(`${served.url}/api/v1/repos/${REPO}/proofs/${f.id.slice(6)}.proof.json`)
    expect(JSON.parse(readFileSync(checkpoint(f), 'utf8'))).toEqual({
      id: f.id,
      sequence: 0,
      manifest: f.manifest,
      updatedAt: '2027-01-02T03:04:05.000Z',
    })
  }, 60_000)

  it('runs again with no change: the node holds the release already', async () => {
    const { node: served, gitRoot } = await gitNode()
    const f = await fixture({ real: true, git: true })
    expect(await publish(f), errors()).toBe(0)
    const saved = readFileSync(checkpoint(f), 'utf8')
    served.requests.length = 0
    t.io.stdout.length = 0

    expect(await publish(f, '--json'), errors()).toBe(0)
    expect(output().state).toBe('duplicate')
    expect(calls(served)).toEqual([
      'GET /health',
      `GET /api/v1/identities/${encodeURIComponent(f.person)}`,
      `GET /api/v1/repos/${REPO}/releases`,
      `POST /api/v1/repos/${REPO}/releases`,
      `GET /api/v1/repos/${REPO}/releases`,
    ])
    expect(served.repos.get(REPO)?.releases).toHaveLength(1)
    expect(await bareHead(gitRoot)).toBe(f.commit)
    expect(readFileSync(checkpoint(f), 'utf8')).toBe(saved)
  }, 60_000)

  it('shows the plan with --dry-run and sends only the health check', async () => {
    node = await startFakeNode()
    const f = await fixture({ git: true })
    expect(await publish(f, '--dry-run', '--json'), errors()).toBe(0)
    expect(calls(node)).toEqual(['GET /health'])
    expect(output()).toMatchObject({
      dryRun: true,
      person: f.person,
      repo: REPO,
      gitRef: 'refs/heads/main',
      gitUrl: `${node.url}/git/${REPO}`,
      release: f.id,
      manifest: f.manifest,
    })
    expect(existsSync(checkpoint(f))).toBe(false)
  })

  it('sends nothing when the release fails the local check', async () => {
    node = await startFakeNode()
    const f = await fixture({ manifest: 'sha256:' + '0'.repeat(64) })
    expect(await publish(f, '--no-git')).toBe(1)
    expect(errors()).toContain('another package')
    expect(errors()).toContain('The step "local check" failed. It is safe to run xpscapes publish again.')
    expect(node.requests).toEqual([])
  })

  it('refuses a project file with no policy before any request', async () => {
    node = await startFakeNode()
    const f = await fixture()
    const { policy: _, ...bare } = f.project
    writeProjectFile(f.scape, bare)
    expect(await publish(f, '--no-git')).toBe(1)
    expect(errors()).toContain('Run xpscapes sign first')
    expect(node.requests).toEqual([])
  })

  it('refuses a node with another protocol', async () => {
    node = await startFakeNode({ protocol: 'other-node@1' })
    const f = await fixture()
    expect(await publish(f, '--no-git')).toBe(1)
    expect(errors()).toContain('other-node@1')
    expect(calls(node)).toEqual(['GET /health'])
  })

  it('refuses a plain http address that is not on this computer', async () => {
    const f = await fixture()
    const sent: string[] = []
    const env: Env = {
      ...f.env,
      fetch: async (input) => {
        sent.push(String(input))
        throw Error('The test has no network.')
      },
    }
    const argv = ['publish', f.packageFile, '--proof', f.proofFile, '--no-git', '--node', 'http://node.example.org']
    expect(await start(argv, env)).toBe(2)
    expect(errors()).toContain('must use https')
    expect(sent).toEqual([])
  })

  it('refuses a package over the size of one request before any write', async () => {
    node = await startFakeNode()
    const f = await fixture()
    writeFileSync(f.packageFile, new Uint8Array(11 * 1024 * 1024 + 1))
    expect(await publish(f, '--no-git')).toBe(1)
    expect(errors()).toContain('at most 11534336 bytes')
    expect(errors()).toContain('separate upload')
    expect(node.requests).toEqual([])
  })

  it('stops with the text of the node when the node refuses the release, and keeps no checkpoint', async () => {
    node = await startFakeNode({
      answer: (r) => (isRelease(r) ? { status: 403, body: { error: 'This node takes no release today.' } } : undefined),
    })
    const f = await fixture()
    expect(await publish(f, '--no-git')).toBe(1)
    expect(errors()).toContain('This node takes no release today')
    expect(errors()).toContain('The step "release" failed')
    expect(existsSync(checkpoint(f))).toBe(false)
  })

  it('refuses a HEAD that is not the commit of the release before the push', async () => {
    node = await startFakeNode()
    const f = await fixture({ git: true, commit: 'b'.repeat(40) })
    expect(await publish(f)).toBe(1)
    expect(errors()).toContain('Check out the commit of the release, or sign a new release.')
    expect(node.requests).toEqual([])
  })

  it('skips the push with --no-git', async () => {
    const { node: served, gitRoot } = await gitNode()
    const f = await fixture()
    expect(await publish(f, '--no-git'), errors()).toBe(0)
    expect(served.repos.get(REPO)?.releases.map((r) => r.id)).toEqual([f.id])
    expect(existsSync(join(gitRoot, REPO))).toBe(true)
    expect(await bareHead(gitRoot)).toBeUndefined()
    expect(existsSync(checkpoint(f))).toBe(true)
  })

  it('refuses a node that lists another manifest for the release at the end', async () => {
    node = await startFakeNode({
      answer: (r, n) => {
        const stored = n.repos.get(REPO)?.releases
        if (r.method !== 'GET' || !r.path.endsWith('/releases') || !stored?.length) return undefined
        return { status: 200, body: { releases: stored.map((s) => ({ ...s, manifest: 'sha256:' + 'f'.repeat(64) })) } }
      },
    })
    const f = await fixture()
    expect(await publish(f, '--no-git')).toBe(1)
    expect(errors()).toContain('another manifest')
    expect(errors()).toContain('The step "confirmation" failed')
    expect(existsSync(checkpoint(f))).toBe(false)
  })

  it('refuses a repository name that someone else holds', async () => {
    node = await startFakeNode({
      answer: (r) => (r.method === 'POST' && r.path === '/api/v1/repos' ? { status: 409, body: {} } : undefined),
    })
    const f = await fixture()
    expect(await publish(f, '--no-git')).toBe(1)
    expect(errors()).toContain(`The name ${REPO} is taken on this node by someone else.`)
    expect(node.requests.some(isRelease)).toBe(false)
  })

  it('refuses a node that holds a key log that conflicts with yours', async () => {
    node = await startFakeNode({
      answer: (r) =>
        r.method === 'POST' && r.path === '/api/v1/identities'
          ? { status: 409, body: { error: 'Key log conflict compared to stored head.' } }
          : undefined,
    })
    const f = await fixture()
    expect(await publish(f, '--no-git')).toBe(1)
    expect(errors()).toContain('conflicts with yours')
    expect(calls(node)).not.toContain('POST /api/v1/repos')
  })
})
