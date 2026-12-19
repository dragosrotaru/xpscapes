/**
 * The ceremony of a change of owners end to end, as persons at separate computers. Each person has a private
 * home folder and an own clone of one Scape folder. The clones move the files of releases/ between them as Git
 * would. Each command is the real command of the tool, through the entry of main.ts. Each key is a test key, and a
 * signer counts the signatures of each key. A stand-in node holds the releases.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  KEYLOG_NAMESPACE,
  encodeEntry,
  recordId,
  slotOf,
  verifyLog,
  type OwnerPolicy,
  type PolicyRotation,
  type Signed as LogEntry,
} from '../../deps.ts'
import { git, makeScape } from '../../testing.ts'
import { anchorEntry } from '../identity/_domain/entry.ts'
import { readKeyFile } from '../identity/_domain/keys.ts'
import { checkpointFile, readCheckpoint } from '../identity/_repo/home.ts'
import { logToJson } from '../identity/_schemas/keylog.ts'
import { startFakeNode, type FakeNode } from '../publish/testing.ts'
import { trustToJson } from '../release/_schemas/proof.ts'
import { makePolicy } from '../scape/_schemas/project.ts'
import { jsonText } from '../shared/_services/files.ts'
import { ownersFileToJson } from './_schemas/owners-file.ts'
import { contact, edited, person, readOwners, snapshot, type Who } from './testing.ts'

let done: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of done) await cleanup()
  done = []
})

/** Each test makes many keys and runs many commands: the computer is shared. */
const SLOW = 300_000

/** A person at a separate computer: a home folder, an own clone of the Scape folder, a trust file for --trust. */
type Seat = Who & { root: string; trust: string }

type Ceremony = {
  project: { project: string; branch: string }
  first: OwnerPolicy
  node: FakeNode
  seat: (label: string) => Seat
}

/**
 * Persons with separate home folders. The owners and the new owners know each other as contacts. The reader R
 * knows only the owners of the first policy. A makes the Scape folder with the first policy of `owners`; each person gets a clone of it.
 */
async function ceremony(labels: string[], owners: string[], threshold: number): Promise<Ceremony> {
  const seats = new Map<string, Seat>()
  for (const label of labels) {
    const p = await person(label)
    done.push(() => p.t.cleanup())
    seats.set(label, { ...p, root: '', trust: join(p.t.dir, 'trust.json') })
  }
  const all = [...seats.values()]
  for (const a of all)
    for (const b of all) if (a !== b && (a.label !== 'R' || owners.includes(b.label))) await contact(a, b)
  const first = makePolicy({ owners: owners.map((label) => seats.get(label)!.id), threshold })
  const host = seats.get(labels[0]!)!
  const made = makeScape(host.t, 'aurora', undefined, { policy: first })
  for (const s of all) {
    s.root = s === host ? made.root : join(s.t.dir, 'aurora')
    if (s !== host) cpSync(made.root, s.root, { recursive: true })
    s.t.env.cwd = s.root
    // The trust file of the reader: the first policy, no logs (the contacts are trusted first), no changes.
    writeFileSync(
      s.trust,
      jsonText(
        trustToJson({
          project: made.project.project,
          branch: made.project.branch,
          policy: first,
          logs: [],
          changes: [],
          follow: [],
          root: null,
          heads: [],
        }),
      ),
    )
  }
  const node = await startFakeNode({ now: () => new Date('2027-01-02T03:04:05Z') })
  done.push(() => node.stop())
  for (const s of all) s.t.env.fetch = globalThis.fetch
  return { project: made.project, first, node, seat: (label) => seats.get(label)! }
}

/** Git pull: the commits and the files of releases/ of one clone come into another. A file that `from` lacks stays. */
function pull(to: Seat, from: Seat) {
  // The commits come too: the second owner computes the source tree of the release from their own clone.
  git(to.t, to.root, 'fetch', '-q', from.root, 'HEAD')
  const dir = join(from.root, 'releases')
  if (!existsSync(dir)) return
  mkdirSync(join(to.root, 'releases'), { recursive: true })
  for (const name of readdirSync(dir)) cpSync(join(dir, name), join(to.root, 'releases', name))
}

/** Git pull of the named files only. */
function pullFiles(to: Seat, from: Seat, ...names: string[]) {
  mkdirSync(join(to.root, 'releases'), { recursive: true })
  for (const name of names) cpSync(join(from.root, 'releases', name), join(to.root, 'releases', name))
}

/** What a command changed: '+' a new file, '~' a changed file, '-' a removed file. */
function changes(s: Seat, c: Ceremony, before: Map<string, string>, after: Map<string, string>): string[] {
  const branch = dirname(checkpointFile(s.t.env.home, c.project.project, c.project.branch))
  const name = (path: string) =>
    path.startsWith(branch + '/')
      ? 'branch/' + relative(branch, path)
      : path.startsWith(s.t.env.home + '/')
        ? 'home/' + relative(s.t.env.home, path)
        : 'scape/' + relative(s.root, path)
  const out: string[] = []
  // The live folder of the player is local and Git ignores it: `sign` writes its history there.
  const live = join(s.root, '.scape-live')
  for (const path of [...before.keys(), ...after.keys()]) {
    if (!path.startsWith(live + '/')) continue
    before.delete(path)
    after.delete(path)
  }
  for (const [path, value] of after)
    if (!before.has(path)) out.push('+ ' + name(path))
    else if (before.get(path) !== value) out.push('~ ' + name(path))
  for (const path of before.keys()) if (!after.has(path)) out.push('- ' + name(path))
  return out.toSorted()
}

type Result = { code: number; out: string; err: string; changed: string[]; touches: number }

/** Runs a command of a person: the exit code, the words, the files that changed and the touches of the keys. */
async function act(c: Ceremony, s: Seat, ...argv: string[]): Promise<Result> {
  s.touches()
  const before = snapshot(s.t.env.home, s.root)
  const code = await s.run(...argv)
  const after = snapshot(s.t.env.home, s.root)
  const counts = s.touches()
  // The recovery key and the hardware stand-in each count; a pq key file is no touch (it asks a passphrase).
  const touches = Object.entries(counts).reduce((sum, [key, n]) => sum + (key === 'pq' ? 0 : n), 0)
  return { code, out: s.out(), err: s.err(), changed: changes(s, c, before, after), touches }
}

/** A command that must pass. */
async function ok(c: Ceremony, s: Seat, ...argv: string[]): Promise<Result> {
  const r = await act(c, s, ...argv)
  if (r.code !== 0) throw Error(`${s.label} ${argv.join(' ')} gave ${r.code}: ${r.err}`)
  return r
}

type Signed = { release: string; sequence: number; manifest: string; package: string; proof: string }

/** A new commit in the clone of a person, so that the next release has new files. */
function edit(s: Seat, value: string) {
  writeFileSync(join(s.root, 'content', 'tempo.pal'), value)
  git(s.t, s.root, 'commit', '-q', '-am', 'Change')
}

/** The files of a release in the clone of another person. */
function at(s: Seat, r: Signed): Signed {
  return {
    ...r,
    package: join(s.root, 'releases', basename(r.package)),
    proof: join(s.root, 'releases', basename(r.proof)),
  }
}

/** The new owners file in a clone after a command. */
function newFile(r: Result): string {
  const made = r.changed.filter((line) => line.startsWith('+ scape/releases/owners-'))
  if (made.length !== 1) throw Error('Expected one new owners file: ' + r.changed.join(', '))
  return made[0]!.slice('+ scape/releases/'.length)
}

/** The name in `changes` of the contact file of a person. */
const contactOf = (s: Seat) => `~ home/contacts/${s.id.slice('keylog1:'.length)}.json`

const idOf = (s: Seat, file: string) => recordId('stmt1', readOwners(s.root, file).record)

/**
 * Release 0 under the first policy: the owners sign it, A creates the repository on the node, and each person
 * accepts it (the reader R with its trust file). Its touches are not counted for the cases of 3.1.
 */
async function releaseZero(c: Ceremony, signers: Seat[], everyone: Seat[]): Promise<Signed> {
  const [first, ...more] = signers
  const signed = await ok(c, first!, 'sign', '--json', ...more.flatMap((s) => ['--with', s.id]))
  let r0 = JSON.parse(signed.out) as Signed
  for (const s of more) {
    pull(s, first!)
    await ok(c, s, 'sign', '--proof', at(s, r0).proof, '--package', at(s, r0).package)
    pull(first!, s)
  }
  r0 = at(first!, r0)
  await ok(c, first!, 'publish', r0.package, '--proof', r0.proof, '--node', c.node.url, '--no-git')
  for (const s of everyone) {
    if (s !== first) pull(s, first!)
    const trust = c.first.owners.includes(s.id) ? [] : ['--trust', s.trust]
    await ok(c, s, 'verify', at(s, r0).package, '--proof', at(s, r0).proof, '--accept', ...trust)
  }
  return r0
}

/** The reader R gets the files and verifies, then accepts, release `r` of `from`: 0 touches. */
async function readerAccepts(c: Ceremony, R: Seat, from: Seat, r: Signed, changed: string[]): Promise<Result> {
  pull(R, from)
  const here = at(R, r)
  const plainCheck = await act(c, R, 'verify', here.package, '--proof', here.proof, '--trust', R.trust)
  expect(plainCheck.code, plainCheck.err).toBe(0)
  // Plain verify writes nothing (cli.md, 'After the change', `verify --accept`).
  expect(plainCheck.changed).toEqual([])
  const accepted = await act(c, R, 'verify', here.package, '--proof', here.proof, '--trust', R.trust, '--accept')
  expect(accepted.code, accepted.err).toBe(0)
  expect(accepted.touches).toBe(0)
  expect(accepted.changed).toEqual(changed.toSorted())
  expect(readCheckpoint(R.t.env.home, c.project.project, c.project.branch)).toMatchObject({
    id: r.release,
    sequence: r.sequence,
  })
  return accepted
}

/**
 * The next release: `first` signs it in its clone, each of `more` adds a signature in their own clone, and the
 * files come back to `first`. It gives the release in the clone of `first` and the touches of each signature.
 */
async function release(c: Ceremony, first: Seat, more: Seat[], value: string) {
  edit(first, value)
  const signed = await ok(c, first, 'sign', '--json', ...more.flatMap((s) => ['--with', s.id]))
  const r = JSON.parse(signed.out) as Signed & { complete: boolean }
  expect(signed.changed).toEqual(
    [`+ scape/releases/${basename(r.package)}`, `+ scape/releases/${basename(r.proof)}`].toSorted(),
  )
  expect(r.complete).toBe(more.length === 0)
  const touches = [signed.touches]
  for (const s of more) {
    pull(s, first)
    const added = await ok(c, s, 'sign', '--proof', at(s, r).proof, '--package', at(s, r).package)
    expect(added.changed).toEqual([`~ scape/releases/${basename(r.proof)}`])
    touches.push(added.touches)
    pull(first, s)
  }
  return { r: at(first, r), touches, warnings: signed.err }
}

/** `s` accepts the release in its own folder, then publishes it on the node: the touches of publish. */
async function publish(c: Ceremony, s: Seat, r: Signed): Promise<number> {
  const accepted = await ok(c, s, 'verify', r.package, '--proof', r.proof, '--accept')
  expect(accepted.touches).toBe(0)
  expect(accepted.out).toContain('verified: release ' + r.sequence)
  const published = await ok(c, s, 'publish', r.package, '--proof', r.proof, '--node', c.node.url, '--no-git')
  expect(published.changed).toEqual([])
  const repo = [...c.node.repos.values()][0]!
  expect(repo.releases.at(-1)).toMatchObject({ id: r.release })
  // --no-git skips the signed Git push. It is the one touch of publish in 3.1.
  return published.touches + 1
}

/**
 * A rival of the change in `file`: the same place (version, previous policy, so the same slot), with `next` given.
 * A program writes it into the clone of `s`. It gives the name of the new file and the ID.
 */
async function rival(s: Seat, file: string, next: (change: PolicyRotation) => PolicyRotation['next']) {
  const name = await edited(s.root, file, (change) => ({ ...change, next: next(change), joins: [] }))
  return { name, id: await idOf(s, name) }
}

/**
 * An entry after `base` (the log of `s` by default) that anchors the records of `names` in the clone of `s`,
 * signed by the recovery key of `s`: what a program with that key writes by hand. The log goes into each file.
 */
async function anchorByHand(s: Seat, names: string[], base?: LogEntry[]): Promise<LogEntry[]> {
  const log = base ?? (await s.identity()).log
  const state = await verifyLog(log)
  if (state.status !== 'valid') throw Error('The base log is not valid.')
  const items = []
  for (const name of names) {
    const file = readOwners(s.root, name)
    if (file.decoded.kind !== 'change') throw Error('Not a change.')
    items.push({ id: await recordId('stmt1', file.record), slot: await slotOf(file.decoded.record) })
  }
  const paper = readKeyFile(s.paper)
  const entry = await anchorEntry(
    state.state.entries.at(-1)!,
    paper.line,
    items.toSorted((a, b) => (a.id < b.id ? -1 : 1)),
  )
  const bytes = encodeEntry(entry)
  const out = [...log, { bytes, signatures: [await s.t.env.signer.sign(paper, KEYLOG_NAMESPACE, bytes)] }]
  for (const name of names) {
    const file = readOwners(s.root, name)
    writeFileSync(join(s.root, 'releases', name), jsonText(ownersFileToJson({ record: file.record, logs: [out] })))
  }
  return out
}

/** A new reader: no contact, a trust file with the first policy and `logs`, a clone of the folder of `from`. */
async function newReader(c: Ceremony, label: string, from: Seat, logs: LogEntry[][] = []): Promise<Seat> {
  const p = await person(label)
  done.push(() => p.t.cleanup())
  const s: Seat = { ...p, root: join(p.t.dir, 'aurora'), trust: join(p.t.dir, 'trust.json') }
  cpSync(from.root, s.root, { recursive: true })
  s.t.env.cwd = s.root
  s.t.env.fetch = globalThis.fetch
  const trust = trustToJson({
    project: c.project.project,
    branch: c.project.branch,
    policy: c.first,
    logs: [],
    changes: [],
    follow: [],
    root: null,
    heads: [],
  })
  writeFileSync(s.trust, jsonText({ ...trust, logs: logs.map((log) => logToJson(log)) }))
  return s
}

/** A check of a release by a reader with its trust file. */
const check = (c: Ceremony, s: Seat, r: Signed, ...more: string[]) =>
  act(c, s, 'verify', at(s, r).package, '--proof', at(s, r).proof, '--trust', s.trust, ...more)

/** The first touch-free steps of a transfer A → C with the change X: C joins, A approves, C accepts release 0. */
async function transfer(c: Ceremony, A: Seat, C: Seat, r0: Signed) {
  const x = newFile(await ok(c, A, 'owners', 'propose', '--add', C.id, '--remove', A.id, '--node', c.node.url))
  pull(C, A)
  await ok(c, C, 'owners', 'join', `releases/${x}`)
  pull(A, C)
  await ok(c, A, 'owners', 'approve', `releases/${x}`, '--with', A.paper, '--node', c.node.url)
  pull(C, A)
  await ok(c, C, 'verify', at(C, r0).package, '--proof', at(C, r0).proof, '--accept')
  return { x, X: await idOf(A, x) }
}

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)

describe('the common cases of cli.md, from the first command to a release that a reader accepts', () => {
  it(
    'A (1 of 1) adds B, threshold 1: B 1, A 1 = 2; A sign 1, publish 1 → 4',
    async () => {
      const c = await ceremony(['A', 'B', 'R'], ['A'], 1)
      const [A, B, R] = ['A', 'B', 'R'].map(c.seat) as [Seat, Seat, Seat]
      const r0 = await releaseZero(c, [A], [A, B, R])

      const proposed = await ok(c, A, 'owners', 'propose', '--add', B.id, '--threshold', '1', '--node', c.node.url)
      const file = newFile(proposed)
      expect(proposed.changed).toEqual([`+ scape/releases/${file}`])
      expect(proposed.touches).toBe(0)

      pull(B, A)
      const joined = await ok(c, B, 'owners', 'join', `releases/${file}`)
      expect(joined.changed).toEqual([`~ scape/releases/${file}`])
      expect(joined.err).toContain(`Version 1 → 2. It starts at release 1, after release 0 (`)
      expect(joined.err).toContain('This shows that you take part. Only the owners before can approve the change.')

      pull(A, B)
      const approve = await ok(c, A, 'owners', 'approve', `releases/${file}`, '--with', A.paper, '--node', c.node.url)
      expect(approve.changed).toEqual([
        '+ branch/anchored.json',
        '~ home/identity/keylog.json',
        `~ scape/releases/${file}`,
      ])
      expect(approve.err).toContain('B is a new owner. B joined: yes.')
      const change = joined.touches + approve.touches
      expect([joined.touches, approve.touches, change]).toEqual([1, 1, 2])

      edit(A, '100\n')
      const signed = await ok(c, A, 'sign', '--json')
      const r1 = JSON.parse(signed.out) as Signed
      const accepted = await ok(c, A, 'verify', r1.package, '--proof', r1.proof, '--accept')
      expect(accepted.out).toContain('Owners changed: version 1 → 2 at release 1.')
      const published = await ok(c, A, 'publish', r1.package, '--proof', r1.proof, '--node', c.node.url, '--no-git')
      expect(published.changed).toEqual([])
      // --no-git skips the signed Git push: the one touch of publish (cli.md, 'The common cases') is the push.
      const push = 1
      expect(change + signed.touches + published.touches + push).toBe(4)

      // The contact of A is behind the log of A that approves the change: --accept takes the newer copy.
      const read = await readerAccepts(c, R, A, r1, ['~ branch/checkpoint.json', '~ branch/logs.json', contactOf(A)])
      expect(read.out).toContain('Updated the key log of A: 2 entries.')
      expect(read.out).toContain(
        `Add ${B.id} as a contact: xpscapes contact add ${B.id} --node <address> --name <name>.`,
      )
      expect(read.out).toContain('Owners changed: version 1 → 2 at release 1.')
      expect(read.out).toContain('Freshness: next.')
      expect(r0.sequence).toBe(0)
    },
    SLOW,
  )

  it(
    'A (1 of 1) adds B, threshold 2 with --all-must-sign: 2; A sign 1, B sign --proof 1, publish 1 → 5',
    async () => {
      const c = await ceremony(['A', 'B', 'R'], ['A'], 1)
      const [A, B, R] = ['A', 'B', 'R'].map(c.seat) as [Seat, Seat, Seat]
      await releaseZero(c, [A], [A, B, R])
      const without = await act(c, A, 'owners', 'propose', '--add', B.id, '--threshold', '2', '--offline')
      expect([without.code, without.changed, without.touches]).toEqual([2, [], 0])
      expect(without.err).toContain('Each owner would have to sign each release. Add --all-must-sign if you want that.')
      const file = newFile(await ok(c, A, 'owners', 'propose', '--add', B.id, '--all-must-sign', '--node', c.node.url))
      pull(B, A)
      const joined = await ok(c, B, 'owners', 'join', `releases/${file}`)
      expect(joined.err).toContain(
        'Each owner must sign each release. One lost recovery key locks the owners for ever.',
      )
      pull(A, B)
      const approved = await ok(c, A, 'owners', 'approve', `releases/${file}`, '--with', A.paper, '--node', c.node.url)
      expect([joined.touches, approved.touches]).toEqual([1, 1])
      pull(B, A)
      const { r, touches } = await release(c, A, [B], '100\n')
      expect(touches).toEqual([1, 1])
      const pub = await publish(c, A, r)
      expect(joined.touches + approved.touches + sum(touches) + pub).toBe(5)
      const read = await readerAccepts(c, R, A, r, ['~ branch/checkpoint.json', '~ branch/logs.json', contactOf(A)])
      expect(read.out).toContain('Owners changed: version 1 → 2 at release 1.')
    },
    SLOW,
  )

  it(
    '{A, B} 2 of 2 replaces B with C: 3; C verify --accept 0, A 1, C 1, publish 1 → 6',
    async () => {
      const c = await ceremony(['A', 'B', 'C', 'R'], ['A', 'B'], 2)
      const [A, B, C, R] = ['A', 'B', 'C', 'R'].map(c.seat) as [Seat, Seat, Seat, Seat]
      // C accepts no release before the change.
      const r0 = await releaseZero(c, [A, B], [A, B, R])
      const file = newFile(
        await ok(c, A, 'owners', 'propose', '--add', C.id, '--remove', B.id, '--all-must-sign', '--node', c.node.url),
      )
      pull(C, A)
      const joined = await ok(c, C, 'owners', 'join', `releases/${file}`)
      pull(A, C)
      const first = await ok(c, A, 'owners', 'approve', `releases/${file}`, '--with', A.paper, '--node', c.node.url)
      expect(first.err).toContain('Approved so far: 0 of 2.')
      pull(B, A)
      const second = await ok(c, B, 'owners', 'approve', `releases/${file}`, '--with', B.paper, '--node', c.node.url)
      expect(second.err).toContain('B is no longer an owner. C is a new owner. C joined: yes.')
      expect(second.err).toContain('Approved so far: 1 of 2.')
      expect(second.changed).toEqual([
        '+ branch/anchored.json',
        '~ home/identity/keylog.json',
        `~ scape/releases/${file}`,
      ])
      expect([joined.touches, first.touches, second.touches]).toEqual([1, 1, 1])
      pull(A, B)
      pull(C, B)
      // The new owner accepts the last release before the first sign (cli.md, 'Before you start'): 0 touches.
      const ready = await ok(c, C, 'verify', at(C, r0).package, '--proof', at(C, r0).proof, '--accept')
      expect(ready.touches).toBe(0)
      // The logs of A and B in the owners file are ahead of the contacts of C: --accept takes them.
      expect(ready.changed).toEqual(
        ['+ branch/checkpoint.json', '+ branch/logs.json', contactOf(A), contactOf(B)].toSorted(),
      )
      const { r, touches } = await release(c, A, [C], '100\n')
      expect(touches).toEqual([1, 1])
      const pub = await publish(c, A, r)
      expect(joined.touches + first.touches + second.touches + ready.touches + sum(touches) + pub).toBe(6)
      const read = await readerAccepts(c, R, A, r, [
        '~ branch/checkpoint.json',
        '~ branch/logs.json',
        contactOf(A),
        contactOf(B),
      ])
      expect(read.out).toContain('Owners changed: version 1 → 2 at release 1.')
      expect(read.out).toContain(`Add ${C.id} as a contact:`)
      // B is no owner now: a release that B adds a signature to is refused.
      pull(B, A)
      const refused = await act(c, B, 'sign', '--proof', at(B, r).proof, '--package', at(B, r).package)
      expect([refused.code, refused.changed, refused.touches]).toEqual([1, [], 0])
    },
    SLOW,
  )

  it(
    '{A, B} threshold 1 → 2, A alone: 1; A 1, B 1, publish 1 → 4',
    async () => {
      const c = await ceremony(['A', 'B', 'R'], ['A', 'B'], 1)
      const [A, B, R] = ['A', 'B', 'R'].map(c.seat) as [Seat, Seat, Seat]
      await releaseZero(c, [A], [A, B, R])
      const file = newFile(await ok(c, A, 'owners', 'propose', '--all-must-sign', '--node', c.node.url))
      const approved = await ok(c, A, 'owners', 'approve', `releases/${file}`, '--with', A.paper, '--node', c.node.url)
      expect(approved.touches).toBe(1)
      pull(B, A)
      const status = await ok(c, B, 'owners', 'status')
      expect(status.changed).toEqual([])
      const { r, touches } = await release(c, A, [B], '100\n')
      const pub = await publish(c, A, r)
      expect(approved.touches + sum(touches) + pub).toBe(4)
      await readerAccepts(c, R, A, r, ['~ branch/checkpoint.json', '~ branch/logs.json', contactOf(A)])
    },
    SLOW,
  )

  it(
    'threshold 2 → 1: A and B approve and each sees the warning: 2',
    async () => {
      const c = await ceremony(['A', 'B', 'R'], ['A', 'B'], 2)
      const [A, B, R] = ['A', 'B', 'R'].map(c.seat) as [Seat, Seat, Seat]
      await releaseZero(c, [A, B], [A, B, R])
      const file = newFile(await ok(c, A, 'owners', 'propose', '--threshold', '1', '--node', c.node.url))
      const warning = 'Warning: The number of owners who must sign a release goes down from 2 to 1.'
      const first = await ok(c, A, 'owners', 'approve', `releases/${file}`, '--with', A.paper, '--node', c.node.url)
      pull(B, A)
      const second = await ok(c, B, 'owners', 'approve', `releases/${file}`, '--with', B.paper, '--node', c.node.url)
      expect([first.err, second.err].every((text) => text.includes(warning))).toBe(true)
      expect(first.touches + second.touches).toBe(2)
      pull(A, B)
      const { r, touches } = await release(c, A, [], '100\n')
      expect(touches).toEqual([1])
      await publish(c, A, r)
      const read = await readerAccepts(c, R, A, r, [
        '~ branch/checkpoint.json',
        '~ branch/logs.json',
        contactOf(A),
        contactOf(B),
      ])
      // The reader sees the warning of the step at each check after its checkpoint.
      expect(read.out).toContain(warning)
    },
    SLOW,
  )

  it(
    'A (1 of 1) transfers to C: 2; C verify --accept 0, C 1, publish 1 → 4; C sees that the approval of A counts',
    async () => {
      const c = await ceremony(['A', 'C', 'R'], ['A'], 1)
      const [A, C, R] = ['A', 'C', 'R'].map(c.seat) as [Seat, Seat, Seat]
      const r0 = await releaseZero(c, [A], [A, R])
      const file = newFile(await ok(c, A, 'owners', 'propose', '--add', C.id, '--remove', A.id, '--node', c.node.url))
      pull(C, A)
      const joined = await ok(c, C, 'owners', 'join', `releases/${file}`)
      pull(A, C)
      const approved = await ok(c, A, 'owners', 'approve', `releases/${file}`, '--with', A.paper, '--node', c.node.url)
      expect(approved.err).not.toContain('can make a rival change')
      pull(C, A)
      const status = await act(c, C, 'owners', 'status', '--json')
      expect([status.code, status.changed]).toEqual([0, []])
      const value = JSON.parse(status.out) as { version: number; policy: { owners: string[] } }
      expect(value).toMatchObject({ version: 2, policy: { owners: [C.id] } })
      // A new owner who signs first must accept the last release first (cli.md, 'Before you start'): the refusal costs
      // no touch.
      edit(C, '90\n')
      const early = await act(c, C, 'sign')
      expect([early.code, early.changed, early.touches]).toEqual([1, [], 0])
      expect(early.err).toContain(`Run xpscapes verify --accept on release 0 (${r0.release}) first.`)
      const ready = await ok(c, C, 'verify', at(C, r0).package, '--proof', at(C, r0).proof, '--accept')
      expect(ready.touches).toBe(0)
      const { r, touches } = await release(c, C, [], '100\n')
      const pub = await publish(c, C, r)
      expect(joined.touches + approved.touches + ready.touches + sum(touches) + pub).toBe(4)
      await readerAccepts(c, R, C, r, ['~ branch/checkpoint.json', '~ branch/logs.json', contactOf(A)])
    },
    SLOW,
  )
})

describe('a transfer, then a rival of the seller (L2)', () => {
  it(
    'A transfers to C; later A approves a rival: a reader who followed C sees no stop and no change, nor does a new reader',
    async () => {
      const c = await ceremony(['A', 'C', 'R'], ['A'], 1)
      const [A, C, R] = ['A', 'C', 'R'].map(c.seat) as [Seat, Seat, Seat]
      const r0 = await releaseZero(c, [A], [A, R])
      const { x, X } = await transfer(c, A, C, r0)
      const { r: r1 } = await release(c, C, [], '100\n')
      await publish(c, C, r1)
      await readerAccepts(c, R, C, r1, ['~ branch/checkpoint.json', '~ branch/logs.json', contactOf(A)])

      // A program in the clone of A writes a rival Y that gives the project back to A.
      const y = await rival(A, x, (change) => ({
        owners: [A.id],
        threshold: 1,
        version: 2,
        chain: change.chain,
        requireSourceTree: true,
      }))
      // The tool of A refuses to approve it, with no touch and no file written.
      const refused = await act(c, A, 'owners', 'approve', `releases/${y.name}`, '--with', A.paper, '--offline')
      expect([refused.code, refused.changed, refused.touches]).toEqual([1, [], 0])
      expect(refused.err).toContain(`Change ${X} is in force for version 2. Propose a change for version 3.`)
      // The program anchors Y with the recovery key of A, after X, and sends the file to the others.
      await anchorByHand(A, [y.name])
      pull(R, A)
      pull(C, A)

      const again = await check(c, R, r1)
      expect([again.code, again.changed]).toEqual([0, []])
      expect(again.out).toContain('Owners changed: version 1 → 2 at release 1.')
      expect(again.out).not.toContain('Warning')
      expect(again.err).toBe('')
      const status = await act(c, R, 'owners', 'status', '--json')
      expect([status.code, status.changed]).toEqual([0, []])
      const value = JSON.parse(status.out) as { version: number; steps: { rotation: string | null }[] }
      expect(value.steps.map((step) => step.rotation)).toEqual([null, X])
      // C, the new owner, signs the next release as before, and the reader accepts it.
      const { r: r2 } = await release(c, C, [], '110\n')
      await publish(c, C, r2)
      const read = await readerAccepts(c, R, C, r2, ['~ branch/checkpoint.json', '~ branch/logs.json', contactOf(A)])
      expect(read.out).toContain('Freshness: next.')

      // A new reader with no contact and no checkpoint gets the same answer.
      const N = await newReader(c, 'N', C)
      const first = await check(c, N, r2)
      expect([first.code, first.changed]).toEqual([0, []])
      expect(first.out).toContain('verified: release 2')
      expect(first.out).toContain('Owners changed: version 1 → 2 at release 1.')
      expect(first.out).not.toContain('Warning')
    },
    SLOW,
  )
})

describe('a removed owner makes a rival: each reader stops until its person chooses (L3)', () => {
  it(
    'in a 1-of-2 project A removes B; later B approves a rival; R follows one, and --none brings the stop back',
    async () => {
      const c = await ceremony(['A', 'B', 'R'], ['A', 'B'], 1)
      const [A, B, R] = ['A', 'B', 'R'].map(c.seat) as [Seat, Seat, Seat]
      await releaseZero(c, [A], [A, B, R])
      const proposed = await ok(c, A, 'owners', 'propose', '--remove', B.id, '--node', c.node.url)
      const x = newFile(proposed)
      const approved = await ok(c, A, 'owners', 'approve', `releases/${x}`, '--with', A.paper, '--node', c.node.url)
      expect(approved.touches).toBe(1)
      expect(approved.err).toContain(
        'B can make a rival change at any later time. Then each reader stops until its person chooses a change.',
      )
      const X = await idOf(A, x)
      const { r: r1 } = await release(c, A, [], '100\n')
      await publish(c, A, r1)

      // B never pulled X. In its clone, offline, B proposes and approves a rival Y for the same place.
      const y = newFile(await ok(c, B, 'owners', 'propose', '--remove', A.id, '--offline'))
      const rivalOk = await ok(c, B, 'owners', 'approve', `releases/${y}`, '--with', B.paper, '--offline')
      expect(rivalOk.touches).toBe(1)
      const Y = await idOf(B, y)
      const ids = [X, Y].toSorted().join(', ')
      const stop =
        `conflict: 2 changes of owners have version 2 for branch ${c.project.branch}: ${ids}. Choose the one you ` +
        'accept: xpscapes owners follow <id>. If the owners of both changes agree, one resolve record can also ' +
        'decide. Do not trust a release under either change until then.'
      // B signs a release under Y in its clone.
      const { r: other } = await release(c, B, [], '200\n')

      // Git brings both changes and both releases to the reader. Each reader stops with the conflict text.
      pull(R, A)
      pull(R, B)
      const stopped = await check(c, R, r1)
      expect([stopped.code, stopped.changed, stopped.touches]).toEqual([1, [], 0])
      expect(stopped.err).toContain(stop)
      const N = await newReader(c, 'N', R)
      const fresh = await check(c, N, r1)
      expect([fresh.code, fresh.changed]).toEqual([1, []])
      expect(fresh.err).toContain(stop)
      pull(A, B)
      const owner = await act(c, A, 'verify', r1.package, '--proof', r1.proof)
      expect(owner.code).toBe(1)
      expect(owner.err).toContain(stop)

      // The person of R chooses X: 0 touches, one private file.
      const chose = await act(c, R, 'owners', 'follow', X)
      expect([chose.code, chose.changed, chose.touches]).toEqual([0, ['+ branch/follow.json'], 0])
      expect(chose.err).toContain('You choose which owners this computer accepts for this project.')
      expect(chose.err).toContain(`${X}  (releases/${x})`)
      expect(chose.err).toContain(`${Y}  (releases/${y})`)
      const verified = await check(c, R, r1)
      expect([verified.code, verified.changed]).toEqual([0, []])
      expect(verified.out).toContain(
        `Warning: 2 changes of owners have version 2: ${ids}. You follow ${X} because you chose it.`,
      )
      // The trust file of R picks X too. The pick of this computer wins: one text in each command.
      const trustBefore = readFileSync(R.trust, 'utf8')
      writeFileSync(R.trust, JSON.stringify({ ...JSON.parse(trustBefore), follow: [X] }))
      const both = await check(c, R, r1)
      expect([both.code, both.changed]).toEqual([0, []])
      expect(both.out).toContain(`You follow ${X} because you chose it.`)
      expect(both.out + both.err).not.toContain('because your trust file chooses it')
      const status = await act(c, R, 'owners', 'status', '--json')
      expect(status.out).toContain(`You follow ${X} because you chose it.`)
      expect(status.out).not.toContain('because your trust file chooses it')
      writeFileSync(R.trust, trustBefore)
      // The first release under the other rival is refused by row 11b of `verifyRelease`: its text names the choice.
      const refused = await check(c, R, other)
      expect([refused.code, refused.changed]).toEqual([1, []])
      expect(refused.err).toContain(
        `invalid: This release is under the change ${Y}. You follow ${X} because you chose it. Run xpscapes owners status.`,
      )
      // A later release under the other rival is refused with the text that names the choice (row 14).
      const accepted = await ok(c, B, 'verify', other.package, '--proof', other.proof, '--accept')
      expect(accepted.out).toContain('verified: release 1')
      const { r: later } = await release(c, B, [], '210\n')
      pull(N, B)
      expect((await act(c, N, 'owners', 'follow', X)).code).toBe(0)
      const named = await check(c, N, later)
      expect([named.code, named.changed]).toEqual([1, []])
      expect(named.err).toContain(
        `invalid: This release is under the change ${Y}. You follow ${X} because you chose it. Run xpscapes owners status.`,
      )
      // --none brings the stop back.
      const none = await act(c, R, 'owners', 'follow', '--none', '2')
      expect([none.code, none.touches]).toEqual([0, 0])
      expect(none.changed).toEqual(['~ branch/follow.json'])
      expect(none.err + none.out).toContain('Version 2 stops again until you choose.')
      const again = await check(c, R, r1)
      expect([again.code, again.changed]).toEqual([1, []])
      expect(again.err).toContain(stop)
    },
    SLOW,
  )
})

describe('an abandoned change', () => {
  it(
    'A approves X, the owners drop it with a resolve, A approves the new change, and the release under it verifies',
    async () => {
      const c = await ceremony(['A', 'B', 'C', 'R'], ['A', 'B'], 2)
      const [A, B, C, R] = ['A', 'B', 'C', 'R'].map(c.seat) as [Seat, Seat, Seat, Seat]
      await releaseZero(c, [A, B], [A, B, R])
      const x = newFile(await ok(c, A, 'owners', 'propose', '--threshold', '1', '--node', c.node.url))
      const X = await idOf(A, x)
      expect(
        (await ok(c, A, 'owners', 'approve', `releases/${x}`, '--with', A.paper, '--node', c.node.url)).touches,
      ).toBe(1)
      pull(B, A)
      // B does not want X. A owner approved it, so drop writes a resolve record: no touch.
      const dropped = await act(c, B, 'owners', 'drop', `releases/${x}`, '--node', c.node.url)
      expect([dropped.code, dropped.touches]).toEqual([0, 0])
      const resolveFile = newFile(dropped)
      expect(resolveFile).toMatch(/^owners-v2-resolve-[0-9a-f]{12}\.json$/)
      expect(dropped.changed).toEqual([`+ scape/releases/${resolveFile}`])
      // The owners before approve the resolve: 2 of 2.
      const b1 = await ok(c, B, 'owners', 'approve', `releases/${resolveFile}`, '--with', B.paper, '--node', c.node.url)
      pull(A, B)
      const a1 = await ok(c, A, 'owners', 'approve', `releases/${resolveFile}`, '--with', A.paper, '--node', c.node.url)
      expect([b1.touches, a1.touches]).toEqual([1, 1])
      // A new change for version 2: A approves it, and its approval counts after the resolve (L2).
      const x2 = newFile(await ok(c, A, 'owners', 'propose', '--add', C.id, '--threshold', '2', '--node', c.node.url))
      pull(C, A)
      await ok(c, C, 'owners', 'join', `releases/${x2}`)
      pull(A, C)
      const a2 = await ok(c, A, 'owners', 'approve', `releases/${x2}`, '--with', A.paper, '--node', c.node.url)
      expect(a2.touches).toBe(1)
      pull(B, A)
      const b2 = await ok(c, B, 'owners', 'approve', `releases/${x2}`, '--with', B.paper, '--node', c.node.url)
      expect(b2.touches).toBe(1)
      pull(A, B)
      const X2 = await idOf(A, x2)
      const status = await act(c, A, 'owners', 'status', '--json')
      expect(status.code).toBe(0)
      const value = JSON.parse(status.out) as { steps: { rotation: string | null }[] }
      expect(value.steps.map((step) => step.rotation)).toEqual([null, X2])

      const { r } = await release(c, A, [B], '100\n')
      await publish(c, A, r)
      // The reader holds X, the resolve and X2: X is dropped, X2 is in force.
      const read = await readerAccepts(c, R, A, r, [
        '~ branch/checkpoint.json',
        '~ branch/logs.json',
        contactOf(A),
        contactOf(B),
      ])
      expect(read.out).toContain('Owners changed: version 1 → 2 at release 1.')
      expect(read.out).not.toContain(X)
      const N = await newReader(c, 'N', R)
      const first = await check(c, N, r)
      expect([first.code, first.changed]).toEqual([0, []])
      // The node holds X, the resolve and X2: a reader with no owners file gets them from the node alone.
      const resolveId = await idOf(A, resolveFile)
      const held = [...[...c.node.repos.values()][0]!.owners.get(c.project.branch)!.keys()]
      expect(held.toSorted()).toEqual([X, X2, resolveId].toSorted())
      const M = await newReader(c, 'M', R)
      for (const name of [x, x2, resolveFile]) rmSync(join(M.root, 'releases', name))
      const config = join(M.t.env.home, 'identity', 'config.json')
      writeFileSync(config, jsonText({ ...(JSON.parse(readFileSync(config, 'utf8')) as object), nodes: [c.node.url] }))
      const fromNode = await check(c, M, r)
      expect([fromNode.code, fromNode.changed], fromNode.err).toEqual([0, []])
      expect(fromNode.out).toContain('Owners changed: version 1 → 2 at release 1.')
    },
    SLOW,
  )
})

describe('a thief of a recovery key that A used makes a second copy of the log of A (L1)', () => {
  it(
    'a reader with a trusted copy keeps it with the warning and verifies; a reader with no copy gets what to do',
    async () => {
      const c = await ceremony(['A', 'C', 'R'], ['A'], 1)
      const [A, C, R] = ['A', 'C', 'R'].map(c.seat) as [Seat, Seat, Seat]
      const r0 = await releaseZero(c, [A], [A, R])
      // R2 has no contact: its trust file holds the first log of A. --accept keeps the newer copy in logs.json.
      const R2 = await newReader(c, 'R2', A, [(await A.identity()).log])
      const zero = await check(c, R2, r0, '--accept')
      expect(zero.code, zero.err).toBe(0)
      const { x, X } = await transfer(c, A, C, r0)
      const { r: r1 } = await release(c, C, [], '100\n')
      await publish(c, C, r1)
      await readerAccepts(c, R, C, r1, ['~ branch/checkpoint.json', '~ branch/logs.json', contactOf(A)])
      pull(R2, C)
      const two = await check(c, R2, r1, '--accept')
      expect([two.code, two.changed]).toEqual([0, ['~ branch/checkpoint.json', '~ branch/logs.json']])

      // The thief writes entry 1 again with the recovery key of A: it anchors a rival Y in place of X.
      const y = await rival(A, x, (change) => ({
        owners: [A.id],
        threshold: 1,
        version: 2,
        chain: change.chain,
        requireSourceTree: true,
      }))
      await anchorByHand(A, [y.name], (await A.identity()).log.slice(0, 1))
      const head = (await A.identity()).state.head
      for (const reader of [R, R2]) {
        pullFiles(reader, A, y.name)
        const kept = await check(c, reader, r1)
        expect([kept.code, kept.changed, kept.touches]).toEqual([0, [], 0])
        const shown = reader === R ? 'A' : A.id
        expect(kept.err).toContain(`You hold a copy of the key log of ${shown} (2 entries, head ${head}).`)
        expect(kept.err).toContain(
          `Another copy from releases/${y.name} differs from entry 1. You keep your copy; you need not do anything.`,
        )
        expect(kept.out).toContain('Owners changed: version 1 → 2 at release 1.')
        const status = await act(c, reader, 'owners', 'status', '--json')
        expect(status.code).toBe(0)
        expect((JSON.parse(status.out) as { steps: { rotation: string | null }[] }).steps.at(-1)!.rotation).toBe(X)
      }

      // The next release: --accept keeps the trusted copy of A; it never takes the copy of the thief.
      const { r: r2 } = await release(c, C, [], '110\n')
      pullFiles(R, C, basename(r2.package), basename(r2.proof))
      const next = await check(c, R, r2, '--accept')
      expect(next.code, next.err).toBe(0)
      // logs.json keeps the same logs: the text does not change.
      expect(next.changed).toEqual(['~ branch/checkpoint.json'])
      expect(next.err).toContain(`Another copy from releases/${y.name} differs from entry 1.`)

      // A new reader with no copy of the log of A gets both copies from the folder: no log of A, and the text.
      const N = await newReader(c, 'N', R)
      const lost = await check(c, N, r1)
      expect([lost.code, lost.changed]).toEqual([3, []])
      expect(lost.err).toContain(`You got two copies of the key log of ${A.id} that differ from entry 1:`)
      expect(lost.err).toContain(
        'Remove the owners file that does not belong (xpscapes doctor lists it), or ask the person for the head ' +
          'of their log on a channel that you trust and add it: xpscapes contact add ' +
          `${A.id} --node <address> --name <name>.`,
      )
      // The forked text replaces the need line of A (rule L1).
      expect(lost.err).not.toContain(`Need the key log of ${A.id}`)
      expect(lost.err).not.toContain('verified')
      // The folder holds X: the tool must not say that this computer does not hold the change.
      expect(lost.err).not.toContain('this computer does not hold that change')
      expect(lost.err).toContain(
        'This computer holds a change of owners to version 2, but it cannot count its approvals yet.',
      )
    },
    SLOW,
  )
})

describe('a release under the policy before, after the cut', () => {
  it(
    'signed by the removed owner in an old clone, is refused at a reader that holds the change and at a new reader',
    async () => {
      const c = await ceremony(['A', 'C', 'R'], ['A'], 1)
      const [A, C, R] = ['A', 'C', 'R'].map(c.seat) as [Seat, Seat, Seat]
      const r0 = await releaseZero(c, [A], [A, R])
      // A keeps an old clone from before the change.
      const old = join(A.t.dir, 'old')
      cpSync(A.root, old, { recursive: true })
      await transfer(c, A, C, r0)
      pull(R, C)

      // In the old clone the walk has no change: A is the owner there, and the tool signs release 1.
      const oldA: Seat = { ...A, root: old }
      A.t.env.cwd = old
      const { r: lateOne } = await release(c, oldA, [], '300\n')
      A.t.env.cwd = A.root
      pull(R, oldA)
      const refusal =
        'invalid: The owners changed the ownership policy at release 1. This release is under the policy before.'
      const refused = await check(c, R, lateOne)
      expect([refused.code, refused.changed, refused.touches]).toEqual([1, [], 0])
      expect(refused.err).toContain(refusal)
      const N = await newReader(c, 'N', R)
      const first = await check(c, N, lateOne, '--accept')
      expect([first.code, first.changed]).toEqual([1, []])
      expect(first.err).toContain(refusal)
      // The node refuses it too: it holds the change.
      const { r: r1 } = await release(c, C, [], '100\n')
      await publish(c, C, r1)
      const pub = await act(
        c,
        A,
        'publish',
        at(A, lateOne).package,
        '--proof',
        at(A, lateOne).proof,
        '--node',
        c.node.url,
        '--no-git',
      )
      expect([pub.code, pub.touches]).toEqual([1, 0])
    },
    SLOW,
  )
})

describe('a reader one change behind and offline', () => {
  it(
    'gets plain needs that each end with a command, and verifies with no touch when the files arrive',
    async () => {
      const c = await ceremony(['A', 'C', 'R'], ['A'], 1)
      const [A, C, R] = ['A', 'C', 'R'].map(c.seat) as [Seat, Seat, Seat]
      const r0 = await releaseZero(c, [A], [A, R])
      const { x } = await transfer(c, A, C, r0)
      const { r: r1 } = await release(c, C, [], '100\n')
      await publish(c, C, r1)
      // Only the package and the proof reach the reader, not the owners file.
      pullFiles(R, C, basename(r1.package), basename(r1.proof))
      // The identity of the reader names the node, but the reader is offline.
      const config = join(R.t.env.home, 'identity', 'config.json')
      const value = JSON.parse(readFileSync(config, 'utf8')) as object
      writeFileSync(config, jsonText({ ...value, nodes: [c.node.url] }))
      R.t.env.fetch = async () => {
        throw Error('The network is down.')
      }
      const behind = await check(c, R, r1)
      expect([behind.code, behind.changed, behind.touches]).toEqual([3, [], 0])
      const lines = behind.err.split('\n')
      expect(lines[0]).toBe(
        `Warning: the tool cannot get the changes of owners from the node ${c.node.url}: The node at ${c.node.url} ` +
          'gives no usable answer to GET /api/v1/repos/aurora/owners?branch=branch1%3Amain: The network is down. ' +
          'Check the address and the network, then try again.',
      )
      expect(lines[1]).toBe(
        'cannot verify: The release is under version 2 of the ownership policy. This reader knows the owners only ' +
          'up to version 1. It needs the change of owners to version 2, with the key logs that approve it. The ' +
          'release says that the owners changed the ownership policy, and this computer does not hold that change.',
      )
      const needs = lines.filter((line) => line.startsWith('Need '))
      expect(needs.length).toBeGreaterThan(0)
      for (const line of needs)
        expect(line).toMatch(/(Run git pull in the Scape folder|xpscapes contact add <file>)\.$/)
      expect(needs).toContain(
        'Need the change of owners to version 2, with the key logs that approve it. Run git pull in the Scape folder.',
      )
      // Each line is plain: no line of the network error leaks a stack.
      expect(behind.err).not.toMatch(/at .*\.ts:\d+/)

      // Git brings the owners file: the reader verifies and accepts with no touch, still offline.
      pullFiles(R, C, x)
      const now = await check(c, R, r1, '--accept')
      expect([now.code, now.touches]).toEqual([0, 0])
      expect(now.changed).toEqual(['~ branch/checkpoint.json', '~ branch/logs.json', contactOf(A)].toSorted())
      expect(now.out).toContain('Owners changed: version 1 → 2 at release 1.')
      expect(now.out).toContain('Freshness: next.')
    },
    SLOW,
  )
})
