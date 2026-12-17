import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from './lisp/parse.ts'

const REPO_ROOT = join(import.meta.dirname, '..', '..')
const CORPUS_PATH = join(import.meta.dirname, '..', 'test-vectors', 'pal-corpus-v1.json')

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
  blobs: Record<string, string>
  entries: CorpusEntry[]
  adversarial: AdversarialVector[]
}

describe('15-branch .pal corpus test vectors (E1)', () => {
  it('stores all 769 branch entries with verified sha256 blobs that parse under language 1', () => {
    const corpus = JSON.parse(readFileSync(CORPUS_PATH, 'utf8')) as PalCorpusV1
    expect(corpus.version).toBe(1)
    expect(corpus.branchCount).toBe(15)
    expect(corpus.entries.length).toBe(corpus.entryCount)
    expect(corpus.entryCount).toBeGreaterThanOrEqual(769)
    expect(Object.keys(corpus.blobs).length).toBe(corpus.uniqueBlobCount)
    expect(corpus.uniqueBlobCount).toBeGreaterThanOrEqual(370)

    for (const [digest, text] of Object.entries(corpus.blobs)) {
      const actual = createHash('sha256').update(text, 'utf8').digest('hex')
      expect(actual).toBe(digest)
      expect(() => parse(text)).not.toThrow()
    }

    for (const entry of corpus.entries) {
      const blob = corpus.blobs[entry.sha256]
      expect(blob).toBeDefined()
      expect(Buffer.byteLength(blob!, 'utf8')).toBe(entry.bytes)
    }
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
    expect(corpus.adversarial.length).toBeGreaterThanOrEqual(20)
    for (const vec of corpus.adversarial) {
      if (!vec.validLang1) {
        expect(() => parse(vec.source)).toThrow()
      } else {
        expect(() => parse(vec.source)).not.toThrow()
      }
    }
  })

  it('matches live origin/scape/* branch .pal trees when remote refs are available', () => {
    const refs = execFileSync('git', ['for-each-ref', '--format=%(refname:strip=3)', 'refs/remotes/origin/scape/'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    })
      .trim()
      .split('\n')
      .filter(Boolean)
      .toSorted()
    if (refs.length < 15) return

    const corpus = JSON.parse(readFileSync(CORPUS_PATH, 'utf8')) as PalCorpusV1
    const branchesInCorpus = [...new Set(corpus.entries.map((e) => e.branch))].toSorted()
    expect(branchesInCorpus).toEqual(refs)
  })
})
