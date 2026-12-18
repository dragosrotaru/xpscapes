/**
 * `xpscapes publish` and the routes of a node for one repository. A node with `/meta` and the route for one
 * release never has to send the whole index of the releases. An older node has neither route: then the tool
 * reads the index as before.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { start } from '../../main.ts'
import { git, makeIdentity, makeScape, testEnv, type TestEnv } from '../../testing.ts'
import { checkpointFile, writeCheckpoint, type Identity } from '../identity/_repo/home.ts'
import { readProjectFile } from '../scape/_repo/folder.ts'
import { startFakeNode, type Entry, type FakeNode, type FakeNodeOptions, type Recorded, type Reply } from './testing.ts'

const NAME = 'night-walk'
const API = `/api/v1/repos/${NAME}`
const MiB = 1024 * 1024

let t: TestEnv
let me: Identity
let root: string
let nodes: FakeNode[]

beforeEach(async () => {
  t = testEnv()
  nodes = []
  me = await makeIdentity(t)
  root = makeScape(t, NAME).root
})
afterEach(async () => {
  for (const node of nodes) await node.stop()
  t.cleanup()
})

type Signed = { release: string; package: string; proof: string; sequence: number; manifest: string }

/** A stand-in node with the clock of the test. */
async function fake(options: FakeNodeOptions = {}): Promise<FakeNode> {
  const node = await startFakeNode({ now: t.env.now, ...options })
  nodes.push(node)
  return node
}

const online = (...argv: string[]) => start(argv, { ...t.env, cwd: root, fetch: globalThis.fetch })

async function sign(...flags: string[]): Promise<Signed> {
  expect(await online('sign', '--json', ...flags), t.io.stderr.join('\n')).toBe(0)
  t.takeErr()
  return JSON.parse(t.takeOut()) as Signed
}

/** Publishes a release. The node records only the requests of this run. */
async function publish(s: Signed, node: FakeNode): Promise<{ code: number; out: string; err: string }> {
  node.requests.length = 0
  const code = await online('publish', s.package, '--proof', s.proof, '--node', node.url, '--no-git', '--json')
  return { code, out: t.takeOut(), err: t.takeErr() }
}

function edit(value: string): void {
  writeFileSync(join(root, 'content', 'tempo.pal'), value)
  git(t, root, 'commit', '-q', '-am', 'Change')
}

const hex = (id: string) => id.slice(id.indexOf(':') + 1)
const calls = (node: FakeNode) => node.requests.map((r) => `${r.method} ${r.path}`)
const writes = (node: FakeNode) => node.requests.filter((r) => r.method !== 'GET')
/** A request at an address that answers with the whole index: the repository, or the list of its releases. */
const whole = (r: Recorded) => r.method === 'GET' && (r.path === API || r.path === `${API}/releases`)
const identity = () => `GET /api/v1/identities/${encodeURIComponent(me.config.person)}`

/** The requests of a first publish, up to the release. `older` adds nothing here: the repository is absent. */
function created(s: Signed): string[] {
  return [
    'GET /api/v1/health',
    `GET ${API}/meta`,
    `GET ${API}`,
    identity(),
    'POST /api/v1/identities',
    'POST /api/v1/repos',
    `POST ${API}/uploads`,
    `PUT ${API}/packages/${hex(s.manifest)}.scape`,
    `POST ${API}/releases`,
  ]
}

/** The requests of the next release, up to the release. */
function next(s: Signed, older: boolean): string[] {
  return [
    'GET /api/v1/health',
    `GET ${API}/meta`,
    ...(older ? [`GET ${API}`, `GET ${API}/releases/${hex(s.release)}`, `GET ${API}/releases`] : []),
    ...(older ? [] : [`GET ${API}/releases/${hex(s.release)}`]),
    identity(),
    `POST ${API}/uploads`,
    `PUT ${API}/packages/${hex(s.manifest)}.scape`,
    `POST ${API}/releases`,
  ]
}

/** The requests of the confirmation. */
function confirmed(s: Signed, older: boolean): string[] {
  return [
    `GET ${API}/releases/${hex(s.release)}`,
    ...(older ? [`GET ${API}/releases`] : []),
    `GET ${API}/proofs/${hex(s.release)}.proof.json`,
  ]
}

/** Entries of the index after `last`, up to the sequence `upTo`. Each one is as large as a real entry. */
function more(last: Entry, upTo: number): Entry[] {
  const out: Entry[] = []
  let previous = last.id
  for (let sequence = last.sequence + 1; sequence <= upTo; sequence++) {
    const releaseHex = createHash('sha256').update(`release ${sequence}`).digest('hex')
    const manifestHex = createHash('sha256').update(`manifest ${sequence}`).digest('hex')
    out.push({
      ...last,
      id: 'stmt1:' + releaseHex,
      releaseHex,
      sequence,
      previous,
      manifest: 'sha256:' + manifestHex,
      manifestHex,
      commit: { algorithm: 'sha1', id: releaseHex.slice(0, 40) },
      scapeUrl: `${API}/scapes/${releaseHex}.scape`,
      proofUrl: `${API}/proofs/${releaseHex}.proof.json`,
      trustUrl: `${API}/trust/${releaseHex}.trust.json`,
    })
    previous = 'stmt1:' + releaseHex
  }
  return out
}

describe('xpscapes publish, and the index of the releases on a node', () => {
  for (const older of [false, true]) {
    const kind = older
      ? 'an older node: it reads the index as before'
      : 'a node with /meta: it never asks for the index'
    it(`publishes, runs again and publishes the next release on ${kind}`, async () => {
      const served = await fake({ older })

      const first = await sign()
      const one = await publish(first, served)
      expect(one.code, one.err).toBe(0)
      expect(JSON.parse(one.out)).toMatchObject({ release: first.release, state: 'created', sequence: 0 })
      expect(calls(served)).toEqual([...created(first), ...confirmed(first, older)])
      // The repository is absent at the first request: the node sends no index.
      expect(served.requests.filter(whole).map((r) => [r.path, r.status])).toEqual(
        older
          ? [
              [API, 404],
              [`${API}/releases`, 200],
            ]
          : [[API, 404]],
      )

      const again = await publish(first, served)
      expect(again.code, again.err).toBe(0)
      expect(JSON.parse(again.out)).toMatchObject({ release: first.release, state: 'present' })
      expect(writes(served)).toEqual([])
      expect(calls(served)).toEqual(
        older
          ? [
              'GET /api/v1/health',
              `GET ${API}/meta`,
              `GET ${API}`,
              `GET ${API}/releases/${hex(first.release)}`,
              `GET ${API}/releases`,
              ...confirmed(first, true),
            ]
          : [
              'GET /api/v1/health',
              `GET ${API}/meta`,
              `GET ${API}/releases/${hex(first.release)}`,
              ...confirmed(first, false),
            ],
      )
      if (!older) expect(served.requests.filter(whole)).toEqual([])

      edit('100\n')
      const second = await sign()
      expect(second.sequence).toBe(1)
      const two = await publish(second, served)
      expect(two.code, two.err).toBe(0)
      expect(JSON.parse(two.out)).toMatchObject({ release: second.release, state: 'created', sequence: 1 })
      expect(calls(served)).toEqual([...next(second, older), ...confirmed(second, older)])
      if (!older) expect(served.requests.filter(whole)).toEqual([])
      expect(served.repos.get(NAME)?.releases.map((r) => r.id)).toEqual([first.release, second.release])
    })
  }

  it('publishes release 3000 to a node with /meta, and an older node refuses the same large index', async () => {
    const modern = await fake()
    const first = await sign()
    expect((await publish(first, modern)).code).toBe(0)

    // The index gets the releases 1 to 2999 directly. The list of the old routes is then larger than 1 MiB.
    const repo = modern.repos.get(NAME)!
    repo.releases.push(...more(repo.releases[0]!, 2999))
    const last = repo.releases.at(-1)!
    expect(repo.releases).toHaveLength(3000)
    const list = await fetch(`${modern.url}${API}/releases`)
    expect((await list.arrayBuffer()).byteLength).toBeGreaterThan(MiB)
    const project = readProjectFile(root)!
    writeCheckpoint(t.env.home, project.project, project.branch, {
      id: last.id,
      sequence: last.sequence,
      manifest: last.manifest,
      updatedAt: t.env.now().toISOString(),
      policy: project.policy!.id,
    })
    edit('100\n')
    // The checkpoint is written by hand: the files of release 2999 are not on this computer.
    const release = await sign('--allow-unlisted')
    expect(release.sequence).toBe(3000)

    // An older node with the same repository: its answer holds the whole index, and the tool reads at most 1 MiB.
    const older = await fake({ older: true })
    for (const [person, held] of modern.identities) older.identities.set(person, held)
    older.repos.set(NAME, repo)
    const refused = await publish(release, older)
    expect(refused.code).toBe(1)
    expect(refused.err).toContain(
      `The node at ${older.url} gives no usable answer to GET ${API}: The answer is too large.`,
    )
    expect(refused.err).toContain('The step "repository" failed')
    expect(calls(older)).toEqual(['GET /api/v1/health', `GET ${API}/meta`, `GET ${API}`])
    expect(repo.releases).toHaveLength(3000)

    const done = await publish(release, modern)
    expect(done.code, done.err).toBe(0)
    expect(JSON.parse(done.out)).toMatchObject({ release: release.release, state: 'created', sequence: 3000 })
    expect(calls(modern)).toEqual([...next(release, false), ...confirmed(release, false)])
    expect(modern.requests.filter(whole)).toEqual([])
    expect(repo.releases).toHaveLength(3001)
    expect(repo.releases.at(-1)?.previous).toBe(last.id)
  })

  it('refuses another manifest before any write with the message of before, on both kinds of node', async () => {
    const first = await sign()
    for (const older of [false, true]) {
      const served = await fake({ older })
      expect((await publish(first, served)).code).toBe(0)
      served.repos.get(NAME)!.releases[0]!.manifest = 'sha256:' + 'f'.repeat(64)
      const { code, err } = await publish(first, served)
      expect(code).toBe(1)
      // The comparison is outside the step, as before: a new run cannot help with this node.
      expect(err.trim()).toBe(
        `The node lists another manifest for the release ${first.release}: sha256:${'f'.repeat(64)}. ` +
          'Do not trust this node.',
      )
      expect(writes(served)).toEqual([])
    }
  })

  it('refuses a bad answer for one release with a plain message, and sends nothing more', async () => {
    let bad: ((entry: Entry) => Reply) | undefined
    const served = await fake({
      answer: (r, n) => {
        // A bad answer for a release that the node holds.
        const stored = n.repos.get(NAME)?.releases.find((item) => r.path === `${API}/releases/${item.releaseHex}`)
        return bad && stored && r.method === 'GET' ? bad(stored) : undefined
      },
    })
    const first = await sign()
    expect((await publish(first, served)).code).toBe(0)
    const saved = readFileSync(checkpointFile(t.env.home, readProjectFile(root)!.project, 'branch1:main'), 'utf8')

    const other = 'stmt1:' + 'e'.repeat(64)
    const cases: [(entry: Entry) => Reply, string][] = [
      [
        (entry) => ({ status: 200, body: { ...entry, id: other } }),
        `The node sends another release than ${first.release}: ${other}. Do not trust this node.`,
      ],
      [
        (entry) => ({ status: 200, body: { ...entry, manifest: 'sha256:' + 'f'.repeat(64) } }),
        `The node lists another manifest for the release ${first.release}: sha256:${'f'.repeat(64)}. Do not trust this node.`,
      ],
      [
        (entry) => ({ status: 200, body: { ...entry, scapeUrl: 5 } }),
        `The node gives the release ${first.release} in a form that this tool cannot read: The field scapeUrl is missing or has the wrong form.`,
      ],
      [
        (entry) => ({ status: 200, body: { ...entry, proofUrl: entry.proofUrl + '\u001b[2J' } }),
        'The field proofUrl holds a control character.',
      ],
      [
        (entry) => ({ status: 200, body: { ...entry, id: 'stmt1:\u001b[2J' } }),
        'The field id is missing or has the wrong form.',
      ],
      [() => ({ status: 200, body: [] }), 'A release in the index is not an object.'],
      [
        () => ({ status: 403, body: { error: 'Go\u001b[2J away.' } }),
        `The node does not show the release ${first.release} of ${NAME}: Go [2J away.`,
      ],
    ]
    for (const [reply, message] of cases) {
      bad = reply
      const { code, err } = await publish(first, served)
      expect(code, err).toBe(1)
      expect(err).toContain(message)
      // Another manifest is refused outside the step, as before: a new run cannot help with this node.
      if (message.includes('another manifest')) expect(err.trim()).toBe(message)
      else expect(err).toContain('The step "repository" failed')
      expect(err).not.toContain('\u001b')
      expect(calls(served)).toEqual([
        'GET /api/v1/health',
        `GET ${API}/meta`,
        `GET ${API}/releases/${hex(first.release)}`,
      ])
    }

    // At the end of the next release: the release is not on the node at the first request, then it is.
    bad = (entry) => ({ status: 200, body: { ...entry, id: other } })
    edit('100\n')
    const second = await sign()
    const { code, err } = await publish(second, served)
    expect(code).toBe(1)
    expect(err).toContain(`The node sends another release than ${second.release}: ${other}. Do not trust this node.`)
    expect(err).toContain('The step "confirmation" failed')
    expect(calls(served).slice(-1)).toEqual([`GET ${API}/releases/${hex(second.release)}`])
    expect(served.requests.filter(whole)).toEqual([])
    expect(readFileSync(checkpointFile(t.env.home, readProjectFile(root)!.project, 'branch1:main'), 'utf8')).toBe(saved)
  })

  it('says "present" only after it reads the proof back, and stops when a node loses its new routes', async () => {
    let rule: ((r: Recorded) => Reply | undefined) | undefined
    const served = await fake({ answer: (r) => rule?.(r) })
    const first = await sign()
    expect((await publish(first, served)).code).toBe(0)
    const file = checkpointFile(t.env.home, readProjectFile(root)!.project, 'branch1:main')
    const saved = readFileSync(file, 'utf8')
    const stored = served.repos.get(NAME)!.releases[0]!

    // The node lists a release that it does not hold. The tool sends nothing, reads the proof and stops.
    edit('100\n')
    const second = await sign()
    const single = `${API}/releases/${hex(second.release)}`
    rule = (r) =>
      r.method === 'GET' && r.path === single
        ? {
            status: 200,
            body: {
              ...stored,
              id: second.release,
              manifest: second.manifest,
              proofUrl: `${API}/proofs/${hex(second.release)}.proof.json`,
            },
          }
        : undefined
    const listed = await publish(second, served)
    expect(listed.code).toBe(1)
    expect(listed.err).toContain('The node does not serve the proof: Release proof not found.')
    expect(listed.err).toContain('The step "confirmation" failed')
    expect(writes(served)).toEqual([])
    expect(calls(served).at(-1)).toBe(`GET ${API}/proofs/${hex(second.release)}.proof.json`)
    expect(readFileSync(file, 'utf8')).toBe(saved)

    // The node has /meta, then loses the route for one release during the run.
    rule = (r) =>
      r.method === 'GET' && r.path.startsWith(`${API}/releases/`)
        ? { status: 404, body: { error: 'Not found.' } }
        : undefined
    const lost = await publish(second, served)
    expect(lost.code).toBe(1)
    expect(lost.err).toContain(`The node does not list the release ${second.release}. Run the command again later.`)
    expect(calls(served).filter((call) => call === `GET ${single}`)).toHaveLength(2)
    expect(served.requests.filter(whole)).toEqual([])
    expect(readFileSync(file, 'utf8')).toBe(saved)

    // The same node, now an older node: the next run finds the release in the whole index.
    rule = (r) =>
      r.method === 'GET' && (r.path === `${API}/meta` || r.path.startsWith(`${API}/releases/`))
        ? { status: 404, body: { error: 'Not found.' } }
        : undefined
    const older = await publish(second, served)
    expect(older.code, older.err).toBe(0)
    expect(JSON.parse(older.out)).toMatchObject({ release: second.release, state: 'present' })
    expect(writes(served)).toEqual([])
    expect(readFileSync(file, 'utf8')).not.toBe(saved)
  })

  it('stops at a 500 for /meta or for one release, and never asks for the whole index in its place', async () => {
    let failing: 'meta' | 'release' | undefined
    const served = await fake({
      answer: (r) => {
        if (r.method !== 'GET') return undefined
        const hit = failing === 'meta' ? r.path === `${API}/meta` : r.path.startsWith(`${API}/releases/`)
        return failing && hit ? { status: 500, body: { error: 'Disk\u001b[2J full.' } } : undefined
      },
    })
    const first = await sign()

    failing = 'meta'
    const meta = await publish(first, served)
    expect(meta.code).toBe(1)
    expect(meta.err).toContain(`The node does not show the repository ${NAME}: Disk [2J full.`)
    expect(meta.err).toContain('The step "repository" failed')
    expect(calls(served)).toEqual(['GET /api/v1/health', `GET ${API}/meta`])

    // The repository is absent: the release goes up, and the confirmation fails.
    failing = 'release'
    const end = await publish(first, served)
    expect(end.code).toBe(1)
    expect(end.err).toContain(`The node does not show the release ${first.release} of ${NAME}: Disk [2J full.`)
    expect(end.err).toContain('The step "confirmation" failed')
    expect(calls(served)).toEqual([...created(first), `GET ${API}/releases/${hex(first.release)}`])
    expect(existsSync(checkpointFile(t.env.home, readProjectFile(root)!.project, 'branch1:main'))).toBe(false)

    // The repository exists now.
    const again = await publish(first, served)
    expect(again.code).toBe(1)
    expect(again.err).toContain('The step "repository" failed')
    expect(calls(served)).toEqual([
      'GET /api/v1/health',
      `GET ${API}/meta`,
      `GET ${API}/releases/${hex(first.release)}`,
    ])
    expect(served.requests.filter(whole)).toEqual([])
    expect(writes(served)).toEqual([])
  })
})
