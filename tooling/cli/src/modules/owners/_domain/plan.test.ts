import { describe, expect, it } from 'vitest'
import {
  SUITE_ED25519,
  SUITE_MLDSA44_ED25519,
  SUITE_SK_ED25519,
  SUITE_SK_P256,
  SUITE_XPS_MLDSA65_ED25519,
  SUITE_XPS_SLHDSA_SHAKE_192S,
} from '../../../deps.ts'
import { fitting, joinSize } from './plan.ts'

function expectedJoinSize(line: string, signatureBytes: number): number {
  const space = line.indexOf(' ')
  const type = line.slice(0, space)
  const keyBlobBytes = Math.floor(((line.length - space - 1) * 3) / 4)
  const blob = keyBlobBytes + signatureBytes + 2 * type.length + 128
  const base64 = Math.ceil(blob / 3) * 4
  const armor = base64 + Math.ceil(base64 / 70) + 64
  return 2 * 80 + line.length + armor + 64
}

const dummyLine = (type: string, blobBytes: number) => `${type} ${Buffer.alloc(blobBytes, 1).toString('base64')}`

describe('owners plan joinSize bounds', () => {
  it('computes exact bounds for classical, ML-DSA-44, ML-DSA-65, and SLH-DSA-192s suites', () => {
    const ed = dummyLine(SUITE_ED25519, 51)
    const skEd = dummyLine(SUITE_SK_ED25519, 80)
    const skP256 = dummyLine(SUITE_SK_P256, 128)
    const mldsa44 = dummyLine(SUITE_MLDSA44_ED25519, 1312 + 32 + 27)
    const mldsa65 = dummyLine(SUITE_XPS_MLDSA65_ED25519, 1952 + 32 + 27)
    const slh192s = dummyLine(SUITE_XPS_SLHDSA_SHAKE_192S, 48 + 30)

    expect(joinSize([ed])).toBe(expectedJoinSize(ed, 160))
    expect(joinSize([skEd])).toBe(expectedJoinSize(skEd, 160))
    expect(joinSize([skP256])).toBe(expectedJoinSize(skP256, 160))
    expect(joinSize([mldsa44])).toBe(expectedJoinSize(mldsa44, 2420 + 64 + 64))
    expect(joinSize([mldsa65])).toBe(expectedJoinSize(mldsa65, 3309 + 64 + 64))
    expect(joinSize([slh192s])).toBe(expectedJoinSize(slh192s, 16224 + 64))

    expect(joinSize([skEd])).toBeLessThan(joinSize([mldsa44]))
    expect(joinSize([mldsa44])).toBeLessThan(joinSize([mldsa65]))
    expect(joinSize([mldsa65])).toBeLessThan(joinSize([slh192s]))
  })

  it('uses the default classical bound for unknown suites even when their name contains mldsa', () => {
    const legacy = dummyLine('ssh-mldsa44-ed25519@openssh.com', 1370)
    const fake = dummyLine('custom-mldsa-suite', 100)
    expect(joinSize([legacy])).toBe(expectedJoinSize(legacy, 160))
    expect(joinSize([fake])).toBe(expectedJoinSize(fake, 160))
  })

  it('sums multi-suite joins and computes owner counts that fit a 64 KiB rotation limit', () => {
    const skEd = dummyLine(SUITE_SK_ED25519, 80)
    const slh192s = dummyLine(SUITE_XPS_SLHDSA_SHAKE_192S, 78)
    const pair = joinSize([skEd, slh192s])
    expect(pair).toBe(joinSize([skEd]) + joinSize([slh192s]))
    // Two SLH-DSA-192s multi-suite owners (~22.8 KiB each) fit in 64 KiB, three exceed it.
    expect(fitting(1024, [pair, pair, pair], 64 * 1024)).toBe(2)
  })
})
