import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from '../lisp/parse.ts'
import {
  astToCanonical,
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
  canonicalToAst,
  canonicalToJson,
  decodeCanonical,
  encodeCanonical,
  formId,
  jsonToCanonical,
  keylogId,
  rawBlobId,
  readCanonicalRecord,
  statementId,
} from './canonical.ts'
import { recordId } from '../trust/record.ts'

const CORPUS_PATH = join(import.meta.dirname, '..', '..', 'test-vectors', 'pal-corpus-v1.json')

describe('Layer 0 canonical csexp1 encoding', () => {
  it('round-trips all 386 unique .pal blobs losslessly with deterministic bytes', () => {
    const corpus = JSON.parse(readFileSync(CORPUS_PATH, 'utf8')) as { blobs: Record<string, string> }
    const entries = Object.entries(corpus.blobs)
    expect(entries.length).toBe(386)
    for (const [, src] of entries) {
      const ast = parse(src, { language: 1 })
      const canon = astToCanonical(ast)
      const bytes = encodeCanonical(canon)
      const decoded = decodeCanonical(bytes)
      expect(decoded).toEqual(canon)
      expect(encodeCanonical(decoded)).toEqual(bytes)
      // Normalize -0.0 in parsed AST before comparing since csexp1 canonicalizes -0.0 to +0.0
      expect(astToCanonical(canonicalToAst(decoded))).toEqual(canon)
    }
    // Cross-language verified vector from JS + Rust bake-off (blob 008d78aa...)
    const known = corpus.blobs['008d78aa121145a7c9bf80d31f2970d419d4db5ab6d040cf49753818119b3e47']!
    const knownBytes = encodeCanonical(astToCanonical(parse(known, { language: 1 })))
    expect(createHash('sha256').update(knownBytes).digest('hex')).toBe(
      'b704cddef3475c44555899ae50ab1f813a2b8f730b2b71ec98f0a9fdac9b0134',
    )
  })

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

  it('canonicalizes -0.0 to +0.0, preserves NFC vs NFD bytes, and strips comments in form1:', async () => {
    expect(encodeCanonical(cNum(-0))).toEqual(encodeCanonical(cNum(0)))
    const nfc = encodeCanonical(cStr('caf\u00e9'))
    const nfd = encodeCanonical(cStr('cafe\u0301'))
    expect(nfc).not.toEqual(nfd)
    expect(await formId(parse('; comment\n(osc  sine\n :level 0.5)'))).toBe(
      await formId(parse('(osc sine :level 0.5)')),
    )
    expect(await rawBlobId(new Uint8Array([1, 2, 3]))).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(await statementId(encodeCanonical(cSym('hello')))).toMatch(/^stmt1:[0-9a-f]{64}$/)
  })

  it('rejects non-canonical lengths, -0.0 bytes, NaN/Inf, trailing bytes, unknown tags and unsorted records', () => {
    expect(() => encodeCanonical(cNum(Number.NaN))).toThrow()
    expect(() => encodeCanonical(cNum(Number.POSITIVE_INFINITY))).toThrow()
    expect(() => decodeCanonical(new TextEncoder().encode('02:sa'))).toThrow(/leading zero/)
    expect(() => decodeCanonical(new TextEncoder().encode('2:sa '))).toThrow(/Trailing/)
    expect(() => decodeCanonical(new TextEncoder().encode('2:xa'))).toThrow(/Unknown/)
    // Craft -0.0 raw IEEE-754 big-endian bytes (0x80 00 00 00 00 00 00 00)
    const negZero = new Uint8Array([0x39, 0x3a, 0x6e, 0x80, 0, 0, 0, 0, 0, 0, 0])
    expect(() => decodeCanonical(negZero)).toThrow(/-0\.0/)

    const rec = cRecord('demo@1', { b: cInt(2n), a: cStr('one') })
    const parsed = readCanonicalRecord(decodeCanonical(encodeCanonical(rec)), 'demo@1')
    expect([...parsed.fields.keys()]).toEqual(['a', 'b'])

    // Unsorted keys must fail record check
    const unsorted = cList([cSym('demo@1'), cList([cKw('z'), cInt(1n)]), cList([cKw('a'), cInt(2n)])])
    expect(() => readCanonicalRecord(unsorted, 'demo@1')).toThrow(/Non-canonical/)
  })

  it('preserves leading U+FEFF BOM, handles __proto__ safely, rejects lone surrogates, and matches trust recordId', async () => {
    // Leading U+FEFF must not be stripped during UTF-8 decode
    const bomStr = '\uFEFFhello'
    const decodedBom = decodeCanonical(encodeCanonical(cStr(bomStr)))
    expect(decodedBom).toEqual(cStr(bomStr))

    // __proto__ map key must round-trip cleanly without prototype pollution
    const protoMap = Object.create(null) as Record<string, unknown>
    protoMap['__proto__'] = 'safe'
    protoMap['a'] = 1
    const encodedMap = encodeCanonical(jsonToCanonical(protoMap))
    const decodedMap = canonicalToJson(decodeCanonical(encodedMap)) as Record<string, unknown>
    expect(Object.getPrototypeOf(decodedMap)).toBeNull()
    expect(decodedMap['__proto__']).toBe('safe')
    expect(decodedMap['a']).toBe(1)

    // Lone UTF-16 surrogates must be rejected
    expect(() => encodeCanonical(cStr('\uD800'))).toThrow(/surrogate/i)
    expect(() => jsonToCanonical({ bad: '\uDFFF' })).toThrow(/surrogate/i)

    // Domain-separated IDs must agree bit-for-bit between layer0/canonical and trust/record
    const payload = encodeCanonical(cRecord('test@1', { x: cInt(7n) }))
    expect(await statementId(payload)).toBe(await recordId('stmt1', payload))
    expect(await keylogId(payload)).toBe(await recordId('keylog1', payload))
  })
})
