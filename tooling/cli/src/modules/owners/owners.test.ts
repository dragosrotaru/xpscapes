import { cpSync, mkdirSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  KEYLOG_NAMESPACE,
  encodeEntry,
  encodeRelease,
  recordId,
  trustText,
  type Release,
  type Signed,
} from '../../deps.ts'
import {
  Person,
  WORLD_BRANCH,
  WORLD_PROJECT,
  change,
  firstPolicy,
  firstStep,
  resolve,
  stmt,
  type Rec,
} from '../../deps.testing.ts'
import { makeScape, testEnv } from '../../testing.ts'
import { rotationEntry } from '../identity/_domain/entry.ts'
import { readKeyFile } from '../identity/_domain/keys.ts'
import { readFollow, saveKeyLog, writeCheckpoint } from '../identity/_repo/home.ts'
import { proofToJson } from '../release/_schemas/proof.ts'
import { jsonText } from '../shared/_services/files.ts'
import { startFakeNode, type FakeNode } from '../publish/testing.ts'
import { contactFile } from '../identity/_repo/contacts.ts'
import { readAnchored } from './_repo/anchored.ts'
import { ownersFileToJson } from './_schemas/owners-file.ts'
import { ownersFileName, writeOwnersFile } from './_repo/history.ts'
import { contact, edited, ownersFiles, person, readOwners, snapshot, world, type Who } from './testing.ts'

let done: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of done) await cleanup()
  done = []
})

async function make(
  labels: string[],
  owners: string[],
  threshold: number,
  headSigners?: { owners: string[]; threshold: number },
) {
  const w = await world(labels, owners, threshold, headSigners)
  done.push(w.cleanup)
  return w
}

type World = Awaited<ReturnType<typeof make>>

/** Runs a command of a person and gives the exit code, the result and the words for the person. */
async function run(p: Who, ...argv: string[]) {
  const code = await p.run(...argv)
  return { code, out: p.out(), err: p.err() }
}

/** The fields of `owners status --json` that the tests read. */
type Status = {
  version: number
  policy: { owners: string[]; threshold: number }
  steps: { rotation: string; warnings: string[] }[]
  open: { id: string; approvedBy: string[]; waiting: string[] }[]
  follow: { id: string; used: boolean }[]
  reason: string | null
}

async function statusOf(p: Who) {
  const r = await run(p, 'owners', 'status', '--json')
  return { code: r.code, value: JSON.parse(r.out) as Status }
}

/** Each folder that a command can write: the Scape folder and each home folder. */
const folders = (w: World, ...extra: string[]) => [w.root, ...w.people.map((p) => p.t.env.home), ...extra]

/** A refusal: the exact text and exit code, no signature of any key, and no file written in any folder. */
async function refused(w: World, p: Who, argv: string[], text: string, exit = 1, extra: string[] = []) {
  const before = snapshot(...folders(w, ...extra))
  p.touches()
  const r = await run(p, ...argv)
  expect(r.err).toContain(text)
  expect(r.code).toBe(exit)
  expect(p.touches()).toEqual({})
  expect(snapshot(...folders(w, ...extra))).toEqual(before)
  return r
}

/** `A propose ...` and the name of the new file. */
async function propose(_w: World, p: Who, ...argv: string[]): Promise<string> {
  const root = p.t.env.cwd
  const before = new Set(ownersFiles(root))
  const r = await run(p, 'owners', 'propose', ...argv)
  if (r.code !== 0) throw Error(`propose failed: ${r.err}`)
  const made = ownersFiles(root).filter((name) => !before.has(name))
  if (made.length !== 1) throw Error('propose wrote no file')
  return made[0]!
}

async function approve(p: Who, ...files: string[]) {
  return run(p, 'owners', 'approve', ...files.map((file) => `releases/${file}`), '--with', p.paper, '--offline')
}

async function joined(p: Who, file: string) {
  const r = await run(p, 'owners', 'join', `releases/${file}`)
  if (r.code !== 0) throw Error(`join failed: ${r.err}`)
  return r
}

const idOf = (w: World, file: string) => recordId('stmt1', readOwners(w.root, file).record)

describe('the common cases of cli.md, with the signatures of each key', () => {
  it('A (1 of 1) adds B, threshold 1: B 1, A 1 = 2 touches', async () => {
    const w = await make(['A', 'B'], ['A'], 1)
    const [A, B] = [w.who('A'), w.who('B')]
    const file = await propose(w, A, '--add', B.id, '--threshold', '1')
    expect(A.touches()).toEqual({})
    const plan = (await joined(B, file)).err
    expect(plan).toContain('Version 1 → 2. It starts at release 0. No release comes before it.')
    expect(plan).toContain('B is a new owner. B joined: no.')
    expect(plan).toContain('This shows that you take part. Only the owners before can approve the change.')
    expect(B.touches()).toEqual({ a: 1 })
    const r = await approve(A, file)
    expect(r.code).toBe(0)
    expect(r.err).toContain('B is a new owner. B joined: yes.')
    expect(r.err).toContain('Approved so far: 0 of 1.')
    expect(r.err).toContain(
      'This adds one entry to your key log. Your devices do not change. Your recovery key stays the same.',
    )
    expect(A.touches()).toEqual({ paper: 1 })
    const { code, value } = await statusOf(B)
    expect(code).toBe(0)
    expect(value.version).toBe(2)
    expect(value.policy.owners).toEqual([A.id, B.id].toSorted())
    expect(value.steps[1]!.rotation).toBe(await idOf(w, file))
    expect(readAnchored(A.t.env.home, w.project.project, w.project.branch)).toEqual([
      { kind: 'change', version: 2, id: await idOf(w, file) },
    ])
  })

  it('A (1 of 1) adds B, threshold 2 with --all-must-sign: 2 touches, and the pq key file signs too', async () => {
    const w = await make(['A'], ['A'], 1)
    const A = w.who('A')
    // B has a hybrid key: the join signs once with each suite of the head; only the hardware key is a touch.
    const B = await person('B', { hybrid: true })
    done.push(() => B.t.cleanup())
    B.t.env.cwd = w.root
    await contact(A, B)
    await contact(B, A)
    await refused(
      w,
      A,
      ['owners', 'propose', '--add', B.id, '--threshold', '2'],
      'Add --all-must-sign if you want that.',
      2,
    )
    const file = await propose(w, A, '--add', B.id, '--all-must-sign')
    const plan = (await joined(B, file)).err
    expect(plan).toContain('Each owner must sign each release. One lost recovery key locks the owners for ever.')
    expect(B.touches()).toEqual(B.hybrid ? { a: 1, pq: 1 } : { a: 1 })
    expect((await approve(A, file)).code).toBe(0)
    expect(A.touches()).toEqual({ paper: 1 })
    const { value } = await statusOf(A)
    expect(value.policy.threshold).toBe(2)
  })

  it('{A, B} 2 of 2 replaces B with C: C 1, A 1, B 1 = 3 touches', async () => {
    const w = await make(['A', 'B', 'C'], ['A', 'B'], 2)
    const [A, B, C] = [w.who('A'), w.who('B'), w.who('C')]
    const file = await propose(w, A, '--add', C.id, '--remove', B.id, '--all-must-sign')
    await joined(C, file)
    expect((await approve(A, file)).code).toBe(0)
    let { value } = await statusOf(C)
    expect(value.open[0]).toMatchObject({ approvedBy: [A.id], waiting: [B.id] })
    const r = await approve(B, file)
    expect(r.err).toContain('B is no longer an owner. C is a new owner. C joined: yes.')
    expect(r.err).toContain('Approved so far: 1 of 2.')
    ;({ value } = await statusOf(C))
    expect(value.version).toBe(2)
    expect(value.policy.owners).toEqual([A.id, C.id].toSorted())
    expect([A.touches(), B.touches(), C.touches()]).toEqual([{ paper: 1 }, { paper: 1 }, { a: 1 }])
  })

  it('{A, B} threshold 1 → 2, A alone: 1 touch', async () => {
    const w = await make(['A', 'B'], ['A', 'B'], 1)
    const [A, B] = [w.who('A'), w.who('B')]
    const file = await propose(w, A, '--all-must-sign')
    expect((await approve(A, file)).code).toBe(0)
    expect([A.touches(), B.touches()]).toEqual([{ paper: 1 }, {}])
    expect((await statusOf(B)).value.policy.threshold).toBe(2)
  })

  it('threshold 2 → 1: A and B approve, each sees the warning: 2 touches', async () => {
    const w = await make(['A', 'B'], ['A', 'B'], 2)
    const [A, B] = [w.who('A'), w.who('B')]
    const file = await propose(w, A, '--threshold', '1')
    const warning = 'Warning: The number of owners who must sign a release goes down from 2 to 1.'
    expect((await approve(A, file)).err).toContain(warning)
    expect((await approve(B, file)).err).toContain(warning)
    expect([A.touches(), B.touches()]).toEqual([{ paper: 1 }, { paper: 1 }])
    expect((await statusOf(A)).value.policy.threshold).toBe(1)
  })

  it('A (1 of 1) transfers to C: C 1, A 1 = 2 touches; C sees that the approval of A counts', async () => {
    const w = await make(['A', 'C'], ['A'], 1)
    const [A, C] = [w.who('A'), w.who('C')]
    const file = await propose(w, A, '--add', C.id, '--remove', A.id)
    await joined(C, file)
    const r = await approve(A, file)
    expect(r.code).toBe(0)
    // The removed owner approves: the note about a rival is not for A (L2).
    expect(r.err).not.toContain('can make a rival change')
    expect([A.touches(), C.touches()]).toEqual([{ paper: 1 }, { a: 1 }])
    const { value } = await statusOf(C)
    expect(value.policy.owners).toEqual([C.id])
    expect(value.steps[1]!.rotation).toBe(await idOf(w, file))
    // A is no owner of the top policy now: A cannot propose a rival.
    await refused(
      w,
      A,
      ['owners', 'propose', '--add', A.id],
      'You are not an owner of this project. Only an owner can propose a change.',
    )
    await refused(
      w,
      C,
      ['owners', 'follow', await idOf(w, file)],
      'The owners did not make two changes with one version. There is nothing to choose.',
    )
  })

  it('a rival makes a conflict; the person of a reader chooses with 0 touches', async () => {
    const { w, X, Y, A, B } = await conflict()
    const s = await run(A, 'owners', 'status')
    expect(s.code).toBe(1)
    expect(s.out).toContain(`2 changes of owners have version 2 for branch ${w.project.branch}`)
    expect(s.out).toContain(`${X}  (releases/`)
    expect(s.out).toContain(`${Y}  (releases/`)
    const r = await run(A, 'owners', 'follow', X)
    expect(r.code).toBe(0)
    expect(r.err).toContain('You choose which owners this computer accepts for this project.')
    expect([A.touches(), B.touches()]).toEqual([{}, {}])
    const { code, value } = await statusOf(A)
    expect(code).toBe(0)
    expect(value.steps[1]!.rotation).toBe(X)
    expect(value.steps[1]!.warnings.at(-1)).toBe(
      `2 changes of owners have version 2: ${[X, Y].toSorted().join(', ')}. You follow ${X} because you chose it.`,
    )
    expect(value.follow).toEqual([{ id: X, used: true }])
  })
})

/**
 * {A, B} 1 of 2 with two folders: A approves X in one, B approves Y in the other, then the file of Y comes to the
 * folder of A (a merge in Git). Both changes are valid: every reader stops.
 */
async function conflict() {
  const w = await make(['A', 'B'], ['A', 'B'], 1)
  const [A, B] = [w.who('A'), w.who('B')]
  const x = await propose(w, A, '--all-must-sign')
  const y = await propose(w, B, '--remove', A.id)
  const other = join(B.t.dir, 'copy')
  cpSync(w.root, other, { recursive: true })
  B.t.env.cwd = other
  expect((await approve(A, x)).code).toBe(0)
  expect((await approve(B, y)).code).toBe(0)
  cpSync(join(other, 'releases', y), join(w.root, 'releases', y))
  B.t.env.cwd = w.root
  A.touches()
  B.touches()
  return { w, A, B, x, y, X: await idOf(w, x), Y: await idOf(w, y) }
}

describe('the head signers in a change', () => {
  it('keeps the head signers of the policy before and writes an empty list carryDelegations', async () => {
    const w = await make(['A', 'B', 'H'], ['A'], 1, { owners: ['H'], threshold: 1 })
    const [A, B, H] = [w.who('A'), w.who('B'), w.who('H')]
    expect(w.first.headSigners).toEqual({ owners: [H.id], threshold: 1 })
    const file = await propose(w, A, '--add', B.id)
    const decoded = readOwners(w.root, file).decoded
    if (decoded.kind !== 'change') throw Error('The file holds no change.')
    expect(decoded.record.next.headSigners).toEqual({ owners: [H.id], threshold: 1 })
    expect(decoded.record.carryDelegations).toEqual([])
  })

  it('refuses a change that makes a head signer an owner', async () => {
    const w = await make(['A', 'H'], ['A'], 1, { owners: ['H'], threshold: 1 })
    const [A, H] = [w.who('A'), w.who('H')]
    await refused(
      w,
      A,
      ['owners', 'propose', '--add', H.id],
      'The next policy is not valid: headSigners: an owner cannot sign heads',
    )
  })
})

describe('the refusals of propose: each one signs nothing and writes nothing', () => {
  it('refuses a person who is no owner, a person who is no contact, the same policy and a missing device', async () => {
    const w = await make(['A', 'B'], ['A'], 1)
    const [A, B] = [w.who('A'), w.who('B')]
    await refused(
      w,
      B,
      ['owners', 'propose', '--threshold', '1'],
      'You are not an owner of this project. Only an owner can propose a change.',
    )
    const stranger = 'keylog1:' + 'c'.repeat(64)
    await refused(
      w,
      A,
      ['owners', 'propose', '--add', stranger],
      `Add ${stranger} as a contact first: xpscapes contact add.`,
    )
    await refused(
      w,
      A,
      ['owners', 'propose', '--threshold', '1'],
      'The change gives the same owners, threshold and suites. Nothing changes.',
      2,
    )
    await refused(
      w,
      A,
      ['owners', 'propose', '--add', B.id, '--require-suite', 'ssh-mldsa44-ed25519'],
      'has no device of the type ssh-mldsa44-ed25519. They must add one first: xpscapes rotate --key <path>.',
    )
  })

  it('refuses a change that cannot fit 64 KiB with the joins of the new owners', async () => {
    const w = await make(['A'], ['A'], 1)
    const A = w.who('A')
    const { hybridKey } = await import('../../deps.testing.ts')
    const { logToJson } = await import('../identity/_schemas/keylog.ts')
    const add: string[] = []
    for (let i = 0; i < 12; i++) {
      const key = await hybridKey()
      if (!key) return
      const p = await Person.make('P' + i, [key])
      const file = contactFile(A.t.env.home, p.id)
      mkdirSync(join(file, '..'), { recursive: true })
      writeFileSync(
        file,
        jsonText({ person: p.id, personHex: p.id.slice(8), displayName: p.label, log: logToJson(p.log) }),
      )
      add.push('--add', p.id)
    }
    const r = await refused(
      w,
      A,
      ['owners', 'propose', ...add],
      'new owners with these keys fit in one change. Split it.',
    )
    expect(r.err).toMatch(/^At most [0-9]+ new owners/m)
  })

  it('refuses when an open change has reached its threshold, and warns of a rival below it', async () => {
    const w = await make(['A', 'B', 'C'], ['A', 'B'], 2)
    const [A, B, C] = [w.who('A'), w.who('B'), w.who('C')]
    const first = await propose(w, A, '--add', C.id)
    const second = await run(A, 'owners', 'propose', '--threshold', '1')
    expect(second.code).toBe(0)
    expect(second.err).toContain('This makes a rival change. If both reach the threshold, every reader stops.')
    await joined(C, first)
    expect((await approve(A, first)).code).toBe(0)
    expect((await approve(B, first)).code).toBe(0)
    // The change counts now: a later proposal comes after it. Make the reader miss the log of C: the change
    // stays open at its threshold.
    rmSync(join(A.t.env.home, 'contacts', C.id.slice(8) + '.json'))
    const file = readOwners(w.root, first)
    const logs: Signed[][] = []
    for (const log of file.logs) if ((await recordId('keylog1', log[0]!.bytes)) !== C.id) logs.push(log)
    writeFileSync(join(w.root, 'releases', first), jsonText(ownersFileToJson({ record: file.record, logs })))
    await refused(
      w,
      A,
      ['owners', 'propose', '--remove', B.id],
      `A change of owners for version 2 is open: ${first}. Finish it, or drop it with xpscapes owners drop.`,
    )
  })
})

/** A release record of the folder for the tip check: a proof with no signature, read only to refuse. */
async function proofOf(w: World, sequence: number, previous: string | null) {
  const release: Release = {
    v: 1,
    kind: 'release',
    project: w.project.project,
    branch: w.project.branch,
    commit: { algorithm: 'sha1', id: 'a'.repeat(40) },
    manifest: 'sha256:' + 'b'.repeat(64),
    previous,
    sequence,
    policy: w.first.id,
    signers: [],
  }
  const bytes = encodeRelease(release)
  const id = await recordId('stmt1', bytes)
  mkdirSync(join(w.root, 'releases'), { recursive: true })
  writeFileSync(
    join(w.root, 'releases', `aurora-r${sequence}-${id.slice(6, 18)}.proof.json`),
    jsonText(proofToJson({ bytes, signatures: [] })),
  )
  return id
}

describe('the tip check', () => {
  it('refuses a change after a release that this computer did not accept, in the folder and on a node', async () => {
    const w = await make(['A', 'B'], ['A', 'B'], 1)
    const [A, B] = [w.who('A'), w.who('B')]
    const r0 = await proofOf(w, 0, null)
    const accepted = (p: Who) =>
      writeCheckpoint(p.t.env.home, w.project.project, w.project.branch, {
        id: r0,
        sequence: 0,
        manifest: 'sha256:' + 'b'.repeat(64),
        updatedAt: '2027-01-01T00:00:00.000Z',
        policy: w.first.id,
        rotation: null,
        segment: null,
      })
    accepted(A)
    const file = await propose(w, A, '--all-must-sign', '--offline')
    expect(readOwners(w.root, file).decoded).toMatchObject({ record: { effectiveAfter: r0, from: 1 } })
    // A release 1 came in the folder after the proposal: the change is stale for A, and B accepted nothing.
    const r1 = await proofOf(w, 1, r0)
    await refused(
      w,
      A,
      ['owners', 'approve', `releases/${file}`, '--with', A.paper, '--offline'],
      `Your last accepted release is release 0 (${r0}), the folder has release 1 (${r1}). Run xpscapes verify --accept on the last release first.`,
    )
    await refused(
      w,
      B,
      ['owners', 'approve', `releases/${file}`, '--with', B.paper, '--offline'],
      `Your last accepted release is none, the folder has release 0 (${r0}).`,
    )
    await refused(
      w,
      A,
      ['owners', 'propose', '--remove', B.id, '--offline'],
      `Your last accepted release is release 0 (${r0}), the folder has release 1 (${r1}).`,
    )
    rmSync(join(w.root, 'releases', `aurora-r1-${r1.slice(6, 18)}.proof.json`))

    // A node of the project holds release 1.
    const node: FakeNode = await startFakeNode()
    done.push(() => node.stop())
    A.t.env.fetch = globalThis.fetch
    node.repos.set(w.project.repo.replace(/\.git$/, ''), {
      meta: {
        name: w.project.repo.replace(/\.git$/, ''),
        repoFile: w.project.repo,
        owner: A.id,
        branch: 'main',
        project: w.project.project,
        releaseBranch: w.project.branch,
        policy: w.first,
        createdAt: '2027-01-01T00:00:00.000Z',
      },
      releases: [{ id: r1, sequence: 1 } as never],
      staged: new Map(),
      proofs: new Map(),
      scapes: new Map(),
      owners: new Map(),
    })
    await refused(
      w,
      A,
      ['owners', 'approve', `releases/${file}`, '--with', A.paper, '--node', node.url],
      `Your last accepted release is release 0 (${r0}), the node ${node.url} has release 1 (${r1}).`,
    )
    // With --offline the node is not asked, with a warning.
    const r = await approve(A, file)
    expect(r.code).toBe(0)
    expect(r.err).toContain('You gave --offline: the tool did not compare the last release with the nodes.')
  })
})

describe('the limits of the tip check', () => {
  it('reads the sizes first: more than 4096 proof files or 64 MiB together is a plain refusal', async () => {
    const w = await make(['A', 'B'], ['A'], 1)
    const [A, B] = [w.who('A'), w.who('B')]
    const folder = join(w.root, 'releases')
    mkdirSync(folder, { recursive: true })
    // 33 plain proof files of 2 MiB (with no bytes on the disk): more than 64 MiB together.
    for (let i = 0; i < 33; i++) {
      const path = join(folder, `big-${i}.proof.json`)
      writeFileSync(path, '')
      truncateSync(path, 2 * 1024 * 1024)
    }
    await refused(
      w,
      A,
      ['owners', 'propose', '--add', B.id, '--offline'],
      'The proof files of the folder releases are larger than 64 MiB together. Move the proofs of old releases ' +
        'to another folder, then run this command again.',
    )
    for (let i = 0; i < 33; i++) rmSync(join(folder, `big-${i}.proof.json`))
    for (let i = 0; i < 4097; i++) writeFileSync(join(folder, `n${i}.proof.json`), '{}')
    await refused(
      w,
      A,
      ['owners', 'propose', '--add', B.id, '--offline'],
      'The folder releases holds more than 4096 proof files. Move the proofs of old releases to another folder, ' +
        'then run this command again.',
    )
  }, 120_000)

  it('takes the proofs with the highest release numbers, whatever their names are', async () => {
    const w = await make(['A', 'B'], ['A'], 1)
    const [A, B] = [w.who('A'), w.who('B')]
    const r0 = await proofOf(w, 0, null)
    const r1 = await proofOf(w, 1, r0)
    // The name of release 1 comes first in the order of names.
    const name = (n: number, id: string) => join(w.root, 'releases', `aurora-r${n}-${id.slice(6, 18)}.proof.json`)
    renameSync(name(1, r1), join(w.root, 'releases', 'a-first.proof.json'))
    writeCheckpoint(A.t.env.home, w.project.project, w.project.branch, {
      id: r0,
      sequence: 0,
      manifest: 'sha256:' + 'b'.repeat(64),
      updatedAt: '2027-01-01T00:00:00.000Z',
      policy: w.first.id,
      rotation: null,
      segment: null,
    })
    await refused(
      w,
      A,
      ['owners', 'propose', '--add', B.id, '--offline'],
      `Your last accepted release is release 0 (${r0}), the folder has release 1 (${r1}).`,
    )
  })
})

describe('an owners file outside releases/', () => {
  it('offers its key logs for the run: approve counts the join of a new owner whose log only the file holds', async () => {
    const w = await make(['A', 'B'], ['A'], 1)
    const [A, B] = [w.who('A'), w.who('B')]
    const x = await propose(w, A, '--add', B.id)
    await joined(B, x)
    // A has no contact B any more. The file of B comes by mail, with the log of B, outside releases/.
    rmSync(contactFile(A.t.env.home, B.id))
    const mail = join(A.t.dir, 'mail.json')
    writeFileSync(mail, readFileSync(join(w.root, 'releases', x)))
    const file = readOwners(w.root, x)
    writeFileSync(join(w.root, 'releases', x), jsonText(ownersFileToJson({ record: file.record, logs: [] })))
    const plainRun = await run(A, 'owners', 'approve', `releases/${x}`, '--with', A.paper, '--offline', '--dry-run')
    expect(plainRun.code).toBe(3)
    expect(plainRun.err).toContain(`The reader does not have the key log of the new owner ${B.id}.`)
    const r = await run(A, 'owners', 'approve', mail, '--with', A.paper, '--offline', '--dry-run')
    expect(r.code, r.err).toBe(0)
    expect(r.err).toContain(`${B.id} is a new owner. ${B.id} joined: yes.`)
  })
})

describe('the refusals of join and approve', () => {
  it('refuses a person who is no new owner, a missing suite, a changed head, another branch and conflict marks', async () => {
    const w = await make(['A', 'B'], ['A'], 1)
    const [A, B] = [w.who('A'), w.who('B')]
    const file = await propose(w, A, '--add', B.id)
    await refused(w, A, ['owners', 'join', `releases/${file}`], 'You are not a new owner in this change.')
    // A program asks for a suite that B has no device of.
    const hybrid = await edited(w.root, file, (c) => ({
      ...c,
      next: { ...c.next, requiredSuites: ['ssh-mldsa44-ed25519'] },
    }))
    await refused(
      w,
      B,
      ['owners', 'join', `releases/${hybrid}`],
      'The next policy needs a signature of the type ssh-mldsa44-ed25519. Add a device of that type first: xpscapes rotate --key <path>.',
    )
    rmSync(join(w.root, 'releases', hybrid))
    // A change for another branch.
    const dev = await edited(w.root, file, (c) => ({ ...c, branch: 'branch1:dev' }))
    for (const [p, action] of [
      [B, 'join'],
      [A, 'approve'],
    ] as const)
      await refused(
        w,
        p,
        ['owners', action, `releases/${dev}`, ...(action === 'approve' ? ['--with', A.paper] : [])],
        `This change of owners is for branch branch1:dev. This folder is branch ${w.project.branch}.`,
      )
    rmSync(join(w.root, 'releases', dev))
    // B joins, then B changes the keys of the log: the join names an old head.
    await joined(B, file)
    B.touches()
    expect(
      await B.run(
        'rotate',
        '--with',
        B.paper,
        '--key',
        join(B.t.dir, 'keys', 'a'),
        '--recovery',
        B.paper + '.pub',
        '--offline',
      ),
    ).toBe(0)
    B.out()
    B.err()
    B.touches()
    await refused(
      w,
      B,
      ['owners', 'join', `releases/${file}`],
      'Your key log changed after you joined. Join again from the start: ask for a new proposal.',
    )
    // Git could not merge the file.
    const text = readFileSync(join(w.root, 'releases', file), 'utf8')
    writeFileSync(join(w.root, 'releases', file), `<<<<<<< HEAD\n${text}=======\n${text}>>>>>>> theirs\n`)
    const marks = `Git could not merge releases/${file}. Take the other side: git checkout --theirs releases/${file}. Then run this command again.`
    await refused(w, B, ['owners', 'join', `releases/${file}`], marks)
    await refused(w, A, ['owners', 'approve', `releases/${file}`, '--with', A.paper, '--offline'], marks)
  })

  it('refuses a change that a new owner did not join, a person who is no owner before, and a stale change', async () => {
    const w = await make(['A', 'B', 'C'], ['A', 'B'], 1)
    const [A, B, C] = [w.who('A'), w.who('B'), w.who('C')]
    const file = await propose(w, A, '--add', C.id)
    await refused(
      w,
      A,
      ['owners', 'approve', `releases/${file}`, '--with', A.paper, '--offline'],
      'The new owner C has not joined yet. Send them the file. Approve when each new owner joined.',
    )
    // A join with no good signature is no join.
    await joined(C, file)
    const forged = await edited(w.root, file, (c) => ({
      ...c,
      joins: c.joins.map((one) => ({
        ...one,
        signature: one.signature.replace(/[A-Za-z](?=[^\n]*\n-----END)/, (x) => (x === 'A' ? 'B' : 'A')),
      })),
    }))
    expect(forged).toBe(file)
    await refused(
      w,
      A,
      ['owners', 'approve', `releases/${file}`, '--with', A.paper, '--offline'],
      'The new owner C has not joined yet.',
    )
    rmSync(join(w.root, 'releases', file))
    const again = await propose(w, A, '--add', C.id)
    await joined(C, again)
    await refused(
      w,
      C,
      ['owners', 'approve', `releases/${again}`, '--with', C.paper, '--offline'],
      'You are not an owner of the policy before the change. Only those owners approve it.',
    )
    const other = await propose(w, B, '--all-must-sign')
    expect((await approve(A, again)).code).toBe(0)
    // The change of A counts: the change of B comes after the policy before it, not after the last one.
    await refused(
      w,
      B,
      ['owners', 'approve', `releases/${other}`, '--with', B.paper, '--offline'],
      'This change does not come after the last accepted release. Drop it and propose it again.',
    )
  })

  it('approves again with no touch and writes the file again (crash repair)', async () => {
    const w = await make(['A', 'B'], ['A', 'B'], 2)
    const [A] = [w.who('A')]
    const file = await propose(w, A, '--threshold', '1')
    expect((await approve(A, file)).code).toBe(0)
    A.touches()
    writeFileSync(
      join(w.root, 'releases', file),
      jsonText({ record: Buffer.from(readOwners(w.root, file).record).toString('base64'), logs: [] }),
    )
    const r = await approve(A, file)
    expect(r.code).toBe(0)
    expect(r.out).toContain('You approved this change already.')
    expect(A.touches()).toEqual({})
    expect(readOwners(w.root, file).logs).toHaveLength(1)
  })

  it('refuses a key log that is almost full', async () => {
    const w = await make(['A', 'B'], ['A', 'B'], 2)
    const A = w.who('A')
    const file = await propose(w, A, '--threshold', '1')
    const identity = await A.identity()
    const paper = readKeyFile(A.paper)
    let log: Signed[] = identity.log
    let head = identity.state.entries.at(-1)!
    for (let i = log.length; i < 126; i++) {
      const entry = await rotationEntry(head, paper.line, head.entry.devices, [paper.line], [])
      const bytes = encodeEntry(entry)
      log = [...log, { bytes, signatures: [await A.t.env.signer.sign(paper, KEYLOG_NAMESPACE, bytes)] }]
      head = { id: await recordId('keylog1', bytes), entry }
    }
    saveKeyLog(A.t.env.home, log)
    A.touches()
    await refused(
      w,
      A,
      ['owners', 'approve', `releases/${file}`, '--with', A.paper, '--offline'],
      'Your key log is almost full (126 of 128 entries). Keep the last entries to replace a lost device.',
    )
  })
})

describe('the rule L2 in approve: the first approval of an owner for a version counts', () => {
  it('propose, approve, drop with a resolve, approve the resolve, propose again, approve: the approval counts', async () => {
    const w = await make(['A', 'B', 'C'], ['A', 'B'], 2)
    const [A, B, C] = [w.who('A'), w.who('B'), w.who('C')]
    const x = await propose(w, A, '--add', C.id)
    await joined(C, x)
    const X = await idOf(w, x)
    expect((await approve(A, x)).code).toBe(0)
    // A second proposal for version 2 is a rival: A approved X first.
    const y = await propose(w, A, '--add', C.id, '--threshold', '1')
    await joined(C, y)
    await refused(
      w,
      A,
      ['owners', 'approve', `releases/${y}`, '--with', A.paper, '--offline'],
      `You approved another change of owners for version 2: ${X}. Only your first approval counts. Drop it first: xpscapes owners drop releases/${x}.`,
    )
    // A drops X: A approved it, so the drop is a resolve record.
    const d = await run(A, 'owners', 'drop', `releases/${x}`)
    expect(d.code).toBe(0)
    const r = ownersFiles(w.root).find((name) => name.includes('-resolve-'))!
    const R = await idOf(w, r)
    expect(readOwners(w.root, r).decoded).toMatchObject({
      kind: 'resolve',
      record: { keep: null, drop: [X], version: 2 },
    })
    expect((await approve(A, r)).code).toBe(0)
    // The resolve has 1 of 2 approvals of the owners before: the first approval is not excused yet.
    await refused(
      w,
      A,
      ['owners', 'approve', `releases/${y}`, '--with', A.paper, '--offline'],
      `The resolve record ${R} drops ${X}, with 1 of 2 approvals. Approve this change when it has 2. It still needs the approval of: B.`,
    )
    expect((await approve(B, r)).code).toBe(0)
    const ok = await approve(A, y)
    expect(ok.code).toBe(0)
    let { value } = await statusOf(C)
    expect(value.open).toEqual([expect.objectContaining({ id: await idOf(w, y), approvedBy: [A.id] })])
    expect((await approve(B, y)).code).toBe(0)
    ;({ value } = await statusOf(C))
    expect(value.version).toBe(2)
    expect(value.steps[1]!.rotation).toBe(await idOf(w, y))
    // B approved Y first: Y is in force, so B cannot approve X.
    await refused(
      w,
      B,
      ['owners', 'approve', `releases/${x}`, '--with', B.paper, '--offline'],
      `Change ${await idOf(w, y)} is in force for version 2. Propose a change for version 3.`,
    )
  })

  it('approves a resolve and a change in one entry when that entry brings the resolve to its threshold', async () => {
    const w = await make(['A', 'B', 'C'], ['A', 'B'], 2)
    const [A, B, C] = [w.who('A'), w.who('B'), w.who('C')]
    const x = await propose(w, A, '--add', C.id)
    await joined(C, x)
    expect((await approve(A, x)).code).toBe(0)
    expect((await run(A, 'owners', 'drop', `releases/${x}`)).code).toBe(0)
    const r = ownersFiles(w.root).find((name) => name.includes('-resolve-'))!
    expect((await approve(B, r)).code).toBe(0)
    const y = await propose(w, A, '--threshold', '1')
    A.touches()
    const both = await approve(A, r, y)
    expect(both.code).toBe(0)
    expect(A.touches()).toEqual({ paper: 1 })
    const identity = await A.identity()
    expect(
      identity.state.entries
        .at(-1)!
        .entry.anchors!.map((item) => item.id)
        .toSorted(),
    ).toEqual([await idOf(w, r), await idOf(w, y)].toSorted())
    const { value } = await statusOf(B)
    expect(value.open).toEqual([expect.objectContaining({ id: await idOf(w, y), approvedBy: [A.id] })])
  })

  it('a new owner that a dropped change names approves the resolve; a stranger cannot', async () => {
    const w = await make(['A', 'B', 'E', 'S'], ['A', 'B'], 2)
    const [A, B, E, S] = [w.who('A'), w.who('B'), w.who('E'), w.who('S')]
    // W adds E, and all three must sign: A and B alone are not a threshold of the next policy of W.
    const wf = await propose(w, A, '--add', E.id, '--threshold', '3', '--all-must-sign')
    await joined(E, wf)
    const W = await idOf(w, wf)
    expect((await approve(A, wf)).code).toBe(0)
    expect((await run(A, 'owners', 'drop', `releases/${wf}`)).code).toBe(0)
    const r = ownersFiles(w.root).find((name) => name.includes('-resolve-'))!
    const R = await idOf(w, r)
    expect((await approve(A, r)).code).toBe(0)
    expect((await approve(B, r)).code).toBe(0)
    // A stranger is in no group of the resolve.
    await refused(
      w,
      S,
      ['owners', 'approve', `releases/${r}`, '--with', S.paper, '--offline'],
      'You are not an owner before this resolve record, and no change that it keeps or drops names you as an ' +
        'owner. Only those persons approve it.',
    )
    const xf = await propose(w, A, '--threshold', '1')
    const X = await idOf(w, xf)
    await refused(
      w,
      A,
      ['owners', 'approve', `releases/${xf}`, '--with', A.paper, '--offline'],
      `The resolve record ${R} drops ${W}, with 2 of 3 approvals. Approve this change when it has 3. It still needs the approval of: E.`,
    )
    E.touches()
    const e = await approve(E, r)
    expect(e.code).toBe(0)
    expect(e.err).toContain(`You approve as an owner that the dropped change ${W} names.`)
    expect(E.touches()).toEqual({ paper: 1 })
    const anchors = (await E.identity()).state.entries.at(-1)!.entry.anchors!
    expect(anchors.map((item) => item.id)).toEqual([R])
    expect((await approve(A, xf)).code).toBe(0)
    expect((await run(A, 'owners', 'status')).out).toContain('approved by 1 of 2: A; waiting for: B.')
    expect((await approve(B, xf)).code).toBe(0)
    const { value } = await statusOf(A)
    expect(value.version).toBe(2)
    expect(value.steps[1]!.rotation).toBe(X)
    expect((await run(A, 'owners', 'status')).out).toContain(`Version 2 came with the change ${X}.`)
  }, 120_000)

  it('the plain words of a resolve say the role of an owner before', async () => {
    const w = await make(['A', 'B'], ['A', 'B'], 2)
    const A = w.who('A')
    const x = await propose(w, A, '--threshold', '1')
    expect((await approve(A, x)).code).toBe(0)
    expect((await run(A, 'owners', 'drop', `releases/${x}`)).code).toBe(0)
    const r = ownersFiles(w.root).find((name) => name.includes('-resolve-'))!
    const made = await approve(A, r)
    expect(made.code).toBe(0)
    expect(made.err).toContain('  You approve as an owner before the change.')
  })

  it('refuses two changes of one slot in one batch', async () => {
    const w = await make(['A', 'B'], ['A', 'B'], 2)
    const A = w.who('A')
    const x = await propose(w, A, '--threshold', '1')
    const y = await propose(w, A, '--remove', w.who('B').id, '--threshold', '1')
    await refused(
      w,
      A,
      ['owners', 'approve', `releases/${x}`, `releases/${y}`, '--with', A.paper, '--offline'],
      'These files hold two changes of owners for version 2. Approve one.',
    )
  })
})

describe('xpscapes owners drop', () => {
  it('deletes a file that no owner approved and no commit holds; else it writes a resolve record', async () => {
    const w = await make(['A', 'B'], ['A', 'B'], 2)
    const A = w.who('A')
    const x = await propose(w, A, '--threshold', '1')
    const r = await run(A, 'owners', 'drop', `releases/${x}`)
    expect(r.code).toBe(0)
    expect(r.out).toContain(`Deleted releases/${x}.`)
    expect(ownersFiles(w.root)).toEqual([])
    // A committed file stays: a resolve record drops it.
    const y = await propose(w, A, '--threshold', '1')
    const { git } = await import('../../testing.ts')
    git(A.t, w.root, 'add', '-A')
    git(A.t, w.root, 'commit', '-q', '-m', 'Propose')
    expect((await run(A, 'owners', 'drop', `releases/${y}`)).code).toBe(0)
    expect(ownersFiles(w.root)).toHaveLength(2)
    expect(A.touches()).toEqual({})
  })

  it('drops by ID when the file is gone, from anchored.json', async () => {
    const w = await make(['A', 'B'], ['A', 'B'], 2)
    const A = w.who('A')
    const x = await propose(w, A, '--threshold', '1')
    const X = await idOf(w, x)
    expect((await approve(A, x)).code).toBe(0)
    rmSync(join(w.root, 'releases', x))
    const r = await run(A, 'owners', 'drop', X)
    expect(r.code).toBe(0)
    const [file] = ownersFiles(w.root)
    expect(file).toMatch(/^owners-v2-resolve-[0-9a-f]{12}\.json$/)
    expect(readOwners(w.root, file!).decoded).toMatchObject({
      kind: 'resolve',
      record: { drop: [X], keep: null, previousPolicy: w.first.id, version: 2 },
    })
  })
})

describe('xpscapes owners status', () => {
  it('shows each state: no change, an open change, a conflict, and a check that needs a record', async () => {
    const w = await make(['A', 'B', 'C'], ['A', 'B'], 2)
    const [A, C] = [w.who('A'), w.who('C')]
    let s = await run(C, 'owners')
    expect(s.code).toBe(0)
    expect(s.out).toContain('Next: no change of owners is open. An owner can propose one: xpscapes owners propose.')
    const x = await propose(w, A, '--add', C.id, '--require-suite', 'sk-ssh-ed25519@openssh.com')
    s = await run(C, 'owners', 'status')
    expect(s.out).toContain('C is a new owner. C joined: no.')
    expect(s.out).toMatch(/Devices of the type sk-ssh-ed25519@openssh\.com: [ABC] yes, [ABC] yes, [ABC] yes\./)
    expect(s.out).toContain(`Next: C join: xpscapes owners join releases/${x}`)
    expect(s.out).toMatch(/The owners of version 1: approved by 0 of 2: nobody; waiting for: (A, B|B, A)\./)
    await joined(C, x)
    expect((await approve(A, x)).code).toBe(0)
    s = await run(C, 'owners', 'status')
    expect(s.out).toContain('approved by 1 of 2: A; waiting for: B.')
    expect(s.out).toContain(`Next: B approve: xpscapes owners approve releases/${x} --with <recovery key>`)
    // The checkpoint names a change that the reader does not hold.
    writeCheckpoint(C.t.env.home, w.project.project, w.project.branch, {
      id: stmt('release 4'),
      sequence: 4,
      manifest: 'sha256:' + 'b'.repeat(64),
      updatedAt: '2027-01-01T00:00:00.000Z',
      policy: w.first.id,
      rotation: stmt('a change that is gone'),
      segment: null,
    })
    const gone = await statusOf(C)
    expect(gone.code).toBe(3)
    expect(gone.value.reason).toContain(
      'The change of owners of the last accepted release is not on the chain that you hold.',
    )
  })

  it('says joined: yes only when the joins pass checks 8 to 10 of checkRotation, else joined: no with the reason', async () => {
    const w = await make(['A', 'B'], ['A'], 1)
    const [A, B] = [w.who('A'), w.who('B')]
    const x = await propose(w, A, '--add', B.id)
    await joined(B, x)
    expect((await run(A, 'owners', 'status')).out).toContain('B is a new owner. B joined: yes.')
    // This computer has no key log of B: the join is in the record, but check 8 cannot pass here.
    rmSync(contactFile(A.t.env.home, B.id))
    const file = readOwners(w.root, x)
    writeFileSync(join(w.root, 'releases', x), jsonText(ownersFileToJson({ record: file.record, logs: [] })))
    const s = await run(A, 'owners', 'status', '--json')
    const value = JSON.parse(s.out) as {
      open: { joined: Record<string, boolean>; joinProblems: Record<string, string> }[]
    }
    const why = `The reader does not have the key log of the new owner ${B.id}.`
    expect(value.open[0]!.joined).toEqual({ [B.id]: false })
    expect(value.open[0]!.joinProblems).toEqual({ [B.id]: why })
    // B is no contact now, so the words name the ID.
    expect((await run(A, 'owners', 'status')).out).toContain(`${B.id} is a new owner. ${B.id} joined: no. ${why}`)
  })
})

describe('a self fork, and rotate --fetch', () => {
  it('refuses a newer own head on a node and a fork, then approves after rotate --fetch', async () => {
    const w = await make(['A', 'B', 'C'], ['A', 'B'], 2)
    const [A, B, C] = [w.who('A'), w.who('B'), w.who('C')]
    const node = await startFakeNode()
    done.push(() => node.stop())
    for (const p of [A, B, C]) p.t.env.fetch = globalThis.fetch
    const x = await propose(w, A, '--threshold', '1', '--offline')
    const y = await propose(w, A, '--add', C.id, '--offline')
    await joined(C, y)
    // A second machine of A: the same keys, its own copy of the home folder and of the Scape folder.
    const home2 = join(A.t.dir, 'home2')
    const root2 = join(A.t.dir, 'copy')
    cpSync(A.t.env.home, home2, { recursive: true })
    cpSync(w.root, root2, { recursive: true })
    const one = await run(A, 'owners', 'approve', `releases/${x}`, '--with', A.paper, '--node', node.url)
    expect(one.code).toBe(0)
    const first = { home: A.t.env.home, cwd: A.t.env.cwd }
    Object.assign(A.t.env, { home: home2, cwd: root2 })
    A.touches()
    const extra = [home2, root2]
    // The node holds a newer entry of A.
    await refused(
      w,
      A,
      ['owners', 'approve', `releases/${y}`, '--with', A.paper, '--node', node.url],
      `Your key log has a newer entry on ${node.url}. Fetch it first: xpscapes rotate --fetch ${node.url}.`,
      1,
      extra,
    )
    // The second machine approves offline: the two copies of the log of A differ from entry 1.
    expect((await approve(A, y)).code).toBe(0)
    const z = await propose(w, A, '--remove', B.id, '--threshold', '1', '--offline')
    await refused(
      w,
      A,
      ['owners', 'approve', `releases/${z}`, '--with', A.paper, '--node', node.url],
      `Another copy of your key log differs from entry 1, and the nodes keep that copy. Continue it: xpscapes rotate --fetch ${node.url} replaces your local log with it; your entries from entry 1 on this computer are lost, so approve those changes again. Tell the other owners.`,
      1,
      extra,
    )
    const fetched = await run(A, 'rotate', '--fetch', node.url)
    expect(fetched.code).toBe(0)
    expect(fetched.err).toContain(`Approves ${await idOf(w, y)}`)
    // The log of this machine is the copy of the node now: it holds the approval of X, so Y is a second one.
    await refused(
      w,
      A,
      ['owners', 'approve', `releases/${y}`, '--with', A.paper, '--node', node.url],
      `You approved another change of owners for version 2: ${await idOf(w, x)}.`,
      1,
      extra,
    )
    expect(A.touches()).toEqual({})
    Object.assign(A.t.env, first)
  })
})

/**
 * {A, B, D} 1 of 3, with the persons of the shared test world. A approves X (owners {A}), B approves Y (owners
 * {B}), D approves W (owners {D}). The resolve R1 drops W (D and A approve it); the resolve R2 keeps W (D, A and
 * B approve it). Version 2 holds two conflicts: R1 against R2, then X against Y after R1.
 */
async function twoConflicts() {
  const t = testEnv()
  done.push(() => t.cleanup())
  const [A, B, D] = await Promise.all(['A', 'B', 'D'].map((label) => Person.make(label)))
  const first = await firstPolicy([A!, B!, D!], 1)
  const s1 = firstStep(first)
  const X = await change({ before: s1, owners: [A!], threshold: 1, from: 0 })
  const Y = await change({ before: s1, owners: [B!], threshold: 1, from: 0 })
  const W = await change({ before: s1, owners: [D!], threshold: 1, from: 0 })
  await A!.anchor(X)
  await B!.anchor(Y)
  await D!.anchor(W)
  const R1 = await resolve({ before: s1, keep: null, drop: [W.id] })
  const R2 = await resolve({ before: s1, keep: W.id, drop: [X.id] })
  await A!.anchor(R1, R2)
  await B!.anchor(R2)
  await D!.anchor(R1, R2)
  const { root } = makeScape(t, 'aurora', undefined, { project: WORLD_PROJECT, branch: WORLD_BRANCH, policy: first })
  t.env.cwd = root
  const records: Rec[] = [X, Y, W, R1, R2]
  for (const r of records) await writeOwnersFile(root, { record: r.bytes, logs: [A!.log, B!.log, D!.log] }, true)
  const exec = async (...argv: string[]) => {
    const { start } = await import('../../main.ts')
    const code = await start(argv, t.env)
    return { code, out: t.takeOut(), err: t.takeErr() }
  }
  const follow = () => readFollow(t.env.home, WORLD_PROJECT, WORLD_BRANCH)
  return { t, root, first, A: A!, B: B!, D: D!, X, Y, W, R1, R2, exec, follow }
}

describe('xpscapes owners follow', () => {
  it('keeps the pick of the other conflict of one version, changes a pick, and removes each pick of a version', async () => {
    const { t, root, X, Y, W, R1, R2, exec, follow } = await twoConflicts()
    const first = await exec('owners', 'status')
    expect(first.code).toBe(1)
    expect(first.out).toContain('Resolve records decide version 2 in different ways')
    expect(first.out).toContain('A resolve record. It drops: ')
    await refused2(
      exec,
      t,
      root,
      ['owners', 'follow', X.id],
      `This change is not one of the changes of version 2: ${[R1.id, R2.id].toSorted().join(', ')}.`,
    )
    expect((await exec('owners', 'follow', R1.id)).code).toBe(0)
    expect(follow()).toEqual([R1.id])
    let s = await exec('owners', 'status')
    expect(s.out).toContain(`2 changes of owners have version 2 for branch ${WORLD_BRANCH}`)
    expect((await exec('owners', 'follow', X.id)).code).toBe(0)
    expect(follow()).toEqual([R1.id, X.id].toSorted())
    s = await exec('owners', 'status', '--json')
    expect(JSON.parse(s.out)).toMatchObject({ status: 'valid', version: 2 })
    // Another pick of the second conflict replaces only the first one of that conflict.
    expect((await exec('owners', 'follow', Y.id)).code).toBe(0)
    expect(follow()).toEqual([R1.id, Y.id].toSorted())
    // W is dropped by the chosen resolve: no rival of the conflict of the changes.
    await refused2(
      exec,
      t,
      root,
      ['owners', 'follow', W.id],
      `This change is not one of the changes of version 2: ${[X.id, Y.id].toSorted().join(', ')}.`,
    )
    const none = await exec('owners', 'follow', '--none', '2')
    expect(none.code).toBe(0)
    expect(none.out).toContain('Version 2 stops again until you choose.')
    expect(follow()).toEqual([])
  })

  it('refuses when there is nothing to choose, and when the trust file and this computer choose differently', async () => {
    const { t, root, first, A, B, D, X, Y, W, R1, R2, exec, follow } = await twoConflicts()
    const trust = join(t.dir, 'aurora.trust.json')
    writeFileSync(
      trust,
      trustText({
        project: WORLD_PROJECT,
        branch: WORLD_BRANCH,
        policy: first,
        logs: [A.log, B.log, D.log],
        changes: [X, Y, W, R1, R2].map((r) => r.bytes),
        follow: [R2.id],
        root: null,
        heads: [],
      }),
    )
    // No Scape folder is needed with --trust.
    const away = join(t.dir, 'away')
    mkdirSync(away)
    t.env.cwd = away
    await refused2(
      exec,
      t,
      root,
      ['owners', 'follow', R1.id, '--trust', trust],
      `Your trust file follows ${R2.id} and this computer follows ${R1.id}. Remove one: xpscapes owners follow --none 2, or edit the trust file.`,
    )
    expect((await exec('owners', 'follow', R2.id, '--trust', trust)).code).toBe(0)
    expect(follow()).toEqual([R2.id])
    // The trust file picks R2: R2 keeps W, so the walk has no conflict at all.
    await refused2(
      exec,
      t,
      root,
      ['owners', 'follow', W.id, '--trust', trust],
      `This change is not one of the changes of version 2: ${[R1.id, R2.id].toSorted().join(', ')}.`,
    )
    t.env.cwd = root
  })
})

/** A refusal of `follow` in the world of the shared test persons: no file of the home or the folder changes. */
async function refused2(
  exec: (...argv: string[]) => Promise<{ code: number; out: string; err: string }>,
  t: { dir: string },
  root: string,
  argv: string[],
  text: string,
) {
  const before = snapshot(t.dir, root)
  const r = await exec(...argv)
  expect(r.err).toContain(text)
  expect(r.code).toBe(1)
  expect(snapshot(t.dir, root)).toEqual(before)
}

// The name of an owners file does not change when joins come: it is the ID of the proposal.
describe('the owners file', () => {
  it('keeps its name when a new owner joins', async () => {
    const w = await make(['A', 'B'], ['A'], 1)
    const [A, B] = [w.who('A'), w.who('B')]
    const file = await propose(w, A, '--add', B.id)
    await joined(B, file)
    expect(ownersFiles(w.root)).toEqual([file])
    expect(await ownersFileName(readOwners(w.root, file).record)).toBe(file)
  })
})
