import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { KEY_TYPES } from './sshsig.ts'
import {
  ACTIVE_SUITE_IDS,
  ATTESTATION_CHALLENGE_PREFIX,
  ATTESTATION_INCEPTION_LABEL,
  RESERVED_SUITE_IDS,
  SUITE_ED25519,
  SUITE_IDS,
  SUITE_MLDSA44_ED25519,
  SUITE_REGISTRY,
  SUITE_SK_ED25519,
  SUITE_SK_P256,
  SUITE_WEBAUTHN_SK_P256,
  SUITE_XPS_MLDSA65_ED25519,
  SUITE_XPS_SLHDSA_SHAKE_192S,
  attestationChallenge,
  attestationChallengeBytes,
  hasHardwareSuite,
  hasPostQuantumSuite,
  headHasHardwareDevice,
  isHardwareSuite,
  isLatticeIndependentPq,
  isPasskeySuite,
  isPostQuantumSuite,
  meetsHumanCustody,
  suiteInfo,
  suiteStrength,
  suiteTypeOf,
  type SuiteId,
  type SuiteInfo,
  type SuiteStrength,
} from './suites.ts'

type ParseCase = {
  name: string
  input: string
  suite: SuiteId | null
  isHardware: boolean
  isPasskey: boolean
  isPostQuantum: boolean
  isLatticeIndependentPq: boolean
}

type StrengthCase = {
  name: string
  input: string
  attested: boolean | null
  expected: SuiteStrength | null
}

type CustodyCase = {
  name: string
  devices: string[]
  keyOrSuite: string
  headHasHardwareDevice: boolean
  hasHardwareSuite: boolean
  hasPostQuantumSuite: boolean
  meetsHumanCustody: boolean
}

type AttestationChallengeCase =
  | { name: string; previousEntryId: string | null; valid: true; inputHex: string; sha256Hex: string }
  | { name: string; previousEntryId: string; valid: false }

type SuitesVectorFile = {
  version: number
  suites: SuiteInfo[]
  parseCases: ParseCase[]
  strengthCases: StrengthCase[]
  custodyCases: CustodyCase[]
  attestationChallengeCases: AttestationChallengeCase[]
}

const vectors = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../../../test-vectors/suites-v1.json'), 'utf8'),
) as SuitesVectorFile

const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')

describe('centralized suite registry', () => {
  it('freezes the registry, every entry, and every suite list', () => {
    expect(Object.isFrozen(SUITE_REGISTRY)).toBe(true)
    expect(Object.isFrozen(SUITE_IDS)).toBe(true)
    expect(Object.isFrozen(ACTIVE_SUITE_IDS)).toBe(true)
    expect(Object.isFrozen(RESERVED_SUITE_IDS)).toBe(true)
    expect(SUITE_IDS).toHaveLength(7)
    expect(ACTIVE_SUITE_IDS).toHaveLength(4)
    expect(RESERVED_SUITE_IDS).toHaveLength(3)
    for (const id of SUITE_IDS) {
      expect(Object.isFrozen(SUITE_REGISTRY[id])).toBe(true)
      expect(SUITE_REGISTRY[id].id).toBe(id)
    }
  })

  it('keeps active suites in exact agreement with sshsig.ts KEY_TYPES and excludes reserved suites', () => {
    expect([...ACTIVE_SUITE_IDS].toSorted()).toEqual([...KEY_TYPES].toSorted())
    for (const id of ACTIVE_SUITE_IDS) {
      expect(SUITE_REGISTRY[id].status).toBe('active')
    }
    for (const id of RESERVED_SUITE_IDS) {
      expect(SUITE_REGISTRY[id].status).toBe('reserved')
      expect((KEY_TYPES as readonly string[]).includes(id)).toBe(false)
    }
  })

  it('holds internal invariants across all registered suites', () => {
    for (const info of Object.values(SUITE_REGISTRY)) {
      expect(info.isHardware).toBe(info.custodyTier >= 2)
      expect(info.isPasskey).toBe(info.custodyTier === 1)
      expect(info.isCoSignPq).toBe(info.pqLevel > 0)
      if (info.attestedCapable) expect(info.isHardware).toBe(true)
      if (info.latticeIndependent) expect(info.pqLevel).toBeGreaterThan(0)
      if (info.isPasskey) {
        expect(info.isHardware).toBe(false)
        expect(info.attestedCapable).toBe(false)
        expect(info.allowsRecovery).toBe(false)
        expect(info.allowsRootOrRoleScope).toBe(false)
        expect(info.allowsPolicyRotation).toBe(false)
        expect(info.allowsAnchors).toBe(false)
        expect(info.allowsAgent).toBe(false)
      }
    }
  })

  it('matches every suite entry in test-vectors/suites-v1.json', () => {
    expect(vectors.version).toBe(1)
    expect(vectors.suites.map((s) => s.id)).toEqual([...SUITE_IDS])
    for (const expected of vectors.suites) {
      expect(SUITE_REGISTRY[expected.id]).toEqual(expected)
      expect(suiteInfo(expected.id)).toBe(SUITE_REGISTRY[expected.id])
    }
  })

  it('matches every parseCase in test-vectors/suites-v1.json', () => {
    expect(vectors.parseCases.length).toBeGreaterThanOrEqual(40)
    for (const c of vectors.parseCases) {
      expect([c.name, suiteTypeOf(c.input) ?? null]).toEqual([c.name, c.suite])
      expect([c.name, suiteInfo(c.input)?.id ?? null]).toEqual([c.name, c.suite])
      expect([c.name, isHardwareSuite(c.input)]).toEqual([c.name, c.isHardware])
      expect([c.name, isPasskeySuite(c.input)]).toEqual([c.name, c.isPasskey])
      expect([c.name, isPostQuantumSuite(c.input)]).toEqual([c.name, c.isPostQuantum])
      expect([c.name, isLatticeIndependentPq(c.input)]).toEqual([c.name, c.isLatticeIndependentPq])
    }
  })

  it('rejects non-string inputs safely without throwing', () => {
    for (const bad of [undefined, null, 0, 42, {}, [], Symbol('x')] as unknown as string[]) {
      expect(suiteTypeOf(bad)).toBeUndefined()
      expect(suiteInfo(bad)).toBeUndefined()
      expect(suiteStrength(bad)).toBeUndefined()
      expect(suiteStrength(bad, { attested: true })).toBeUndefined()
      expect(isHardwareSuite(bad)).toBe(false)
      expect(isPasskeySuite(bad)).toBe(false)
      expect(isPostQuantumSuite(bad)).toBe(false)
      expect(isLatticeIndependentPq(bad)).toBe(false)
      expect(meetsHumanCustody({ devices: [] }, bad)).toBe(false)
    }
  })

  it('matches every strengthCase in test-vectors/suites-v1.json and never upgrades non-hardware suites', () => {
    expect(vectors.strengthCases.length).toBeGreaterThanOrEqual(23)
    for (const c of vectors.strengthCases) {
      const actual = c.attested === null ? suiteStrength(c.input) : suiteStrength(c.input, { attested: c.attested })
      expect([c.name, actual ?? null]).toEqual([c.name, c.expected])
      if (actual !== undefined) expect(Object.isFrozen(actual)).toBe(true)
    }
    expect(suiteStrength(SUITE_SK_P256, { attested: true })?.custodyTier).toBe(3)
    expect(suiteStrength(SUITE_SK_ED25519, { attested: true })?.custodyTier).toBe(3)
    expect(suiteStrength(SUITE_WEBAUTHN_SK_P256, { attested: true })?.custodyTier).toBe(1)
    expect(suiteStrength(SUITE_ED25519, { attested: true })?.custodyTier).toBe(0)
    expect(suiteStrength(SUITE_MLDSA44_ED25519, { attested: true })?.custodyTier).toBe(0)
    expect(suiteStrength(SUITE_XPS_MLDSA65_ED25519, { attested: true })?.custodyTier).toBe(0)
    expect(suiteStrength(SUITE_XPS_SLHDSA_SHAKE_192S, { attested: true })?.custodyTier).toBe(0)
  })

  it('matches every custodyCase in test-vectors/suites-v1.json', () => {
    expect(vectors.custodyCases.length).toBeGreaterThanOrEqual(16)
    for (const c of vectors.custodyCases) {
      const entry = { devices: c.devices }
      expect([c.name, headHasHardwareDevice(entry)]).toEqual([c.name, c.headHasHardwareDevice])
      expect([c.name, hasHardwareSuite(c.devices)]).toEqual([c.name, c.hasHardwareSuite])
      expect([c.name, hasPostQuantumSuite(c.devices)]).toEqual([c.name, c.hasPostQuantumSuite])
      expect([c.name, meetsHumanCustody(entry, c.keyOrSuite)]).toEqual([c.name, c.meetsHumanCustody])
    }
  })

  it('matches every attestationChallengeCase in test-vectors/suites-v1.json', async () => {
    expect(ATTESTATION_CHALLENGE_PREFIX).toBe('xpscapes-attest-v1')
    expect(ATTESTATION_INCEPTION_LABEL).toBe('inception')
    expect(vectors.attestationChallengeCases.length).toBeGreaterThanOrEqual(14)
    for (const c of vectors.attestationChallengeCases) {
      if (c.valid) {
        const preimage = attestationChallengeBytes(c.previousEntryId)
        expect([c.name, toHex(preimage)]).toEqual([c.name, c.inputHex])
        const digest = await attestationChallenge(c.previousEntryId)
        expect(digest.length).toBe(32)
        expect([c.name, toHex(digest)]).toEqual([c.name, c.sha256Hex])
      } else {
        expect(() => attestationChallengeBytes(c.previousEntryId), c.name).toThrow()
        await expect(attestationChallenge(c.previousEntryId), c.name).rejects.toThrow()
      }
    }
    expect(() => attestationChallengeBytes(undefined as unknown as string)).toThrow()
  })
})
