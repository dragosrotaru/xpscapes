import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { decodeCanonical, readCanonicalRecord } from '../../canonical/_domain/canonical.ts'
import { verifyLog, type LogState } from '../../identity/_domain/keylog.ts'
import { inception, testKey } from '../../identity/_domain/testing.ts'
import { policyId, policyProblem, policyRecord, readOwnerPolicy, type PolicyContent } from './policy.ts'
import { decodeRecord, encodeRecord, recordId, type Value } from './record.ts'
import { encodeRelease, RELEASE_NAMESPACE, verifyRelease, type OwnerPolicy, type Release } from './release.ts'

type Checkpoint = { id: string; sequence: number }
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
  policyVersions: {
    name: string
    reader: string
    release: string
    status: string
    reason: string
    freshness?: string
  }[]
  keyOrder: {
    records: { name: string; keysInOrder: string[]; record: string; id: string }[]
    refused: { name: string; record: string; reason: string }[]
  }
}
const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'))
const hex = (data: Uint8Array) => Buffer.from(data).toString('hex')

/**
 * The IDs of these policies and releases come from the code before the new fields: the policy of one owner and the
 * policy of two of two are in `policy.test.ts` since commit a0c86c1. A change of them breaks each record of today.
 */
const TODAY: Record<string, string> = {
  'today: one owner (ID unchanged)': 'policy1:73a8cc76bdfa8c3e7aae3cfe56a225388d7084326bd5172e97bdd1798ddd988b',
  'today: two of two (ID unchanged)': 'policy1:6199ee48dcd40ac042104526a6fbad0db18ef230310628195dc7851430624606',
}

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
      if (TODAY[vector.name]) expect(vector.id).toBe(TODAY[vector.name])
    }
    expect(file.policies.filter((v) => TODAY[v.name])).toHaveLength(Object.keys(TODAY).length)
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

const policyOf = (name: string) => {
  const vector = file.policies.find((v) => v.name === name)!
  return { id: vector.id, version: vector.content.version, chain: vector.content.chain }
}
const releaseOf = (name: string) => file.releases.find((v) => v.name === name)!

describe('the vectors of the release', async () => {
  const device = testKey('sk-ed25519')
  const log = await verifyLog([await inception([device], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])])
  if (log.status !== 'valid') throw new Error(log.reason)
  const reader: LogState = log.state
  const logs = new Map([[reader.person, reader]])
  /** A good signature of a person whom the record does not name: the reader reads the record, and no owner approves. */
  const check = (record: Uint8Array, policy: Omit<OwnerPolicy, 'owners' | 'threshold'>, checkpoint?: Checkpoint) =>
    verifyRelease(
      record,
      [{ person: reader.person, key: device.publicKey, signature: device.sign(record, RELEASE_NAMESPACE) }],
      { logs, policy: { ...policy, owners: [reader.person], threshold: 1 }, checkpoint },
    )

  it('give the record bytes and the ID of each release, and the reader reads each one', async () => {
    for (const vector of file.releases) {
      const record = encodeRelease(vector.fields)
      expect(hex(record), vector.name).toBe(vector.record)
      expect(await recordId('stmt1', record), vector.name).toBe(vector.id)
      const policy = { id: vector.fields.policy, version: vector.fields.policyVersion }
      const chain = vector.fields.policyVersion ? { chain: 'policy1:' + '0'.repeat(64) } : {}
      expect(await check(record, { ...policy, ...chain }), vector.name).toMatchObject({
        status: 'invalid',
        reason: '0 of 1 owners approved it.',
        id: vector.id,
      })
    }
  })

  it('refuse each release in a form that is not canonical', async () => {
    for (const vector of file.refusedReleases) {
      const result = await check(bytes(vector.record), { id: 'policy1:' + '0'.repeat(64) })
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
      const result = await check(
        bytes(release.record),
        policyOf('today: two of two (ID unchanged)'),
        vector.checkpoint ?? undefined,
      )
      expect(result.id, vector.name).toBe(release.id)
      expect(result.freshness, vector.name).toBe(vector.freshness)
    }
  })

  it('compare the version of the policy before its ID', async () => {
    for (const vector of file.policyVersions) {
      const held = vector.reader === 'genesis' ? { id: 'policy1:' + '0'.repeat(64) } : policyOf(vector.reader)
      const result = await check(bytes(releaseOf(vector.release).record), held)
      expect(result, vector.name).toMatchObject({
        status: vector.status,
        reason: vector.reason,
        ...(vector.freshness ? { freshness: vector.freshness } : {}),
      })
    }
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
