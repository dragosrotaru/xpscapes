import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  KEYLOG_NAMESPACE,
  RELEASE_NAMESPACE,
  SUITE_SK_ED25519,
  SUITE_SK_P256,
  SUITE_WEBAUTHN_SK_P256,
  decodeRecord,
  encodeEntry,
  encodeRelease,
  hasHardwareSuite,
  policyOrder,
  recordId,
  verifyLog,
} from '../../deps.ts'
import { hybridKey, testKey } from '../../deps.testing.ts'
import { start } from '../../main.ts'
import { addContact, testEnv, type TestEnv } from '../../testing.ts'
import { inceptionEntry } from '../identity/_domain/entry.ts'
import { logToJson } from '../identity/_schemas/keylog.ts'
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
    holds: (k) => signer.holds(k),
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

async function sha256Fixture(commitChar: string): Promise<Fixture> {
  const f = await fixture()
  const key = readKeyFile(join(t.dir, 'keys', 'primary'))
  const release = encodeRelease({
    v: 1,
    kind: 'release',
    project: f.project.project,
    branch: f.project.branch,
    commit: { algorithm: 'sha256', id: commitChar.repeat(64) },
    manifest: f.manifest,
    previous: null,
    sequence: 0,
    policy: f.project.policy!.id,
    signers: [{ person: f.person, keylog: f.person }],
  })
  const sig = await signChecked(t.env.signer, key, RELEASE_NAMESPACE, release)
  writeFileSync(
    f.proofFile,
    JSON.stringify(proofToJson({ bytes: release, signatures: [{ person: f.person, key: key.line, signature: sig }] })),
  )
  return f
}

describe('xpscapes publish', () => {
  it('sends the key log, the repository, a signed push, the package and the release, then remembers it', async () => {
    const { node: served, gitRoot } = await gitNode()
    const f = await fixture({ real: true, git: true })
    expect(await publish(f, '--json'), errors()).toBe(0)

    expect(calls(served)).toEqual([
      'GET /api/v1/health',
      `GET ${API}/meta`,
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

  it('refuses a repository of that name for another project', async () => {
    const f = await fixture()
    const served = await fake({
      answer: (r, n) =>
        is('GET', `${API}/meta`)(r)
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
                latest: null,
                releaseCount: 0,
              },
            }
          : undefined,
    })
    expect(await publish(f, '--no-git')).toBe(1)
    expect(errors()).toContain(
      `The node has a repository named ${NAME} for another project. Change repo in xpscapes.json.`,
    )
    expect(calls(served)).toEqual(['GET /api/v1/health', `GET ${API}/meta`])
    expect(f.signatures()).toBe(0)
  })

  it('registers the key log of a second owner from the contacts before it makes the repository', async () => {
    const served = await fake()
    const f = await fixture({ other: 'contact' })
    expect(await publish(f, '--no-git'), errors()).toBe(0)
    expect(calls(served).slice(0, 8)).toEqual([
      'GET /api/v1/health',
      `GET ${API}/meta`,
      `GET /api/v1/identities/${encodeURIComponent(f.person)}`,
      'POST /api/v1/identities',
      `GET /api/v1/identities/${encodeURIComponent(f.other!)}`,
      'POST /api/v1/identities',
      'POST /api/v1/repos',
      `POST ${API}/uploads`,
    ])
    expect([...served.identities.keys()].toSorted()).toEqual([f.person, f.other].toSorted())
    expect(served.repos.get(NAME)?.meta.policy.owners).toEqual(policyOrder([f.person, f.other!]))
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

  it('gives the text S10 for a Git older than 2.44 before any request, never the error of an unknown option', async () => {
    const served = await fake()
    const f = await fixture({ git: true })
    // A `git` first in PATH that acts as 2.39.5: it gives that version and does not know --no-lazy-fetch. The reader
    // of the tool takes the PATH of the process.
    const real = (await exec('sh', ['-c', 'command -v git'], { env: { ...process.env } })).stdout.trim()
    const bin = join(t.dir, 'fake-bin')
    mkdirSync(bin)
    writeFileSync(
      join(bin, 'git'),
      '#!/bin/sh\ncase "$*" in\n' +
        'version) echo "git version 2.39.5"; exit 0;;\n' +
        '*--no-lazy-fetch*) echo "unknown option: --no-lazy-fetch" >&2; exit 129;;\n' +
        `esac\nexec "${real}" "$@"\n`,
      { mode: 0o755 },
    )
    const path = process.env.PATH
    process.env.PATH = bin + delimiter + path
    try {
      expect(await publish(f)).toBe(1)
    } finally {
      process.env.PATH = path
    }
    expect(errors()).toContain('This tool needs Git 2.44 or later. This computer has Git 2.39.5.')
    expect(errors()).not.toContain('unknown option')
    expect(served.requests).toEqual([])
    expect(existsSync(checkpoint(f))).toBe(false)
    expect(f.signatures()).toBe(0)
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

  it('enforces FIDO2 hardware suites via the suite registry on both client and fake node', async () => {
    // Registry side: valid FIDO2 suites accepted; WebAuthn passkey and unknown sk-* rejected.
    expect(hasHardwareSuite([SUITE_SK_ED25519])).toBe(true)
    expect(hasHardwareSuite([SUITE_SK_P256])).toBe(true)
    expect(hasHardwareSuite([SUITE_WEBAUTHN_SK_P256])).toBe(false)
    expect(hasHardwareSuite(['sk-unknown@example.com'])).toBe(false)

    // Valid FIDO2 hardware identity publishes cleanly to a requireHardware node.
    const served = await fake({ requireHardware: true })
    const hw = await fixture()
    expect(await publish(hw, '--no-git'), errors()).toBe(0)

    // Hybrid PQ-only identity (no FIDO2 key) is refused by client before any write AND by fake node POST /identities.
    const pq = await hybridKey()
    if (pq) {
      const pqKey = t.addKey('pq-only', pq.publicKey, (bytes, namespace) => pq.sign(bytes, namespace))
      const made = await keyLog(t.env.signer, pqKey)
      const res = await fetch(`${served.url}/api/v1/identities`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ log: logToJson(made.log) }),
      })
      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: string }).error).toContain('hardware key suite')
    }

    // Software-only identity is refused directly by fake node POST /identities with 400.
    const softKey = t.software('soft-only')
    const softLog = await keyLog(t.env.signer, softKey)
    const softRes = await fetch(`${served.url}/api/v1/identities`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ log: logToJson(softLog.log) }),
    })
    expect(softRes.status).toBe(400)
    expect(((await softRes.json()) as { error: string }).error).toContain('hardware key suite')
  })

  it('publishes an end-to-end sha256 Scape: new --object-format sha256 -> commit -> sign -> verify --source -> publish', async () => {
    const { node: served, gitRoot } = await gitNode()
    const keyPath = join(t.dir, 'keys', 'real-sha256')
    await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', keyPath], { env: { ...t.env.vars } })
    const key = readKeyFile(keyPath)
    const signer = sshKeygenSigner({ vars: t.env.vars, terminal: false, io: t.io })
    const { log, person } = await keyLog(signer, key)
    saveIdentity(t.env.home, { person, label: 'Test', primaryKeyPath: key.path, nodes: [] }, log)

    const env: Env = { ...t.env, signer, fetch: globalThis.fetch }

    // 1. xpscapes new <dir> --object-format sha256
    expect(await start(['new', 'night-walk', '--object-format', 'sha256'], env), errors()).toBe(0)
    const scapeDir = join(t.dir, 'night-walk')
    expect(t.takeOut()).toContain('GitHub does not accept sha256 repositories yet')

    // 2. git add -A && git commit -> 64-hex SHA-256 commit ID
    const git = (...args: string[]) => exec('git', args, { cwd: scapeDir, env: { ...t.env.vars } })
    expect((await git('rev-parse', '--show-object-format')).stdout.trim()).toBe('sha256')
    await git('add', '-A')
    await git('commit', '-q', '-m', 'First sha256 version')
    const commitId = (await git('rev-parse', 'HEAD')).stdout.trim()
    expect(commitId).toMatch(/^[0-9a-f]{64}$/)

    // 3. xpscapes sign
    expect(await start(['sign', '--json'], { ...env, cwd: scapeDir }), errors()).toBe(0)
    const signed = JSON.parse(t.takeOut()) as { release: string; package: string; proof: string; manifest: string }
    t.takeErr()

    // 4. xpscapes verify --source
    expect(
      await start(['verify', signed.package, '--proof', signed.proof, '--source', scapeDir, '--json'], {
        ...env,
        cwd: scapeDir,
      }),
      errors(),
    ).toBe(0)
    const verified = JSON.parse(t.takeOut()) as {
      status: string
      source: { tree: string; form: string; matched: boolean }
    }
    expect(verified.status).toBe('verified')
    expect(verified.source).toMatchObject({ form: 'git', matched: true })
    expect(verified.source.tree).toMatch(/^tree1:[0-9a-f]{64}$/)
    t.takeErr()

    // 5. xpscapes publish (real signed Git push into a bare sha256 repository)
    expect(
      await start(['publish', signed.package, '--proof', signed.proof, '--node', served.url, '--json'], {
        ...env,
        cwd: scapeDir,
      }),
      errors(),
    ).toBe(0)
    const published = JSON.parse(t.takeOut()) as { release: string; state: string; commit: string }
    expect(published).toMatchObject({ release: signed.release, state: 'created', commit: commitId })

    // Verify signed repo-create record carried objectFormat: 'sha256' and bare repo is sha256 at HEAD.
    const create = served.requests.find(is('POST', '/api/v1/repos'))!.body as { recordBytesBase64: string }
    const record = decodeRecord(fromBase64(create.recordBytesBase64)) as Record<string, unknown>
    expect(record.objectFormat).toBe('sha256')
    expect(served.repos.get(NAME)?.meta.objectFormat).toBe('sha256')
    expect(
      (
        await exec('git', ['-C', join(gitRoot, REPO), 'rev-parse', '--show-object-format'], {
          env: { ...t.env.vars },
        })
      ).stdout.trim(),
    ).toBe('sha256')
    expect(await bareHead(gitRoot)).toBe(commitId)

    // 6. Second publish run is idempotent with zero writes.
    served.requests.length = 0
    t.takeErr()
    expect(
      await start(['publish', signed.package, '--proof', signed.proof, '--node', served.url, '--json'], {
        ...env,
        cwd: scapeDir,
      }),
      errors(),
    ).toBe(0)
    expect(JSON.parse(t.takeOut()).state).toBe('present')
    expect(writes(served)).toEqual([])
  }, 60_000)

  it('refuses creating a sha256 repository when the node does not advertise git-sha256, before any write', async () => {
    for (const capabilities of [[], null] as const) {
      t.io.stderr.length = 0
      const served = await fake({ capabilities })
      const f = await sha256Fixture('c')
      expect(await publish(f, '--no-git')).toBe(1)
      expect(errors()).toContain('does not support Git SHA-256 repositories yet')
      expect(errors()).toContain('The step "repository" failed')
      expect(writes(served)).toEqual([])
      expect(f.signatures()).toBe(0)
      await served.stop()
      node = undefined
    }
  })

  it('refuses publishing when the existing repository objectFormat conflicts with the release commit algorithm', async () => {
    // 1. Existing sha1 repository + sha256 release -> refused before any write or git push.
    const f1 = await sha256Fixture('d')
    const servedSha1 = await fake()
    servedSha1.repos.set(NAME, {
      meta: {
        name: NAME,
        repoFile: REPO,
        owner: f1.person,
        branch: 'main',
        project: f1.project.project,
        releaseBranch: f1.project.branch,
        objectFormat: 'sha1',
        policy: f1.project.policy!,
        createdAt: '2027-01-01T00:00:00.000Z',
      },
      releases: [],
      staged: new Map(),
      proofs: new Map(),
      scapes: new Map(),
      owners: new Map(),
    })
    expect(await publish(f1, '--no-git')).toBe(1)
    expect(errors()).toContain('uses Git object format sha1, but this release names a sha256 commit')
    expect(writes(servedSha1)).toEqual([])
    expect(f1.signatures()).toBe(0)
    await servedSha1.stop()
    node = undefined

    // 2. Existing sha256 repository + sha1 release -> refused before any write or git push.
    t.io.stderr.length = 0
    const f2 = await fixture()
    const servedSha256 = await fake()
    servedSha256.repos.set(NAME, {
      meta: {
        name: NAME,
        repoFile: REPO,
        owner: f2.person,
        branch: 'main',
        project: f2.project.project,
        releaseBranch: f2.project.branch,
        objectFormat: 'sha256',
        policy: f2.project.policy!,
        createdAt: '2027-01-01T00:00:00.000Z',
      },
      releases: [],
      staged: new Map(),
      proofs: new Map(),
      scapes: new Map(),
      owners: new Map(),
    })
    expect(await publish(f2, '--no-git')).toBe(1)
    expect(errors()).toContain('uses Git object format sha256, but this release names a sha1 commit')
    expect(writes(servedSha256)).toEqual([])
    expect(f2.signatures()).toBe(0)
  })
})
