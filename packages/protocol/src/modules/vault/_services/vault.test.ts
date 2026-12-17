import { describe, expect, it } from 'vitest'
import {
  buildPrivateCasManifest,
  generateVaultKeyPair,
  openVaultObject,
  rewrapVaultEnvelope,
  sealVaultObject,
} from './vault.ts'

describe('Slice 3 hybrid PQ HNDL private vault & ciphertext-hash CAS (Test #9)', () => {
  it('seals and opens multi-chunk payloads with ML-KEM-1024 + X25519 and ML-KEM-768 + X25519, rejecting tamper and wrong keys', () => {
    const alice = generateVaultKeyPair('hybrid-mlkem1024-x25519@1')
    const bob = generateVaultKeyPair('hybrid-mlkem768-x25519@1')
    const eve = generateVaultKeyPair('hybrid-mlkem1024-x25519@1')

    // Multi-chunk payload (> 64 KiB) to test STREAM chunk boundaries & final-chunk AAD
    const plaintext = new Uint8Array(150_000)
    for (let i = 0; i < plaintext.length; i++) plaintext[i] = (i * 31 + 7) & 0xff

    const sealed = sealVaultObject(plaintext, [alice.publicKey, bob.publicKey])
    expect(sealed.ciphertextId).toMatch(/^cipher1:[0-9a-f]{64}$/)
    expect(sealed.envelopeId).toMatch(/^env1:[0-9a-f]{64}$/)

    expect(openVaultObject(sealed.ciphertextBlob, sealed.keyEnvelope, alice)).toEqual(plaintext)
    expect(openVaultObject(sealed.ciphertextBlob, sealed.keyEnvelope, bob)).toEqual(plaintext)
    expect(() => openVaultObject(sealed.ciphertextBlob, sealed.keyEnvelope, eve)).toThrow(/No matching recipient/)

    // 1-byte tamper in ciphertext fails hash + AEAD verification
    const tampered = sealed.ciphertextBlob.slice()
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0x01
    expect(() => openVaultObject(tampered, sealed.keyEnvelope, alice)).toThrow(/Ciphertext hash mismatch/)
  })

  it('rewraps key envelopes from ML-KEM-768 to ML-KEM-1024 and new recipients WITHOUT changing ciphertext ID', () => {
    const aliceOld = generateVaultKeyPair('hybrid-mlkem768-x25519@1')
    const aliceNew = generateVaultKeyPair('hybrid-mlkem1024-x25519@1')
    const peyton = generateVaultKeyPair('hybrid-mlkem1024-x25519@1')
    const secretNote = new TextEncoder().encode('private draft: aurora chord sketch')

    const sealed = sealVaultObject(secretNote, [aliceOld.publicKey])
    const rewrapped = rewrapVaultEnvelope(sealed.keyEnvelope, aliceOld, [aliceNew.publicKey, peyton.publicKey])

    expect(rewrapped.ciphertextId).toBe(sealed.ciphertextId)
    expect(rewrapped.envelopeId).not.toBe(sealed.envelopeId)
    // Old recipient can no longer open via rewrapped envelope; new recipients open exact untouched ciphertext blob!
    expect(() => openVaultObject(sealed.ciphertextBlob, rewrapped.keyEnvelope, aliceOld)).toThrow()
    expect(openVaultObject(sealed.ciphertextBlob, rewrapped.keyEnvelope, aliceNew)).toEqual(secretNote)
    expect(openVaultObject(sealed.ciphertextBlob, rewrapped.keyEnvelope, peyton)).toEqual(secretNote)
  })

  it('builds ciphertext-hash-only private manifests with zero plaintext leakage', () => {
    const alice = generateVaultKeyPair('hybrid-mlkem1024-x25519@1')
    const secretText = 'SUPER_PRIVATE_JOURNAL_ENTRY_DO_NOT_LEAK'
    const sealed = sealVaultObject(new TextEncoder().encode(secretText), [alice.publicKey])
    const manifestBytes = buildPrivateCasManifest([
      {
        scope: 'journal:personal',
        ciphertextId: sealed.ciphertextId,
        envelopeId: sealed.envelopeId,
        cipherBytes: sealed.ciphertextBlob.length,
      },
    ])
    const manifestAscii = new TextDecoder('latin1').decode(manifestBytes)
    expect(manifestAscii).toContain(sealed.ciphertextId)
    expect(manifestAscii).toContain(sealed.envelopeId)
    expect(manifestAscii).not.toContain(secretText)
  })
})
