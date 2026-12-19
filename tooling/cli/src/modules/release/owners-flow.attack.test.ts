/**
 * Attacks on the release flow after a change of owners (docs/tooling/cli.md, 'After the change'): sign, verify
 * (--accept, --reset), publish, contact add --replace. Each person has real test keys; the changes are made with the
 * real `xpscapes owners` actions. Each test proves one fault that a repair closed.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RELEASE_NAMESPACE, REQUIRED_NODE_PQC, ROOT, encodeRelease, readWorkTree, recordId } from '../../deps.ts'
import type { Check, ComputerProbe } from '../doctor/_domain/checks.ts'
import { doctor } from '../doctor/doctor.ts'
import { contactFile } from '../identity/_repo/contacts.ts'
import {
  checkpointFile,
  deviceKeys,
  identityFiles,
  readBranchLogs,
  readCheckpoint,
  writeBranchLogs,
} from '../identity/_repo/home.ts'
import { logToJson } from '../identity/_schemas/keylog.ts'
import { signChecked } from '../identity/_services/signer.ts'
import { ownersFileToJson } from '../owners/_schemas/owners-file.ts'
import { policyOf } from '../owners/_services/folder.ts'
import { ownersFiles, readOwners, snapshot, world, type Who } from '../owners/testing.ts'
import { startFakeNode, type FakeNode, type Recorded, type Reply } from '../publish/testing.ts'
import { git, makeScape } from '../../testing.ts'
import { jsonText } from '../shared/_services/files.ts'
import { nextRelease } from './_domain/release.ts'
import { proofToJson, trustToJson } from './_schemas/proof.ts'
import { toBase64 } from '../shared/_domain/bytes.ts'

let done: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of done) await cleanup()
  done = []
})

/** A test that makes many keys and runs many commands: the computer is shared. */
const SLOW = 240_000

async function make(labels: string[], owners: string[], threshold: number) {
  const w = await world(labels, owners, threshold)
  done.push(w.cleanup)
  return w
}

type World = Awaited<ReturnType<typeof make>>
type SignedRelease = { release: string; sequence: number; manifest: string; package: string; proof: string }

async function run(p: Who, ...argv: string[]) {
  const code = await p.run(...argv)
  return { code, out: p.out(), err: p.err() }
}

async function sign(p: Who, ...more: string[]): Promise<SignedRelease> {
  const r = await run(p, 'sign', '--json', ...more)
  if (r.code !== 0) throw Error(`sign failed: ${r.err}`)
  return JSON.parse(r.out) as SignedRelease
}

function edit(p: Who, root: string, value: string) {
  writeFileSync(join(root, 'content', 'tempo.pal'), value)
  git(p.t, root, 'commit', '-q', '-am', 'Change')
}

async function propose(p: Who, ...argv: string[]): Promise<string> {
  const root = p.t.env.cwd
  const before = new Set(ownersFiles(root))
  const r = await run(p, 'owners', 'propose', ...argv, '--offline')
  if (r.code !== 0) throw Error(`propose failed: ${r.err}`)
  return ownersFiles(root).find((name) => !before.has(name))!
}

async function joined(p: Who, file: string) {
  const r = await run(p, 'owners', 'join', `releases/${file}`)
  if (r.code !== 0) throw Error(`join failed: ${r.err}`)
}

async function approved(p: Who, file: string) {
  const r = await run(p, 'owners', 'approve', `releases/${file}`, '--with', p.paper, '--offline')
  if (r.code !== 0) throw Error(`approve failed: ${r.err}`)
}

async function accept(p: Who, s: SignedRelease, ...more: string[]) {
  const r = await run(p, 'verify', s.package, '--proof', s.proof, '--accept', ...more)
  if (r.code !== 0) throw Error(`verify --accept failed: ${r.err}`)
  return r
}

/** A trust file of a reader: the first policy, the given logs, no changes, no follow. */
function trustFile(w: World, dir: string, logs: unknown[]): string {
  const path = join(dir, 'trust.json')
  const value = trustToJson({
    project: w.project.project,
    branch: w.project.branch,
    policy: w.first,
    logs: [],
    changes: [],
    follow: [],
    root: null,
    heads: [],
  })
  writeFileSync(path, jsonText({ ...value, logs }))
  return path
}

/**
 * A (1 of 1) adds B with the change X. A second machine of A (same keys, its own home and Scape folder) makes and
 * approves the rival Y: two copies of the key log of A that differ from entry 1. The owners file of Y goes into
 * the shared folder. Gives the two logs of A and the names of the files.
 */
async function forkedA(w: World) {
  const [A, B] = [w.who('A'), w.who('B')]
  const x = await propose(A, '--add', B.id, '--threshold', '1')
  await joined(B, x)
  const home2 = join(A.t.dir, 'home2')
  const root2 = join(A.t.dir, 'copy')
  cpSync(A.t.env.home, home2, { recursive: true })
  cpSync(w.root, root2, { recursive: true })
  await approved(A, x)
  const one = (await A.identity()).log
  const first = { home: A.t.env.home, cwd: A.t.env.cwd }
  Object.assign(A.t.env, { home: home2, cwd: root2 })
  const y = await propose(A, '--require-suite', 'sk-ssh-ed25519@openssh.com')
  await approved(A, y)
  const two = (await A.identity()).log
  Object.assign(A.t.env, first)
  cpSync(join(root2, 'releases', y), join(w.root, 'releases', y))
  return { x, y, one, two }
}

describe('two offered copies of a key log and no trusted copy', () => {
  it(
    'shows the forked text in place of the need line of that person (2.6)',
    async () => {
      const w = await make(['A', 'B', 'R'], ['A'], 1)
      const [A, R] = [w.who('A'), w.who('R')]
      const r0 = await sign(A)
      await accept(A, r0)
      await forkedA(w)
      edit(A, w.root, '100\n')
      const r1 = await sign(A)
      // R holds no copy of A that it trusts: no contact, no logs.json, a trust file with no logs.
      rmSync(contactFile(R.t.env.home, A.id))
      const r = await run(R, 'verify', r1.package, '--proof', r1.proof, '--trust', trustFile(w, R.t.dir, []))
      expect(r.code).toBe(3)
      expect(r.err).toContain('You got two copies of the key log of')
      expect(r.err).toContain(`xpscapes contact add ${A.id} --node <address> --name <name>.`)
      // "The caller shows this text in place of the need text."
      expect(r.err).not.toContain(`Need the key log of ${A.id}`)
      expect(r.err).toContain('cannot verify: The reader does not have the key log of an owner.')
    },
    SLOW,
  )
})

describe('contact add --replace', () => {
  it(
    'replaces the copy in logs.json also for a person who is no contact (verify --accept adds none)',
    async () => {
      const w = await make(['A', 'B', 'R'], ['A'], 1)
      const [A, R] = [w.who('A'), w.who('R')]
      const r0 = await sign(A)
      await accept(A, r0)
      const { one, two } = await forkedA(w)
      // R accepted a path with the second copy of A: it is in logs.json, and A is no contact of R.
      rmSync(contactFile(R.t.env.home, A.id))
      writeBranchLogs(R.t.env.home, w.project.project, w.project.branch, [two])
      const file = join(R.t.dir, 'a-keylog.json')
      writeFileSync(file, jsonText(logToJson(one)))
      const head = (await A.identity()).state.head
      const r = await run(R, 'contact', 'add', file, '--person', A.id, '--replace', '--head', head, '--name', 'A')
      expect(r.code, r.err).toBe(0)
      const kept = await readBranchLogs(R.t.env.home, w.project.project, w.project.branch)
      expect(kept.find((item) => item.state.person === A.id)!.state.head).toBe(head)
    },
    SLOW,
  )
})

describe('verify --accept', () => {
  it(
    'writes no checkpoint when it then stops at a contact file that cannot be read',
    async () => {
      const w = await make(['A', 'B', 'R'], ['A'], 1)
      const [A, B, R] = [w.who('A'), w.who('B'), w.who('R')]
      const r0 = await sign(A)
      await accept(A, r0)
      const x = await propose(A, '--add', B.id, '--threshold', '1')
      await joined(B, x)
      await approved(A, x)
      edit(A, w.root, '100\n')
      const r1 = await sign(A)
      // The contact file of B, an owner after the change only, cannot be read.
      writeFileSync(contactFile(R.t.env.home, B.id), '{ not json')
      const trust = trustFile(w, R.t.dir, [logToJson((await A.identity()).log)])
      const r = await run(R, 'verify', r1.package, '--proof', r1.proof, '--trust', trust, '--accept')
      const stored = readCheckpoint(R.t.env.home, w.project.project, w.project.branch)
      // A refusal writes nothing; an answer of 0 accepted the release.
      if (r.code !== 0) expect(stored).toBeUndefined()
      else expect(stored).toMatchObject({ id: r1.release })
    },
    SLOW,
  )
})

describe('sign after a late release that the reader accepted (row 7)', () => {
  it(
    'names verify --reset, not a resolve record that drops the change in force',
    async () => {
      const w = await make(['A', 'B'], ['A'], 1)
      const [A, B] = [w.who('A'), w.who('B')]
      const r0 = await sign(A)
      await accept(A, r0)
      const x = await propose(A, '--add', B.id, '--threshold', '1')
      await joined(B, x)
      await approved(A, x)
      // The folder of A does not hold X when A makes release 1 under the first policy.
      const away = join(A.t.dir, x)
      renameSync(join(w.root, 'releases', x), away)
      edit(A, w.root, '100\n')
      const r1 = await sign(A)
      await accept(A, r1)
      renameSync(away, join(w.root, 'releases', x))
      edit(A, w.root, '110\n')
      const r = await run(A, 'sign')
      expect(r.code).toBe(1)
      expect(r.err).toContain(
        'This reader accepted release 1 under the policy before, but the owners changed the policy at release 1. ' +
          `That release is not valid. Run xpscapes verify --reset to go back to release ${r0.release}.`,
      )
      expect(r.err).not.toContain('Make a resolve record')
      // Row 7 of verifyRelease, one rule (`staleCheckpoint`): owners status and verify show the same text, with the
      // line of verify --reset.
      const row7 =
        'This reader accepted release 1 under the policy before, but the owners changed the policy at release 1. ' +
        `That release is not valid. Run xpscapes verify --reset to go back to release ${r0.release}.`
      const status = await run(A, 'owners', 'status')
      expect(status.out).toContain(row7)
      expect(status.out).toContain('Next: xpscapes verify --reset.')
      const json = await run(A, 'owners', 'status', '--json')
      expect(JSON.parse(json.out)).toMatchObject({
        stale: { reason: row7, reset: { id: r0.release, sequence: 0, rotation: null, segment: null } },
      })
      const v = await run(A, 'verify', r0.package, '--proof', r0.proof)
      expect(v.code).toBe(1)
      expect(v.err).toContain('invalid: ' + row7)
      // verify --reset goes to the reset of the shared rule: release 0 under the first policy.
      const reset = await run(A, 'verify', '--reset')
      expect(reset.code, reset.err).toBe(0)
      expect(readCheckpoint(A.t.env.home, w.project.project, w.project.branch)).toMatchObject({
        id: r0.release,
        sequence: 0,
        rotation: null,
      })
    },
    SLOW,
  )
})

async function fakeNode(w: World, answer: (request: Recorded) => Reply | undefined): Promise<FakeNode> {
  const n = await startFakeNode({ now: () => new Date('2027-01-02T03:04:05Z'), answer })
  done.push(() => n.stop())
  for (const p of w.people) p.t.env.fetch = globalThis.fetch
  return n
}

describe('publish and the answers of a node', () => {
  it(
    'shows the need lines of a 422 for the release without a stray full stop',
    async () => {
      const w = await make(['A', 'B'], ['A'], 1)
      const [A, B] = [w.who('A'), w.who('B')]
      let hook: ((request: Recorded) => Reply | undefined) | undefined
      const n = await fakeNode(w, (request) => hook?.(request))
      const r0 = await sign(A)
      await accept(A, r0)
      hook = (request) =>
        request.method === 'POST' && request.path.endsWith('/releases')
          ? {
              status: 422,
              body: {
                status: 'cannot-verify',
                reason: 'The reader does not have the key log of an owner.',
                need: [{ kind: 'keylog', person: B.id }],
              },
            }
          : undefined
      const r = await run(A, 'publish', r0.package, '--proof', r0.proof, '--node', n.url, '--no-git')
      expect(r.code).toBe(1)
      expect(r.err).toContain(
        `Need the key log of ${B.id}. Run git pull in the Scape folder, or xpscapes contact add <file>.\n`,
      )
      expect(r.err).not.toContain('<file>..')
    },
    SLOW,
  )
})

const app = process.env.XPSCAPES_NODE_APP ?? join(ROOT, 'apps', 'node', 'src', 'app.ts')

type RealNode = {
  startNode(options: {
    dataDir: string
    host: string
    port: number
    requireHardware: boolean
  }): Promise<{ url: string; origin: string; stop(): Promise<void> }>
}

describe.runIf(existsSync(app))('publish after a change of owners to the real node', () => {
  it(
    'sends the owners file, the node stores it and serves it with the logs, and a reader gets the change from it',
    async () => {
      const w = await make(['A', 'B', 'R'], ['A'], 1)
      const [A, B, R] = [w.who('A'), w.who('B'), w.who('R')]
      // The real node of this repository, in this process. Do not edit the node: this test reads its answers.
      const dataDir = join(A.t.dir, 'node-data')
      mkdirSync(dataDir)
      const { startNode } = (await import(app)) as RealNode
      const real = await startNode({ dataDir, host: '127.0.0.1', port: 0, requireHardware: false })
      done.push(() => real.stop())
      for (const p of [A, B, R]) Object.assign(p.t.env, { now: () => new Date(), fetch: globalThis.fetch })
      const r0 = await sign(A)
      await accept(A, r0)
      await accept(B, r0, '--trust', trustFile(w, B.t.dir, [logToJson((await A.identity()).log)]))
      // The test identities sign in memory. Give the node each real Git commit locally and exercise the
      // publishing protocol with --no-git. The node still checks Git reachability before accepting the package.
      const args = ['--node', real.url, '--no-git']
      const pushSource = () =>
        git(A.t, join(dataDir, 'git', 'aurora.git'), 'fetch', '--quiet', w.root, 'HEAD:refs/heads/main')
      const empty = await run(A, 'publish', r0.package, '--proof', r0.proof, ...args)
      expect(empty.err).toContain('not reachable')
      pushSource()
      const p0 = await run(A, 'publish', r0.package, '--proof', r0.proof, ...args)
      expect(p0.code, p0.err).toBe(0)
      const x = await propose(A, '--add', B.id, '--remove', A.id, '--threshold', '1')
      await joined(B, x)
      await approved(A, x)
      edit(A, w.root, '100\n')
      const r1 = await sign(B)
      await accept(B, r1)

      // publish sends the owners file of the path before the release. The node stores it.
      pushSource()
      const p1 = await run(B, 'publish', r1.package, '--proof', r1.proof, ...args)
      expect(p1.err).toContain(`The node now holds releases/${x}.`)
      expect(p1.code, p1.err).toBe(0)
      // GET /owners gives the record back, with the logs of the persons on the path.
      const file = readOwners(w.root, x)
      // The catalog reports each signing policy, while a reader starts from the original one.
      const changed = policyOf((file.decoded as { record: Parameters<typeof policyOf>[0] }).record)
      const changeId = await recordId('stmt1', file.record)
      const directory = await fetch(real.origin + '/api/v1/catalog')
      const listing = (await directory.json()) as {
        releases: { id: string; policy: string; trustUrl: string }[]
        repos: { branches: { policyId: string }[] }[]
      }
      expect(listing.repos[0]?.branches[0]?.policyId).toBe(w.first.id)
      const older = listing.releases.find((r) => r.id === r0.release)
      const newer = listing.releases.find((r) => r.id === r1.release)
      expect(older?.policy).toBe(w.first.id)
      expect(newer?.policy).toBe(changed.id)
      const served = await fetch(new URL(newer!.trustUrl, real.origin))
      expect(await served.json()).toMatchObject({
        policy: { id: w.first.id },
        changes: [toBase64(file.record)],
        follow: [],
      })
      const index = await fetch(real.origin + '/api/v1/repos/aurora/releases')
      expect(await index.json()).toMatchObject({
        releases: [
          { id: r0.release, policy: w.first.id, rotation: null },
          { id: r1.release, policy: changed.id, rotation: changeId },
        ],
      })
      const replay = await fetch(real.origin + '/api/v1/repos/aurora/uploads', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ proof: JSON.parse(readFileSync(r1.proof, 'utf8')) }),
      })
      expect(replay.status).toBe(409)
      const got = await fetch(
        `${real.origin}/api/v1/repos/aurora/owners?branch=${encodeURIComponent(w.project.branch)}`,
      )
      expect(got.status).toBe(200)
      const body = (await got.json()) as { changes: string[]; logs: { bytes: string }[][] }
      expect(body.changes).toEqual([toBase64(file.record)])
      const heads = new Map<string, number>()
      for (const log of body.logs) heads.set(log[0]!.bytes, log.length)
      const aLog = logToJson((await A.identity()).log)
      const bLog = logToJson((await B.identity()).log)
      expect(heads.get(aLog[0]!.bytes)).toBe(aLog.length)
      expect(heads.get(bLog[0]!.bytes)).toBe(bLog.length)
      // A second POST of the same file: the node holds it already.
      const again = await fetch(`${real.origin}/api/v1/repos/aurora/owners`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(ownersFileToJson({ record: file.record, logs: file.logs })),
      })
      expect(again.status).toBe(200)

      // A reader on a second machine: a copy of the folder WITHOUT the owners file, and a trust file with no logs.
      const copy = join(R.t.dir, 'reader')
      cpSync(w.root, copy, { recursive: true })
      rmSync(join(copy, 'releases', x))
      R.t.env.cwd = copy
      const trust = trustFile(w, R.t.dir, [])
      const proof = join(copy, 'releases', basename(r1.proof))
      const alone = await run(R, 'verify', r1.package, '--proof', proof, '--trust', trust)
      expect(alone.code).toBe(3)
      expect(alone.err).toContain('The release is under version 2 of the ownership policy.')
      // With the node in its identity, verify asks GET /owners once and gets the change and the log of A.
      const config = identityFiles(R.t.env.home).config
      writeFileSync(config, jsonText({ ...(JSON.parse(readFileSync(config, 'utf8')) as object), nodes: [real.url] }))
      const r = await run(R, 'verify', r1.package, '--proof', proof, '--trust', trust)
      expect(r.code, r.err).toBe(0)
      expect(r.out).toContain('Owners changed: version 1 → 2 at release 1.')
      expect(r.out).toContain(`verified: release 1 of`)
    },
    SLOW,
  )
})

describe('sign when the last accepted release is before the cut of the top change', () => {
  it(
    'names the release to accept first, not a resolve record that drops the change',
    async () => {
      const w = await make(['A', 'B', 'C'], ['A', 'B'], 1)
      const [A, B, C] = [w.who('A'), w.who('B'), w.who('C')]
      const r0 = await sign(A)
      await accept(A, r0)
      await accept(B, r0)
      edit(B, w.root, '100\n')
      const r1 = await sign(B)
      await accept(B, r1)
      const x = await propose(B, '--add', C.id)
      await joined(C, x)
      await approved(B, x)
      // A accepted release 0 only. The change starts at release 2, after release 1.
      edit(A, w.root, '110\n')
      const r = await run(A, 'sign')
      expect(r.code).toBe(1)
      expect(r.err).toContain(`Run xpscapes verify --accept on release 1 (${r1.release}) first.`)
      expect(r.err).not.toContain('Make a resolve record')
      // After that, the first release under version 2 names the change.
      await accept(A, r1)
      const r2 = await sign(A)
      expect(r2.sequence).toBe(2)
    },
    SLOW,
  )
})

describe('a reader one and two changes behind', () => {
  it(
    'verifies the first release under two changes with one cut, and the second release under a third change',
    async () => {
      const w = await make(['A', 'B', 'C', 'R'], ['A'], 1)
      const [A, B, C, R] = [w.who('A'), w.who('B'), w.who('C'), w.who('R')]
      const r0 = await sign(A)
      await accept(A, r0)
      const trust = trustFile(w, R.t.dir, [logToJson((await A.identity()).log)])
      await accept(R, r0, '--trust', trust)
      // Two changes before the next release: both start at release 1.
      const x = await propose(A, '--add', B.id, '--threshold', '1')
      await joined(B, x)
      await approved(A, x)
      const z = await propose(A, '--add', C.id, '--threshold', '1')
      await joined(C, z)
      await approved(A, z)
      edit(A, w.root, '100\n')
      const r1 = await sign(A)
      const one = await run(R, 'verify', r1.package, '--proof', r1.proof, '--trust', trust, '--accept')
      expect(one.code, one.err).toBe(0)
      expect(one.out).toContain('Owners changed: version 1 → 2 at release 1.')
      expect(one.out).toContain('Owners changed: version 2 → 3 at release 1.')
      await accept(A, r1)
      // A third change starts at release 2. The reader is at release 1.
      const y = await propose(A, '--remove', C.id)
      await approved(A, y)
      edit(A, w.root, '120\n')
      const r2 = await sign(A)
      await accept(A, r2)
      edit(A, w.root, '130\n')
      const r3 = await sign(A)
      // Two releases ahead of the reader: it accepts them in order.
      const jump = await run(R, 'verify', r3.package, '--proof', r3.proof, '--trust', trust)
      expect(jump.code).toBe(3)
      expect((await run(R, 'verify', r2.package, '--proof', r2.proof, '--trust', trust, '--accept')).code).toBe(0)
      const last = await run(R, 'verify', r3.package, '--proof', r3.proof, '--trust', trust, '--accept')
      expect(last.code, last.err).toBe(0)
      expect(readCheckpoint(R.t.env.home, w.project.project, w.project.branch)).toMatchObject({
        id: r3.release,
        sequence: 3,
      })
    },
    SLOW,
  )
})

describe('a checkpoint whose policy does not agree with its change of owners', () => {
  it(
    'is refused by verify, sign and publish with the text of a damaged checkpoint, and verify --reset does not repair it',
    async () => {
      const w = await make(['A', 'B'], ['A'], 1)
      const [A, B] = [w.who('A'), w.who('B')]
      const r0 = await sign(A)
      await accept(A, r0)
      const x = await propose(A, '--add', B.id, '--threshold', '1')
      await joined(B, x)
      await approved(A, x)
      edit(A, w.root, '100\n')
      const r1 = await sign(A)
      await accept(A, r1)
      // A program writes the first policy into the checkpoint of release 1, which is under the change X.
      const stored = readCheckpoint(A.t.env.home, w.project.project, w.project.branch)!
      const path = checkpointFile(A.t.env.home, w.project.project, w.project.branch)
      writeFileSync(path, jsonText({ ...stored, policy: w.first.id }))
      // A damaged private file. The text names the file and the way out; verify --reset does not apply.
      const text =
        `The checkpoint ${path} does not agree with the changes of owners. Move it away, then run xpscapes ` +
        'verify --accept on the last release that you trust.'
      const v = await run(A, 'verify', r1.package, '--proof', r1.proof)
      expect(v.code).toBe(1)
      expect(v.err).toContain(text)
      edit(A, w.root, '110\n')
      const s = await run(A, 'sign')
      expect(s.code).toBe(1)
      expect(s.err).toContain(text)
      // The walk asks for no reset here (only row 7 of `verifyRelease` and step 5 of the walk ask for one).
      const reset = await run(A, 'verify', '--reset')
      expect(reset.code).toBe(1)
      expect(reset.err).toContain('The changes of owners do not ask you to go back. Nothing changed.')
    },
    SLOW,
  )
})

/**
 * A release that `p` signs by hand after release `after` with the given policy fields: an owner of the step
 * before a change signs late, after the cut. It reuses the package of `after`.
 */
async function signedBy(
  p: Who,
  w: World,
  after: SignedRelease,
  sequence: number,
  fields: { policy: string; policyVersion?: number },
  into: string,
  head?: string,
): Promise<SignedRelease> {
  const identity = await p.identity()
  const release = nextRelease({
    project: w.project.project,
    branch: w.project.branch,
    commit: { algorithm: 'sha1', id: git(p.t, w.root, 'rev-parse', 'HEAD') },
    sourceTree: (await readWorkTree(w.root, 'HEAD')).tree,
    manifest: after.manifest,
    checkpoint: { id: after.release, sequence: sequence - 1 },
    fields,
    signers: [{ person: p.id, keylog: head ?? identity.state.head }],
  })
  const bytes = encodeRelease(release)
  const key = deviceKeys(identity)[0]!
  const signature = await signChecked(p.t.env.signer, key, RELEASE_NAMESPACE, bytes)
  const proof = join(into, 'releases', `late-r${sequence}.proof.json`)
  writeFileSync(proof, jsonText(proofToJson({ bytes, signatures: [{ person: p.id, key: key.line, signature }] })))
  return {
    release: await recordId('stmt1', bytes),
    sequence,
    manifest: after.manifest,
    package: after.package,
    proof,
  }
}

describe('verify asks the node when the walk has needs', () => {
  it(
    'also for a release that verifies with the warning of row 16: the node log then makes it invalid (row 10)',
    async () => {
      const w = await make(['A', 'B', 'R'], ['A'], 1)
      const [A, B, R] = [w.who('A'), w.who('B'), w.who('R')]
      const n = await fakeNode(w, () => undefined)
      const r0 = await sign(A)
      await accept(A, r0)
      expect((await run(A, 'publish', r0.package, '--proof', r0.proof, '--node', n.url, '--no-git')).code).toBe(0)
      const x = await propose(A, '--add', B.id, '--threshold', '1')
      await joined(B, x)
      await approved(A, x)
      const v2 = policyOf((readOwners(w.root, x).decoded as { record: Parameters<typeof policyOf>[0] }).record)
      edit(A, w.root, '100\n')
      const r1 = await sign(A)
      await accept(A, r1)
      // The change Z (version 3) starts at release 2. The node gets the newest log of A with the release 1.
      const z = await propose(A, '--remove', B.id)
      await approved(A, z)
      const p1 = await run(A, 'publish', r1.package, '--proof', r1.proof, '--node', n.url, '--no-git')
      expect(p1.code, p1.err).toBe(0)

      // The reader has a copy of the folder whose owners file of Z has no key log of A that approves it.
      const copy = join(R.t.dir, 'reader')
      cpSync(w.root, copy, { recursive: true })
      R.t.env.cwd = copy
      const file = readOwners(copy, z)
      writeFileSync(join(copy, 'releases', z), jsonText(ownersFileToJson({ record: file.record, logs: [] })))
      // A signs release 2 under version 2, after the cut of Z: a release under the policy before.
      // It names the head of the log of A that the reader holds: the one that approves X.
      const headX = (await A.identity()).state.entries[1]!.id
      const lateOne = await signedBy(A, w, r1, 2, { policy: v2.id, policyVersion: 2 }, copy, headX)
      const trust = trustFile(w, R.t.dir, [])
      // Without a node the reader cannot know of Z's approval: verified, with the warning of row 16.
      const alone = await run(R, 'verify', lateOne.package, '--proof', lateOne.proof, '--trust', trust)
      expect(alone.code, alone.err).toBe(0)
      expect(alone.out).toContain('Warning: A change of owners may start at or before this release.')
      const config = identityFiles(R.t.env.home).config
      writeFileSync(config, jsonText({ ...(JSON.parse(readFileSync(config, 'utf8')) as object), nodes: [n.url] }))
      const r = await run(R, 'verify', lateOne.package, '--proof', lateOne.proof, '--trust', trust)
      expect(r.code).toBe(1)
      expect(r.err).toContain(
        'invalid: The owners changed the ownership policy at release 2. This release is under the policy before.',
      )
    },
    SLOW,
  )
})

/** A computer that meets each floor, for `xpscapes doctor`. */
const PROBE: ComputerProbe = {
  node: 'v24.13.0',
  git: 'git version 2.56.1',
  openssh: 'OpenSSH_10.6p1',
  gitLfs: null,
  rustc: null,
  nodePqcAlgorithms: [...REQUIRED_NODE_PQC],
  sshKeyTypes: ['sk-ssh-ed25519@openssh.com', 'ssh-mldsa44-ed25519'],
  sshFidoProvider: true,
  sshKeygen: { value: { path: '/opt/openssh/bin/ssh-keygen', version: 'OpenSSH_10.6p1' } },
  ssh: '/opt/openssh/bin/ssh',
  mlDsa: true,
}

/** The rows of `xpscapes doctor` for a person. */
async function rows(p: Who): Promise<Check[]> {
  await doctor(['--json'], p.t.env, async () => PROBE)
  p.err()
  return (JSON.parse(p.out()) as { checks: Check[] }).checks
}

describe('doctor and the changes of owners', () => {
  it(
    'shows an open change and its stale cut',
    async () => {
      const w = await make(['A', 'C'], ['A'], 1)
      const [A, C] = [w.who('A'), w.who('C')]
      const r0 = await sign(A)
      await accept(A, r0)
      const x = await propose(A, '--add', C.id)
      edit(A, w.root, '100\n')
      const r1 = await sign(A)
      await accept(A, r1)
      const one = await rows(A)
      expect(one.find((check) => check.id === 'open-change')).toMatchObject({ status: 'warn' })
      expect(one.find((check) => check.id === 'stale-cut')?.detail).toContain(
        `The change starts at release 1, and you accepted release 1 already.`,
      )
      expect(one.find((check) => check.id === 'open-change')?.detail).toBe(`A change of owners is open: releases/${x}.`)
    },
    SLOW,
  )
})

describe('verify --reset outside its two cases', () => {
  it(
    'refuses and writes nothing: a valid walk with no row 7, and a change of the checkpoint that the reader lacks',
    async () => {
      const w = await make(['A', 'B'], ['A'], 1)
      const [A, B] = [w.who('A'), w.who('B')]
      const r0 = await sign(A)
      await accept(A, r0)
      const x = await propose(A, '--add', B.id, '--threshold', '1')
      await joined(B, x)
      await approved(A, x)
      edit(A, w.root, '100\n')
      const r1 = await sign(A)
      await accept(A, r1)
      const before = snapshot(A.t.env.home, w.root)
      const valid = await run(A, 'verify', '--reset')
      expect(valid.code).toBe(1)
      expect(valid.err).toContain('The changes of owners do not ask you to go back. Nothing changed.')
      expect(snapshot(A.t.env.home, w.root)).toEqual(before)
      // The owners file of X is gone: the walk cannot reach the change of the checkpoint, and gives no reset.
      rmSync(join(w.root, 'releases', x))
      const gone = snapshot(A.t.env.home, w.root)
      const lacking = await run(A, 'verify', '--reset')
      expect(lacking.code).toBe(1)
      expect(lacking.err).toContain('is not on the chain that you hold')
      expect(lacking.err).toContain('Nothing changed.')
      expect(snapshot(A.t.env.home, w.root)).toEqual(gone)
    },
    SLOW,
  )
})

describe('borrow a release after a change of owners', () => {
  it(
    'takes the entry with a trust file that holds the change, and refuses a release under the policy before',
    async () => {
      const w = await make(['A', 'B', 'R'], ['A'], 1)
      const [A, B, R] = [w.who('A'), w.who('B'), w.who('R')]
      const r0 = await sign(A)
      await accept(A, r0)
      const x = await propose(A, '--add', B.id, '--threshold', '1')
      await joined(B, x)
      await approved(A, x)
      edit(A, w.root, '100\n')
      const r1 = await sign(A)
      // The Scape of R that borrows, and the trust file of R: the first policy, the change X, the log of A.
      const { root } = makeScape(R.t, 'borrower')
      R.t.env.cwd = root
      const path = join(R.t.dir, 'trust.json')
      const value = trustToJson({
        project: w.project.project,
        branch: w.project.branch,
        policy: w.first,
        logs: [],
        changes: [],
        follow: [],
        root: null,
        heads: [],
      })
      const changes = [toBase64(readOwners(w.root, x).record)]
      const logs = readOwners(w.root, x).logs.map((log) => logToJson(log))
      writeFileSync(path, jsonText({ ...value, logs, changes }))
      const got = await run(R, 'borrow', r1.package, 'tempo', '--proof', r1.proof, '--trust', path, '--replace')
      expect(got.code, got.err).toBe(0)
      // A late release 1 under the first policy, signed by A after the cut, is refused.
      const lateOne = await signedBy(A, w, r0, 1, { policy: w.first.id }, w.root)
      const late = await run(
        R,
        'borrow',
        lateOne.package,
        'tempo',
        '--proof',
        lateOne.proof,
        '--trust',
        path,
        '--replace',
      )
      expect(late.code).not.toBe(0)
      // The record of release 1 is the checkpoint now: row 9 refuses the release under version 1.
      expect(late.err).toContain('invalid — The release rolls back the ownership policy version.')
    },
    SLOW,
  )
})
