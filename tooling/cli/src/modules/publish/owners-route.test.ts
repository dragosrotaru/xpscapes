/**
 * The stand-in node and `POST /owners` (docs/packages/protocol/policy-change.md, 'Send an ownership record'): what a
 * node stores. A reader counts a second approval of
 * an owner only when it holds the change that a resolve drops, so a node holds such a change also when it is not
 * valid; and no one can fill the 64 records of a branch with records that nobody approved.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { verifyLog, type OwnerPolicy, type Signed } from '../../deps.ts'
import {
  Person,
  WORLD_BRANCH,
  WORLD_PROJECT,
  change,
  firstPolicy,
  firstStep,
  junk as junkAnchor,
  resolve,
  stepOf,
  type Rec,
} from '../../deps.testing.ts'
import { logToJson } from '../identity/_schemas/keylog.ts'
import { ownersFileToJson } from '../owners/_schemas/owners-file.ts'
import { toBase64 } from '../shared/_domain/bytes.ts'
import { startFakeNode, type FakeNode } from './testing.ts'

const P = WORLD_PROJECT
const B = WORLD_BRANCH
let node: FakeNode

beforeEach(async () => {
  node = await startFakeNode()
})
afterEach(() => node.stop())

/** The repository `aurora` of the first policy `first`, with the stored log of each person of `stored`. */
async function repository(first: OwnerPolicy, stored: Person[]) {
  node.repos.set('aurora', {
    meta: {
      name: 'aurora',
      repoFile: 'aurora.git',
      owner: first.owners[0]!,
      branch: 'main',
      project: P,
      releaseBranch: B,
      policy: first,
      createdAt: '2027-01-01T00:00:00.000Z',
    },
    releases: [],
    staged: new Map(),
    proofs: new Map(),
    scapes: new Map(),
    owners: new Map(),
  })
  for (const p of stored) {
    const result = await verifyLog(p.snap())
    if (result.status !== 'valid') throw Error(result.reason)
    node.identities.set(p.id, { state: result.state, log: logToJson(p.snap()), updatedAt: '2027-01-01T00:00:00Z' })
  }
}

async function post(record: Uint8Array, logs: Signed[][] = [], body?: unknown) {
  const answer = await fetch(`${node.url}/api/v1/repos/aurora/owners`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? ownersFileToJson({ record, logs })),
  })
  return { status: answer.status, body: (await answer.json()) as Record<string, unknown> }
}

const NOT_APPROVED =
  'No owner of the policy before the change of owners approved it with its slot in a key log that the node ' +
  'holds or that the request gives. Send the owners file after an owner approves the change.'
const NO_FIT = 'The changes of owners of this branch do not fit a trust file.'
const MiB = 1024 * 1024
/** The characters of a record in the list `changes` of `GET /owners`: its base64 text, the quotes and a comma. */
const cost = (r: Rec) => toBase64(r.bytes).length + 3

const stored = () => [...(node.repos.get('aurora')!.owners.get(B)?.keys() ?? [])].toSorted()

describe('POST /owners of the stand-in node (S9)', () => {
  it('stores a step and an approved candidate that needs only newer key logs, and answers 200 for a held record', async () => {
    const A = await Person.make('A')
    const C = await Person.make('C')
    const D = await Person.make('D')
    const first = await firstPolicy([A], 1)
    await repository(first, [A])
    const X = await change({ before: firstStep(first), owners: [A, C], threshold: 2, from: 0 })
    await A.anchor(X)
    expect(await post(X.bytes, [A.snap(), C.snap()])).toMatchObject({
      status: 201,
      body: { status: 'valid', id: X.id },
    })
    // Idempotent: a record that the node holds answers 200 before each other check.
    expect(await post(X.bytes, [])).toMatchObject({ status: 200, body: { id: X.id } })
    // A change after X (2 of 2) that no owner approved yet: a proposal travels by Git, not through a node (T1).
    const W = await change({ before: await stepOf(X), owners: [A, C, D], threshold: 1, from: 0 })
    expect(await post(W.bytes, [D.snap()])).toMatchObject({ status: 422, body: { error: NOT_APPROVED } })
    // A approves it: a candidate whose second approval needs only a newer key log of C.
    await A.anchor(W)
    expect(await post(W.bytes, [A.snap(), D.snap()])).toMatchObject({
      status: 201,
      body: { status: 'cannot-verify' },
    })
    expect(stored()).toEqual([X.id, W.id].toSorted())
  })

  it('stores none of 100 junk changes of a stranger, and stores a change that one owner approved with its slot (T1)', async () => {
    const A = await Person.make('A')
    const B2 = await Person.make('B')
    const S = await Person.make('S')
    const first = await firstPolicy([A, B2], 2)
    await repository(first, [A, B2])
    const s1 = firstStep(first)
    // The stranger proposes the project to themselves 100 times, joins each change and anchors it in their log.
    const junkChanges: Rec[] = []
    for (let i = 0; i < 100; i++) junkChanges.push(await change({ before: s1, owners: [S], threshold: 1, from: i + 1 }))
    for (let i = 0; i < 100; i += 50) await S.anchor(...junkChanges.slice(i, i + 50))
    for (const Z of junkChanges) {
      const answer = await post(Z.bytes, [S.snap()])
      expect(answer).toEqual({ status: 422, body: { error: NOT_APPROVED } })
    }
    expect(stored()).toEqual([])
    expect(node.identities.has(S.id)).toBe(false)
    const served = (await (await fetch(`${node.url}/api/v1/repos/aurora/owners?branch=${B}`)).json()) as {
      changes: string[]
    }
    expect(served.changes).toEqual([])

    // An anchor with the ID of X and a wrong slot is no approval: not stored.
    const C = await Person.make('C')
    const X = await change({ before: s1, owners: [A, B2, C], threshold: 2, from: 0 })
    const wrong = await A.fork(1, { anchors: [junkAnchor(X.id)] })
    expect(await post(X.bytes, [wrong, C.snap()])).toEqual({ status: 422, body: { error: NOT_APPROVED } })
    expect(stored()).toEqual([])
    // One counting approval of an owner: a candidate that waits for B, stored.
    await A.anchor(X)
    expect(await post(X.bytes, [A.snap(), C.snap()])).toMatchObject({
      status: 201,
      body: { status: 'cannot-verify', id: X.id },
    })
    expect(stored()).toEqual([X.id])
  }, 120_000)

  it('refuses with 422 a change that is no step, no rival and no candidate, and a resolve that no owner anchored', async () => {
    const A = await Person.make('A')
    const C = await Person.make('C')
    const D = await Person.make('D')
    const first = await firstPolicy([A], 1)
    await repository(first, [A])
    const X = await change({ before: firstStep(first), owners: [A, C], threshold: 1, from: 0 })
    await A.anchor(X)
    expect((await post(X.bytes, [A.snap(), C.snap()])).status).toBe(201)
    // A change of version 3 whose new owner D did not join: not valid, not a candidate (check 7b).
    const junk = await change({ before: await stepOf(X), owners: [A, C, D], threshold: 1, from: 0, joiners: [] })
    const refused = await post(junk.bytes, [])
    expect(refused.status).toBe(422)
    expect(refused.body.error).toBe(`The new owner ${D.id} did not join the change.`)
    // A resolve that drops it: no owner of the policy before anchored it yet.
    const R = await resolve({ before: await stepOf(X), keep: null, drop: [junk.id] })
    expect(await post(R.bytes, [])).toMatchObject({
      status: 422,
      body: { error: 'No owner of the policy before the resolve record anchored it in a key log that the node holds.' },
    })
    expect(stored()).toEqual([X.id])
    // (b) A anchors the resolve: stored. (c) The change that it drops: stored now, though it is not valid.
    await A.anchor(R)
    expect(await post(R.bytes, [A.snap()])).toMatchObject({ status: 201 })
    expect(await post(junk.bytes, [])).toMatchObject({ status: 201 })
    expect(stored()).toEqual([X.id, R.id, junk.id].toSorted())
  })

  it('stores a resolve by rule (b) only when the anchor item has the slot of the resolve', async () => {
    const A = await Person.make('A')
    const B2 = await Person.make('B')
    const C = await Person.make('C')
    const first = await firstPolicy([A, B2], 1)
    await repository(first, [A, B2])
    const X = await change({ before: firstStep(first), owners: [A, C], threshold: 1, from: 0 })
    const R = await resolve({ before: firstStep(first), keep: null, drop: [X.id] })
    // The ID of the resolve with the slot of the change: no approval of the resolve (step 4 of `checkResolve`).
    await A.anchor({ id: R.id, slot: X.slot })
    expect(await post(R.bytes, [A.snap()])).toMatchObject({
      status: 422,
      body: { error: 'No owner of the policy before the resolve record anchored it in a key log that the node holds.' },
    })
    expect(stored()).toEqual([])
    // An anchor with the slot of the resolve counts.
    await B2.anchor(R)
    expect(await post(R.bytes, [B2.snap()])).toMatchObject({ status: 201 })
    expect(stored()).toEqual([R.id])
  })

  it('serves GET /owners within its bound: it gives each record and names the key logs that it leaves out', async () => {
    await node.stop()
    const options: { ownersAnswerBytes?: number } = {}
    node = await startFakeNode(options)
    const A = await Person.make('A')
    const C = await Person.make('C')
    const D = await Person.make('D')
    const first = await firstPolicy([A], 1)
    await repository(first, [A])
    const X = await change({ before: firstStep(first), owners: [A, C, D], threshold: 1, from: 0 })
    await A.anchor(X)
    expect((await post(X.bytes, [A.snap(), C.snap(), D.snap()])).status).toBe(201)
    const get = async () =>
      (await (await fetch(`${node.url}/api/v1/repos/aurora/owners`)).json()) as {
        changes: string[]
        logs: unknown[][]
        logsLeftOut?: string[]
      }
    const full = await get()
    expect(full.logs).toHaveLength(3)
    expect(full.logsLeftOut).toBeUndefined()
    // Room for the records and one key log: the node leaves the other two out and names them, sorted.
    const one = Buffer.byteLength(JSON.stringify({ ...full, logs: [], logsLeftOut: [A.id, C.id, D.id] }))
    options.ownersAnswerBytes = one + JSON.stringify(full.logs[0]).length
    const served = await get()
    expect(served.changes).toEqual(full.changes)
    expect(served.logs).toEqual([full.logs[0]])
    expect(served.logsLeftOut).toHaveLength(2)
    expect(served.logsLeftOut).toEqual([...served.logsLeftOut!].toSorted())
    expect(Buffer.byteLength(JSON.stringify(served))).toBeLessThanOrEqual(options.ownersAnswerBytes)
    // No room for a key log: each one is left out, and each record stays.
    options.ownersAnswerBytes = one - 1
    expect(await get()).toMatchObject({ changes: full.changes, logs: [], logsLeftOut: [A.id, C.id, D.id].toSorted() })
  })

  it('answers as the real node for another branch (404), a key log that is not valid (400) and a body that is no owners file (400)', async () => {
    const A = await Person.make('A')
    const C = await Person.make('C')
    const first = await firstPolicy([A], 1)
    await repository(first, [A])
    const dev = await change({ before: firstStep(first), owners: [A, C], threshold: 1, from: 0, branch: 'dev' })
    await A.anchor(dev)
    expect((await post(dev.bytes, [A.snap()])).status).toBe(404)
    const X = await change({ before: firstStep(first), owners: [A, C], threshold: 1, from: 0 })
    await A.anchor(X)
    const broken = logToJson(C.snap()).map((entry) => ({
      ...entry,
      signatures: [entry.signatures[0]!.replace(/A/g, 'B')],
    }))
    const bad = await post(X.bytes, [], { record: toBase64(X.bytes), logs: [logToJson(A.snap()), broken] })
    expect(bad.status).toBe(400)
    expect((await post(X.bytes, [], { record: toBase64(X.bytes) })).status).toBe(400)
    // Nothing of a refused request is stored: no record, and no key log of the request.
    expect(stored()).toEqual([])
    expect(node.identities.has(C.id)).toBe(false)
    // GET /owners of another branch: 404, as the real node.
    const other = await fetch(`${node.url}/api/v1/repos/aurora/owners?branch=dev`)
    expect(other.status).toBe(404)
    const own = await fetch(`${node.url}/api/v1/repos/aurora/owners`)
    expect(await own.json()).toMatchObject({ repo: 'aurora', branch: B, changes: [], forked: [] })
  })

  it('refuses a record after which GET /owners holds more than 64 records, and answers 200 for a held one (T2)', async () => {
    const A = await Person.make('A')
    const C = await Person.make('C')
    const first = await firstPolicy([A], 1)
    await repository(first, [A])
    const s1 = firstStep(first)
    // 64 changes that no owner approved, held already (as by an older node): the limit of a trust file.
    const held = new Map<string, Uint8Array>()
    for (let i = 0; i < 64; i++) {
      const Z = await change({ before: s1, owners: [A], threshold: 1, from: i + 1, extra: { requireSourceTree: true } })
      held.set(Z.id, Z.bytes)
    }
    node.repos.get('aurora')!.owners.set(B, held)
    const X = await change({ before: s1, owners: [A, C], threshold: 1, from: 0 })
    await A.anchor(X)
    expect(await post(X.bytes, [A.snap(), C.snap()])).toEqual({ status: 422, body: { error: NO_FIT } })
    expect(stored()).toHaveLength(64)
    expect(stored()).not.toContain(X.id)
    // Nothing of the refused request is stored: the log of A stays as it was.
    expect(node.identities.get(A.id)!.state.entries).toHaveLength(1)
    // A record that the node holds answers 200 before each other check.
    const [one] = [...held.keys()]
    expect(await post(held.get(one!)!, [])).toMatchObject({ status: 200, body: { id: one } })
  })

  it('refuses a record after which GET /owners is larger than 2 MiB (T2)', async () => {
    const A = await Person.make('A')
    const first = await firstPolicy([A], 1)
    await repository(first, [A])
    const s1 = firstStep(first)
    const joiners = [await Person.make('J1'), await Person.make('J2')]
    // A junk change whose two joins hold signature texts of `size` characters: valid in form, not in content.
    const big = (from: number, size: number) => {
      const armor = '-----BEGIN SSH SIGNATURE-----\n' + 'A'.repeat(size) + '\n-----END SSH SIGNATURE-----\n'
      return change({
        before: s1,
        owners: [A, ...joiners],
        threshold: 1,
        from,
        tamper: (join) => ({ ...join, signature: armor }),
      })
    }
    const J = await big(1000, 30_000)
    const answerSize = async () =>
      Buffer.byteLength(await (await fetch(`${node.url}/api/v1/repos/aurora/owners?branch=${B}`)).text())
    // Held junk of half the size of J, until less than half of J fits (the margin holds the resolve).
    const held = new Map<string, Uint8Array>()
    node.repos.get('aurora')!.owners.set(B, held)
    for (let i = 1; ; i++) {
      const filler = await big(i, 15_000)
      if (2 * MiB - (await answerSize()) - cost(filler) < 3000) break
      held.set(filler.id, filler.bytes)
    }
    const room = 2 * MiB - (await answerSize())
    expect(room).toBeLessThan(cost(J))
    // A resolve that drops J (rule b): small, stored. Then J itself (rule c) does not fit.
    const R = await resolve({ before: s1, keep: null, drop: [J.id] })
    await A.anchor(R)
    expect(await post(R.bytes, [A.snap()])).toMatchObject({ status: 201 })
    expect(await post(J.bytes, [])).toEqual({ status: 422, body: { error: NO_FIT } })
    expect(stored()).not.toContain(J.id)
    expect(await answerSize()).toBeLessThanOrEqual(2 * MiB)
    expect(await post(R.bytes, [])).toMatchObject({ status: 200 })
  }, 120_000)

  it('stores at most 64 records for one owner with one key log entry: 4 resolves and the 60 changes that they drop (limit)', async () => {
    const A = await Person.make('A')
    const first = await firstPolicy([A], 1)
    await repository(first, [A])
    const s1 = firstStep(first)
    const junkChanges: Rec[] = []
    for (let i = 0; i < 64; i++)
      junkChanges.push(
        await change({ before: s1, owners: [A], threshold: 1, from: i + 1, extra: { requireSourceTree: true } }),
      )
    const resolves: Rec[] = []
    for (let i = 0; i < 4; i++)
      resolves.push(
        await resolve({ before: s1, keep: null, drop: junkChanges.slice(16 * i, 16 * i + 16).map((r) => r.id) }),
      )
    // One entry of A anchors the 4 resolves (rule b; no rule L2 for a resolve), and rule (c) takes what they drop.
    await A.anchor(...resolves)
    for (const R of resolves) expect((await post(R.bytes, [A.snap()])).status).toBe(201)
    const answers = []
    for (const J of junkChanges) answers.push((await post(J.bytes, [])).status)
    expect(answers.filter((status) => status === 201)).toHaveLength(60)
    expect(stored()).toHaveLength(64)
  }, 120_000)

  it('a removed owner cannot fill the branch with resolves of an older step (rule b) and the junk that they drop (rule c)', async () => {
    const A = await Person.make('A')
    const B2 = await Person.make('B')
    const C = await Person.make('C')
    const first = await firstPolicy([A, B2], 1)
    await repository(first, [A, B2])
    const s1 = firstStep(first)
    // A gives the project to {A, C}: B is no owner after X.
    const X = await change({ before: s1, owners: [A, C], threshold: 1, from: 0 })
    await A.anchor(X)
    expect((await post(X.bytes, [A.snap(), C.snap()])).status).toBe(201)
    const S = await Person.make('S')
    const junkChanges: Rec[] = []
    for (let i = 0; i < 64; i++) junkChanges.push(await change({ before: s1, owners: [S], threshold: 1, from: i + 1 }))
    const resolves: Rec[] = []
    for (let i = 0; i < 4; i++)
      resolves.push(
        await resolve({ before: s1, keep: null, drop: junkChanges.slice(16 * i, 16 * i + 16).map((r) => r.id) }),
      )
    await B2.anchor(...resolves)
    for (const R of resolves) await post(R.bytes, [B2.snap()])
    for (const J of junkChanges) await post(J.bytes, [])
    // The branch is full: the next change of the current owners does not fit.
    const D = await Person.make('D')
    const W = await change({ before: await stepOf(X), owners: [A, C, D], threshold: 1, from: 0 })
    await A.anchor(W)
    expect(stored()).toEqual([X.id])
    expect((await post(W.bytes, [A.snap(), D.snap()])).status).toBe(201)
    // A resolve of the older step that a current owner anchored is stored: A and C can undo X.
    const U = await resolve({ before: s1, keep: null, drop: [X.id] })
    await A.anchor(U)
    expect((await post(U.bytes, [A.snap()])).status).toBe(201)
  }, 120_000)
})
