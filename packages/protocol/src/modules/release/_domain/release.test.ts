import { describe, expect, it } from 'vitest'
import { verifyLog, type LogState } from '../../identity/_domain/keylog.ts'
import { decodeRecord, recordId } from './record.ts'
import { policyOrder } from './policy.ts'
import { encodeCanonical, jsonToCanonical } from '../../canonical/_domain/canonical.ts'
import {
  chainAfter,
  encodeRelease,
  firstSteps,
  MAX_RELEASE_BYTES,
  MAX_RELEASE_SIGNATURES,
  RELEASE_NAMESPACE,
  verifyRelease,
  type OwnerPolicy,
  type Release,
  type ReleaseSignature,
} from './release.ts'
import type { Checkpoint, Cut, Step } from './rotation.ts'
import {
  BRANCH,
  change,
  firstPolicy,
  firstStep,
  logsOf,
  Person,
  PROJECT,
  read as readerOf,
  relId,
  removedRival,
  stepOf,
  stmt,
  transfer,
  type Rec,
} from './rotation.testing.ts'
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

/** The text of rows 4 and 8. */
const newer = (version: number, top: number) =>
  `The release is under version ${version} of the ownership policy. This reader knows the owners only up to ` +
  `version ${top}. It needs the change of owners to version ${top + 1}, with the key logs that approve it.`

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
  // Its ID is the chain of each later step of `walk`: a step of another chain is no walk.
  const policy = { id: 'policy1:' + 'c'.repeat(64), owners: policyOrder([a.person, b.person]), threshold: 2 }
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
  /** The change of owners of the second step of `walk`. */
  const ROTATION = 'stmt1:' + '7'.repeat(64)
  /** A walk of two steps: the first policy, then `next` (version 2) from the change ROTATION, cut at `cut`. */
  const walk = (next: OwnerPolicy, cut: Cut = { effectiveAfter: null, from: 0 }): Step[] => [
    ...firstSteps(policy),
    { version: 2, policy: next, rotation: ROTATION, cut, warnings: [] },
  ]

  it('needs both owners', async () => {
    const both = await verifyRelease(bytes, [sign(a, aLaptop, bytes), sign(b, bKey, bytes)], {
      logs,
      steps: firstSteps(policy),
    })
    expect(both).toMatchObject({ status: 'verified', id, manifest: release.manifest, freshness: 'unknown' })
    expect((await verifyRelease(bytes, [sign(a, aLaptop, bytes)], { logs, steps: firstSteps(policy) })).status).toBe(
      'invalid',
    )
  })

  it('counts two devices of one person as one owner', async () => {
    const twice = await verifyRelease(bytes, [sign(a, aLaptop, bytes), sign(a, aPhone, bytes)], {
      logs,
      steps: firstSteps(policy),
    })
    expect(twice).toMatchObject({ status: 'invalid', reason: '1 of 2 owners approved it.' })
  })

  it('counts no signature of a key that is not a device of the owner, or that nobody touched', async () => {
    const agent = testKey('sk-ed25519')
    expect(
      (
        await verifyRelease(bytes, [sign(a, aLaptop, bytes), sign(b, agent, bytes)], {
          logs,
          steps: firstSteps(policy),
        })
      ).status,
    ).toBe('invalid')
    expect(
      (
        await verifyRelease(bytes, [sign(a, aLaptop, bytes), sign(b, bKey, bytes, 0)], {
          logs,
          steps: firstSteps(policy),
        })
      ).status,
    ).toBe('invalid')
    expect(
      (
        await verifyRelease(bytes, [sign(a, aLaptop, bytes), sign(b, bKey, bytes, 0x01)], {
          logs,
          steps: firstSteps(policy),
        })
      ).status,
    ).toBe('invalid')
  })

  it('refuses release proof signature items whose key is not in exact canonical single-line form', async () => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
    const [type, data] = bKey.publicKey.split(' ') as [string, string]
    expect(data.endsWith('==')).toBe(true)
    const body = data.replace(/=+$/, '')
    const badBits = body.slice(0, -1) + alphabet[alphabet.indexOf(body.at(-1)!) + 1] + '=='
    const validSigB = bKey.sign(bytes, RELEASE_NAMESPACE)
    const nonCanonicalKeys = [
      `${bKey.publicKey} comment`,
      `${type}  ${data}`,
      `${type}\t${data}`,
      ` ${bKey.publicKey}`,
      `${bKey.publicKey} `,
      `${bKey.publicKey}\n`,
      `${bKey.publicKey}\r\n`,
      `${type} ${body}`,
      `${type} ${badBits}`,
      `\uFEFF${bKey.publicKey}`,
      `${type} \uFEFF${data}`,
    ]
    for (const badKey of nonCanonicalKeys) {
      // As the sole signature: invalid (not cannot-verify).
      expect(
        await verifyRelease(bytes, [{ person: b.person, key: badKey, signature: validSigB }], {
          logs,
          steps: firstSteps(policy),
        }),
        `sole: ${JSON.stringify(badKey)}`,
      ).toMatchObject({ status: 'invalid', reason: 'No signature of a device of a known person is good.' })
      // Alongside a valid canonical signature of owner a: counts 1 of 2, never 2 of 2.
      expect(
        await verifyRelease(bytes, [sign(a, aLaptop, bytes), { person: b.person, key: badKey, signature: validSigB }], {
          logs,
          steps: firstSteps(policy),
        }),
        `pair: ${JSON.stringify(badKey)}`,
      ).toMatchObject({ status: 'invalid', reason: '1 of 2 owners approved it.' })
    }
    // Missing-log looseCheck also ignores non-canonical key lines, keeping monotonicity with a reader that holds the log.
    const sharedKey = testKey('sk-ed25519')
    const p1 = await person([sharedKey], ['sk-ssh-ed25519@openssh.com'])
    const p2 = await person([sharedKey], ['sk-ssh-ed25519@openssh.com'])
    const sharedPolicy = { id: 'policy1:' + 'd'.repeat(64), owners: policyOrder([p1.person, p2.person]), threshold: 1 }
    const sharedRecord = encodeRelease({
      ...release,
      policy: sharedPolicy.id,
      signers: [
        { person: p1.person, keylog: p1.head },
        { person: p2.person, keylog: p2.head },
      ],
    })
    const sharedSig = sharedKey.sign(sharedRecord, RELEASE_NAMESPACE)
    const sigsWithBadP2: ReleaseSignature[] = [
      { person: p1.person, key: sharedKey.publicKey, signature: sharedSig },
      { person: p2.person, key: `${sharedKey.publicKey} comment`, signature: sharedSig },
    ]
    const fullLogs = new Map([
      [p1.person, p1],
      [p2.person, p2],
    ])
    const partialLogs = new Map([[p1.person, p1]])
    expect(
      (await verifyRelease(sharedRecord, sigsWithBadP2, { logs: fullLogs, steps: firstSteps(sharedPolicy) })).status,
    ).toBe('verified')
    expect(
      (await verifyRelease(sharedRecord, sigsWithBadP2, { logs: partialLogs, steps: firstSteps(sharedPolicy) })).status,
    ).toBe('verified')
  })

  it('refuses another policy, and cannot verify without the log of an owner', async () => {
    const other = { ...policy, id: 'policy1:other' }
    expect(
      (await verifyRelease(bytes, [sign(a, aLaptop, bytes), sign(b, bKey, bytes)], { logs, steps: firstSteps(other) }))
        .status,
    ).toBe('invalid')
    const partial = new Map([[a.person, a]])
    const result = await verifyRelease(bytes, [sign(a, aLaptop, bytes), sign(b, bKey, bytes)], {
      logs: partial,
      steps: firstSteps(policy),
    })
    expect(result.status).toBe('cannot-verify')
  })

  it('gives freshness apart from validity', async () => {
    const signatures = [sign(a, aLaptop, bytes), sign(b, bKey, bytes)]
    const at = (checkpoint: { id: string; sequence: number; rotation: null; segment: null }) =>
      verifyRelease(bytes, signatures, { logs, steps: firstSteps(policy), checkpoint })
    expect((await at({ id, sequence: 0, rotation: null, segment: null })).freshness).toBe('same')
    // Each checkpoint has the one form: its id is a statement ID.
    const other = 'stmt1:' + 'e'.repeat(64)
    const later = 'stmt1:' + 'f'.repeat(64)
    expect((await at({ id: other, sequence: 0, rotation: null, segment: null })).freshness).toBe('conflict')
    expect((await at({ id: later, sequence: 3, rotation: null, segment: null })).freshness).toBe('rollback')
    expect((await at({ id: later, sequence: 3, rotation: null, segment: null })).status).toBe('verified')
  })

  it('needs one signature for each suite that the log requires', async () => {
    const plain = testKey()
    const hardware = testKey('sk-ed25519')
    const c = await person([plain, hardware], ['ssh-ed25519', 'sk-ssh-ed25519@openssh.com'])
    const solo = { id: 'policy1:solo', owners: [c.person], threshold: 1 }
    const record = encodeRelease({ ...release, policy: solo.id, signers: [{ person: c.person, keylog: c.head }] })
    const one = [sign(c, plain, record)]
    expect((await verifyRelease(record, one, { logs: new Map([[c.person, c]]), steps: firstSteps(solo) })).status).toBe(
      'invalid',
    )
    const two = [...one, sign(c, hardware, record)]
    expect((await verifyRelease(record, two, { logs: new Map([[c.person, c]]), steps: firstSteps(solo) })).status).toBe(
      'verified',
    )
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
        steps: firstSteps(solo),
      })
      expect(result.status).toBe(expected)
    }
  })

  it('rejects threshold 0, policyVersion rollback, malformed fields, and invalid conflict resolution', async () => {
    const zeroPolicy = { ...policy, threshold: 0 }
    expect((await verifyRelease(bytes, [], { logs, steps: firstSteps(zeroPolicy) })).status).toBe('invalid')
    const tooHighPolicy = { ...policy, threshold: 3 }
    expect(
      (
        await verifyRelease(bytes, [sign(a, aLaptop, bytes), sign(b, bKey, bytes)], {
          logs,
          steps: firstSteps(tooHighPolicy),
        })
      ).status,
    ).toBe('invalid')

    // A release under the genesis policy (version 1, no field) rolls back a reader that holds version 2.
    const v2Policy = { ...policy, version: 2, chain: 'policy1:' + 'c'.repeat(64) }
    const v1Res = await verifyRelease(bytes, [sign(a, aLaptop, bytes), sign(b, bKey, bytes)], {
      logs,
      steps: walk(v2Policy),
      checkpoint: { id: 'stmt1:' + '9'.repeat(64), sequence: 0, rotation: ROTATION, segment: null },
    })
    expect(v1Res).toMatchObject({
      status: 'invalid',
      reason: 'The release rolls back the ownership policy version.',
      freshness: 'rollback',
    })
    // A walk that starts at a policy with a version is no walk.
    expect(
      await verifyRelease(bytes, [sign(a, aLaptop, bytes), sign(b, bKey, bytes)], {
        logs,
        steps: firstSteps(v2Policy),
      }),
    ).toMatchObject({ status: 'invalid', reason: 'The steps of the walk must start at the first policy.' })

    const badShortCommit = encodeRelease({ ...release, commit: { algorithm: 'sha1', id: '5532b94' } })
    expect((await verifyRelease(badShortCommit, [], { logs, steps: firstSteps(policy) })).status).toBe('invalid')

    const badResolve = encodeRelease({
      ...release,
      sequence: 1,
      previous: id,
      resolves: ['stmt1:' + 'a'.repeat(64), 'stmt1:' + 'b'.repeat(64)],
    })
    const badRes = await verifyRelease(badResolve, [sign(a, aLaptop, badResolve), sign(b, bKey, badResolve)], {
      logs,
      steps: firstSteps(policy),
      checkpoint: { id, sequence: 0, rotation: null, segment: null },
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
      steps: firstSteps(policy),
      checkpoint: { id, sequence: 0, rotation: null, segment: null },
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
      steps: firstSteps(solo),
    })
    expect(current.status).toBe('verified')
    // The reader with the old key log cannot tell a new key of the owner from the key of a stranger.
    const stale = await verifyRelease(record, signatures, {
      logs: new Map([[before.state.person, before.state]]),
      steps: firstSteps(solo),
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
      steps: firstSteps(pair),
    })
    expect(mixed).toMatchObject({ status: 'cannot-verify', reason: expect.stringContaining('head of the key log') })
  })

  it('says invalid, not cannot verify, when the only signature is of a person who is no owner', async () => {
    const strangerKey = testKey('sk-ed25519')
    const stranger = await person([strangerKey], ['sk-ssh-ed25519@openssh.com'])
    // The reader holds no key log of the stranger, and no key log can make a stranger an owner.
    const alone = await verifyRelease(bytes, [sign(stranger, strangerKey, bytes)], { logs, steps: firstSteps(policy) })
    expect(alone.status).toBe('invalid')
    const added = await verifyRelease(bytes, [sign(a, aLaptop, bytes), sign(stranger, strangerKey, bytes)], {
      logs,
      steps: firstSteps(policy),
    })
    expect(added).toMatchObject({ status: 'invalid', reason: '1 of 2 owners approved it.' })
    // The missing key log of an OWNER is still no answer yet.
    const withoutB = new Map([[a.person, a]])
    const unknown = await verifyRelease(bytes, [sign(a, aLaptop, bytes), sign(b, bKey, bytes)], {
      logs: withoutB,
      steps: firstSteps(policy),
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
        steps: firstSteps(policy),
      })
      expect(result.status).toBe('invalid')
      expect(result.reason).toBe('The record does not have the fields of a release.')
    }
  })

  it('checks the signatures before it reads the record', async () => {
    const garbage = new TextEncoder().encode('not a record')
    const signed = [sign(a, aLaptop, garbage), sign(b, bKey, garbage)]
    // Good signatures over bytes that are no record: the reader reads them only after the signatures pass.
    const read = await verifyRelease(garbage, signed, { logs, steps: firstSteps(policy) })
    expect(read.status).toBe('invalid')
    expect(read.reason).not.toMatch(/No signature/)
    // No good signature: the reader never reads the bytes.
    expect(await verifyRelease(garbage, [], { logs, steps: firstSteps(policy) })).toMatchObject({
      status: 'invalid',
      reason: expect.stringMatching(/No signature/),
    })
    expect((await verifyRelease(new Uint8Array(70_000), signed, { logs, steps: firstSteps(policy) })).reason).toMatch(
      /too large/,
    )
  })

  it('needs the suites that the policy requires, and the package and source that the reader holds', async () => {
    const both = [sign(a, aLaptop, bytes), sign(b, bKey, bytes)]
    const pq = { ...policy, requiredSuites: ['ssh-mldsa44-ed25519'] }
    expect((await verifyRelease(bytes, both, { logs, steps: firstSteps(pq) })).status).toBe('invalid')
    expect(
      (await verifyRelease(bytes, both, { logs, steps: firstSteps({ ...policy, requiredSuites: ['not-a-key-type'] }) }))
        .status,
    ).toBe('invalid')
    expect(
      (await verifyRelease(bytes, both, { logs, steps: firstSteps(policy), expected: { manifest: release.manifest } }))
        .status,
    ).toBe('verified')
    expect(
      (
        await verifyRelease(bytes, both, {
          logs,
          steps: firstSteps(policy),
          expected: { manifest: 'sha256:' + 'f'.repeat(64) },
        })
      ).status,
    ).toBe('invalid')
    const other = { algorithm: 'sha1' as const, id: 'b'.repeat(40) }
    expect(
      (await verifyRelease(bytes, both, { logs, steps: firstSteps(policy), expected: { commit: other } })).status,
    ).toBe('invalid')
  })

  it('shows a fork and a jump, and accepts a resolution that both owners sign and that names both tips', async () => {
    const tipA = variant({ sequence: 1, previous: id, manifest: 'sha256:' + 'a'.repeat(64) })
    const tipB = variant({ sequence: 1, previous: id, manifest: 'sha256:' + 'b'.repeat(64) })
    const idA = await recordId('stmt1', tipA)
    const idB = await recordId('stmt1', tipB)
    const signBoth = (b2: Uint8Array) => [sign(a, aLaptop, b2), sign(b, bKey, b2)]
    const checkpoint = { id: idA, sequence: 1, rotation: null, segment: null }
    expect((await verifyRelease(tipB, signBoth(tipB), { logs, steps: firstSteps(policy), checkpoint })).freshness).toBe(
      'conflict',
    )
    const jump = variant({ sequence: 9, previous: 'stmt1:' + '9'.repeat(64) })
    expect(await verifyRelease(jump, signBoth(jump), { logs, steps: firstSteps(policy), checkpoint })).toMatchObject({
      status: 'verified',
      freshness: 'jump',
    })
    const fork = variant({ sequence: 2, previous: idB })
    expect((await verifyRelease(fork, signBoth(fork), { logs, steps: firstSteps(policy), checkpoint })).freshness).toBe(
      'fork',
    )
    const resolution = variant({ sequence: 2, previous: idA, resolves: [idA, idB] })
    expect(
      (await verifyRelease(resolution, [sign(a, aLaptop, resolution)], { logs, steps: firstSteps(policy), checkpoint }))
        .status,
    ).toBe('invalid')
    expect(
      await verifyRelease(resolution, signBoth(resolution), { logs, steps: firstSteps(policy), checkpoint }),
    ).toMatchObject({
      status: 'verified',
      freshness: 'next',
    })
    // A reader on the other side of the conflict moves on with the same resolution.
    const losing = { id: idB, sequence: 1, rotation: null, segment: null }
    expect(
      await verifyRelease(resolution, signBoth(resolution), { logs, steps: firstSteps(policy), checkpoint: losing }),
    ).toMatchObject({
      status: 'verified',
      freshness: 'resolved',
    })
    // A resolution that does not name the release that it follows is a fork.
    const half = variant({ sequence: 2, previous: idA, resolves: [idB, 'stmt1:' + 'e'.repeat(64)] })
    expect(
      (await verifyRelease(half, signBoth(half), { logs, steps: firstSteps(policy), checkpoint: losing })).freshness,
    ).toBe('fork')
    // A resolution that does not name the checkpoint stays refused.
    const other = variant({ sequence: 2, previous: idA, resolves: [idA, 'stmt1:' + 'e'.repeat(64)] })
    expect(
      await verifyRelease(other, signBoth(other), { logs, steps: firstSteps(policy), checkpoint: losing }),
    ).toMatchObject({
      status: 'invalid',
      freshness: 'conflict',
    })
  })

  const chain = 'policy1:' + 'c'.repeat(64)
  const signBoth = (record: Uint8Array) => [sign(a, aLaptop, record), sign(b, bKey, record)]

  it('compares the policy version before the policy ID, with the genesis as version 1', async () => {
    const v2 = { ...policy, id: 'policy1:' + '2'.repeat(64), version: 2, chain }
    const under2 = variant({ policy: v2.id, policyVersion: 2, policyRotation: ROTATION })
    expect(await verifyRelease(under2, signBoth(under2), { logs, steps: walk(v2) })).toMatchObject({
      status: 'verified',
      policy: v2,
      rotation: ROTATION,
      warnings: [],
    })
    // A reader that holds the genesis has no answer for a release under version 2, whatever policy it names.
    expect(await verifyRelease(under2, signBoth(under2), { logs, steps: firstSteps(policy) })).toMatchObject({
      status: 'cannot-verify',
      reason: newer(2, 1),
      need: [{ kind: 'change', version: 2 }],
    })
    const under3 = variant({ policy: 'policy1:' + '3'.repeat(64), policyVersion: 3 })
    expect(await verifyRelease(under3, signBoth(under3), { logs, steps: walk(v2) })).toMatchObject({
      status: 'cannot-verify',
      reason: newer(3, 2),
      need: [{ kind: 'change', version: 3 }],
    })
    // The same version and another policy ID is still another policy.
    expect(
      await verifyRelease(under2, signBoth(under2), { logs, steps: walk({ ...v2, id: 'policy1:other' }) }),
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
      expect(
        await verifyRelease(bytes, signBoth(bytes), { logs, steps: firstSteps({ ...policy, ...fields }) }),
      ).toMatchObject({
        status: 'invalid',
        reason: 'The ownership policy is not valid.',
      })
    }
    expect(
      await verifyRelease(bytes, signBoth(bytes), { logs, steps: firstSteps({ ...policy, forbidGuardians: false }) }),
    ).toMatchObject({ status: 'verified' })
  })

  it('reads a digest of the source tree, and needs it when the policy says so', async () => {
    const tree = 'tree1:' + 'd'.repeat(64)
    const withTree = variant({ sourceTree: tree })
    expect(await verifyRelease(withTree, signBoth(withTree), { logs, steps: firstSteps(policy) })).toMatchObject({
      status: 'verified',
    })
    expect(
      await verifyRelease(withTree, signBoth(withTree), {
        logs,
        steps: firstSteps(policy),
        expected: { sourceTree: tree },
      }),
    ).toMatchObject({ status: 'verified' })
    for (const record of [withTree, bytes])
      expect(
        await verifyRelease(record, signBoth(record), {
          logs,
          steps: firstSteps(policy),
          expected: { sourceTree: 'tree1:' + 'e'.repeat(64) },
        }),
      ).toMatchObject({ status: 'invalid', reason: 'The release names another source tree.' })
    const strict = { ...policy, requireSourceTree: true }
    expect(await verifyRelease(withTree, signBoth(withTree), { logs, steps: firstSteps(strict) })).toMatchObject({
      status: 'verified',
    })
    expect(await verifyRelease(bytes, signBoth(bytes), { logs, steps: firstSteps(strict) })).toMatchObject({
      status: 'invalid',
      reason: 'The ownership policy needs a digest of the source tree, and the release has none.',
    })
  })

  it('never says verified when the policy needs attested keys', async () => {
    const attested = { ...policy, requireAttested: true }
    expect(await verifyRelease(bytes, signBoth(bytes), { logs, steps: firstSteps(attested) })).toMatchObject({
      status: 'cannot-verify',
      reason: 'This reader cannot check that the keys are attested.',
    })
    expect(await verifyRelease(bytes, [sign(a, aLaptop, bytes)], { logs, steps: firstSteps(attested) })).toMatchObject({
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
      expect(await verifyRelease(changed, signBoth(changed), { logs, steps: firstSteps(policy) })).toMatchObject({
        status: 'invalid',
        reason: 'The record does not have the fields of a release.',
      })
    }
  })

  const forged = (fields: Partial<Release>) =>
    variant({ policy: 'policy1:' + '9'.repeat(64), policyVersion: 99, ...fields })
  const freshnessOf = async (
    fields: Partial<Release>,
    checkpoint?: { id: string; sequence: number; rotation: null; segment: null },
  ) => {
    const record = variant(fields)
    const result = await verifyRelease(record, signBoth(record), { logs, steps: firstSteps(policy), checkpoint })
    return { freshness: result.freshness, status: result.status, id: result.id! }
  }

  it('compares the project and the branch that the reader asked for', async () => {
    const record = variant({})
    const named = decodeRecord(record) as unknown as Release
    const check = (expected: { project?: string; branch?: string }) =>
      verifyRelease(record, signBoth(record), { logs, steps: firstSteps(policy), expected })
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
      await verifyRelease(far, signBoth(far), {
        logs,
        steps: firstSteps(policy),
        expected: { project: 'project1:' + 'e'.repeat(32) },
      }),
    ).toMatchObject({ status: 'invalid', reason: 'The release is of another project.' })
  })

  it('gives a jump, not invalid, to a reader that is behind a release that ends a split', async () => {
    const one = 'stmt1:' + 'a'.repeat(64)
    const two = 'stmt1:' + 'b'.repeat(64)
    const zero = (await freshnessOf({})).id
    // The reader holds release 0. The split was at sequence 1, and release 2 ends it.
    expect(
      await freshnessOf(
        { sequence: 2, previous: one, resolves: [one, two] },
        { id: zero, sequence: 0, rotation: null, segment: null },
      ),
    ).toMatchObject({
      status: 'verified',
      freshness: 'jump',
    })
    // At the next sequence the rule stays: a resolution that does not name the checkpoint is refused.
    expect(
      await freshnessOf(
        { sequence: 1, previous: one, resolves: [one, two] },
        { id: zero, sequence: 0, rotation: null, segment: null },
      ),
    ).toMatchObject({
      status: 'invalid',
      freshness: 'conflict',
    })
  })

  it('refuses a checkpoint whose sequence is no whole number', async () => {
    const record = variant({ sequence: 9, previous: 'stmt1:' + 'c'.repeat(64) })
    for (const sequence of [Number.NaN, 1.5, '4', -1, null, undefined, 2 ** 53]) {
      const checkpoint = { id: 'stmt1:' + 'c'.repeat(64), sequence: sequence as number, rotation: null, segment: null }
      expect(
        await verifyRelease(record, signBoth(record), { logs, steps: firstSteps(policy), checkpoint }),
        String(sequence),
      ).toMatchObject({
        status: 'invalid',
        reason: 'The checkpoint of the reader is not valid.',
        freshness: 'unknown',
      })
    }
    // The checkpoint of a scope, and the form before the segment: the plain reader does not take them.
    for (const point of [
      { id: 'stmt1:' + 'c'.repeat(64), sequence: 8, rotation: null, segment: 'stmt1:' + 'd'.repeat(64) },
      { id: 'stmt1:' + 'c'.repeat(64), sequence: 8, rotation: null },
      { id: 'stmt1:' + 'c'.repeat(64), sequence: 8, rotation: null, segment: undefined },
    ])
      expect(
        await verifyRelease(record, signBoth(record), {
          logs,
          steps: firstSteps(policy),
          checkpoint: point as unknown as Checkpoint,
        }),
        JSON.stringify(point),
      ).toEqual({
        status: 'invalid',
        reason: 'The checkpoint of the reader is not valid.',
        id: await recordId('stmt1', record),
        freshness: 'unknown',
      })
    const bad = { id: 7 as unknown as string, sequence: 8, rotation: null, segment: null }
    expect(
      await verifyRelease(record, signBoth(record), { logs, steps: firstSteps(policy), checkpoint: bad }),
    ).toMatchObject({
      status: 'invalid',
    })
    // A whole number works as before.
    const checkpoint = { id: 'stmt1:' + 'c'.repeat(64), sequence: 8, rotation: null, segment: null }
    expect(
      await verifyRelease(record, signBoth(record), { logs, steps: firstSteps(policy), checkpoint }),
    ).toMatchObject({
      status: 'verified',
      freshness: 'next',
    })
  })

  it('keeps each answer that is invalid for a reason of the release itself under a forged newer policy version', async () => {
    const plain = forged({})
    const options = { logs, steps: firstSteps(policy) }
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
      await verifyRelease(bytes, [{ ...nobody, signature: stranger.sign(bytes, RELEASE_NAMESPACE) }], options),
    ).toMatchObject({
      status: 'invalid',
      reason: 'No signature of a device of a known person is good.',
    })
    // Row 4 (a limit of rule 8): a person with no log here can be a new owner of a change that the reader does not
    // hold yet. So under a version above the top step the answer is cannot-verify, never verified.
    expect(
      await verifyRelease(plain, [{ ...nobody, signature: stranger.sign(plain, RELEASE_NAMESPACE) }], options),
    ).toMatchObject({ status: 'cannot-verify', need: [{ kind: 'change', version: 2 }] })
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
      await verifyRelease(badResolution, signBoth(badResolution), {
        ...options,
        checkpoint: { id, sequence: 0, rotation: null, segment: null },
      }),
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
    for (const steps of [
      firstSteps({ ...policy, requireAttested: true as const }),
      firstSteps({
        ...policy,
        requireAttested: true as const,
        requireSourceTree: true as const,
        forbidGuardians: false as const,
      }),
      walk(v2),
    ])
      for (const record of records)
        for (const checkpoint of [
          undefined,
          { id, sequence: 0, rotation: null, segment: null },
          { id, sequence: 0, rotation: ROTATION, segment: null },
        ])
          expect((await verifyRelease(record, signBoth(record), { logs, steps, checkpoint })).status).not.toBe(
            'verified',
          )
    // The path through each row up to the count: the attested rule still holds.
    const first = variant({ policy: v2.id, policyVersion: 2, policyRotation: ROTATION })
    expect(await verifyRelease(first, signBoth(first), { logs, steps: walk(v2) })).toMatchObject({
      status: 'cannot-verify',
      reason: 'This reader cannot check that the keys are attested.',
    })
  })

  it('gives each freshness at the sequences 0, 1, 2 and the highest safe whole number', async () => {
    const X = 'stmt1:' + 'e'.repeat(64)
    const Y = 'stmt1:' + 'f'.repeat(64)
    const top = Number.MAX_SAFE_INTEGER
    const at = freshnessOf
    const zero = await at({})
    expect(zero.freshness).toBe('unknown')
    expect(await at({}, { id: zero.id, sequence: 0, rotation: null, segment: null })).toMatchObject({
      freshness: 'same',
      status: 'verified',
    })
    expect((await at({}, { id: X, sequence: 0, rotation: null, segment: null })).freshness).toBe('conflict')
    expect((await at({}, { id: X, sequence: 1, rotation: null, segment: null })).freshness).toBe('rollback')
    for (const n of [0, 1, top - 1]) {
      const next = n + 1
      expect(
        (await at({ sequence: next, previous: X }, { id: X, sequence: n, rotation: null, segment: null })).freshness,
        `next ${n}`,
      ).toBe('next')
      expect(
        (await at({ sequence: next, previous: Y }, { id: X, sequence: n, rotation: null, segment: null })).freshness,
        `fork ${n}`,
      ).toBe('fork')
      expect(
        await at(
          { sequence: next, previous: Y, resolves: [X, Y] },
          { id: X, sequence: n, rotation: null, segment: null },
        ),
        `resolved ${n}`,
      ).toMatchObject({ freshness: 'resolved', status: 'verified' })
      expect(
        await at(
          { sequence: next, previous: Y, resolves: [Y, X] },
          { id: X, sequence: n, rotation: null, segment: null },
        ),
        `resolved, other order ${n}`,
      ).toMatchObject({ freshness: 'resolved', status: 'verified' })
      // It names the checkpoint, and not the release that it follows.
      expect(
        (
          await at(
            { sequence: next, previous: Y, resolves: [X, 'stmt1:' + '1'.repeat(64)] },
            { id: X, sequence: n, rotation: null, segment: null },
          )
        ).freshness,
        `half ${n}`,
      ).toBe('fork')
      // The previous is the checkpoint: no conflict to resolve.
      expect(
        (
          await at(
            { sequence: next, previous: X, resolves: [X, Y] },
            { id: X, sequence: n, rotation: null, segment: null },
          )
        ).freshness,
        `resolves and next ${n}`,
      ).toBe('next')
    }
    for (const n of [0, 1, 2]) {
      // Not the next sequence: never resolved.
      expect(
        (
          await at(
            { sequence: n + 2, previous: Y, resolves: [X, Y] },
            { id: X, sequence: n, rotation: null, segment: null },
          )
        ).freshness,
        `jump ${n}`,
      ).toBe('jump')
      expect(
        (await at({ sequence: n + 2, previous: X }, { id: X, sequence: n, rotation: null, segment: null })).freshness,
        `jump ${n}`,
      ).toBe('jump')
    }
    // The same sequence as the checkpoint is a conflict, also when the release names the checkpoint.
    expect(
      (await at({ sequence: 2, previous: Y, resolves: [X, Y] }, { id: X, sequence: 2, rotation: null, segment: null }))
        .freshness,
    ).toBe('conflict')
    expect(
      (await at({ sequence: top, previous: X }, { id: X, sequence: top, rotation: null, segment: null })).freshness,
    ).toBe('conflict')
    expect(
      (await at({ sequence: top - 1, previous: X }, { id: X, sequence: top, rotation: null, segment: null })).freshness,
    ).toBe('rollback')
    // The genesis has no previous, so it is never the next release: no valid checkpoint is below sequence 0.
    expect(await at({}, { id: X, sequence: -1, rotation: null, segment: null })).toMatchObject({
      status: 'invalid',
      freshness: 'unknown',
    })
  })

  it('reads each optional field alone and together, and counts each key', async () => {
    const tree = 'tree1:' + 'd'.repeat(64)
    const rotationId = 'stmt1:' + '7'.repeat(64)
    const v2 = { ...policy, id: 'policy1:' + '2'.repeat(64), version: 2, chain }
    const at = (fields: Partial<Release>, steps = firstSteps(policy)) => {
      const record = variant(fields)
      return verifyRelease(record, signBoth(record), { logs, steps })
    }
    // A release under version 2 at its cut names the change; a later one does not.
    for (const [fields, steps] of [
      [{ sourceTree: tree }, firstSteps(policy)],
      [{ policy: v2.id, policyVersion: 2, sequence: 1, previous: id }, walk(v2)],
      [{ policy: v2.id, policyVersion: 2, policyRotation: rotationId }, walk(v2)],
      [{ policy: v2.id, policyVersion: 2, policyRotation: rotationId, sourceTree: tree }, walk(v2)],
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
        walk(v2, { effectiveAfter: id, from: 1 }),
      ],
    ] as [Partial<Release>, Step[]][])
      expect((await at(fields, steps)).status, JSON.stringify(fields)).toBe('verified')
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
    expect((await verifyRelease(half, signBoth(half), { logs, steps: firstSteps(policy) })).status).toBe('invalid')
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
        steps: firstSteps(solo),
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

  it('keeps a chain under version 2 with the owners of that step', async () => {
    // The first policy has another owner; the change R makes the owner of this test the only owner.
    const v2 = {
      id: 'policy1:' + '2'.repeat(64),
      owners: [owner.person],
      threshold: 1,
      version: 2,
      chain: 'policy1:' + 'c'.repeat(64),
    }
    const R = 'stmt1:' + '7'.repeat(64)
    const steps: Step[] = [
      ...firstSteps({ id: 'policy1:' + 'c'.repeat(64), owners: ['keylog1:' + '0'.repeat(64)], threshold: 1 }),
      { version: 2, policy: v2, rotation: R, cut: { effectiveAfter: null, from: 0 }, warnings: [] },
    ]
    const under2 = { ...base, policy: v2.id, policyVersion: 2 }
    const c: Link[] = [await link(encodeRelease({ ...under2, policyRotation: R }), 0)]
    for (let i = 1; i < 3; i++)
      c.push(
        await link(
          encodeRelease({ ...under2, previous: c.at(-1)!.id, sequence: i, manifest: 'sha256:' + String(i).repeat(64) }),
          i,
        ),
      )
    const state = await removed([c[2]!.id])
    const at = async (target: Link, later?: readonly Link[]) =>
      verifyRelease(target.bytes, [sign(owner, device, target.bytes)], {
        logs: new Map([[state.person, state]]),
        steps,
        ...(later ? { later: later.map((l) => l.bytes) } : {}),
      })
    expect(await at(c[0]!, c.slice(1))).toMatchObject({ status: 'verified', policy: v2, rotation: R })
    expect(await at(c[0]!)).toMatchObject({ status: 'invalid', reason: '0 of 1 owners approved it.' })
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
    const options = (state: LogState) => ({
      logs: new Map([[state.person, state]]),
      steps: firstSteps(solo),
      later: watched,
    })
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
      steps: firstSteps(solo),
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

/** A release of the test world of [[rotation.testing.ts]], signed by each device of each signer. */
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

/** The options of `verifyRelease` from one reader of the test world. */
function optionsOf(r: Awaited<ReturnType<typeof readerOf>>, records: Rec[] = [], checkpoint?: Checkpoint) {
  if (r.walk.status !== 'valid') throw new Error(`The walk is ${r.walk.status}.`)
  return {
    steps: r.walk.steps,
    logs: r.merged.logs,
    pending: r.walk.pending,
    candidates: r.walk.candidates,
    records: records.map((x) => x.bytes),
    ...(checkpoint ? { checkpoint } : {}),
  }
}

/** The text of row 7 for a cut at release 13. */
const row7 = (sequence: number) =>
  `This reader accepted release ${sequence} under the policy before, but the owners changed the policy at ` +
  `release 13. That release is not valid. Run xpscapes verify --reset to go back to release ${relId(12)}.`
const at = (sequence: number, made: string | null): Checkpoint => ({
  id: relId(sequence)!,
  sequence,
  segment: null,
  rotation: made,
})
/** Many keys and signatures: a generous limit for a shared computer. */
const SLOW = { timeout: 120_000 }

describe('a release under the walk of the changes of owners (`verifyRelease`)', SLOW, () => {
  it('row 3: verifies a release under version 2 that only the new owners signed', async () => {
    const { A, C, first, X } = await transfer()
    await A.anchor(X)
    const r = await readerOf({ first, trusted: [A.snap(), C.snap()], records: [X] })
    const options = optionsOf(r, [X])
    const T = options.steps[1]!
    const rel = await released(13, T, [C])
    expect(await verifyRelease(rel.bytes, rel.signatures, options)).toEqual({
      status: 'verified',
      id: rel.id,
      manifest: 'sha256:' + 'b'.repeat(64),
      freshness: 'unknown',
      policy: T.policy,
      rotation: X.id,
      warnings: [],
    })
    // The removed owner A alone: a good signature of an owner of a step, but no owner of T.
    const byA = await released(14, T, [A])
    expect(await verifyRelease(byA.bytes, byA.signatures, options)).toMatchObject({
      status: 'invalid',
      reason: '0 of 1 owners approved it.',
    })
  })

  it('rows 4 and 8: a high version gives cannot-verify, never verified; a junk signature of a known person is invalid', async () => {
    const { A, B, C, first, X, s1 } = await removedRival()
    const E = await Person.make('E')
    const r = await readerOf({ first, trusted: [A.snap(), B.snap(), C.snap()], records: [X] })
    const options = optionsOf(r, [X])
    const reason = newer(99, 2)
    // Row 8: a good signature of the removed owner B (an owner of a step), under version 99.
    const byB = await released(20, s1, [B], { policyVersion: 99, policy: 'policy1:' + '9'.repeat(64) })
    expect(await verifyRelease(byB.bytes, byB.signatures, options)).toMatchObject({
      status: 'cannot-verify',
      reason,
      need: [{ kind: 'change', version: 3 }],
    })
    // Row 4: a person with no log here. The read of the record only chooses cannot-verify: the stated limit.
    const byE = await released(20, s1, [E], { policyVersion: 99, policy: 'policy1:' + '9'.repeat(64) })
    expect(await verifyRelease(byE.bytes, byE.signatures, options)).toEqual({
      status: 'cannot-verify',
      reason,
      id: byE.id,
      freshness: 'unknown',
      need: [{ kind: 'change', version: 3 }],
    })
    // A junk signature of a person with no log: the same answer.
    const junkSig = [{ ...byE.signatures[0]!, signature: byB.signatures[0]!.signature }]
    expect(await verifyRelease(byE.bytes, junkSig, options)).toMatchObject({ status: 'cannot-verify', reason })
    // The same junk signature of a known person (C, whose log the reader holds): invalid.
    const known = [{ person: C.id, key: C.devices[0]!.publicKey, signature: byB.signatures[0]!.signature }]
    expect(await verifyRelease(byE.bytes, known, options)).toMatchObject({
      status: 'invalid',
      reason: 'No signature of a device of a known person is good.',
    })
    // A person with no log, under a version that the reader knows: invalid as before.
    const under2 = await released(20, options.steps[1]!, [E])
    expect(await verifyRelease(under2.bytes, under2.signatures, options)).toMatchObject({
      status: 'invalid',
      reason: 'No signature of a device of a known person is good.',
    })
    // Row 8 adds the pending needs of the walk.
    const pending = [{ kind: 'keylog' as const, person: A.id }]
    expect(await verifyRelease(byB.bytes, byB.signatures, { ...options, pending })).toMatchObject({
      need: [{ kind: 'change', version: 3 }, ...pending],
    })
  })

  it('rows 1, 2 and 6: the steps, their policies and the checkpoint', async () => {
    const { A, C, first, X } = await transfer()
    await A.anchor(X)
    const r = await readerOf({ first, trusted: [A.snap(), C.snap()], records: [X] })
    const options = optionsOf(r, [X])
    const rel = await released(13, options.steps[1]!, [C])
    const check = (o: Partial<Parameters<typeof verifyRelease>[2]>) =>
      verifyRelease(rel.bytes, rel.signatures, { ...options, ...o } as Parameters<typeof verifyRelease>[2])
    const start = 'The steps of the walk must start at the first policy.'
    expect(await check({ steps: [] })).toMatchObject({ status: 'invalid', reason: start })
    expect(await check({ steps: options.steps.slice(1) })).toMatchObject({ status: 'invalid', reason: start })
    const bad = { ...options.steps[1]!, policy: { ...options.steps[1]!.policy, threshold: 0 } }
    expect(await check({ steps: [options.steps[0]!, bad] })).toMatchObject({
      status: 'invalid',
      reason: 'The ownership policy is not valid.',
    })
    const form = 'The steps of the walk are not a walk from the first policy.'
    for (const steps of [
      [options.steps[0]!, { ...options.steps[1]!, version: 3 }],
      [options.steps[0]!, { ...options.steps[1]!, cut: null }],
      [options.steps[0]!, { ...options.steps[1]!, rotation: null }],
      [{ ...options.steps[0]!, rotation: X.id }, options.steps[1]!],
      Array.from({ length: 66 }, () => options.steps[0]!),
    ])
      expect(await check({ steps }), JSON.stringify(steps.length)).toMatchObject({ status: 'invalid', reason: form })
    for (const wrong of ['stmt1:short', 7, undefined])
      expect(await check({ checkpoint: { ...at(12, null), rotation: wrong as string } })).toMatchObject({
        status: 'invalid',
        reason: 'The checkpoint of the reader is not valid.',
      })
    // Row 6: the change of the checkpoint is not on the walk (the walk answers first, with its own texts).
    const off = stmt('a change that the reader does not hold')
    expect(await check({ checkpoint: at(12, off) })).toMatchObject({
      status: 'cannot-verify',
      reason:
        'The change of owners of the last accepted release is not on the chain that you hold. Give the changes of ' +
        'owners from the first policy.',
      need: [{ kind: 'record', id: off }],
    })
    // On the walk: the next release.
    expect(await check({ checkpoint: at(12, null) })).toMatchObject({ status: 'verified', freshness: 'next' })
  })

  it('row 7: a checkpoint at or past the cut under the policy before', async () => {
    const { A, C, first, X } = await transfer()
    await A.anchor(X)
    const r = await readerOf({ first, trusted: [A.snap(), C.snap()], records: [X], checkpoint: at(14, null) })
    const options = optionsOf(r, [X], at(14, null))
    const rel = await released(15, options.steps[1]!, [C])
    expect(await verifyRelease(rel.bytes, rel.signatures, options)).toMatchObject({
      status: 'invalid',
      reason: row7(14),
      freshness: 'conflict',
    })
    // A17: the node gave the change only after the reader accepted release 13 under the policy before.
    const next = await released(14, options.steps[1]!, [C])
    expect(await verifyRelease(next.bytes, next.signatures, { ...options, checkpoint: at(13, null) })).toMatchObject({
      status: 'invalid',
      reason: row7(13),
      freshness: 'conflict',
    })
    // Before the cut, and after a reset to release 12: no refusal.
    const first13 = await released(13, options.steps[1]!, [C])
    expect(
      await verifyRelease(first13.bytes, first13.signatures, { ...options, checkpoint: at(12, null) }),
    ).toMatchObject({ status: 'verified', freshness: 'next', rotation: X.id })
  })

  it('rows 9 to 13: the version of the release and the cut of its step', async () => {
    const { A, C, first, s1, X } = await transfer()
    await A.anchor(X)
    const r = await readerOf({ first, trusted: [A.snap(), C.snap()], records: [X] })
    const options = optionsOf(r, [X])
    const T = options.steps[1]!
    const check = async (rel: Awaited<ReturnType<typeof released>>, checkpoint?: Checkpoint) =>
      verifyRelease(rel.bytes, rel.signatures, { ...options, ...(checkpoint ? { checkpoint } : {}) })
    // Row 9: a reader under version 2 gets a release under version 1.
    expect(await check(await released(14, s1, [A]), at(13, X.id))).toMatchObject({
      status: 'invalid',
      reason: 'The release rolls back the ownership policy version.',
      freshness: 'rollback',
    })
    // Row 10: the removed owner signs under the policy before after the cut, also at first contact.
    const late = await released(13, s1, [A])
    for (const checkpoint of [undefined, at(12, null)])
      expect(await check(late, checkpoint)).toMatchObject({
        status: 'invalid',
        reason: 'The owners changed the ownership policy at release 13. This release is under the policy before.',
      })
    // Before the cut the policy before still holds.
    expect(await check(await released(12, s1, [A]))).toMatchObject({ status: 'verified', rotation: null })
    // Row 11: a release under version 2 before its cut.
    expect(await check(await released(12, T, [C]))).toMatchObject({
      status: 'invalid',
      reason: 'The release is under version 2, but that version starts at release 13.',
    })
    // Row 12: the first release names the change and comes right after release effectiveAfter.
    expect(await check(await released(13, T, [C], { policyRotation: stmt('another change') }))).toMatchObject({
      status: 'invalid',
      reason: `The first release under version 2 must name the change of owners ${X.id}.`,
    })
    // The step with no change: the helper then writes no policyRotation.
    const skipped = await released(13, { ...T, rotation: null }, [C])
    expect(await check(skipped)).toMatchObject({
      status: 'invalid',
      reason: `The first release under version 2 must name the change of owners ${X.id}.`,
    })
    expect(await check(await released(13, T, [C], { previous: relId(11) }))).toMatchObject({
      status: 'invalid',
      reason: `The first release under version 2 must come right after release ${relId(12)}.`,
    })
    // Row 13: a later release names the change.
    expect(await check(await released(14, T, [C], { policyRotation: X.id }))).toMatchObject({
      status: 'invalid',
      reason: 'Only the first release under a version names the change of owners.',
    })
    expect(await check(await released(14, T, [C]))).toMatchObject({ status: 'verified', rotation: X.id })
    // Row 14: another policy under version 2.
    expect(await check(await released(14, T, [C], { policy: first.id }))).toMatchObject({
      status: 'invalid',
      reason: 'The release claims another ownership policy.',
    })
  })

  it('row 14: a release under the rival that the person did not choose', async () => {
    const r = await removedRival()
    const w = await readerOf({
      first: r.first,
      trusted: [r.A.snap(), r.B.snap(), r.C.snap(), r.D.snap()],
      records: [r.X, r.Y],
      follow: [r.X.id],
    })
    const options = optionsOf(w, [r.X, r.Y])
    const underY = await released(14, await stepOf(r.Y), [r.B])
    expect(await verifyRelease(underY.bytes, underY.signatures, options)).toMatchObject({
      status: 'invalid',
      reason: `This release is under the change ${r.Y.id}. You follow ${r.X.id} because you chose it. Run xpscapes owners status.`,
    })
    // Without the records the text is the one of row 14 alone.
    expect(await verifyRelease(underY.bytes, underY.signatures, { ...options, records: [] })).toMatchObject({
      status: 'invalid',
      reason: 'The release claims another ownership policy.',
    })
    // A pick by the trust file.
    const t = await readerOf({
      first: r.first,
      trusted: [r.A.snap(), r.B.snap(), r.C.snap(), r.D.snap()],
      records: [r.X, r.Y],
      follow: [r.X.id],
      trustFollow: [r.X.id],
    })
    expect(await verifyRelease(underY.bytes, underY.signatures, optionsOf(t, [r.X, r.Y]))).toMatchObject({
      status: 'invalid',
      reason: `This release is under the change ${r.Y.id}. You follow ${r.X.id} because your trust file chooses it. Run xpscapes owners status.`,
    })
  })

  it('row 11b: the first release under the rival that the person did not choose names their choice', async () => {
    const r = await removedRival()
    const trusted = [r.A.snap(), r.B.snap(), r.C.snap(), r.D.snap()]
    const w = await readerOf({ first: r.first, trusted, records: [r.X, r.Y], follow: [r.X.id] })
    const options = optionsOf(w, [r.X, r.Y])
    const sY = await stepOf(r.Y)
    const chose = (because: string) =>
      `This release is under the change ${r.Y.id}. You follow ${r.X.id} because ${because}. Run xpscapes owners status.`
    // The first release under Y names Y: before, row 12 refused it with a text that did not name the choice.
    const firstUnderY = await released(13, sY, [r.B])
    expect(await verifyRelease(firstUnderY.bytes, firstUnderY.signatures, options)).toMatchObject({
      status: 'invalid',
      reason: chose('you chose it'),
    })
    // The name of the rival in policyRotation needs no record.
    expect(await verifyRelease(firstUnderY.bytes, firstUnderY.signatures, { ...options, records: [] })).toMatchObject({
      status: 'invalid',
      reason: chose('you chose it'),
    })
    // A first release that names the pick but claims the policy of the rival: the records give the text.
    const claims = await released(13, sY, [r.B], { policyRotation: r.X.id })
    expect(await verifyRelease(claims.bytes, claims.signatures, options)).toMatchObject({
      status: 'invalid',
      reason: chose('you chose it'),
    })
    // A record above the size limit is skipped, and changes nothing.
    const big = new Uint8Array(70_000)
    expect(
      await verifyRelease(claims.bytes, claims.signatures, { ...options, records: [big, r.X.bytes, r.Y.bytes] }),
    ).toMatchObject({ status: 'invalid', reason: chose('you chose it') })
    // The pick of a trust file.
    const t = await readerOf({
      first: r.first,
      trusted,
      records: [r.X, r.Y],
      follow: [r.X.id],
      trustFollow: [r.X.id],
    })
    expect(await verifyRelease(firstUnderY.bytes, firstUnderY.signatures, optionsOf(t, [r.X, r.Y]))).toMatchObject({
      status: 'invalid',
      reason: chose('your trust file chooses it'),
    })
    // The first release under the pick verifies.
    const firstUnderX = await released(13, options.steps[1]!, [r.C])
    expect(await verifyRelease(firstUnderX.bytes, firstUnderX.signatures, options)).toMatchObject({
      status: 'verified',
      rotation: r.X.id,
    })
    // A step with no follow warning: row 12 as before.
    const plain = { ...options, steps: [options.steps[0]!, { ...options.steps[1]!, warnings: [] }] }
    expect(await verifyRelease(firstUnderY.bytes, firstUnderY.signatures, plain)).toMatchObject({
      status: 'invalid',
      reason: `The first release under version 2 must name the change of owners ${r.X.id}.`,
    })
  })

  it('row 1: at most 64 signatures (MAX_RELEASE_SIGNATURES)', async () => {
    expect(MAX_RELEASE_SIGNATURES).toBe(64)
    const { A, C, first, X } = await transfer()
    await A.anchor(X)
    const r = await readerOf({ first, trusted: [A.snap(), C.snap()], records: [X] })
    const options = optionsOf(r, [X])
    const rel = await released(13, options.steps[1]!, [C])
    const pad = (n: number) => [...rel.signatures, ...Array.from({ length: n - 1 }, () => rel.signatures[0]!)]
    expect(await verifyRelease(rel.bytes, pad(64), options)).toMatchObject({ status: 'verified' })
    expect(await verifyRelease(rel.bytes, pad(65), options)).toEqual({
      status: 'invalid',
      reason: 'The release has too many signatures.',
      freshness: 'unknown',
    })
  })

  it('row 16: the warnings of the steps after the checkpoint, the follow warning of each step, and the candidates', async () => {
    // A quiet drop of the threshold: the warning shows up to the checkpoint under the change.
    const [A, B] = await Promise.all([Person.make('A'), Person.make('B')])
    const first = await firstPolicy([A, B], 2)
    const X = await change({ before: firstStep(first), owners: [A, B], threshold: 1, from: 5 })
    await A.anchor(X)
    await B.anchor(X)
    const r = await readerOf({ first, trusted: [A.snap(), B.snap()], records: [X] })
    const options = optionsOf(r, [X])
    const drop = 'The number of owners who must sign a release goes down from 2 to 1.'
    const rel = await released(5, options.steps[1]!, [A])
    expect(await verifyRelease(rel.bytes, rel.signatures, options)).toMatchObject({
      status: 'verified',
      warnings: [drop],
    })
    expect(await verifyRelease(rel.bytes, rel.signatures, { ...options, checkpoint: at(4, null) })).toMatchObject({
      status: 'verified',
      warnings: [drop],
    })
    const later = await released(6, options.steps[1]!, [A])
    expect(await verifyRelease(later.bytes, later.signatures, { ...options, checkpoint: at(5, X.id) })).toMatchObject({
      status: 'verified',
      warnings: [],
    })
    // The follow warning shows at each check, also with a checkpoint under the pick.
    const rr = await removedRival()
    const w = await readerOf({
      first: rr.first,
      trusted: [rr.A.snap(), rr.B.snap(), rr.C.snap(), rr.D.snap()],
      records: [rr.X, rr.Y],
      follow: [rr.X.id],
    })
    const picked = optionsOf(w, [rr.X, rr.Y], at(13, rr.X.id))
    const follow =
      `2 changes of owners have version 2: ${[rr.X.id, rr.Y.id].toSorted().join(', ')}. You follow ${rr.X.id} ` +
      'because you chose it.'
    const underX = await released(14, picked.steps[1]!, [rr.C])
    expect(await verifyRelease(underX.bytes, underX.signatures, picked)).toMatchObject({
      status: 'verified',
      warnings: [follow],
    })
    // A change of the next version that the reader cannot verify yet (A18): a warning and the need, no refusal.
    const t = await transfer()
    const old = t.A.snap()
    const head = await t.A.head()
    // A signs releases 12 and 13 with the head that the reader holds, then approves X.
    const at13 = await released(13, t.s1, [t.A])
    const at12 = await released(12, t.s1, [t.A])
    await t.A.anchor(t.X)
    const behind = await readerOf({ first: t.first, trusted: [old, t.C.snap()], records: [t.X] })
    const waiting = optionsOf(behind, [t.X])
    expect(waiting.candidates).toEqual([{ id: t.X.id, version: 2, from: 13 }])
    const need = [{ kind: 'keylog', person: t.A.id, after: head }]
    expect(await verifyRelease(at13.bytes, at13.signatures, waiting)).toMatchObject({
      status: 'verified',
      rotation: null,
      warnings: [
        'A change of owners may start at or before this release. Get the newest key logs of the owners before you trust it.',
      ],
      need,
    })
    const before = await verifyRelease(at12.bytes, at12.signatures, waiting)
    expect(before).toMatchObject({ status: 'verified', warnings: [] })
    expect(before.need).toBeUndefined()
  })

  it('gives a reader that holds no change of owners the first policy alone (firstSteps)', async () => {
    const { A, first, s1 } = await transfer()
    expect(firstSteps(first)).toEqual([s1])
    const rel = await released(0, s1, [A])
    expect(
      await verifyRelease(rel.bytes, rel.signatures, { logs: await logsOf(A), steps: firstSteps(first) }),
    ).toMatchObject({ status: 'verified', policy: first, rotation: null, warnings: [] })
  })
})
