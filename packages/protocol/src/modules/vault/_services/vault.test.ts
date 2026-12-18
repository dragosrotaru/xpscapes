import { describe, expect, it } from 'vitest'
import {
  buildPrivateCasManifest,
  generateVaultKeyPair,
  openVaultObject,
  rewrapVaultEnvelope,
  sealVaultObject,
} from './vault.ts'
import {
  cInt,
  cKw,
  cList,
  cStr,
  decodeCanonical,
  encodeCanonical,
  type CanonicalValue,
} from '../../canonical/_domain/canonical.ts'

/** Changes the fields of a record (`(tag (:key value) ...)`) and keeps the canonical order of the keys. */
function edit(record: CanonicalValue, change: (fields: Map<string, CanonicalValue>) => void): CanonicalValue {
  if (record.kind !== 'list') throw new Error('not a record')
  const [tag, ...pairs] = record.items
  const fields = new Map<string, CanonicalValue>()
  for (const pair of pairs) {
    if (pair.kind !== 'list' || pair.items[0]?.kind !== 'kw') throw new Error('not a field')
    fields.set(pair.items[0].value, pair.items[1]!)
  }
  change(fields)
  const keys = [...fields.keys()].toSorted()
  return cList([tag!, ...keys.map((key) => cList([cKw(key), fields.get(key)!]))])
}

describe('hybrid PQ HNDL private vault & ciphertext-hash CAS', () => {
  it('seals and opens multi-chunk payloads with ML-KEM-1024 + X25519 for two recipients, rejecting tamper and wrong keys', () => {
    const alice = generateVaultKeyPair()
    const bob = generateVaultKeyPair()
    const eve = generateVaultKeyPair()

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

  it('rewraps key envelopes to new recipients WITHOUT changing ciphertext ID', () => {
    const aliceOld = generateVaultKeyPair()
    const aliceNew = generateVaultKeyPair()
    const peyton = generateVaultKeyPair()
    const secretNote = new TextEncoder().encode('private draft: aurora chord sketch')

    const sealed = sealVaultObject(secretNote, [aliceOld.publicKey])
    const rewrapped = rewrapVaultEnvelope(sealed.keyEnvelope, aliceOld, [aliceNew.publicKey, peyton.publicKey])

    expect(rewrapped.ciphertextId).toBe(sealed.ciphertextId)
    expect(rewrapped.envelopeId).not.toBe(sealed.envelopeId)
    // The first recipient cannot open the rewrapped envelope; the new recipients open the untouched ciphertext blob.
    expect(() => openVaultObject(sealed.ciphertextBlob, rewrapped.keyEnvelope, aliceOld)).toThrow()
    expect(openVaultObject(sealed.ciphertextBlob, rewrapped.keyEnvelope, aliceNew)).toEqual(secretNote)
    expect(openVaultObject(sealed.ciphertextBlob, rewrapped.keyEnvelope, peyton)).toEqual(secretNote)
  })

  it('refuses an envelope or a stanza with a missing, extra or malformed field', () => {
    const alice = generateVaultKeyPair()
    const bob = generateVaultKeyPair()
    const sealed = sealVaultObject(new TextEncoder().encode('note'), [alice.publicKey, bob.publicKey])
    const envelope = decodeCanonical(sealed.keyEnvelope)
    const open = (changed: CanonicalValue) => openVaultObject(sealed.ciphertextBlob, encodeCanonical(changed), alice)
    const stanzas = (change: (fields: Map<string, CanonicalValue>) => void) =>
      edit(envelope, (fields) => {
        const list = fields.get('stanzas')!
        if (list.kind !== 'list') throw new Error('not a list')
        fields.set('stanzas', cList(list.items.map((stanza) => edit(stanza, change))))
      })

    expect(open(envelope)).toEqual(new TextEncoder().encode('note'))
    expect(() => open(edit(envelope, (f) => f.set('version', cInt(1n))))).toThrow(/Malformed vault key envelope/)
    expect(() => open(edit(envelope, (f) => f.delete('commitment')))).toThrow(/Malformed vault key envelope/)
    expect(() => open(stanzas((f) => f.set('note', cStr('x'))))).toThrow(/Malformed vault key stanza/)
    expect(() => open(stanzas((f) => f.set('wrapNonce', cStr('x'))))).toThrow(/Malformed vault key stanza/)
    expect(() => open(stanzas((f) => f.set('suite', cStr('hybrid-mlkem768-x25519@1'))))).toThrow(
      /Malformed vault key stanza/,
    )
  })

  it('builds ciphertext-hash-only private manifests with zero plaintext leakage', () => {
    const alice = generateVaultKeyPair()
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
