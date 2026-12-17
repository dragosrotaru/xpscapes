import { describe, expect, it } from 'vitest'
import { verifyLog, type LogState } from '../../identity/_domain/keylog.ts'
import { recordId } from './record.ts'
import { encodeRelease, RELEASE_NAMESPACE, verifyRelease, type Release, type ReleaseSignature } from './release.ts'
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

    const v2Policy = { ...policy, version: 2 }
    const v1Release = encodeRelease({ ...release, policyVersion: 1 })
    const v1Res = await verifyRelease(v1Release, [sign(a, aLaptop, v1Release), sign(b, bKey, v1Release)], {
      logs,
      policy: v2Policy,
    })
    expect(v1Res).toMatchObject({ status: 'invalid', freshness: 'rollback' })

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
    const jump = variant({ sequence: 9, previous: id })
    expect((await verifyRelease(jump, signBoth(jump), { logs, policy, checkpoint })).freshness).toBe('newer')
    const resolution = variant({ sequence: 2, previous: idA, resolves: [idA, idB] })
    expect((await verifyRelease(resolution, [sign(a, aLaptop, resolution)], { logs, policy, checkpoint })).status).toBe(
      'invalid',
    )
    expect(await verifyRelease(resolution, signBoth(resolution), { logs, policy, checkpoint })).toMatchObject({
      status: 'verified',
      freshness: 'next',
    })
  })
})
