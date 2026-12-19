import { deflateRawSync } from 'node:zlib'
import { NAMESPACES } from '@xpscapes/protocol/people/records'
import { encodeRecord } from '@xpscapes/protocol/record'
import { signatureBlob, signatureForm } from '@xpscapes/protocol/sshsig'
import { testKey } from '@xpscapes/protocol/testing'
import { describe, expect, it } from 'vitest'
import {
  encodeBase32NoPad,
  encodeReceiptUri,
  parseReceiptUri,
  RECEIPT_URI_PREFIX,
} from './modules/contacts/_domain/meet-uri.ts'

describe('meet-uri compact receipts one-form signature door', () => {
  const signer = testKey('ed25519')
  const head = 'keylog1:' + 'ab'.repeat(32)
  const recordBytes = encodeRecord({
    v: 1,
    kind: 'met',
    who: 'keylog1:' + 'cd'.repeat(32),
    at: '2026-12-19T00:00:00Z',
  })
  const bytesBase64 = Buffer.from(recordBytes).toString('base64')
  const canonicalSig = signer.sign(recordBytes, NAMESPACES.met)

  it('round-trips a canonical one-form receipt signature through compact QR encoding cleanly', () => {
    expect(signatureForm(canonicalSig)).toBe(true)
    const uri = encodeReceiptUri({
      kind: 'met',
      bytesBase64,
      signer: { key: signer.publicKey, keylog: head, signature: canonicalSig },
    })
    const parsed = parseReceiptUri(uri)
    expect(parsed.signer.signature).toBe(canonicalSig)
    expect(signatureForm(parsed.signer.signature)).toBe(true)
  })

  it('refuses non-canonical SSHSIG armor spellings (CRLF, unwrapped line, extra trailing text) on encodeReceiptUri', () => {
    const crlf = canonicalSig.replace(/\n/g, '\r\n')
    const singleLine =
      '-----BEGIN SSH SIGNATURE-----\n' +
      canonicalSig.split('\n').slice(1, -2).join('') +
      '\n-----END SSH SIGNATURE-----\n'
    const noFinalLf = canonicalSig.slice(0, -1)
    const withPrefix = 'prefix\n' + canonicalSig

    for (const bad of [crlf, singleLine, noFinalLf, withPrefix]) {
      expect(signatureForm(bad)).toBe(false)
      expect(() =>
        encodeReceiptUri({
          kind: 'met',
          bytesBase64,
          signer: { key: signer.publicKey, keylog: head, signature: bad },
        }),
      ).toThrow(/canonical ssh-keygen/i)
    }
  })

  it('refuses a compressed receipt URI whose embedded raw SSHSIG blob violates one-form rules (Ed25519 S >= L)', () => {
    const rawBlob = Buffer.from(signatureBlob(canonicalSig)!)
    // Last 32 bytes of an Ed25519 SSHSIG blob are the little-endian scalar S; setting all 0xff forces S >= L.
    const badBlob = Buffer.from(rawBlob)
    badBlob.fill(0xff, badBlob.length - 32)

    const headBytes = Buffer.from('ab'.repeat(32), 'hex')
    const compact = Buffer.alloc(1 + 32 + 2 + recordBytes.byteLength + badBlob.byteLength)
    compact[0] = 0x02 // met
    headBytes.copy(compact, 1)
    compact.writeUInt16BE(recordBytes.byteLength, 33)
    Buffer.from(recordBytes).copy(compact, 35)
    badBlob.copy(compact, 35 + recordBytes.byteLength)

    const craftedUri = `${RECEIPT_URI_PREFIX}${encodeBase32NoPad(deflateRawSync(compact, { level: 9 }))}`
    expect(() => parseReceiptUri(craftedUri)).toThrow(/canonical ssh-keygen/i)
  })
})
