import { describe, expect, it } from 'vitest'
import {
  BRANCH,
  change,
  firstPolicy,
  firstStep,
  Person,
  PROJECT,
  stmt,
  type Rec,
} from '@xpscapes/protocol/rotation/testing'
import type { OwnerPolicy } from '@xpscapes/protocol/release'
import { readTrust, trustFromJson, trustToJson } from './proof.ts'

/**
 * The view of the changes of owners that a page shows (`readTrust`): each change gives the scope chains that it
 * carries and the head signers of its next policy, from the checked record. A record of another chain of the same
 * branch is not in the view.
 */

const SLOW = { timeout: 120_000 }

const trustOf = (policy: OwnerPolicy, persons: Person[], changes: Rec[]) =>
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

describe('the view of a change of owners', SLOW, () => {
  it('keeps the head signers of the first policy in the trust file', async () => {
    const [A, H] = [await Person.make('A'), await Person.make('H')]
    const first = await firstPolicy([A], 1, { headSigners: { owners: [H.id], threshold: 1 } })
    const text = trustOf(first, [A, H], [])
    expect(JSON.parse(text).policy.headSigners).toEqual({ owners: [H.id], threshold: 1 })
    expect((await trustFromJson(text)).policy).toEqual(first)
    expect((await readTrust(text)).policy).toEqual(first)
  })

  it('shows the head signers of a change that changes only them', async () => {
    const [A, H] = [await Person.make('A'), await Person.make('H')]
    const first = await firstPolicy([A], 1)
    const X = await change({
      before: firstStep(first),
      owners: [A],
      threshold: 1,
      from: 3,
      extra: { headSigners: { owners: [H.id], threshold: 1 } },
    })
    await A.anchor(X)
    const reading = await readTrust(trustOf(first, [A, H], [X]))
    expect(reading.walk.status).toBe('valid')
    expect(reading.changes).toHaveLength(1)
    const view = reading.changes[0]!
    expect(view).toMatchObject({ id: X.id, owners: [A.id], threshold: 1, approvedBy: [A.id], carryDelegations: [] })
    expect(view.headSigners).toEqual({ owners: [H.id], threshold: 1 })
  })

  it('shows each scope chain that a change carries, and no head signers when the next policy names none', async () => {
    const [A, C] = [await Person.make('A'), await Person.make('C')]
    const first = await firstPolicy([A], 1)
    const carryDelegations = [
      { project: 'registry:xpscapes', branch: 'main', tip: stmt('registry grant') },
      { project: 'software:xpscapes-cli', branch: 'main', tip: stmt('software grant') },
    ]
    const X = await change({ before: firstStep(first), owners: [C], threshold: 1, from: 3, carryDelegations })
    await A.anchor(X)
    const reading = await readTrust(trustOf(first, [A, C], [X]))
    expect(reading.changes.map((c) => c.id)).toEqual([X.id])
    expect(reading.changes[0]!.carryDelegations).toEqual(carryDelegations)
    expect('headSigners' in reading.changes[0]!).toBe(false)
  })

  it('holds no record of another chain of the branch: it is not in the view and does not count', async () => {
    const [A, C, D] = [await Person.make('A'), await Person.make('C'), await Person.make('D')]
    const first = await firstPolicy([A], 1)
    const other = firstStep(await firstPolicy([A], 1, { requireAttested: true }))
    // A approves a change of the other chain first, then the change of this chain: both at version 2, no change before.
    const Y = await change({ before: other, owners: [D], threshold: 1, from: 3, extra: { requireAttested: true } })
    const X = await change({ before: firstStep(first), owners: [C], threshold: 1, from: 3 })
    await A.anchor(Y)
    await A.anchor(X)
    const reading = await readTrust(trustOf(first, [A, C, D], [Y, X]))
    expect(reading.walk.status).toBe('valid')
    expect(reading.changes.map((c) => [c.id, c.approvedBy])).toEqual([[X.id, [A.id]]])
    expect(reading.rivals).toEqual([])
  })
})
