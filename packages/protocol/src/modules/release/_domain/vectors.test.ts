import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { decodeCanonical, readCanonicalRecord } from '../../canonical/_domain/canonical.ts'
import { verifyLog, type LogState } from '../../identity/_domain/keylog.ts'
import { inception, testKey } from '../../identity/_domain/testing.ts'
import { policyId, policyProblem, policyRecord, readOwnerPolicy, type PolicyContent } from './policy.ts'
import { decodeRecord, encodeRecord, recordId, type Value } from './record.ts'
import { encodeRelease, firstSteps, RELEASE_NAMESPACE, verifyRelease, type Release } from './release.ts'
import type { Checkpoint, Cut, Step } from './rotation.ts'

type StepVector = { version: number; policy: string; rotation: string | null; cut: Cut | null; warnings?: string[] }
const file = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../../../test-vectors/release-policy-v1.json'), 'utf8'),
) as {
  policies: { name: string; content: PolicyContent; record: string; id: string }[]
  policyProblems: { name: string; content: unknown; reason: string }[]
  releases: { name: string; fields: Release; record: string; id: string }[]
  refusedReleases: { name: string; record: string; reason: string }[]
  freshness: {
    records: Record<string, { record: string; id: string }>
    cases: { name: string; checkpoint: Checkpoint | null; release: string; freshness: string }[]
  }
  readers: { steps: Record<string, StepVector[]> }
  policyVersions: {
    name: string
    reader: string
    checkpoint?: Checkpoint | null
    release: string
    status: string
    reason: string
    freshness?: string
    need?: unknown[]
  }[]
  keyOrder: {
    records: { name: string; keysInOrder: string[]; record: string; id: string }[]
    refused: { name: string; record: string; reason: string }[]
  }
}
const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'))
const hex = (data: Uint8Array) => Buffer.from(data).toString('hex')

describe('the vectors of the ownership policy', () => {
  it('give the record bytes and the ID of each valid policy', async () => {
    for (const vector of file.policies) {
      expect(policyProblem(vector.content), vector.name).toBeUndefined()
      expect(hex(policyRecord(vector.content)), vector.name).toBe(vector.record)
      expect(await policyId(vector.content), vector.name).toBe(vector.id)
      expect(await readOwnerPolicy({ id: vector.id, ...vector.content }), vector.name).toEqual({
        id: vector.id,
        ...vector.content,
      })
    }
  })

  it('give the reason for each form that is not canonical', async () => {
    for (const vector of file.policyProblems) {
      expect(policyProblem(vector.content), vector.name).toBe(vector.reason)
      // For the content with an `id`, that `id` is the ID that the reader gets: the reader takes the policy.
      if (typeof vector.content === 'object' && vector.content !== null && !('id' in vector.content))
        await expect(
          readOwnerPolicy({ id: 'policy1:' + '0'.repeat(64), ...vector.content }),
          vector.name,
        ).rejects.toThrow(vector.reason)
    }
  })
})

const releaseOf = (name: string) => file.releases.find((v) => v.name === name)!
const ZERO = 'policy1:' + '0'.repeat(64)

describe('the vectors of the release', async () => {
  const device = testKey('sk-ed25519')
  const log = await verifyLog([await inception([device], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])])
  if (log.status !== 'valid') throw new Error(log.reason)
  const reader: LogState = log.state
  const logs = new Map([[reader.person, reader]])
  /** Each policy of a step gets the reader as its only owner. */
  const own = (step: Omit<Step, 'policy'> & { policy: { id: string; version?: number; chain?: string } }): Step => ({
    ...step,
    policy: { ...step.policy, owners: [reader.person], threshold: 1 },
  })
  /** The steps of a reader of the file: each step names a policy by its name. */
  const stepsOf = (name: string): Step[] =>
    file.readers.steps[name]!.map(({ policy: named, warnings, ...step }) => {
      const vector = file.policies.find((v) => v.name === named)!
      const { version, chain } = vector.content
      return own({
        ...step,
        policy: { id: vector.id, ...(version ? { version, chain } : {}) },
        warnings: warnings ?? [],
      })
    })
  /**
   * A walk under which the release passes each row before the count: the steps up to its version, and the step of
   * its version starts at the release when it names a change (else at 0).
   */
  const walkOf = (fields: Release): Step[] => {
    const top = fields.policyVersion ?? 1
    const first = { id: top === 1 ? fields.policy : ZERO }
    const steps = firstSteps(own({ version: 1, policy: first, rotation: null, cut: null, warnings: [] }).policy)
    for (let version = 2; version <= top; version++) {
      const named = version === top && fields.policyRotation !== undefined
      const cut = named ? { effectiveAfter: fields.previous, from: fields.sequence } : { effectiveAfter: null, from: 0 }
      const id = version === top ? fields.policy : ZERO
      steps.push(
        own({
          version,
          policy: { id, version, chain: ZERO },
          rotation: named ? fields.policyRotation! : 'stmt1:' + String(version).repeat(64).slice(0, 64),
          cut,
          warnings: [],
        }),
      )
    }
    return steps
  }
  /** A good signature of a person whom the record does not name: the reader reads the record, and no owner approves. */
  /** The checkpoint goes in as the vector has it: null stays null, and no field gives no field. */
  const check = (record: Uint8Array, steps: Step[], point: { checkpoint?: Checkpoint | null } = {}) =>
    verifyRelease(
      record,
      [{ person: reader.person, key: device.publicKey, signature: device.sign(record, RELEASE_NAMESPACE) }],
      { logs, steps, ...('checkpoint' in point ? { checkpoint: point.checkpoint } : {}) },
    )

  it('give the record bytes and the ID of each release, and the reader reads each one', async () => {
    for (const vector of file.releases) {
      const record = encodeRelease(vector.fields)
      expect(hex(record), vector.name).toBe(vector.record)
      expect(await recordId('stmt1', record), vector.name).toBe(vector.id)
      expect(await check(record, walkOf(vector.fields)), vector.name).toMatchObject({
        status: 'invalid',
        reason: '0 of 1 owners approved it.',
        id: vector.id,
      })
    }
  })

  it('refuse each release in a form that is not canonical', async () => {
    for (const vector of file.refusedReleases) {
      const result = await check(bytes(vector.record), stepsOf('first policy'))
      expect(result, vector.name).toMatchObject({ status: 'invalid', reason: vector.reason })
    }
  })

  it('give the freshness of each pair of a checkpoint and a release', async () => {
    for (const [name, release] of Object.entries(file.freshness.records)) {
      expect(await recordId('stmt1', bytes(release.record)), name).toBe(release.id)
      expect(
        file.freshness.cases.some((vector) => vector.release === name),
        name,
      ).toBe(true)
    }
    for (const vector of file.freshness.cases) {
      const release = file.freshness.records[vector.release]!
      const result = await check(bytes(release.record), stepsOf('first policy'), vector)
      expect(result.id, vector.name).toBe(release.id)
      expect(result.freshness, vector.name).toBe(vector.freshness)
    }
  })

  it('give the answer of a reader with a walk for each row of the version and the cut', async () => {
    for (const vector of file.policyVersions) {
      const result = await check(bytes(releaseOf(vector.release).record), stepsOf(vector.reader), vector)
      expect(result, vector.name).toMatchObject({
        status: vector.status,
        reason: vector.reason,
        ...(vector.freshness ? { freshness: vector.freshness } : {}),
      })
      // A case with no need gives an answer with no need.
      expect(result.need, vector.name).toEqual(vector.need)
    }
    // Each reader of the file has a case.
    for (const name of Object.keys(file.readers.steps))
      expect(
        file.policyVersions.some((vector) => vector.reader === name),
        name,
      ).toBe(true)
  })
})

describe('the vectors of the order of keys', () => {
  it('give records with keys in the order of their UTF-8 bytes', async () => {
    for (const vector of file.keyOrder.records) {
      const value = decodeRecord(bytes(vector.record)) as Record<string, Value>
      expect(Object.keys(value), vector.name).toEqual(vector.keysInOrder)
      expect(hex(encodeRecord(value)), vector.name).toBe(vector.record)
      expect(await recordId('stmt1', bytes(vector.record)), vector.name).toBe(vector.id)
    }
  })

  it('refuse keys in the order of UTF-16 units and a repeated key', () => {
    for (const vector of file.keyOrder.refused) {
      expect(() => decodeRecord(bytes(vector.record)), vector.name).toThrow(vector.reason)
      expect(() => readCanonicalRecord(decodeCanonical(bytes(vector.record))), vector.name).toThrow(vector.reason)
    }
  })
})
