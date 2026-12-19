import { describe, expect, it } from 'vitest'
import { encodeRelease, RELEASE_NAMESPACE, type OwnerPolicy, type Release } from '@xpscapes/protocol/release'
import { recordId } from '@xpscapes/protocol/record'
import {
  BRANCH,
  change,
  firstPolicy,
  firstStep,
  Person,
  PROJECT,
  relId,
  removedRival,
  resolve,
  stmt,
  transfer,
  type Rec,
} from '@xpscapes/protocol/rotation/testing'
import type { Checkpoint } from '@xpscapes/protocol/rotation'
import { pack } from './package.ts'
import {
  MAX_CHANGE_TEXT,
  MAX_OFFERED_CHANGES,
  mergeTrust,
  openRelease,
  readTrust,
  trustFromJson,
  trustToJson,
  type OfferedChange,
} from './proof.ts'

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const offer = (...records: (Rec | Uint8Array)[]): OfferedChange[] =>
  records.map((r) => ({ record: b64(r instanceof Uint8Array ? r : r.bytes), source: 'node' }))

/** A trust file of persons of `rotation.testing`. */
const trustOf = (o: {
  policy: OwnerPolicy
  persons: Person[]
  changes?: Rec[]
  follow?: string[]
  checkpoint?: Checkpoint
}) =>
  trustToJson({
    project: PROJECT,
    branch: BRANCH,
    policy: o.policy,
    logs: o.persons.map((p) => p.snap()),
    changes: (o.changes ?? []).map((r) => r.bytes),
    follow: o.follow ?? [],
    root: null,
    heads: [],
    ...(o.checkpoint ? { checkpoint: o.checkpoint } : {}),
  })

describe('offered changes of owners (mergeTrust and readTrust)', () => {
  it('adds a change that a node offers, and the walk then follows it', async () => {
    const { A, C, first, X } = await transfer()
    await A.anchor(X)
    const trust = trustOf({ policy: first, persons: [A, C] })
    expect((await readTrust(trust)).walk).toMatchObject({ status: 'valid', steps: [{ rotation: null }] })
    const reading = await readTrust(trust, { offered: { changes: offer(X) } })
    expect(reading).toMatchObject({ changesAdded: 1, changesIgnored: 0 })
    expect(reading.walk).toMatchObject({ status: 'valid', steps: [{ rotation: null }, { rotation: X.id }] })
    expect(reading.changes.map((c) => c.id)).toEqual([X.id])
    expect(reading.trust).toBe(trustOf({ policy: first, persons: [A, C], changes: [X] }))
    const merged = await mergeTrust(trust, { changes: offer(X) })
    expect(merged).toEqual({ trust: reading.trust, forked: [], changesAdded: 1, changesIgnored: 0, logsIgnored: 0 })
    // A record needs no trust: the walk checks it against the trusted logs. Without the anchor of A it waits.
    const B = await Person.make('B')
    const noAnchor = await change({ before: firstStep(first), owners: [B], threshold: 1, from: 13 })
    const waiting = await readTrust(trust, { offered: { changes: offer(noAnchor) } })
    expect(waiting.walk).toMatchObject({ status: 'valid', steps: [{ rotation: null }] })
    expect(waiting.walk.status === 'valid' && waiting.walk.candidates.map((c) => c.id)).toEqual([noAnchor.id])
  })

  it('makes a conflict with an offered rival', async () => {
    const r = await removedRival()
    const persons = [r.A, r.B, r.C, r.D]
    const trust = trustOf({ policy: r.first, persons, changes: [r.X] })
    expect((await readTrust(trust)).walk.status).toBe('valid')
    const reading = await readTrust(trust, { offered: { changes: offer(r.Y) } })
    expect(reading.walk).toMatchObject({ status: 'conflict', version: 2, ids: [r.X.id, r.Y.id].toSorted() })
    expect(reading.rivals.map((v) => v.id).toSorted()).toEqual([r.X.id, r.Y.id].toSorted())
  })

  it('ignores junk, another project, another branch and a copy, and gives the counts', async () => {
    const { A, C, first, s1, X } = await transfer()
    await A.anchor(X)
    const trust = trustOf({ policy: first, persons: [A, C], changes: [X] })
    const otherProject = await resolve({ before: s1, keep: null, drop: [stmt('a')], project: 'project1:other' })
    const otherBranch = await resolve({ before: s1, keep: null, drop: [stmt('a')], branch: 'dev' })
    const fresh = await resolve({ before: s1, keep: null, drop: [stmt('a')] })
    const changes = [
      ...offer(otherProject, otherBranch, X, fresh, fresh, new Uint8Array([1, 2, 3])),
      { record: 'not base64!', source: 'node' },
      { record: b64(fresh.bytes) + '=', source: 'node' },
      { record: b64(fresh.bytes), source: 7 },
      null,
      'text',
    ] as unknown as OfferedChange[]
    const merged = await mergeTrust(trust, { changes })
    expect(merged).toMatchObject({ changesAdded: 1, changesIgnored: changes.length - 1 })
    expect((await trustFromJson(merged.trust)).changes.map((bytes) => b64(bytes))).toEqual(
      [X, fresh].map((r) => b64(r.bytes)),
    )
    // The order of the offered list does not change the answer.
    expect(await mergeTrust(trust, { changes: changes.toReversed() })).toEqual(merged)
  })

  it('checks the limits: 256 offered records and the size of one before any work; offered records over 64 are ignored', async () => {
    const { A, C, first, s1 } = await transfer()
    const trust = trustOf({ policy: first, persons: [A, C] })
    const junk = { record: 'AAAA', source: 'node' }
    expect(await mergeTrust(trust, { changes: Array.from({ length: MAX_OFFERED_CHANGES }, () => junk) })).toMatchObject(
      {
        changesAdded: 0,
        changesIgnored: MAX_OFFERED_CHANGES,
      },
    )
    await expect(
      mergeTrust(trust, { changes: Array.from({ length: MAX_OFFERED_CHANGES + 1 }, () => junk) }),
    ).rejects.toThrow(/^The list of offered changes of owners holds more than 256 records\.$/)
    // The size of one record: the text of a record of 65 536 bytes, then one more character.
    expect(
      await mergeTrust(trust, { changes: [{ record: 'A'.repeat(MAX_CHANGE_TEXT), source: 'node' }] }),
    ).toMatchObject({
      changesIgnored: 1,
    })
    await expect(
      mergeTrust(trust, { changes: [junk, { record: 'A'.repeat(MAX_CHANGE_TEXT + 1), source: 'node' }] }),
    ).rejects.toThrow(/^An offered change of owners is larger than 87384 characters\.$/)
    // 64 records of this branch after the filter, then 65. Junk and copies do not count.
    const resolves = []
    for (let i = 0; i < 65; i++) resolves.push(await resolve({ before: s1, keep: null, drop: [stmt('drop ' + i)] }))
    const sixtyFour = [...offer(...resolves.slice(0, 64)), ...offer(...resolves.slice(0, 64)), junk]
    expect(await mergeTrust(trust, { changes: sixtyFour })).toMatchObject({ changesAdded: 64, changesIgnored: 65 })
    // 65 records of this branch: the trust takes 64 by the order of their IDs, and ignores the last one.
    const all = await readTrust(trust, { offered: { changes: [...offer(...resolves), junk] } })
    expect(all).toMatchObject({ changesAdded: 64, changesIgnored: 2 })
    const byId = resolves.map((r) => r.id).toSorted()
    expect(all.walk.status).toBe('valid')
    expect(JSON.parse(all.trust).changes).toHaveLength(64)
    const last = resolves.find((r) => r.id === byId[64])!
    expect((JSON.parse(all.trust) as { changes: string[] }).changes).not.toContain(b64(last.bytes))
    // A trust that holds one record already takes 63 more.
    const one = trustOf({ policy: first, persons: [A, C], changes: [resolves[64]!] })
    expect(await mergeTrust(one, { changes: offer(...resolves.slice(0, 64)) })).toMatchObject({
      changesAdded: 63,
      changesIgnored: 1,
    })
    expect(await mergeTrust(one, { changes: offer(...resolves.slice(0, 63)) })).toMatchObject({ changesAdded: 63 })
    // The old form, a list of logs, is no object of offers. A field that is not a list has its own text.
    await expect(mergeTrust(trust, [] as never)).rejects.toThrow('The offered logs and changes are not an object.')
    await expect(mergeTrust(trust, { changes: {} as never })).rejects.toThrow(
      /^The offered changes of owners are not a list\.$/,
    )
    await expect(mergeTrust(trust, { logs: 'logs' as never })).rejects.toThrow(
      /^The offered key logs are not a list\.$/,
    )
  })
})

describe('a checkpoint past the next cut (row 7) in readTrust', () => {
  it('gives the field stale when a pick with follow leaves the checkpoint past the cut', async () => {
    const r = await removedRival()
    const persons = [r.A, r.B, r.C, r.D]
    // The reader accepted release 20 under the first policy: it held no change then. The cut of X and Y is at 13.
    const checkpoint = { id: stmt('release 20'), sequence: 20, rotation: null, segment: null }
    const stop = trustOf({ policy: r.first, persons, changes: [r.X, r.Y], checkpoint })
    expect(await readTrust(stop)).toMatchObject({ walk: { status: 'conflict' }, stale: null })
    const picked = trustOf({ policy: r.first, persons, changes: [r.X, r.Y], follow: [r.X.id], checkpoint })
    const reading = await readTrust(picked)
    const reason =
      'This reader accepted release 20 under the policy before, but the owners changed the policy at release 13. ' +
      `That release is not valid. Run xpscapes verify --reset to go back to release ${relId(12)}.`
    expect(reading.walk.status).toBe('valid')
    expect(reading.stale).toEqual({ reason, reset: { id: relId(12), sequence: 12, rotation: null, segment: null } })
    // Each release check gives the same text (row 7).
    const book = await pack(new Map([['book.txt', new TextEncoder().encode('A letter.')]]))
    const signers = [{ person: r.A.id, keylog: await r.A.head() }]
    const release: Release = {
      v: 1,
      kind: 'release',
      project: PROJECT,
      branch: BRANCH,
      commit: { algorithm: 'sha1', id: 'b'.repeat(40) },
      manifest: book.id,
      previous: checkpoint.id,
      sequence: 21,
      policy: r.first.id,
      signers,
    }
    const bytes = encodeRelease(release)
    const device = r.A.devices[0]!
    const proof = JSON.stringify({
      bytes: b64(bytes),
      signatures: [{ person: r.A.id, key: device.publicKey, signature: await device.sign(bytes, RELEASE_NAMESPACE) }],
    })
    await expect(openRelease(book.data, proof, picked)).rejects.toThrow(`invalid — ${reason}`)
    // A checkpoint before the cut is not stale.
    const before = trustOf({
      policy: r.first,
      persons,
      changes: [r.X, r.Y],
      follow: [r.X.id],
      checkpoint: { id: stmt('release 12'), sequence: 12, rotation: null, segment: null },
    })
    expect((await readTrust(before)).stale).toBeNull()
    expect(await recordId('stmt1', bytes)).toMatch(/^stmt1:/)
  })

  it('gives a reset to no checkpoint when the cut starts at release 0', async () => {
    const A = await Person.make('A')
    const C = await Person.make('C')
    const first = await firstPolicy([A], 1)
    const X = await change({ before: firstStep(first), owners: [C], threshold: 1, from: 0 })
    await A.anchor(X)
    const trust = trustOf({
      policy: first,
      persons: [A, C],
      changes: [X],
      checkpoint: { id: stmt('release 0'), sequence: 0, rotation: null, segment: null },
    })
    expect((await readTrust(trust)).stale).toMatchObject({ reset: null })
    expect((await readTrust(trust)).stale!.reason).toMatch(/Run xpscapes verify --reset to go back to release none\.$/)
  })
})

/** The message of the error of `promise`. It must not hold the word of the file. */
async function fail(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e as Error,
  )
  expect(error).toBeInstanceOf(Error)
  expect(error!.message).not.toContain('hunter2')
  return error!.message
}

describe('plain texts for a file that is not JSON or not base64', () => {
  it('never shows a part of the file', async () => {
    const { A, C, first } = await transfer()
    const trust = trustOf({ policy: first, persons: [A, C] })
    const book = await pack(new Map([['book.txt', new TextEncoder().encode('A letter.')]]))
    const secret = '{"project": hunter2-secret-word'
    expect(await fail(trustFromJson(secret))).toBe('The trust file is not valid JSON.')
    expect(await fail(readTrust(secret))).toBe('The trust file is not valid JSON.')
    const empty = JSON.stringify({ bytes: 'AAAA', signatures: [] })
    expect(await fail(openRelease(book.data, empty, secret))).toBe('The trust file is not valid JSON.')
    expect(await fail(openRelease(book.data, secret, trust))).toBe('The proof file is not valid JSON.')
    expect(await fail(mergeTrust(secret, {}))).toBe('The trust file is not valid JSON.')
    // Base64 that `atob` refuses: the text names the list, not the bytes.
    const object = JSON.parse(trust) as { logs: { bytes: string; signatures: string[] }[][] }
    object.logs[0]![0]!.bytes = 'hunter2-secret-word!'
    expect(await fail(trustFromJson(JSON.stringify(object)))).toBe(
      'The list logs of the trust file holds a key log that is not base64.',
    )
    object.logs[0]![0]!.bytes = 'hunter2='
    expect(await fail(trustFromJson(JSON.stringify(object)))).toBe(
      'The list logs of the trust file holds a key log that is not base64.',
    )
    const proof = JSON.stringify({ bytes: 'hunter2-secret-word!', signatures: [] })
    expect(await fail(openRelease(book.data, proof, trust))).toBe('The proof file holds bytes that are not base64.')
  })
})
