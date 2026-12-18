import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  KEYLOG_NAMESPACE,
  RELEASE_NAMESPACE,
  decodeRecord,
  encodeEntry,
  encodeRelease,
  recordId,
  verifyLog,
} from '../../deps.ts'
import { testKey } from '../../deps.testing.ts'
import { start } from '../../main.ts'
import { addContact, testEnv, type TestEnv } from '../../testing.ts'
import { inceptionEntry } from '../identity/_domain/entry.ts'
import { readKeyFile, type KeyFile } from '../identity/_domain/keys.ts'
import { checkpointFile, saveIdentity } from '../identity/_repo/home.ts'
import { signChecked, sshKeygenSigner, type Signer } from '../identity/_services/signer.ts'
import { packFolder } from '../package/pack.ts'
import { proofToJson } from '../release/_schemas/proof.ts'
import { writeProjectFile } from '../scape/_repo/folder.ts'
import { makePolicy, type Project } from '../scape/_schemas/project.ts'
import { fromBase64, toBase64 } from '../shared/_domain/bytes.ts'
import type { Env } from '../shared/_domain/env.ts'
import { startFakeNode, type FakeNode, type FakeNodeOptions, type Recorded } from './testing.ts'

const exec = promisify(execFile)
const REPO = 'night-walk.git'
const NAME = 'night-walk'
const API = `/api/v1/repos/${NAME}`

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

/** A stand-in node with the clock of the test, so that a request for a repository is in its clock window. */
async function fake(options: FakeNodeOptions = {}): Promise<FakeNode> {
  node = await startFakeNode({ now: t.env.now, ...options })
  return node
}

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
  /** The other owner, when the policy has two. */
  other?: string
  /** The number of signatures that the signer of the fixture made after the fixture was ready. */
  signatures: () => number
}

/** A key log of one device key. */
async function keyLog(signer: Signer, key: KeyFile) {
  const entry = await inceptionEntry([key.line], [testKey().publicKey])
  const bytes = encodeEntry(entry)
  const log = [{ bytes, signatures: [await signChecked(signer, key, KEYLOG_NAMESPACE, bytes)] }]
  return { log, person: await recordId('keylog1', bytes) }
}

/**
 * A person with an identity, a Scape folder with a project file, a package and a signed proof. `real` uses a
 * real Ed25519 key file and the real ssh-keygen, so that Git can sign a push. `software` uses a test key file in
 * place of a hardware key. `git` commits the Scape. `other` adds a second owner to the policy: as a contact, or
 * missing from the contacts.
 */
async function fixture(
  options: {
    real?: boolean
    software?: boolean
    git?: boolean
    commit?: string
    manifest?: string
    other?: 'contact' | 'missing'
  } = {},
): Promise<Fixture> {
  let key: KeyFile
  let signer: Signer = t.env.signer
  if (options.real) {
    const path = join(t.dir, 'keys', 'real')
    await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path], { env: { ...t.env.vars } })
    key = readKeyFile(path)
    signer = sshKeygenSigner({ vars: t.env.vars, terminal: false, io: t.io })
  } else key = options.software ? t.software('primary') : t.hardware('primary')

  const { log, person } = await keyLog(signer, key)
  saveIdentity(t.env.home, { person, label: 'Test', primaryKeyPath: key.path, nodes: [] }, log)

  let other: string | undefined
  if (options.other) {
    const otherKey = t.hardware('other')
    const made = await keyLog(t.env.signer, otherKey)
    other = made.person
    if (options.other === 'contact') {
      const checked = await verifyLog(made.log)
      if (checked.status !== 'valid') throw Error('The key log of the other owner is not valid.')
      const config = { person: other, label: 'Other', primaryKeyPath: otherKey.path, nodes: [] }
      addContact(t.env.home, { config, log: made.log, state: checked.state })
    }
  }

  const scape = join(t.dir, 'night')
  mkdirSync(join(scape, 'content'), { recursive: true })
  writeFileSync(join(scape, 'scape.pal'), '(scape "Night Walk")\n')
  writeFileSync(join(scape, 'content', 'tempo.pal'), '96\n')
  const project: Project = {
    v: 1,
    project: 'project1:' + '1'.repeat(32),
    branch: 'main',
    repo: REPO,
    policy: makePolicy({ owners: other ? [person, other] : [person], threshold: 1 }),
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
  const release = encodeRelease({
    v: 1,
    kind: 'release',
    project: project.project,
    branch: project.branch,
    commit: { algorithm: 'sha1', id: commit },
    manifest: options.manifest ?? packed.id,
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

  let signatures = 0
  const counted: Signer = {
    sign: (...args) => {
      signatures++
      return signer.sign(...args)
    },
  }
  return {
    env: { ...t.env, cwd: scape, signer: counted, fetch: globalThis.fetch },
    scape,
    packageFile,
    proofFile,
    person,
    project,
    id: await recordId('stmt1', release),
    manifest: packed.id,
    commit,
    ...(other ? { other } : {}),
    signatures: () => signatures,
  }
}

const publish = (f: Fixture, ...argv: string[]) =>
  start(['publish', f.packageFile, '--proof', f.proofFile, '--node', node?.url ?? 'http://127.0.0.1:9', ...argv], f.env)
const errors = () => t.io.stderr.join('\n')
const output = () => JSON.parse(t.io.stdout.join('\n'))
const calls = (n: FakeNode) => n.requests.map((r) => `${r.method} ${r.path}`)
const writes = (n: FakeNode) => n.requests.filter((r) => r.method !== 'GET')
const checkpoint = (f: Fixture) => checkpointFile(t.env.home, f.project.project, f.project.branch)
const is = (method: string, path: string) => (r: Recorded) => r.method === method && r.path === path
const isRelease = is('POST', `${API}/releases`)
const hex = (id: string) => id.slice(id.indexOf(':') + 1)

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
  return { node: await fake({ gitRoot }), gitRoot }
}

describe('xpscapes publish', () => {
  it('sends the key log, the repository, a signed push, the package and the release, then remembers it', async () => {
    const { node: served, gitRoot } = await gitNode()
    const f = await fixture({ real: true, git: true })
    expect(await publish(f, '--json'), errors()).toBe(0)

    expect(calls(served)).toEqual([
      'GET /api/v1/health',
      `GET ${API}/meta`,
      `GET ${API}`,
      `GET /api/v1/identities/${encodeURIComponent(f.person)}`,
      'POST /api/v1/identities',
      'POST /api/v1/repos',
      `POST ${API}/uploads`,
      `PUT ${API}/packages/${hex(f.manifest)}.scape`,
      `POST ${API}/releases`,
      `GET ${API}/releases/${hex(f.id)}`,
      `GET ${API}/proofs/${hex(f.id)}.proof.json`,
    ])
    // The client sends only the fields that the protocol names.
    const create = served.requests.find(is('POST', '/api/v1/repos'))!.body as Record<string, Record<string, unknown>>
    expect(Object.keys(create).toSorted()).toEqual(['recordBytesBase64', 'signer'])
    expect(Object.keys(create.signer!).toSorted()).toEqual(['key', 'keylog', 'signature'])
    const record = decodeRecord(fromBase64(create.recordBytesBase64 as unknown as string)) as Record<string, unknown>
    expect(record).toEqual({
      v: 1,
      kind: 'repo-create',
      node: served.url,
      issued: '2027-01-02T03:04:05.000Z',
      name: NAME,
      owner: f.person,
      branch: 'main',
      project: f.project.project,
      releaseBranch: 'main',
      policy: { id: f.project.policy!.id, owners: [f.person], threshold: 1 },
    })
    expect(Object.keys(served.requests.find(is('POST', `${API}/uploads`))!.body as object)).toEqual(['proof'])
    expect(Object.keys(served.requests.find(isRelease)!.body as object)).toEqual(['proof'])

    expect(served.identities.has(f.person)).toBe(true)
    expect(served.repos.get(NAME)?.meta.owner).toBe(f.person)
    expect(served.repos.get(NAME)?.releases.map((r) => r.id)).toEqual([f.id])
    expect(await bareHead(gitRoot)).toBe(f.commit)

    expect(output()).toEqual({
      release: f.id,
      state: 'created',
      sequence: 0,
      manifest: f.manifest,
      node: served.url,
      repo: NAME,
      commit: f.commit,
      scapeUrl: `${served.url}${API}/scapes/${hex(f.id)}.scape`,
      proofUrl: `${served.url}${API}/proofs/${hex(f.id)}.proof.json`,
      trustUrl: `${served.url}${API}/trust/${hex(f.id)}.trust.json`,
      gitUrl: `${served.url}/git/${REPO}`,
      mirrorUrl: `${served.url}/mirrors/${REPO}`,
    })
    expect(JSON.parse(readFileSync(checkpoint(f), 'utf8'))).toMatchObject({
      id: f.id,
      sequence: 0,
      manifest: f.manifest,
      updatedAt: '2027-01-02T03:04:05.000Z',
      policy: expect.stringMatching(/^policy1:[0-9a-f]{64}$/),
    })
  }, 60_000)

  it('runs again with no write: the node holds the release already', async () => {
    const { node: served, gitRoot } = await gitNode()
    const f = await fixture({ real: true, git: true })
    expect(await publish(f), errors()).toBe(0)
    const saved = readFileSync(checkpoint(f), 'utf8')
    served.requests.length = 0
    t.io.stdout.length = 0
    const signed = f.signatures()

    expect(await publish(f, '--json'), errors()).toBe(0)
    expect(output().state).toBe('present')
    expect(calls(served)).toEqual([
      'GET /api/v1/health',
      `GET ${API}/meta`,
      `GET ${API}/releases/${hex(f.id)}`,
      `GET ${API}/releases/${hex(f.id)}`,
      `GET ${API}/proofs/${hex(f.id)}.proof.json`,
    ])
    expect(writes(served)).toEqual([])
    expect(f.signatures()).toBe(signed)
    expect(served.repos.get(NAME)?.releases).toHaveLength(1)
    expect(await bareHead(gitRoot)).toBe(f.commit)
    expect(readFileSync(checkpoint(f), 'utf8')).toBe(saved)
  }, 60_000)

  it('gives no upload ticket for a proof of a release that the node holds already, as the real node', async () => {
    // The real node (releases-service.ts, verifyFreshUploadProof) takes only a proof of release 0 for a new
    // branch or of the next release: an old public proof must not open uploads.
    const served = await fake()
    const f = await fixture()
    expect(await publish(f, '--no-git'), errors()).toBe(0)
    const sent = served.requests.find(is('POST', `${API}/uploads`))!.body
    const again = await fetch(served.url + `${API}/uploads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(sent),
    })
    expect(again.status).toBe(409)
  })

  it('shows the plan with --dry-run and sends only the health check', async () => {
    const served = await fake()
    const f = await fixture({ git: true })
    expect(await publish(f, '--dry-run', '--json'), errors()).toBe(0)
    expect(calls(served)).toEqual(['GET /api/v1/health'])
    expect(f.signatures()).toBe(0)
    expect(output()).toMatchObject({
      dryRun: true,
      person: f.person,
      repo: NAME,
      gitRef: 'refs/heads/main',
      gitUrl: `${served.url}/git/${REPO}`,
      release: f.id,
      manifest: f.manifest,
    })
    expect(existsSync(checkpoint(f))).toBe(false)
  })

  it('sends nothing when the release fails the local check', async () => {
    const served = await fake()
    const f = await fixture({ manifest: 'sha256:' + '0'.repeat(64) })
    expect(await publish(f, '--no-git')).toBe(1)
    expect(errors()).toContain('another package')
    expect(errors()).toContain('The step "local check" failed. It is safe to run xpscapes publish again.')
    expect(served.requests).toEqual([])
  })

  it('refuses a project file with no policy before any request', async () => {
    const served = await fake()
    const f = await fixture()
    const { policy: _, ...bare } = f.project
    writeProjectFile(f.scape, bare)
    expect(await publish(f, '--no-git')).toBe(1)
    expect(errors()).toContain('Run xpscapes sign first')
    expect(served.requests).toEqual([])
  })

  it('refuses a node with another protocol', async () => {
    const served = await fake({ protocol: 'other-node@1' })
    const f = await fixture()
    expect(await publish(f, '--no-git')).toBe(1)
    expect(errors()).toContain('other-node@1')
    expect(calls(served)).toEqual(['GET /api/v1/health'])
  })

  it('refuses a node that gives another address: nothing is signed and nothing is written', async () => {
    const served = await fake({ origin: 'https://node.example.org' })
    const f = await fixture()
    expect(await publish(f, '--no-git')).toBe(1)
    expect(errors()).toContain(
      `The node at ${served.url} says that its address is https://node.example.org. ` +
        'Give that address with --node if it is the node that you mean.',
    )
    expect(errors()).toContain('The step "node" failed')
    expect(calls(served)).toEqual(['GET /api/v1/health'])
    expect(f.signatures()).toBe(0)
    expect(existsSync(checkpoint(f))).toBe(false)
  })

  it('refuses a node that takes only hardware keys when the identity has none, before any write', async () => {
    const served = await fake({ requireHardware: true })
    const f = await fixture({ software: true })
    expect(await publish(f, '--no-git')).toBe(1)
    expect(errors()).toContain('takes only a person with a hardware key')
    expect(calls(served)).toEqual(['GET /api/v1/health'])
    expect(f.signatures()).toBe(0)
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

  it('refuses a package over the limit of the node before any write', async () => {
    const served = await fake({ maxPackageBytes: 100 })
    const f = await fixture()
    expect(await publish(f, '--no-git')).toBe(1)
    expect(errors()).toContain('takes at most 100 bytes')
    expect(calls(served)).toEqual(['GET /api/v1/health'])
  })

  it('refuses a repository of that name for another project, on a node with /meta and on an older node', async () => {
    const f = await fixture()
    for (const older of [false, true]) {
      const served = await fake({
        older,
        // A node with /meta gives the record without the index. An older node gives the record with it.
        answer: (r, n) =>
          is('GET', older ? API : `${API}/meta`)(r)
            ? {
                status: 200,
                body: {
                  name: NAME,
                  repoFile: REPO,
                  owner: 'keylog1:' + 'f'.repeat(64),
                  branch: 'main',
                  project: 'project1:' + '2'.repeat(32),
                  releaseBranch: 'main',
                  policy: { id: 'policy1:' + 'f'.repeat(64), owners: ['keylog1:' + 'f'.repeat(64)], threshold: 1 },
                  createdAt: '2027-01-01T00:00:00.000Z',
                  gitUrl: `${n.origin}/git/${REPO}`,
                  mirrorUrl: `${n.origin}/mirrors/${REPO}`,
                  ...(older
                    ? { releases: { repo: NAME, latest: null, releases: [] } }
                    : { latest: null, releaseCount: 0 }),
                },
              }
            : undefined,
      })
      t.io.stderr.length = 0
      expect(await publish(f, '--no-git')).toBe(1)
      expect(errors()).toContain(
        `The node has a repository named ${NAME} for another project. Change repo in xpscapes.json.`,
      )
      expect(calls(served)).toEqual(
        older ? ['GET /api/v1/health', `GET ${API}/meta`, `GET ${API}`] : ['GET /api/v1/health', `GET ${API}/meta`],
      )
      expect(f.signatures()).toBe(0)
      await served.stop()
      node = undefined
    }
  })

  it('registers the key log of a second owner from the contacts before it makes the repository', async () => {
    const served = await fake()
    const f = await fixture({ other: 'contact' })
    expect(await publish(f, '--no-git'), errors()).toBe(0)
    expect(calls(served).slice(0, 9)).toEqual([
      'GET /api/v1/health',
      `GET ${API}/meta`,
      `GET ${API}`,
      `GET /api/v1/identities/${encodeURIComponent(f.person)}`,
      'POST /api/v1/identities',
      `GET /api/v1/identities/${encodeURIComponent(f.other!)}`,
      'POST /api/v1/identities',
      'POST /api/v1/repos',
      `POST ${API}/uploads`,
    ])
    expect([...served.identities.keys()].toSorted()).toEqual([f.person, f.other].toSorted())
    expect(served.repos.get(NAME)?.meta.policy.owners).toEqual([f.person, f.other])
    expect(existsSync(checkpoint(f))).toBe(true)
  })

  it('names a second owner who is not in the contacts, and writes nothing', async () => {
    const served = await fake()
    const f = await fixture({ other: 'missing' })
    expect(await publish(f, '--no-git')).toBe(1)
    expect(errors()).toContain(`The node needs the key log of the owner ${f.other}, and it is not in your contacts.`)
    expect(errors()).toContain('The step "identities" failed')
    expect(writes(served)).toEqual([])
  })

  it('refuses an upload ticket for another manifest and sends no package', async () => {
    const served = await fake({
      answer: (r) =>
        is('POST', `${API}/uploads`)(r)
          ? { status: 201, body: { upload: 'abc', manifest: 'sha256:' + 'f'.repeat(64), manifestHex: 'f'.repeat(64) } }
          : undefined,
    })
    const f = await fixture()
    expect(await publish(f, '--no-git')).toBe(1)
    expect(errors()).toContain('upload ticket for another manifest')
    expect(errors()).toContain('The step "release" failed')
    expect(served.requests.some((r) => r.method === 'PUT' || isRelease(r))).toBe(false)
    expect(existsSync(checkpoint(f))).toBe(false)
  })

  it('refuses a release answer with another ID, and keeps no checkpoint', async () => {
    await fake({
      answer: (r, n) => {
        if (!isRelease(r)) return undefined
        const entry = {
          id: 'stmt1:' + 'e'.repeat(64),
          manifest: [...n.repos.get(NAME)!.staged.keys()].map((h) => 'sha256:' + h)[0],
          scapeUrl: `${API}/scapes/${'e'.repeat(64)}.scape`,
          proofUrl: `${API}/proofs/${'e'.repeat(64)}.proof.json`,
          trustUrl: `${API}/trust/${'e'.repeat(64)}.trust.json`,
        }
        return { status: 201, body: entry }
      },
    })
    const f = await fixture()
    expect(await publish(f, '--no-git')).toBe(1)
    expect(errors()).toContain('The node stores another release: stmt1:' + 'e'.repeat(64))
    expect(existsSync(checkpoint(f))).toBe(false)
  })

  it('stops with the text of the node when the node refuses the release, and keeps no checkpoint', async () => {
    await fake({
      answer: (r) =>
        isRelease(r) ? { status: 403, body: { error: 'This node takes no release\u001b[2J today.' } } : undefined,
    })
    const f = await fixture()
    expect(await publish(f, '--no-git')).toBe(1)
    expect(errors()).toContain('This node takes no release [2J today')
    expect(errors()).not.toContain('\u001b')
    expect(errors()).toContain('The step "release" failed')
    expect(existsSync(checkpoint(f))).toBe(false)
  })

  it('refuses a HEAD that is not the commit of the release before any request', async () => {
    const served = await fake()
    const f = await fixture({ git: true, commit: 'b'.repeat(40) })
    expect(await publish(f)).toBe(1)
    expect(errors()).toContain('Check out the commit of the release, or sign a new release.')
    expect(served.requests).toEqual([])
  })

  it('refuses a Scape inside a larger repository before any request: a push would send all of it', async () => {
    const served = await fake()
    const f = await fixture({ real: true, git: true })
    // The Scape loses its own repository and becomes a folder of a larger one.
    rmSync(join(f.scape, '.git'), { recursive: true })
    writeFileSync(join(t.dir, 'tax.txt'), 'private')
    const git = (...args: string[]) => exec('git', args, { cwd: t.dir, env: { ...t.env.vars } })
    await git('init', '--quiet', '-b', 'main')
    await git('add', 'night', 'tax.txt')
    await git('commit', '--quiet', '-m', 'Everything')
    expect(await publish(f)).toBe(1)
    expect(errors()).toContain('inside a larger Git repository')
    expect(served.requests).toEqual([])
    expect(existsSync(checkpoint(f))).toBe(false)
  })

  it('skips the push with --no-git: a node with Git then refuses a commit that it does not hold', async () => {
    const { node: served, gitRoot } = await gitNode()
    const f = await fixture({ git: true })
    expect(await publish(f, '--no-git')).toBe(1)
    expect(existsSync(join(gitRoot, REPO))).toBe(true)
    expect(await bareHead(gitRoot)).toBeUndefined()
    expect(errors()).toContain(`Release commit ${f.commit} is not reachable from refs/heads/main`)
    expect(served.repos.get(NAME)?.releases).toEqual([])
    expect(existsSync(checkpoint(f))).toBe(false)
  }, 60_000)

  it('refuses a node that lists another manifest for the release at the end', async () => {
    const served = await fake({
      answer: (r, n) => {
        const stored = n.repos.get(NAME)?.releases
        if (!is('GET', `${API}/releases/${hex(stored?.[0]?.id ?? '')}`)(r) || !stored?.length) return undefined
        return { status: 200, body: { ...stored[0], manifest: 'sha256:' + 'f'.repeat(64) } }
      },
    })
    const f = await fixture()
    expect(await publish(f, '--no-git')).toBe(1)
    expect(errors()).toContain('another manifest')
    expect(errors()).toContain('The step "confirmation" failed')
    expect(calls(served).at(-1)).toBe(`GET ${API}/releases/${hex(f.id)}`)
    expect(existsSync(checkpoint(f))).toBe(false)
  })

  it('refuses an older node that lists another manifest for the release at the end', async () => {
    const served = await fake({
      older: true,
      answer: (r, n) => {
        const stored = n.repos.get(NAME)?.releases
        if (!is('GET', `${API}/releases`)(r) || !stored?.length) return undefined
        const releases = stored.map((s) => ({ ...s, manifest: 'sha256:' + 'f'.repeat(64) }))
        return { status: 200, body: { repo: NAME, latest: releases.at(-1), releases } }
      },
    })
    const f = await fixture()
    expect(await publish(f, '--no-git')).toBe(1)
    expect(errors()).toContain('another manifest')
    expect(errors()).toContain('The step "confirmation" failed')
    expect(calls(served).slice(-2)).toEqual([`GET ${API}/releases/${hex(f.id)}`, `GET ${API}/releases`])
    expect(existsSync(checkpoint(f))).toBe(false)
  })

  it('refuses a stored proof that differs at the end, and keeps no checkpoint', async () => {
    await fake({
      answer: (r, n) => {
        if (r.method !== 'GET' || !r.path.startsWith(`${API}/proofs/`)) return undefined
        const proof = [...n.repos.get(NAME)!.proofs.values()][0]!
        const bytes = fromBase64(proof.bytes)
        bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1
        return { status: 200, body: { ...proof, bytes: toBase64(bytes) } }
      },
    })
    const f = await fixture()
    expect(await publish(f, '--no-git')).toBe(1)
    expect(errors()).toContain('The node serves another proof')
    expect(errors()).toContain('The step "confirmation" failed')
    expect(existsSync(checkpoint(f))).toBe(false)
  })

  it('refuses a repository name that someone took a moment ago', async () => {
    const served = await fake({
      answer: (r) => (is('POST', '/api/v1/repos')(r) ? { status: 409, body: {} } : undefined),
    })
    const f = await fixture()
    expect(await publish(f, '--no-git')).toBe(1)
    expect(errors()).toContain(`Another person took the name ${NAME} on this node a moment ago.`)
    expect(served.requests.filter((r) => r.path.startsWith(`${API}/`)).map((r) => r.path)).toEqual([`${API}/meta`])
  })

  it('refuses a node that holds a key log of you that is newer or that conflicts', async () => {
    const served = await fake({
      answer: (r) =>
        is('POST', '/api/v1/identities')(r) ? { status: 409, body: { error: 'Key log conflict refused.' } } : undefined,
    })
    const f = await fixture()
    expect(await publish(f, '--no-git')).toBe(1)
    expect(errors()).toContain('The node holds a key log of you that is newer than yours or that conflicts with it.')
    expect(calls(served)).not.toContain('POST /api/v1/repos')
    expect(f.signatures()).toBe(0)
  })

  it('pushes the source only to the node: Git follows no redirect to another host', async () => {
    const gitRoot = join(t.dir, 'served')
    mkdirSync(gitRoot)
    const served = await fake({
      gitRoot,
      // The node sends Git to the shared Git service on another port: for Git, that is another host.
      git: (r, n) => ({
        status: 302,
        body: undefined,
        headers: { location: n.gitService + r.path.slice('/git'.length) + (r.query ? '?' + r.query : '') },
      }),
    })
    const f = await fixture({ real: true, git: true })
    expect(await publish(f)).toBe(1)
    expect(errors()).toContain('The step "source" failed')
    expect(await bareHead(gitRoot)).toBeUndefined()
    expect(served.repos.get(NAME)?.releases).toEqual([])
  }, 60_000)

  it('stops a push when the node sends no answer to Git', async () => {
    const gitRoot = join(t.dir, 'served')
    mkdirSync(gitRoot)
    await fake({ gitRoot, git: () => ({ status: 200, body: undefined, hang: true }) })
    const f = await fixture({ real: true, git: true })
    // The test shortens the wait. The tool waits 60 seconds.
    f.env = { ...f.env, vars: { ...f.env.vars, GIT_HTTP_LOW_SPEED_TIME: '1' } }
    expect(await publish(f)).toBe(1)
    expect(errors()).toContain('The step "source" failed')
    expect(existsSync(checkpoint(f))).toBe(false)
  }, 30_000)

  it('refuses a stored proof whose approvals do not verify, and keeps no checkpoint', async () => {
    await fake({
      answer: (r, n) => {
        if (r.method !== 'GET' || !r.path.startsWith(`${API}/proofs/`)) return undefined
        const proof = [...n.repos.get(NAME)!.proofs.values()][0]!
        // The same release bytes with the approval of another release.
        const other = {
          ...proof.signatures[0]!,
          signature: proof.signatures[0]!.signature.replace('U1NIU0lH', 'U1NIU0lI'),
        }
        return { status: 200, body: { bytes: proof.bytes, signatures: [other] } }
      },
    })
    const f = await fixture()
    expect(await publish(f, '--no-git')).toBe(1)
    expect(errors()).toContain('The node serves a proof for the release')
    expect(errors()).toContain('The step "confirmation" failed')
    expect(existsSync(checkpoint(f))).toBe(false)
  })

  it('takes a node whose origin differs from its address only in form', async () => {
    const served = await fake()
    served.origin = served.url.replace('http://', 'HTTP://')
    const f = await fixture()
    expect(await publish(f, '--no-git', '--json'), errors()).toBe(0)
    const create = served.requests.find(is('POST', '/api/v1/repos'))!.body as { recordBytesBase64: string }
    // The signed request names the address in its one form, not in the form that this node gave.
    expect((decodeRecord(fromBase64(create.recordBytesBase64)) as { node: string }).node).toBe(served.url)
    expect(output()).toMatchObject({ state: 'created', gitUrl: `${served.url}/git/${REPO}` })
  })

  it('pushes to the Git branch that the node pinned when a new run starts on another local branch', async () => {
    let refuse = true
    const gitRoot = join(t.dir, 'served')
    mkdirSync(gitRoot)
    const served = await fake({
      gitRoot,
      answer: (r) => (refuse && isRelease(r) ? { status: 503, body: { error: 'Busy.' } } : undefined),
    })
    const f = await fixture({ real: true, git: true })
    expect(await publish(f)).toBe(1)
    expect(served.repos.get(NAME)?.meta.branch).toBe('main')
    refuse = false
    await exec('git', ['checkout', '-q', '-b', 'dev'], { cwd: f.scape, env: { ...t.env.vars } })
    expect(await publish(f), errors()).toBe(0)
    expect(await bareHead(gitRoot)).toBe(f.commit)
    expect(served.repos.get(NAME)?.releases.map((r) => r.id)).toEqual([f.id])
  }, 60_000)
})
