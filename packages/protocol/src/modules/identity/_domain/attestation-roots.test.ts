import { describe, expect, it } from 'vitest'

import { MAX_ATTESTATION_CERT_BYTES } from './attestation.ts'
import { VENDOR_ATTESTATION_ROOT_METADATA, VENDOR_ATTESTATION_ROOTS } from './attestation-roots.ts'
import { parseX509Certificate } from './der.ts'

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>))
  let hex = ''
  for (const byte of digest) {
    hex += byte.toString(16).padStart(2, '0')
  }
  return hex
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

describe('pinned vendor hardware attestation roots (attestation-roots.ts)', () => {
  it('freezes the pinned root arrays and aligns metadata 1:1 with DER entries', () => {
    expect(Object.isFrozen(VENDOR_ATTESTATION_ROOTS)).toBe(true)
    expect(Object.isFrozen(VENDOR_ATTESTATION_ROOT_METADATA)).toBe(true)
    expect(VENDOR_ATTESTATION_ROOTS).toHaveLength(11)
    expect(VENDOR_ATTESTATION_ROOT_METADATA).toHaveLength(VENDOR_ATTESTATION_ROOTS.length)

    for (let i = 0; i < VENDOR_ATTESTATION_ROOTS.length; i++) {
      const root = VENDOR_ATTESTATION_ROOTS[i]!
      const meta = VENDOR_ATTESTATION_ROOT_METADATA[i]!
      expect(Object.isFrozen(root)).toBe(true)
      expect(Object.isFrozen(meta)).toBe(true)
      expect(root.name).toBe(meta.name)
      expect(root.name.length).toBeGreaterThan(0)
      expect(root.der.length).toBeGreaterThan(0)
      expect(root.der.length).toBeLessThanOrEqual(MAX_ATTESTATION_CERT_BYTES)
      expect(meta.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(meta.notBefore.length).toBeGreaterThan(0)
      expect(meta.notAfter.length).toBeGreaterThan(0)
    }
  })

  it('parses every pinned root cleanly with parseX509Certificate, verifies self-signedness, and checks SHA-256 uniqueness', async () => {
    const seenFingerprints = new Set<string>()
    const seenNames = new Set<string>()

    for (let i = 0; i < VENDOR_ATTESTATION_ROOTS.length; i++) {
      const root = VENDOR_ATTESTATION_ROOTS[i]!
      const meta = VENDOR_ATTESTATION_ROOT_METADATA[i]!

      const actualSha256 = await sha256Hex(root.der)
      expect(actualSha256, `SHA-256 mismatch for ${root.name}`).toBe(meta.sha256)
      expect(seenFingerprints.has(actualSha256), `Duplicate SHA-256 fingerprint: ${actualSha256}`).toBe(false)
      expect(seenNames.has(root.name), `Duplicate root name: ${root.name}`).toBe(false)
      seenFingerprints.add(actualSha256)
      seenNames.add(root.name)

      const parsed = parseX509Certificate(root.der)
      expect(sameBytes(parsed.issuerDer, parsed.subjectDer), `Root is not self-issued: ${root.name}`).toBe(true)

      if (parsed.version === 2) {
        expect(parsed.basicConstraints?.ca, `v3 root missing BasicConstraints CA=true: ${root.name}`).toBe(true)
        expect(parsed.keyUsage?.keyCertSign, `v3 root missing KeyUsage keyCertSign: ${root.name}`).toBe(true)
      }
    }
  })

  it('includes the three active Yubico FIDO/U2F roots and excludes PIV, OpenPGP, expired previews, and Nitrokey intermediate', () => {
    const fingerprints = new Set(VENDOR_ATTESTATION_ROOT_METADATA.map((m) => m.sha256))

    // Active Yubico FIDO/U2F roots
    expect(fingerprints.has('0fa1386f80eb8713263ae5c1d84deb455bdf08aea50ab05503cefee82b092d42')).toBe(true)
    expect(fingerprints.has('35f1a54b353bfb711e6d42adbeb76c0e9dead095018e6a94783ba2192fd6faad')).toBe(true)
    expect(fingerprints.has('62760c6a6ef91679f454c8902b80fd009825b3f25da90f1fbace2ec6586cd5a8')).toBe(true)

    // Excluded Yubico PIV, OpenPGP, expired preview CAs
    expect(fingerprints.has('63ece914e54dd87915f34033c85af4c0696ba1512f8add66ced738331207b546')).toBe(false)
    expect(fingerprints.has('6937cfa21c2189a7b219c71db39ef7112ee24b8801b1521d8296d087f2eee615')).toBe(false)
    expect(fingerprints.has('5d8b90f1d77433e3c2bf3afcfa923c984eed626b727df06d4d17e06b1eac17b7')).toBe(false)
    expect(fingerprints.has('e77ac5884512d5ac7860d5853a367021fc1dac8faeca918715d675f7abf571d9')).toBe(false)

    // Excluded Nitrokey non-self-signed intermediate (CN=FIDO CA 4)
    expect(fingerprints.has('a7b409e665fd918d5c79cbe707ed56eedd387cbb8d14110cc479be25462cab01')).toBe(false)
  })
})
