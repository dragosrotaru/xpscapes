/**
 * Junk cannot push a real offered change out of a trust (docs/packages/protocol/policy-change.md, `mergeTrust`, step 3
 * 'Priority'). A stranger can anchor junk in their own log and can write junk resolves that name junk: neither one
 * makes junk count before a change that an owner on the path anchored.
 */
import { describe, expect, it } from 'vitest'
import type { Signed } from '@xpscapes/protocol/keylog'
import type { OwnerPolicy } from '@xpscapes/protocol/release'
import {
  BRANCH,
  junk as junkAnchor,
  change,
  firstPolicy,
  firstStep,
  Person,
  PROJECT,
  resolve,
  rng,
  stmt,
  type Rec,
} from '@xpscapes/protocol/rotation/testing'
import { mergeTrust, readTrust, trustToJson, type OfferedChange, type OfferedCopy } from './proof.ts'

const SLOW = 240_000
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const logJson = (log: readonly Signed[]) =>
  log.map((entry) => ({ bytes: b64(entry.bytes), signatures: entry.signatures }))
const offer = (source: string, ...records: Rec[]): OfferedChange[] =>
  records.map((r) => ({ record: b64(r.bytes), source }))
const copyOf = (person: Person, source = 'node'): OfferedCopy => ({ log: logJson(person.snap()), source })
const trustOf = (policy: OwnerPolicy, persons: Person[]) =>
  trustToJson({
    project: PROJECT,
    branch: BRANCH,
    policy,
    logs: persons.map((p) => p.snap()),
    changes: [],
    follow: [],
    root: null,
    heads: [],
  })

/** A world: A (1 of 1) anchors Z (to {A, C}); 64 junk changes have lower IDs than Z. */
async function world() {
  const A = await Person.make('A')
  const C = await Person.make('C')
  const first = await firstPolicy([A], 1)
  const s1 = firstStep(first)
  let Z: Rec | undefined
  for (let from = 1; !Z || Z.id < 'stmt1:c'; from++)
    Z = await change({ before: s1, owners: [A, C], threshold: 1, from })
  const junk: Rec[] = []
  for (let i = 0; junk.length < 64; i++) {
    const r = await change({ before: s1, owners: [A], threshold: 1, from: 100 + i, extra: { requireSourceTree: true } })
    if (r.id < Z.id) junk.push(r)
  }
  await A.anchor(Z)
  return { A, C, first, s1, Z, junk }
}

describe('junk cannot crowd out an anchored offered change (the priority of mergeTrust)', () => {
  it(
    'takes Z when a stranger anchors 64 junk changes in their own log',
    async () => {
      const { A, C, first, Z, junk } = await world()
      const S = await Person.make('S')
      await S.anchor(...junk)
      const reading = await readTrust(trustOf(first, [A]), {
        offered: { logs: [copyOf(S), copyOf(A), copyOf(C)], changes: offer('node', Z, ...junk) },
      })
      expect(reading.walk.status === 'valid' && reading.walk.steps.map((s) => s.rotation)).toEqual([null, Z.id])
    },
    SLOW,
  )

  it(
    'takes Z when junk resolves of a stranger name 64 junk changes',
    async () => {
      const { A, C, first, s1, Z, junk } = await world()
      const resolves: Rec[] = []
      for (let i = 0; i < 4; i++)
        resolves.push(await resolve({ before: s1, keep: null, drop: junk.slice(16 * i, 16 * i + 16).map((r) => r.id) }))
      const reading = await readTrust(trustOf(first, [A]), {
        offered: { logs: [copyOf(A), copyOf(C)], changes: offer('node', Z, ...junk, ...resolves) },
      })
      expect(reading.walk.status === 'valid' && reading.walk.steps.map((s) => s.rotation)).toEqual([null, Z.id])
    },
    SLOW,
  )

  it(
    'gives one answer for 200 orders of copies, forks and continuations of trusted logs with 120 strangers',
    async () => {
      const A = await Person.make('A')
      const B = await Person.make('B')
      const C = await Person.make('C')
      const D = await Person.make('D')
      const first = await firstPolicy([A, B], 1)
      const s1 = firstStep(first)
      // B's trusted log has 2 entries: an offered entry 1 that differs is a fork of it.
      await B.append()
      const trust = trustOf(first, [A, B])
      const same = copyOf(A, 'node same')
      const Z = await change({ before: s1, owners: [A, C], threshold: 1, from: 5 })
      await A.anchor(Z)
      const forkB = { log: logJson(await B.fork(1, { anchors: [junkAnchor(stmt('b'))] })), source: 'node fork' }
      const d1 = { log: logJson(await D.fork(1, { anchors: [junkAnchor(stmt('d1'))] })), source: 'node d1' }
      const d2 = { log: logJson(await D.fork(1, { anchors: [junkAnchor(stmt('d2'))] })), source: 'node d2' }
      const strangers: OfferedCopy[] = []
      for (let i = 0; i < 120; i++) strangers.push(copyOf(await Person.make('S' + i), 'stranger ' + i))
      const junkRecords: Rec[] = []
      for (let i = 0; i < 30; i++)
        junkRecords.push(
          await change({ before: s1, owners: [A], threshold: 1, from: 100 + i, extra: { requireSourceTree: true } }),
        )
      const junkResolve = await resolve({ before: s1, keep: null, drop: junkRecords.slice(0, 16).map((r) => r.id) })
      const logs = [same, copyOf(A, 'node a'), copyOf(A, 'node b'), forkB, d1, d2, copyOf(C), ...strangers]
      const changes = offer('node', Z, junkResolve, ...junkRecords)
      const once = await mergeTrust(trust, { logs, changes })
      const reading = await readTrust(once.trust)
      expect(reading.walk.status === 'valid' && reading.walk.steps.map((s) => s.rotation)).toEqual([null, Z.id])
      expect(once.forked.map((f) => [f.person, f.kept]).toSorted()).toEqual(
        [
          [B.id, true],
          [D.id, false],
        ].toSorted(),
      )
      const r = rng(77)
      for (let i = 0; i < 200; i++)
        expect(await mergeTrust(trust, { logs: r.shuffle(logs), changes: r.shuffle(changes) })).toEqual(once)
    },
    SLOW,
  )
})
