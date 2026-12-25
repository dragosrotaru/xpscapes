import { describe, expect, it } from 'vitest'
import { compareUtf8 } from '../../canonical/_domain/canonical.ts'
import { encodeRecord } from '../../release/_domain/record.ts'
import { policyId, policyProblem, policyStep, MAX_POLICY_SUITES } from '../../release/_domain/policy.ts'
import { encodeRelease, firstSteps, verifyRelease } from '../../release/_domain/release.ts'
import { scopeSlot } from '../../release/_domain/scope-records.ts'
import { scopeApproval } from '../../release/_domain/scope-walk.ts'
import {
  commitment,
  encodeEntry,
  hasGuardianHistory,
  isDeviceAttested,
  KEYLOG_NAMESPACE,
  KEYLOG_VERSION,
  MAX_ENTRY_SIGNATURE_TEXT_TOTAL,
  MAX_ENTRY_SIGNATURES,
  MAX_ROTATION_SIGNATURES,
  mergeLogs,
  verifyLog,
  type AttestationItem,
  type LogState,
} from './keylog.ts'
import { inception, rotation, testKey, webAuthnKey, type TestKey } from './testing.ts'
import { SUITE_ED25519, SUITE_SK_ED25519, SUITE_WEBAUTHN_SK_P256 } from './suites.ts'

const FORM_ERROR = 'The entry does not have the fields of a key log entry.'

describe('the one form of a key log entry, without guardians', () => {
  it('refuses v: 1, reveal, malformed guardians, malformed guardianSigners, and guardian-rotation at seq 0', async () => {
    const dev = testKey()
    const next = testKey('sk-ed25519')
    const base = {
      v: KEYLOG_VERSION,
      kind: 'inception',
      seq: 0,
      previous: null,
      devices: [dev.publicKey],
      next: [await commitment(next.publicKey)],
      retain: [],
      suites: [SUITE_ED25519],
    }
    const formCases: Record<string, unknown>[] = [
      { ...base, v: 1 },
      { ...base, reveal: next.publicKey },
      { ...base, guardians: { threshold: 1, members: ['keylog1:' + 'a'.repeat(64)] } },
      { ...base, guardianSigners: [{ person: 'keylog1:' + 'a'.repeat(64), keylog: 'keylog1:' + 'b'.repeat(64) }] },
    ]
    for (const bad of formCases) {
      const bytes = encodeRecord(bad as never)
      expect(await verifyLog([{ bytes, signatures: [] }])).toEqual({ status: 'invalid', at: 0, reason: FORM_ERROR })
    }
    const guardianAtZero = encodeRecord({ ...base, kind: 'guardian-rotation' } as never)
    expect(await verifyLog([{ bytes: guardianAtZero, signatures: [] }])).toEqual({
      status: 'invalid',
      at: 0,
      reason: 'The first entry must be an inception with nothing before it.',
    })
  })

  it('refuses next: [] when guardians are not enabled', async () => {
    const dev = testKey()
    const bytes = encodeEntry({
      v: KEYLOG_VERSION,
      kind: 'inception',
      seq: 0,
      previous: null,
      devices: [dev.publicKey],
      next: [],
      retain: [],
      suites: [SUITE_ED25519],
    })
    expect(await verifyLog([{ bytes, signatures: [dev.sign(bytes, KEYLOG_NAMESPACE)] }])).toEqual({
      status: 'invalid',
      at: 0,
      reason: 'An entry needs device keys, next rotation keys and suites.',
    })
  })

  it('enforces multi-reveal nextThreshold and nextRequiredSuites', async () => {
    const dev = testKey()
    const r1 = testKey('ed25519')
    const r2 = testKey('sk-ed25519')
    const r3 = testKey('ed25519')
    const nextKey = testKey('sk-ed25519')
    const e0 = await inception([dev], [r1, r2, r3], [SUITE_ED25519], {
      nextThreshold: 2,
      nextRequiredSuites: [SUITE_SK_ED25519],
    })
    // Only 1 reveal -> fails threshold.
    const badCount = await rotation(e0, 1, [r2], [dev], [nextKey])
    expect(await verifyLog([e0, badCount])).toEqual({
      status: 'invalid',
      at: 1,
      reason: 'The rotation revealed 1 of 2 required recovery keys.',
    })
    // 2 reveals, missing required sk-ssh-ed25519@openssh.com -> fails suite check.
    const badSuite = await rotation(e0, 1, [r1, r3], [dev], [nextKey])
    expect(await verifyLog([e0, badSuite])).toEqual({
      status: 'invalid',
      at: 1,
      reason: `The rotation did not reveal a recovery key of suite ${SUITE_SK_ED25519}.`,
    })
    // 2 reveals including required suite -> valid.
    const good = await rotation(e0, 1, [r1, r2], [dev], [nextKey])
    expect((await verifyLog([e0, good])).status).toBe('valid')
  })

  it('enforces revoked-device permanence across rotations', async () => {
    const d1 = testKey()
    const d2 = testKey()
    const r1 = testKey('sk-ed25519')
    const r2 = testKey('sk-ed25519')
    const r3 = testKey('sk-ed25519')
    const e0 = await inception([d1, d2], [r1])
    const e1 = await rotation(e0, 1, r1, [d1], [r2])
    const e2 = await rotation(e1, 2, r2, [d1, d2], [r3])
    expect((await verifyLog([e0, e1])).status).toBe('valid')
    expect(await verifyLog([e0, e1, e2])).toEqual({
      status: 'invalid',
      at: 2,
      reason: 'A device key that an earlier entry removed cannot be added again.',
    })
  })

  it('isolates WebAuthn passkeys and allows clean passkey-only -> hardware-only upgrade', async () => {
    const rawPasskey = webAuthnKey('localhost')
    const passkey: TestKey = {
      publicKey: rawPasskey.publicKey,
      sign: (message, namespace) => rawPasskey.sign(message, namespace),
    }
    const hw = testKey('sk-ed25519')
    const r1 = testKey('sk-ed25519')
    const r2 = testKey('sk-ed25519')
    const e0 = await inception([passkey], [r1], [SUITE_WEBAUTHN_SK_P256])

    // Default allowedWebAuthnRpIds is [] (fail-closed).
    expect((await verifyLog([e0])).status).toBe('invalid')
    // Explicit allow-list succeeds.
    expect((await verifyLog([e0], { allowedWebAuthnRpIds: ['localhost'] })).status).toBe('valid')

    // Clean passkey-only -> hardware-only upgrade is permitted.
    const upgrade = await rotation(e0, 1, r1, [hw], [r2], { suites: [SUITE_SK_ED25519] })
    const upgraded = await verifyLog([e0, upgrade], { allowedWebAuthnRpIds: ['localhost'] })
    expect(upgraded.status).toBe('valid')

    // Mixing passkey + hardware in same entry is forbidden.
    const mixed = await inception([passkey, hw], [r1], [SUITE_SK_ED25519, SUITE_WEBAUTHN_SK_P256])
    expect(await verifyLog([mixed], { allowedWebAuthnRpIds: ['localhost'] })).toEqual({
      status: 'invalid',
      at: 0,
      reason: 'A key log entry cannot mix WebAuthn passkeys with hardware keys.',
    })

    // Hardware -> passkey downgrade is forbidden.
    const hwFirst = await inception([hw], [r1], [SUITE_SK_ED25519])
    const downgrade = await rotation(hwFirst, 1, r1, [passkey], [r2], { suites: [SUITE_WEBAUTHN_SK_P256] })
    expect(await verifyLog([hwFirst, downgrade], { allowedWebAuthnRpIds: ['localhost'] })).toEqual({
      status: 'invalid',
      at: 1,
      reason: 'A key log that held a hardware key cannot add a WebAuthn passkey.',
    })

    // Anchors forbidden on passkey entry.
    const withAnchor = await rotation(e0, 1, r1, [passkey], [r2], {
      suites: [SUITE_WEBAUTHN_SK_P256],
      anchors: [{ id: 'stmt1:' + 'a'.repeat(64), slot: 'slot1:' + 'b'.repeat(64) }],
    })
    expect(await verifyLog([e0, withAnchor], { allowedWebAuthnRpIds: ['localhost'] })).toEqual({
      status: 'invalid',
      at: 1,
      reason: 'A key log with a WebAuthn passkey cannot anchor records.',
    })

    // Passkey forbidden in nextRequiredSuites.
    const badReq = encodeEntry({
      v: KEYLOG_VERSION,
      kind: 'inception',
      seq: 0,
      previous: null,
      devices: [hw.publicKey],
      next: [await commitment(r1.publicKey)],
      retain: [],
      suites: [SUITE_SK_ED25519],
      nextRequiredSuites: [SUITE_WEBAUTHN_SK_P256],
    })
    expect(await verifyLog([{ bytes: badReq, signatures: [] }])).toEqual({
      status: 'invalid',
      at: 0,
      reason: FORM_ERROR,
    })
  })

  it('enforces pre-decode MAX_ENTRY_SIGNATURES (112) and MAX_ENTRY_SIGNATURE_TEXT_TOTAL (1 MiB)', async () => {
    expect(MAX_ENTRY_SIGNATURES).toBe(112)
    expect(MAX_ROTATION_SIGNATURES).toBe(32)
    expect(MAX_ENTRY_SIGNATURE_TEXT_TOTAL).toBe(1_048_576)
    const dev = testKey()
    const next = testKey('sk-ed25519')
    const e0 = await inception([dev], [next])

    // 113 signatures refused before decode.
    expect(await verifyLog([{ bytes: new Uint8Array([0]), signatures: Array(113).fill('x') }])).toEqual({
      status: 'invalid',
      at: 0,
      reason: 'An entry has more than 112 signatures.',
    })

    // 32 * 32_768 = 1_048_576 passes total check (fails later on decode/sig, not total limit).
    const atLimit = Array.from({ length: 32 }, () => 'a'.repeat(32_768))
    const rAtLimit = await verifyLog([{ bytes: e0.bytes, signatures: atLimit }])
    expect(rAtLimit.status).toBe('invalid')
    if (rAtLimit.status === 'invalid') {
      expect(rAtLimit.reason).not.toBe('The signatures of the entry are too large in total.')
    }

    // 32 * 32_768 + 1 = 1_048_577 fails exact total check before decode.
    const overLimit = [...atLimit, 'a']
    const rOver = await verifyLog([{ bytes: new Uint8Array([0]), signatures: overLimit }])
    expect(rOver).toEqual({
      status: 'invalid',
      at: 0,
      reason: 'The signatures of the entry are too large in total.',
    })
  })

  it('handles attestation hook verdicts and filters metadata in mergeLogs prefix()', async () => {
    const hw1 = testKey('sk-ed25519')
    const hw2 = testKey('sk-ed25519')
    const r1 = testKey('sk-ed25519')
    const r2 = testKey('sk-ed25519')
    const att1: AttestationItem = {
      key: hw1.publicKey,
      format: 'ssh-sk-attest-v01',
      blobBase64: Buffer.from('attest-1').toString('base64'),
    }
    const e0 = await inception([hw1], [r1], [SUITE_SK_ED25519], { attestations: [att1] })

    // Without hook -> cannot-verify.
    expect(await verifyLog([e0])).toEqual({
      status: 'cannot-verify',
      at: 0,
      reason: 'This reader cannot check hardware attestations yet.',
    })
    // Invalid verdict -> invalid.
    expect(await verifyLog([e0], { verifyAttestation: async () => 'invalid' })).toEqual({
      status: 'invalid',
      at: 0,
      reason: 'A hardware attestation of the entry is not valid.',
    })
    // cannot-verify verdict -> treated like unrecognized-root (never invalid, never attested).
    const cv = await verifyLog([e0], { verifyAttestation: async () => 'cannot-verify' })
    expect(cv.status).toBe('valid')
    if (cv.status !== 'valid') return
    expect(isDeviceAttested(cv.state, hw1.publicKey)).toBe(false)
    expect(cv.state.unrecognizedAttestations?.has(hw1.publicKey)).toBe(true)
    // Valid verdict -> attestedDevices populated.
    const ok = await verifyLog([e0], { verifyAttestation: async () => 'valid' })
    expect(ok.status).toBe('valid')
    if (ok.status !== 'valid') return
    expect(isDeviceAttested(ok.state, hw1.publicKey)).toBe(true)
    expect(hasGuardianHistory(ok.state)).toBe(false)

    // Fork at seq 1: prefix(1) must drop hw2 from attestedDevices.
    const att2: AttestationItem = {
      key: hw2.publicKey,
      format: 'ssh-sk-attest-v01',
      blobBase64: Buffer.from('attest-2').toString('base64'),
    }
    const e1a = await rotation(e0, 1, r1, [hw1, hw2], [r2], { suites: [SUITE_SK_ED25519], attestations: [att2] })
    const e1b = await rotation(e0, 1, r1, [hw1], [r2], { suites: [SUITE_SK_ED25519] })
    const a = await verifyLog([e0, e1a], { verifyAttestation: async () => 'valid' })
    const b = await verifyLog([e0, e1b], { verifyAttestation: async () => 'valid' })
    if (a.status !== 'valid' || b.status !== 'valid') throw new Error('setup')
    expect(isDeviceAttested(a.state, hw2.publicKey)).toBe(true)
    const trusted = new Map<string, LogState>([[ok.state.person, ok.state]])
    const merged = mergeLogs(trusted, [
      { state: a.state, source: 'a' },
      { state: b.state, source: 'b' },
    ])
    const kept = merged.logs.get(ok.state.person)!
    expect(kept.entries.length).toBe(1)
    expect(isDeviceAttested(kept, hw1.publicKey)).toBe(true)
    expect(isDeviceAttested(kept, hw2.publicKey)).toBe(false)
  })

  it('an owner counts under requireAttested only with an attested key', async () => {
    const hw = testKey('sk-ed25519')
    const r1 = testKey('sk-ed25519')
    const att: AttestationItem = {
      key: hw.publicKey,
      format: 'ssh-sk-attest-v01',
      blobBase64: Buffer.from('attest-ok').toString('base64'),
    }
    const e0NoAtt = await inception([hw], [r1], [SUITE_SK_ED25519])
    const e0WithAtt = await inception([hw], [r1], [SUITE_SK_ED25519], { attestations: [att] })
    const unattested = await verifyLog([e0NoAtt])
    const unrecognized = await verifyLog([e0WithAtt], { verifyAttestation: async () => 'unrecognized-root' })
    const attested = await verifyLog([e0WithAtt], { verifyAttestation: async () => 'valid' })
    if (unattested.status !== 'valid' || unrecognized.status !== 'valid' || attested.status !== 'valid')
      throw new Error('setup')

    const makeRelease = async (log: LogState) => {
      const content = { owners: [log.person], threshold: 1, requireAttested: true as const }
      const policy = { id: await policyId(content), ...content }
      const bytes = encodeRelease({
        v: 1,
        kind: 'release',
        project: 'demo',
        branch: 'main',
        commit: { algorithm: 'sha1', id: 'a'.repeat(40) },
        manifest: 'sha256:' + 'b'.repeat(64),
        previous: null,
        sequence: 0,
        policy: policy.id,
        signers: [{ person: log.person, keylog: log.head }],
      })
      const sig = hw.sign(bytes, 'xpscapes-release@1')
      return verifyRelease(bytes, [{ person: log.person, key: hw.publicKey, signature: sig }], {
        logs: new Map([[log.person, log]]),
        steps: firstSteps(policy),
      })
    }

    expect((await makeRelease(unattested.state)).status).toBe('invalid')
    expect((await makeRelease(unrecognized.state)).status).toBe('cannot-verify')
    expect((await makeRelease(attested.state)).status).toBe('verified')
  })

  it('allows MAX_POLICY_SUITES = 6 and enforces forbidGuardians one-way floor', () => {
    expect(MAX_POLICY_SUITES).toBe(6)
    const p = 'keylog1:' + 'a'.repeat(64)
    expect(policyProblem({ owners: [p], threshold: 1, requiredSuites: [SUITE_WEBAUTHN_SK_P256] })).toBeDefined()
    const sixSuites = [
      'sk-ecdsa-sha2-nistp256@openssh.com',
      'sk-ssh-ed25519@openssh.com',
      'ssh-ed25519',
      'ssh-mldsa44-ed25519',
      'xps-mldsa65-ed25519',
      'xps-slhdsa-shake-192s',
    ].toSorted(compareUtf8)
    expect(policyProblem({ owners: [p], threshold: 1, requiredSuites: sixSuites })).toBeUndefined()
    expect(
      policyStep({ owners: [p], threshold: 1 }, { owners: [p], threshold: 1, forbidGuardians: false }).status,
    ).toBe('invalid')
    expect(
      policyStep({ owners: [p], threshold: 1, forbidGuardians: false }, { owners: [p], threshold: 1 }).status,
    ).toBe('valid')
  })

  it('rejects a full key line where a bare suite ID is required', async () => {
    const dev = testKey()
    const next = testKey('sk-ed25519')
    const p = 'keylog1:' + 'a'.repeat(64)
    expect(policyProblem({ owners: [p], threshold: 1, requiredSuites: [dev.publicKey] })).toBeDefined()
    const badSuites = encodeEntry({
      v: KEYLOG_VERSION,
      kind: 'inception',
      seq: 0,
      previous: null,
      devices: [dev.publicKey],
      next: [await commitment(next.publicKey)],
      retain: [],
      suites: [dev.publicKey],
    })
    expect(await verifyLog([{ bytes: badSuites, signatures: [dev.sign(badSuites, KEYLOG_NAMESPACE)] }])).toEqual({
      status: 'invalid',
      at: 0,
      reason: `The suite ${dev.publicKey} is not known.`,
    })
    const badNextSuites = encodeEntry({
      v: KEYLOG_VERSION,
      kind: 'inception',
      seq: 0,
      previous: null,
      devices: [dev.publicKey],
      next: [await commitment(next.publicKey)],
      retain: [],
      suites: [SUITE_ED25519],
      nextRequiredSuites: [next.publicKey],
    })
    expect(await verifyLog([{ bytes: badNextSuites, signatures: [] }])).toEqual({
      status: 'invalid',
      at: 0,
      reason: FORM_ERROR,
    })
  })

  it('threads forbidGuardians=true and forbidGuardians=false through scopeApproval', async () => {
    const dev = testKey()
    const r1 = testKey('sk-ed25519')
    const r2 = testKey('sk-ed25519')
    const e0 = await inception([dev], [r1])
    const anchorId = 'stmt1:' + 'a'.repeat(64)
    const root = { project: 'root', branch: 'main', chain: 'policy1:' + 'c'.repeat(64) }
    const grant = {
      v: 1 as const,
      kind: 'scope-revoke' as const,
      root,
      rootVersion: 1,
      project: 'role/dev',
      branch: 'main',
      previous: 'stmt1:' + 'b'.repeat(64),
      validThrough: null,
    }
    const slot = await scopeSlot(grant)
    const e1 = await rotation(e0, 1, r1, [dev], [r2], { anchors: [{ id: anchorId, slot }] })
    const verified = await verifyLog([e0, e1])
    if (verified.status !== 'valid') throw new Error('setup')
    const tainted: LogState = { ...verified.state, everHadGuardians: true }
    const logs = new Map<string, LogState>([[tainted.person, tainted]])
    expect(await scopeApproval(anchorId, grant, [tainted.person], logs, true)).toEqual({ count: 0, missing: [] })
    expect(await scopeApproval(anchorId, grant, [tainted.person], logs, false)).toEqual({ count: 1, missing: [] })
  })
})
