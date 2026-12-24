import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { MAX_ATTESTATION_CERT_BYTES, decodeSkAttestation, verifyCertificateChain } from './attestation.ts'
import { VENDOR_ATTESTATION_ROOT_METADATA, VENDOR_ATTESTATION_ROOTS } from './attestation-roots.ts'
import { OID_ECDSA_WITH_SHA512, OID_SECP521R1, UnsupportedAlgorithmError, parseX509Certificate } from './der.ts'

function fromBase64(value: string): Uint8Array {
  const binary = atob(value)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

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
    expect(VENDOR_ATTESTATION_ROOTS).toHaveLength(10)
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

    // Excluded SoloKeys X.509 v1 root (deferred until RFC 5280 v1 trust-anchor handling is agreed in TS + Rust)
    expect(fingerprints.has('215f6d7bfc47c8bfabaec0a21c9954aa3b3e4912b0c128d12c56d41841891ee9')).toBe(false)

    // Excluded Feitian 2025 P-521 roots (secp521r1 / ecdsa-with-SHA512)
    expect(fingerprints.has('1d0e48061d16ad771c76a4a2a4d856a497aa71578e1e9b3a309d1c0d6f68f7ba')).toBe(false)
    expect(fingerprints.has('3b0e51e8199d3d4a598860967e68315e1f3c3f4d1cc78a0f993d5a0dc2c39dc0')).toBe(false)
  })

  it('reports unsupported EC curves and signature algorithms (Feitian 2025 P-521) as cannot-verify, never invalid', async () => {
    // Real Feitian 2025 FIDO Root CA (P-521 / secp521r1, ecdsa-with-SHA512)
    // sha256: 1d0e48061d16ad771c76a4a2a4d856a497aa71578e1e9b3a309d1c0d6f68f7ba
    const feitianP521Der = fromBase64(
      'MIICXzCCAcGgAwIBAgIQZlrgX7hufvlliU/zGXhixDAKBggqhkjOPQQDBDBLMQswCQYDVQQGEwJV' +
        'UzEdMBsGA1UECgwURmVpdGlhbiBUZWNobm9sb2dpZXMxHTAbBgNVBAMMFEZFSVRJQU4gRklETyBS' +
        'b290IENBMCAXDTI1MDEwMTAwMDAwMFoYDzIxMjQxMjMxMjM1OTU5WjBLMQswCQYDVQQGEwJVUzEd' +
        'MBsGA1UECgwURmVpdGlhbiBUZWNobm9sb2dpZXMxHTAbBgNVBAMMFEZFSVRJQU4gRklETyBSb290' +
        'IENBMIGbMBAGByqGSM49AgEGBSuBBAAjA4GGAAQAM3K4RlbgKxBsfCjGUQtSK61JCaoM+ZlXBa8S' +
        'xOHwAIqbHa1+i7Eo23RGxrfBx8eUBDeEwSLY6yNhMsYMcnhzX8ABea2GAy5Ayd/0o0yTXt4NKOgR' +
        'VktuW7fbAKpOobAerDk7rNOFj5KIafcXym4xAfDpXEPILiqXFpyyRrRMk/MDayOjQjBAMB0GA1Ud' +
        'DgQWBBSTvGa4M5EerC5XgdIx1gst0nnezzAPBgNVHRMBAf8EBTADAQH/MA4GA1UdDwEB/wQEAwIB' +
        'BjAKBggqhkjOPQQDBAOBiwAwgYcCQgFeRCXIxI4lhsJs76K+ZVFWh3bTmcrYE4y36Xda89LG1Wjc' +
        'xmKv1AQuqFN3PQloxRjfxfhFOqLkq5kGwHR2Sasc8AJBSeUNSjsGUtOObL6E9l1Zf9wk7RSWxHtl' +
        'sH0GjSrF0Cb2GWI02VKLWWPweXZSInZpwlNzrCBENpcDm14/OyUPWUg=',
    )

    expect(() => parseX509Certificate(feitianP521Der)).toThrow(UnsupportedAlgorithmError)
    const chainResult = await verifyCertificateChain(feitianP521Der, [], VENDOR_ATTESTATION_ROOTS)
    expect(chainResult.status).toBe('cannot-verify')
    if (chainResult.status === 'cannot-verify') {
      expect(chainResult.algorithm).toBe(OID_ECDSA_WITH_SHA512)
    }

    // Also verify passing a P-521 certificate as a pinned root yields cannot-verify instead of invalid
    // (use a real non-self-issued leaf cert from the conformance vectors so chain checks reach pinned root parsing)
    const vectorFile = JSON.parse(
      readFileSync(join(import.meta.dirname, '../../../../test-vectors/attestation-v1.json'), 'utf8'),
    ) as { readonly cases: readonly { readonly name: string; readonly item: { readonly blobBase64: string } }[] }
    const directCase = vectorFile.cases.find((c) => c.name === 'valid_packed_sk_ed25519_direct_root_inception')!
    const validLeafDer = decodeSkAttestation(fromBase64(directCase.item.blobBase64)).attestationCert
    const rootResult = await verifyCertificateChain(
      validLeafDer,
      [],
      [{ name: 'Feitian P-521 Root', der: feitianP521Der }],
    )
    expect(rootResult.status).toBe('cannot-verify')
    if (rootResult.status === 'cannot-verify') {
      expect(rootResult.algorithm).toBe(OID_ECDSA_WITH_SHA512)
    }

    // Patch both outer and TBS sigAlg from ecdsa-with-SHA512 (last byte 0x04) to ecdsa-with-SHA256 (0x02)
    // so parseX509Certificate reaches SPKI curve validation and specifically throws for secp521r1.
    const patchedForCurve = new Uint8Array(feitianP521Der)
    const sha512Oid = [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x04]
    let replaced = 0
    for (let i = 0; i <= patchedForCurve.length - sha512Oid.length; i++) {
      let match = true
      for (let j = 0; j < sha512Oid.length; j++) {
        if (patchedForCurve[i + j] !== sha512Oid[j]) {
          match = false
          break
        }
      }
      if (match) {
        patchedForCurve[i + sha512Oid.length - 1] = 0x02
        replaced++
      }
    }
    expect(replaced).toBe(2)

    let thrown: unknown
    try {
      parseX509Certificate(patchedForCurve)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(UnsupportedAlgorithmError)
    expect((thrown as UnsupportedAlgorithmError).algorithm).toBe(OID_SECP521R1)

    const curveResult = await verifyCertificateChain(patchedForCurve, [], VENDOR_ATTESTATION_ROOTS)
    expect(curveResult.status).toBe('cannot-verify')
    if (curveResult.status === 'cannot-verify') {
      expect(curveResult.algorithm).toBe(OID_SECP521R1)
    }
  })
})
