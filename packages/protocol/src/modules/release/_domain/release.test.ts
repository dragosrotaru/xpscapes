import { describe, expect, it } from 'vitest'
import { verifyLog, type LogState } from '../../identity/_domain/keylog.ts'
import { decodeRecord, recordId } from './record.ts'
import { encodeCanonical, jsonToCanonical } from '../../canonical/_domain/canonical.ts'
import {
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
  const policy = { id: 'policy1:two-of-two', owners: [a.person, b.person], threshold: 2 }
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
    const pair = { id: 'policy1:pair', owners: [a.person, after.state.person], threshold: 2 }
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

  it('refuses the new fields of a release in a form that is not canonical', async () => {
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

  it('reads each new field alone and together, and counts each key', async () => {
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
