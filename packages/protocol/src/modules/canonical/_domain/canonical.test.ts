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
  compareUtf8,
  decodeCanonical,
  encodeCanonical,
  jsonToCanonical,
  keylogId,
  rawBlobId,
  readCanonicalRecord,
  statementId,
} from './canonical.ts'
import { decodeRecord, encodeRecord, recordId } from '../../release/_domain/record.ts'

const bytes = (text: string) => Buffer.from(text, 'utf8')
const field = (key: string, n: bigint) => cList([cKw(key), cInt(n)])
const byBytes = (x: string, y: string) => Buffer.compare(bytes(x), bytes(y))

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

  it('sorts the keys of a record in the order of their UTF-8 bytes, not of their UTF-16 units', () => {
    const high = '\uE000' // UTF-8 ee 80 80, UTF-16 e000
    const astral = '\u{1F600}' // UTF-8 f0 9f 98 80, UTF-16 d83d de00
    expect(astral < high).toBe(true)
    expect(compareUtf8(high, astral)).toBe(-1)
    expect(compareUtf8(astral, high)).toBe(1)
    expect(compareUtf8('a' + high, 'a' + high)).toBe(0)
    expect(compareUtf8('a', 'a' + astral)).toBe(-1)
    expect(compareUtf8('\uFFFF', '\u{10000}')).toBe(-1)
    const words = ['b', astral, 'a', high, 'ab', '\uFFFD', 'a' + astral, 'a' + high]
    expect(words.toSorted(compareUtf8)).toEqual(words.toSorted((x, y) => Buffer.compare(bytes(x), bytes(y))))

    const encoded = encodeCanonical(cRecord('demo@1', { [astral]: cInt(1n), [high]: cInt(2n) }))
    const keys = [...readCanonicalRecord(decodeCanonical(encoded), 'demo@1').fields.keys()]
    expect(keys).toEqual([high, astral])
    expect(Buffer.from(encodeRecord({ [astral]: 1, [high]: 2 })).indexOf(bytes(high))).toBeLessThan(
      Buffer.from(encodeRecord({ [astral]: 1, [high]: 2 })).indexOf(bytes(astral)),
    )
  })

  it('refuses keys in the order of UTF-16 units, and a repeated key', () => {
    const high = '\uE000'
    const astral = '\u{1F600}'
    const old = encodeCanonical(cList([cSym('map@1'), field(astral, 1n), field(high, 2n)]))
    expect(() => readCanonicalRecord(decodeCanonical(old), 'map@1')).toThrow(/Non-canonical/)
    expect(() => decodeRecord(old)).toThrow(/Non-canonical/)
    const twice = encodeCanonical(cList([cSym('map@1'), field(high, 1n), field(high, 2n)]))
    expect(() => decodeRecord(twice)).toThrow(/duplicate/)
    const sorted = encodeCanonical(cList([cSym('map@1'), field(high, 2n), field(astral, 1n)]))
    expect(decodeRecord(sorted)).toEqual({ [high]: 2, [astral]: 1 })
  })

  it('sorts and checks the keys at each edge of the planes in the order of their bytes', () => {
    const keys = ['', 'a', 'ab', '\u007F', '\u0080', '퟿', '', '�', '￿', '\u{10000}', '\u{1F600}', '\u{10FFFF}']
    expect(keys.toSorted(compareUtf8)).toEqual(keys.toSorted(byBytes))
    for (const x of keys) for (const y of keys) expect(Math.sign(compareUtf8(x, y)), `${x} ${y}`).toBe(byBytes(x, y))
    const shuffled = keys.toReversed()
    const record = encodeCanonical(cRecord('map@1', Object.fromEntries(shuffled.map((k, i) => [k, cInt(BigInt(i))]))))
    expect([...readCanonicalRecord(decodeCanonical(record), 'map@1').fields.keys()]).toEqual(keys.toSorted(byBytes))
    // Each pair of keys in each order: the decoder takes the order of the bytes and refuses each other order.
    for (const x of keys)
      for (const y of keys) {
        const pair = encodeCanonical(cList([cSym('map@1'), field(x, 1n), field(y, 2n)]))
        if (byBytes(x, y) < 0) expect(() => decodeRecord(pair), `${x} ${y}`).not.toThrow()
        else expect(() => decodeRecord(pair), `${x} ${y}`).toThrow(/Non-canonical or duplicate/)
      }
  })

  it('compares like the bytes for random texts of each plane', () => {
    const pool = ['a', 'z', 'é', '߿', 'ࠀ', '퟿', '', '￿', '\u{10000}', '\u{10FFFF}', '']
    let seed = 7
    const pick = () => pool[(seed = (seed * 1103515245 + 12345) % 2147483648) % pool.length]!
    for (let n = 0; n < 3000; n++) {
      const x = pick() + pick() + pick()
      const y = pick() + pick() + pick()
      expect(Math.sign(compareUtf8(x, y)), `${escape(x)} ${escape(y)}`).toBe(Buffer.compare(bytes(x), bytes(y)))
    }
  })

  it('refuses a key with a lone surrogate in the encoder and in the decoder', () => {
    for (const key of ['\uD800', '\uDFFF', 'a\uD83D'])
      expect(() => encodeCanonical(cRecord('map@1', { [key]: cInt(1n) })), escape(key)).toThrow(/ill-formed/)
    // The bytes ED A0 80 are a surrogate in UTF-8 form: no valid UTF-8.
    const lone = new Uint8Array([
      ...bytes('(5:smap@1(4:k'),
      0xed,
      0xa0,
      0x80,
      ...bytes('9:i'),
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      1,
      ...bytes('))'),
    ])
    expect(() => decodeCanonical(lone)).toThrow()
    expect(() => compareUtf8('\uD800', '')).not.toThrow()
  })
})
