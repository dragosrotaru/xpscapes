import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { decodeCanonical, encodeCanonical } from '@xpscapes/protocol/canonical'
import { astToCanonical, canonicalToAst, formId } from './ast-canonical.ts'
import { parse } from './parse.ts'

const CORPUS_PATH = join(import.meta.dirname, '..', '..', '..', '..', 'test-vectors', 'pal-corpus-v1.json')

describe('Scape Lisp AST canonical csexp1 bridge (form1:)', () => {
  it('round-trips all 386 unique .pal blobs losslessly with deterministic bytes and strips comments in form1:', async () => {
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
      expect(astToCanonical(canonicalToAst(decoded))).toEqual(canon)
    }
    const known = corpus.blobs['008d78aa121145a7c9bf80d31f2970d419d4db5ab6d040cf49753818119b3e47']!
    const knownBytes = encodeCanonical(astToCanonical(parse(known, { language: 1 })))
    expect(createHash('sha256').update(knownBytes).digest('hex')).toBe(
      'b704cddef3475c44555899ae50ab1f813a2b8f730b2b71ec98f0a9fdac9b0134',
    )
    expect(await formId(parse('; comment\n(osc  sine\n :level 0.5)'))).toBe(
      await formId(parse('(osc sine :level 0.5)')),
    )
  })
})
