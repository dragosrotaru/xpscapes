import { describe, expect, it } from 'vitest'
import { encodeRecord, hex, recordId, type Value } from './record.ts'
import {
  decodeRotation,
  encodeRotation,
  MAX_CARRY,
  MAX_CHANGES,
  slotOf,
  type Carry,
  type PolicyResolve,
} from './rotation.ts'
import {
  change,
  firstPolicy,
  firstStep,
  Person,
  PROJECT,
  BRANCH,
  read,
  resolve,
  stmt,
  top,
  transfer,
} from './rotation.testing.ts'

/**
 * A change of owners names the scope chains that go on (`carryDelegations`), its slot holds its chain, and the walk
 * keeps only the records of its own chain before it counts them.
 */

const ROTATION_FORM = 'The record does not have the fields of a change of owners.'
const SLOW = { timeout: 120_000 }

const thrown = (work: () => unknown): string => {
  try {
    work()
  } catch (error) {
    return (error as Error).message
  }
  return 'no error'
}
const bytesOf = (value: unknown) => encodeRecord(value as Value)
const item = (project: string, branch: string, word = project + ' ' + branch): Carry => ({
  project,
  branch,
  tip: stmt(word),
})
/** `n` items in the one order: the projects software:p000 to software:p<n-1>, each with the branch main. */
const items = (n: number) =>
  Array.from({ length: n }, (_, i) => item('software:p' + String(i).padStart(3, '0'), 'main'))

describe('the list carryDelegations of a change of owners', SLOW, async () => {
  const { X } = await transfer()
  const base = X.record as unknown as Record<string, unknown>
  const withCarry = (carry: unknown) => bytesOf({ ...base, carryDelegations: carry })

  it('is in every change: 13 fields, an empty list when no scope goes on', () => {
    expect(Object.keys(X.record)).toHaveLength(13)
    expect(X.record.carryDelegations).toEqual([])
    const { carryDelegations: _, ...twelve } = base
    expect(Object.keys(twelve)).toHaveLength(12)
    expect(thrown(() => decodeRotation(bytesOf(twelve)))).toBe(ROTATION_FORM)
    expect(thrown(() => decodeRotation(bytesOf({ ...twelve, carryDelegations: null })))).toBe(ROTATION_FORM)
  })

  it('takes 0 to 64 items of a role project, a release name and a statement ID, in the one order', () => {
    const lists: Carry[][] = [
      [],
      [item('software:xpscapes-cli', 'main')],
      [item('registry:xpscapes', 'main'), item('software:xpscapes-cli', 'main')],
      // One project with two branches: the branch decides the order.
      [item('software:a', 'main'), item('software:a', 'release/2')],
      // A branch name of 512 characters with no control character.
      [item('software:a.b_c-d', 'é'.repeat(512))],
      // The longest name of a role project: 64 characters after the prefix.
      [item('registry:' + '0'.repeat(64), 'main')],
      items(MAX_CARRY),
    ]
    for (const list of lists) {
      const bytes = withCarry(list)
      expect(decodeRotation(bytes).carryDelegations).toEqual(list)
      expect(encodeRotation(decodeRotation(bytes))).toEqual(bytes)
    }
  })

  it('refuses each other form with the text of the form of a change', () => {
    const good = item('software:a', 'main')
    const cases: unknown[] = [
      'none',
      {},
      [null],
      [[]],
      [{ project: good.project, branch: good.branch }],
      [{ ...good, extra: 1 }],
      [{ project: good.project, branch: good.branch, id: good.tip }],
      // The project has no role, a role with a bad name, or another prefix.
      [item('project1:aurora', 'main')],
      [item('software:', 'main')],
      [item('software:Cli', 'main')],
      [item('software:-cli', 'main')],
      [item('software:cli tool', 'main')],
      [item('registry:' + '0'.repeat(65), 'main')],
      [item('agent:cli', 'main')],
      [item('software:cli\n', 'main')],
      [{ ...good, project: 7 }],
      // The branch does not follow the name rule of a release.
      [item('software:a', '')],
      [item('software:a', 'x'.repeat(513))],
      [item('software:a', 'line\nbreak')],
      [item('software:a', 'x\u0085')],
      [{ ...good, branch: ['main'] }],
      // The tip is not a statement ID.
      [{ ...good, tip: 'stmt1:' + 'A'.repeat(64) }],
      [{ ...good, tip: 'stmt1:short' }],
      [{ ...good, tip: 'policy1:' + '0'.repeat(64) }],
      [{ ...good, tip: null }],
      // Not in strictly ascending order of project, then branch, as UTF-8 bytes.
      [item('software:b', 'main'), item('software:a', 'main')],
      [item('software:a', 'main'), item('software:a', 'main', 'other')],
      [good, good],
      [item('software:a', 'release'), item('software:a', 'main')],
      // UTF-8 bytes, not UTF-16 units: U+FFFD (EF BF BD) is after U+10000 (F0 90 80 80) in UTF-16 only.
      [item('software:a', '\u{10000}'), item('software:a', '�')],
      // 65 items.
      items(MAX_CARRY + 1),
    ]
    for (const value of cases)
      expect(
        thrown(() => decodeRotation(withCarry(value))),
        JSON.stringify(value),
      ).toBe(ROTATION_FORM)
    // The project decides first: a later project with an earlier branch comes after, and never before.
    expect(thrown(() => decodeRotation(withCarry([item('software:b', 'a'), item('software:a', 'z')])))).toBe(
      ROTATION_FORM,
    )
    const byProject = [item('software:a', 'z'), item('software:b', 'a')]
    expect(decodeRotation(withCarry(byProject)).carryDelegations).toEqual(byProject)
    // The order by UTF-8 bytes: U+FFFD before U+10000.
    const utf8 = [item('software:a', '�'), item('software:a', '\u{10000}')]
    expect(decodeRotation(withCarry(utf8)).carryDelegations).toEqual(utf8)
  })

  it('is part of the bytes, so a change with items has another ID', async () => {
    const carried = withCarry([item('software:a', 'main')])
    expect(await recordId('stmt1', carried)).not.toBe(X.id)
    expect(await slotOf(decodeRotation(carried))).toBe(X.slot)
  })
})

describe('the slot of a record holds its chain', SLOW, async () => {
  const { A, C, s1, X } = await transfer()
  const other = firstStep(await firstPolicy([A], 1, { forbidGuardians: false }))
  const Y = await change({ before: other, owners: [C], threshold: 1, from: 13, extra: { forbidGuardians: false } })

  it('gives two first policies of one branch two slots at the same place', async () => {
    expect(Y.record.chain).not.toBe(X.record.chain)
    expect(Y.record.project).toBe(X.record.project)
    expect(Y.record.branch).toBe(X.record.branch)
    expect(Y.record.version).toBe(X.record.version)
    expect(Y.record.previousRotation).toBe(X.record.previousRotation)
    expect(Y.slot).not.toBe(X.slot)
    const value = {
      kind: 'policy-rotate',
      project: PROJECT,
      branch: BRANCH,
      chain: Y.record.chain,
      version: 2,
      after: null,
    }
    expect(Y.slot).toBe('slot1:' + (await hex('SHA-256', encodeRecord(value))))
  })

  it('gives the resolves of two chains two slots', async () => {
    const R = await resolve({ before: s1, keep: null, drop: [X.id] })
    const asOther = { ...R.record, chain: Y.record.chain } as PolicyResolve
    expect(await slotOf(asOther)).not.toBe(R.slot)
  })

  it('keeps the approval of a person who owns an old and a new first policy: her first anchor is in the other chain', async () => {
    // The member is an owner of two first policies of one branch. She approves a change of the old chain in one
    // entry, and later a change of the new chain at the same version. The second approval counts: the slots differ.
    const member = await Person.make('M')
    const joinerNew = await Person.make('N')
    const joinerOld = await Person.make('O')
    const oldFirst = firstStep(await firstPolicy([member], 1, { forbidGuardians: false }))
    const newFirst = firstStep(await firstPolicy([member], 1))
    const old = await change({
      before: oldFirst,
      owners: [joinerOld],
      threshold: 1,
      from: 3,
      extra: { forbidGuardians: false },
    })
    const fresh = await change({ before: newFirst, owners: [joinerNew], threshold: 1, from: 3 })
    expect(old.slot).not.toBe(fresh.slot)
    await member.anchor(old)
    await member.anchor(fresh)
    const trusted = [member.snap(), joinerNew.snap(), joinerOld.snap()]
    const walk = (await read({ first: newFirst.policy, trusted, records: [old, fresh] })).walk
    expect(walk.status).toBe('valid')
    expect(top(walk)).toBe(fresh.id)
    expect(walk.status === 'valid' && walk.pending).toEqual([])
    expect(top((await read({ first: oldFirst.policy, trusted, records: [old, fresh] })).walk)).toBe(old.id)
  })

  it('lets an owner of both chains approve each one: an anchor in one chain uses up nothing in the other', async () => {
    await A.anchor(X, Y)
    const trusted = [A.snap(), C.snap()]
    expect(top((await read({ first: s1.policy, trusted, records: [X, Y] })).walk)).toBe(X.id)
    expect(top((await read({ first: other.policy, trusted, records: [X, Y] })).walk)).toBe(Y.id)
  })
})

describe('the walk keeps only the records of its own chain', SLOW, async () => {
  it('ignores a valid change of another chain at the same place, also with no change of its own', async () => {
    const { A, C, first } = await transfer()
    const other = firstStep(await firstPolicy([A], 1, { requireAttested: true }))
    const Y = await change({ before: other, owners: [C], threshold: 1, from: 13, extra: { requireAttested: true } })
    await A.anchor(Y)
    const walk = (await read({ first, trusted: [A.snap(), C.snap()], records: [Y] })).walk
    expect(walk).toMatchObject({ status: 'valid', steps: [{ version: 1, rotation: null }] })
    expect(walk.status === 'valid' && walk.candidates).toEqual([])
  })

  it('ignores 64 resolves of another chain before it counts the limit of 64', async () => {
    const { A, C, first, X } = await transfer()
    const old = firstStep(await firstPolicy([A], 1, { requireAttested: true }))
    await A.anchor(X)
    const trusted = [A.snap(), C.snap()]
    const resolves = await Promise.all(
      Array.from({ length: MAX_CHANGES }, (_, i) => resolve({ before: old, keep: null, drop: [stmt('old ' + i)] })),
    )
    const walk = (await read({ first, trusted, records: [...resolves, X] })).walk
    expect(walk.status).toBe('valid')
    expect(top(walk)).toBe(X.id)
    // The same count of resolves of its own chain is over the limit.
    const own = await Promise.all(
      Array.from({ length: MAX_CHANGES }, (_, i) =>
        resolve({ before: firstStep(first), keep: null, drop: [stmt('own ' + i)] }),
      ),
    )
    expect((await read({ first, trusted, records: [...own, X] })).walk.status).toBe('cannot-verify')
  })

  it('ignores 64 records of another chain and still takes its own change', async () => {
    const { A, C, first, X } = await transfer()
    const old = firstStep(await firstPolicy([A], 1, { requireAttested: true }))
    await A.anchor(X)
    const trusted = [A.snap(), C.snap()]
    const junk = await Promise.all(
      Array.from({ length: MAX_CHANGES }, (_, i) =>
        change({ before: old, owners: [C], threshold: 1, from: 20 + i, extra: { requireAttested: true } }),
      ),
    )
    // The 64 records of the other chain come first: the limit is counted after the filter.
    const walk = (await read({ first, trusted, records: [...junk, X] })).walk
    expect(walk.status).toBe('valid')
    expect(top(walk)).toBe(X.id)
  })

  it('ignores the records of another chain before it counts the limit of 64', async () => {
    const { A, C, first, s1, X } = await transfer()
    const old = firstStep(await firstPolicy([A], 1, { requireAttested: true }))
    await A.anchor(X)
    const trusted = [A.snap(), C.snap()]
    const others = await Promise.all(
      Array.from({ length: MAX_CHANGES }, (_, i) =>
        change({ before: old, owners: [C], threshold: 1, from: 13 + i, extra: { requireAttested: true } }),
      ),
    )
    const otherResolve = await resolve({ before: old, keep: null, drop: [others[0]!.id] })
    // 66 records that decode and name this project and branch; 65 of them are of another chain.
    const a = await read({ first, trusted, records: [X, ...others, otherResolve] })
    expect(top(a.walk)).toBe(X.id)
    // The same count of records of its own chain is over the limit.
    const own = await Promise.all(
      Array.from({ length: MAX_CHANGES }, (_, i) => change({ before: s1, owners: [C], threshold: 1, from: 14 + i })),
    )
    expect((await read({ first, trusted, records: [X, ...own] })).walk.status).toBe('cannot-verify')
  })
})
