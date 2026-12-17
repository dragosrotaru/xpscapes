import { describe, expect, it } from 'vitest'
import {
  decodeReleaseRecord,
  encodeReleaseRecord,
  evaluateRelease,
  pinManifest,
  type BranchCheckpoint,
  type OwnershipPolicy,
  type ReleaseRecord,
} from './release.ts'

const SHA1_A = 'a'.repeat(40)
const SHA1_B = 'b'.repeat(40)
const SHA256_C = 'c'.repeat(64)
const MANIFEST_1 = 'sha256:' + '1'.repeat(64)
const MANIFEST_2 = 'sha256:' + '2'.repeat(64)
const MANIFEST_3 = 'sha256:' + '3'.repeat(64)

const pairPolicy: OwnershipPolicy = {
  policyId: 'pol:pair-v2',
  policyVersion: 2n,
  owners: ['person:alice', 'person:bob'],
  threshold: 2,
  requiredSuites: ['ed25519-sk@1'],
}

function makeRecord(overrides: Partial<ReleaseRecord> = {}): ReleaseRecord {
  return {
    project: 'proj:xpscapes',
    branchId: 'branch:aurora-01',
    commit: { algorithm: 'sha1', id: SHA1_A },
    manifest: MANIFEST_1,
    previous: null,
    sequence: 1n,
    policyId: pairPolicy.policyId,
    policyVersion: pairPolicy.policyVersion,
    signers: [
      { person: 'person:alice', keylogHead: 'keylog1:aaa' },
      { person: 'person:bob', keylogHead: 'keylog1:bbb' },
    ],
    suites: ['ed25519-sk@1'],
    ...overrides,
  }
}

describe('Layer 0 Q3 release authority, policy rollback and conflict resolution', () => {
  it('encodes/decodes sha1 and sha256 commit locators deterministically and separates external pins', async () => {
    const r1 = await encodeReleaseRecord(makeRecord({ commit: { algorithm: 'sha256', id: SHA256_C } }))
    const dec = await decodeReleaseRecord(r1.bytes)
    expect(dec.releaseId).toBe(r1.releaseId)
    expect(dec.record.commit).toEqual({ algorithm: 'sha256', id: SHA256_C })

    const pin = pinManifest(MANIFEST_1, 'copied in person on USB')
    expect(pin.state).toBe('pinned')
    expect(pin.manifest).toBe(MANIFEST_1)
  })

  it('accepts valid 2-of-2 chain advancement, rejects single-owner/duplicate-device and policy rollback', async () => {
    const r1 = await encodeReleaseRecord(makeRecord())
    const first = await evaluateRelease(r1.bytes, {
      verifiedHumanApprovers: ['person:alice', 'person:bob'],
      verifiedSuites: ['ed25519-sk@1'],
      acceptedPolicy: pairPolicy,
      checkpoint: null,
      expectedManifest: MANIFEST_1,
    })
    expect(first.status).toBe('verified')
    expect(first.freshness).toBe('unknown')

    const cp1: BranchCheckpoint = {
      branchId: 'branch:aurora-01',
      releaseId: r1.releaseId,
      sequence: 1n,
      manifest: MANIFEST_1,
      policy: pairPolicy,
    }

    const dupDevice = await evaluateRelease(r1.bytes, {
      verifiedHumanApprovers: ['person:alice', 'person:alice'],
      verifiedSuites: ['ed25519-sk@1'],
      acceptedPolicy: pairPolicy,
      checkpoint: null,
    })
    expect(dupDevice.status).toBe('invalid')
    expect(dupDevice.reason).toContain('Threshold not met')

    const r2 = await encodeReleaseRecord(
      makeRecord({
        commit: { algorithm: 'sha1', id: SHA1_B },
        manifest: MANIFEST_2,
        previous: r1.releaseId,
        sequence: 2n,
      }),
    )
    const second = await evaluateRelease(r2.bytes, {
      verifiedHumanApprovers: ['person:alice', 'person:bob'],
      verifiedSuites: ['ed25519-sk@1'],
      acceptedPolicy: pairPolicy,
      checkpoint: cp1,
      expectedManifest: MANIFEST_2,
    })
    expect(second.status).toBe('verified')
    expect(second.freshness).toBe('newer-than-checkpoint')

    const rolledPolicy = await encodeReleaseRecord(
      makeRecord({ manifest: MANIFEST_2, previous: r1.releaseId, sequence: 2n, policyVersion: 1n }),
    )
    const rollRes = await evaluateRelease(rolledPolicy.bytes, {
      verifiedHumanApprovers: ['person:alice', 'person:bob'],
      verifiedSuites: ['ed25519-sk@1'],
      acceptedPolicy: pairPolicy,
      checkpoint: cp1,
    })
    expect(rollRes.status).toBe('invalid')
    expect(rollRes.freshness).toBe('rollback')
    expect(rollRes.reason).toContain('Policy rollback')

    const badManifest = await evaluateRelease(r2.bytes, {
      verifiedHumanApprovers: ['person:alice', 'person:bob'],
      verifiedSuites: ['ed25519-sk@1'],
      acceptedPolicy: pairPolicy,
      checkpoint: cp1,
      expectedManifest: MANIFEST_3,
    })
    expect(badManifest.status).toBe('invalid')
  })

  it('halts on competing fork / fast-forward and requires full 2-of-2 resolution naming BOTH tips', async () => {
    const r1 = await encodeReleaseRecord(makeRecord())
    const r2a = await encodeReleaseRecord(makeRecord({ manifest: MANIFEST_2, previous: r1.releaseId, sequence: 2n }))
    const r2b = await encodeReleaseRecord(makeRecord({ manifest: MANIFEST_3, previous: r1.releaseId, sequence: 2n }))
    const cp2a: BranchCheckpoint = {
      branchId: 'branch:aurora-01',
      releaseId: r2a.releaseId,
      sequence: 2n,
      manifest: MANIFEST_2,
      policy: pairPolicy,
    }

    const fork = await evaluateRelease(r2b.bytes, {
      verifiedHumanApprovers: ['person:alice', 'person:bob'],
      verifiedSuites: ['ed25519-sk@1'],
      acceptedPolicy: pairPolicy,
      checkpoint: cp2a,
    })
    expect(fork.status).toBe('invalid')
    expect(fork.competingTips).toEqual([r2a.releaseId, r2b.releaseId])

    const fastForward = await encodeReleaseRecord(
      makeRecord({ manifest: MANIFEST_3, previous: r1.releaseId, sequence: 9999n }),
    )
    const ffRes = await evaluateRelease(fastForward.bytes, {
      verifiedHumanApprovers: ['person:alice', 'person:bob'],
      verifiedSuites: ['ed25519-sk@1'],
      acceptedPolicy: pairPolicy,
      checkpoint: cp2a,
    })
    expect(ffRes.status).toBe('invalid')
    expect(ffRes.freshness).toBe('conflict')

    const resolution = await encodeReleaseRecord(
      makeRecord({
        manifest: MANIFEST_3,
        previous: r2a.releaseId,
        sequence: 3n,
        resolves: [r2a.releaseId, r2b.releaseId],
      }),
    )
    const soloReset = await evaluateRelease(resolution.bytes, {
      verifiedHumanApprovers: ['person:alice'],
      verifiedSuites: ['ed25519-sk@1'],
      acceptedPolicy: pairPolicy,
      checkpoint: cp2a,
    })
    expect(soloReset.status).toBe('invalid')

    const validReset = await evaluateRelease(resolution.bytes, {
      verifiedHumanApprovers: ['person:alice', 'person:bob'],
      verifiedSuites: ['ed25519-sk@1'],
      acceptedPolicy: pairPolicy,
      checkpoint: cp2a,
    })
    expect(validReset.status).toBe('verified')
    expect(validReset.freshness).toBe('newer-than-checkpoint')

    const zeroThreshold = await evaluateRelease(r1.bytes, {
      verifiedHumanApprovers: [],
      verifiedSuites: ['ed25519-sk@1'],
      acceptedPolicy: { ...pairPolicy, threshold: 0 },
      checkpoint: null,
    })
    expect(zeroThreshold.status).toBe('invalid')
  })
})
