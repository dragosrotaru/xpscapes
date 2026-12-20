import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { decodeCanonical } from '@xpscapes/protocol/canonical'
import { parse } from '../../lisp/_domain/parse.ts'
import {
  CAPABILITY_CONTRACT_ID_RE,
  CapabilityContractError,
  CapabilityRegistry,
  MissingCapabilityError,
  capabilityContractId,
  encodeCapabilityContract,
  parseCapabilityId,
  validateCapabilityContract,
  validateCapabilityInvocation,
  type CapabilityContract,
} from './capability-abi.ts'
import { BAND_OPTIONS } from './plugins.ts'

const SCAPE_CORE_ROOT = join(import.meta.dirname, '../../../..')
const CAPABILITIES_ROOT = join(SCAPE_CORE_ROOT, 'capabilities')

function collectJsonFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...collectJsonFiles(full))
    else if (entry.isFile() && entry.name.endsWith('.json')) out.push(full)
  }
  return out.toSorted()
}

describe('Declarative Capability ABI (xpscapes-capability@1)', () => {
  it('validates every JSON descriptor under capabilities/ and pins deterministic cap1: digests and vector hashes', async () => {
    const files = collectJsonFiles(CAPABILITIES_ROOT)
    expect(files.length).toBeGreaterThanOrEqual(2)

    const registry = new CapabilityRegistry()
    for (const file of files) {
      const rel = relative(CAPABILITIES_ROOT, file).replace(/\\/g, '/')
      const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
      const contract = validateCapabilityContract(raw)
      expect(`${contract.domain}/${contract.name}@${contract.major}.json`).toBe(rel)
      registry.register(contract)

      const bytesA = encodeCapabilityContract(contract)
      const bytesB = encodeCapabilityContract(contract)
      expect(bytesA).toEqual(bytesB)
      expect(decodeCanonical(bytesA).kind).toBe('list')

      const idA = await capabilityContractId(contract)
      const idB = await capabilityContractId(contract)
      expect(idA).toBe(idB)
      expect(idA).toMatch(CAPABILITY_CONTRACT_ID_RE)

      if (contract.conformance) {
        const vectorBytes = readFileSync(join(SCAPE_CORE_ROOT, contract.conformance.vectorPath))
        const actualSha256 = createHash('sha256').update(vectorBytes).digest('hex')
        expect(actualSha256).toBe(contract.conformance.vectorSha256)
      }
    }

    expect(registry.has('voice/rings@1')).toBe(true)
    expect(registry.has('layer/rings@1')).toBe(true)
    expect(registry.fallbackOf('voice/rings@1')).toEqual({ mode: 'silence' })
    expect(registry.fallbackOf('layer/rings@1')).toEqual({ mode: 'empty-rgba' })
    expect(registry.forProfile('audio-only').has('voice/rings@1')).toBe(true)
    expect(registry.forProfile('audio-only').has('layer/rings@1')).toBe(false)
    expect(registry.forProfile('full').has('layer/rings@1')).toBe(true)
    expect(registry.byHead('voice', 'rings')?.id).toBe('voice/rings@1')
    expect(registry.byHead('layer', 'rings', 1)?.id).toBe('layer/rings@1')
    expect(registry.list('voice').map((c) => c.id)).toContain('voice/rings@1')
  })

  it('verifies every syntax conformance vector in rings-v1.json against voice/rings@1 and layer/rings@1', () => {
    const voiceRings = validateCapabilityContract(
      JSON.parse(readFileSync(join(CAPABILITIES_ROOT, 'voice/rings@1.json'), 'utf8')),
    )
    const layerRings = validateCapabilityContract(
      JSON.parse(readFileSync(join(CAPABILITIES_ROOT, 'layer/rings@1.json'), 'utf8')),
    )
    const registry = new CapabilityRegistry([voiceRings, layerRings])
    const vectors = JSON.parse(
      readFileSync(join(SCAPE_CORE_ROOT, 'conformance/capabilities/rings-v1.json'), 'utf8'),
    ) as {
      syntax: { name: string; capability: string; source: string; valid: boolean; code?: string }[]
    }

    const bandOptionSet = new Set(BAND_OPTIONS)
    expect(vectors.syntax.length).toBeGreaterThanOrEqual(8)
    for (const item of vectors.syntax) {
      const contract = registry.get(item.capability)
      expect(contract, item.name).toBeDefined()
      const extra = contract!.domain === 'voice' ? bandOptionSet : new Set<string>()
      const result = validateCapabilityInvocation(contract!, parse(item.source), extra)
      expect(result.ok, item.name).toBe(item.valid)
      if (!item.valid && !result.ok) {
        expect(result.code, item.name).toBe(item.code)
      }
    }
  })

  it('parses strict <domain>/<name>@<major> capability identifiers', () => {
    expect(parseCapabilityId('voice/rings@1')).toEqual({
      id: 'voice/rings@1',
      domain: 'voice',
      name: 'rings',
      major: 1,
    })
    expect(parseCapabilityId('layer/hue@12')).toEqual({
      id: 'layer/hue@12',
      domain: 'layer',
      name: 'hue',
      major: 12,
    })
    for (const bad of ['rings', 'voice/rings@0', 'unknown/rings@1', 'voice/Rings@1', 'voice/rings@1.2', '']) {
      expect(parseCapabilityId(bad)).toBeUndefined()
    }
  })

  it('rejects malformed capability contracts with CapabilityContractError', () => {
    const base: CapabilityContract = {
      v: 1,
      id: 'layer/demo@1',
      domain: 'layer',
      name: 'demo',
      major: 1,
      profiles: ['full'],
      syntax: {
        head: 'demo',
        positional: [],
        named: [
          { key: 'alpha', kind: 'number', default: 0.5, min: 0, max: 1, step: 0.01 },
          { key: 'beta', kind: 'number', default: 1, min: 0, max: 2, step: 0.1 },
        ],
      },
      fallback: { mode: 'empty-rgba' },
    }
    expect(validateCapabilityContract(base)).toEqual(base)

    const cases: unknown[] = [
      null,
      { ...base, v: 2 },
      { ...base, id: 'layer/other@1' },
      { ...base, extraField: true },
      { ...base, profiles: [] },
      { ...base, profiles: ['full', 'full'] },
      // Unsorted syntax.named
      {
        ...base,
        syntax: { ...base.syntax, named: [base.syntax.named[1]!, base.syntax.named[0]!] },
      },
      // min >= max
      {
        ...base,
        syntax: { ...base.syntax, named: [{ key: 'alpha', kind: 'number', min: 1, max: 1 }] },
      },
      // step <= 0
      {
        ...base,
        syntax: { ...base.syntax, named: [{ key: 'alpha', kind: 'number', min: 0, max: 1, step: 0 }] },
      },
      // default outside bounds
      {
        ...base,
        syntax: { ...base.syntax, named: [{ key: 'alpha', kind: 'number', min: 0, max: 1, default: 2 }] },
      },
      // invalid key regex
      {
        ...base,
        syntax: { ...base.syntax, named: [{ key: 'BadKey', kind: 'number' }] },
      },
      // voice missing voice block
      {
        ...base,
        id: 'voice/demo@1',
        domain: 'voice',
      },
      // non-voice carrying voice block
      {
        ...base,
        voice: { base: 60, track: 'lyre', standardControls: ['tone'], polyphony: 'poly' },
      },
      // non-voice substitute on silence fallback
      {
        ...base,
        fallback: { mode: 'silence', substitute: 'layer/rings@1' },
      },
      // path traversal in conformance
      {
        ...base,
        conformance: { vectorPath: '../secret.json', vectorSha256: '0'.repeat(64) },
      },
      // duplicate registration
    ]

    for (const invalid of cases) {
      expect(() => validateCapabilityContract(invalid)).toThrow(CapabilityContractError)
    }

    const registry = new CapabilityRegistry([base])
    expect(() => registry.register(base)).toThrow(CapabilityContractError)
  })

  it('constructs structured MissingCapabilityError with missing list and optional profile', () => {
    const err = new MissingCapabilityError(['layer/rings@2', 'voice/future@1'], 'audio-only')
    expect(err).toBeInstanceOf(Error)
    expect(err).toBeInstanceOf(MissingCapabilityError)
    expect(err.name).toBe('MissingCapabilityError')
    expect(err.missing).toEqual(['layer/rings@2', 'voice/future@1'])
    expect(err.profile).toBe('audio-only')
    expect(err.message).toContain('layer/rings@2')
    expect(err.message).toContain('audio-only')
  })
})
