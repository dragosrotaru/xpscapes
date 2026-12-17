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
  it('encodes/decodes sha1 and sha256 commit locators deterministically and separates external pins', () => {
    const r1 = encodeReleaseRecord(makeRecord({ commit: { algorithm: 'sha256', id: SHA256_C } }))
    const dec = decodeReleaseRecord(r1.bytes)
    expect(dec.releaseId).toBe(r1.releaseId)
    expect(dec.record.commit).toEqual({ algorithm: 'sha256', id: SHA256_C })

    const pin = pinManifest(MANIFEST_1, 'copied in person on USB')
    expect(pin.state).toBe('pinned')
    expect(pin.manifest).toBe(MANIFEST_1)
  })

  it('accepts valid 2-of-2 chain advancement, rejects single-owner/duplicate-device and policy rollback', () => {
    const r1 = encodeReleaseRecord(makeRecord())
    const first = evaluateRelease(r1.bytes, {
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

    // Duplicate device of Alice (same person ID twice) MUST NOT satisfy 2-of-2
    const dupDevice = evaluateRelease(r1.bytes, {
      verifiedHumanApprovers: ['person:alice', 'person:alice'],
      verifiedSuites: ['ed25519-sk@1'],
      acceptedPolicy: pairPolicy,
      checkpoint: null,
    })
    expect(dupDevice.status).toBe('invalid')
    expect(dupDevice.reason).toContain('Threshold not met')

    // Valid seq 2 successor
    const r2 = encodeReleaseRecord(
      makeRecord({
        commit: { algorithm: 'sha1', id: SHA1_B },
        manifest: MANIFEST_2,
        previous: r1.releaseId,
        sequence: 2n,
      }),
    )
    const second = evaluateRelease(r2.bytes, {
      verifiedHumanApprovers: ['person:alice', 'person:bob'],
      verifiedSuites: ['ed25519-sk@1'],
      acceptedPolicy: pairPolicy,
      checkpoint: cp1,
      expectedManifest: MANIFEST_2,
    })
    expect(second.status).toBe('verified')
    expect(second.freshness).toBe('newer-than-checkpoint')

    // Policy rollback (policyVersion 1 < accepted 2) MUST be rejected
    const rolledPolicy = encodeReleaseRecord(
      makeRecord({ manifest: MANIFEST_2, previous: r1.releaseId, sequence: 2n, policyVersion: 1n }),
    )
    const rollRes = evaluateRelease(rolledPolicy.bytes, {
      verifiedHumanApprovers: ['person:alice', 'person:bob'],
      verifiedSuites: ['ed25519-sk@1'],
      acceptedPolicy: pairPolicy,
      checkpoint: cp1,
    })
    expect(rollRes.status).toBe('invalid')
    expect(rollRes.freshness).toBe('rollback')
    expect(rollRes.reason).toContain('Policy rollback')

    // Manifest contradiction MUST fail
    const badManifest = evaluateRelease(r2.bytes, {
      verifiedHumanApprovers: ['person:alice', 'person:bob'],
      verifiedSuites: ['ed25519-sk@1'],
      acceptedPolicy: pairPolicy,
      checkpoint: cp1,
      expectedManifest: MANIFEST_3,
    })
    expect(badManifest.status).toBe('invalid')
  })

  it('halts on competing fork / fast-forward and requires full 2-of-2 resolution naming BOTH tips', () => {
    const r1 = encodeReleaseRecord(makeRecord())
    const r2a = encodeReleaseRecord(makeRecord({ manifest: MANIFEST_2, previous: r1.releaseId, sequence: 2n }))
    const r2b = encodeReleaseRecord(makeRecord({ manifest: MANIFEST_3, previous: r1.releaseId, sequence: 2n }))
    const cp2a: BranchCheckpoint = {
      branchId: 'branch:aurora-01',
      releaseId: r2a.releaseId,
      sequence: 2n,
      manifest: MANIFEST_2,
      policy: pairPolicy,
    }

    // Competing tip r2b at seq 2 OR fast-forward tip at seq 9999 without chaining MUST halt!
    const fork = evaluateRelease(r2b.bytes, {
      verifiedHumanApprovers: ['person:alice', 'person:bob'],
      verifiedSuites: ['ed25519-sk@1'],
      acceptedPolicy: pairPolicy,
      checkpoint: cp2a,
    })
    expect(fork.status).toBe('invalid')
    expect(fork.competingTips).toEqual([r2a.releaseId, r2b.releaseId])

    const fastForward = encodeReleaseRecord(
      makeRecord({ manifest: MANIFEST_3, previous: r1.releaseId, sequence: 9999n }),
    )
    const ffRes = evaluateRelease(fastForward.bytes, {
      verifiedHumanApprovers: ['person:alice', 'person:bob'],
      verifiedSuites: ['ed25519-sk@1'],
      acceptedPolicy: pairPolicy,
      checkpoint: cp2a,
    })
    expect(ffRes.status).toBe('invalid')
    expect(ffRes.freshness).toBe('conflict')

    // Single-owner reset on a 2-of-2 branch MUST fail!
    const resolution = encodeReleaseRecord(
      makeRecord({
        manifest: MANIFEST_3,
        previous: r2a.releaseId,
        sequence: 3n,
        resolves: [r2a.releaseId, r2b.releaseId],
      }),
    )
    const soloReset = evaluateRelease(resolution.bytes, {
      verifiedHumanApprovers: ['person:alice'],
      verifiedSuites: ['ed25519-sk@1'],
      acceptedPolicy: pairPolicy,
      checkpoint: cp2a,
    })
    expect(soloReset.status).toBe('invalid')

    // Full 2-of-2 resolution naming BOTH tips succeeds cleanly!
    const validReset = evaluateRelease(resolution.bytes, {
      verifiedHumanApprovers: ['person:alice', 'person:bob'],
      verifiedSuites: ['ed25519-sk@1'],
      acceptedPolicy: pairPolicy,
      checkpoint: cp2a,
    })
    expect(validReset.status).toBe('verified')
    expect(validReset.freshness).toBe('newer-than-checkpoint')
  })
})
