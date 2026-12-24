import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  KEYLOG_NAMESPACE,
  ROTATION_NAMESPACE,
  encodeEntry,
  encodeRotation,
  joinBytes,
  recordId,
  slotOf,
  type Signed,
} from '../../deps.ts'
import { oneFormText, stmt } from '../../deps.testing.ts'
import { anchorEntry } from '../identity/_domain/entry.ts'
import { readKeyFile } from '../identity/_domain/keys.ts'
import { contactFile } from '../identity/_repo/contacts.ts'
import { anchoredFile, followFile, writeCheckpoint } from '../identity/_repo/home.ts'
import { logToJson } from '../identity/_schemas/keylog.ts'
import { jsonText } from '../shared/_services/files.ts'
import { ownersFileToJson } from './_schemas/owners-file.ts'
import { contact as addContact, edited, ownersFiles, readOwners, snapshot, world, type Who } from './testing.ts'

let done: (() => void)[] = []
afterEach(() => {
  for (const cleanup of done) cleanup()
  done = []
})

async function make(labels: string[], owners: string[], threshold: number) {
  const w = await world(labels, owners, threshold)
  done.push(w.cleanup)
  return w
}

const ESCAPE = String.fromCharCode(0x1b)
const RIGHT_TO_LEFT = String.fromCharCode(0x202e)
/** A contact name with a terminal escape and a mark that turns the direction of the text. */
const BAD = 'B' + ESCAPE + '[2J' + RIGHT_TO_LEFT

/** True when a text holds an escape or a mark that turns the direction of the text. */
const controls = (text: string) => text.includes(ESCAPE) || text.includes(RIGHT_TO_LEFT)

async function run(p: Who, ...argv: string[]) {
  const code = await p.run(...argv)
  return { code, out: p.out(), err: p.err() }
}

async function propose(p: Who, ...argv: string[]) {
  const root = p.t.env.cwd
  const before = new Set(ownersFiles(root))
  const r = await run(p, 'owners', 'propose', ...argv)
  if (r.code !== 0) throw Error(`propose failed: ${r.err}`)
  return ownersFiles(root).find((name) => !before.has(name))!
}

const approve = (p: Who, file: string) =>
  run(p, 'owners', 'approve', `releases/${file}`, '--with', p.paper, '--offline')

/** An entry that anchors `items`, signed by the recovery key of the person: what a program can write by hand. */
async function anchoredLog(p: Who, items: { id: string; slot: string }[], base?: Signed[]): Promise<Signed[]> {
  const identity = await p.identity()
  const log = base ?? identity.log
  const { verifyLog } = await import('../../deps.ts')
  const state = await verifyLog(log)
  if (state.status !== 'valid') throw Error('bad log')
  const paper = readKeyFile(p.paper)
  const entry = await anchorEntry(state.state.entries.at(-1)!, paper.line, items)
  const bytes = encodeEntry(entry)
  return [...log, { bytes, signatures: [await p.t.env.signer.sign(paper, KEYLOG_NAMESPACE, bytes)] }]
}

/** The 8 fields of a checkpoint at release `sequence` with the ID `stmt(word)`, under the first policy. */
const accept = (w: Awaited<ReturnType<typeof make>>, p: Who, word: string, sequence: number) =>
  writeCheckpoint(p.t.env.home, w.project.project, w.project.branch, {
    id: stmt(word),
    sequence,
    manifest: 'sha256:' + 'b'.repeat(64),
    updatedAt: '2027-01-01T00:00:00.000Z',
    policy: w.first.id,
    rotation: null,
    segment: null,
  })

/** A refusal: the text, the exit code, no signature and no file written. */
async function refusedBy(w: Awaited<ReturnType<typeof make>>, p: Who, argv: string[], text: string, exit = 1) {
  const dirs = [w.root, ...w.people.map((one) => one.t.env.home)]
  const before = snapshot(...dirs)
  p.touches()
  const r = await run(p, ...argv)
  expect(r.err).toContain(text)
  expect(r.code).toBe(exit)
  expect(p.touches()).toEqual({})
  expect(snapshot(...dirs)).toEqual(before)
}

/** A signature text in the one form of at most `n` characters: the form of a join, not a signature. */
const armor = (n: number) => oneFormText(n)

/** Gives `to` the device key `a` of `from`: the signer of `to` signs through the signer of `from`. */
function share(from: Who, to: Who): string {
  const key = readKeyFile(join(from.t.dir, 'keys', 'a'))
  const [type, data] = readFileSync(key.path + '.pub', 'utf8').split(' ')
  return to.t.addKey('shared', `${type} ${data}`, (bytes, namespace) => from.t.env.signer.sign(key, namespace, bytes))
    .path
}

/**
 * A world where C holds the device key `a` of B too (C added it with its signature), and A proposes B, C and each
 * person of `more` as new owners. B joins.
 */
async function sharedJoinWorld(more: string[] = []) {
  const w = await make(['A', 'B', 'C', ...more], ['A'], 1)
  const [A, B, C] = [w.who('A'), w.who('B'), w.who('C')]
  const shared = share(B, C)
  const own = join(C.t.dir, 'keys', 'a')
  const spare = C.t.software('spare').path + '.pub'
  expect((await run(C, 'rotate', '--with', C.paper, '--key', own, '--backup', shared, '--recovery', spare)).code).toBe(
    0,
  )
  for (const p of w.people) if (p !== C) await addContact(p, C)
  const x = await propose(A, ...[B, C, ...more.map((label) => w.who(label))].flatMap((p) => ['--add', p.id]))
  expect((await run(B, 'owners', 'join', `releases/${x}`)).code).toBe(0)
  for (const p of [A, B, C]) p.touches()
  return { w, A, B, C, shared, own, x }
}

describe('attacks on xpscapes owners', () => {
  it('a device key of another new owner never joins: the refusal comes before a touch', async () => {
    const { w, A, B, C, shared, own, x } = await sharedJoinWorld()
    const before = snapshot(w.root, C.t.env.home)
    const r = await run(C, 'owners', 'join', `releases/${x}`, '--key', shared)
    expect(r.code).toBe(1)
    expect(r.err).toContain(`The join of ${B.id} in the change uses your device key SHA256:`)
    expect(r.err).toContain('Nothing was signed.')
    expect(C.touches()).toEqual({})
    expect(snapshot(w.root, C.t.env.home)).toEqual(before)
    // With its own key, C joins, and A approves the change.
    const ok = await run(C, 'owners', 'join', `releases/${x}`, '--key', own)
    expect(ok.code, ok.err).toBe(0)
    expect(C.touches()).toEqual({ a: 1 })
    expect((await approve(A, x)).code).toBe(0)
  })

  it('a join run again never writes an approved change with other joins: that record would lose its approvals', async () => {
    const w = await make(['A', 'C'], ['A'], 1)
    const [A, C] = [w.who('A'), w.who('C')]
    const x = await propose(A, '--add', C.id)
    expect((await run(C, 'owners', 'join', `releases/${x}`)).code).toBe(0)
    // A program adds a join of C with a key that is no device of C: it does not count, and the change is good.
    const file = readOwners(w.root, x)
    if (file.decoded.kind !== 'change') throw Error('Not a change.')
    const other = readKeyFile(C.t.software('other').path)
    const signature = await C.t.env.signer.sign(other, ROTATION_NAMESPACE, joinBytes(file.decoded.record))
    const item = { person: C.id, keylog: (await C.identity()).state.head, key: other.line, signature }
    const y = await edited(w.root, x, (c) => ({
      ...c,
      joins: [...c.joins, item].toSorted((a, b) => (a.key < b.key ? -1 : 1)),
    }))
    expect(y).toBe(x)
    expect((await approve(A, y)).code).toBe(0)
    C.touches()
    const before = snapshot(w.root, C.t.env.home)
    const r = await run(C, 'owners', 'join', `releases/${y}`)
    expect(r.code).toBe(1)
    expect(r.err).toContain(`The owners ${A.id} approved this change as it is.`)
    expect(r.err).toContain('Nothing was written.')
    expect(C.touches()).toEqual({})
    expect(snapshot(w.root, C.t.env.home)).toEqual(before)
  })

  it('a join with a key that counts for none is no join: status says so, and the new owner joins again', async () => {
    const { w, A, B, C, shared, own, x } = await sharedJoinWorld(['D'])
    const D = w.who('D')
    // A program adds a join of C with the key of B: that key now counts for none of B and C. D has not joined, so
    // the change is still open.
    const file = readOwners(w.root, x)
    if (file.decoded.kind !== 'change') throw Error('Not a change.')
    const signature = await C.t.env.signer.sign(readKeyFile(shared), ROTATION_NAMESPACE, joinBytes(file.decoded.record))
    const head = (await C.identity()).state.head
    const item = { person: C.id, keylog: head, key: readKeyFile(shared).line, signature }
    const y = await edited(w.root, x, (c) => ({
      ...c,
      joins: [...c.joins, item].toSorted((a, b) =>
        a.person < b.person ? -1 : a.person > b.person ? 1 : a.key < b.key ? -1 : 1,
      ),
    }))
    // The joins are not in the name of the file: the program changed the file in place.
    expect(y).toBe(x)
    C.touches()
    const status = await run(A, 'owners', 'status', '--json')
    expect(JSON.parse(status.out).open[0].joined).toEqual({ [B.id]: false, [C.id]: false, [D.id]: false })
    // C joins again with its own key: its join with the key of B goes, and the change is good again.
    const again = await run(C, 'owners', 'join', `releases/${y}`, '--key', own)
    expect(again.code, again.err).toBe(0)
    expect(C.touches()).toEqual({ a: 1 })
    const after = await run(A, 'owners', 'status', '--json')
    expect(JSON.parse(after.out).open[0].joined).toEqual({ [B.id]: true, [C.id]: true, [D.id]: false })
    expect((await run(D, 'owners', 'join', `releases/${y}`)).code).toBe(0)
    expect((await approve(A, y)).code).toBe(0)
  })

  it('a seller who gave the project away cannot approve a rival, and an anchor by hand does not count (L2)', async () => {
    const w = await make(['A', 'C'], ['A'], 1)
    const [A, C] = [w.who('A'), w.who('C')]
    const x = await propose(A, '--add', C.id, '--remove', A.id)
    expect((await run(C, 'owners', 'join', `releases/${x}`)).code).toBe(0)
    expect((await approve(A, x)).code).toBe(0)
    const X = await recordId('stmt1', readOwners(w.root, x).record)
    // A program writes a rival Y for version 2 that keeps A as the owner.
    const y = await edited(w.root, x, (c) => ({
      ...c,
      next: { owners: [A.id], threshold: 1, version: 2, chain: c.chain, requireSourceTree: true },
      joins: [],
    }))
    const before = snapshot(w.root, A.t.env.home)
    const refused = await approve(A, y)
    expect(refused.code).toBe(1)
    expect(refused.err).toContain(`Change ${X} is in force for version 2. Propose a change for version 3.`)
    expect(snapshot(w.root, A.t.env.home)).toEqual(before)
    // The program anchors Y with the recovery key of A and puts the log in the file of Y.
    const file = readOwners(w.root, y)
    const Y = await recordId('stmt1', file.record)
    if (file.decoded.kind !== 'change') throw Error('Not a change.')
    const log = await anchoredLog(A, [{ id: Y, slot: await slotOf(file.decoded.record) }])
    writeFileSync(join(w.root, 'releases', y), jsonText(ownersFileToJson({ record: file.record, logs: [log] })))
    const status = await run(C, 'owners', 'status', '--json')
    expect(status.code).toBe(0)
    const value = JSON.parse(status.out) as { version: number; steps: { rotation: string }[] }
    expect(value.version).toBe(2)
    expect(value.steps[1]!.rotation).toBe(X)
  })

  it('junk, a file of another project and a fork of a log in a file never stop a reader; each text is plain', async () => {
    const w = await make(['A', 'B'], ['A', 'B'], 2)
    const [A, B] = [w.who('A'), w.who('B')]
    // A contact name with terminal controls.
    const contact = contactFile(A.t.env.home, B.id)
    const held = JSON.parse(readFileSync(contact, 'utf8')) as Record<string, unknown>
    writeFileSync(contact, jsonText({ ...held, displayName: BAD }))
    // B forks the own log: one copy is the contact of A, the other comes in an owners file.
    const trusted = await anchoredLog(B, [{ id: stmt('one'), slot: 'slot1:' + 'a'.repeat(64) }])
    const other = await anchoredLog(B, [{ id: stmt('two'), slot: 'slot1:' + 'b'.repeat(64) }])
    writeFileSync(contact, jsonText({ ...held, displayName: BAD, log: logToJson(trusted) }))
    const x = await propose(A, '--threshold', '1')
    const file = readOwners(w.root, x)
    writeFileSync(
      join(w.root, 'releases', x),
      jsonText(ownersFileToJson({ record: file.record, logs: [...file.logs, other] })),
    )
    // Junk with a name of an owners file.
    writeFileSync(
      join(w.root, 'releases', 'owners-v2-0123456789ab.json'),
      jsonText(ownersFileToJson({ record: new TextEncoder().encode('junk'), logs: [other] })),
    )
    const s = await run(A, 'owners', 'status')
    expect(s.code).toBe(0)
    expect(s.out).toContain(
      'releases/owners-v2-0123456789ab.json: Its record is not a change of owners and not a resolve record.',
    )
    expect(s.out).toContain('You hold a copy of the key log of B?[2J? (2 entries')
    expect(s.out).toContain(`Another copy from releases/${x} differs from entry 1. You keep your copy`)
    expect(controls(s.out)).toBe(false)
    // An approve prints the same text before the plain words, and the trusted copy stays.
    const r = await approve(A, x)
    expect(r.code).toBe(0)
    expect(r.err).toContain('You hold a copy of the key log of B?[2J?')
    expect(controls(r.err)).toBe(false)
    // A file of another project: it offers no log and changes no walk.
    const foreign = await edited(w.root, x, (c) => ({ ...c, project: 'project1:other' }))
    const after = await run(A, 'owners', 'status')
    expect(after.out).toContain(`releases/${foreign}: Its record is for another project.`)
  })

  it('follow writes only follow.json in the private folder; the Scape folder holds no choice', async () => {
    const w = await make(['A', 'B'], ['A', 'B'], 1)
    const [A, B] = [w.who('A'), w.who('B')]
    const x = await propose(A, '--all-must-sign')
    const y = await propose(B, '--remove', A.id)
    const copy = join(B.t.dir, 'copy')
    cpSync(w.root, copy, { recursive: true })
    B.t.env.cwd = copy
    expect((await approve(A, x)).code).toBe(0)
    expect((await approve(B, y)).code).toBe(0)
    cpSync(join(copy, 'releases', y), join(w.root, 'releases', y))
    B.t.env.cwd = w.root
    const X = await recordId('stmt1', readOwners(w.root, x).record)
    const root = snapshot(w.root)
    const r = await run(B, 'owners', 'follow', X)
    expect(r.code).toBe(0)
    expect(snapshot(w.root)).toEqual(root)
    expect(JSON.parse(readFileSync(followFile(B.t.env.home, w.project.project, w.project.branch), 'utf8'))).toEqual({
      follow: [X],
    })
    expect(B.touches()).toEqual({ paper: 1 })
  })

  it('a dry run signs nothing and writes nothing', async () => {
    const w = await make(['A', 'B'], ['A'], 1)
    const [A, B] = [w.who('A'), w.who('B')]
    const folders = () => snapshot(w.root, A.t.env.home, B.t.env.home)
    let before = folders()
    const dry = await run(A, 'owners', 'propose', '--add', B.id, '--dry-run', '--json')
    expect(dry.code).toBe(0)
    expect(JSON.parse(dry.out)).toMatchObject({ dryRun: true, version: 2 })
    expect(folders()).toEqual(before)
    const x = await propose(A, '--add', B.id)
    before = folders()
    expect((await run(B, 'owners', 'join', `releases/${x}`, '--dry-run')).code).toBe(0)
    expect(folders()).toEqual(before)
    expect((await run(B, 'owners', 'join', `releases/${x}`)).code).toBe(0)
    before = folders()
    const r = await run(A, 'owners', 'approve', `releases/${x}`, '--with', A.paper, '--offline', '--dry-run')
    expect(r.code).toBe(0)
    expect(r.out).toContain('This was a dry run. Nothing was signed and nothing was written.')
    expect(folders()).toEqual(before)
    expect([A.touches(), B.touches()]).toEqual([{}, { a: 1 }])
  })

  it('the tip check compares the whole cut: a change that names the last release with another number is refused', async () => {
    const w = await make(['A', 'B'], ['A', 'B'], 1)
    const A = w.who('A')
    accept(w, A, 'r3', 3)
    const x = await propose(A, '--all-must-sign', '--offline')
    expect(readOwners(w.root, x).decoded).toMatchObject({ record: { effectiveAfter: stmt('r3'), from: 4 } })
    // A program moves the start of the change to release 9, after the same release 3.
    const y = await edited(w.root, x, (c) => ({ ...c, from: 9 }))
    await refusedBy(
      w,
      A,
      ['owners', 'approve', `releases/${y}`, '--with', A.paper, '--offline'],
      'This change does not come after the last accepted release. Drop it and propose it again.',
    )
  })

  it('a change that starts before the change in force is refused before a touch, at propose and at approve', async () => {
    const w = await make(['A', 'B'], ['A', 'B'], 1)
    const [A, B] = [w.who('A'), w.who('B')]
    accept(w, A, 'r3', 3)
    accept(w, B, 'r2', 2)
    // X (version 2) starts at release 4, after release 3; A alone approves it, so it is in force.
    const x = await propose(A, '--all-must-sign', '--offline')
    expect((await approve(A, x)).code).toBe(0)
    // B accepted only release 2. A change of B for version 3 would start at release 3, before X.
    await refusedBy(
      w,
      B,
      ['owners', 'propose', '--threshold', '1', '--offline'],
      `Your last accepted release is release 2 (${stmt('r2')}), the folder has release 3 (${stmt('r3')}).`,
    )
    // The same change, written by a program: B must not burn the slot of version 3 on it (L2).
    const z = await propose(A, '--threshold', '1', '--offline')
    const y = await edited(w.root, z, (c) => ({ ...c, effectiveAfter: stmt('r2'), from: 3 }))
    await refusedBy(
      w,
      B,
      ['owners', 'approve', `releases/${y}`, '--with', B.paper, '--offline'],
      `Your last accepted release is release 2 (${stmt('r2')}), the folder has release 3 (${stmt('r3')}).`,
    )
  })

  it('a join of a record that changed after the join is not a join: the new owner signs again', async () => {
    const w = await make(['A', 'C'], ['A'], 1)
    const [A, C] = [w.who('A'), w.who('C')]
    const x = await propose(A, '--add', C.id)
    expect((await run(C, 'owners', 'join', `releases/${x}`)).code).toBe(0)
    C.touches()
    // A program changes the record and keeps the join of C: the join bytes are not the bytes that C signed.
    const y = await edited(w.root, x, (c) => ({
      ...c,
      next: { ...c.next, requireSourceTree: true },
    }))
    const r = await run(C, 'owners', 'join', `releases/${y}`)
    expect(r.code).toBe(0)
    expect(r.out).not.toContain('You joined this change already.')
    expect(C.touches()).toEqual({ a: 1 })
    // The change now has a good join of C: A can approve it.
    expect((await approve(A, y)).code).toBe(0)
    // A dry run of a join that is there writes nothing, also when the file in the folder lacks the log of C.
    const file = readOwners(w.root, y)
    writeFileSync(join(w.root, 'releases', y), jsonText(ownersFileToJson({ record: file.record, logs: [] })))
    const before = snapshot(w.root, C.t.env.home)
    const dry = await run(C, 'owners', 'join', `releases/${y}`, '--dry-run')
    expect(dry.code).toBe(0)
    expect(dry.out).toContain('You joined this change already.')
    expect(snapshot(w.root, C.t.env.home)).toEqual(before)
    expect(C.touches()).toEqual({})
  })

  it('a dry run of an approval that is made already writes nothing (crash repair waits for a real run)', async () => {
    const w = await make(['A', 'B'], ['A', 'B'], 1)
    const A = w.who('A')
    const x = await propose(A, '--all-must-sign')
    const proposal = readFileSync(join(w.root, 'releases', x), 'utf8')
    expect((await approve(A, x)).code).toBe(0)
    // A crash after the key log was stored and before the file was written.
    writeFileSync(join(w.root, 'releases', x), proposal)
    const before = snapshot(w.root, A.t.env.home)
    A.touches()
    const r = await run(A, 'owners', 'approve', `releases/${x}`, '--with', A.paper, '--offline', '--dry-run')
    expect(r.code).toBe(0)
    expect(A.touches()).toEqual({})
    expect(snapshot(w.root, A.t.env.home)).toEqual(before)
    // The real run repairs the file with no touch.
    expect((await approve(A, x)).out).toContain('You approved this change already.')
    expect(A.touches()).toEqual({})
    expect(readFileSync(join(w.root, 'releases', x), 'utf8')).not.toEqual(proposal)
  })

  it('a recovery key that the log did not commit signs nothing; private files planted in the Scape folder do nothing', async () => {
    const w = await make(['A', 'B'], ['A', 'B'], 1)
    const [A, B] = [w.who('A'), w.who('B')]
    const x = await propose(A, '--all-must-sign')
    const X = await recordId('stmt1', readOwners(w.root, x).record)
    await refusedBy(
      w,
      A,
      ['owners', 'approve', `releases/${x}`, '--with', B.paper, '--offline'],
      'This key is not a recovery key of your identity.',
    )
    // A program writes follow.json and anchored.json into the Scape folder, also in the form of the private folder.
    for (const dir of [w.root, join(w.root, 'releases')]) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'follow.json'), jsonText({ follow: [X] }))
      writeFileSync(join(dir, 'anchored.json'), jsonText({ anchored: [{ kind: 'change', version: 2, id: X }] }))
    }
    const s = await run(A, 'owners', 'status', '--json')
    expect(s.code).toBe(0)
    expect((JSON.parse(s.out) as { follow: unknown[] }).follow).toEqual([])
    // drop by ID reads only the private anchored.json: the file of X is there, no owner approved it, so it goes.
    expect((await run(A, 'owners', 'approve', `releases/${x}`, '--with', A.paper, '--offline')).code).toBe(0)
    expect(readFileSync(anchoredFile(A.t.env.home, w.project.project, w.project.branch), 'utf8')).toContain(X)
    const gone = stmt('gone')
    const d = await run(B, 'owners', 'drop', gone, '--offline')
    expect(d.code).toBe(1)
    expect(d.err).toContain(`This computer holds no change ${gone}`)
  })

  it('an owner who cannot check the joins of a new owner does not approve: the slot of the version stays free', async () => {
    const w = await make(['A', 'C'], ['A'], 1)
    const [A, C] = [w.who('A'), w.who('C')]
    const x = await propose(A, '--add', C.id)
    expect((await run(C, 'owners', 'join', `releases/${x}`)).code).toBe(0)
    // A program changes the record and keeps the old join of C, so the join is not good. It leaves out the key
    // log of C, and A has no contact of C: A cannot check the join.
    const y = await edited(w.root, x, (c) => ({ ...c, next: { ...c.next, requireSourceTree: true } }))
    const file = readOwners(w.root, y)
    const mine = (await A.identity()).log
    writeFileSync(join(w.root, 'releases', y), jsonText(ownersFileToJson({ record: file.record, logs: [mine] })))
    rmSync(join(w.root, 'releases', x))
    rmSync(contactFile(A.t.env.home, C.id))
    await refusedBy(
      w,
      A,
      ['owners', 'approve', `releases/${y}`, '--with', A.paper, '--offline'],
      `The reader does not have the key log of the new owner ${C.id}.`,
      3,
    )
  })

  it('propose refuses each wrong argument with exit 2, before it reads a key, and writes nothing', async () => {
    const w = await make(['A', 'B', 'C'], ['A', 'B'], 1)
    const [A, B, C] = [w.who('A'), w.who('B'), w.who('C')]
    const wrong: [string[], string][] = [
      [['--threshold', '3'], 'threshold'],
      [['--threshold', '0'], 'threshold'],
      [['--threshold', 'two'], 'threshold'],
      [['--add', A.id], 'is an owner already'],
      [['--remove', C.id], 'is not an owner of version 1'],
      [['--add', C.id, '--remove', C.id], 'Name each person once'],
      [['--add', 'keylog1:' + 'G'.repeat(64)], 'is not the ID of a person'],
      [['--require-suite', 'ssh-rsa' + String.fromCharCode(0x1b)], 'is not a key type'],
      [['--require-suite', 'ssh-ed25519', '--no-required-suites'], 'not both'],
      [['--remove', A.id, '--remove', B.id], 'A policy needs at least one owner'],
      [['--all-must-sign', '--threshold', '1'], 'Leave out --threshold'],
      [['--node', 'not an address'], ''],
      [['--offline', '--node', 'https://node.example'], '--offline does not go with --node'],
    ]
    for (const [argv, text] of wrong) {
      const r = await run(A, 'owners', 'propose', ...argv)
      expect(r.err).toContain(text)
      expect(r.code).toBe(2)
      expect(r.err.includes(String.fromCharCode(0x1b))).toBe(false)
    }
    expect(ownersFiles(w.root)).toEqual([])
    expect(A.touches()).toEqual({})
  })

  it('a join of another person is never changed: a text that is not in the one form stops each owner', async () => {
    const w = await make(['A', 'C', 'D'], ['A'], 1)
    const [A, C, D] = [w.who('A'), w.who('C'), w.who('D')]
    const x = await propose(A, '--add', C.id, '--add', D.id)
    expect((await run(C, 'owners', 'join', `releases/${x}`)).code).toBe(0)
    // A mail program wrote the join of C again with CR LF. A program can still encode the record.
    const file = readOwners(w.root, x)
    if (file.decoded.kind !== 'change') throw Error('Not a change.')
    const change = file.decoded.record
    const joins = change.joins.map((j) => ({ ...j, signature: j.signature.replaceAll('\n', '\r\n') }))
    const record = encodeRotation({ ...change, joins })
    const y = x.replace('.json', '-crlf.json')
    writeFileSync(join(w.root, 'releases', y), jsonText(ownersFileToJson({ record, logs: file.logs })))
    const given = readFileSync(join(w.root, 'releases', y))
    await refusedBy(w, D, ['owners', 'join', `releases/${y}`], 'holds no change of owners', 1)
    await refusedBy(w, A, ['owners', 'approve', `releases/${y}`, '--with', A.paper, '--offline'], 'holds no change', 1)
    expect(readFileSync(join(w.root, 'releases', y)).equals(given)).toBe(true)
  })

  it('a join that cannot fit the change is refused before a touch', async () => {
    const w = await make(['A', 'C'], ['A'], 1)
    const [A, C] = [w.who('A'), w.who('C')]
    const x = await propose(A, '--add', C.id)
    const keys = [
      (await A.identity()).state.entries[0]!.entry.devices[0]!,
      (await C.identity()).state.entries[0]!.entry.devices[0]!,
    ].toSorted()
    // A program fills the change with joins of a person who is no new owner, up to almost 64 KiB.
    const stranger = 'keylog1:' + 'f'.repeat(64)
    const junk = (n: number) => keys.map((key) => ({ person: stranger, keylog: stranger, key, signature: armor(n) }))
    const y = await edited(w.root, x, (c) => {
      const base = encodeRotation({ ...c, joins: junk(1000) }).byteLength
      return { ...c, joins: junk(1000 + Math.floor((65_536 - 200 - base) / 2)) }
    })
    await refusedBy(w, C, ['owners', 'join', `releases/${y}`], 'is too large to take your joins', 1)
  })
})
