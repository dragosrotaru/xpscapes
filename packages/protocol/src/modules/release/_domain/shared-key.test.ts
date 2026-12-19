import { describe, expect, it } from 'vitest'
import { fingerprint, readPublicKey } from '../../identity/_domain/sshsig.ts'
import { verifyLog, type LogState, type Signed } from '../../identity/_domain/keylog.ts'
import { inception, rotation, testKey, type TestKey } from '../../identity/_domain/testing.ts'
import { CHECKPOINT_NAMESPACE, encodeCheckpoint, MAX_CHECKPOINT_ROSTER, verifyCheckpoint } from './checkpoint.ts'
import { recordId } from './record.ts'
import {
  encodeRelease,
  firstSteps,
  RELEASE_NAMESPACE,
  verifyRelease,
  type OwnerPolicy,
  type Release,
  type ReleaseSignature,
} from './release.ts'
import { checkRotation } from './rotation.ts'
import { change, context, firstPolicy, firstStep, ids, logsOf, Person, verified } from './rotation.testing.ts'

/**
 * One device key, one person (docs/packages/protocol/policy-change.md). Two persons can hold one device key only
 * when that key signed the entry of each key log that adds it. Such a key never counts for two persons: it counts
 * for none of them.
 */

const HW = 'sk-ssh-ed25519@openssh.com'
const PLAIN = 'ssh-ed25519'
const hw = () => testKey('sk-ed25519')
const POLICY = 'policy1:' + 'c'.repeat(64)
const policyOf = (owners: string[], threshold: number): OwnerPolicy => ({
  id: POLICY,
  owners: owners.toSorted(),
  threshold,
})

/** The sentence of a shared key. */
async function sharedText(key: TestKey, persons: string[], who: string): Promise<string> {
  const print = await fingerprint(readPublicKey(key.publicKey).blob)
  const sorted = persons.toSorted()
  return `The device key ${print} has signatures for ${sorted.length} ${who} (${sorted.join(', ')}). It counts for none.`
}

/**
 * A person whose key log holds `devices` after one rotation: each added device signed that entry (the proof of
 * possession).
 */
async function holder(label: string, devices: TestKey[]): Promise<Person> {
  const p = await Person.make(label, [hw()])
  await p.setDevices(devices)
  return p
}

/** A log that `verifyLog` accepts. */
async function logOf(entries: Signed[]): Promise<LogState> {
  return verified(entries)
}

function release(owners: Person[], heads: string[], policy: string): Release {
  return {
    v: 1,
    kind: 'release',
    project: 'project1:test',
    branch: 'branch1:aurora',
    commit: { algorithm: 'sha1', id: '5532b94000000000000000000000000000000000' },
    manifest: 'sha256:' + '0'.repeat(64),
    previous: null,
    sequence: 0,
    policy,
    signers: owners
      .map((p, i) => ({ person: p.id, keylog: heads[i]! }))
      .toSorted((a, b) => (a.person < b.person ? -1 : 1)),
  }
}

describe('one device key that two key logs hold', { timeout: 60_000 }, () => {
  it('verifyRelease: one signature of a shared key does not count for two owners', async () => {
    const shared = hw()
    const A = await holder('A', [shared])
    const B = await holder('B', [shared])
    const policy = { id: 'policy1:' + 'c'.repeat(64), owners: ids([A, B]), threshold: 2 }
    const record = release([A, B], [await A.head(), await B.head()], policy.id)
    const bytes = encodeRelease(record)
    const signature = shared.sign(bytes, RELEASE_NAMESPACE)
    const result = await verifyRelease(
      bytes,
      [
        { person: A.id, key: shared.publicKey, signature },
        { person: B.id, key: shared.publicKey, signature },
      ],
      { logs: await logsOf(A, B), steps: firstSteps(policy) },
    )
    const sentence = await sharedText(shared, [A.id, B.id], 'owners')
    expect(result).toMatchObject({
      status: 'invalid',
      reason: `${sentence} 0 of 2 owners approved it.`,
      warnings: [sentence],
    })
  })

  it('checkRotation: one join signature of a shared key does not count for two new owners', async () => {
    const shared = hw()
    const O = await Person.make('O', [hw()])
    const C = await holder('C', [shared])
    const D = await holder('D', [shared])
    const s1 = firstStep(await firstPolicy([O], 1))
    const X = await change({ before: s1, owners: [C, D], threshold: 1, from: 0 })
    await O.anchor(X)
    const result = await checkRotation(X.bytes, context(s1, await logsOf(O, C, D), [X]))
    const sentence = await sharedText(shared, [C.id, D.id], 'new owners')
    const first = ids([C, D])[0]!
    expect(result).toEqual({
      status: 'invalid',
      reason: `${sentence} The new owner ${first} did not sign the change with a device for each suite.`,
    })
  })

  it('verifyRelease 2 of 3: A and B share their one key, C signs with its own key: 1 of 2, with the warning', async () => {
    const shared = hw()
    const cKey = hw()
    const A = await holder('A', [shared])
    const B = await holder('B', [shared])
    const C = await holder('C', [cKey])
    const policy = policyOf([A.id, B.id, C.id], 2)
    const bytes = encodeRelease(release([A, B, C], [await A.head(), await B.head(), await C.head()], POLICY))
    const signature = shared.sign(bytes, RELEASE_NAMESPACE)
    const result = await verifyRelease(
      bytes,
      [
        { person: A.id, key: shared.publicKey, signature },
        { person: B.id, key: shared.publicKey, signature },
        { person: C.id, key: cKey.publicKey, signature: cKey.sign(bytes, RELEASE_NAMESPACE) },
      ],
      { logs: await logsOf(A, B, C), steps: firstSteps(policy) },
    )
    const sentence = await sharedText(shared, [A.id, B.id], 'owners')
    expect(result).toMatchObject({ status: 'invalid', reason: `${sentence} 1 of 2 owners approved it.` })
    expect(result.warnings).toEqual([sentence])
  })

  it('verifyRelease: an owner with a shared key and an own second device counts through the second', async () => {
    const shared = hw()
    const aOwn = hw()
    const A = await holder('A', [shared, aOwn])
    const B = await holder('B', [shared])
    const policy = policyOf([A.id, B.id], 1)
    const bytes = encodeRelease(release([A, B], [await A.head(), await B.head()], POLICY))
    const signature = shared.sign(bytes, RELEASE_NAMESPACE)
    const result = await verifyRelease(
      bytes,
      [
        { person: A.id, key: shared.publicKey, signature },
        { person: A.id, key: aOwn.publicKey, signature: aOwn.sign(bytes, RELEASE_NAMESPACE) },
        { person: B.id, key: shared.publicKey, signature },
      ],
      { logs: await logsOf(A, B), steps: firstSteps(policy) },
    )
    const sentence = await sharedText(shared, [A.id, B.id], 'owners')
    // A verified answer also carries the sentence: the person sees that a key is shared.
    expect(result).toMatchObject({ status: 'verified', warnings: [sentence] })
    // With threshold 2 only A counts.
    const two = await verifyRelease(
      bytes,
      [
        { person: A.id, key: shared.publicKey, signature },
        { person: A.id, key: aOwn.publicKey, signature: aOwn.sign(bytes, RELEASE_NAMESPACE) },
        { person: B.id, key: shared.publicKey, signature },
      ],
      { logs: await logsOf(A, B), steps: firstSteps(policyOf([A.id, B.id], 2)) },
    )
    expect(two).toMatchObject({ status: 'invalid', reason: `${sentence} 1 of 2 owners approved it.` })
  })

  it('verifyRelease: each good signature takes part, also of a suite that the owner does not need', async () => {
    // A needs the suite of a hardware key. B needs a plain key, also holds A's hardware key, and signs with both.
    const shared = hw()
    const A = await holder('A', [shared])
    const bPlain = testKey()
    const bRecovery = hw()
    const bFirst = await inception([bPlain], [bRecovery], [PLAIN])
    const b = await logOf([
      bFirst,
      await rotation(bFirst, 1, bRecovery, [bPlain, shared], [bRecovery], { suites: [PLAIN] }),
    ])
    const cKey = hw()
    const C = await holder('C', [cKey])
    const logs = new Map([...(await logsOf(A, C)), [b.person, b]])
    const record: Release = {
      ...release([A, C], [await A.head(), await C.head()], POLICY),
      signers: [
        { person: A.id, keylog: await A.head() },
        { person: b.person, keylog: b.head },
        { person: C.id, keylog: await C.head() },
      ],
    }
    const bytes = encodeRelease(record)
    const signature = shared.sign(bytes, RELEASE_NAMESPACE)
    const signatures: ReleaseSignature[] = [
      { person: A.id, key: shared.publicKey, signature },
      { person: b.person, key: shared.publicKey, signature },
      { person: b.person, key: bPlain.publicKey, signature: bPlain.sign(bytes, RELEASE_NAMESPACE) },
      { person: C.id, key: cKey.publicKey, signature: cKey.sign(bytes, RELEASE_NAMESPACE) },
    ]
    const sentence = await sharedText(shared, [A.id, b.person], 'owners')
    // B and C count; A does not.
    const owners = [A.id, b.person, C.id]
    expect(await verifyRelease(bytes, signatures, { logs, steps: firstSteps(policyOf(owners, 2)) })).toMatchObject({
      status: 'verified',
      warnings: [sentence],
    })
    expect(await verifyRelease(bytes, signatures, { logs, steps: firstSteps(policyOf(owners, 3)) })).toMatchObject({
      status: 'invalid',
      reason: `${sentence} 2 of 3 owners approved it.`,
    })
  })

  it('verifyRelease: an owner who is not complete takes no part, so the key counts for the other owner', async () => {
    // B needs two suites and signs only with the shared key: B does not count, and A counts with the key.
    const shared = hw()
    const A = await holder('A', [shared])
    const bPlain = testKey()
    const B = await holder('B', [shared, bPlain])
    const bytes = encodeRelease(release([A, B], [await A.head(), await B.head()], POLICY))
    const signature = shared.sign(bytes, RELEASE_NAMESPACE)
    const result = await verifyRelease(
      bytes,
      [
        { person: A.id, key: shared.publicKey, signature },
        { person: B.id, key: shared.publicKey, signature },
      ],
      { logs: await logsOf(A, B), steps: firstSteps(policyOf([A.id, B.id], 1)) },
    )
    expect(result).toMatchObject({ status: 'verified', warnings: [] })
  })

  it('verifyRelease: a kept chain that makes a second owner complete removes both owners of the shared key', async () => {
    // B held the shared key at the head that the release names, then removed it and kept only the next release.
    const shared = hw()
    const A = await holder('A', [shared])
    const cKey = hw()
    const C = await holder('C', [cKey])
    const bOwn = hw()
    const [r1, r2, r3] = [hw(), hw(), hw()]
    const bFirst = await inception([bOwn], [r1], [HW])
    const bSecond = await rotation(bFirst, 1, r1, [bOwn, shared], [r2], { suites: [HW] })
    const owners = [A.id, C.id]
    const base = release([A, C], [await A.head(), await C.head()], POLICY)
    const bHead = await recordId('keylog1', bSecond.bytes)
    const bPerson = await recordId('keylog1', bFirst.bytes)
    const r0: Release = {
      ...base,
      signers: [...base.signers, { person: bPerson, keylog: bHead }].toSorted((x, y) => (x.person < y.person ? -1 : 1)),
    }
    const bytes = encodeRelease(r0)
    const next = encodeRelease({ ...r0, sequence: 1, previous: await recordId('stmt1', bytes) })
    const bThird = await rotation(bSecond, 2, r2, [bOwn], [r3], {
      suites: [HW],
      retain: [await recordId('stmt1', next)],
    })
    const b = await logOf([bFirst, bSecond, bThird])
    const logs = new Map([...(await logsOf(A, C)), [b.person, b]])
    const signature = shared.sign(bytes, RELEASE_NAMESPACE)
    const signatures: ReleaseSignature[] = [
      { person: A.id, key: shared.publicKey, signature },
      { person: b.person, key: shared.publicKey, signature },
      { person: C.id, key: cKey.publicKey, signature: cKey.sign(bytes, RELEASE_NAMESPACE) },
    ]
    const steps = firstSteps(policyOf([...owners, b.person], 2))
    // Without the later release, the signature of B does not count, so A counts with the key: 2 of 2.
    expect(await verifyRelease(bytes, signatures, { logs, steps })).toMatchObject({ status: 'verified', warnings: [] })
    // With it, B is complete, the key counts for none, and only C counts.
    const sentence = await sharedText(shared, [A.id, b.person], 'owners')
    expect(await verifyRelease(bytes, signatures, { logs, steps, later: [next] })).toMatchObject({
      status: 'invalid',
      reason: `${sentence} 1 of 2 owners approved it.`,
      warnings: [sentence],
    })
  })

  it('verifyRelease: a release that names one signer twice is refused', async () => {
    const aKey = hw()
    const A = await holder('A', [aKey])
    const head = await A.head()
    const record: Release = {
      ...release([A], [head], POLICY),
      signers: [
        { person: A.id, keylog: head },
        { person: A.id, keylog: head },
      ],
    }
    const bytes = encodeRelease(record)
    const result = await verifyRelease(
      bytes,
      [{ person: A.id, key: aKey.publicKey, signature: aKey.sign(bytes, RELEASE_NAMESPACE) }],
      { logs: await logsOf(A), steps: firstSteps(policyOf([A.id], 1)) },
    )
    expect(result).toMatchObject({ status: 'invalid', reason: 'The release names one signer twice.' })
  })

  it('a stranger cannot list the device key of another person: verifyLog refuses its key log (the proof of possession)', async () => {
    const victim = hw()
    const sOwn = hw()
    const sRecovery = hw()
    const first = await inception([sOwn], [sRecovery], [HW])
    // The rotation key signs; the added key of the victim does not.
    const forged = await rotation(first, 1, sRecovery, [sOwn, victim], [sRecovery], { suites: [HW], added: [] })
    expect(await verifyLog([first, forged])).toEqual({
      status: 'invalid',
      at: 1,
      reason: 'The entry has the wrong number of signatures.',
    })
  })

  it('checkRotation: new owners with a shared key and an own second device each count through the second', async () => {
    const shared = hw()
    const O = await Person.make('O', [hw()])
    const C = await holder('C', [shared, hw()])
    const D = await holder('D', [shared, hw()])
    const s1 = firstStep(await firstPolicy([O], 1))
    const X = await change({ before: s1, owners: [C, D], threshold: 1, from: 0 })
    await O.anchor(X)
    expect((await checkRotation(X.bytes, context(s1, await logsOf(O, C, D), [X]))).status).toBe('valid')
  })

  it('verifyCheckpoint: only the author and the persons of the roster take part', async () => {
    const shared = hw()
    const friendKey = hw()
    const A = await holder('A', [shared])
    const B = await holder('B', [shared])
    const F = await holder('F', [friendKey])
    const logs = await logsOf(A, B, F)
    const bytes = encodeCheckpoint({
      v: 1,
      kind: 'checkpoint',
      subject: 'branch1:aurora',
      sequence: 0,
      previous: null,
      size: 0,
      root: 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      claimed: '2026-12-17T10:00:00Z',
    })
    const signature = shared.sign(bytes, CHECKPOINT_NAMESPACE)
    const item = async (p: Person, key: TestKey, sig = key.sign(bytes, CHECKPOINT_NAMESPACE)) => ({
      person: p.id,
      keylog: await p.head(),
      key: key.publicKey,
      signature: sig,
    })
    const items = [await item(A, shared, signature), await item(B, shared, signature), await item(F, friendKey)]
    // With no roster, B takes part: the key of the author counts for none.
    const open = await verifyCheckpoint(bytes, items, { logs, author: A.id, witnesses: 1 })
    expect(open).toMatchObject({
      status: 'invalid',
      reason: `${await sharedText(shared, [A.id, B.id], 'persons')} The author or enough witnesses did not sign.`,
    })
    // With the roster [F], B takes no part and never counts.
    expect(await verifyCheckpoint(bytes, items, { logs, author: A.id, witnesses: 1, roster: [F.id] })).toMatchObject({
      status: 'valid',
      signers: [A.id, F.id],
    })
    // A person outside the roster never counts as a witness.
    const outside = [await item(A, shared, signature), await item(F, friendKey)]
    expect(await verifyCheckpoint(bytes, outside, { logs, author: A.id, witnesses: 1, roster: [B.id] })).toMatchObject({
      status: 'invalid',
      signers: [A.id],
    })
    // A roster above its limit, or with an item that is no key log ID, is refused before any work.
    for (const roster of [Array.from({ length: MAX_CHECKPOINT_ROSTER + 1 }, () => F.id), ['F'], 'F'])
      expect(
        await verifyCheckpoint(bytes, items, { logs, author: A.id, roster: roster as unknown as string[] }),
      ).toMatchObject({
        status: 'invalid',
        reason: `The roster is not a list of at most ${MAX_CHECKPOINT_ROSTER} key log IDs.`,
      })
  })
})
