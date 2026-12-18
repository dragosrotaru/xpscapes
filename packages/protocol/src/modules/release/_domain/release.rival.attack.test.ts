import { describe, expect, it } from 'vitest'
import { recordId } from './record.ts'
import { encodeRelease, RELEASE_NAMESPACE, verifyRelease, type Release, type ReleaseSignature } from './release.ts'
import type { Step } from './rotation.ts'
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
} from './rotation.testing.ts'

/** A release of the test world, signed by each device of each signer. */
async function released(sequence: number, step: Step, signers: Person[]) {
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
  const bytes = encodeRelease(record)
  const signatures: ReleaseSignature[] = []
  for (const p of signers)
    for (const device of p.devices)
      signatures.push({ person: p.id, key: device.publicKey, signature: await device.sign(bytes, RELEASE_NAMESPACE) })
  return { bytes, id: await recordId('stmt1', bytes), signatures }
}

describe('row 11b with two rivals that make the same next policy', () => {
  it(
    'verifies a release under the pick, and refuses a release that names the rival',
    { timeout: 120_000 },
    async () => {
      const A = await Person.make('A')
      const B = await Person.make('B')
      const C = await Person.make('C')
      const first = await firstPolicy([A, B], 1)
      const s1 = firstStep(first)
      // The same next policy {A, C} 1 of 2, with two cuts: two rivals of version 2.
      const X = await change({ before: s1, owners: [A, C], threshold: 1, from: 13 })
      const Y = await change({ before: s1, owners: [A, C], threshold: 1, from: 14 })
      await A.anchor(X)
      await B.anchor(Y)
      const r = await readerOf({
        first,
        trusted: [A.snap(), B.snap(), C.snap()],
        records: [X, Y],
        follow: [X.id],
      })
      if (r.walk.status !== 'valid') throw Error(r.walk.status)
      const options = {
        steps: r.walk.steps,
        logs: r.merged.logs,
        pending: r.walk.pending,
        candidates: r.walk.candidates,
        records: [X.bytes, Y.bytes],
      }
      const T = r.walk.steps[1]!
      expect(T.rotation).toBe(X.id)
      expect((await stepOf(Y)).policy.id).toBe(T.policy.id)
      // The first release under the pick X and a later one: each one claims the policy of X, which is also the
      // next policy of Y. They are releases under the pick.
      for (const sequence of [13, 14]) {
        const underX = await released(sequence, T, [C])
        expect(await verifyRelease(underX.bytes, underX.signatures, options), String(sequence)).toMatchObject({
          status: 'verified',
          rotation: X.id,
        })
      }
      // A release that names the rival Y is refused with the text of row 11b.
      const underY = await released(14, await stepOf(Y), [C])
      expect(await verifyRelease(underY.bytes, underY.signatures, options)).toMatchObject({
        status: 'invalid',
        reason: `This release is under the change ${Y.id}. You follow ${X.id} because you chose it. Run xpscapes owners status.`,
      })
    },
  )
})
