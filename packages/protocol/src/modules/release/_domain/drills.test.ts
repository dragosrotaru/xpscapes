import { describe, expect, it } from 'vitest'
import { verifyLog } from '../../identity/_domain/keylog.ts'
import { recordId } from './record.ts'
import { encodeRelease, firstSteps, RELEASE_NAMESPACE, verifyRelease, type Release } from './release.ts'
import { inception, rotation, testKey } from '../../identity/_domain/testing.ts'

const SUITE = ['sk-ssh-ed25519@openssh.com']

describe('drill: a person loses a laptop', () => {
  it('keeps the releases that the person keeps, refuses the thief, and accepts the new device', async () => {
    const laptop = testKey('sk-ed25519')
    const phone = testKey('sk-ed25519')
    const paper = testKey('sk-ed25519')
    const spare = testKey('sk-ed25519')
    const first = await inception([laptop, phone], [paper, spare], SUITE)
    const before = await verifyLog([first])
    if (before.status !== 'valid') throw new Error(before.reason)
    const person = before.state.person
    const policy = { id: 'policy1:solo', owners: [person], threshold: 1 }
    const release = (sequence: number, previous: string | null, head: string): Release => ({
      v: 1,
      kind: 'release',
      project: 'project1:drill',
      branch: 'branch1:river',
      commit: { algorithm: 'sha1', id: 'c'.repeat(40) },
      manifest: 'sha256:' + String(sequence).repeat(64).slice(0, 64),
      previous,
      sequence,
      policy: policy.id,
      signers: [{ person, keylog: head }],
    })

    // Before the loss, the laptop signed release 0.
    const kept = encodeRelease(release(0, null, before.state.head))
    const keptId = await recordId('stmt1', kept)
    const keptProof = [{ person, key: laptop.publicKey, signature: laptop.sign(kept, RELEASE_NAMESPACE) }]

    // The laptop is gone. With the paper key, the person removes it and keeps release 0.
    const second = await rotation(first, 1, paper, [phone], [spare], { retain: [keptId], suites: SUITE })
    const after = await verifyLog([first, second])
    if (after.status !== 'valid') throw new Error(after.reason)
    expect(after.state.person).toBe(person)
    const logs = new Map([[person, after.state]])

    // The kept release stays valid.
    expect((await verifyRelease(kept, keptProof, { logs, steps: firstSteps(policy) })).status).toBe('verified')

    // The thief signs a new release with the laptop and names the old head, as if it were made before the loss.
    const forged = encodeRelease(release(1, keptId, before.state.head))
    const thief = [{ person, key: laptop.publicKey, signature: laptop.sign(forged, RELEASE_NAMESPACE) }]
    expect((await verifyRelease(forged, thief, { logs, steps: firstSteps(policy) })).status).toBe('invalid')
    // The thief cannot change the log either: the laptop is no rotation key.
    const takeover = await rotation(second, 2, laptop, [laptop], [testKey('sk-ed25519')], { suites: SUITE })
    expect((await verifyLog([first, second, takeover])).status).toBe('invalid')

    // The person goes on with the phone, under the new head.
    const next = encodeRelease(release(1, keptId, after.state.head))
    const proof = [{ person, key: phone.publicKey, signature: phone.sign(next, RELEASE_NAMESPACE) }]
    expect(
      await verifyRelease(next, proof, {
        logs,
        steps: firstSteps(policy),
        checkpoint: { id: keptId, sequence: 0, rotation: null, segment: null },
      }),
    ).toMatchObject({
      status: 'verified',
      freshness: 'next',
    })
  })
})
