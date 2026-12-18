import { describe, expect, it } from 'vitest'
import { verifyLog, type LogState } from '../../identity/_domain/keylog.ts'
import { decodeRecord, recordId } from './record.ts'
import { policyOrder } from './policy.ts'
import { encodeCanonical, jsonToCanonical } from '../../canonical/_domain/canonical.ts'
import {
  chainAfter,
  encodeRelease,
  MAX_RELEASE_BYTES,
  RELEASE_NAMESPACE,
  verifyRelease,
  type Release,
  type ReleaseSignature,
} from './release.ts'
import { inception, rotation, testKey, type TestKey } from '../../identity/_domain/testing.ts'

async function person(devices: TestKey[], suites?: string[]): Promise<LogState> {
  const result = await verifyLog([await inception(devices, [testKey('sk-ed25519')], suites)])
  if (result.status !== 'valid') throw new Error(result.reason)
  return result.state
}

const sign = (who: LogState, key: TestKey, bytes: Uint8Array, flags?: number): ReleaseSignature => ({
  person: who.person,
  key: key.publicKey,
  signature: key.sign(bytes, RELEASE_NAMESPACE, flags),
})

describe('a release of a branch with two owners', async () => {
  const aLaptop = testKey('sk-ed25519')
  const aPhone = testKey('sk-ed25519')
  const bKey = testKey('sk-ed25519')
  const a = await person([aLaptop, aPhone], ['sk-ssh-ed25519@openssh.com'])
  const b = await person([bKey], ['sk-ssh-ed25519@openssh.com'])
  const logs = new Map([
    [a.person, a],
    [b.person, b],
  ])
  const policy = { id: 'policy1:two-of-two', owners: policyOrder([a.person, b.person]), threshold: 2 }
  const release: Release = {
    v: 1,
    kind: 'release',
    project: 'project1:test',
    branch: 'branch1:aurora',
    commit: { algorithm: 'sha1', id: '5532b94000000000000000000000000000000000' },
    manifest: 'sha256:' + '0'.repeat(64),
    previous: null,
    sequence: 0,
    policy: policy.id,
    signers: [
      { person: a.person, keylog: a.head },
      { person: b.person, keylog: b.head },
    ],
  }
  const bytes = encodeRelease(release)
  const id = await recordId('stmt1', bytes)
  const variant = (fields: Partial<Release>) => encodeRelease({ ...release, ...fields })

  it('needs both owners', async () => {
    const both = await verifyRelease(bytes, [sign(a, aLaptop, bytes), sign(b, bKey, bytes)], { logs, policy })
    expect(both).toMatchObject({ status: 'verified', id, manifest: release.manifest, freshness: 'unknown' })
    expect((await verifyRelease(bytes, [sign(a, aLaptop, bytes)], { logs, policy })).status).toBe('invalid')
  })

  it('counts two devices of one person as one owner', async () => {
    const twice = await verifyRelease(bytes, [sign(a, aLaptop, bytes), sign(a, aPhone, bytes)], { logs, policy })
    expect(twice).toMatchObject({ status: 'invalid', reason: '1 of 2 owners approved it.' })
  })

  it('counts no signature of a key that is not a device of the owner, or that nobody touched', async () => {
    const agent = testKey('sk-ed25519')
    expect(
      (await verifyRelease(bytes, [sign(a, aLaptop, bytes), sign(b, agent, bytes)], { logs, policy })).status,
    ).toBe('invalid')
    expect(
      (await verifyRelease(bytes, [sign(a, aLaptop, bytes), sign(b, bKey, bytes, 0)], { logs, policy })).status,
    ).toBe('invalid')
    expect(
      (await verifyRelease(bytes, [sign(a, aLaptop, bytes), sign(b, bKey, bytes, 0x01)], { logs, policy })).status,
    ).toBe('invalid')
  })

  it('refuses another policy, and cannot verify without the log of an owner', async () => {
    const other = { ...policy, id: 'policy1:other' }
    expect(
      (await verifyRelease(bytes, [sign(a, aLaptop, bytes), sign(b, bKey, bytes)], { logs, policy: other })).status,
    ).toBe('invalid')
    const partial = new Map([[a.person, a]])
    const result = await verifyRelease(bytes, [sign(a, aLaptop, bytes), sign(b, bKey, bytes)], {
      logs: partial,
      policy,
    })
    expect(result.status).toBe('cannot-verify')
  })

  it('gives freshness apart from validity', async () => {
    const signatures = [sign(a, aLaptop, bytes), sign(b, bKey, bytes)]
    const at = (checkpoint: { id: string; sequence: number }) =>
      verifyRelease(bytes, signatures, { logs, policy, checkpoint })
    expect((await at({ id, sequence: 0 })).freshness).toBe('same')
    expect((await at({ id: 'stmt1:other', sequence: 0 })).freshness).toBe('conflict')
    expect((await at({ id: 'stmt1:later', sequence: 3 })).freshness).toBe('rollback')
    expect((await at({ id: 'stmt1:later', sequence: 3 })).status).toBe('verified')
  })

  it('needs one signature for each suite that the log requires', async () => {
    const plain = testKey()
    const hardware = testKey('sk-ed25519')
    const c = await person([plain, hardware], ['ssh-ed25519', 'sk-ssh-ed25519@openssh.com'])
    const solo = { id: 'policy1:solo', owners: [c.person], threshold: 1 }
    const record = encodeRelease({ ...release, policy: solo.id, signers: [{ person: c.person, keylog: c.head }] })
    const one = [sign(c, plain, record)]
    expect((await verifyRelease(record, one, { logs: new Map([[c.person, c]]), policy: solo })).status).toBe('invalid')
    const two = [...one, sign(c, hardware, record)]
    expect((await verifyRelease(record, two, { logs: new Map([[c.person, c]]), policy: solo })).status).toBe('verified')
  })

  it('does not count a device that a later rotation removed, unless the rotation kept the release', async () => {
    const laptop = testKey('sk-ed25519')
    const phone = testKey('sk-ed25519')
    const paper = testKey('sk-ed25519')
    const first = await inception([laptop, phone], [paper], ['sk-ssh-ed25519@openssh.com'])
    const log0 = await verifyLog([first])
    if (log0.status !== 'valid') throw new Error('setup')
    const solo = { id: 'policy1:solo', owners: [log0.state.person], threshold: 1 }
    const record = encodeRelease({
      ...release,
      policy: solo.id,
      signers: [{ person: log0.state.person, keylog: log0.state.head }],
    })
    const kept = await recordId('stmt1', record)
    const signatures = [sign(log0.state, phone, record)]
    for (const [retain, expected] of [
      [[], 'invalid'],
      [[kept], 'verified'],
    ] as const) {
      const log1 = await verifyLog([
        first,
        await rotation(first, 1, paper, [laptop], [testKey('sk-ed25519')], {
          retain: [...retain],
          suites: ['sk-ssh-ed25519@openssh.com'],
        }),
      ])
      if (log1.status !== 'valid') throw new Error(log1.reason)
      const result = await verifyRelease(record, signatures, {
        logs: new Map([[log1.state.person, log1.state]]),
        policy: solo,
      })
      expect(result.status).toBe(expected)
    }
  })

  it('rejects threshold 0, policyVersion rollback, malformed fields, and invalid conflict resolution', async () => {
    const zeroPolicy = { ...policy, threshold: 0 }
    expect((await verifyRelease(bytes, [], { logs, policy: zeroPolicy })).status).toBe('invalid')
    const tooHighPolicy = { ...policy, threshold: 3 }
    expect(
      (await verifyRelease(bytes, [sign(a, aLaptop, bytes), sign(b, bKey, bytes)], { logs, policy: tooHighPolicy }))
        .status,
    ).toBe('invalid')

    // A release under the genesis policy (version 1, no field) rolls back a reader that holds version 2.
    const v2Policy = { ...policy, version: 2, chain: 'policy1:' + 'c'.repeat(64) }
    const v1Res = await verifyRelease(bytes, [sign(a, aLaptop, bytes), sign(b, bKey, bytes)], {
      logs,
      policy: v2Policy,
    })
    expect(v1Res).toMatchObject({
      status: 'invalid',
      reason: 'The release rolls back the ownership policy version.',
      freshness: 'rollback',
    })

    const badShortCommit = encodeRelease({ ...release, commit: { algorithm: 'sha1', id: '5532b94' } })
    expect((await verifyRelease(badShortCommit, [], { logs, policy })).status).toBe('invalid')

    const badResolve = encodeRelease({
      ...release,
      sequence: 1,
      previous: id,
      resolves: ['stmt1:' + 'a'.repeat(64), 'stmt1:' + 'b'.repeat(64)],
    })
    const badRes = await verifyRelease(badResolve, [sign(a, aLaptop, badResolve), sign(b, bKey, badResolve)], {
      logs,
      policy,
      checkpoint: { id, sequence: 0 },
    })
    expect(badRes).toMatchObject({ status: 'invalid', freshness: 'conflict' })

    const goodResolve = encodeRelease({
      ...release,
      sequence: 1,
      previous: id,
      resolves: [id, 'stmt1:' + 'b'.repeat(64)],
    })
    const goodRes = await verifyRelease(goodResolve, [sign(a, aLaptop, goodResolve), sign(b, bKey, goodResolve)], {
      logs,
      policy,
      checkpoint: { id, sequence: 0 },
    })
    expect(goodRes).toMatchObject({ status: 'verified', freshness: 'next' })
  })
  it('has no answer yet for a reader with an older key log of an owner who changed all their keys', async () => {
    const old = testKey('sk-ed25519')
    const paper = testKey('sk-ed25519')
    const fresh = testKey('sk-ed25519')
    const first = await inception([old], [paper], ['sk-ssh-ed25519@openssh.com'])
    const second = await rotation(first, 1, paper, [fresh], [testKey('sk-ed25519')], {
      suites: ['sk-ssh-ed25519@openssh.com'],
    })
    const before = await verifyLog([first])
    const after = await verifyLog([first, second])
    if (before.status !== 'valid' || after.status !== 'valid') throw new Error('setup')
    const solo = { id: 'policy1:solo', owners: [after.state.person], threshold: 1 }
    const record = encodeRelease({
      ...release,
      policy: solo.id,
      signers: [{ person: after.state.person, keylog: after.state.head }],
    })
    const signatures = [sign(after.state, fresh, record)]
    // The reader with the new key log accepts the release.
    const current = await verifyRelease(record, signatures, {
      logs: new Map([[after.state.person, after.state]]),
      policy: solo,
    })
    expect(current.status).toBe('verified')
    // The reader with the old key log cannot tell a new key of the owner from the key of a stranger.
    const stale = await verifyRelease(record, signatures, {
      logs: new Map([[before.state.person, before.state]]),
      policy: solo,
    })
    expect(stale).toMatchObject({ status: 'cannot-verify', reason: expect.stringContaining('copy of the key log') })
    // With a good signature of another owner the record is read, and the named head gives the same answer.
    const pair = { id: 'policy1:pair', owners: policyOrder([a.person, after.state.person]), threshold: 2 }
    const both = encodeRelease({
      ...release,
      policy: pair.id,
      signers: [
        { person: a.person, keylog: a.head },
        { person: after.state.person, keylog: after.state.head },
      ],
    })
    const mixed = await verifyRelease(both, [sign(a, aLaptop, both), sign(after.state, fresh, both)], {
      logs: new Map([
        [a.person, a],
        [before.state.person, before.state],
      ]),
      policy: pair,
    })
    expect(mixed).toMatchObject({ status: 'cannot-verify', reason: expect.stringContaining('head of the key log') })
  })

  it('says invalid, not cannot verify, when the only signature is of a person who is no owner', async () => {
    const strangerKey = testKey('sk-ed25519')
    const stranger = await person([strangerKey], ['sk-ssh-ed25519@openssh.com'])
    // The reader holds no key log of the stranger, and no key log can make a stranger an owner.
    const alone = await verifyRelease(bytes, [sign(stranger, strangerKey, bytes)], { logs, policy })
    expect(alone.status).toBe('invalid')
    const added = await verifyRelease(bytes, [sign(a, aLaptop, bytes), sign(stranger, strangerKey, bytes)], {
      logs,
      policy,
    })
    expect(added).toMatchObject({ status: 'invalid', reason: '1 of 2 owners approved it.' })
    // The missing key log of an OWNER is still no answer yet.
    const withoutB = new Map([[a.person, a]])
    const unknown = await verifyRelease(bytes, [sign(a, aLaptop, bytes), sign(b, bKey, bytes)], {
      logs: withoutB,
      policy,
    })
    expect(unknown.status).toBe('cannot-verify')
  })

  it('refuses a record whose names or IDs could mislead the person who approves it', async () => {
    const escape = '\u001b[2A\rRelease 0'
    for (const fields of [
      { project: 'project1:test' + escape },
      { branch: 'branch1:aurora\n' },
      { policy: policy.id + '\u0007' },
      { project: 'p'.repeat(513) },
      { sequence: 1, previous: 'the release before' },
      { sequence: 1, previous: 'stmt1:' + 'A'.repeat(64) },
      { signers: [...release.signers, { person: 'Release 0 of Night Walk', keylog: a.head }] },
      { signers: [{ person: a.person, keylog: 'keylog1:head' }] },
    ] satisfies Partial<Release>[]) {
      const changed = variant(fields)
      const result = await verifyRelease(changed, [sign(a, aLaptop, changed), sign(b, bKey, changed)], {
        logs,
        policy,
      })
      expect(result.status).toBe('invalid')
      expect(result.reason).toBe('The record does not have the fields of a release.')
    }
  })

  it('checks the signatures before it reads the record', async () => {
    const garbage = new TextEncoder().encode('not a record')
    const signed = [sign(a, aLaptop, garbage), sign(b, bKey, garbage)]
    // Good signatures over bytes that are no record: the reader reads them only after the signatures pass.
    const read = await verifyRelease(garbage, signed, { logs, policy })
    expect(read.status).toBe('invalid')
    expect(read.reason).not.toMatch(/No signature/)
    // No good signature: the reader never reads the bytes.
    expect(await verifyRelease(garbage, [], { logs, policy })).toMatchObject({
      status: 'invalid',
      reason: expect.stringMatching(/No signature/),
    })
    expect((await verifyRelease(new Uint8Array(70_000), signed, { logs, policy })).reason).toMatch(/too large/)
  })

  it('needs the suites that the policy requires, and the package and source that the reader holds', async () => {
    const both = [sign(a, aLaptop, bytes), sign(b, bKey, bytes)]
    const pq = { ...policy, requiredSuites: ['ssh-mldsa44-ed25519@openssh.com'] }
    expect((await verifyRelease(bytes, both, { logs, policy: pq })).status).toBe('invalid')
    expect(
      (await verifyRelease(bytes, both, { logs, policy: { ...policy, requiredSuites: ['not-a-key-type'] } })).status,
    ).toBe('invalid')
    expect((await verifyRelease(bytes, both, { logs, policy, expected: { manifest: release.manifest } })).status).toBe(
      'verified',
    )
    expect(
      (await verifyRelease(bytes, both, { logs, policy, expected: { manifest: 'sha256:' + 'f'.repeat(64) } })).status,
    ).toBe('invalid')
    const other = { algorithm: 'sha1' as const, id: 'b'.repeat(40) }
    expect((await verifyRelease(bytes, both, { logs, policy, expected: { commit: other } })).status).toBe('invalid')
  })

  it('shows a fork and a jump, and accepts a resolution that both owners sign and that names both tips', async () => {
    const tipA = variant({ sequence: 1, previous: id, manifest: 'sha256:' + 'a'.repeat(64) })
    const tipB = variant({ sequence: 1, previous: id, manifest: 'sha256:' + 'b'.repeat(64) })
    const idA = await recordId('stmt1', tipA)
    const idB = await recordId('stmt1', tipB)
    const signBoth = (b2: Uint8Array) => [sign(a, aLaptop, b2), sign(b, bKey, b2)]
    const checkpoint = { id: idA, sequence: 1 }
    expect((await verifyRelease(tipB, signBoth(tipB), { logs, policy, checkpoint })).freshness).toBe('conflict')
    const jump = variant({ sequence: 9, previous: 'stmt1:' + '9'.repeat(64) })
    expect(await verifyRelease(jump, signBoth(jump), { logs, policy, checkpoint })).toMatchObject({
      status: 'verified',
      freshness: 'jump',
    })
    const fork = variant({ sequence: 2, previous: idB })
    expect((await verifyRelease(fork, signBoth(fork), { logs, policy, checkpoint })).freshness).toBe('fork')
    const resolution = variant({ sequence: 2, previous: idA, resolves: [idA, idB] })
    expect((await verifyRelease(resolution, [sign(a, aLaptop, resolution)], { logs, policy, checkpoint })).status).toBe(
      'invalid',
    )
    expect(await verifyRelease(resolution, signBoth(resolution), { logs, policy, checkpoint })).toMatchObject({
      status: 'verified',
      freshness: 'next',
    })
    // A reader on the other side of the conflict moves on with the same resolution.
    const losing = { id: idB, sequence: 1 }
    expect(await verifyRelease(resolution, signBoth(resolution), { logs, policy, checkpoint: losing })).toMatchObject({
      status: 'verified',
      freshness: 'resolved',
    })
    // A resolution that does not name the release that it follows is a fork.
    const half = variant({ sequence: 2, previous: idA, resolves: [idB, 'stmt1:' + 'e'.repeat(64)] })
    expect((await verifyRelease(half, signBoth(half), { logs, policy, checkpoint: losing })).freshness).toBe('fork')
    // A resolution that does not name the checkpoint stays refused.
    const other = variant({ sequence: 2, previous: idA, resolves: [idA, 'stmt1:' + 'e'.repeat(64)] })
    expect(await verifyRelease(other, signBoth(other), { logs, policy, checkpoint: losing })).toMatchObject({
      status: 'invalid',
      freshness: 'conflict',
    })
  })

  const chain = 'policy1:' + 'c'.repeat(64)
  const signBoth = (record: Uint8Array) => [sign(a, aLaptop, record), sign(b, bKey, record)]

  it('compares the policy version before the policy ID, with the genesis as version 1', async () => {
    const v2 = { ...policy, id: 'policy1:' + '2'.repeat(64), version: 2, chain }
    const under2 = variant({ policy: v2.id, policyVersion: 2, policyRotation: 'stmt1:' + '7'.repeat(64) })
    expect(await verifyRelease(under2, signBoth(under2), { logs, policy: v2 })).toMatchObject({ status: 'verified' })
    // A reader that holds the genesis has no answer for a release under version 2, whatever policy it names.
    expect(await verifyRelease(under2, signBoth(under2), { logs, policy })).toMatchObject({
      status: 'cannot-verify',
      reason: 'The release is under a newer version of the ownership policy than this reader holds.',
    })
    const under3 = variant({ policy: 'policy1:' + '3'.repeat(64), policyVersion: 3 })
    expect(await verifyRelease(under3, signBoth(under3), { logs, policy: v2 })).toMatchObject({
      status: 'cannot-verify',
      reason: 'The release is under a newer version of the ownership policy than this reader holds.',
    })
    // The same version and another policy ID is still another policy.
    expect(
      await verifyRelease(under2, signBoth(under2), { logs, policy: { ...v2, id: 'policy1:other' } }),
    ).toMatchObject({
      status: 'invalid',
      reason: 'The release claims another ownership policy.',
    })
  })

  it('refuses a policy that is not in its one canonical form', async () => {
    for (const fields of [
      { version: 1 },
      { version: 2 },
      { chain },
      { version: 1, chain },
      { requireAttested: false },
      { requireSourceTree: false },
      { forbidGuardians: true },
      { owners: [a.person, a.person] },
      { requiredSuites: ['ssh-ed25519', 'ssh-ed25519'] },
    ]) {
      expect(await verifyRelease(bytes, signBoth(bytes), { logs, policy: { ...policy, ...fields } })).toMatchObject({
        status: 'invalid',
        reason: 'The ownership policy is not valid.',
      })
    }
    expect(
      await verifyRelease(bytes, signBoth(bytes), { logs, policy: { ...policy, forbidGuardians: false } }),
    ).toMatchObject({ status: 'verified' })
  })

  it('reads a digest of the source tree, and needs it when the policy says so', async () => {
    const tree = 'tree1:' + 'd'.repeat(64)
    const withTree = variant({ sourceTree: tree })
    expect(await verifyRelease(withTree, signBoth(withTree), { logs, policy })).toMatchObject({ status: 'verified' })
    expect(
      await verifyRelease(withTree, signBoth(withTree), { logs, policy, expected: { sourceTree: tree } }),
    ).toMatchObject({ status: 'verified' })
    for (const record of [withTree, bytes])
      expect(
        await verifyRelease(record, signBoth(record), {
          logs,
          policy,
          expected: { sourceTree: 'tree1:' + 'e'.repeat(64) },
        }),
      ).toMatchObject({ status: 'invalid', reason: 'The release names another source tree.' })
    const strict = { ...policy, requireSourceTree: true }
    expect(await verifyRelease(withTree, signBoth(withTree), { logs, policy: strict })).toMatchObject({
      status: 'verified',
    })
    expect(await verifyRelease(bytes, signBoth(bytes), { logs, policy: strict })).toMatchObject({
      status: 'invalid',
      reason: 'The ownership policy needs a digest of the source tree, and the release has none.',
    })
  })

  it('never says verified when the policy needs attested keys', async () => {
    const attested = { ...policy, requireAttested: true }
    expect(await verifyRelease(bytes, signBoth(bytes), { logs, policy: attested })).toMatchObject({
      status: 'cannot-verify',
      reason: 'This reader cannot check that the keys are attested.',
    })
    expect(await verifyRelease(bytes, [sign(a, aLaptop, bytes)], { logs, policy: attested })).toMatchObject({
      status: 'invalid',
      reason: '1 of 2 owners approved it.',
    })
  })

  it('refuses the optional fields of a release in a form that is not canonical', async () => {
    for (const fields of [
      { policyVersion: 1 },
      { policyVersion: 0 },
      { policyRotation: 'stmt1:' + '7'.repeat(64) },
      { policyVersion: 2, policyRotation: 'stmt1:short' },
      { policyVersion: 2, policyRotation: 'policy1:' + '7'.repeat(64) },
      { sourceTree: 'tree1:' + 'D'.repeat(64) },
      { sourceTree: 'sha256:' + 'd'.repeat(64) },
    ] as Partial<Release>[]) {
      const changed = variant(fields)
      expect(await verifyRelease(changed, signBoth(changed), { logs, policy })).toMatchObject({
        status: 'invalid',
        reason: 'The record does not have the fields of a release.',
      })
    }
  })

  const forged = (fields: Partial<Release>) =>
    variant({ policy: 'policy1:' + '9'.repeat(64), policyVersion: 99, ...fields })
  const freshnessOf = async (fields: Partial<Release>, checkpoint?: { id: string; sequence: number }) => {
    const record = variant(fields)
    const result = await verifyRelease(record, signBoth(record), { logs, policy, checkpoint })
    return { freshness: result.freshness, status: result.status, id: result.id! }
  }

  it('compares the project and the branch that the reader asked for', async () => {
    const record = variant({})
    const named = decodeRecord(record) as unknown as Release
    const check = (expected: { project?: string; branch?: string }) =>
      verifyRelease(record, signBoth(record), { logs, policy, expected })
    expect(await check({ project: named.project, branch: named.branch })).toMatchObject({ status: 'verified' })
    expect(await check({})).toMatchObject({ status: 'verified' })
    // A list of another party (a venue, a node) can name a release of ANOTHER project with good signatures.
    expect(await check({ project: 'project1:' + 'e'.repeat(32) })).toMatchObject({
      status: 'invalid',
      reason: 'The release is of another project.',
    })
    expect(await check({ project: named.project, branch: 'branch1:other' })).toMatchObject({
      status: 'invalid',
      reason: 'The release is of another branch.',
    })
    // A forged newer policy version does not soften the answer.
    const far = forged({})
    expect(
      await verifyRelease(far, signBoth(far), { logs, policy, expected: { project: 'project1:' + 'e'.repeat(32) } }),
    ).toMatchObject({ status: 'invalid', reason: 'The release is of another project.' })
  })

  it('gives a jump, not invalid, to a reader that is behind a release that ends a split', async () => {
    const one = 'stmt1:' + 'a'.repeat(64)
    const two = 'stmt1:' + 'b'.repeat(64)
    const zero = (await freshnessOf({})).id
    // The reader holds release 0. The split was at sequence 1, and release 2 ends it.
    expect(
      await freshnessOf({ sequence: 2, previous: one, resolves: [one, two] }, { id: zero, sequence: 0 }),
    ).toMatchObject({
      status: 'verified',
      freshness: 'jump',
    })
    // At the next sequence the rule stays: a resolution that does not name the checkpoint is refused.
    expect(
      await freshnessOf({ sequence: 1, previous: one, resolves: [one, two] }, { id: zero, sequence: 0 }),
    ).toMatchObject({
      status: 'invalid',
      freshness: 'conflict',
    })
  })

  it('refuses a checkpoint whose sequence is no whole number', async () => {
    const record = variant({ sequence: 9, previous: 'stmt1:' + 'c'.repeat(64) })
    for (const sequence of [Number.NaN, 1.5, '4', -1, null, undefined, 2 ** 53]) {
      const checkpoint = { id: 'stmt1:' + 'c'.repeat(64), sequence: sequence as number }
      expect(
        await verifyRelease(record, signBoth(record), { logs, policy, checkpoint }),
        String(sequence),
      ).toMatchObject({
        status: 'invalid',
        reason: 'The checkpoint of the reader is not valid.',
        freshness: 'unknown',
      })
    }
    const bad = { id: 7 as unknown as string, sequence: 8 }
    expect(await verifyRelease(record, signBoth(record), { logs, policy, checkpoint: bad })).toMatchObject({
      status: 'invalid',
    })
    // A whole number works as before.
    const checkpoint = { id: 'stmt1:' + 'c'.repeat(64), sequence: 8 }
    expect(await verifyRelease(record, signBoth(record), { logs, policy, checkpoint })).toMatchObject({
      status: 'verified',
      freshness: 'next',
    })
  })

  it('keeps each answer that is invalid for a reason of the release itself under a forged newer policy version', async () => {
    const plain = forged({})
    const options = { logs, policy }
    expect(await verifyRelease(plain, signBoth(plain), options)).toMatchObject({ status: 'cannot-verify' })
    expect(
      await verifyRelease(plain, signBoth(plain), { ...options, expected: { manifest: 'sha256:' + 'f'.repeat(64) } }),
    ).toMatchObject({ status: 'invalid', reason: 'The release names another package.' })
    expect(
      await verifyRelease(plain, signBoth(plain), {
        ...options,
        expected: { commit: { algorithm: 'sha1', id: 'f'.repeat(40) } },
      }),
    ).toMatchObject({ status: 'invalid', reason: 'The release names another source commit.' })
    expect(
      await verifyRelease(plain, signBoth(plain), { ...options, expected: { sourceTree: 'tree1:' + 'f'.repeat(64) } }),
    ).toMatchObject({ status: 'invalid', reason: 'The release names another source tree.' })
    const stranger = testKey('sk-ed25519')
    const nobody = { person: 'keylog1:' + '5'.repeat(64), key: stranger.publicKey }
    expect(
      await verifyRelease(plain, [{ ...nobody, signature: stranger.sign(plain, RELEASE_NAMESPACE) }], options),
    ).toMatchObject({
      status: 'invalid',
      reason: 'No signature of a device of a known person is good.',
    })
    const large = forged({ project: 'project1:' + 'x'.repeat(500), branch: 'b'.repeat(500) })
    expect(large.byteLength).toBeLessThan(MAX_RELEASE_BYTES)
    const huge = new Uint8Array(MAX_RELEASE_BYTES + 1)
    expect(await verifyRelease(huge, [], options)).toMatchObject({
      status: 'invalid',
      reason: 'The release record is too large.',
    })
    // A resolution that does not name the checkpoint of this reader is wrong under each policy.
    const badResolution = forged({
      sequence: 1,
      previous: id,
      resolves: ['stmt1:' + 'a'.repeat(64), 'stmt1:' + 'b'.repeat(64)],
    })
    expect(
      await verifyRelease(badResolution, signBoth(badResolution), { ...options, checkpoint: { id, sequence: 0 } }),
    ).toMatchObject({
      status: 'invalid',
      reason: 'A conflict resolution must name the last accepted checkpoint alongside the competing tip.',
    })
  })

  it('never says verified when the policy needs attested keys, on each path', async () => {
    const v2 = { ...policy, id: 'policy1:' + '2'.repeat(64), version: 2, chain, requireAttested: true as const }
    const tree = 'tree1:' + 'd'.repeat(64)
    const records = [
      bytes,
      variant({ sourceTree: tree }),
      variant({ sequence: 1, previous: id }),
      variant({ policy: v2.id, policyVersion: 2, policyRotation: 'stmt1:' + '7'.repeat(64) }),
      variant({ policy: v2.id, policyVersion: 2, sourceTree: tree }),
    ]
    for (const held of [
      { ...policy, requireAttested: true as const },
      { ...policy, requireAttested: true as const, requireSourceTree: true as const, forbidGuardians: false as const },
      v2,
    ])
      for (const record of records)
        for (const checkpoint of [undefined, { id, sequence: 0 }])
          expect((await verifyRelease(record, signBoth(record), { logs, policy: held, checkpoint })).status).not.toBe(
            'verified',
          )
  })

  it('gives each freshness at the sequences 0, 1, 2 and the highest safe whole number', async () => {
    const X = 'stmt1:' + 'e'.repeat(64)
    const Y = 'stmt1:' + 'f'.repeat(64)
    const top = Number.MAX_SAFE_INTEGER
    const at = freshnessOf
    const zero = await at({})
    expect(zero.freshness).toBe('unknown')
    expect(await at({}, { id: zero.id, sequence: 0 })).toMatchObject({ freshness: 'same', status: 'verified' })
    expect((await at({}, { id: X, sequence: 0 })).freshness).toBe('conflict')
    expect((await at({}, { id: X, sequence: 1 })).freshness).toBe('rollback')
    for (const n of [0, 1, top - 1]) {
      const next = n + 1
      expect((await at({ sequence: next, previous: X }, { id: X, sequence: n })).freshness, `next ${n}`).toBe('next')
      expect((await at({ sequence: next, previous: Y }, { id: X, sequence: n })).freshness, `fork ${n}`).toBe('fork')
      expect(
        await at({ sequence: next, previous: Y, resolves: [X, Y] }, { id: X, sequence: n }),
        `resolved ${n}`,
      ).toMatchObject({ freshness: 'resolved', status: 'verified' })
      expect(
        await at({ sequence: next, previous: Y, resolves: [Y, X] }, { id: X, sequence: n }),
        `resolved, other order ${n}`,
      ).toMatchObject({ freshness: 'resolved', status: 'verified' })
      // It names the checkpoint, and not the release that it follows.
      expect(
        (await at({ sequence: next, previous: Y, resolves: [X, 'stmt1:' + '1'.repeat(64)] }, { id: X, sequence: n }))
          .freshness,
        `half ${n}`,
      ).toBe('fork')
      // The previous is the checkpoint: no conflict to resolve.
      expect(
        (await at({ sequence: next, previous: X, resolves: [X, Y] }, { id: X, sequence: n })).freshness,
        `resolves and next ${n}`,
      ).toBe('next')
    }
    for (const n of [0, 1, 2]) {
      // Not the next sequence: never resolved.
      expect(
        (await at({ sequence: n + 2, previous: Y, resolves: [X, Y] }, { id: X, sequence: n })).freshness,
        `jump ${n}`,
      ).toBe('jump')
      expect((await at({ sequence: n + 2, previous: X }, { id: X, sequence: n })).freshness, `jump ${n}`).toBe('jump')
    }
    // The same sequence as the checkpoint is a conflict, also when the release names the checkpoint.
    expect((await at({ sequence: 2, previous: Y, resolves: [X, Y] }, { id: X, sequence: 2 })).freshness).toBe(
      'conflict',
    )
    expect((await at({ sequence: top, previous: X }, { id: X, sequence: top })).freshness).toBe('conflict')
    expect((await at({ sequence: top - 1, previous: X }, { id: X, sequence: top })).freshness).toBe('rollback')
    // The genesis has no previous, so it is never the next release: no valid checkpoint is below sequence 0.
    expect(await at({}, { id: X, sequence: -1 })).toMatchObject({ status: 'invalid', freshness: 'unknown' })
  })

  it('reads each optional field alone and together, and counts each key', async () => {
    const tree = 'tree1:' + 'd'.repeat(64)
    const rotationId = 'stmt1:' + '7'.repeat(64)
    const v2 = { ...policy, id: 'policy1:' + '2'.repeat(64), version: 2, chain }
    const at = (fields: Partial<Release>, held = policy) => {
      const record = variant(fields)
      return verifyRelease(record, signBoth(record), { logs, policy: held })
    }
    for (const [fields, held] of [
      [{ sourceTree: tree }, policy],
      [{ policy: v2.id, policyVersion: 2 }, v2],
      [{ policy: v2.id, policyVersion: 2, policyRotation: rotationId }, v2],
      [{ policy: v2.id, policyVersion: 2, policyRotation: rotationId, sourceTree: tree }, v2],
      [
        {
          policy: v2.id,
          policyVersion: 2,
          policyRotation: rotationId,
          sourceTree: tree,
          sequence: 1,
          previous: id,
          resolves: [id, 'stmt1:' + 'e'.repeat(64)],
        },
        v2,
      ],
    ] as [Partial<Release>, typeof policy][])
      expect((await at(fields, held)).status, JSON.stringify(fields)).toBe('verified')
    const refused = 'The record does not have the fields of a release.'
    for (const fields of [
      { sourceTree: tree, extra: 'x' },
      { policy: v2.id, policyVersion: 2, policyRotation: rotationId, extra: 'x' },
      { sourceTree: 'tree1:' + 'd'.repeat(63) },
      { sourceTree: 'tree1:' + 'd'.repeat(65) },
      { sourceTree: 'tree1:' + 'D'.repeat(64) },
      { sourceTree: ' tree1:' + 'd'.repeat(64) },
      { sourceTree: 7 },
      { sourceTree: null },
      { policyRotation: rotationId, sourceTree: tree },
      { policyVersion: 2, policyRotation: 'stmt1:' + '7'.repeat(63) },
      { policyVersion: 2, policyRotation: null },
      { policyVersion: -2 },
      { policyVersion: '2' },
      { policyVersion: null },
    ] as unknown as Partial<Release>[])
      expect(await at(fields), JSON.stringify(fields)).toMatchObject({ status: 'invalid', reason: refused })
    const half = encodeCanonical(jsonToCanonical({ ...release, policyVersion: 1.5 }))
    expect((await verifyRelease(half, signBoth(half), { logs, policy })).status).toBe('invalid')
  })
})

type Link = { bytes: Uint8Array; id: string; sequence: number }
const link = async (bytes: Uint8Array, sequence: number): Promise<Link> => ({
  bytes,
  id: await recordId('stmt1', bytes),
  sequence,
})

describe('a kept release keeps each release before it in its chain', async () => {
  const laptop = testKey('sk-ed25519')
  const device = testKey('sk-ed25519')
  const paper = testKey('sk-ed25519')
  const spare = testKey('sk-ed25519')
  const suites = ['sk-ssh-ed25519@openssh.com']
  const first = await inception([laptop, device], [paper], suites)
  const start = await verifyLog([first])
  if (start.status !== 'valid') throw new Error(start.reason)
  const owner = start.state
  const solo = { id: 'policy1:solo', owners: [owner.person], threshold: 1 }
  const base: Release = {
    v: 1,
    kind: 'release',
    project: 'project1:kept',
    branch: 'branch1:main',
    commit: { algorithm: 'sha1', id: '1'.repeat(40) },
    manifest: 'sha256:' + '0'.repeat(64),
    previous: null,
    sequence: 0,
    policy: solo.id,
    signers: [{ person: owner.person, keylog: owner.head }],
  }
  /** Signers that make a release large. The reader never checks them here. */
  const signers = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      person: 'keylog1:' + i.toString(16).padStart(64, '0'),
      keylog: owner.head,
    }))
  /** The release after `before`, with the fields of `base` and `fields`. */
  const follow = (before: Link, fields: Partial<Release> = {}) =>
    link(encodeRelease({ ...base, previous: before.id, sequence: before.sequence + 1, ...fields }), before.sequence + 1)
  const r: Link[] = [await link(encodeRelease(base), 0)]
  for (let i = 1; i < 5; i++) r.push(await follow(r.at(-1)!, { manifest: 'sha256:' + String(i).repeat(64) }))

  /** The key log after the owner removes the device. A second list is the `retain` of one more entry after it. */
  const removed = async (retain: string[], laterRetain?: string[]): Promise<LogState> => {
    const second = await rotation(first, 1, paper, [laptop], [spare], { retain, suites })
    const entries = [first, second]
    if (laterRetain)
      entries.push(await rotation(second, 2, spare, [laptop], [testKey('sk-ed25519')], { retain: laterRetain, suites }))
    const result = await verifyLog(entries)
    if (result.status !== 'valid') throw new Error(result.reason)
    return result.state
  }
  const check = async (target: Link, state: LogState, later?: readonly Link[], key: TestKey = device) =>
    (
      await verifyRelease(target.bytes, [sign(owner, key, target.bytes)], {
        logs: new Map([[state.person, state]]),
        policy: solo,
        ...(later ? { later: later.map((l) => l.bytes) } : {}),
      })
    ).status
  const keepTip = await removed([r[4]!.id])

  it('keeps releases 1 to 5 when the reader gives the releases after each one', async () => {
    for (let i = 0; i < 5; i++) {
      expect(await check(r[i]!, keepTip, r.slice(i + 1)), `release ${i + 1}`).toBe('verified')
      // With no `later` only the listed release stays.
      expect(await check(r[i]!, keepTip), `release ${i + 1}`).toBe(i === 4 ? 'verified' : 'invalid')
    }
    // The releases after the last one in the list count for nothing, and a list that stops early keeps nothing.
    const junk = await link(new Uint8Array([1, 2, 3]), 9)
    expect(await check(r[0]!, keepTip, [...r.slice(1), junk])).toBe('verified')
    expect(await check(r[0]!, keepTip, r.slice(1, 3))).toBe('invalid')
    // A device that no entry removed needs no list, and a bad list does not change its answer.
    expect(await check(r[0]!, keepTip, [junk], laptop)).toBe('verified')
    expect(await check(r[0]!, owner, [junk])).toBe('verified')
    expect(
      await chainAfter(
        r[0]!.id,
        base,
        r.slice(1).map((l) => l.bytes),
      ),
    ).toEqual(new Set(r.slice(1).map((l) => l.id)))
  })

  it('reads the releases after this one only when they can change the answer', async () => {
    // A list that says when it is read. A release whose device is still there needs no kept chain.
    let read = 0
    const watched = new Proxy(
      r.slice(1).map((l) => l.bytes),
      {
        get(target, key, receiver) {
          read += 1
          return Reflect.get(target, key, receiver)
        },
      },
    )
    const options = (state: LogState) => ({ logs: new Map([[state.person, state]]), policy: solo, later: watched })
    const bytes = r[0]!.bytes
    expect((await verifyRelease(bytes, [sign(owner, device, bytes)], options(owner))).status).toBe('verified')
    expect(read).toBe(0)
    // The kept release itself needs no chain.
    const tip = r[4]!.bytes
    expect((await verifyRelease(tip, [sign(owner, device, tip)], options(keepTip))).status).toBe('verified')
    expect(read).toBe(0)
    // A release of the removed device that the entry does not list: now the chain decides, and it is read.
    expect((await verifyRelease(bytes, [sign(owner, device, bytes)], options(keepTip))).status).toBe('verified')
    expect(read).toBeGreaterThan(0)
  })

  it('never keeps a release of the thief after the removal, or on a side chain', async () => {
    const forged = await follow(r[4]!, { manifest: 'sha256:' + 'f'.repeat(64) })
    for (const later of [undefined, [], r, [forged], [...r, forged]])
      expect(await check(forged, keepTip, later), JSON.stringify(later?.length)).toBe('invalid')
    // A side chain names another `previous`: the kept release does not follow it.
    for (const at of [2, 3]) {
      const side = await follow(r[at]!, { manifest: 'sha256:' + 'e'.repeat(64) })
      // Release 5 has the next number after a side release at 4, but names release 4 as `previous`.
      for (const later of [r.slice(at + 1), r.slice(at + 2), r]) {
        expect(await check(side, keepTip, later)).toBe('invalid')
        const fields = { ...base, sequence: side.sequence }
        expect(
          await chainAfter(
            side.id,
            fields,
            later.map((l) => l.bytes),
          ),
        ).toEqual(new Set())
      }
    }
    // The same list after release 4 itself keeps release 4.
    expect(await chainAfter(r[3]!.id, { ...base, sequence: 3 }, [r[4]!.bytes])).toEqual(new Set([r[4]!.id]))
  })

  it('keeps nothing past the first bad item of the list', async () => {
    /** A list of two items after release 1, and a key log that keeps the second: verified only when both are good. */
    const pair = async (second: Link | Promise<Link>) => {
      const one = await second
      const two = await follow(one, { project: base.project, branch: base.branch })
      return check(r[0]!, await removed([two.id]), [one, two])
    }
    expect(await pair(follow(r[0]!, { manifest: 'sha256:' + 'a'.repeat(64) }))).toBe('verified')
    expect(await pair(follow(r[0]!, { project: 'project1:other' }))).toBe('invalid')
    expect(await pair(follow(r[0]!, { branch: 'branch1:other' }))).toBe('invalid')
    // The record names the right `previous` but skips a number.
    expect(await pair(link(encodeRelease({ ...base, previous: r[0]!.id, sequence: 2 }), 1))).toBe('invalid')
    expect(await pair(link(new Uint8Array([0x28, 0x29]), 1))).toBe('invalid')
    // Each signer adds about 170 bytes. With 300 the release is below the limit, with 500 above it.
    const big = await follow(r[0]!, { signers: signers(500) })
    expect(big.bytes.byteLength).toBeGreaterThan(MAX_RELEASE_BYTES)
    expect(() => decodeRecord(big.bytes)).not.toThrow()
    expect(await pair(follow(r[0]!, { signers: signers(300) }))).toBe('verified')
    expect(await pair(big)).toBe('invalid')
    // The wrong order and a gap.
    expect(await check(r[0]!, keepTip, [r[2]!, r[1]!, r[3]!, r[4]!])).toBe('invalid')
    expect(await check(r[0]!, keepTip, [r[1]!, r[3]!, r[4]!])).toBe('invalid')
    expect(
      await chainAfter(
        r[0]!.id,
        base,
        [r[1]!, r[3]!, r[4]!].map((l) => l.bytes),
      ),
    ).toEqual(new Set([r[1]!.id]))
    expect(
      await chainAfter(
        r[0]!.id,
        base,
        [r[2]!, r[1]!].map((l) => l.bytes),
      ),
    ).toEqual(new Set())
  })

  it('keeps nothing with a kept release before the release under check', async () => {
    const keepSecond = await removed([r[1]!.id])
    expect(await check(r[2]!, keepSecond, r.slice(3))).toBe('invalid')
    expect(await check(r[2]!, keepSecond, r)).toBe('invalid')
    expect(await check(r[1]!, keepSecond)).toBe('verified')
    expect(await check(r[0]!, keepSecond, r.slice(1))).toBe('verified')
  })

  it('counts only the entry that removes the device', async () => {
    const late = await removed([], [r[4]!.id])
    expect(await check(r[0]!, late, r.slice(1))).toBe('invalid')
    expect(await check(r[4]!, late)).toBe('invalid')
  })

  it('never throws on a list that is not a list of records', async () => {
    for (const later of [null, undefined, 7, 'text', [null], [7], ['text'], [{}], [r[1]!.bytes, 'x']])
      expect(await chainAfter(r[0]!.id, base, later as unknown as Uint8Array[]), String(later)).toEqual(
        later && Array.isArray(later) && later[0] === r[1]!.bytes ? new Set([r[1]!.id]) : new Set(),
      )
    const result = await verifyRelease(r[0]!.bytes, [sign(owner, device, r[0]!.bytes)], {
      logs: new Map([[keepTip.person, keepTip]]),
      policy: solo,
      later: null as unknown as Uint8Array[],
    })
    expect(result.status).toBe('invalid')
  })

  it('reads at most 65,536 items', async () => {
    const long: Link[] = []
    let before = r[0]!
    for (let i = 0; i < 65_537; i++) long.push((before = await follow(before)))
    const after = await chainAfter(
      r[0]!.id,
      base,
      long.map((l) => l.bytes),
    )
    expect(after.size).toBe(65_536)
    expect(after.has(long[65_535]!.id)).toBe(true)
    expect(after.has(long[65_536]!.id)).toBe(false)
    expect(await check(r[0]!, await removed([long[65_535]!.id]), long)).toBe('verified')
    expect(await check(r[0]!, await removed([long[65_536]!.id]), long)).toBe('invalid')
  }, 600_000)

  // Attacks of a thief who holds the removed device and signs with the head from before the removal.
  it('never keeps a forged release at the next number after the kept tip, with any list', async () => {
    const forged = await follow(r[4]!, { manifest: 'sha256:' + 'b'.repeat(64) })
    const own = [await follow(forged)]
    own.push(await follow(own[0]!))
    // The owner goes on with the laptop under the new head.
    const honest = await follow(r[4]!, { signers: [{ person: owner.person, keylog: keepTip.head }] })
    const next = await follow(honest, { signers: [{ person: owner.person, keylog: keepTip.head }] })
    for (const later of [[], [r[4]!], [r[4]!, r[4]!], own, [forged, ...own], [honest, next], [r[4]!, honest], r])
      expect(await check(forged, keepTip, later), String(later.length)).toBe('invalid')
    expect(await check(honest, keepTip, [next], laptop)).toBe('verified')
    // An honest release that the owner keeps after the removal keeps the chain before it, never a sibling.
    const keepHonest = await removed([honest.id])
    expect(await check(r[0]!, keepHonest, [...r.slice(1), honest])).toBe('verified')
    expect(await check(forged, keepHonest, [honest])).toBe('invalid')
    expect(await check(forged, keepHonest, [...own, honest])).toBe('invalid')
  })

  it('never keeps a side chain of the thief that reaches the number of the kept tip', async () => {
    const side = [await follow(r[1]!, { manifest: 'sha256:' + 'c'.repeat(64) })]
    while (side.at(-1)!.sequence < r[4]!.sequence) side.push(await follow(side.at(-1)!))
    expect(side.at(-1)!.sequence).toBe(r[4]!.sequence)
    for (let i = 0; i < side.length; i++) {
      const rest = side.slice(i + 1)
      for (const later of [rest, [...rest, r[4]!], [...rest, ...r.slice(2)], r.slice(2)])
        expect(await check(side[i]!, keepTip, later), `side ${i}`).toBe('invalid')
    }
    // A kept ID in the wrong place of the list keeps nothing.
    expect(await check(r[0]!, keepTip, [r[4]!])).toBe('invalid')
    expect(await check(r[0]!, keepTip, [r[4]!, ...r.slice(1)])).toBe('invalid')
    expect(await check(r[2]!, keepTip, [r[1]!, r[3]!, r[4]!])).toBe('invalid')
    // The release under check as the first item of its own list.
    expect(await check(r[0]!, keepTip, r)).toBe('invalid')
    expect(await chainAfter(r[0]!.id, base, [r[0]!.bytes, ...r.slice(1).map((l) => l.bytes)])).toEqual(new Set())
  })

  it('never keeps a release of another project or branch through an honest ID', async () => {
    for (const fields of [{ project: 'project1:other' }, { branch: 'branch1:other' }]) {
      const other = await follow(r[3]!, fields)
      // As the release under check: release 5 names release 4, not this one, and is of another project.
      expect(await check(other, keepTip, [r[4]!])).toBe('invalid')
      expect(await check(other, await removed([other.id]))).toBe('verified')
      // As an item of the list: it ends the list, so release 5 after it counts for nothing.
      const after = await follow(other, fields)
      expect(await check(r[3]!, await removed([after.id]), [other, after])).toBe('invalid')
      // A chain of another project keeps its own releases only.
      const kept = await removed([after.id])
      expect(await check(other, kept, [after])).toBe('verified')
    }
  })

  it('never keeps a forged release under the removing head or a later head', async () => {
    const twice = await removed([r[4]!.id], [])
    for (const head of [twice.entries[1]!.id, twice.entries[2]!.id]) {
      const forged = await follow(r[3]!, { signers: [{ person: owner.person, keylog: head }] })
      // A release with the bytes of release 5 under another head is another release with another ID.
      expect(forged.id).not.toBe(r[4]!.id)
      expect(await check(forged, twice, [r[4]!])).toBe('invalid')
      expect(await check(forged, twice)).toBe('invalid')
    }
  })

  it('counts the retain list of the first removal after the head, when the device comes back and goes again', async () => {
    const third = testKey('sk-ed25519')
    const fourth = testKey('sk-ed25519')
    const second = await rotation(first, 1, paper, [laptop], [spare], { retain: [r[4]!.id], suites })
    const back = await rotation(second, 2, spare, [laptop, device], [third], { retain: [r[0]!.id], suites })
    const backLog = await verifyLog([first, second, back])
    if (backLog.status !== 'valid') throw new Error(backLog.reason)
    const later = { signers: [{ person: owner.person, keylog: backLog.state.head }] }
    const s = [await follow(r[4]!, later)]
    for (let i = 0; i < 2; i++) s.push(await follow(s.at(-1)!, later))
    const gone = await rotation(back, 3, third, [laptop], [fourth], { retain: [s[2]!.id], suites })
    const result = await verifyLog([first, second, back, gone])
    if (result.status !== 'valid') throw new Error(result.reason)
    const state = result.state
    // Head 0: entry 1 counts. It keeps release 5, so releases 1 to 5 stay, and release 8 of entry 3 counts nothing.
    expect(await check(r[0]!, state, [...r.slice(1), ...s])).toBe('verified')
    expect(await check(r[0]!, state)).toBe('invalid')
    // Head 2: entry 3 counts. It keeps release 8, so releases 6 to 8 stay.
    expect(await check(s[0]!, state, s.slice(1))).toBe('verified')
    expect(await check(s[0]!, state)).toBe('invalid')
    // The retain of entry 2 (which adds the device again) keeps nothing: entry 2 removes nothing.
    // A forged release under head 2 on a side chain is not kept.
    const forged = await follow(r[4]!, { ...later, manifest: 'sha256:' + 'd'.repeat(64) })
    expect(await check(forged, state, s)).toBe('invalid')
    // When entry 1 keeps nothing, a later removal that keeps a release after them does not keep releases 1 to 5.
    const bare = await rotation(first, 1, paper, [laptop], [spare], { suites })
    const bareBack = await rotation(bare, 2, spare, [laptop, device], [third], { suites })
    const bareLog = await verifyLog([first, bare, bareBack])
    if (bareLog.status !== 'valid') throw new Error(bareLog.reason)
    const t = [await follow(r[4]!, { signers: [{ person: owner.person, keylog: bareLog.state.head }] })]
    const bareGone = await rotation(bareBack, 3, third, [laptop], [fourth], { retain: [t[0]!.id], suites })
    const bareResult = await verifyLog([first, bare, bareBack, bareGone])
    if (bareResult.status !== 'valid') throw new Error(bareResult.reason)
    expect(await check(r[0]!, bareResult.state, [...r.slice(1), ...t])).toBe('invalid')
    expect(await check(t[0]!, bareResult.state)).toBe('verified')
  })

  it('stops at the highest safe whole number, and at a sequence that is no whole number', async () => {
    const top = Number.MAX_SAFE_INTEGER
    const below = await link(encodeRelease({ ...base, previous: r[0]!.id, sequence: top - 1 }), top - 1)
    const last = await follow(below)
    expect(last.sequence).toBe(top)
    expect(await chainAfter(below.id, { ...base, sequence: top - 1 }, [last.bytes])).toEqual(new Set([last.id]))
    const beyond = encodeCanonical(jsonToCanonical({ ...base, previous: last.id, sequence: top + 1 }))
    expect(await chainAfter(last.id, { ...base, sequence: top }, [beyond])).toEqual(new Set())
    for (const sequence of [NaN, Infinity, 0.5, -1, '0'])
      expect(
        await chainAfter(r[0]!.id, { ...base, sequence: sequence as number }, [r[1]!.bytes]),
        String(sequence),
      ).toEqual(new Set())
  })

  it('reads a long list of junk quickly and keeps nothing', async () => {
    const junk = Array.from({ length: 200_000 }, () => new Uint8Array([0x28, 0x29]))
    const began = Date.now()
    expect(await chainAfter(r[0]!.id, base, junk)).toEqual(new Set())
    expect(await chainAfter(r[0]!.id, base, [r[1]!.bytes, ...junk])).toEqual(new Set([r[1]!.id]))
    expect(Date.now() - began).toBeLessThan(5_000)
  }, 60_000)
})
