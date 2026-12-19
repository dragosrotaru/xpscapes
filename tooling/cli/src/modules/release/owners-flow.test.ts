/**
 * The release flow after a change of owners (docs/tooling/cli.md, 'After the change'): sign, verify (and --accept,
 * --reset), publish on the stand-in node, and a second machine. The changes are made with the real `xpscapes owners`
 * actions, and each person has real test keys.
 */
import { cpSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  RELEASE_NAMESPACE,
  REQUIRED_NODE_PQC,
  decodeRecord,
  encodeRelease,
  readWorkTree,
  recordId,
} from '../../deps.ts'
import type { Check, ComputerProbe } from '../doctor/_domain/checks.ts'
import { doctor } from '../doctor/doctor.ts'
import { git } from '../../testing.ts'
import { contactFile, contactRecord } from '../identity/_repo/contacts.ts'
import { deviceKeys, identityFiles, readBranchLogs, readCheckpoint, writeFollow } from '../identity/_repo/home.ts'
import { logToJson } from '../identity/_schemas/keylog.ts'
import { signChecked } from '../identity/_services/signer.ts'
import { ownersFileToJson } from '../owners/_schemas/owners-file.ts'
import { policyOf } from '../owners/_services/folder.ts'
import { contact, ownersFiles, person, readOwners, world, type Who } from '../owners/testing.ts'
import { startFakeNode, type FakeNode, type FakeNodeOptions, type Recorded, type Reply } from '../publish/testing.ts'
import { jsonText } from '../shared/_services/files.ts'
import { nextRelease } from './_domain/release.ts'
import { proofFromJson, proofToJson, trustToJson } from './_schemas/proof.ts'

let done: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of done) await cleanup()
  done = []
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

/** The row of the project file in the answer of `xpscapes doctor` for a person. */
async function projectRow(who: Who): Promise<Check> {
  await doctor(['--json'], who.t.env, async () => PROBE)
  const checks = (JSON.parse(who.out()) as { checks: Check[] }).checks
  who.err()
  return checks.find((check) => check.id === 'project')!
}

/** A test that makes many keys and runs many commands: the computer is shared. */
const SLOW = 180_000

async function make(labels: string[], owners: string[], threshold: number) {
  const w = await world(labels, owners, threshold)
  done.push(w.cleanup)
  return w
}

type World = Awaited<ReturnType<typeof make>>

async function run(p: Who, ...argv: string[]) {
  const code = await p.run(...argv)
  return { code, out: p.out(), err: p.err() }
}

type SignedRelease = {
  release: string
  sequence: number
  manifest: string
  package: string
  proof: string
  approved: string[]
  complete: boolean
}

async function sign(p: Who, ...more: string[]): Promise<SignedRelease> {
  const r = await run(p, 'sign', '--json', ...more)
  if (r.code !== 0) throw Error(`sign failed: ${r.err}`)
  return JSON.parse(r.out) as SignedRelease
}

/** A new commit of the Scape folder, so that the next release has new files. */
function edit(p: Who, root: string, value: string) {
  writeFileSync(join(root, 'content', 'tempo.pal'), value)
  git(p.t, root, 'commit', '-q', '-am', 'Change')
}

async function propose(p: Who, ...argv: string[]): Promise<string> {
  const root = p.t.env.cwd
  const before = new Set(ownersFiles(root))
  const r = await run(p, 'owners', 'propose', ...argv, '--offline')
  if (r.code !== 0) throw Error(`propose failed: ${r.err}`)
  const made = ownersFiles(root).filter((name) => !before.has(name))
  if (made.length !== 1) throw Error('propose wrote no file')
  return made[0]!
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

const idOf = (root: string, file: string) => recordId('stmt1', readOwners(root, file).record)

/** The record of a release in a proof file. */
const recordOf = (proof: string) => decodeRecord(proofFromJson(JSON.parse(readFileSync(proof, 'utf8'))).bytes)

/** A trust file of a reader: the first policy, the given logs, no changes, the given follow. */
function trustFile(w: World, dir: string, logs: unknown[], follow: string[] = []): string {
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
  writeFileSync(path, jsonText({ ...value, logs, follow }))
  return path
}

/**
 * A release that the person `p` signs by hand under the FIRST policy, after release `after`: the release that a
 * removed owner (or an owner who did not see the change) makes late. It reuses the package of `after`.
 */
async function late(p: Who, w: World, after: SignedRelease, sequence: number, into: string) {
  const identity = await p.identity()
  const release = nextRelease({
    project: w.project.project,
    branch: w.project.branch,
    commit: { algorithm: 'sha1', id: git(p.t, w.root, 'rev-parse', 'HEAD') },
    sourceTree: (await readWorkTree(w.root, 'HEAD')).tree,
    manifest: after.manifest,
    checkpoint: { id: after.release, sequence: sequence - 1 },
    fields: { policy: w.first.id },
    signers: [{ person: p.id, keylog: identity.state.head }],
  })
  const bytes = encodeRelease(release)
  const key = deviceKeys(identity)[0]!
  const signature = await signChecked(p.t.env.signer, key, RELEASE_NAMESPACE, bytes)
  const proof = join(into, 'releases', `late-r${sequence}.proof.json`)
  writeFileSync(proof, jsonText(proofToJson({ bytes, signatures: [{ person: p.id, key: key.line, signature }] })))
  const made: SignedRelease = {
    release: await recordId('stmt1', bytes),
    sequence,
    manifest: after.manifest,
    package: after.package,
    proof,
    approved: [p.id],
    complete: true,
  }
  return made
}

/** A copy of the Scape folder for another machine, and the files of a release in it. */
function clone(w: World, p: Who, name: string): string {
  const copy = join(p.t.dir, name)
  cpSync(w.root, copy, { recursive: true })
  p.t.env.cwd = copy
  return copy
}

function moved(s: SignedRelease, root: string): SignedRelease {
  return {
    ...s,
    package: join(root, 'releases', basename(s.package)),
    proof: join(root, 'releases', basename(s.proof)),
  }
}

async function node(
  w: World,
  answer?: (request: Recorded) => Reply | undefined,
  options: FakeNodeOptions = {},
): Promise<FakeNode> {
  // The clock of the test env: the node checks the time of a request for a repository. The node reads `options`
  // at each request, so a test can change it later.
  Object.assign(options, {
    now: () => new Date('2027-01-02T03:04:05Z'),
    ...(answer ? { answer: (request: Recorded) => answer(request) } : {}),
  })
  const n = await startFakeNode(options)
  done.push(() => n.stop())
  for (const p of w.people) p.t.env.fetch = globalThis.fetch
  return n
}

describe('a change of owners, then sign, verify --accept and publish', () => {
  it(
    'signs under the new policy, publishes the owners file first, and a clone on a second machine verifies',
    async () => {
      const w = await make(['A', 'B', 'R'], ['A'], 1)
      const [A, B, R] = [w.who('A'), w.who('B'), w.who('R')]
      const n = await node(w)
      const r0 = await sign(A)
      await accept(A, r0)
      let p = await run(A, 'publish', r0.package, '--proof', r0.proof, '--node', n.url, '--no-git')
      expect(p.code, p.err).toBe(0)

      const x = await propose(A, '--add', B.id, '--threshold', '1')
      await joined(B, x)
      await approved(A, x)
      const xid = await idOf(w.root, x)
      const decoded = readOwners(w.root, x).decoded
      if (decoded.kind !== 'change') throw Error('Not a change.')
      const v2 = policyOf(decoded.record)

      edit(A, w.root, '100\n')
      const r1 = await sign(A)
      expect(r1.complete).toBe(true)
      expect(recordOf(r1.proof)).toMatchObject({
        sequence: 1,
        previous: r0.release,
        policy: v2.id,
        policyVersion: 2,
        policyRotation: xid,
      })
      const verified = await accept(A, r1)
      expect(verified.out).toContain('Owners changed: version 1 → 2 at release 1.')
      expect(readCheckpoint(A.t.env.home, w.project.project, w.project.branch)).toMatchObject({
        id: r1.release,
        sequence: 1,
        policy: v2.id,
        rotation: xid,
      })

      p = await run(A, 'publish', r1.package, '--proof', r1.proof, '--node', n.url, '--no-git')
      expect(p.code, p.err).toBe(0)
      expect(p.err).toContain(`The node now holds releases/${x}.`)
      const repo = [...n.repos.values()][0]!
      expect([...repo.owners.get(w.project.branch)!.keys()]).toEqual([xid])
      expect(repo.releases.at(-1)).toMatchObject({ id: r1.release, policy: v2.id, rotation: xid })
      // The node gets the logs of the path, then the owners file, then the release.
      const writes = n.requests.filter((r) => r.method === 'POST').map((r) => r.path.split('/').at(-1))
      expect(writes.indexOf('owners')).toBeGreaterThan(writes.lastIndexOf('identities'))
      expect(writes.indexOf('owners')).toBeLessThan(writes.lastIndexOf('releases'))

      // A late release under the policy before is refused, also at first contact (row 10).
      const copyB = clone(w, B, 'clone')
      const lateOne = await late(A, w, r0, 1, copyB)
      const refused = await run(B, 'verify', lateOne.package, '--proof', lateOne.proof)
      expect(refused.code).toBe(1)
      expect(refused.err).toContain(
        'invalid: The owners changed the ownership policy at release 1. This release is under the policy before.',
      )

      // The second machine: B, a new owner, verifies the clone with its own trust and accepts the release. Its
      // contact of A is older than the copy in the owners file: --accept updates it and writes logs.json.
      const b = await accept(B, moved(r1, copyB))
      expect(b.out).toContain('verified: release 1')
      expect(b.out).toContain('Updated the key log of A: 2 entries.')
      expect((await contactRecord(B.t.env.home, A.id))!.state.entries.length).toBe(2)
      const kept = await readBranchLogs(B.t.env.home, w.project.project, w.project.branch)
      expect(kept.map((item) => item.state.person).toSorted()).toEqual([A.id, B.id].toSorted())

      // A reader with no contact of A and B: --accept adds no contact, it prints the command.
      const copyR = clone(w, R, 'reader')
      for (const other of [A, B]) expect(existsSync(contactFile(R.t.env.home, other.id))).toBe(true)
      const lonely = await person('L')
      done.push(() => lonely.t.cleanup())
      lonely.t.env.cwd = copyR
      const trust = trustFile(w, lonely.t.dir, [])
      const r = await run(
        lonely,
        'verify',
        moved(r1, copyR).package,
        '--proof',
        moved(r1, copyR).proof,
        '--trust',
        trust,
        '--accept',
      )
      expect(r.code, r.err).toBe(0)
      expect(r.out).toContain(`Add ${A.id} as a contact: xpscapes contact add ${A.id} --node <address> --name <name>.`)
      expect(r.out).toContain(`Add ${B.id} as a contact:`)
      expect(existsSync(join(lonely.t.env.home, 'contacts'))).toBe(false)
      const logs = await readBranchLogs(lonely.t.env.home, w.project.project, w.project.branch)
      expect(logs.map((item) => item.state.person).toSorted()).toEqual([A.id, B.id].toSorted())
    },
    SLOW,
  )
})

describe('verify --reset', () => {
  it(
    'goes back past a release under the policy before (row 7), and then accepts the release under the change',
    async () => {
      const w = await make(['A', 'B', 'R'], ['A'], 1)
      const [A, B, R] = [w.who('A'), w.who('B'), w.who('R')]
      const r0 = await sign(A)
      await accept(A, r0)
      // The reader has its own copy of the folder and a trust file with the key log of A.
      const copy = clone(w, R, 'reader')
      const trust = trustFile(w, R.t.dir, [logToJson((await A.identity()).log)])
      await accept(R, moved(r0, copy), '--trust', trust)
      // A late release 1 under the first policy reaches the reader before the change does.
      const lateOne = await late(A, w, r0, 1, copy)
      await accept(R, lateOne, '--trust', trust)

      const x = await propose(A, '--add', B.id, '--threshold', '1')
      await joined(B, x)
      await approved(A, x)
      edit(A, w.root, '100\n')
      const r1 = await sign(A)
      for (const file of [x, basename(r1.package), basename(r1.proof)])
        cpSync(join(w.root, 'releases', file), join(copy, 'releases', file))

      const before = await run(R, 'verify', moved(r1, copy).package, '--proof', moved(r1, copy).proof, '--trust', trust)
      expect(before.code).toBe(1)
      expect(before.err).toContain(
        'invalid: This reader accepted release 1 under the policy before, but the owners changed the policy at ' +
          `release 1. That release is not valid. Run xpscapes verify --reset to go back to release ${r0.release}.`,
      )
      // A reset that the walk does not ask for, before: nothing. Now: back to release 0.
      const reset = await run(R, 'verify', '--reset', '--trust', trust)
      expect(reset.code, reset.err).toBe(0)
      expect(reset.out).toContain(
        `These releases stop being valid here: release 1 to release 1 (you accepted ${lateOne.release}).`,
      )
      expect(reset.out).toContain(`Your last accepted release is release 0 now: ${r0.release}.`)
      expect(readCheckpoint(R.t.env.home, w.project.project, w.project.branch)).toMatchObject({
        id: r0.release,
        sequence: 0,
        manifest: r0.manifest,
        policy: w.first.id,
        rotation: null,
      })
      const again = await run(R, 'verify', '--reset', '--trust', trust)
      expect(again.code).toBe(1)
      expect(again.err).toContain('The changes of owners do not ask you to go back. Nothing changed.')
      const after = await accept(R, moved(r1, copy), '--trust', trust)
      expect(after.out).toContain('Freshness: next.')
    },
    SLOW,
  )
})

describe('sign after a change of owners', () => {
  it(
    'in a 2-of-2 project that replaces B with C: A signs 1 of 2, the new owner C approves second',
    async () => {
      const w = await make(['A', 'B', 'C'], ['A', 'B'], 2)
      const [A, B, C] = [w.who('A'), w.who('B'), w.who('C')]
      const r0 = await sign(A, '--with', B.id)
      expect(r0.complete).toBe(false)
      const second = await run(B, 'sign', '--proof', r0.proof, '--package', r0.package, '--json')
      expect(second.code, second.err).toBe(0)
      await accept(A, r0)
      await accept(B, r0)

      const x = await propose(A, '--add', C.id, '--remove', B.id, '--threshold', '2', '--all-must-sign')
      await joined(C, x)
      await approved(A, x)
      await approved(B, x)
      // The new owner accepts the last release before the first sign (cli.md, 'Before you start').
      await accept(C, r0)

      // A change of version 3 is open: sign warns and does not refuse.
      const z = await propose(A, '--threshold', '1')
      edit(A, w.root, '100\n')
      const signed = await run(A, 'sign', '--with', C.id, '--json')
      expect(signed.code, signed.err).toBe(0)
      expect(signed.err).toContain(`Warning: A change of owners is open: releases/${z}. This release makes it stale.`)
      const r1 = JSON.parse(signed.out) as SignedRelease
      expect(r1).toMatchObject({ approved: [A.id], complete: false })
      expect(signed.err).toContain('Policy    2 of 2 owners')
      const added = await run(C, 'sign', '--proof', r1.proof, '--package', r1.package, '--json')
      expect(added.code, added.err).toBe(0)
      expect(JSON.parse(added.out)).toMatchObject({ complete: true, approved: [A.id, C.id].toSorted() })
      // B is no owner of the top step: its approval of a release is refused.
      const removed = await run(B, 'sign', '--proof', r1.proof, '--package', r1.package)
      expect(removed.code).toBe(1)
      expect(removed.err).toContain('You are not an owner of this project')
    },
    SLOW,
  )

  it(
    'after a transfer A → C: the new owner C verifies, accepts, signs and publishes; A is no owner now',
    async () => {
      const w = await make(['A', 'C'], ['A'], 1)
      const [A, C] = [w.who('A'), w.who('C')]
      const n = await node(w)
      const r0 = await sign(A)
      await accept(A, r0)
      expect((await run(A, 'publish', r0.package, '--proof', r0.proof, '--node', n.url, '--no-git')).code).toBe(0)

      const x = await propose(A, '--add', C.id, '--remove', A.id)
      await joined(C, x)
      await approved(A, x)
      const xid = await idOf(w.root, x)
      // Before C accepts the last release, sign names it.
      edit(C, w.root, '100\n')
      const early = await run(C, 'sign')
      expect(early.code).toBe(1)
      expect(early.err).toContain(`Run xpscapes verify --accept on release 0 (${r0.release}) first.`)
      await accept(C, r0)
      const r1 = await sign(C)
      expect(r1.complete).toBe(true)
      expect(recordOf(r1.proof)).toMatchObject({ policyVersion: 2, policyRotation: xid })
      const p = await run(C, 'publish', r1.package, '--proof', r1.proof, '--node', n.url, '--no-git')
      expect(p.code, p.err).toBe(0)
      expect([...n.repos.values()][0]!.releases.at(-1)).toMatchObject({ id: r1.release, rotation: xid })
      expect(readCheckpoint(C.t.env.home, w.project.project, w.project.branch)).toMatchObject({ rotation: xid })
      // A is not an owner of the top step: its own trust is refused, and it cannot publish.
      const own = await run(A, 'verify', r1.package, '--proof', r1.proof)
      expect(own.code).toBe(2)
      expect(own.err).toContain('The project in this folder is not yours')
      const pub = await run(A, 'publish', r1.package, '--proof', r1.proof, '--node', n.url, '--no-git')
      expect(pub.code).toBe(1)
      expect(pub.err).toContain('You are not an owner in the policy of xpscapes.json and of the changes of owners')
      // The owner row of doctor uses the owners of the top step too.
      expect((await projectRow(A)).detail).toContain('The owners do not include you')
      expect(await projectRow(C)).toMatchObject({ status: 'ok' })
    },
    SLOW,
  )
})

describe('copies of a key log, and the choice of the person', () => {
  it(
    'ignores a forked copy in an owners file with the warning, and verify still passes',
    async () => {
      const w = await make(['A', 'B'], ['A'], 1)
      const [A, B] = [w.who('A'), w.who('B')]
      const r0 = await sign(A)
      await accept(A, r0)
      const x = await propose(A, '--add', B.id, '--threshold', '1')
      await joined(B, x)
      // A second machine of A: the same keys, its own home folder and Scape folder.
      const home2 = join(A.t.dir, 'home2')
      const root2 = join(A.t.dir, 'copy')
      cpSync(A.t.env.home, home2, { recursive: true })
      cpSync(w.root, root2, { recursive: true })
      await approved(A, x)
      // B trusts the copy of A that approves X.
      await contact(B, A)
      const first = { home: A.t.env.home, cwd: A.t.env.cwd }
      Object.assign(A.t.env, { home: home2, cwd: root2 })
      const y = await propose(A, '--require-suite', 'sk-ssh-ed25519@openssh.com')
      await approved(A, y)
      Object.assign(A.t.env, first)
      // The owners file of Y carries the other copy of the log of A into the shared folder.
      cpSync(join(root2, 'releases', y), join(w.root, 'releases', y))

      edit(A, w.root, '100\n')
      const r1 = await sign(A)
      const r = await run(B, 'verify', r1.package, '--proof', r1.proof)
      expect(r.code, r.err).toBe(0)
      expect(r.err).toContain('You hold a copy of the key log of A (2 entries, head')
      expect(r.err).toContain(`Another copy from releases/${y} differs from entry 1. You keep your copy`)
      expect(r.out).toContain('Owners changed: version 1 → 2 at release 1.')
    },
    SLOW,
  )

  it(
    'verify --trust with follow.json and the follow of the trust file: two picks at one version are refused',
    async () => {
      const w = await make(['A', 'B', 'C', 'D', 'R'], ['A', 'B'], 1)
      const [A, B, C, D, R] = [w.who('A'), w.who('B'), w.who('C'), w.who('D'), w.who('R')]
      const r0 = await sign(A)
      await accept(A, r0)
      await accept(B, r0)
      const x = await propose(A, '--add', C.id)
      const y = await propose(B, '--add', D.id)
      await joined(C, x)
      await joined(D, y)
      // B approves Y on a copy of the folder where X has no approval yet: two valid changes of version 2.
      const root2 = join(B.t.dir, 'copy')
      cpSync(w.root, root2, { recursive: true })
      await approved(A, x)
      B.t.env.cwd = root2
      await approved(B, y)
      B.t.env.cwd = w.root
      cpSync(join(root2, 'releases', y), join(w.root, 'releases', y), { force: true })
      const [xid, yid] = [await idOf(w.root, x), await idOf(w.root, y)]

      R.t.env.cwd = w.root
      const trust = trustFile(w, R.t.dir, [], [xid])
      writeFollow(R.t.env.home, w.project.project, w.project.branch, [yid])
      const both = await run(R, 'verify', r0.package, '--proof', r0.proof, '--trust', trust)
      expect(both.code).toBe(1)
      expect(both.err).toContain(
        `conflict: Your trust file follows ${xid} and this computer follows ${yid}. Remove one: xpscapes owners ` +
          'follow --none 2, or edit the trust file.',
      )
      // The same pick in both: the walk goes on through X.
      writeFollow(R.t.env.home, w.project.project, w.project.branch, [xid])
      const one = await run(R, 'verify', r0.package, '--proof', r0.proof, '--trust', trust)
      expect(one.code, one.err).toBe(0)
      // No pick at all: every reader stops at the conflict.
      writeFollow(R.t.env.home, w.project.project, w.project.branch, [])
      const none = await run(R, 'verify', r0.package, '--proof', r0.proof, '--trust', trustFile(w, R.t.dir, []))
      expect(none.code).toBe(1)
      expect(none.err).toContain('2 changes of owners have version 2')
    },
    SLOW,
  )
})

describe('contact add after a change of keys', () => {
  it(
    'shows the head and the count, and Approves for a newer log with anchors',
    async () => {
      const w = await make(['A', 'B'], ['A'], 1)
      const [A, B] = [w.who('A'), w.who('B')]
      const x = await propose(A, '--add', B.id, '--threshold', '1')
      await joined(B, x)
      await approved(A, x)
      const file = join(B.t.dir, 'a-keylog.json')
      const log = (await A.identity()).log
      writeFileSync(file, jsonText(logToJson(log)))
      const r = await run(B, 'contact', 'add', file, '--person', A.id)
      expect(r.code, r.err).toBe(0)
      expect(r.out).toContain(`Approves: ${await idOf(w.root, x)}`)
      expect(r.out).toContain(
        `Head ${(await A.identity()).state.head} (2 entries). Compare the head with the person on a channel that you trust.`,
      )
      expect(readdirSync(join(B.t.env.home, 'contacts')).length).toBe(1)
    },
    SLOW,
  )
})

describe('the node and the changes of owners', () => {
  it(
    'asks the node once for its changes of owners when the reader needs them, and verifies',
    async () => {
      const w = await make(['A', 'B', 'R'], ['A'], 1)
      const [A, B, R] = [w.who('A'), w.who('B'), w.who('R')]
      const n = await node(w)
      const r0 = await sign(A)
      await accept(A, r0)
      expect((await run(A, 'publish', r0.package, '--proof', r0.proof, '--node', n.url, '--no-git')).code).toBe(0)
      const x = await propose(A, '--add', B.id, '--threshold', '1')
      await joined(B, x)
      await approved(A, x)
      edit(A, w.root, '100\n')
      const r1 = await sign(A)
      await accept(A, r1)
      expect((await run(A, 'publish', r1.package, '--proof', r1.proof, '--node', n.url, '--no-git')).code).toBe(0)

      // The reader has the owners file without the key log of A that approves it: its contact of A is older.
      const copy = clone(w, R, 'reader')
      const file = readOwners(copy, x)
      const headA = (await contactRecord(R.t.env.home, A.id))!.state.head
      // The log of A has two entries (the anchor); the log of B, who only joined, has one.
      writeFileSync(
        join(copy, 'releases', x),
        jsonText(ownersFileToJson({ record: file.record, logs: file.logs.filter((log) => log.length === 1) })),
      )
      const trust = trustFile(w, R.t.dir, [])
      const here = moved(r1, copy)
      const before = await run(R, 'verify', here.package, '--proof', here.proof, '--trust', trust)
      expect(before.code).toBe(3)
      expect(before.err).toContain(
        'cannot verify: The release is under version 2 of the ownership policy. This reader knows the owners only up to version 1.',
      )
      expect(before.err).toContain(
        'Need the change of owners to version 2, with the key logs that approve it. Run git pull in the Scape folder.',
      )
      expect(before.err).toContain(
        `Need the key log of ${A.id} (A), newer than entry ${headA}. Run git pull in the Scape folder, or ` +
          'xpscapes contact add <file>.',
      )
      // With a node in the identity: one GET /owners, then the walk reaches version 2.
      const config = identityFiles(R.t.env.home).config
      writeFileSync(config, jsonText({ ...(JSON.parse(readFileSync(config, 'utf8')) as object), nodes: [n.url] }))
      const asked = n.requests.length
      const after = await run(R, 'verify', here.package, '--proof', here.proof, '--trust', trust)
      expect(after.code, after.err).toBe(0)
      expect(after.out).toContain('Owners changed: version 1 → 2 at release 1.')
      expect(n.requests.slice(asked).filter((r) => r.path.endsWith('/owners'))).toHaveLength(1)
    },
    SLOW,
  )

  it(
    'names each person whose key log the node left out of a full answer, with the command that gets it',
    async () => {
      const w = await make(['A', 'B', 'R'], ['A'], 1)
      const [A, B, R] = [w.who('A'), w.who('B'), w.who('R')]
      const options: FakeNodeOptions = {}
      const n = await node(w, undefined, options)
      const r0 = await sign(A)
      await accept(A, r0)
      expect((await run(A, 'publish', r0.package, '--proof', r0.proof, '--node', n.url, '--no-git')).code).toBe(0)
      const x = await propose(A, '--add', B.id, '--threshold', '1')
      await joined(B, x)
      await approved(A, x)
      edit(A, w.root, '100\n')
      const r1 = await sign(A)
      await accept(A, r1)
      expect((await run(A, 'publish', r1.package, '--proof', r1.proof, '--node', n.url, '--no-git')).code).toBe(0)
      // The bound of the answer: the log of B (1 entry) fits, the log of A (2 entries) does not.
      const full = (await (await fetch(`${n.url}/api/v1/repos/aurora/owners`)).json()) as { logs: unknown[][] }
      const logOf = (entries: number) => full.logs.find((log) => log.length === entries)!
      const size = (log: unknown[], left: string) =>
        Buffer.byteLength(JSON.stringify({ ...full, logs: [log], logsLeftOut: [left] }))
      expect(size(logOf(1), A.id)).toBeLessThan(size(logOf(2), B.id))
      options.ownersAnswerBytes = size(logOf(1), A.id)
      const served = (await (await fetch(`${n.url}/api/v1/repos/aurora/owners`)).json()) as Record<string, unknown>
      expect(served).toMatchObject({ logs: [logOf(1)], logsLeftOut: [A.id] })

      // The reader has the owners file without the key log of A that approves it, and asks the node.
      const copy = clone(w, R, 'reader')
      const file = readOwners(copy, x)
      writeFileSync(
        join(copy, 'releases', x),
        jsonText(ownersFileToJson({ record: file.record, logs: file.logs.filter((log) => log.length === 1) })),
      )
      const trust = trustFile(w, R.t.dir, [])
      const here = moved(r1, copy)
      const config = identityFiles(R.t.env.home).config
      writeFileSync(config, jsonText({ ...(JSON.parse(readFileSync(config, 'utf8')) as object), nodes: [n.url] }))
      const r = await run(R, 'verify', here.package, '--proof', here.proof, '--trust', trust)
      expect(r.code).toBe(3)
      expect(r.err).toContain(
        `The node left out the key log of A: its answer was full. Get it from the person: xpscapes contact add ${A.id} ` +
          '--node <address> --name <name>.',
      )
    },
    SLOW,
  )

  it(
    'shows a cannot-verify 422 with its needs and a conflict 409 of a node as plain lines',
    async () => {
      const w = await make(['A', 'B'], ['A'], 1)
      const [A, B] = [w.who('A'), w.who('B')]
      let hook: ((request: Recorded) => Reply | undefined) | undefined
      const n = await node(w, (request) => hook?.(request))
      const r0 = await sign(A)
      await accept(A, r0)
      expect((await run(A, 'publish', r0.package, '--proof', r0.proof, '--node', n.url, '--no-git')).code).toBe(0)
      const x = await propose(A, '--add', B.id, '--threshold', '1')
      await joined(B, x)
      await approved(A, x)
      edit(A, w.root, '100\n')
      const r1 = await sign(A)
      await accept(A, r1)
      const reason = `The reader does not have the key log of the new owner ${B.id}.`
      hook = (request) =>
        request.method === 'POST' && request.path.endsWith('/owners')
          ? {
              status: 422,
              body: { status: 'cannot-verify', reason, need: [{ kind: 'keylog', person: B.id }] },
            }
          : undefined
      const owners = await run(A, 'publish', r1.package, '--proof', r1.proof, '--node', n.url, '--no-git')
      expect(owners.code).toBe(1)
      expect(owners.err).toContain(`The node refuses a change of owners: ${reason.slice(0, -1)}`)
      expect(owners.err).toContain(
        `Need the key log of ${B.id}. Run git pull in the Scape folder, or xpscapes contact add <file>.`,
      )
      hook = (request) =>
        request.method === 'POST' && request.path.endsWith('/releases')
          ? {
              status: 409,
              body: {
                status: 'conflict',
                version: 2,
                ids: [],
                reason: "The node's operator must choose one change of owners.",
              },
            }
          : undefined
      const conflict = await run(A, 'publish', r1.package, '--proof', r1.proof, '--node', n.url, '--no-git')
      expect(conflict.code).toBe(1)
      expect(conflict.err).toContain(
        "The node refuses the release: The node's operator must choose one change of owners",
      )
    },
    SLOW,
  )
})
