/**
 * The scenarios of the model of the change of owners, with real keys, real key logs and real record bytes.
 * Each test says its scenario in plain words and checks the outcome that the specification promises, with
 * `verifyRelease` (docs/packages/protocol/policy-change.md) where the scenario reads a release.
 */
import { describe, expect, it } from 'vitest'
import {
  commitment,
  encodeEntry,
  KEYLOG_NAMESPACE,
  mergeLogs,
  verifyLog,
  type Entry,
} from '../../identity/_domain/keylog.ts'
import { testKey } from '../../identity/_domain/testing.ts'
import { NEVER_FOR_AGENTS } from '../../people/_domain/records.ts'
import { encodeRecord, recordId, type Value } from './record.ts'
import { policyId, type PolicyContent } from './policy.ts'
import { encodeRelease, RELEASE_NAMESPACE, verifyRelease, type Release, type ReleaseSignature } from './release.ts'
import {
  checkResolve,
  checkRotation,
  followPolicy,
  ROTATION_NAMESPACE,
  type Checkpoint,
  type PolicyRotation,
  type Step,
  type Walk,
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
  recOf,
  relId,
  removedRival,
  resolve,
  stepOf,
  stmt,
  top,
  transfer,
  verified,
  type Rec,
} from './rotation.testing.ts'

/** Many keys and signatures: a generous limit for a shared computer. */
const SLOW = { timeout: 120_000 }

const make = (...labels: string[]) => Promise.all(labels.map((label) => Person.make(label)))
const at = (sequence: number, rotation: string | null): Checkpoint => ({
  id: relId(sequence)!,
  sequence,
  segment: null,
  rotation,
})
/** The tail of each text of step 5 of the walk. */
const tail = (sequence: number) =>
  ` Releases after release ${relId(sequence)} are not valid. Run xpscapes verify --reset to go back to release ` +
  `${relId(sequence)}.`
const conflictText = (ids: string[]) =>
  `${ids.length} changes of owners have version 2 for branch ${BRANCH}: ${ids.toSorted().join(', ')}. Choose the ` +
  'one you accept: xpscapes owners follow <id>. If the owners of both changes agree, one resolve record can also ' +
  'decide. Do not trust a release under either change until then.'
const resolveConflict = (ids: string[]) =>
  `Resolve records decide version 2 in different ways, or drop a change after which another change comes: ` +
  `${ids.toSorted().join(', ')}. No record can end this conflict. Choose one: xpscapes owners follow <id>.`
const followText = (rivals: string[], pick: string) =>
  `${rivals.length} changes of owners have version 2: ${rivals.toSorted().join(', ')}. You follow ${pick} because ` +
  'you chose it.'
/** Anchor items of `n` IDs that no record has. */
const items = (n: number) => Array.from({ length: n }, (_, i) => junk(stmt('item ' + i)))
const steps = (walk: Walk) => (walk.status === 'valid' ? walk.steps.length : 0)

/** Step `i` of a valid walk (`-1`: the top step). */
function stepAt(walk: Walk, i: number): Step {
  if (walk.status !== 'valid') throw new Error(`The walk is ${walk.status}.`)
  return walk.steps.at(i)!
}

/** A release of this world, signed by each device of each signer (the model's `release`). */
async function released(sequence: number, step: Step, signers: Person[], fields: Partial<Release> = {}) {
  const record: Release = {
    v: 1,
    kind: 'release',
    project: PROJECT,
    branch: BRANCH,
    commit: { algorithm: 'sha1', id: 'a'.repeat(40) },
    manifest: 'sha256:' + 'b'.repeat(64),
    previous: relId(sequence === 0 ? null : sequence - 1),
    sequence,
    policy: step.policy.id,
    signers: await Promise.all(signers.map(async (p) => ({ person: p.id, keylog: await p.head() }))),
  }
  if (step.version >= 2) record.policyVersion = step.version
  if (step.cut?.from === sequence && step.rotation !== null) record.policyRotation = step.rotation
  const bytes = encodeRelease({ ...record, ...fields })
  const signatures: ReleaseSignature[] = []
  for (const p of signers)
    for (const device of p.devices)
      signatures.push({ person: p.id, key: device.publicKey, signature: await device.sign(bytes, RELEASE_NAMESPACE) })
  return { bytes, id: await recordId('stmt1', bytes), signatures }
}

/** `verifyRelease` of a release for one reader of this world (a valid walk), as each caller of the walk does. */
async function check(
  r: Awaited<ReturnType<typeof read>>,
  release: Awaited<ReturnType<typeof released>>,
  records: Rec[],
  checkpoint?: Checkpoint,
) {
  if (r.walk.status !== 'valid') throw new Error(`The walk is ${r.walk.status}.`)
  return verifyRelease(release.bytes, release.signatures, {
    steps: r.walk.steps,
    logs: r.merged.logs,
    pending: r.walk.pending,
    candidates: r.walk.candidates,
    records: records.map((x) => x.bytes),
    ...(checkpoint ? { checkpoint } : {}),
  })
}

describe('the attacks on a change of owners', SLOW, () => {
  it('a thief of a device writes a change', async () => {
    const device = testKey()
    const A = await Person.make('A', [device])
    const C = await Person.make('C')
    const first = await firstPolicy([A], 1)
    const X = await change({ before: firstStep(first), owners: [C], threshold: 1, from: 13 })
    // Only the rotation key that entry 0 committed can write entry 1.
    const bad = [...A.log, await A.entryAfter(1, { anchors: [X], signer: device })]
    expect(await verifyLog(bad)).toMatchObject({ status: 'invalid', at: 1 })
    // The caller never merges a copy that is not valid, so X has no anchor.
    const { walk } = await read({ first, trusted: [A.snap(), C.snap()], records: [X] })
    expect(walk).toMatchObject({ status: 'valid', candidates: [{ id: X.id, version: 2, from: 13 }] })
    expect(steps(walk)).toBe(1)
  })

  it('a device removed later', async () => {
    const { A, C, first, X } = await transfer()
    await A.anchor(X)
    await A.setDevices([testKey()])
    await C.setDevices([testKey()])
    const { walk } = await read({ first, trusted: [A.snap(), C.snap()], records: [X] })
    expect(top(walk)).toBe(X.id)
  })

  it('a thief of one rotation key under 2 of 3', async () => {
    const [A, B, D, E] = await make('A', 'B', 'D', 'E')
    const first = await firstPolicy([A!, B!, D!], 2)
    const Y = await change({ before: firstStep(first), owners: [E!], threshold: 1, from: 5 })
    const trustedA = A!.snap()
    // The thief holds the rotation key that entry 0 committed and continues the log.
    const thief = A!.nextKeys[0]!
    const cont = [...A!.log, await A!.entryAfter(1, { anchors: [Y], signer: thief })]
    const r1 = await read({
      first,
      trusted: [trustedA, B!.snap(), D!.snap(), E!.snap()],
      offered: [cont],
      records: [Y],
    })
    expect(r1.merged.logs.get(A!.id)!.entries).toHaveLength(2)
    expect(steps(r1.walk)).toBe(1)
    // A has a new rotation key; the thief forks the log with the old one.
    await A!.rotateRecovery()
    const forked = await A!.fork(1, { anchors: [Y], signer: thief })
    const r2 = await read({
      first,
      trusted: [A!.snap(), B!.snap(), D!.snap(), E!.snap()],
      offered: [forked],
      records: [Y],
    })
    expect(steps(r2.walk)).toBe(1)
    expect(r2.merged.forked).toMatchObject([{ person: A!.id, at: 1, kept: true }])
  })

  it('a replay on another project or branch', async () => {
    const { A, C, first, s1 } = await transfer()
    const Xp = await change({ before: s1, owners: [C], threshold: 1, from: 13, project: 'project1:other' })
    const Xb = await change({ before: s1, owners: [C], threshold: 1, from: 13, branch: 'dev' })
    await A.anchor(Xp, Xb)
    const logs = await logsOf(A, C)
    expect(await checkRotation(Xp.bytes, context(s1, logs))).toEqual({
      status: 'invalid',
      reason: 'The change of owners is for another project.',
    })
    expect(await checkRotation(Xb.bytes, context(s1, logs))).toEqual({
      status: 'invalid',
      reason: 'The change of owners is not for this branch.',
    })
    const Rdev = await resolve({ before: s1, keep: null, drop: [Xb.id], branch: 'dev' })
    const { walk } = await read({ first, trusted: [A.snap(), C.snap()], records: [Xp, Xb, Rdev] })
    expect(walk).toEqual({ status: 'valid', steps: [s1], pending: [], candidates: [] })
  })

  it('a reorder, the floors of a policy, and a change of nothing', async () => {
    const [A, C] = await make('A', 'C')
    const first = await firstPolicy([A!], 1, { requireAttested: true })
    const s1 = firstStep(first)
    // A policy writes no `requireAttested: false` (policyProblem refuses it): an absent flag turns it off.
    const off = await change({ before: s1, owners: [A!], threshold: 1, from: 3 })
    const same = await change({ before: s1, owners: [A!], threshold: 1, from: 3, extra: { requireAttested: true } })
    const fake = { ...s1, version: 2, rotation: stmt('v2') }
    const skip = await change({
      before: fake,
      owners: [C!],
      threshold: 1,
      from: 3,
      previousPolicy: 'policy1:' + '1'.repeat(64),
    })
    await A!.anchor(off, same, skip)
    const logs = await logsOf(A!, C!)
    expect(await checkRotation(off.bytes, context(s1, logs))).toEqual({
      status: 'invalid',
      reason: 'The change turns off requireAttested. A change can never turn it off.',
    })
    expect(await checkRotation(same.bytes, context(s1, logs))).toEqual({
      status: 'invalid',
      reason: 'The change does not change the policy.',
    })
    expect(await checkRotation(skip.bytes, context(s1, logs))).toEqual({
      status: 'invalid',
      reason: 'The change of owners does not come after the policy that this reader holds.',
    })
    const { walk } = await read({ first, trusted: [A!.snap(), C!.snap()], records: [skip] })
    expect(walk).toEqual({ status: 'valid', steps: [s1], pending: [], candidates: [] })
  })

  it('a quiet drop of the threshold', async () => {
    const [A, B] = await make('A', 'B')
    const first = await firstPolicy([A!, B!], 2)
    const X = await change({ before: firstStep(first), owners: [A!, B!], threshold: 1, from: 5 })
    await A!.anchor(X)
    await B!.anchor(X)
    const r = await read({ first, trusted: [A!.snap(), B!.snap()], records: [X] })
    const { walk } = r
    expect(top(walk)).toBe(X.id)
    const drop = 'The number of owners who must sign a release goes down from 2 to 1.'
    expect(walk.status === 'valid' && walk.steps[1]!.warnings).toEqual([drop])
    // The verified answer carries the warning.
    const rel = await released(5, stepAt(walk, 1), [A!])
    expect(await check(r, rel, [X])).toMatchObject({ status: 'verified', warnings: [drop] })
  })

  it('a removed owner signs under the policy before, after the cut', async () => {
    const { A, B, C, first, s1, X } = await removedRival()
    const r = await read({ first, trusted: [A.snap(), B.snap(), C.snap()], records: [X] })
    const { walk } = r
    expect(top(walk)).toBe(X.id)
    expect(walk.status === 'valid' && walk.steps[1]!.cut).toEqual({ effectiveAfter: relId(12), from: 13 })
    // Row 10: B's release at 14 under the policy before, at first contact and with a checkpoint.
    const rel = await released(14, s1, [B])
    const row10 = 'The owners changed the ownership policy at release 13. This release is under the policy before.'
    expect(await check(r, rel, [X])).toMatchObject({ status: 'invalid', reason: row10 })
    expect(await check(r, rel, [X], at(12, null))).toMatchObject({ status: 'invalid', reason: row10 })
  })

  it('the first release skips a change or names another, and a later release names one', async () => {
    const { A, C, first, X } = await transfer()
    await A.anchor(X)
    const r = await read({ first, trusted: [A.snap(), C.snap()], records: [X] })
    const { walk } = r
    expect(walk.status === 'valid' && walk.steps[1]).toMatchObject({
      version: 2,
      rotation: X.id,
      cut: { effectiveAfter: relId(12), from: 13 },
    })
    const T = stepAt(walk, 1)
    // Rows 11, 12 and 13.
    expect(await check(r, await released(12, T, [C]), [X])).toMatchObject({ status: 'invalid' })
    const other = await released(13, T, [C], { policyRotation: 'stmt1:' + 'a'.repeat(64) })
    expect(await check(r, other, [X])).toMatchObject({ status: 'invalid' })
    expect(await check(r, await released(13, T, [C], { previous: relId(11) }), [X])).toMatchObject({
      status: 'invalid',
    })
    expect(await check(r, await released(14, T, [C], { policyRotation: X.id }), [X])).toMatchObject({
      status: 'invalid',
    })
    expect(await check(r, await released(13, T, [C]), [X])).toMatchObject({ status: 'verified' })
  })

  it('a release signed only by new owners', async () => {
    const { A, C, first, X } = await transfer()
    await A.anchor(X)
    const r = await read({ first, trusted: [A.snap(), C.snap()], records: [X] })
    const { walk } = r
    expect(walk.status === 'valid' && walk.steps[1]!.policy.owners).toEqual([C.id])
    const rel = await released(13, stepAt(walk, 1), [C])
    expect(await check(r, rel, [X])).toMatchObject({ status: 'verified', rotation: X.id })
  })

  it('a forged high policyVersion', async () => {
    const { A, B, C, first, s1, X } = await removedRival()
    const E = await Person.make('E')
    const r = await read({ first, trusted: [A.snap(), B.snap(), C.snap()], records: [X] })
    expect(r.walk.status === 'valid' && r.walk.steps.at(-1)!.version).toBe(2)
    // Row 8 (a good signature of B) and row 4 (E has no log here): cannot-verify, never verified (limit).
    for (const signer of [B, E]) {
      const rel = await released(20, s1, [signer], { policyVersion: 99, policy: 'policy1:' + '9'.repeat(64) })
      expect(await check(r, rel, [X]), signer.label).toMatchObject({
        status: 'cannot-verify',
        need: [{ kind: 'change', version: 3 }],
      })
    }
  })

  it('a new owner withholds a join', async () => {
    const { A, C, s1 } = await transfer()
    const proposal = await change({ before: s1, owners: [C], threshold: 1, from: 13, joiners: [] })
    await A.anchor(proposal)
    const joined = await change({ before: s1, owners: [C], threshold: 1, from: 13 })
    const logs = await logsOf(A, C)
    expect(await checkRotation(proposal.bytes, context(s1, logs))).toEqual({
      status: 'invalid',
      reason: `The new owner ${C.id} did not join the change.`,
    })
    expect(await checkRotation(joined.bytes, context(s1, logs))).toEqual({
      status: 'cannot-verify',
      reason:
        '0 of 1 owners of the policy before approved the change in their key logs. The reader needs newer key ' +
        `logs of: ${A.id}.`,
      need: [{ kind: 'keylog', person: A.id, after: await A.head() }],
    })
  })

  it('two honest proposals', async () => {
    const r = await removedRival()
    const all = () => [r.A.snap(), r.B.snap(), r.C.snap(), r.D.snap()]
    const a1 = await read({ first: r.first, trusted: all(), records: [r.X, r.Y] })
    expect(a1.walk).toEqual({
      status: 'conflict',
      version: 2,
      ids: [r.X.id, r.Y.id].toSorted(),
      reason: conflictText([r.X.id, r.Y.id]),
    })
    const R = await resolve({ before: r.s1, keep: r.X.id, drop: [r.Y.id] })
    for (const p of [r.A, r.B, r.C, r.D]) await p.anchor(R)
    const a2 = await read({ first: r.first, trusted: all(), records: [r.X, r.Y, R] })
    expect(top(a2.walk)).toBe(r.X.id)
    // The same approver: the second approval does not count.
    const t = await transfer()
    const D = await Person.make('D')
    const Y2 = await change({ before: t.s1, owners: [D], threshold: 1, from: 13 })
    await t.A.anchor(t.X)
    await t.A.anchor(Y2)
    const a3 = await read({ first: t.first, trusted: [t.A.snap(), t.C.snap(), D.snap()], records: [t.X, Y2] })
    expect(top(a3.walk)).toBe(t.X.id)
  })

  it('the old threshold anchors a rival', async () => {
    const t = await transfer()
    const D = await Person.make('D')
    const Y = await change({ before: t.s1, owners: [D], threshold: 1, from: 13 })
    await t.A.anchor(t.X)
    await t.A.anchor(Y)
    const a = await read({ first: t.first, trusted: [t.A.snap(), t.C.snap(), D.snap()], records: [t.X, Y] })
    expect(top(a.walk)).toBe(t.X.id)
    const r = await removedRival()
    const trusted = [r.A.snap(), r.B.snap(), r.C.snap(), r.D.snap()]
    const b1 = await read({ first: r.first, trusted, records: [r.X, r.Y] })
    expect(b1.walk.status).toBe('conflict')
    const b2 = await read({ first: r.first, trusted, records: [r.X, r.Y], follow: [r.X.id] })
    expect(top(b2.walk)).toBe(r.X.id)
  })

  it('an old owner drops a change in use (a reclaim after a transfer)', async () => {
    const t = await transfer()
    const D = await Person.make('D')
    const Y = await change({ before: t.s1, owners: [D], threshold: 1, from: 13 })
    await t.A.anchor(t.X)
    const R1 = await resolve({ before: t.s1, keep: null, drop: [t.X.id] })
    const R2 = await resolve({ before: t.s1, keep: Y.id, drop: [t.X.id] })
    await t.A.anchor(Y, R1, R2)
    await D.anchor(R2)
    const a = await read({
      first: t.first,
      trusted: [t.A.snap(), t.C.snap(), D.snap()],
      records: [t.X, Y, R1, R2],
    })
    expect(top(a.walk)).toBe(t.X.id)
  })

  it('a resolve drops the accepted change', async () => {
    const r = await removedRival()
    const R = await resolve({ before: r.s1, keep: null, drop: [r.X.id] })
    await r.A.anchor(R)
    await r.C.anchor(R)
    const a = await read({
      first: r.first,
      trusted: [r.A.snap(), r.B.snap(), r.C.snap()],
      records: [r.X, R],
      checkpoint: at(14, r.X.id),
    })
    expect(a.walk).toEqual({
      status: 'cannot-verify',
      reason: `A resolve record drops the change of owners ${r.X.id} that you accepted.` + tail(12),
      need: [],
      reset: at(12, null),
    })
  })

  it('a stale change: the checkpoint is past the cut', async () => {
    const { A, C, first, X } = await transfer()
    await A.anchor(X)
    const r = await read({ first, trusted: [A.snap(), C.snap()], records: [X], checkpoint: at(14, null) })
    expect(top(r.walk)).toBe(X.id)
    // Row 7.
    const rel = await released(15, stepAt(r.walk, 1), [C])
    expect(await check(r, rel, [X], at(14, null))).toMatchObject({ status: 'invalid', freshness: 'conflict' })
  })

  it('a node withholds the change', async () => {
    const { A, C, first, X } = await transfer()
    await A.anchor(X)
    const r0 = await read({ first, trusted: [A.snap(), C.snap()], records: [] })
    expect(steps(r0.walk)).toBe(1)
    // Limit: without the change the release 13 of A under the policy before verifies.
    const v0 = await released(13, stepAt(r0.walk, 0), [A])
    expect(await check(r0, v0, [])).toMatchObject({ status: 'verified' })
    const r1 = await read({ first, trusted: [A.snap(), C.snap()], records: [X], checkpoint: at(13, null) })
    expect(top(r1.walk)).toBe(X.id)
    // Then row 7 refuses the next release.
    const v1 = await released(14, stepAt(r1.walk, 1), [C])
    expect(await check(r1, v1, [X], at(13, null))).toMatchObject({ status: 'invalid', freshness: 'conflict' })
  })

  it('a node withholds a newer key log of an approver', async () => {
    const { A, C, first, X } = await transfer()
    const old = A.snap()
    const head = await A.head()
    const rel = await released(13, firstStep(first), [A])
    await A.anchor(X)
    const r = await read({ first, trusted: [old, C.snap()], records: [X] })
    expect(r.walk).toEqual({
      status: 'valid',
      steps: [firstStep(first)],
      pending: [{ kind: 'keylog', person: A.id, after: head }],
      candidates: [{ id: X.id, version: 2, from: 13 }],
    })
    // Row 16 warns on a release at or after the pending cut, with the need.
    const v = await check(r, rel, [X])
    expect(v).toMatchObject({ status: 'verified', need: [{ kind: 'keylog', person: A.id, after: head }] })
    expect(v.warnings!.some((w) => w.includes('may start'))).toBe(true)
  })

  it('junk records', async () => {
    const { A, C, first, s1, X } = await transfer()
    await A.anchor(X)
    const junkRecords = Array.from({ length: 100 }, (_, i) =>
      i % 2 ? encodeRecord({ kind: 'junk', i }) : new Uint8Array([i, 1, 2, 3]),
    )
    const a = await read({ first, trusted: [A.snap(), C.snap()], records: [X, ...junkRecords] })
    expect(top(a.walk)).toBe(X.id)
    const many = await Promise.all(
      Array.from({ length: 65 }, (_, i) => change({ before: s1, owners: [C], threshold: 1, from: 13 + i })),
    )
    const b = await read({ first, trusted: [A.snap(), C.snap()], records: many })
    expect(b.walk).toEqual({
      status: 'cannot-verify',
      reason:
        `The reader got more than 64 changes of owners for branch ${BRANCH}. This is the limit. Remove the ` +
        'owners files that do not belong.',
      need: [],
    })
  })

  it('a program writes a policy with a version, or an unanchored change', async () => {
    const { A, C, first, X } = await transfer()
    const a = await followPolicy({
      first: { ...first, version: 2, chain: first.id },
      records: [],
      logs: new Map(),
      project: PROJECT,
      branch: BRANCH,
      follow: [],
    })
    expect(a).toEqual({ status: 'invalid', reason: 'The walk starts at the first policy of the project.' })
    const b = await read({ first, trusted: [A.snap(), C.snap()], records: [X] })
    expect(b.walk.status === 'valid' && [b.walk.steps.length, b.walk.pending.length]).toEqual([1, 1])
  })

  it('an agent statement of kind policy-rotate', () => {
    // Out of the model; the protocol expresses it in the list of kinds that an agent can never sign.
    expect(NEVER_FOR_AGENTS).toEqual(expect.arrayContaining(['policy-rotate', 'policy-resolve']))
  })

  it('an anchor in an inception, two times, unsorted; a join replayed', async () => {
    const device = testKey()
    const recovery = testKey('sk-ed25519')
    const entry: Entry = {
      v: 1,
      kind: 'inception',
      seq: 0,
      previous: null,
      devices: [device.publicKey],
      next: [await commitment(recovery.publicKey)],
      reveal: null,
      retain: [],
      suites: ['ssh-ed25519'],
      anchors: [junk(stmt('a'))],
    }
    const bytes = encodeEntry(entry)
    expect(await verifyLog([{ bytes, signatures: [device.sign(bytes, KEYLOG_NAMESPACE)] }])).toMatchObject({
      status: 'invalid',
      reason: 'The first entry cannot anchor a record. Only a rotation key can.',
    })
    const [twice, unsorted] = await make('twice', 'unsorted')
    await twice!.anchor(junk(stmt('a')))
    await twice!.anchor(junk(stmt('a')))
    expect(await verifyLog(twice!.log)).toMatchObject({
      status: 'invalid',
      reason: 'The key log anchors one record twice.',
    })
    const descending = [junk(stmt('a')), junk(stmt('b'))].toSorted((x, y) => (x.id < y.id ? 1 : -1))
    const bad = await unsorted!.entryAfter(1, { edit: (e) => ({ ...e, anchors: descending }) })
    expect(await verifyLog([...unsorted!.log, bad])).toMatchObject({
      status: 'invalid',
      reason: 'The entry does not have the fields of a key log entry.',
    })
    // A join of another change, put into X: its signature is over other bytes.
    const t = await transfer()
    const other = await change({ before: t.s1, owners: [t.C], threshold: 1, from: 20 })
    const replay = await recOf({ ...t.X.record, joins: other.record.joins })
    await t.A.anchor(replay)
    expect(await checkRotation(replay.bytes, context(t.s1, await logsOf(t.A, t.C)))).toEqual({
      status: 'invalid',
      reason: `The new owner ${t.C.id} did not sign the change with a device for each suite.`,
    })
  })

  it.todo('A23 plain recovery key file; public re-committed key (a limit of key storage, no rule of the walk)')

  it('the limit of 128 entries', async () => {
    const [A, B] = await make('A', 'B')
    for (let i = 1; i < 128; i++) await A!.append()
    expect(mergeLogs(new Map([[A!.id, await A!.state()]]), []).logs.get(A!.id)!.entries).toHaveLength(128)
    await A!.append()
    // verifyLog refuses a log of 129 entries before any work. `mergeLogs` keeps its own limit and text for a state
    // that a caller gives.
    expect(await verifyLog(A!.log)).toEqual({
      status: 'invalid',
      at: 128,
      reason: 'The key log has more than 128 entries.',
    })
    const state = await verified(A!.log.slice(0, 128))
    const extra = { id: 'keylog1:' + 'f'.repeat(64), entry: state.entries[0]!.entry }
    const long = { ...state, head: extra.id, entries: [...state.entries, extra] }
    expect(long.entries).toHaveLength(129)
    expect(() => mergeLogs(new Map([[A!.id, long]]), [])).toThrow('A copy of a key log must have 1 to 128 entries.')
    expect(() => mergeLogs(new Map(), [{ state: long, source: 'file' }])).toThrow(
      'A copy of a key log must have 1 to 128 entries.',
    )
    await B!.anchor(...items(64))
    expect((await verifyLog(B!.log)).status).toBe('valid')
    const over = await B!.entryAfter(2, { anchors: items(65).map((item) => ({ ...item, id: stmt('o' + item.id) })) })
    expect(await verifyLog([...B!.log, over])).toMatchObject({
      status: 'invalid',
      reason: 'The entry does not have the fields of a key log entry.',
    })
  })

  it('a person forks their own log', async () => {
    const { A, C, first, X } = await transfer()
    const c1 = await A.fork(1, { anchors: [X] })
    const c2 = await A.fork(1)
    const r1 = await read({ first, trusted: [c1, C.snap()], offered: [c2], records: [X] })
    const r2 = await read({ first, trusted: [c2, C.snap()], offered: [c1], records: [X] })
    expect(top(r1.walk)).toBe(X.id)
    expect(r1.merged.forked).toHaveLength(1)
    expect(top(r2.walk)).toBe(null)
  })

  it('a thief of a removed device signs a join at an old head', async () => {
    const [A, C] = await make('A', 'C')
    const first = await firstPolicy([A!], 1)
    // The join names the head of C at entry 0. C removes that device later.
    const X = await change({ before: firstStep(first), owners: [C!], threshold: 1, from: 5 })
    await C!.setDevices([testKey()])
    await A!.anchor(X)
    const r = await read({ first, trusted: [A!.snap(), C!.snap()], records: [X] })
    expect(top(r.walk)).toBe(X.id)
  })

  it('a threshold raised to all owners', async () => {
    const [A, B] = await make('A', 'B')
    const first = await firstPolicy([A!, B!], 1)
    const X = await change({ before: firstStep(first), owners: [A!, B!], threshold: 2, from: 3 })
    await A!.anchor(X)
    const r = await read({ first, trusted: [A!.snap(), B!.snap()], records: [X] })
    expect(top(r.walk)).toBe(X.id)
  })

  it.todo('A28 removed owner adds a branch on the node (a route of the node, not of the walk)')

  it("a thief of an OLD recovery key after A -> C writes k+1'", async () => {
    const { A, C, first, X } = await transfer()
    await A.anchor(X)
    const thief = await A.rotateRecovery()
    expect(thief).toBe(A.nextKeys[0])
    const f = await A.fork(1, { signer: thief })
    const r1 = await read({ first, trusted: [A.snap(), C.snap()], offered: [f], records: [X] })
    expect(top(r1.walk)).toBe(X.id)
    expect(r1.merged.forked).toMatchObject([{ at: 1, kept: true }])
    const r2 = await read({ first, trusted: [C.snap()], offered: [A.snap(), f], records: [X] })
    expect(top(r2.walk)).toBe(null)
    expect(r2.merged.forked).toMatchObject([{ at: 1, kept: false }])
    expect(r2.merged.logs.has(A.id)).toBe(false)
  })

  it('a new reader gets only the forked copy first', async () => {
    const { A, C, first, s1, X } = await transfer()
    const D = await Person.make('D')
    const Y = await change({ before: s1, owners: [D], threshold: 1, from: 13 })
    await A.anchor(X)
    const f = await A.fork(1, { anchors: [Y] })
    const r1 = await read({ first, trusted: [], offered: [f, C.snap(), D.snap()], records: [X, Y] })
    expect(top(r1.walk)).toBe(Y.id)
    const r2 = await read({ first, trusted: [], offered: [f, A.snap(), C.snap(), D.snap()], records: [X, Y] })
    expect(top(r2.walk)).toBe(null)
  })

  it('a burned approval of another person; an anchor of Y, then of X', async () => {
    const r = await removedRival()
    // B anchors X after Y in the log of B: the approval of A does not change.
    await r.B.anchor(r.X)
    const a = await read({
      first: r.first,
      trusted: [r.A.snap(), r.B.snap(), r.C.snap(), r.D.snap()],
      records: [r.X, r.Y],
      follow: [r.X.id],
    })
    expect(top(a.walk)).toBe(r.X.id)
    const t = await transfer()
    const D = await Person.make('D')
    const Y = await change({ before: t.s1, owners: [D], threshold: 1, from: 13 })
    await t.A.anchor(Y)
    await t.A.anchor(t.X)
    const trusted = () => [t.A.snap(), t.C.snap(), D.snap()]
    const lacks = await read({ first: t.first, trusted: trusted(), records: [t.X] })
    expect(top(lacks.walk)).toBe(null)
    const holds = await read({ first: t.first, trusted: trusted(), records: [t.X, Y] })
    expect(top(holds.walk)).toBe(Y.id)
  })

  it('a program or a node writes follow', async () => {
    // Out of the model. A field `follow` in a record makes junk: the walk reads `follow` only from its argument.
    const r = await removedRival()
    const written = encodeRecord({ ...r.Y.record, follow: [r.Y.id] } as unknown as Value)
    const a = await read({
      first: r.first,
      trusted: [r.A.snap(), r.B.snap(), r.C.snap(), r.D.snap()],
      records: [r.X, r.Y, written],
    })
    expect(a.walk).toMatchObject({ status: 'conflict', ids: [r.X.id, r.Y.id].toSorted() })
  })

  it.todo('A34 social engineering of a pick (a human limit)')

  it('bad follow lists; a later resolve against the pick', async () => {
    const r = await removedRival()
    const trusted = () => [r.A.snap(), r.B.snap(), r.C.snap(), r.D.snap()]
    const go = (follow: string[]) => read({ first: r.first, trusted: trusted(), records: [r.X, r.Y], follow })
    expect((await go([r.X.id, r.Y.id].toSorted())).walk.status).toBe('conflict')
    const big = Array.from({ length: 17 }, (_, i) => stmt('follow ' + i)).toSorted()
    expect((await go(big)).walk).toEqual({ status: 'invalid', reason: 'The list follow is not valid.' })
    expect((await go([r.X.id, r.Y.id].toSorted().toReversed())).walk).toEqual({
      status: 'invalid',
      reason: 'The list follow is not valid.',
    })
    const R = await resolve({ before: r.s1, keep: r.Y.id, drop: [r.X.id] })
    await r.B.anchor(R)
    await r.D.anchor(R)
    const against = await read({ first: r.first, trusted: trusted(), records: [r.X, r.Y, R], follow: [r.X.id] })
    expect(top(against.walk)).toBe(r.X.id)
  })

  it('releases accepted under Y, then the reader follows X', async () => {
    const r = await removedRival()
    const trusted = () => [r.A.snap(), r.B.snap(), r.C.snap(), r.D.snap()]
    const a = await read({
      first: r.first,
      trusted: trusted(),
      records: [r.X, r.Y],
      follow: [r.X.id],
      checkpoint: at(14, r.Y.id),
    })
    expect(a.walk).toEqual({
      status: 'cannot-verify',
      reason:
        `You accepted a release under the change of owners ${r.Y.id}, but you chose to follow ${r.X.id}.` + tail(12),
      need: [],
      reset: at(12, null),
    })
    const b = await read({
      first: r.first,
      trusted: trusted(),
      records: [r.X, r.Y],
      follow: [r.X.id],
      checkpoint: at(12, null),
    })
    expect(top(b.walk)).toBe(r.X.id)
    // After the reset no release under Y verifies, and one under X does.
    const vy = await released(15, await stepOf(r.Y), [r.B])
    expect((await check(b, vy, [r.X, r.Y], at(12, null))).status).not.toBe('verified')
    const vx = await released(13, stepAt(b.walk, 1), [r.A])
    expect(await check(b, vx, [r.X, r.Y], at(12, null))).toMatchObject({ status: 'verified', freshness: 'next' })
  })
})

describe(
  'the three rules of the walk: trusted logs, the first approval in a slot, the choice of the person',
  SLOW,
  () => {
    it('a transfer, then a second copy of the log of the old owner (A forks its own log at k+1)', async () => {
      const { A, C, first, X } = await transfer()
      await A.anchor(X)
      const f = await A.fork(1)
      const r = await read({ first, trusted: [A.snap(), C.snap()], offered: [f], records: [X] })
      expect(top(r.walk)).toBe(X.id)
      expect(r.merged.forked).toHaveLength(1)
      expect(r.merged.forked[0]!.reason.startsWith('You hold a copy')).toBe(true)
    })

    it('two offered copies at the first contact', async () => {
      const { A, C, first, X } = await transfer()
      await A.anchor(X)
      const f = await A.fork(1)
      const r = await read({ first, trusted: [], offered: [A.snap(), f, C.snap()], records: [X] })
      expect(steps(r.walk)).toBe(1)
      expect(r.walk.status === 'valid' && r.walk.pending).toEqual([{ kind: 'keylog', person: A.id }])
      expect(r.merged.forked).toMatchObject([{ person: A.id, at: 1, kept: false }])
      expect(r.merged.forked[0]!.reason.startsWith('You got two copies of the key log of')).toBe(true)
    })

    it('no freeze: a continuation after a fork is taken', async () => {
      const { A, C, first, X } = await transfer()
      await A.anchor(X)
      const trustedA = A.snap()
      const f = await A.fork(1)
      await A.setDevices([testKey()])
      const r = await read({ first, trusted: [trustedA, C.snap()], offered: [f, A.snap()], records: [X] })
      expect(top(r.walk)).toBe(X.id)
      expect(r.merged.logs.get(A.id)!.entries).toHaveLength(3)
    })

    it('the same owner anchors X, then Y', async () => {
      const t = await transfer()
      const D = await Person.make('D')
      const Y = await change({ before: t.s1, owners: [D], threshold: 1, from: 13 })
      await t.A.anchor(t.X)
      await t.A.anchor(Y)
      const r = await read({ first: t.first, trusted: [t.A.snap(), t.C.snap(), D.snap()], records: [t.X, Y] })
      expect(top(r.walk)).toBe(t.X.id)
      const y = await checkRotation(Y.bytes, context(t.s1, r.merged.logs, [t.X, Y]))
      expect(y).toMatchObject({ status: 'cannot-verify' })
      expect(y.status === 'cannot-verify' && y.reason).toBe(
        '0 of 1 owners of the policy before approved the change in their key logs. ' +
          `${t.A.id} approved another change for version 2 first: ${t.X.id}. That approval counts, not this one.`,
      )
    })

    it('two rivals in one entry', async () => {
      const t = await transfer()
      const D = await Person.make('D')
      const Y = await change({ before: t.s1, owners: [D], threshold: 1, from: 13 })
      await t.A.anchor(t.X, Y)
      const r = await read({ first: t.first, trusted: [t.A.snap(), t.C.snap(), D.snap()], records: [t.X, Y] })
      expect(r.walk).toMatchObject({ status: 'valid', steps: [t.s1] })
      expect(r.walk.status === 'valid' && r.walk.candidates.map((c) => c.id)).toEqual([t.X.id, Y.id].toSorted())
    })

    it('an abandoned change is dropped, then a new one at that version with the same approver', async () => {
      const [A, B, C] = await make('A', 'B', 'C')
      const first = await firstPolicy([A!, B!], 2)
      const s1 = firstStep(first)
      const W = await change({ before: s1, owners: [A!, B!, C!], threshold: 2, from: 13 })
      await A!.anchor(W)
      const R = await resolve({ before: s1, keep: null, drop: [W.id] })
      await A!.anchor(R)
      await B!.anchor(R)
      const X = await change({ before: s1, owners: [A!, C!], threshold: 1, from: 13 })
      await A!.anchor(X)
      await B!.anchor(X)
      const r = await read({ first, trusted: [A!.snap(), B!.snap(), C!.snap()], records: [W, R, X] })
      expect(top(r.walk)).toBe(X.id)
    })

    it('a removed owner of 1 of n who never approved X anchors Y', async () => {
      const r = await removedRival()
      const a = await read({
        first: r.first,
        trusted: [r.A.snap(), r.B.snap(), r.C.snap(), r.D.snap()],
        records: [r.X, r.Y],
      })
      expect(a.walk).toEqual({
        status: 'conflict',
        version: 2,
        ids: [r.X.id, r.Y.id].toSorted(),
        reason: conflictText([r.X.id, r.Y.id]),
      })
    })

    it('follow one rival, none, both, or a record that is no rival', async () => {
      const r = await removedRival()
      const trusted = [r.A.snap(), r.B.snap(), r.C.snap(), r.D.snap()]
      const go = async (follow: string[]) => (await read({ first: r.first, trusted, records: [r.X, r.Y], follow })).walk
      const one = await go([r.X.id])
      expect(one.status === 'valid' && one.steps[1]!.warnings).toEqual([followText([r.X.id, r.Y.id], r.X.id)])
      expect((await go([])).status).toBe('conflict')
      expect((await go([r.X.id, r.Y.id].toSorted())).status).toBe('conflict')
      expect((await go([stmt('not a rival')])).status).toBe('conflict')
    })

    it('the preconditions of the owners follow command', async () => {
      // The command `owners follow` is of the CLI (cli.md, 'Two changes for one version'). The walk gives what it checks:
      // the rivals of a conflict, and no conflict with one change.
      const r = await removedRival()
      const trusted = [r.A.snap(), r.B.snap(), r.C.snap(), r.D.snap()]
      const both = await read({ first: r.first, trusted, records: [r.X, r.Y] })
      expect(both.walk).toMatchObject({ status: 'conflict', version: 2, ids: [r.X.id, r.Y.id].toSorted() })
      expect(both.walk.status === 'conflict' && both.walk.ids.includes(stmt('not a rival'))).toBe(false)
      const one = await read({ first: r.first, trusted, records: [r.X] })
      expect(top(one.walk)).toBe(r.X.id)
    })

    it('follow with a checkpoint under the other rival', async () => {
      const r = await removedRival()
      const a = await read({
        first: r.first,
        trusted: [r.A.snap(), r.B.snap(), r.C.snap(), r.D.snap()],
        records: [r.X, r.Y],
        follow: [r.X.id],
        checkpoint: at(15, r.Y.id),
      })
      expect(a.walk).toEqual({
        status: 'cannot-verify',
        reason:
          `You accepted a release under the change of owners ${r.Y.id}, but you chose to follow ${r.X.id}.` + tail(12),
        need: [],
        reset: at(12, null),
      })
    })

    it('a resolve that arrives after follow', async () => {
      const r = await removedRival()
      const trusted = () => [r.A.snap(), r.B.snap(), r.C.snap(), r.D.snap()]
      const Rfor = await resolve({ before: r.s1, keep: r.X.id, drop: [r.Y.id] })
      await r.A.anchor(Rfor)
      await r.C.anchor(Rfor)
      const a = await read({ first: r.first, trusted: trusted(), records: [r.X, r.Y, Rfor], follow: [r.X.id] })
      expect(top(a.walk)).toBe(r.X.id)
      const Ragainst = await resolve({ before: r.s1, keep: r.Y.id, drop: [r.X.id] })
      for (const p of [r.A, r.B, r.C, r.D]) await p.anchor(Ragainst)
      const b = await read({
        first: r.first,
        trusted: trusted(),
        records: [r.X, r.Y, Ragainst],
        follow: [r.X.id],
        checkpoint: at(14, r.X.id),
      })
      expect(b.walk).toEqual({
        status: 'cannot-verify',
        reason: `A resolve record drops the change of owners ${r.X.id} that you accepted.` + tail(12),
        need: [],
        reset: at(12, null),
      })
    })

    it('a third rival after the pick', async () => {
      const r = await removedRival()
      const E = await Person.make('E')
      const Z = await change({ before: r.s1, owners: [r.B, E], threshold: 1, from: 13 })
      await r.B.anchor(Z)
      const a = await read({
        first: r.first,
        trusted: [r.A.snap(), r.B.snap(), r.C.snap(), r.D.snap(), E.snap()],
        records: [r.X, r.Y, Z],
        follow: [r.X.id],
      })
      expect(top(a.walk)).toBe(r.X.id)
    })

    it('the reader holds only Y first, then gets X (Y by a removed owner B)', async () => {
      const r = await removedRival()
      const trusted = () => [r.A.snap(), r.B.snap(), r.C.snap(), r.D.snap()]
      const a = await read({ first: r.first, trusted: trusted(), records: [r.Y] })
      expect(top(a.walk)).toBe(r.Y.id)
      const b = await read({ first: r.first, trusted: trusted(), records: [r.X, r.Y], checkpoint: at(14, r.Y.id) })
      expect(b.walk.status).toBe('conflict')
    })
  },
)

describe('the findings of the reviews', SLOW, () => {
  it('a removed owner and a takeover after the honest drop flow', async () => {
    const [A, B, C, D] = await make('A', 'B', 'C', 'D')
    const first = await firstPolicy([A!, B!], 1)
    const s1 = firstStep(first)
    const W = await change({ before: s1, owners: [A!, B!, D!], threshold: 1, from: 13 })
    await A!.anchor(W)
    const R1 = await resolve({ before: s1, keep: null, drop: [W.id] })
    await A!.anchor(R1)
    const X = await change({ before: s1, owners: [A!, C!], threshold: 1, from: 13 })
    await A!.anchor(X)
    const trusted = () => [A!.snap(), B!.snap(), C!.snap(), D!.snap()]
    const honest = await read({ first, trusted: trusted(), records: [W, R1, X] })
    expect(top(honest.walk)).toBe(X.id)
    // Later the removed B acts alone.
    const Y = await change({ before: s1, owners: [B!], threshold: 1, from: 13 })
    const R2 = await resolve({ before: s1, keep: Y.id, drop: [X.id] })
    await B!.anchor(Y, R2)
    const fresh = await read({ first, trusted: trusted(), records: [W, R1, X, Y, R2] })
    expect(top(fresh.walk) === X.id || fresh.walk.status === 'conflict').toBe(true)
    expect(fresh.walk).toMatchObject({ status: 'conflict', ids: [X.id, Y.id].toSorted() })
    const later = await read({ first, trusted: trusted(), records: [W, R1, X, Y, R2], checkpoint: at(14, X.id) })
    expect(later.walk.status).toBe('conflict')
  })

  it('the seller anchors a hidden rival Y before X', async () => {
    const t = await transfer()
    const D = await Person.make('D')
    const Y = await change({ before: t.s1, owners: [D], threshold: 1, from: 13 })
    await t.A.anchor(Y)
    await t.A.anchor(t.X)
    const trusted = () => [t.A.snap(), t.C.snap(), D.snap()]
    const before = await read({ first: t.first, trusted: trusted(), records: [t.X] })
    expect(top(before.walk)).toBe(null)
    const fresh = await read({ first: t.first, trusted: trusted(), records: [t.X, Y] })
    expect(top(fresh.walk)).toBe(Y.id)
    const old = await read({ first: t.first, trusted: trusted(), records: [t.X, Y], checkpoint: at(14, t.X.id) })
    expect(old.walk.status === 'cannot-verify' && old.walk.reason).toBe(
      `The change of owners ${t.X.id} that you accepted no longer counts here.` + tail(12),
    )
  })

  it('the seller drops the hidden rival Y with a resolve before X; X never counts', async () => {
    // A (1 of 1) anchors Y (for D, a second identity of A), then a resolve R that drops Y, then X (for C). Without
    // Y, R needs only A, so it would excuse Y and X would count; when A shows Y later, R also needs D. The excuse
    // must not depend on a record that the reader does not hold: X never counts, at every reader, from the start.
    const t = await transfer()
    const D = await Person.make('D')
    const Y = await change({ before: t.s1, owners: [D], threshold: 1, from: 13 })
    const R = await resolve({ before: t.s1, keep: null, drop: [Y.id] })
    await t.A.anchor(Y)
    await t.A.anchor(R)
    await t.A.anchor(t.X)
    const hidden = await read({ first: t.first, trusted: [t.A.snap(), t.C.snap()], records: [t.X, R] })
    expect(top(hidden.walk)).toBe(null)
    expect(hidden.walk.status === 'valid' && hidden.walk.pending).toContainEqual({ kind: 'record', id: Y.id })
    // Y shown, the log of D withheld: R still excuses nothing.
    const noLog = await read({ first: t.first, trusted: [t.A.snap(), t.C.snap()], records: [t.X, R, Y] })
    expect(top(noLog.walk)).toBe(null)
    expect(noLog.walk.status === 'valid' && noLog.walk.pending).toContainEqual({ kind: 'keylog', person: D.id })
    const shown = await read({ first: t.first, trusted: [t.A.snap(), t.C.snap(), D.snap()], records: [t.X, R, Y] })
    expect(top(shown.walk)).toBe(Y.id)
  })

  it('a change on a dropped path does not burn a later approval (another slot)', async () => {
    const [A, B, C, E] = await make('A', 'B', 'C', 'E')
    const first = await firstPolicy([A!], 1)
    const s1 = firstStep(first)
    const X2 = await change({ before: s1, owners: [A!, B!], threshold: 1, from: 5 })
    await A!.anchor(X2)
    const X3old = await change({ before: await stepOf(X2), owners: [A!, B!, E!], threshold: 1, from: 8 })
    await A!.anchor(X3old)
    const R = await resolve({ before: s1, keep: null, drop: [X2.id] })
    await A!.anchor(R)
    const X2b = await change({ before: s1, owners: [A!, C!], threshold: 1, from: 5 })
    await A!.anchor(X2b)
    const X3 = await change({ before: await stepOf(X2b), owners: [A!, C!], threshold: 2, from: 9 })
    await A!.anchor(X3)
    const records = [X2, X3old, R, X2b, X3]
    const r = await read({
      first,
      trusted: [A!.snap(), B!.snap(), C!.snap(), E!.snap()],
      records,
      follow: [R.id],
    })
    expect(top(r.walk)).toBe(X3.id)
    const cv = await checkRotation(X3.bytes, context(await stepOf(X2b), r.merged.logs, records))
    expect(cv.status).toBe('valid')
  })

  it('the reader holds only Y (a later rival of A) first, then gets X', async () => {
    const t = await transfer()
    const D = await Person.make('D')
    const Y = await change({ before: t.s1, owners: [D], threshold: 1, from: 13 })
    await t.A.anchor(t.X)
    await t.A.anchor(Y)
    const trusted = () => [t.A.snap(), t.C.snap(), D.snap()]
    const a = await read({ first: t.first, trusted: trusted(), records: [Y] })
    expect(top(a.walk)).toBe(null)
    const b = await read({ first: t.first, trusted: trusted(), records: [t.X, Y], checkpoint: at(14, Y.id) })
    expect(b.walk).toEqual({
      status: 'cannot-verify',
      reason: `The change of owners ${Y.id} that you accepted no longer counts here.` + tail(12),
      need: [],
      reset: at(12, null),
    })
    const b2 = await read({ first: t.first, trusted: trusted(), records: [t.X, Y] })
    expect(top(b2.walk)).toBe(t.X.id)
  })

  it('at a conflict of resolves the person picks a resolve', async () => {
    const r = await removedRival()
    const E = await Person.make('E')
    const Z = await change({ before: r.s1, owners: [r.A, E], threshold: 1, from: 13 })
    const R1 = await resolve({ before: r.s1, keep: r.X.id, drop: [r.Y.id] })
    const R2 = await resolve({ before: r.s1, keep: r.Y.id, drop: [r.X.id] })
    const R3 = await resolve({ before: r.s1, keep: Z.id, drop: [r.X.id, r.Y.id] })
    await r.A.anchor(R1, R2, R3)
    await r.B.anchor(R1, R2, R3)
    await E.anchor(R3)
    const trusted = [r.A.snap(), r.B.snap(), r.C.snap(), r.D.snap(), E.snap()]
    const records = [r.X, r.Y, Z, R1, R2, R3]
    const go = async (follow: string[]) => (await read({ first: r.first, trusted, records, follow })).walk
    const resolves = [R1.id, R2.id, R3.id]
    expect(await go([])).toEqual({
      status: 'conflict',
      version: 2,
      ids: resolves.toSorted(),
      reason: resolveConflict(resolves),
    })
    // `owners follow X` (a command of the CLI) refuses a change that is no rival: the walk ignores it.
    expect((await go([r.X.id])).status).toBe('conflict')
    expect(top(await go([R2.id]))).toBe(r.Y.id)
    const w3 = await go([R3.id])
    expect(steps(w3)).toBe(1)
    expect(w3.status === 'valid' && w3.pending.length).toBeGreaterThan(0)
  })

  it('one approver of 2 of 2 anchored a hidden junk change before X', async () => {
    const [A, B, C] = await make('A', 'B', 'C')
    const first = await firstPolicy([A!, B!], 2)
    const s1 = firstStep(first)
    const hidden = await change({ before: s1, owners: [A!], threshold: 1, from: 13 })
    await A!.anchor(hidden)
    const X = await change({ before: s1, owners: [A!, C!], threshold: 2, from: 13 })
    await A!.anchor(X)
    await B!.anchor(X)
    const trusted = () => [A!.snap(), B!.snap(), C!.snap()]
    const before = await read({ first, trusted: trusted(), records: [X] })
    expect(top(before.walk)).toBe(null)
    const fresh = await read({ first, trusted: trusted(), records: [X, hidden] })
    expect(top(fresh.walk)).toBe(null)
  })

  it('a resolve drops an ANCESTOR (X2) of the accepted change X3', async () => {
    const [A, C, E] = await make('A', 'C', 'E')
    const first = await firstPolicy([A!], 1)
    const s1 = firstStep(first)
    const X2 = await change({ before: s1, owners: [A!, C!], threshold: 1, from: 5 })
    await A!.anchor(X2)
    const X3 = await change({ before: await stepOf(X2), owners: [A!, C!, E!], threshold: 1, from: 9 })
    await A!.anchor(X3)
    const R = await resolve({ before: s1, keep: null, drop: [X2.id] })
    await A!.anchor(R)
    const trusted = () => [A!.snap(), C!.snap(), E!.snap()]
    const w0 = await read({ first, trusted: trusted(), records: [X2, X3, R], checkpoint: at(10, X3.id) })
    expect(w0.walk).toEqual({
      status: 'conflict',
      version: 2,
      ids: [R.id, X2.id].toSorted(),
      reason: resolveConflict([R.id, X2.id]),
    })
    const w = await read({
      first,
      trusted: trusted(),
      records: [X2, X3, R],
      checkpoint: at(10, X3.id),
      follow: [R.id],
    })
    expect(w.walk).toEqual({
      status: 'cannot-verify',
      reason: `A resolve record drops the change of owners ${X2.id} that you accepted.` + tail(4),
      need: [],
      reset: at(4, null),
    })
  })

  it('a removed owner drops an OLDER step of the path', async () => {
    const [A, C] = await make('A', 'C')
    const first = await firstPolicy([A!], 1)
    const s1 = firstStep(first)
    const X2 = await change({ before: s1, owners: [A!, C!], threshold: 1, from: 5 })
    await A!.anchor(X2)
    const X3 = await change({ before: await stepOf(X2), owners: [C!], threshold: 1, from: 9 })
    await C!.anchor(X3)
    const trusted = () => [A!.snap(), C!.snap()]
    const honest = await read({ first, trusted: trusted(), records: [X2, X3] })
    expect(top(honest.walk)).toBe(X3.id)
    const R = await resolve({ before: s1, keep: null, drop: [X2.id] })
    await A!.anchor(R)
    const fresh = await read({ first, trusted: trusted(), records: [X2, X3, R] })
    expect(fresh.walk).toMatchObject({ status: 'conflict', ids: [R.id, X2.id].toSorted() })
    const old = await read({ first, trusted: trusted(), records: [X2, X3, R], checkpoint: at(10, X3.id) })
    expect(old.walk.status).toBe('conflict')
    const picked = await read({ first, trusted: trusted(), records: [X2, X3, R], follow: [X2.id] })
    expect(top(picked.walk)).toBe(X3.id)
    // A, removed at version 3, cannot sign release 11 alone: under version 3 it is no owner, under version 2 the
    // cut of version 3 refuses it (the model gives 'n/a' for the fresh reader, which stops at the conflict).
    const T = stepAt(picked.walk, -1)
    expect(await check(picked, await released(11, T, [A!]), [X2, X3, R])).toMatchObject({
      status: 'invalid',
      reason: '0 of 1 owners approved it.',
    })
    const under2 = stepAt(picked.walk, 1)
    expect(await check(picked, await released(11, under2, [A!]), [X2, X3, R])).toMatchObject({
      status: 'invalid',
      reason: 'The owners changed the ownership policy at release 9. This release is under the policy before.',
    })
  })

  it('a limit: a thief of an OLD recovery key against a reader whose trusted copy is older than the anchor', async () => {
    const { A, C, first, X } = await transfer()
    const contact = A.snap()
    await A.anchor(X)
    const thief = await A.rotateRecovery()
    const f = await A.fork(1, { signer: thief })
    const r = await read({ first, trusted: [contact, C.snap()], offered: [A.snap(), f], records: [X] })
    expect(top(r.walk)).toBe(null)
    const rc = await read({
      first,
      trusted: [contact, C.snap()],
      offered: [A.snap(), f],
      records: [X],
      checkpoint: at(14, X.id),
    })
    expect(rc.walk).toMatchObject({ status: 'cannot-verify', reset: at(12, null) })
    // `logs.json` after an accept holds entry 1.
    const acc = await read({ first, trusted: [A.log.slice(0, 2), C.snap()], offered: [A.snap(), f], records: [X] })
    expect(top(acc.walk)).toBe(X.id)
  })

  it('two newer offered copies that share entry 1 (the anchor of X) and differ at entry 2', async () => {
    const { A, C, first, X } = await transfer()
    const trustedA = A.snap()
    await A.anchor(X)
    const c1 = [...A.log, await A.entryAfter(2)]
    const c2 = [...A.log, await A.entryAfter(2, { devices: [testKey()] })]
    const r = await read({ first, trusted: [trustedA, C.snap()], offered: [c1, c2], records: [X] })
    expect(top(r.walk)).toBe(X.id)
    expect(r.merged.forked).toMatchObject([{ person: A.id, at: 2, kept: true }])
    expect(r.merged.forked[0]!.reason.endsWith('You keep entries 0 to 1.')).toBe(true)
  })
})

describe('a burned approval, a reclaim, the exception of rule L2, row 14, the joins', SLOW, () => {
  it('burned approver, resolve below threshold, then at threshold, then resolve + change in one entry', async () => {
    const [A, B, C, D] = await make('A', 'B', 'C', 'D')
    const first = await firstPolicy([A!, B!, C!], 2)
    const s1 = firstStep(first)
    const X = await change({ before: s1, owners: [A!, B!, C!, D!], threshold: 2, from: 5 })
    await B!.anchor(X)
    const R = await resolve({ before: s1, keep: null, drop: [X.id] })
    const Z = await change({ before: s1, owners: [B!, C!], threshold: 1, from: 5 })
    await B!.anchor(R)
    await B!.anchor(Z)
    await C!.anchor(Z)
    const trusted = () => [A!.snap(), B!.snap(), C!.snap(), D!.snap()]
    const short = await read({ first, trusted: trusted(), records: [X, R, Z] })
    const zShort = await checkRotation(Z.bytes, context(s1, short.merged.logs, [X, R, Z]))
    expect(zShort.status).toBe('cannot-verify')
    await C!.anchor(R)
    const done = await read({ first, trusted: trusted(), records: [X, R, Z] })
    const zDone = await checkRotation(Z.bytes, context(s1, done.merged.logs, [X, R, Z]))
    expect(zDone.status).toBe('valid')
    expect(top(done.walk)).toBe(Z.id)
    // One entry: B2 approved X2, then anchors R2 and Z2 together; C2 anchored R2 and Z2 before.
    const [A2, B2, C2] = await make('A2', 'B2', 'C2')
    const f2 = await firstPolicy([A2!, B2!, C2!], 2)
    const t1 = firstStep(f2)
    const X2 = await change({ before: t1, owners: [A2!, B2!], threshold: 1, from: 5 })
    await B2!.anchor(X2)
    const R2 = await resolve({ before: t1, keep: null, drop: [X2.id] })
    const Z2 = await change({ before: t1, owners: [B2!, C2!], threshold: 1, from: 5 })
    await C2!.anchor(R2, Z2)
    await B2!.anchor(R2, Z2)
    const one = await read({ first: f2, trusted: [A2!.snap(), B2!.snap(), C2!.snap()], records: [X2, R2, Z2] })
    expect(top(one.walk)).toBe(Z2.id)
  })

  it('a variant of a reclaim after a transfer: the seller anchors a junk resolve that drops X to unburn a later rival Y', async () => {
    const t = await transfer()
    const D = await Person.make('D')
    await t.A.anchor(t.X)
    const Rj = await resolve({ before: t.s1, keep: null, drop: [t.X.id] })
    const Y = await change({ before: t.s1, owners: [D], threshold: 1, from: 13 })
    await t.A.anchor(Rj)
    await t.A.anchor(Y)
    const r = await read({ first: t.first, trusted: [t.A.snap(), t.C.snap(), D.snap()], records: [t.X, Rj, Y] })
    expect(top(r.walk)).toBe(t.X.id)
  })

  it('the exception of rule L2 with a resolve record that the reader lacks', async () => {
    const [A, B, C] = await make('A', 'B', 'C')
    const first = await firstPolicy([A!, B!], 2)
    const s1 = firstStep(first)
    const W = await change({ before: s1, owners: [A!, B!, C!], threshold: 2, from: 5 })
    await A!.anchor(W)
    const R = await resolve({ before: s1, keep: null, drop: [W.id] })
    await A!.anchor(R)
    await B!.anchor(R)
    const X = await change({ before: s1, owners: [A!, C!], threshold: 1, from: 5 })
    await A!.anchor(X)
    await B!.anchor(X)
    const trusted = [A!.snap(), B!.snap(), C!.snap()]
    const lacks = await read({ first, trusted, records: [W, X] })
    expect(steps(lacks.walk)).toBe(1)
    expect(lacks.walk.status === 'valid' && lacks.walk.pending).toContainEqual({ kind: 'record', id: R.id })
    const holds = await read({ first, trusted, records: [W, X, R] })
    expect(top(holds.walk)).toBe(X.id)
  })

  it('row 14 of verifyRelease at a follow', async () => {
    const r = await removedRival()
    const w = await read({
      first: r.first,
      trusted: [r.A.snap(), r.B.snap(), r.C.snap(), r.D.snap()],
      records: [r.X, r.Y],
      follow: [r.X.id],
    })
    expect(top(w.walk)).toBe(r.X.id)
    expect(w.walk.status === 'valid' && w.walk.steps[1]!.warnings).toEqual([followText([r.X.id, r.Y.id], r.X.id)])
    // Row 14 gives the follow text for a release under Y, not only 'another ownership policy'.
    const rel = await released(14, await stepOf(r.Y), [r.B])
    expect(await check(w, rel, [r.X, r.Y])).toMatchObject({
      status: 'invalid',
      reason: `This release is under the change ${r.Y.id}. You follow ${r.X.id} because you chose it. Run xpscapes owners status.`,
    })
  })

  it('checks 8 to 10 of checkRotation do not depend on the order of new owners', async () => {
    const [A, N1, N2] = await make('A', 'N1', 'N2')
    const first = await firstPolicy([A!], 1)
    const s1 = firstStep(first)
    const stranger = testKey()
    const badJoin = (person: Person) => (join: PolicyRotation['joins'][number], bytes: Uint8Array) =>
      join.person === person.id ? { ...join, signature: stranger.sign(bytes, ROTATION_NAMESPACE) } : join
    const bad2 = await change({ before: s1, owners: [A!, N1!, N2!], threshold: 1, from: 3, tamper: badJoin(N2!) })
    const bad1 = await change({ before: s1, owners: [A!, N1!, N2!], threshold: 1, from: 3, tamper: badJoin(N1!) })
    await A!.anchor(bad1, bad2)
    // N1 has no log, the join of N2 is bad; then the other way.
    const a = await checkRotation(bad2.bytes, context(s1, await logsOf(A!, N2!)))
    const b = await checkRotation(bad1.bytes, context(s1, await logsOf(A!, N1!)))
    expect(a).toEqual({
      status: 'invalid',
      reason: `The new owner ${N2!.id} did not sign the change with a device for each suite.`,
    })
    expect(b).toEqual({
      status: 'invalid',
      reason: `The new owner ${N1!.id} did not sign the change with a device for each suite.`,
    })
  })
})

describe('one branch for each change, the first policy, the place of a resolve, the texts', SLOW, () => {
  it('A approves X for main, then a rival Y for main: Y is short', async () => {
    const t = await transfer()
    const D = await Person.make('D')
    await t.A.anchor(t.X)
    // Other owners and another cut: the same slot, because the slot names only the place.
    const Y = await change({ before: t.s1, owners: [D], threshold: 1, from: 20 })
    expect(Y.slot).toBe(t.X.slot)
    await t.A.anchor(Y)
    const r = await read({ first: t.first, trusted: [t.A.snap(), t.C.snap(), D.snap()], records: [t.X, Y] })
    expect(top(r.walk)).toBe(t.X.id)
    expect(await checkRotation(Y.bytes, context(t.s1, r.merged.logs, [t.X, Y]))).toMatchObject({
      status: 'cannot-verify',
      need: [],
    })
  })

  it('a change for dev does not touch the slot of main', async () => {
    const t = await transfer()
    const D = await Person.make('D')
    const dev = await change({ before: t.s1, owners: [D], threshold: 1, from: 4, branch: 'dev' })
    expect(dev.slot).not.toBe(t.X.slot)
    // A approves the change for dev first, then X for main: both count, each for its branch.
    await t.A.anchor(dev)
    await t.A.anchor(t.X)
    const trusted = [t.A.snap(), t.C.snap(), D.snap()]
    const main = await read({ first: t.first, trusted, records: [t.X, dev] })
    expect(top(main.walk)).toBe(t.X.id)
    const other = await read({ first: t.first, trusted, records: [t.X, dev], branch: 'dev' })
    expect(top(other.walk)).toBe(dev.id)
  })

  it('a first policy with threshold 0', async () => {
    const { A, C, first, X } = await transfer()
    await A.anchor(X)
    const content: PolicyContent = { owners: first.owners, threshold: 0 }
    const walk = await followPolicy({
      first: { id: await policyId(content), ...content },
      records: [X.bytes],
      logs: await logsOf(A, C),
      project: PROJECT,
      branch: BRANCH,
      follow: [],
    })
    expect(walk).toEqual({
      status: 'invalid',
      reason: 'The first policy is not valid. The threshold is not a whole number from 1 to the number of owners.',
    })
  })

  it('a first policy with a wrong ID', async () => {
    const { A, C, first, X } = await transfer()
    await A.anchor(X)
    const other = await firstPolicy([C], 1)
    const walk = await followPolicy({
      first: { ...first, id: other.id },
      records: [X.bytes],
      logs: await logsOf(A, C),
      project: PROJECT,
      branch: BRANCH,
      follow: [],
    })
    expect(walk).toEqual({ status: 'invalid', reason: 'The first policy does not have the ID of its content.' })
  })

  it('a resolve of another version against a step', async () => {
    const r = await removedRival()
    const R = await resolve({ before: r.s1, keep: null, drop: [r.Y.id] })
    for (const p of [r.A, r.B, r.D]) await p.anchor(R)
    const logs = await logsOf(r.A, r.B, r.C, r.D)
    expect(await checkResolve(R.bytes, context(await stepOf(r.X), logs, [r.X, r.Y, R]))).toEqual({
      status: 'invalid',
      reason: 'The resolve record does not come after the policy that this reader holds.',
    })
  })

  it('a resolve of another place is no excuse for an earlier approval (L2)', async () => {
    // {A, B} 2 of 2. A approves W (short). A resolve of version 3 drops W; A and B approve it. Then both approve
    // X for version 2. The resolve is not for the place of W, so A's approval of W still comes first.
    const [A, B, C, D] = await make('A', 'B', 'C', 'D')
    const first = await firstPolicy([A!, B!], 2)
    const s1 = firstStep(first)
    const W = await change({ before: s1, owners: [A!, B!, C!], threshold: 2, from: 5 })
    await A!.anchor(W)
    const Z = await change({ before: s1, owners: [A!, B!, D!], threshold: 2, from: 5 })
    const later = await resolve({ before: await stepOf(Z), keep: null, drop: [W.id] })
    await A!.anchor(later)
    await B!.anchor(later)
    const X = await change({ before: s1, owners: [A!, C!], threshold: 1, from: 5 })
    await A!.anchor(X)
    await B!.anchor(X)
    const trusted = [A!.snap(), B!.snap(), C!.snap(), D!.snap()]
    const r = await read({ first, trusted, records: [W, Z, later, X] })
    expect(r.walk).toMatchObject({ status: 'valid', steps: [s1] })
    expect(await checkRotation(X.bytes, context(s1, r.merged.logs, [W, Z, later, X]))).toMatchObject({
      status: 'cannot-verify',
      reason: expect.stringContaining(`${A!.id} approved another change for version 2 first: ${W.id}.`),
    })
  })

  it('the text of check 11 of checkRotation when no newer key log can help', async () => {
    const t = await transfer()
    const D = await Person.make('D')
    const Y = await change({ before: t.s1, owners: [D], threshold: 1, from: 13 })
    await t.A.anchor(t.X)
    await t.A.anchor(Y)
    expect(await checkRotation(Y.bytes, context(t.s1, await logsOf(t.A, t.C, D), [t.X, Y]))).toEqual({
      status: 'cannot-verify',
      reason:
        '0 of 1 owners of the policy before approved the change in their key logs. ' +
        `${t.A.id} approved another change for version 2 first: ${t.X.id}. That approval counts, not this one.`,
      need: [],
    })
  })

  it('the text of check 11 of checkRotation when a newer key log can still help', async () => {
    const [A, B, C] = await make('A', 'B', 'C')
    const first = await firstPolicy([A!, B!], 2)
    const s1 = firstStep(first)
    const W = await change({ before: s1, owners: [A!, B!, C!], threshold: 2, from: 5 })
    const X = await change({ before: s1, owners: [A!, C!], threshold: 2, from: 5 })
    await A!.anchor(W)
    await A!.anchor(X)
    const logs = await logsOf(A!, B!, C!)
    expect(await checkRotation(X.bytes, context(s1, logs, [W, X]))).toEqual({
      status: 'cannot-verify',
      reason:
        `0 of 2 owners of the policy before approved the change in their key logs. The reader needs newer key logs ` +
        `of: ${B!.id}. ${A!.id} approved another change for version 2 first: ${W.id}. That approval counts, not ` +
        'this one.',
      need: [{ kind: 'keylog', person: B!.id, after: logs.get(B!.id)!.head }],
    })
  })
})
