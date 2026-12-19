/**
 * Offered material never stops a reader (docs/packages/protocol/policy-change.md, `mergeTrust` and `readTrust`),
 * and a rival names where it comes from (its `sources`). Only the
 * trust's own content can break a limit of a trust file: offered records and key logs are taken by priority, and
 * the rest is counted as ignored.
 */
import { describe, expect, it } from 'vitest'
import type { Signed } from '@xpscapes/protocol/keylog'
import type { OwnerPolicy } from '@xpscapes/protocol/release'
import { oneFormText } from '@xpscapes/protocol/testing'
import {
  BRANCH,
  change,
  firstPolicy,
  firstStep,
  Person,
  PROJECT,
  removedRival,
  rng,
  type Rec,
} from '@xpscapes/protocol/rotation/testing'
import {
  MAX_OFFERED,
  MAX_OFFERED_ENTRIES,
  MAX_TRUST_LOGS,
  mergeTrust,
  readTrust,
  trustFromJson,
  trustToJson,
  type OfferedChange,
  type OfferedCopy,
} from './proof.ts'

const SLOW = 240_000
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const logJson = (log: readonly Signed[]) =>
  log.map((entry) => ({ bytes: b64(entry.bytes), signatures: entry.signatures }))
const offer = (source: string, ...records: Rec[]): OfferedChange[] =>
  records.map((r) => ({ record: b64(r.bytes), source }))
const copyOf = (person: Person, source = 'node'): OfferedCopy => ({ log: logJson(person.snap()), source })

const trustOf = (policy: OwnerPolicy, persons: Person[], changes: Rec[] = []) =>
  trustToJson({
    project: PROJECT,
    branch: BRANCH,
    policy,
    logs: persons.map((p) => p.snap()),
    changes: changes.map((r) => r.bytes),
    follow: [],
    root: null,
    heads: [],
  })

/** A copy of `list` in an order of the generator: the answer must not depend on it. */
const shuffled = <T>(list: readonly T[], seed: number): T[] => rng(seed).shuffle(list)

/** The answer of a walk without the lists of needs and candidates that offered junk can add. */
const shape = (walk: Awaited<ReturnType<typeof readTrust>>['walk']) =>
  walk.status === 'valid' ? { status: walk.status, steps: walk.steps } : walk

describe('offered material never stops a reader', () => {
  it(
    'takes 200 strangers and 100 junk changes of the branch without a throw, with the right counts',
    async () => {
      const A = await Person.make('A')
      const C = await Person.make('C')
      const first = await firstPolicy([A], 1)
      const X = await change({ before: firstStep(first), owners: [A, C], threshold: 1, from: 3 })
      await A.anchor(X)
      const trust = trustOf(first, [A, C], [X])
      const strangers: Person[] = []
      for (let i = 0; i < 200; i++) strangers.push(await Person.make('S' + i))
      // Each stranger proposes the project to themselves, joins, and anchors it in their own log.
      const junk: Rec[] = []
      for (let i = 0; i < 100; i++) {
        const S = strangers[i]!
        const Z = await change({ before: firstStep(first), owners: [S], threshold: 1, from: 3 + i })
        await S.anchor(Z)
        junk.push(Z)
      }
      const alone = await readTrust(trust)
      // A call takes at most 128 copies: 200 strangers come in two calls.
      const logs = strangers.slice(0, MAX_OFFERED).map((S) => copyOf(S))
      const changes = offer('node', ...junk)
      const merged = await mergeTrust(trust, { logs, changes })
      // The trust holds 2 logs and 1 record: 62 new logs and 63 new records fit.
      expect(merged).toMatchObject({
        forked: [],
        changesAdded: 63,
        changesIgnored: 100 - 63,
        logsIgnored: MAX_OFFERED - (MAX_TRUST_LOGS - 2),
      })
      const read = await trustFromJson(merged.trust)
      expect([read.logs.length, read.changes.length]).toEqual([64, 64])
      // The second call on the merged trust: no room for a new log, and no throw.
      const rest = strangers.slice(MAX_OFFERED).map((S) => copyOf(S))
      expect(await mergeTrust(merged.trust, { logs: rest, changes })).toMatchObject({
        trust: merged.trust,
        changesAdded: 0,
        changesIgnored: 100,
        logsIgnored: 200 - MAX_OFFERED,
      })
      // readTrust gives the same counts, and the walk of the trust's own records is the walk with nothing offered.
      const reading = await readTrust(trust, { offered: { logs, changes } })
      expect(reading).toMatchObject({ changesAdded: 63, changesIgnored: 37, logsIgnored: 66, trust: merged.trust })
      expect(alone.walk.status).toBe('valid')
      expect(shape(reading.walk)).toEqual(shape(alone.walk))
      expect(reading.changes.map((c) => c.id)).toEqual([X.id])
      // The order of the offered lists does not change the answer.
      for (const seed of [1, 2, 3]) {
        const again = await mergeTrust(trust, { logs: shuffled(logs, seed), changes: shuffled(changes, seed + 7) })
        expect(again).toEqual(merged)
      }
      // A limit before work stays a plain refusal: the caller chose that input.
      const more = [...logs, copyOf(strangers[150]!)]
      await expect(mergeTrust(trust, { logs: more })).rejects.toThrow(
        /^The list of offered key logs holds more than 128 copies\.$/,
      )
    },
    SLOW,
  )

  it(
    'takes an anchored offered change and the log of its new owner before junk when the limit is near',
    async () => {
      const A = await Person.make('A')
      const C = await Person.make('C')
      const first = await firstPolicy([A], 1)
      const s1 = firstStep(first)
      const half = 'stmt1:8'
      // A change of A to C whose ID is in the upper half: junk with lower IDs can fill the limit before it.
      let Z: Rec | undefined
      for (let from = 1; !Z || Z.id < half; from++) Z = await change({ before: s1, owners: [A, C], threshold: 1, from })
      const trust = trustOf(first, [A])
      // Junk: changes of the branch that no owner approved (A is an owner already, so no join is needed).
      const junk: Rec[] = []
      for (let i = 0; junk.filter((r) => r.id < Z.id).length < 64 && junk.length < 255; i++)
        junk.push(
          await change({ before: s1, owners: [A], threshold: 1, from: 100 + i, extra: { requireSourceTree: true } }),
        )
      expect(junk.filter((r) => r.id < Z.id).length).toBe(64)
      const strangers: Person[] = []
      for (let i = 0; i < 100; i++) strangers.push(await Person.make('S' + i))
      const changes = [...offer('node', ...junk), ...offer('node', Z)]
      const before = A.snap()
      await A.anchor(Z)
      const logs = [...strangers.map((S) => copyOf(S)), copyOf(A), copyOf(C)]
      // Without the anchor of A, Z sorts after 64 junk records: it is ignored.
      const unanchored = await readTrust(trust, {
        offered: { logs: [...strangers.map((S) => copyOf(S)), { log: logJson(before), source: 'node' }], changes },
      })
      expect(JSON.parse(unanchored.trust).changes).not.toContain(b64(Z.bytes))
      expect(unanchored.changesAdded).toBe(64)
      // With the newer log of A, the anchor puts Z first, and the log of its new owner C before the strangers.
      const reading = await readTrust(trust, { offered: { logs, changes } })
      expect(reading.changesAdded).toBe(64)
      expect(reading.changesIgnored).toBe(junk.length + 1 - 64)
      expect(reading.walk.status === 'valid' && reading.walk.steps.map((s) => s.rotation)).toEqual([null, Z.id])
      const held = await trustFromJson(reading.trust)
      expect(held.keylogs.has(C.id)).toBe(true)
      expect(held.keylogs.get(A.id)!.head).toBe(await A.head())
      expect(held.logs).toHaveLength(64)
      expect(reading.logsIgnored).toBe(102 - 64)
      for (const seed of [4, 5])
        expect(
          (await readTrust(trust, { offered: { logs: shuffled(logs, seed), changes: shuffled(changes, seed) } })).trust,
        ).toBe(reading.trust)
    },
    SLOW,
  )

  it('leaves out an offered record that makes the text larger than 2 MiB, and keeps the trust whole', async () => {
    const A = await Person.make('A')
    const first = await firstPolicy([A], 1)
    const s1 = firstStep(first)
    // Large junk: each join holds a signature text in the one form of about 30 000 characters (the limit is 32 768).
    const armor = oneFormText(30_000)
    const joiners = [await Person.make('J1'), await Person.make('J2')]
    const big: Rec[] = []
    for (let i = 0; i < 30; i++)
      big.push(
        await change({
          before: s1,
          owners: [A, ...joiners],
          threshold: 1,
          from: i + 1,
          tamper: (join) => ({ ...join, signature: armor }),
        }),
      )
    const trust = trustOf(first, [A])
    const merged = await mergeTrust(trust, { changes: offer('node', ...big) })
    expect(merged.trust.length).toBeLessThanOrEqual(2 * 1024 * 1024)
    expect(merged.changesAdded).toBeGreaterThan(0)
    expect(merged.changesAdded + merged.changesIgnored).toBe(30)
    expect(merged.changesIgnored).toBeGreaterThan(0)
  })
})

describe('a rival names where it comes from (its sources)', () => {
  it('gives trust for a record of the trust, and the source of each offered copy, sorted and distinct', async () => {
    const r = await removedRival()
    const persons = [r.A, r.B, r.C, r.D]
    const trust = trustOf(r.first, persons, [r.X])
    const sourcesOf = async (changes: OfferedChange[]) => {
      const reading = await readTrust(trust, { offered: { changes } })
      expect(reading.walk.status).toBe('conflict')
      return Object.fromEntries(reading.rivals.map((v) => [v.id, v.sources]))
    }
    expect(await sourcesOf(offer('node b', r.Y))).toEqual({ [r.X.id]: ['trust'], [r.Y.id]: ['node b'] })
    expect(await sourcesOf([...offer('node b', r.Y), ...offer('node a', r.Y), ...offer('node b', r.Y)])).toEqual({
      [r.X.id]: ['trust'],
      [r.Y.id]: ['node a', 'node b'],
    })
    // A node that offers a record of the trust again is named beside it.
    expect(await sourcesOf([...offer('node a', r.Y), ...offer('node c', r.X)])).toEqual({
      [r.X.id]: ['node c', 'trust'],
      [r.Y.id]: ['node a'],
    })
    // With nothing offered, each view is of the trust.
    const both = await readTrust(trustOf(r.first, persons, [r.X, r.Y]))
    expect(both.rivals.map((v) => v.sources)).toEqual([['trust'], ['trust']])
  })
})

describe('the work on offered key logs has a bound, and a source is clean', () => {
  it(
    'checks at most MAX_OFFERED_ENTRIES entries, in an order that does not depend on the input',
    async () => {
      const A = await Person.make('A')
      const policy = await firstPolicy([A], 1)
      const trust = trustOf(policy, [A])
      // Strangers with long logs: more entries together than the bound.
      const strangers: Person[] = []
      for (let i = 0; i < 24; i++) {
        const person = await Person.make('S' + i)
        for (let n = 0; n < 99; n++) await person.append()
        strangers.push(person)
      }
      const copies = strangers.map((person, i) => copyOf(person, 'node ' + i))
      const entries = strangers.reduce((sum, person) => sum + person.snap().length, 0)
      expect(entries).toBeGreaterThan(MAX_OFFERED_ENTRIES)
      const started = performance.now()
      const first = await mergeTrust(trust, { logs: copies })
      // The bound holds for the work, not for the wall clock of a shared computer: the count is the proof.
      expect(performance.now() - started).toBeLessThan(120_000)
      expect(first.logsIgnored).toBeGreaterThan(0)
      const taken = (await trustFromJson(first.trust)).logs.length - 1
      expect(taken * 100).toBeLessThanOrEqual(MAX_OFFERED_ENTRIES)
      expect(taken + first.logsIgnored).toBe(strangers.length)
      // The trust's own log stays, and the answer is the same for another order of the copies.
      expect((await trustFromJson(first.trust)).keylogs.has(A.id)).toBe(true)
      const again = await mergeTrust(trust, { logs: copies.toReversed() })
      expect(again.trust).toBe(first.trust)
      expect(again.logsIgnored).toBe(first.logsIgnored)
    },
    SLOW,
  )

  it('gives a source with no control character and a bounded length', async () => {
    const r = await removedRival()
    const trust = trustOf(r.first, [r.A, r.B, r.C, r.D], [r.X])
    const dirty = 'node\u001b[2J\u202e' + 'x'.repeat(10_000)
    const reading = await readTrust(trust, { offered: { changes: offer(dirty, r.Y) } })
    expect(reading.walk.status).toBe('conflict')
    const sources = reading.rivals.find((view) => view.id === r.Y.id)!.sources
    expect(sources).toHaveLength(1)
    expect(sources[0]!.length).toBeLessThanOrEqual(301)
    expect([...sources[0]!].every((c) => c.charCodeAt(0) > 31 && c !== '\u202e')).toBe(true)
    expect(sources[0]!.startsWith('node?[2J?')).toBe(true)
  })
})
