import { describe, expect, it } from 'vitest'
import {
  cBool,
  cBytes,
  cInt,
  cKw,
  cList,
  cNull,
  cNum,
  cRecord,
  cStr,
  cSym,
  canonicalToJson,
  decodeCanonical,
  encodeCanonical,
  jsonToCanonical,
  keylogId,
  rawBlobId,
  readCanonicalRecord,
  statementId,
} from './canonical.ts'
import { recordId } from '../../release/_domain/record.ts'

describe('Layer 0 canonical csexp1 encoding', () => {
  it('prevents symbol/keyword/string/bytes/int/float/bool/null collisions', () => {
    const distinct = [
      encodeCanonical(cSym('abc')),
      encodeCanonical(cKw('abc')),
      encodeCanonical(cStr('abc')),
      encodeCanonical(cBytes(new TextEncoder().encode('abc'))),
      encodeCanonical(cNum(1)),
      encodeCanonical(cInt(1n)),
      encodeCanonical(cBool(true)),
      encodeCanonical(cBool(false)),
      encodeCanonical(cNull()),
    ].map((b) => Buffer.from(b).toString('hex'))
    expect(new Set(distinct).size).toBe(distinct.length)
  })

  it('canonicalizes -0.0 to +0.0, preserves NFC vs NFD bytes, and computes domain-separated IDs', async () => {
    expect(encodeCanonical(cNum(-0))).toEqual(encodeCanonical(cNum(0)))
    const nfc = encodeCanonical(cStr('caf\u00e9'))
    const nfd = encodeCanonical(cStr('cafe\u0301'))
    expect(nfc).not.toEqual(nfd)
    expect(await rawBlobId(new Uint8Array([1, 2, 3]))).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(await statementId(encodeCanonical(cSym('hello')))).toMatch(/^stmt1:[0-9a-f]{64}$/)
  })

  it('rejects non-canonical lengths, -0.0 bytes, NaN/Inf, trailing bytes, unknown tags and unsorted records', () => {
    expect(() => encodeCanonical(cNum(Number.NaN))).toThrow()
    expect(() => encodeCanonical(cNum(Number.POSITIVE_INFINITY))).toThrow()
    expect(() => decodeCanonical(new TextEncoder().encode('02:sa'))).toThrow(/leading zero/)
    expect(() => decodeCanonical(new TextEncoder().encode('2:sa '))).toThrow(/Trailing/)
    expect(() => decodeCanonical(new TextEncoder().encode('2:xa'))).toThrow(/Unknown/)
    const negZero = new Uint8Array([0x39, 0x3a, 0x6e, 0x80, 0, 0, 0, 0, 0, 0, 0])
    expect(() => decodeCanonical(negZero)).toThrow(/-0\.0/)

    const rec = cRecord('demo@1', { b: cInt(2n), a: cStr('one') })
    const parsed = readCanonicalRecord(decodeCanonical(encodeCanonical(rec)), 'demo@1')
    expect([...parsed.fields.keys()]).toEqual(['a', 'b'])

    const unsorted = cList([cSym('demo@1'), cList([cKw('z'), cInt(1n)]), cList([cKw('a'), cInt(2n)])])
    expect(() => readCanonicalRecord(unsorted, 'demo@1')).toThrow(/Non-canonical/)
  })

  it('preserves leading U+FEFF BOM, handles __proto__ safely, rejects lone surrogates, and matches trust recordId', async () => {
    const bomStr = '\uFEFFhello'
    const decodedBom = decodeCanonical(encodeCanonical(cStr(bomStr)))
    expect(decodedBom).toEqual(cStr(bomStr))

    const protoMap = Object.create(null) as Record<string, unknown>
    protoMap['__proto__'] = 'safe'
    protoMap['a'] = 1
    const encodedMap = encodeCanonical(jsonToCanonical(protoMap))
    const decodedMap = canonicalToJson(decodeCanonical(encodedMap)) as Record<string, unknown>
    expect(Object.getPrototypeOf(decodedMap)).toBeNull()
    expect(decodedMap['__proto__']).toBe('safe')
    expect(decodedMap['a']).toBe(1)

    expect(() => encodeCanonical(cStr('\uD800'))).toThrow(/surrogate/i)
    expect(() => jsonToCanonical({ bad: '\uDFFF' })).toThrow(/surrogate/i)

    const payload = encodeCanonical(cRecord('test@1', { x: cInt(7n) }))
    expect(await statementId(payload)).toBe(await recordId('stmt1', payload))
    expect(await keylogId(payload)).toBe(await recordId('keylog1', payload))
  })
})
