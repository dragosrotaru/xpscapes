import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse, print } from './parse.ts'

const CORPUS_PATH = join(import.meta.dirname, '..', '..', '..', '..', 'test-vectors', 'pal-corpus-v1.json')

interface CorpusEntry {
  branch: string
  path: string
  sha256: string
  bytes: number
}

interface AdversarialVector {
  id: string
  category: string
  source: string
  validLang1: boolean
  validLang2: boolean
  notes: string
}

interface PalCorpusV1 {
  version: 1
  branchCount: number
  entryCount: number
  uniqueBlobCount: number
  branches: Record<string, string>
  blobs: Record<string, string>
  entries: CorpusEntry[]
  adversarial: AdversarialVector[]
}

describe('15-branch .pal corpus test vectors (E1, archive-safe without .git)', () => {
  it('stores all 784 pinned branch entries with verified sha256 blobs that parse under language 1', () => {
    const corpus = JSON.parse(readFileSync(CORPUS_PATH, 'utf8')) as PalCorpusV1
    expect(corpus.version).toBe(1)
    expect(corpus.branchCount).toBe(15)
    expect(Object.keys(corpus.branches).length).toBe(15)
    for (const commit of Object.values(corpus.branches)) {
      expect(commit).toMatch(/^[0-9a-f]{40,64}$/)
    }
    expect(corpus.entries.length).toBe(corpus.entryCount)
    expect(corpus.entryCount).toBe(784)
    expect(Object.keys(corpus.blobs).length).toBe(corpus.uniqueBlobCount)
    expect(corpus.uniqueBlobCount).toBe(386)

    for (const [digest, text] of Object.entries(corpus.blobs)) {
      const actual = createHash('sha256').update(text, 'utf8').digest('hex')
      expect(actual).toBe(digest)
      const ast1 = parse(text, { language: 1 })
      const ast2 = parse(text, { language: 2 })
      expect(ast2).toEqual(ast1)
      expect(parse(print(ast1, 1), { language: 1 })).toEqual(ast1)
      expect(parse(print(ast2, 2), { language: 2 })).toEqual(ast2)
    }

    const seenBranches = new Set<string>()
    for (const entry of corpus.entries) {
      expect(corpus.branches[entry.branch]).toBeDefined()
      seenBranches.add(entry.branch)
      const blob = corpus.blobs[entry.sha256]
      expect(blob).toBeDefined()
      expect(Buffer.byteLength(blob!, 'utf8')).toBe(entry.bytes)
    }
    expect(seenBranches.size).toBe(15)
  })

  it('includes adversarial canonicalization and parser edge cases for the Slice 2 bake-off', () => {
    const corpus = JSON.parse(readFileSync(CORPUS_PATH, 'utf8')) as PalCorpusV1
    const categories = new Set(corpus.adversarial.map((v) => v.category))
    for (const needed of [
      'scientific',
      'numeric-equivalence',
      'string-escapes',
      'symbol-vs-string',
      'unicode',
      'comments',
      'invalid',
    ]) {
      expect(categories.has(needed)).toBe(true)
    }
    expect(corpus.adversarial.length).toBeGreaterThanOrEqual(24)
    for (const vec of corpus.adversarial) {
      if (!vec.validLang1) {
        expect(() => parse(vec.source, { language: 1 })).toThrow()
      } else {
        expect(() => parse(vec.source, { language: 1 })).not.toThrow()
      }
      if (!vec.validLang2) {
        expect(() => parse(vec.source, { language: 2 })).toThrow()
      } else {
        const ast2 = parse(vec.source, { language: 2 })
        expect(parse(print(ast2, 2), { language: 2 })).toEqual(ast2)
      }
    }
  })
})
