import { describe, expect, it } from 'vitest'
import { testKey } from '../../identity/_domain/testing.ts'
import { policyId } from './policy.ts'
import { encodeRecord, recordId } from './record.ts'
import { encodeRelease, RELEASE_NAMESPACE, verifyRelease, type Release, type ReleaseSignature } from './release.ts'
import type { Checkpoint, Step } from './rotation.ts'
import {
  BRANCH,
  change,
  firstPolicy,
  firstStep,
  Person,
  PROJECT,
  read as readerOf,
  relId,
  stepOf,
  stmt,
  transfer,
  type Rec,
} from './rotation.testing.ts'

/** A release of the test world, signed by each device of each signer. */
async function released(
  sequence: number,
  step: Step,
  signers: Person[],
  fields: Partial<Release> = {},
): Promise<{ bytes: Uint8Array; id: string; signatures: ReleaseSignature[] }> {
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

/** The options of one reader of the test world: its walk must be valid. */
async function readerWith(o: Parameters<typeof readerOf>[0], records: Rec[]) {
  const r = await readerOf(o)
  if (r.walk.status !== 'valid') throw new Error(`The walk is ${r.walk.status}.`)
  return {
    steps: r.walk.steps,
    logs: r.merged.logs,
    pending: r.walk.pending,
    candidates: r.walk.candidates,
    records: records.map((x) => x.bytes),
  }
}

const at = (sequence: number, made: string | null): Checkpoint => ({
  id: relId(sequence)!,
  sequence,
  rotation: made,
  segment: null,
})
const FORM = 'The steps of the walk are not a walk from the first policy.'
const SLOW = { timeout: 120_000 }

/** A (1 of 1) gives the project to C at release 13, and A approved it. */
async function transferred() {
  const t = await transfer()
  await t.A.anchor(t.X)
  const options = await readerWith({ first: t.first, trusted: [t.A.snap(), t.C.snap()], records: [t.X] }, [t.X])
  return { ...t, options, T: options.steps[1]! }
}

describe('verifyRelease with the steps of a walk: attacks', SLOW, () => {
  it('refuses steps that no walk gives: a cut that goes back, one change twice, another chain, a cut out of form', async () => {
    const { C, first, X, options, T } = await transferred()
    // A third step that C alone owns, with a cut before the cut of version 2. The walk refuses such a change (step
    // 4.3 of the walk, docs/packages/protocol/policy-change.md), so these steps are a caller error.
    const content = { owners: [C.id], threshold: 1, version: 3, chain: first.id }
    const v3: Step = {
      version: 3,
      policy: { id: await policyId(content), ...content },
      rotation: stmt('a third change'),
      cut: { effectiveAfter: relId(4), from: 5 },
      warnings: [],
    }
    const rel = await released(14, v3, [C])
    const check = (steps: Step[]) => verifyRelease(rel.bytes, rel.signatures, { ...options, steps })
    expect(await check([options.steps[0]!, T, v3])).toMatchObject({ status: 'invalid', reason: FORM })
    // The same change for two steps.
    expect(await check([options.steps[0]!, T, { ...v3, rotation: X.id, cut: T.cut }])).toMatchObject({
      status: 'invalid',
      reason: FORM,
    })
    // A step of another chain of policies.
    const other = { ...T, policy: { ...T.policy, chain: 'policy1:' + '1'.repeat(64) } }
    const under2 = await released(14, T, [C])
    const check2 = (steps: Step[]) => verifyRelease(under2.bytes, under2.signatures, { ...options, steps })
    expect(await check2([options.steps[0]!, other])).toMatchObject({ status: 'invalid', reason: FORM })
    // A cut after a release, with no release before it, and a cut at release 0 after a release.
    for (const cut of [
      { effectiveAfter: null, from: 13 },
      { effectiveAfter: relId(12), from: 0 },
    ])
      expect(await check2([options.steps[0]!, { ...T, cut }]), JSON.stringify(cut)).toMatchObject({
        status: 'invalid',
        reason: FORM,
      })
    // The steps of the walk itself still verify.
    expect(await check2(options.steps)).toMatchObject({ status: 'verified', rotation: X.id })
  })

  it('never throws on candidates that are not candidates', async () => {
    const { C, options, T } = await transferred()
    const rel = await released(14, T, [C])
    for (const candidates of [[null], [undefined], [7], ['x']])
      expect(
        await verifyRelease(rel.bytes, rel.signatures, {
          ...options,
          candidates: candidates as unknown as typeof options.candidates,
        }),
        JSON.stringify(candidates),
      ).toMatchObject({ status: 'verified', warnings: [] })
  })

  it('gives the text of the release form for a signed record that is no map', async () => {
    const { C, options } = await transferred()
    for (const value of [null, 5, 'release', [1, 2], true]) {
      const bytes = encodeRecord(value)
      const signatures = C.devices.map((d) => ({
        person: C.id,
        key: d.publicKey,
        signature: d.sign(bytes, RELEASE_NAMESPACE) as string,
      }))
      expect(await verifyRelease(bytes, signatures, options), JSON.stringify(value)).toMatchObject({
        status: 'invalid',
        reason: 'The record does not have the fields of a release.',
      })
    }
  })

  it('takes the rows in their order when two rows refuse', async () => {
    const { C, options, T } = await transferred()
    const high = await released(15, T, [C], { policyVersion: 99, policy: 'policy1:' + '9'.repeat(64) })
    const check = (o: Partial<Parameters<typeof verifyRelease>[2]>) =>
      verifyRelease(high.bytes, high.signatures, { ...options, ...o } as Parameters<typeof verifyRelease>[2])
    // Row 5 (what the reader expects) before row 7.
    expect(await check({ checkpoint: at(14, null), expected: { branch: 'dev' } })).toMatchObject({
      status: 'invalid',
      reason: 'The release is of another branch.',
    })
    // Row 6 before row 8.
    expect(await check({ checkpoint: at(14, stmt('off the walk')) })).toMatchObject({
      status: 'cannot-verify',
      reason:
        'The change of owners of the last accepted release is not on the chain that you hold. Give the changes of ' +
        'owners from the first policy.',
    })
    // Row 7 before row 8.
    expect(await check({ checkpoint: at(14, null) })).toMatchObject({
      status: 'invalid',
      freshness: 'conflict',
      reason: expect.stringMatching(/^This reader accepted release 14 under the policy before/),
    })
    // Row 9 before row 10: a reader under version 2 gets a release under version 1 after the cut.
    const late = await released(15, options.steps[0]!, [C])
    expect(
      await verifyRelease(late.bytes, late.signatures, { ...options, checkpoint: at(14, T.rotation) }),
    ).toMatchObject({
      status: 'invalid',
      reason: 'The release rolls back the ownership policy version.',
      freshness: 'rollback',
    })
  })

  it('gives cannot-verify to a reader with one step for a release under version 2, never verified', async () => {
    const { A, C, first, s1, X } = await transfer()
    await A.anchor(X)
    // The reader does not hold X: its walk is the first policy alone.
    const options = await readerWith({ first, trusted: [A.snap(), C.snap()], records: [] }, [])
    expect(options.steps).toEqual([s1])
    const T = await stepOf(X)
    const reason =
      'The release is under version 2 of the ownership policy. This reader knows the owners only up to version ' +
      '1. It needs the change of owners to version 2, with the key logs that approve it.'
    // Without the log of C (row 4) the answer holds no field of the record that was read before a good signature.
    const blind = { ...options, logs: new Map([...options.logs].filter(([person]) => person !== C.id)) }
    for (const sequence of [13, 14]) {
      const rel = await released(sequence, T, [C])
      expect(await verifyRelease(rel.bytes, rel.signatures, options), String(sequence)).toMatchObject({
        status: 'cannot-verify',
        reason,
        id: rel.id,
        need: [{ kind: 'change', version: 2 }],
      })
      expect(await verifyRelease(rel.bytes, rel.signatures, blind), String(sequence)).toEqual({
        status: 'cannot-verify',
        reason,
        id: rel.id,
        freshness: 'unknown',
        need: [{ kind: 'change', version: 2 }],
      })
    }
    // A junk record that the stranger "signs": invalid, never a crash.
    const junk = new Uint8Array([0x28, 0x28, 0x28])
    expect(
      await verifyRelease(junk, [{ person: C.id, key: C.devices[0]!.publicKey, signature: 'junk' }], blind),
    ).toMatchObject({ status: 'invalid', reason: 'No signature of a device of a known person is good.' })
  })

  it('counts only the owners of the step of the release, with its threshold', async () => {
    const [A, C] = await Promise.all([Person.make('A'), Person.make('C')])
    const first = await firstPolicy([A], 1)
    const X = await change({ before: firstStep(first), owners: [A, C], threshold: 2, from: 13 })
    await A.anchor(X)
    const options = await readerWith({ first, trusted: [A.snap(), C.snap()], records: [X] }, [X])
    const T = options.steps[1]!
    const check = async (rel: Awaited<ReturnType<typeof released>>, checkpoint?: Checkpoint) =>
      verifyRelease(rel.bytes, rel.signatures, { ...options, ...(checkpoint ? { checkpoint } : {}) })
    expect(await check(await released(13, T, [A]))).toMatchObject({
      status: 'invalid',
      reason: '1 of 2 owners approved it.',
    })
    expect(await check(await released(13, T, [A, C]))).toMatchObject({ status: 'verified', rotation: X.id })
    // The new owner C alone under the policy before, before the cut: no owner of that step.
    expect(await check(await released(12, options.steps[0]!, [C]))).toMatchObject({
      status: 'invalid',
      reason: '0 of 1 owners approved it.',
    })
    // A alone under the policy before, before the cut: the threshold of the first policy.
    expect(await check(await released(12, options.steps[0]!, [A]), at(11, null))).toMatchObject({
      status: 'verified',
      rotation: null,
      freshness: 'next',
    })
  })

  it('reads requireAttested and requireSourceTree of the step of the release', async () => {
    for (const extra of [{ requireAttested: true as const }, { requireSourceTree: true as const }]) {
      const { A, C, first, s1 } = await transfer()
      const X = await change({ before: s1, owners: [C], threshold: 1, from: 13, extra })
      await A.anchor(X)
      const options = await readerWith({ first, trusted: [A.snap(), C.snap()], records: [X] }, [X])
      const T = options.steps[1]!
      const rel = await released(13, T, [C])
      const answer = await verifyRelease(rel.bytes, rel.signatures, options)
      if (extra.requireAttested)
        expect(answer).toMatchObject({
          status: 'cannot-verify',
          reason: 'This reader cannot check that the keys are attested.',
        })
      else {
        expect(answer).toMatchObject({
          status: 'invalid',
          reason: 'The ownership policy needs a digest of the source tree, and the release has none.',
        })
        const tree = await released(13, T, [C], { sourceTree: 'tree1:' + '7e'.repeat(32) })
        expect(await verifyRelease(tree.bytes, tree.signatures, options)).toMatchObject({ status: 'verified' })
      }
      // Under the first policy, before the cut, the flags of the step after it do not apply.
      const before = await released(12, s1, [A])
      expect(await verifyRelease(before.bytes, before.signatures, options)).toMatchObject({ status: 'verified' })
    }
  })

  it('keeps a release under the policy before through later releases under the new owners', async () => {
    const { A, C, first, s1, X } = await transfer()
    await A.anchor(X)
    const r12 = await released(12, s1, [A])
    const options0 = await readerWith({ first, trusted: [A.snap(), C.snap()], records: [X] }, [X])
    const T = options0.steps[1]!
    const r13 = await released(13, T, [C], { previous: r12.id })
    const r14 = await released(14, T, [C], { previous: r13.id })
    // A removes the device that signed release 12 and keeps release 14 (a release of C).
    const at0 = A.log.length
    A.log = [...A.log, await A.entryAfter(at0, { devices: [testKey()], edit: (e) => ({ ...e, retain: [r14.id] }) })]
    A.nextKeys[at0] = A.nextKeys[at0 - 1]!
    const options = await readerWith({ first, trusted: [A.snap(), C.snap()], records: [X] }, [X])
    expect(await verifyRelease(r12.bytes, r12.signatures, options)).toMatchObject({
      status: 'invalid',
      reason: '0 of 1 owners approved it.',
    })
    expect(await verifyRelease(r12.bytes, r12.signatures, { ...options, later: [r13.bytes, r14.bytes] })).toMatchObject(
      { status: 'verified', rotation: null },
    )
    // A gap in the list keeps nothing.
    expect(await verifyRelease(r12.bytes, r12.signatures, { ...options, later: [r14.bytes] })).toMatchObject({
      status: 'invalid',
    })
  })

  it('warns only for a candidate of the next version that starts at or before the release', async () => {
    const { C, options, T } = await transferred()
    const rel = await released(14, T, [C])
    const warning =
      'A change of owners may start at or before this release. Get the newest key logs of the owners before you trust it.'
    const pending = [{ kind: 'keylog' as const, person: C.id }]
    const check = (candidates: { id: string; version: number; from: number }[]) =>
      verifyRelease(rel.bytes, rel.signatures, { ...options, pending, candidates })
    expect(await check([{ id: stmt('late'), version: 3, from: 14 }])).toMatchObject({
      status: 'verified',
      warnings: [warning],
      need: pending,
    })
    for (const candidate of [
      { id: stmt('later'), version: 3, from: 15 },
      { id: stmt('other version'), version: 2, from: 0 },
      { id: stmt('far version'), version: 4, from: 0 },
    ]) {
      const answer = await check([candidate])
      expect(answer, JSON.stringify(candidate)).toMatchObject({ status: 'verified', warnings: [] })
      expect(answer.need).toBeUndefined()
    }
  })
})
