import { describe, expect, it } from 'vitest'
import { encodeEntry, mergeLogs, verifyLog, type LogState } from '../../identity/_domain/keylog.ts'
import { hasMlDsa } from '../../identity/_domain/sshsig.ts'
import { hybridKey, testKey } from '../../identity/_domain/testing.ts'
import { decodeRecord, encodeRecord, hex, recordId, type Value } from './record.ts'
import { policyId, type PolicyContent } from './policy.ts'
import type { OwnerPolicy } from './release.ts'
import {
  checkResolve,
  checkRotation,
  decodeResolve,
  decodeRotation,
  encodeResolve,
  encodeRotation,
  followPolicy,
  joinBytes,
  MAX_CHANGES,
  MAX_RECORDS,
  MAX_RESOLVE_BYTES,
  MAX_ROTATION_BYTES,
  releaseFields,
  ROTATION_NAMESPACE,
  slotOf,
  type Checkpoint,
  type PolicyRotation,
  type Step,
} from './rotation.ts'
import {
  BRANCH,
  change,
  context,
  firstPolicy,
  firstStep,
  junk,
  logsOf,
  Person,
  PROJECT,
  read,
  type Rec,
  relId,
  removedRival,
  resolve,
  stepOf,
  stmt,
  top,
  transfer,
  verified,
} from './rotation.testing.ts'

const ROTATION_FORM = 'The record does not have the fields of a change of owners.'
const RESOLVE_FORM = 'The record does not have the fields of a resolve record.'
/** Many keys and signatures: a generous limit for a shared computer. */
const SLOW = { timeout: 120_000 }

const thrown = (work: () => unknown): string => {
  try {
    work()
  } catch (error) {
    return (error as Error).message
  }
  return 'no error'
}
const without = (value: Record<string, unknown>, key: string) => {
  const { [key]: _, ...rest } = value
  return rest
}
const bytesOf = (value: unknown) => encodeRecord(value as Value)
/** A measured fact in the output of the test run. */
const print = (line: string) => process.stdout.write(line + '\n')
/** The reason of a resolve that is short of approvals. */
const label = (text: string, c: number, t: number, missing: string[]) =>
  `${c} of ${t} owners of ${text} approved the resolve record. The reader needs newer key logs of: ` +
  `${missing.toSorted().join(', ')}.`

describe('the record of a change of owners', SLOW, async () => {
  const { X } = await transfer()
  const base = X.record as unknown as Record<string, unknown>
  const v3 = { ...base, version: 3, previousRotation: stmt('v2'), previousPolicy: 'policy1:' + '1'.repeat(64) }
  const nextV3 = { ...X.record.next, version: 3 }

  it('has the ID of its bytes, and join bytes that are the record with no joins', async () => {
    expect(X.id).toBe(await recordId('stmt1', X.bytes))
    expect(decodeRotation(X.bytes)).toEqual(X.record)
    expect(encodeRotation(decodeRotation(X.bytes))).toEqual(X.bytes)
    expect(X.record.joins).toHaveLength(1)
    expect(joinBytes(X.record)).toEqual(encodeRecord({ ...base, joins: [] } as Value))
    // The proposal with no joins is a record of its own, with another ID.
    expect(decodeRotation(joinBytes(X.record)).joins).toEqual([])
    expect(await recordId('stmt1', joinBytes(X.record))).not.toBe(X.id)
  })

  it('checks the size first, then the canonical form, then each field', () => {
    expect(thrown(() => decodeRotation(new Uint8Array(MAX_ROTATION_BYTES + 1)))).toBe(
      'The change of owners is too large.',
    )
    expect(thrown(() => decodeRotation(new Uint8Array([...X.bytes, 0x28])))).toBe(ROTATION_FORM)
    expect(thrown(() => decodeRotation('text' as unknown as Uint8Array))).toBe(ROTATION_FORM)
    const join = X.record.joins[0]!
    const noCut = without(without(base, 'effectiveAfter'), 'from')
    const cases: unknown[] = [
      { ...base, v: 2 },
      { ...base, kind: 'policy-resolve' },
      { ...base, extra: 1 },
      without(base, 'joins'),
      { ...base, project: '' },
      { ...base, project: 'line\nbreak' },
      { ...base, project: 'x'.repeat(513) },
      without(base, 'branch'),
      { ...base, branch: '' },
      { ...base, branch: 'x'.repeat(513) },
      { ...base, branch: [BRANCH] },
      { ...noCut, branch: BRANCH },
      // A list `branches` in place of `branch` and the cut, with 10 keys or with 12: a change is for ONE branch.
      { ...without(noCut, 'branch'), branches: [{ branch: BRANCH, effectiveAfter: base.effectiveAfter, from: 13 }] },
      { ...without(base, 'branch'), branches: [BRANCH] },
      { ...base, effectiveAfter: null },
      { ...base, effectiveAfter: stmt('r'), from: 0 },
      { ...base, effectiveAfter: null, from: -1 },
      { ...base, effectiveAfter: 'stmt1:short' },
      { ...base, from: '13' },
      { ...base, chain: 'policy1:short' },
      { ...base, version: 1 },
      { ...base, version: 65_537, next: { ...X.record.next, version: 65_537 } },
      { ...base, previousRotation: stmt('v1') },
      { ...v3, previousRotation: null, next: nextV3 },
      { ...v3, previousPolicy: X.record.chain, next: nextV3 },
      { ...base, previousPolicy: 'policy1:' + '1'.repeat(64) },
      { ...base, next: { ...X.record.next, version: 3 } },
      { ...base, next: { ...X.record.next, chain: 'policy1:' + '2'.repeat(64) } },
      { ...base, next: 'policy' },
      { ...base, joins: Array.from({ length: 65 }, () => join) },
      { ...base, joins: [{ ...join, extra: 1 }] },
      { ...base, joins: [{ ...join, person: 'keylog1:short' }] },
      { ...base, joins: [{ ...join, keylog: 'stmt1:' + '0'.repeat(64) }] },
      { ...base, joins: [{ ...join, key: join.key + ' comment' }] },
      { ...base, joins: [{ ...join, key: 'ssh-ed25519 AAAA' + 'A'.repeat(32_768) }] },
      { ...base, joins: [{ ...join, signature: 'not armored' }] },
      { ...base, joins: [join, join] },
      {
        ...base,
        joins: [join, { ...join, key: testKey().publicKey, keylog: 'keylog1:' + '0'.repeat(64) }].toSorted((a, b) =>
          a.key < b.key ? -1 : 1,
        ),
      },
    ]
    for (const value of cases) expect(thrown(() => decodeRotation(bytesOf(value)))).toBe(ROTATION_FORM)
    expect(thrown(() => decodeRotation(bytesOf({ ...base, next: { ...X.record.next, threshold: 2 } })))).toBe(
      'The next policy is not valid. The threshold is not a whole number from 1 to the number of owners.',
    )
    expect(thrown(() => decodeRotation(bytesOf({ ...base, next: { ...X.record.next, id: 'x' } })))).toBe(
      'The next policy is not valid. The policy has an unknown field "id".',
    )
  })
})

describe('the record of a resolve', SLOW, async () => {
  const { s1, X } = await transfer()
  const R = await resolve({ before: s1, keep: null, drop: [X.id] })
  const base = R.record as unknown as Record<string, unknown>

  it('has the ID of its bytes and exactly 9 fields', async () => {
    expect(R.id).toBe(await recordId('stmt1', R.bytes))
    expect(decodeResolve(R.bytes)).toEqual(R.record)
    expect(encodeResolve(R.record)).toEqual(R.bytes)
    expect(Object.keys(decodeRecord(R.bytes) as object)).toHaveLength(9)
  })

  it('refuses each form error', () => {
    expect(thrown(() => decodeResolve(new Uint8Array(MAX_RESOLVE_BYTES + 1)))).toBe('The resolve record is too large.')
    expect(thrown(() => decodeResolve(new Uint8Array([...R.bytes, 0x28])))).toBe(RESOLVE_FORM)
    const cases: unknown[] = [
      { ...base, v: 2 },
      { ...base, kind: 'policy-rotate' },
      { ...base, extra: 1 },
      without(base, 'keep'),
      { ...base, branch: '' },
      { ...base, project: 'tab\there' },
      { ...base, chain: 'policy1:short' },
      { ...base, version: 1 },
      { ...base, previousPolicy: stmt('p') },
      { ...base, keep: 'stmt1:short' },
      { ...base, drop: [] },
      { ...base, drop: Array.from({ length: 17 }, (_, i) => stmt(String(i))).toSorted() },
      { ...base, drop: [stmt('a'), stmt('b')].toSorted().toReversed() },
      { ...base, drop: [X.id, X.id] },
      { ...base, drop: ['stmt1:short'] },
      { ...base, keep: X.id },
    ]
    for (const value of cases) expect(thrown(() => decodeResolve(bytesOf(value)))).toBe(RESOLVE_FORM)
  })
})

describe('the slot of a record', SLOW, async () => {
  const { s1, X, C } = await transfer()
  const D = await Person.make('D')

  it('is the hash of the kind, project, branch, chain, version and the record before', async () => {
    const chain = s1.policy.id
    const value = { kind: 'policy-rotate', project: PROJECT, branch: BRANCH, chain, version: 2, after: null }
    expect(X.slot).toBe('slot1:' + (await hex('SHA-256', encodeRecord(value))))
    expect(X.slot).toBe(await slotOf(decodeRotation(joinBytes(X.record))))
    const R = await resolve({ before: s1, keep: null, drop: [X.id] })
    const resolveValue = {
      kind: 'policy-resolve',
      project: PROJECT,
      branch: BRANCH,
      chain,
      version: 2,
      after: s1.policy.id,
    }
    expect(R.slot).toBe('slot1:' + (await hex('SHA-256', encodeRecord(resolveValue))))
  })

  it('is one slot for each place: a rival has it, another version or branch has another', async () => {
    const rival = await change({ before: s1, owners: [D], threshold: 1, from: 20 })
    expect(rival.slot).toBe(X.slot)
    const other = await change({ before: s1, owners: [C], threshold: 1, from: 13, branch: 'dev' })
    expect(other.slot).not.toBe(X.slot)
    // The cut is not in the slot: a rival with another cut takes the same place.
    const cut = await change({ before: s1, owners: [C], threshold: 1, from: 0 })
    expect(cut.slot).toBe(X.slot)
    const after = await change({ before: await stepOf(X), owners: [D], threshold: 1, from: 20 })
    expect(after.slot).not.toBe(X.slot)
    expect((await resolve({ before: s1, keep: X.id, drop: [rival.id] })).slot).not.toBe(X.slot)
  })
})

describe('checkRotation: one change against the step before it', SLOW, async () => {
  const { A, C, s1, X } = await transfer()
  const D = await Person.make('D')
  await A.anchor(X)
  const logs = await logsOf(A, C, D)
  const check = (bytes: Uint8Array, before: Step = s1, held = logs) => checkRotation(bytes, context(before, held))

  it('gives the step of a valid change', async () => {
    const result = await check(X.bytes)
    expect(result).toEqual({
      status: 'valid',
      id: X.id,
      record: X.record,
      step: {
        version: 2,
        policy: { id: await (await stepOf(X)).policy.id, ...X.record.next },
        rotation: X.id,
        cut: { effectiveAfter: relId(12), from: 13 },
        warnings: [],
      },
    })
  })

  it('refuses a record that does not decode (1), of another project (2) or branch (3) or chain (4)', async () => {
    expect(await check(new Uint8Array(MAX_ROTATION_BYTES + 1))).toEqual({
      status: 'invalid',
      reason: 'The change of owners is too large.',
    })
    const project = await change({ before: s1, owners: [C], threshold: 1, from: 13, project: 'project1:other' })
    expect(await check(project.bytes)).toEqual({
      status: 'invalid',
      reason: 'The change of owners is for another project.',
    })
    const branch = await change({ before: s1, owners: [C], threshold: 1, from: 13, branch: 'dev' })
    expect(await check(branch.bytes)).toEqual({
      status: 'invalid',
      reason: 'The change of owners is not for this branch.',
    })
    const chain = await change({ before: firstStep(await firstPolicy([D], 1)), owners: [C], threshold: 1, from: 13 })
    expect(await check(chain.bytes)).toEqual({
      status: 'invalid',
      reason: 'The change of owners is for another chain of policies.',
    })
  })

  it('refuses a change that does not come right after the step (5): reorder, gap, other link', async () => {
    const step2 = await stepOf(X)
    const late = { ...step2, version: 3, rotation: stmt('v3') }
    const reason = 'The change of owners does not come after the policy that this reader holds.'
    // X is a change to version 2: against a step at version 2 it is a replay.
    expect(await check(X.bytes, step2)).toEqual({ status: 'invalid', reason })
    const gap = await change({ before: late, owners: [D], threshold: 1, from: 20 })
    expect(await check(gap.bytes, step2)).toEqual({ status: 'invalid', reason })
    const link = await change({ before: step2, owners: [D], threshold: 1, from: 20, previousRotation: stmt('other') })
    expect(await check(link.bytes, step2)).toEqual({ status: 'invalid', reason })
    const policy = await change({
      before: step2,
      owners: [D],
      threshold: 1,
      from: 20,
      previousPolicy: 'policy1:' + '1'.repeat(64),
    })
    expect(await check(policy.bytes, step2)).toEqual({ status: 'invalid', reason })
  })

  it('refuses a floor that goes back and a change that changes nothing (6)', async () => {
    const strict = firstStep(await firstPolicy([A], 1, { requireAttested: true }))
    const off = await change({ before: strict, owners: [C], threshold: 1, from: 13 })
    expect(await check(off.bytes, strict)).toEqual({
      status: 'invalid',
      reason: 'The change turns off requireAttested. A change can never turn it off.',
    })
    const same = await change({ before: s1, owners: [A], threshold: 1, from: 13 })
    expect(await check(same.bytes)).toEqual({ status: 'invalid', reason: 'The change does not change the policy.' })
  })

  it('refuses a join of a person who is not new (7) and a new owner with no join (7b)', async () => {
    const extra = await change({ before: s1, owners: [A, C], threshold: 1, from: 13, joiners: [A, C] })
    expect(await check(extra.bytes)).toEqual({
      status: 'invalid',
      reason: 'The change has a signature of a person who is not a new owner.',
    })
    const silent = await change({ before: s1, owners: [C], threshold: 1, from: 13, joiners: [] })
    expect(await check(silent.bytes)).toEqual({
      status: 'invalid',
      reason: `The new owner ${C.id} did not join the change.`,
    })
  })

  it('needs the log of a new owner (8) and the head that the join names (9)', async () => {
    const noLog = new Map([[A.id, logs.get(A.id)!]])
    expect(await check(X.bytes, s1, noLog)).toEqual({
      status: 'cannot-verify',
      reason: `The reader does not have the key log of the new owner ${C.id}.`,
      need: [{ kind: 'keylog', person: C.id }],
    })
    const E = await Person.make('E')
    const old = await E.state()
    await E.setDevices([testKey()])
    const late = await change({ before: s1, owners: [E], threshold: 1, from: 13 })
    await A.anchor(late)
    const held = new Map([
      [A.id, await A.state()],
      [E.id, old],
    ])
    expect(await check(late.bytes, s1, held)).toEqual({
      status: 'cannot-verify',
      reason: `A join names a head of the key log of ${E.id} that this reader does not have.`,
      need: [{ kind: 'keylog', person: E.id, after: old.head }],
    })
  })

  it('needs a good join signature of a device at the head for each suite (10)', async () => {
    const reason = `The new owner ${C.id} did not sign the change with a device for each suite.`
    const other = testKey()
    const forged = await change({
      before: s1,
      owners: [C],
      threshold: 1,
      from: 13,
      tamper: (join) => ({ ...join, signature: other.sign(new Uint8Array([1]), ROTATION_NAMESPACE) }),
    })
    const stranger = await change({
      before: s1,
      owners: [C],
      threshold: 1,
      from: 13,
      tamper: (join) => ({ ...join, key: other.publicKey, signature: other.sign(new Uint8Array([1]), 'x') }),
    })
    const suite = await change({
      before: s1,
      owners: [C],
      threshold: 1,
      from: 13,
      extra: { requiredSuites: ['sk-ssh-ed25519@openssh.com'] },
    })
    // The join of another change is a signature over other bytes: a replay.
    const replayed = { ...X.record, effectiveAfter: relId(19), from: 20 }
    for (const bytes of [forged.bytes, stranger.bytes, suite.bytes, encodeRotation(replayed)]) {
      await A.anchor({ id: await recordId('stmt1', bytes), slot: X.slot })
    }
    const held = await logsOf(A, C)
    for (const bytes of [forged.bytes, stranger.bytes, suite.bytes, encodeRotation(replayed)])
      expect(await check(bytes, s1, held)).toEqual({ status: 'invalid', reason })
  })

  it('takes the joins of a hardware key and of a hybrid key', async () => {
    const hardware = testKey('sk-ed25519')
    const pq = await hybridKey()
    const H = await Person.make('H', [hardware, ...(pq ? [pq] : [])])
    const owner = await Person.make('O')
    const s = firstStep(await firstPolicy([owner], 1))
    const joined = await change({
      before: s,
      owners: [H],
      threshold: 1,
      from: 1,
      extra: { requiredSuites: ['sk-ssh-ed25519@openssh.com'] },
    })
    expect(joined.record.joins).toHaveLength(pq ? 2 : 1)
    await owner.anchor(joined)
    const result = await checkRotation(joined.bytes, context(s, await logsOf(owner, H)))
    if (!pq || (await hasMlDsa())) expect(result.status).toBe('valid')
    else
      expect(result).toEqual({
        status: 'cannot-verify',
        reason: 'This reader cannot check the post-quantum half yet.',
        need: [],
      })
    // A hardware join with no touch is no join.
    const untouched = await change({
      before: s,
      owners: [H],
      threshold: 1,
      from: 2,
      tamper: (join, bytes) =>
        join.key === hardware.publicKey ? { ...join, signature: hardware.sign(bytes, ROTATION_NAMESPACE, 0) } : join,
    })
    await owner.anchor({ id: untouched.id, slot: untouched.slot })
    expect((await checkRotation(untouched.bytes, context(s, await logsOf(owner, H)))).status).toBe('invalid')
  })

  it('measures a hybrid join and an anchor entry', async () => {
    const pq = await hybridKey()
    const owner = await Person.make('O')
    const s = firstStep(await firstPolicy([owner], 1))
    if (pq) {
      const H = await Person.make('H', [pq])
      const joined = await change({ before: s, owners: [H], threshold: 1, from: 1 })
      const one = encodeRecord(joined.record.joins[0]! as unknown as Value).byteLength
      const growth = joined.bytes.byteLength - joinBytes(joined.record).byteLength
      print(`A hybrid join: ${one} bytes as a value, ${growth} bytes of growth of the record.`)
      expect(growth).toBeLessThan(8_000)
    } else print('A hybrid join: not measured, this WebCrypto has no ML-DSA.')
    const plain = (await owner.entryAfter(1)).bytes.byteLength
    const oneItem = (await owner.entryAfter(1, { anchors: [X] })).bytes.byteLength
    const items = Array.from({ length: 64 }, (_, i) => ({ id: stmt('item ' + i), slot: X.slot }))
    const full = (await owner.entryAfter(1, { anchors: items })).bytes.byteLength
    print(
      `An anchor-only entry: ${plain} bytes with no anchor, ${oneItem} with one item, ${full} with 64 items ` +
        `(${(full - plain) / 64} bytes for each item).`,
    )
    expect(oneItem - plain).toBeLessThan(300)
  })

  it('counts the owners before who anchored the change (11)', async () => {
    const P = await Person.make('P')
    const Q = await Person.make('Q')
    const pair = firstStep(await firstPolicy([P, Q], 2))
    const Z = await change({ before: pair, owners: [P, Q, C], threshold: 2, from: 13 })
    await P.anchor(Z)
    const held = await logsOf(P, Q, C)
    expect(await check(Z.bytes, pair, held)).toEqual({
      status: 'cannot-verify',
      reason:
        `1 of 2 owners of the policy before approved the change in their key logs. The reader needs newer key ` +
        `logs of: ${Q.id}.`,
      need: [{ kind: 'keylog', person: Q.id, after: held.get(Q.id)!.head }],
    })
    const noQ = new Map([...held].filter(([p]) => p !== Q.id))
    expect(await check(Z.bytes, pair, noQ)).toMatchObject({ need: [{ kind: 'keylog', person: Q.id }] })
    await Q.anchor(Z)
    expect((await check(Z.bytes, pair, await logsOf(P, Q, C))).status).toBe('valid')
  })

  it('does not depend on the order of the new owners: the lowest invalid wins, else all needs', async () => {
    const N1 = await Person.make('N1')
    const N2 = await Person.make('N2')
    const O = await Person.make('O')
    const s = firstStep(await firstPolicy([O], 1))
    const bad = (who: Person) =>
      change({
        before: s,
        owners: [O, N1, N2],
        threshold: 1,
        from: 3,
        tamper: (join) =>
          join.person === who.id ? { ...join, signature: testKey().sign(new Uint8Array(), 'x') } : join,
      })
    const badN2 = await bad(N2)
    const badN1 = await bad(N1)
    await O.anchor(badN1, badN2)
    const o = await O.state()
    const a = await checkRotation(
      badN2.bytes,
      context(
        s,
        new Map([
          [O.id, o],
          [N2.id, await N2.state()],
        ]),
      ),
    )
    const b = await checkRotation(
      badN1.bytes,
      context(
        s,
        new Map([
          [O.id, o],
          [N1.id, await N1.state()],
        ]),
      ),
    )
    expect([a.status, b.status]).toEqual(['invalid', 'invalid'])
    const good = await change({ before: s, owners: [O, N1, N2], threshold: 1, from: 4 })
    const none = await checkRotation(good.bytes, context(s, new Map([[O.id, o]])))
    const [low, high] = [N1.id, N2.id].toSorted()
    expect(none).toEqual({
      status: 'cannot-verify',
      reason:
        `The reader does not have the key log of the new owner ${low}. ` +
        `The reader does not have the key log of the new owner ${high}.`,
      need: [
        { kind: 'keylog', person: low },
        { kind: 'keylog', person: high },
      ],
    })
  })
})

describe('rule L2: the first approval of an owner in a slot counts', SLOW, async () => {
  it('does not count a second approval of the same owner (A approves X, then Y)', async () => {
    const { A, C, first, s1, X } = await transfer()
    const D = await Person.make('D')
    const Y = await change({ before: s1, owners: [D], threshold: 1, from: 13 })
    await A.anchor(X)
    await A.anchor(Y)
    const logs = await logsOf(A, C, D)
    expect(await checkRotation(Y.bytes, context(s1, logs, [X, Y]))).toEqual({
      status: 'cannot-verify',
      // No newer key log can help: the text names no key log.
      reason:
        '0 of 1 owners of the policy before approved the change in their key logs. ' +
        `${A.id} approved another change for version 2 first: ${X.id}. That approval counts, not this one.`,
      need: [],
    })
    const { walk } = await read({ first, trusted: [A.snap(), C.snap(), D.snap()], records: [X, Y] })
    expect(top(walk)).toBe(X.id)
  })

  it('does not count X after a hidden rival or junk in its slot, with or without the record of the rival', async () => {
    const { A, C, first, s1, X } = await transfer()
    const D = await Person.make('D')
    const Y = await change({ before: s1, owners: [D], threshold: 1, from: 13 })
    await A.anchor(Y)
    await A.anchor(X)
    const trusted = [A.snap(), C.snap(), D.snap()]
    const lacks = await read({ first, trusted, records: [X] })
    expect(lacks.walk).toMatchObject({ status: 'valid', steps: [{ version: 1 }] })
    const holds = await read({ first, trusted, records: [X, Y] })
    expect(top(holds.walk)).toBe(Y.id)
    const J = await transfer()
    await J.A.anchor({ id: stmt('junk'), slot: J.X.slot })
    await J.A.anchor(J.X)
    const result = await checkRotation(J.X.bytes, context(J.s1, await logsOf(J.A, J.C)))
    expect(result).toMatchObject({
      status: 'cannot-verify',
      reason: expect.stringContaining(`approved another change for version 2 first: ${stmt('junk')}.`),
    })
  })

  it('counts neither of two rivals in one entry, and no item with a wrong slot', async () => {
    const { A, C, first, s1, X } = await transfer()
    const D = await Person.make('D')
    const Y = await change({ before: s1, owners: [D], threshold: 1, from: 13 })
    await A.anchor(X, Y)
    const both = await read({ first, trusted: [A.snap(), C.snap(), D.snap()], records: [X, Y] })
    expect(both.walk).toMatchObject({ status: 'valid', steps: [{ version: 1 }] })
    const W = await transfer()
    await W.A.anchor({ id: W.X.id, slot: junk(W.X.id).slot })
    const logs = await logsOf(W.A, W.C)
    expect(await checkRotation(W.X.bytes, context(W.s1, logs))).toMatchObject({
      status: 'cannot-verify',
      need: [{ kind: 'keylog', person: W.A.id, after: logs.get(W.A.id)!.head }],
    })
  })

  it('counts a new approval after a valid resolve drops the first one (also in one entry)', async () => {
    const A = await Person.make('A')
    const B = await Person.make('B')
    const C = await Person.make('C')
    const D = await Person.make('D')
    const first = await firstPolicy([A, B, C], 2)
    const s1 = firstStep(first)
    const X = await change({ before: s1, owners: [A, B, C, D], threshold: 2, from: 5 })
    await B.anchor(X)
    const R = await resolve({ before: s1, keep: null, drop: [X.id] })
    const Z = await change({ before: s1, owners: [B, C], threshold: 1, from: 5 })
    await B.anchor(R)
    await B.anchor(Z)
    await C.anchor(Z)
    const short = await checkRotation(Z.bytes, context(s1, await logsOf(A, B, C, D), [X, Z, R]))
    expect(short).toMatchObject({
      status: 'cannot-verify',
      reason: expect.stringContaining(`${B.id} approved another change for version 2 first: ${X.id}.`),
    })
    await C.anchor(R)
    const done = await read({ first, trusted: [A.snap(), B.snap(), C.snap(), D.snap()], records: [X, R, Z] })
    expect(top(done.walk)).toBe(Z.id)
    // One entry: B anchors the resolve and the new change together; C approved both before.
    const B2 = await Person.make('B2')
    const C2 = await Person.make('C2')
    const A2 = await Person.make('A2')
    const f2 = await firstPolicy([A2, B2, C2], 2)
    const t1 = firstStep(f2)
    const X2 = await change({ before: t1, owners: [A2, B2], threshold: 1, from: 5 })
    await B2.anchor(X2)
    const R2 = await resolve({ before: t1, keep: null, drop: [X2.id] })
    const Z2 = await change({ before: t1, owners: [B2, C2], threshold: 1, from: 5 })
    await C2.anchor(R2, Z2)
    await B2.anchor(R2, Z2)
    const one = await read({ first: f2, trusted: [A2.snap(), B2.snap(), C2.snap()], records: [X2, R2, Z2] })
    expect(top(one.walk)).toBe(Z2.id)
  })

  it('takes no excuse from a resolve that is not valid without the exception (a junk resolve)', async () => {
    const { A, C, first, s1, X } = await transfer()
    const D = await Person.make('D')
    await A.anchor(X)
    const junkResolve = await resolve({ before: s1, keep: null, drop: [X.id] })
    const Y = await change({ before: s1, owners: [D], threshold: 1, from: 13 })
    await A.anchor(junkResolve)
    await A.anchor(Y)
    const r = await read({ first, trusted: [A.snap(), C.snap(), D.snap()], records: [X, junkResolve, Y] })
    expect(top(r.walk)).toBe(X.id)
  })

  it('needs the record of a resolve between two approvals that the reader lacks', async () => {
    const A = await Person.make('A')
    const B = await Person.make('B')
    const C = await Person.make('C')
    const first = await firstPolicy([A, B], 2)
    const s1 = firstStep(first)
    const W = await change({ before: s1, owners: [A, B, C], threshold: 2, from: 5 })
    await A.anchor(W)
    const R = await resolve({ before: s1, keep: null, drop: [W.id] })
    await A.anchor(R)
    await B.anchor(R)
    const X = await change({ before: s1, owners: [A, C], threshold: 1, from: 5 })
    await A.anchor(X)
    await B.anchor(X)
    const trusted = [A.snap(), B.snap(), C.snap()]
    const lacks = await read({ first, trusted, records: [W, X] })
    expect(lacks.walk).toMatchObject({ status: 'valid', steps: [{ version: 1 }] })
    expect(lacks.walk.status === 'valid' && lacks.walk.pending).toContainEqual({ kind: 'record', id: R.id })
    const holds = await read({ first, trusted, records: [W, X, R] })
    expect(top(holds.walk)).toBe(X.id)
  })

  it('counts a first approval for each branch: a change for dev does not touch the slot of main', async () => {
    const { A, C, first, s1, X } = await transfer()
    const D = await Person.make('D')
    const dev = await change({ before: s1, owners: [D], threshold: 1, from: 4, branch: 'dev' })
    await A.anchor(dev)
    await A.anchor(X)
    const trusted = [A.snap(), C.snap(), D.snap()]
    for (const [branch, want] of [
      [BRANCH, X.id],
      ['dev', dev.id],
    ] as const) {
      const r = await read({ first, trusted, records: [X, dev], branch })
      expect(top(r.walk)).toBe(want)
    }
    // A rival for main after the approval of X is short at each reader of main.
    const rival = await change({ before: s1, owners: [D], threshold: 1, from: 13 })
    await A.anchor(rival)
    const r = await read({ first, trusted: [A.snap(), C.snap(), D.snap()], records: [X, dev, rival] })
    expect(top(r.walk)).toBe(X.id)
  })

  it('does not let an owner burn the approval of another person', async () => {
    const r = await removedRival()
    await r.B.anchor(r.X)
    const { walk } = await read({
      first: r.first,
      trusted: [r.A.snap(), r.B.snap(), r.C.snap(), r.D.snap()],
      records: [r.X, r.Y],
      follow: [r.X.id],
    })
    expect(top(walk)).toBe(r.X.id)
  })
})

describe('checkResolve: one resolve against the step before its version', SLOW, async () => {
  it('refuses another project or branch (2) and needs the kept change (3)', async () => {
    const r = await removedRival()
    const logs = await logsOf(r.A, r.B, r.C, r.D)
    const other = await resolve({ before: r.s1, keep: null, drop: [r.X.id], branch: 'dev' })
    expect(await checkResolve(other.bytes, context(r.s1, logs, [r.X, r.Y]))).toEqual({
      status: 'invalid',
      reason: 'The resolve record is for another project or branch.',
    })
    const keep = await resolve({ before: r.s1, keep: r.X.id, drop: [r.Y.id] })
    expect(await checkResolve(keep.bytes, context(r.s1, logs, [r.Y]))).toEqual({
      status: 'cannot-verify',
      reason: `The reader does not have the change ${r.X.id} that the resolve record keeps.`,
      need: [{ kind: 'record', id: r.X.id }],
    })
    expect(await checkResolve(new Uint8Array(MAX_RESOLVE_BYTES + 1), context(r.s1, logs))).toEqual({
      status: 'invalid',
      reason: 'The resolve record is too large.',
    })
  })

  it('refuses a resolve of another place: another version or another policy before (2)', async () => {
    const r = await removedRival()
    const R = await resolve({ before: r.s1, keep: null, drop: [r.Y.id] })
    for (const p of [r.A, r.B, r.D]) await p.anchor(R)
    const logs = await logsOf(r.A, r.B, r.C, r.D)
    const held = [r.X, r.Y, R]
    expect((await checkResolve(R.bytes, context(r.s1, logs, held))).status).toBe('valid')
    const reason = 'The resolve record does not come after the policy that this reader holds.'
    // The step of X has version 2: the resolve decides version 2, so it comes before that step.
    expect(await checkResolve(R.bytes, context(await stepOf(r.X), logs, held))).toEqual({ status: 'invalid', reason })
    // Another policy at version 1 of the same chain.
    const other = { ...r.s1, policy: { ...r.s1.policy, id: 'policy1:' + '1'.repeat(64) } }
    expect(await checkResolve(R.bytes, context(other, logs, held))).toEqual({
      status: 'invalid',
      reason: 'The resolve record is for another project or branch.',
    })
    const sameChain = { ...other, policy: { ...other.policy, chain: r.s1.policy.id, version: 2 } }
    expect(await checkResolve(R.bytes, context({ ...sameChain, version: 1 }, logs, held))).toEqual({
      status: 'invalid',
      reason,
    })
  })

  it('needs the owners before (a), of the kept change (b) and of each valid excluded change (c)', async () => {
    const r = await removedRival()
    const R = await resolve({ before: r.s1, keep: r.X.id, drop: [r.Y.id] })
    const held = [r.X, r.Y, R]
    const logs = () => logsOf(r.A, r.B, r.C, r.D)
    expect(await checkResolve(R.bytes, context(r.s1, await logs(), held))).toMatchObject({
      status: 'cannot-verify',
      reason: label('the policy before', 0, 1, [r.A.id, r.B.id]),
    })
    // A is an owner before and of the kept policy, not of the policy of Y.
    await r.A.anchor(R)
    expect(await checkResolve(R.bytes, context(r.s1, await logs(), held))).toMatchObject({
      reason: label(`the policy of change ${r.Y.id}`, 0, 1, [r.B.id, r.D.id]),
    })
    await r.D.anchor(R)
    expect(await checkResolve(R.bytes, context(r.s1, await logs(), held))).toEqual({
      status: 'valid',
      id: R.id,
      version: 2,
      keep: r.X.id,
      drop: [r.Y.id],
    })
    // The other way: A alone is short of the owners of the kept policy of Y.
    const back = await resolve({ before: r.s1, keep: r.Y.id, drop: [r.X.id] })
    await r.A.anchor(back)
    expect(await checkResolve(back.bytes, context(r.s1, await logs(), [r.X, r.Y, back]))).toEqual({
      status: 'cannot-verify',
      reason: label('the kept policy', 0, 1, [r.B.id, r.D.id]),
      need: [r.B, r.D]
        .map((p) => p.id)
        .toSorted()
        .map((person) => ({ kind: 'keylog', person, after: expect.any(String) })),
    })
  })

  it('excludes each other held change of its place when it keeps one', async () => {
    const r = await removedRival()
    const E = await Person.make('E')
    const Z = await change({ before: r.s1, owners: [E], threshold: 1, from: 13 })
    const R = await resolve({ before: r.s1, keep: r.X.id, drop: [r.Y.id] })
    for (const p of [r.A, r.B, r.C, r.D]) await p.anchor(R)
    const result = await checkResolve(R.bytes, context(r.s1, await logsOf(r.A, r.B, r.C, r.D, E), [r.X, r.Y, Z, R]))
    // Z is not valid (no anchor), so it needs no more owners, but it is excluded.
    expect(result).toMatchObject({ status: 'valid', drop: [r.Y.id, Z.id].toSorted() })
  })

  it('never lets old owners drop a change in use without its new owners (transfer reclaim)', async () => {
    const { A, C, first, s1, X } = await transfer()
    const D = await Person.make('D')
    const Y = await change({ before: s1, owners: [D], threshold: 1, from: 13 })
    await A.anchor(X)
    const R1 = await resolve({ before: s1, keep: null, drop: [X.id] })
    const R2 = await resolve({ before: s1, keep: Y.id, drop: [X.id] })
    await A.anchor(Y, R1, R2)
    await D.anchor(R2)
    const logs = await logsOf(A, C, D)
    expect(await checkResolve(R1.bytes, context(s1, logs, [X, Y, R1, R2]))).toMatchObject({
      status: 'cannot-verify',
      reason: expect.stringContaining(`owners of the policy of change ${X.id} approved the resolve record.`),
    })
    const { walk } = await read({ first, trusted: [A.snap(), C.snap(), D.snap()], records: [X, Y, R1, R2] })
    expect(top(walk)).toBe(X.id)
  })
})

describe('followPolicy: the walk from the first policy', SLOW, async () => {
  it('refuses a first policy that a reader of a policy refuses, and a first policy with another ID', async () => {
    const { A, C, first, X } = await transfer()
    await A.anchor(X)
    const logs = await logsOf(A, C)
    const walk = (o: Partial<Parameters<typeof followPolicy>[0]>) =>
      followPolicy({ first, records: [X.bytes], logs, project: PROJECT, branch: BRANCH, follow: [], ...o })
    expect(top(await walk({}))).toBe(X.id)
    // Threshold 0: a caller that uses the walk alone must never get `valid` from it.
    const zero = { ...first, threshold: 0 }
    expect(await walk({ first: { ...zero, id: await policyId(without(zero, 'id') as PolicyContent) } })).toEqual({
      status: 'invalid',
      reason: 'The first policy is not valid. The threshold is not a whole number from 1 to the number of owners.',
    })
    expect(await walk({ first: { ...first, id: 'policy1:' + '0'.repeat(64) } })).toEqual({
      status: 'invalid',
      reason: 'The first policy does not have the ID of its content.',
    })
    expect(await walk({ first: without(first, 'id') as OwnerPolicy })).toEqual({
      status: 'invalid',
      reason: 'The first policy does not have the ID of its content.',
    })
    expect(await walk({ first: { ...first, threshold: 2 } })).toMatchObject({
      status: 'invalid',
      reason: expect.stringMatching(/^The first policy is not valid\. /),
    })
    expect(await walk({ first: null as unknown as OwnerPolicy })).toEqual({
      status: 'invalid',
      reason: 'The first policy is not valid. The policy is not an object.',
    })
  })

  it('refuses a map of key logs where a key is not the person of its log', async () => {
    const { A, C, first, X } = await transfer()
    await A.anchor(X)
    const a = await A.state()
    const c = await C.state()
    const reason = 'The key logs of the reader are not a map of each person to their key log.'
    const walk = (logs: unknown) =>
      followPolicy({
        first,
        records: [X.bytes],
        logs: logs as ReadonlyMap<string, LogState>,
        project: PROJECT,
        branch: BRANCH,
        follow: [],
      })
    for (const logs of [
      new Map([
        [A.id, c],
        [C.id, a],
      ]),
      new Map([[C.id, a]]),
      new Map([[A.id, null]]),
      { [A.id]: a },
      null,
    ])
      expect(await walk(logs)).toEqual({ status: 'invalid', reason })
    expect(
      top(
        await walk(
          new Map([
            [A.id, a],
            [C.id, c],
          ]),
        ),
      ),
    ).toBe(X.id)
  })

  it('refuses a key log that is not in the form of a verified log, never with a crash (step 1 of the walk)', async () => {
    const { A, C, first, X } = await transfer()
    await A.anchor(X)
    const a = await A.state()
    const c = await C.state()
    const reason = 'The key logs of the reader are not a map of each person to their key log.'
    const walk = (edit: (log: LogState) => unknown, person: 'A' | 'C') =>
      followPolicy({
        first,
        records: [X.bytes],
        logs: new Map<string, unknown>([
          [A.id, person === 'A' ? edit(a) : a],
          [C.id, person === 'C' ? edit(c) : c],
        ]) as ReadonlyMap<string, LogState>,
        project: PROJECT,
        branch: BRANCH,
        follow: [],
      })
    const edits: ((log: LogState) => unknown)[] = [
      (log) => ({ ...log, entries: [...log.entries, null] }),
      (log) => ({ ...log, entries: 'entries' }),
      (log) => ({ ...log, entries: [] }),
      (log) => ({ ...log, entries: Array.from({ length: 129 }, () => log.entries[0]) }),
      (log) => ({ ...log, entries: log.entries.map((e) => ({ id: e.id })) }),
      (log) => ({ ...log, entries: log.entries.map((e) => ({ ...e, id: 7 })) }),
      (log) => ({ ...log, head: 7 }),
      (log) => ({ ...log, entries: log.entries.map((e) => ({ ...e, entry: { ...e.entry, anchors: 5 } })) }),
      (log) => ({ ...log, entries: log.entries.map((e) => ({ ...e, entry: { ...e.entry, anchors: [null] } })) }),
      // A hole in a list: `every` would skip it.
      (log) => ({
        ...log,
        entries: log.entries.map((e) => ({ ...e, entry: { ...e.entry, anchors: Object.assign([], { length: 1 }) } })),
      }),
      (log) => ({ ...log, entries: log.entries.map((e) => ({ ...e, entry: { ...e.entry, suites: null } })) }),
      (log) => ({ ...log, entries: log.entries.map((e) => ({ ...e, entry: { ...e.entry, devices: 'key' } })) }),
    ]
    for (const [i, edit] of edits.entries())
      for (const person of ['A', 'C'] as const)
        expect(await walk(edit, person), `edit ${i} of ${person}`).toEqual({ status: 'invalid', reason })
  })

  it('refuses a project or a branch that is not a name in the form NFC (step 1 of the walk)', async () => {
    const { A, C, first, X } = await transfer()
    await A.anchor(X)
    const logs = await logsOf(A, C)
    const reason = 'The project or the branch of the reader is not a name in the form NFC.'
    const walk = (o: { project?: unknown; branch?: unknown }) =>
      followPolicy({
        first,
        records: [X.bytes],
        logs,
        project: ('project' in o ? o.project : PROJECT) as string,
        branch: ('branch' in o ? o.branch : BRANCH) as string,
        follow: [],
      })
    // A record holds its texts in the form NFC, so a reader of another form would hold no change and stay at the
    // first policy: `valid` from a caller error.
    for (const o of [{ branch: 7 }, { branch: '' }, { branch: 'café' }, { project: null }, { project: 'a\nb' }])
      expect(await walk(o), JSON.stringify(o)).toEqual({ status: 'invalid', reason })
    expect(top(await walk({}))).toBe(X.id)
  })

  it('refuses a first policy with a version, a bad follow list and a bad checkpoint', async () => {
    const { first } = await transfer()
    const walk = (o: Partial<Parameters<typeof followPolicy>[0]>) =>
      followPolicy({ first, records: [], logs: new Map(), project: PROJECT, branch: BRANCH, follow: [], ...o })
    expect(await walk({ first: { ...first, version: 2, chain: first.id } })).toEqual({
      status: 'invalid',
      reason: 'The walk starts at the first policy of the project.',
    })
    const many = Array.from({ length: 17 }, (_, i) => stmt(String(i))).toSorted()
    for (const follow of [many, [stmt('a'), stmt('b')].toSorted().toReversed(), ['stmt1:short']])
      expect(await walk({ follow })).toEqual({ status: 'invalid', reason: 'The list follow is not valid.' })
    const badCheckpoints: unknown[] = [
      { id: stmt('r'), sequence: -1, rotation: null, segment: null },
      { id: 'release', sequence: 1, rotation: null, segment: null },
      { id: stmt('r'), sequence: 1 },
      { id: stmt('r'), sequence: 1, rotation: null, policy: first.id, segment: null },
      { id: stmt('r'), sequence: '1', rotation: null, segment: null },
      { id: stmt('r'), sequence: 1, rotation: 'stmt1:short', segment: null },
      'checkpoint',
      // The checkpoint of a scope, and the form before the segment: neither is a checkpoint of the plain walk.
      { id: stmt('r'), sequence: 1, rotation: null, segment: stmt('s') },
      { id: stmt('r'), sequence: 1, rotation: null },
      { id: stmt('r'), sequence: 1, rotation: null, segment: undefined },
    ]
    for (const checkpoint of badCheckpoints)
      expect(await walk({ checkpoint: checkpoint as Checkpoint })).toEqual({
        status: 'invalid',
        reason: 'The checkpoint of the reader is not valid.',
      })
    // The other side: the same checkpoint with `segment: null` passes the form (and the walk asks for its change).
    expect(await walk({ checkpoint: { id: stmt('r'), sequence: 1, rotation: null, segment: null } })).toMatchObject({
      status: 'valid',
    })
    for (const trustFollow of [['stmt1:short'], [stmt('a'), stmt('b')].toSorted().toReversed()])
      expect(await walk({ follow: [], trustFollow })).toEqual({
        status: 'invalid',
        reason: 'The list follow of the trust file is not valid.',
      })
    expect(await walk({ records: 'records' as unknown as Uint8Array[] })).toEqual({
      status: 'invalid',
      reason: 'The records of the reader are not a list.',
    })
    expect(await walk({ records: Array.from({ length: MAX_RECORDS + 1 }, () => new Uint8Array()) })).toMatchObject({
      status: 'cannot-verify',
    })
    expect(await walk({})).toEqual({
      status: 'valid',
      steps: [{ version: 1, policy: first, rotation: null, cut: null, warnings: [] }],
      pending: [],
      candidates: [],
    })
  })

  it('walks a transfer, a change after it, and keeps the warnings in the steps', async () => {
    const { A, C, first, s1, X } = await transfer()
    await A.anchor(X)
    const s2 = await stepOf(X)
    const D = await Person.make('D')
    const X3 = await change({ before: s2, owners: [C, D], threshold: 2, from: 20 })
    await C.anchor(X3)
    const X4 = await change({ before: await stepOf(X3), owners: [C, D], threshold: 1, from: 30 })
    await C.anchor(X4)
    await D.anchor(X4)
    const { walk } = await read({ first, trusted: [A.snap(), C.snap(), D.snap()], records: [X4, X, X3] })
    expect(walk.status).toBe('valid')
    if (walk.status !== 'valid') return
    expect(walk.steps.map((s) => s.rotation)).toEqual([null, X.id, X3.id, X4.id])
    expect(walk.steps[3]!.warnings).toEqual(['The number of owners who must sign a release goes down from 2 to 1.'])
    expect(walk.steps[0]).toEqual(s1)
  })

  it('ignores junk and the records of another branch before the count, and stops above 64 records', async () => {
    const { A, C, first, s1, X } = await transfer()
    await A.anchor(X)
    const trusted = [A.snap(), C.snap()]
    const junkRecords = Array.from({ length: 100 }, (_, i) => encodeRecord({ kind: 'junk', i }))
    const otherBranch = await resolve({ before: s1, keep: null, drop: [X.id], branch: 'dev' })
    const otherProject = await change({ before: s1, owners: [C], threshold: 1, from: 13, project: 'project1:q' })
    const dev = await change({ before: s1, owners: [C], threshold: 1, from: 13, branch: 'dev' })
    const a = await read({ first, trusted, records: [X, otherBranch, otherProject, dev, ...junkRecords] })
    expect(top(a.walk)).toBe(X.id)
    const many = await Promise.all(
      Array.from({ length: MAX_CHANGES + 1 }, (_, i) =>
        change({ before: s1, owners: [C], threshold: 1, from: 13 + i }),
      ),
    )
    expect((await read({ first, trusted, records: many })).walk).toEqual({
      status: 'cannot-verify',
      reason:
        'The reader got more than 64 changes of owners for branch main. This is the limit. Remove the owners files ' +
        'that do not belong.',
      need: [],
    })
  })

  it('gives the pending needs and the candidates of the next version', async () => {
    const { A, C, first, X } = await transfer()
    const old = A.snap()
    await A.anchor(X)
    const r = await read({ first, trusted: [old, C.snap()], records: [X] })
    expect(r.walk).toEqual({
      status: 'valid',
      steps: [firstStep(first)],
      pending: [{ kind: 'keylog', person: A.id, after: (await verified(old)).head }],
      candidates: [{ id: X.id, version: 2, from: 13 }],
    })
  })

  it('refuses a change whose cut goes back, and takes a first cut at release 0', async () => {
    for (const cut of [{ from: 12 }, { from: 13, effectiveAfter: stmt('other') }]) {
      const { A, C, first, X } = await transfer()
      await A.anchor(X)
      const D = await Person.make('D')
      const back = await change({ before: await stepOf(X), owners: [D], threshold: 1, ...cut })
      await C.anchor(back)
      // The change is valid alone, but it starts before the change before it.
      const logs = await logsOf(A, C, D)
      expect((await checkRotation(back.bytes, context(await stepOf(X), logs))).status).toBe('valid')
      const r = await read({ first, trusted: [A.snap(), C.snap(), D.snap()], records: [X, back] })
      expect(r.walk).toMatchObject({ status: 'valid', steps: [{}, { rotation: X.id }], candidates: [] })
    }
    const zero = await transfer()
    const Z = await change({ before: zero.s1, owners: [zero.C], threshold: 1, from: 0 })
    expect([Z.record.branch, Z.record.effectiveAfter, Z.record.from]).toEqual([BRANCH, null, 0])
    await zero.A.anchor(Z)
    const r3 = await read({ first: zero.first, trusted: [zero.A.snap(), zero.C.snap()], records: [Z] })
    expect(r3.walk).toMatchObject({ status: 'valid', steps: [{}, { cut: { effectiveAfter: null, from: 0 } }] })
  })

  it('stops at two valid changes of one version until the person follows one', async () => {
    const r = await removedRival()
    const trusted = [r.A.snap(), r.B.snap(), r.C.snap(), r.D.snap()]
    const rivals = [r.X.id, r.Y.id].toSorted()
    const stop = await read({ first: r.first, trusted, records: [r.X, r.Y] })
    expect(stop.walk).toEqual({
      status: 'conflict',
      version: 2,
      ids: rivals,
      reason:
        `2 changes of owners have version 2 for branch main: ${rivals.join(', ')}. Choose the one you accept: ` +
        'xpscapes owners follow <id>. If the owners of both changes agree, one resolve record can also decide. ' +
        'Do not trust a release under either change until then.',
    })
    const both = await read({ first: r.first, trusted, records: [r.X, r.Y], follow: rivals })
    expect(both.walk.status).toBe('conflict')
    const notRival = await read({ first: r.first, trusted, records: [r.X, r.Y], follow: [stmt('other')] })
    expect(notRival.walk.status).toBe('conflict')
    const picked = await read({ first: r.first, trusted, records: [r.X, r.Y], follow: [r.X.id] })
    expect(top(picked.walk)).toBe(r.X.id)
    expect(picked.walk.status === 'valid' && picked.walk.steps[1]!.warnings).toEqual([
      `2 changes of owners have version 2: ${rivals.join(', ')}. You follow ${r.X.id} because you chose it.`,
    ])
    const byTrust = await read({
      first: r.first,
      trusted,
      records: [r.X, r.Y],
      follow: [r.Y.id],
      trustFollow: [r.Y.id],
    })
    expect(byTrust.walk.status === 'valid' && byTrust.walk.steps[1]!.warnings[0]).toBe(
      `2 changes of owners have version 2: ${rivals.join(', ')}. You follow ${r.Y.id} because your trust file ` +
        'chooses it.',
    )
  })

  it('keeps a pick when a third rival comes, while it is the only follow ID among the rivals', async () => {
    const [A, B, F, C, D, E] = await Promise.all(['A', 'B', 'F', 'C', 'D', 'E'].map((n) => Person.make(n)))
    const first = await firstPolicy([A!, B!, F!], 1)
    const s1 = firstStep(first)
    const X = await change({ before: s1, owners: [C!], threshold: 1, from: 13 })
    const Y = await change({ before: s1, owners: [D!], threshold: 1, from: 13 })
    const Z = await change({ before: s1, owners: [E!], threshold: 1, from: 13 })
    await A!.anchor(X)
    await B!.anchor(Y)
    await F!.anchor(Z)
    const trusted = [A!, B!, F!, C!, D!, E!].map((p) => p.snap())
    const two = await read({ first, trusted, records: [X, Y], follow: [X.id] })
    expect(top(two.walk)).toBe(X.id)
    const three = await read({ first, trusted, records: [X, Y, Z], follow: [X.id] })
    expect(top(three.walk)).toBe(X.id)
    const rivals = [X.id, Y.id, Z.id].toSorted()
    expect(three.walk.status === 'valid' && three.walk.steps[1]!.warnings).toEqual([
      `3 changes of owners have version 2: ${rivals.join(', ')}. You follow ${X.id} because you chose it.`,
    ])
    expect((await read({ first, trusted, records: [X, Y, Z], follow: [X.id, Z.id].toSorted() })).walk.status).toBe(
      'conflict',
    )
  })

  it('lets one valid resolve decide a conflict, with keep and with keep null', async () => {
    const r = await removedRival()
    const R = await resolve({ before: r.s1, keep: r.X.id, drop: [r.Y.id] })
    for (const p of [r.A, r.B, r.C, r.D]) await p.anchor(R)
    const trusted = [r.A.snap(), r.B.snap(), r.C.snap(), r.D.snap()]
    expect(top((await read({ first: r.first, trusted, records: [r.X, r.Y, R] })).walk)).toBe(r.X.id)
    const q = await removedRival()
    const N = await resolve({ before: q.s1, keep: null, drop: [q.Y.id] })
    for (const p of [q.A, q.B, q.D]) await p.anchor(N)
    const t2 = [q.A.snap(), q.B.snap(), q.C.snap(), q.D.snap()]
    expect(top((await read({ first: q.first, trusted: t2, records: [q.X, q.Y, N] })).walk)).toBe(q.X.id)
  })

  it('stops at two valid resolves with different keeps until the person follows one', async () => {
    const r = await removedRival()
    const R1 = await resolve({ before: r.s1, keep: r.X.id, drop: [r.Y.id] })
    const R2 = await resolve({ before: r.s1, keep: r.Y.id, drop: [r.X.id] })
    for (const p of [r.A, r.B, r.C, r.D]) await p.anchor(R1, R2)
    const trusted = [r.A.snap(), r.B.snap(), r.C.snap(), r.D.snap()]
    const rivals = [R1.id, R2.id].toSorted()
    const stop = await read({ first: r.first, trusted, records: [r.X, r.Y, R1, R2] })
    expect(stop.walk).toEqual({
      status: 'conflict',
      version: 2,
      ids: rivals,
      reason:
        `Resolve records decide version 2 in different ways, or drop a change after which another change comes: ` +
        `${rivals.join(', ')}. No record can end this conflict. Choose one: xpscapes owners follow <id>.`,
    })
    const pick = await read({ first: r.first, trusted, records: [r.X, r.Y, R1, R2], follow: [R2.id] })
    expect(top(pick.walk)).toBe(r.Y.id)
    expect(pick.walk.status === 'valid' && pick.walk.steps[1]!.warnings).toEqual([
      `2 changes of owners have version 2: ${rivals.join(', ')}. You follow ${R2.id} because you chose it.`,
    ])
  })

  it('makes a resolve that drops a step with a valid next step a rival (CONTESTED)', async () => {
    // {A, B} 1 of 2. X2 by A (owners {A, C}), X3 by C (owners {C}) removes A. A and B drop X2: a conflict.
    const A = await Person.make('A')
    const B = await Person.make('B')
    const C = await Person.make('C')
    const first = await firstPolicy([A, B], 1)
    const s1 = firstStep(first)
    const X2 = await change({ before: s1, owners: [A, C], threshold: 1, from: 5 })
    await A.anchor(X2)
    const X3 = await change({ before: await stepOf(X2), owners: [C], threshold: 1, from: 9 })
    await C.anchor(X3)
    const R = await resolve({ before: s1, keep: null, drop: [X2.id] })
    await A.anchor(R)
    await B.anchor(R)
    const trusted = [A.snap(), B.snap(), C.snap()]
    const records = [X2, X3, R]
    const rivals = [R.id, X2.id].toSorted()
    expect((await read({ first, trusted, records })).walk).toMatchObject({
      status: 'conflict',
      version: 2,
      ids: rivals,
    })
    expect(top((await read({ first, trusted, records, follow: [X2.id] })).walk)).toBe(X3.id)
    const followR = await read({ first, trusted, records, follow: [R.id] })
    expect(top(followR.walk)).toBe(null)
    // A checkpoint under X3 after the person follows the resolve: the dropped text and a reset to X2's cut.
    const checkpoint = { id: relId(10)!, sequence: 10, rotation: X3.id, segment: null }
    expect((await read({ first, trusted, records, follow: [R.id], checkpoint })).walk).toEqual({
      status: 'cannot-verify',
      reason:
        `A resolve record drops the change of owners ${X2.id} that you accepted. Releases after release ` +
        `${relId(4)} are not valid. Run xpscapes verify --reset to go back to release ${relId(4)}.`,
      need: [],
      reset: { id: relId(4), sequence: 4, rotation: null, segment: null },
    })
  })

  it('answers step 5 when the change of the checkpoint is not on the walk', async () => {
    const r = await removedRival()
    const trusted = [r.A.snap(), r.B.snap(), r.C.snap(), r.D.snap()]
    const records = [r.X, r.Y]
    const underY = { id: relId(14)!, sequence: 14, rotation: r.Y.id, segment: null }
    const tail = ` Releases after release ${relId(12)} are not valid. Run xpscapes verify --reset to go back to release ${relId(12)}.`
    const reset = { id: relId(12), sequence: 12, rotation: null, segment: null }
    expect((await read({ first: r.first, trusted, records, follow: [r.X.id], checkpoint: underY })).walk).toEqual({
      status: 'cannot-verify',
      reason: `You accepted a release under the change of owners ${r.Y.id}, but you chose to follow ${r.X.id}.` + tail,
      need: [],
      reset,
    })
    // A conflict comes first, also with a checkpoint.
    expect((await read({ first: r.first, trusted, records, checkpoint: underY })).walk.status).toBe('conflict')
    // The approval of Y is not in the logs of this reader: Y no longer counts here.
    const fresh = await removedRival()
    const old = [fresh.A.snap(), fresh.C.snap(), fresh.D.snap()]
    const noLonger = await read({
      first: fresh.first,
      trusted: old,
      records: [fresh.X, fresh.Y],
      checkpoint: { id: relId(14)!, sequence: 14, rotation: fresh.Y.id, segment: null },
    })
    expect(noLonger.walk).toEqual({
      status: 'cannot-verify',
      reason:
        `The change of owners ${fresh.Y.id} that you accepted no longer counts here. Releases after release ` +
        `${relId(12)} are not valid. Run xpscapes verify --reset to go back to release ${relId(12)}.`,
      need: [],
      reset: { id: relId(12), sequence: 12, rotation: null, segment: null },
    })
    // A link of the chain that the reader does not hold.
    const missing = await read({
      first: r.first,
      trusted,
      records,
      follow: [r.X.id],
      checkpoint: { id: relId(30)!, sequence: 30, rotation: stmt('unknown'), segment: null },
    })
    expect(missing.walk).toEqual({
      status: 'cannot-verify',
      reason:
        'The change of owners of the last accepted release is not on the chain that you hold. Give the changes ' +
        'of owners from the first policy.',
      need: [{ kind: 'record', id: stmt('unknown') }],
    })
    // A resolve that drops the accepted change.
    const q = await removedRival()
    const R = await resolve({ before: q.s1, keep: null, drop: [q.X.id] })
    await q.A.anchor(R)
    await q.C.anchor(R)
    const dropped = await read({
      first: q.first,
      trusted: [q.A.snap(), q.B.snap(), q.C.snap()],
      records: [q.X, R],
      checkpoint: { id: relId(14)!, sequence: 14, rotation: q.X.id, segment: null },
    })
    expect(dropped.walk).toMatchObject({
      status: 'cannot-verify',
      reason: expect.stringMatching(/^A resolve record drops the change of owners/),
      reset: { id: relId(12), sequence: 12, rotation: null, segment: null },
    })
  })

  it('keeps the pick against a later resolve that lacks the owners of the pick, and obeys one that has them', async () => {
    const r = await removedRival()
    const R = await resolve({ before: r.s1, keep: r.Y.id, drop: [r.X.id] })
    await r.B.anchor(R)
    await r.D.anchor(R)
    const trusted = () => [r.A.snap(), r.B.snap(), r.C.snap(), r.D.snap()]
    const against = await read({ first: r.first, trusted: trusted(), records: [r.X, r.Y, R], follow: [r.X.id] })
    expect(top(against.walk)).toBe(r.X.id)
    await r.A.anchor(R)
    await r.C.anchor(R)
    const decided = await read({
      first: r.first,
      trusted: trusted(),
      records: [r.X, r.Y, R],
      follow: [r.X.id],
      checkpoint: { id: relId(14)!, sequence: 14, rotation: r.X.id, segment: null },
    })
    expect(decided.walk).toMatchObject({
      status: 'cannot-verify',
      reason: expect.stringMatching(/^A resolve record drops the change of owners/),
    })
  })

  it('does not let a removed owner take the project after the honest drop flow', async () => {
    // {A, B} 1 of 2. A approves W, drops it with a resolve, then approves X {A, C}. Later the removed B approves
    // Y {B} and a resolve that keeps Y and drops X.
    const [A, B, C, D] = await Promise.all(['A', 'B', 'C', 'D'].map((n) => Person.make(n)))
    const first = await firstPolicy([A!, B!], 1)
    const s1 = firstStep(first)
    const W = await change({ before: s1, owners: [A!, B!, D!], threshold: 1, from: 13 })
    await A!.anchor(W)
    const RW = await resolve({ before: s1, keep: null, drop: [W.id] })
    await A!.anchor(RW)
    const X = await change({ before: s1, owners: [A!, C!], threshold: 1, from: 13 })
    await A!.anchor(X)
    const trusted = () => [A!, B!, C!, D!].map((p) => p.snap())
    const honest = await read({ first, trusted: trusted(), records: [W, RW, X] })
    expect(top(honest.walk)).toBe(X.id)
    const Y = await change({ before: s1, owners: [B!], threshold: 1, from: 13 })
    const RY = await resolve({ before: s1, keep: Y.id, drop: [X.id] })
    await B!.anchor(Y, RY)
    const { walk } = await read({ first, trusted: trusted(), records: [W, RW, X, Y, RY] })
    expect(walk.status === 'conflict' || top(walk) === X.id).toBe(true)
  })

  it('does not depend on the order of the records or of the logs', async () => {
    const r = await removedRival()
    const E = await Person.make('E')
    const Z = await change({ before: r.s1, owners: [E], threshold: 1, from: 13 })
    const R = await resolve({ before: r.s1, keep: r.X.id, drop: [r.Y.id] })
    for (const p of [r.A, r.B, r.C]) await p.anchor(R)
    const records = [r.X.bytes, r.Y.bytes, Z.bytes, R.bytes, encodeRecord({ kind: 'junk' }), r.X.bytes]
    const states = [await r.A.state(), await r.B.state(), await r.C.state(), await r.D.state(), await E.state()]
    const answers = new Set<string>()
    for (let round = 0; round < 6; round++) {
      const order = <T>(list: T[]) => list.map((x, i) => [x, (i * 7 + round * 5) % list.length] as const)
      const shuffled = order(records)
        .toSorted((a, b) => a[1] - b[1])
        .map(([x]) => x)
      const logs = new Map(
        order(states)
          .toSorted((a, b) => b[1] - a[1])
          .map(([s]) => [s.person, s]),
      )
      for (const follow of [[], [r.X.id]]) {
        const walk = await followPolicy({
          first: r.first,
          records: shuffled,
          logs,
          project: PROJECT,
          branch: BRANCH,
          follow,
        })
        answers.add(follow.length + JSON.stringify(walk))
      }
    }
    expect(answers.size).toBe(2)
  })

  it('takes a log that the reader trusts and ignores a fork of it (L1)', async () => {
    const { A, C, first, X } = await transfer()
    await A.anchor(X)
    const forked = await A.fork(1)
    const r = await read({
      first,
      trusted: [A.snap(), C.snap()],
      offered: [{ log: forked, source: 'file one' }],
      records: [X],
    })
    expect(top(r.walk)).toBe(X.id)
    expect(r.merged.forked).toMatchObject([{ person: A.id, at: 1, kept: true, sources: ['file one'] }])
    const first2 = await read({ first, trusted: [C.snap()], offered: [A.snap(), forked], records: [X] })
    expect(first2.walk).toMatchObject({
      status: 'valid',
      steps: [{ version: 1 }],
      pending: [{ kind: 'keylog', person: A.id }],
    })
  })
})

describe('releaseFields: the policy fields of the next release', SLOW, async () => {
  const { A, C, first, X } = await transfer()
  await A.anchor(X)
  const { walk } = await read({ first, trusted: [A.snap(), C.snap()], records: [X] })
  const steps = walk.status === 'valid' ? walk.steps : []

  it('names the change in the first release under it and not later', () => {
    expect(releaseFields([firstStep(first)], null)).toEqual({ policy: first.id })
    expect(releaseFields(steps, { id: relId(12)!, sequence: 12, rotation: null })).toEqual({
      policy: steps[1]!.policy.id,
      policyVersion: 2,
      policyRotation: X.id,
    })
    expect(releaseFields(steps, { id: relId(13)!, sequence: 13, rotation: X.id })).toEqual({
      policy: steps[1]!.policy.id,
      policyVersion: 2,
    })
  })

  it('refuses a change that does not start right after the last accepted release', () => {
    expect(thrown(() => releaseFields(steps, { id: relId(14)!, sequence: 14, rotation: null }))).toBe(
      `The change of owners starts after release ${relId(12)}, but the last accepted release is ${relId(14)}. ` +
        'Make a resolve record that drops the change, then propose it again.',
    )
    expect(thrown(() => releaseFields(steps, null))).toBe(
      `The change of owners starts after release ${relId(12)}, but the last accepted release is none. ` +
        'Make a resolve record that drops the change, then propose it again.',
    )
  })
})

describe('the cost of a walk', { timeout: 600_000 }, async () => {
  it('walks 64 changes with 16 owners whose logs hold 128 entries of 64 anchors, far below a second', async () => {
    // Owners keep the same set; each change moves the threshold between 15 and 16. Each owner anchors each change
    // in its own entry, then fills the log with junk anchors in the slots of the changes, after its approvals.
    const owners = await Promise.all(Array.from({ length: 16 }, (_, i) => Person.make('O' + i)))
    const first = await firstPolicy(owners, 16)
    let before = firstStep(first)
    const changes: Rec<PolicyRotation>[] = []
    for (let i = 0; i < MAX_CHANGES; i++) {
      const X = await change({ before, owners, threshold: i % 2 ? 16 : 15, from: i + 1 })
      changes.push(X)
      before = await stepOf(X)
    }
    for (const p of owners) {
      for (const X of changes) await p.anchor(X)
      for (let e = p.log.length; e < 128; e++)
        await p.append({
          anchors: Array.from({ length: 64 }, (_, j) => ({
            id: stmt(`${p.label} ${e} ${j}`),
            slot: changes[(e * 64 + j) % changes.length]!.slot,
          })),
        })
    }
    const others = await Promise.all(Array.from({ length: 48 }, (_, i) => Person.make('P' + i)))
    const logs = new Map<string, LogState>()
    for (const p of [...owners, ...others]) logs.set(p.id, await p.state())
    expect(logs.get(owners[0]!.id)!.entries).toHaveLength(128)
    const records = changes.map((c) => c.bytes)
    const started = performance.now()
    const walk = await followPolicy({ first, records, logs, project: PROJECT, branch: BRANCH, follow: [] })
    const took = performance.now() - started
    print(`A walk of 64 changes, 16 owners, 64 logs of 128 entries: ${took.toFixed(0)} ms.`)
    expect(walk.status === 'valid' && walk.steps).toHaveLength(65)
    expect(took).toBeLessThan(1_000)
  })
})

describe('the helpers of the test world', SLOW, async () => {
  it('make logs that verifyLog accepts, also after anchors, forks and new recovery keys', async () => {
    const { A, X } = await transfer()
    await A.anchor(X)
    const thief = await A.rotateRecovery()
    await A.setDevices([testKey('sk-ed25519')])
    expect((await A.state()).entries).toHaveLength(4)
    expect((await verifyLog(await A.fork(1, { signer: thief }))).status).toBe('valid')
    const offered = [{ state: await verified(await A.fork(2)), source: 'x' }]
    expect(mergeLogs(new Map([[A.id, await A.state()]]), offered).forked).toHaveLength(1)
    expect(encodeEntry((await A.state()).entries[1]!.entry).byteLength).toBeGreaterThan(0)
  })
})
