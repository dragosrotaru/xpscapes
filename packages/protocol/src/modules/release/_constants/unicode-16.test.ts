import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { foldKey } from '../_domain/tree.ts'
import {
  ASSIGNED,
  ESCAPE_DI,
  FOLD,
  GEORGIAN,
  HFS_IGNORABLE,
  NTFS_FOLD,
  UNICODE_DATA_SHA256,
  UNICODE_VERSION,
} from './unicode-16.ts'

/** The data file, read as any other implementer reads it. */
type Range = [number, number]
const data = JSON.parse(readFileSync(new URL('../../../../data/unicode-16.0.0.json', import.meta.url), 'utf8')) as {
  version: number
  about: string
  unicode: string
  made: Record<string, string | number>
  assigned: Range[]
  defaultIgnorable: Range[]
  hfsIgnorable: string[]
  georgian: { ranges: Range[]; delta: number }
  fold: [string, string, string][]
  ntfs: [string, string][]
}

const code = (h: string) => parseInt(h, 16)
const text = (targets: string) => String.fromCodePoint(...targets.split(' ').map(code))
const count = (r: readonly (readonly [number, number])[]) => r.reduce((n, [a, b]) => n + b - a + 1, 0)
const MAX = 0x10ffff
const isNoncharacter = (c: number) => (c >= 0xfdd0 && c <= 0xfdef) || (c & 0xfffe) === 0xfffe
const inRanges = (r: readonly (readonly [number, number])[], c: number) => r.some(([a, b]) => c >= a && c <= b)
const cp = (c: number) => String.fromCodePoint(c)
const merges = (a: string, b: string) => foldKey(a) === foldKey(b)
const keyHex = (s: string) => Buffer.from(foldKey(s)).toString('hex')

function ranges(test: (c: number) => boolean): Range[] {
  const out: Range[] = []
  for (let c = 0; c <= MAX; c++) {
    if (!test(c)) continue
    const last = out[out.length - 1]
    if (last && last[1] === c - 1) last[1] = c
    else out.push([c, c])
  }
  return out
}

/** The same probe as the tool: U+16D67 is new in Unicode 16.0, U+088F is new in 17.0. */
const assignedNow = /\P{Cn}/u
const nodeHas16 = assignedNow.test('\u{16D67}') && !assignedNow.test('\u{088F}')

describe('frozen Unicode 16.0.0 data', () => {
  it('has the constants of the data file', () => {
    expect(data.version).toBe(1)
    expect(data.unicode).toBe('16.0.0')
    expect(UNICODE_VERSION).toBe(data.unicode)
    expect([...FOLD]).toEqual(data.fold.map(([c, , t]) => [code(c), text(t)]))
    expect([...NTFS_FOLD]).toEqual(data.ntfs.map(([c, t]) => [code(c), text(t)]))
    expect(ASSIGNED).toEqual(data.assigned)
    expect(ESCAPE_DI).toEqual(data.defaultIgnorable)
    expect([...HFS_IGNORABLE]).toEqual(data.hfsIgnorable.map(code))
    expect(GEORGIAN).toEqual(data.georgian)
  })

  it('pins the hash of the data keys', () => {
    const { unicode, assigned, defaultIgnorable, hfsIgnorable, georgian, fold, ntfs } = data
    const keys = JSON.stringify({ unicode, assigned, defaultIgnorable, hfsIgnorable, georgian, fold, ntfs })
    expect(createHash('sha256').update(keys).digest('hex')).toBe(UNICODE_DATA_SHA256)
    expect(UNICODE_DATA_SHA256).toBe('6217dddc7f72454f172944d42e38fab50d00bc8b114ea60bf06b38de47ab79df')
    // The keys without ntfs give a hash of their own, pinned too: so a change of the other keys shows apart from ntfs.
    const before = JSON.stringify({ unicode, assigned, defaultIgnorable, hfsIgnorable, georgian, fold })
    expect(createHash('sha256').update(before).digest('hex')).toBe(
      '3ab964f6dff7031898a5828adae6c823d988f554e0a897f3191444f7c9cdc71f',
    )
  })

  it('pins the counts', () => {
    expect([data.assigned.length, count(data.assigned)]).toEqual([731, 292531])
    expect([data.defaultIgnorable.length, count(data.defaultIgnorable)]).toEqual([17, 4174])
    expect(data.fold.filter((f) => f[1] === 'C').length).toBe(1453)
    expect(data.fold.filter((f) => f[1] === 'F').length).toBe(104)
    expect(data.ntfs).toEqual([['0131', '0069']])
    expect(data.hfsIgnorable.length).toBe(16)
    expect(data.made).toMatchObject({
      assignedRanges: 731,
      assignedCodePoints: 292531,
      defaultIgnorableRanges: 17,
      defaultIgnorableCodePoints: 4174,
      foldC: 1453,
      foldF: 104,
      ntfs: 1,
    })
    let assignedIgnorable = 0
    for (const [a, b] of data.defaultIgnorable)
      for (let c = a; c <= b; c++) if (inRanges(data.assigned, c)) assignedIgnorable++
    expect(assignedIgnorable).toBe(405)
  })

  it('has the form that the about text states', () => {
    let noncharacters = 0
    for (let c = 0; c <= MAX; c++) if (isNoncharacter(c)) noncharacters++
    expect(noncharacters).toBe(66)
    for (const set of [data.assigned, data.defaultIgnorable, data.georgian.ranges])
      for (let i = 0; i < set.length; i++) {
        expect(set[i]![0]).toBeLessThanOrEqual(set[i]![1])
        if (i > 0) expect(set[i]![0]).toBeGreaterThan(set[i - 1]![1] + 1)
      }
    for (let c = 0xd800; c <= 0xdfff; c += 0x7f) expect(inRanges(data.assigned, c)).toBe(false)
    for (const c of [0xfdd0, 0xfdef, 0xfffe, 0xffff, 0x10fffe, 0x10ffff]) expect(inRanges(data.assigned, c)).toBe(false)
    expect(inRanges(data.assigned, 0xe000)).toBe(true)
    expect(inRanges(data.assigned, 0x10fffd)).toBe(true)
    const hexForm = /^[0-9A-F]{4,6}$/
    const folded = new Set(data.fold.map(([c]) => code(c)))
    let last = -1
    for (const [c, status, targets] of data.fold) {
      expect(c).toMatch(hexForm)
      expect(code(c)).toBeGreaterThan(last)
      last = code(c)
      const t = targets.split(' ')
      expect(status).toBe(t.length === 1 ? 'C' : 'F')
      for (const x of t) {
        expect(x).toMatch(hexForm)
        // Applied once: no target folds again or is ignored.
        expect(folded.has(code(x))).toBe(false)
        expect(HFS_IGNORABLE.has(code(x))).toBe(false)
      }
    }
    for (const [c] of data.ntfs) expect(folded.has(code(c))).toBe(false)
    expect(data.georgian.delta).toBe(-7216)
  })

  it('agrees with the case-insensitive matching of this runtime on each C row', () => {
    let matched = 0
    for (const [c, status, t] of data.fold)
      if (status === 'C' && new RegExp('^\\u{' + c + '}$', 'iu').test(text(t))) matched++
    expect(matched).toBe(1453)
  })

  it('agrees with the Unicode data of this runtime', () => {
    const di = /\p{Default_Ignorable_Code_Point}/u
    const cs = /\p{Cs}/u
    if (nodeHas16) {
      expect(ranges((c) => assignedNow.test(cp(c)) && !cs.test(cp(c)))).toEqual(data.assigned)
      expect(ranges((c) => di.test(cp(c)))).toEqual(data.defaultIgnorable)
      return
    }
    // A newer runtime: each code point of 16.0 stays assigned, Default_Ignorable agrees on them, and each C row
    // still matches (the C rows are checked above).
    for (const [a, b] of data.assigned)
      for (let c = a; c <= b; c++) {
        expect(assignedNow.test(cp(c))).toBe(true)
        if (di.test(cp(c)) !== inRanges(data.defaultIgnorable, c)) expect('U+' + c.toString(16)).toBe('agrees')
      }
  })
})

describe("fold key: the pairs that a disk merges (the guide docs/packages/protocol/tree1.md, 'The fold key')", () => {
  it('merges each pair that the disk merges, and the ntfs row merges dotless i', () => {
    const pairs: [string, string, boolean][] = [
      ['s', 'ſ', true],
      ['σ', 'ς', true],
      ['ss', 'ß', true],
      ['ﬀ', 'ff', true],
      ['µ', 'μ', true],
      ['θ', 'ϑ', true],
      ['ẞ', 'ss', true],
      ['Strasse.ts', 'Straße.ts', true],
      ['a', 'A', true],
      ['\u{AB70}', '\u{13A0}', true],
      ['\u{10400}', '\u{10428}', true],
      // The ntfs row (NTFS): ı folds to i, so i / ı and I / ı merge; İ still meets only i + U+0307.
      ['i', 'ı', true],
      ['I', 'İ', false],
      ['i', 'İ', false],
      ['I', 'ı', true],
      ['i\u{307}', 'İ', true],
      ['ab', 'a\u{200C}b', true],
      ['ab', 'a\u{FEFF}b', true],
      ['Ⴀ', 'ა', true],
      ['ⴀ', 'ა', true],
      ['Ა', 'ა', true],
      ['ᾀ\u{307}', 'ἀ\u{307}ι', true],
      ['a\u{AD}b', 'ab', false],
      ['a\u{2060}b', 'ab', false],
      ['a\u{200B}b', 'ab', false],
    ]
    for (const [a, b, want] of pairs) expect([a, b, merges(a, b)]).toEqual([a, b, want])
  })

  it('gives the fold keys of the pairs of the guide', () => {
    expect(keyHex('Strasse.ts')).toBe('737472617373652e7473')
    expect(keyHex('Straße.ts')).toBe('737472617373652e7473')
    for (const c of ['\u{10A0}', '\u{2D00}', '\u{1C90}', '\u{10D0}']) expect(keyHex(c)).toBe('e18390')
    expect(keyHex('ᾀ\u{307}')).toBe('e1bc80cc87ceb9')
    expect(keyHex('ἀ\u{307}ι')).toBe('e1bc80cc87ceb9')
    expect(foldKey('.gıt')).toBe('.git')
  })

  it('makes one class of the four Georgian scripts (38 Asomtavruli pairs)', () => {
    let pairs = 0
    for (let c = 0x10a0; c <= 0x10c5; c++) {
      const mkhedruli = String.fromCodePoint(c + 0x30)
      expect(foldKey(String.fromCodePoint(c))).toBe(mkhedruli)
      pairs++
    }
    expect(pairs).toBe(38)
    for (const c of [0x10c7, 0x10cd]) expect(foldKey(String.fromCodePoint(c))).toBe(String.fromCodePoint(c + 0x30))
    for (const [a, b] of data.georgian.ranges)
      for (let c = a; c <= b; c++) {
        const mkhedruli = String.fromCodePoint(c + data.georgian.delta)
        expect(foldKey(String.fromCodePoint(c))).toBe(mkhedruli)
        // Mtavruli U+1C90 to U+1CBF folds to Mkhedruli too.
        expect(foldKey(mkhedruli)).toBe(mkhedruli)
      }
    for (let c = 0x1c90; c <= 0x1cbf; c++)
      if (FOLD.has(c)) expect(foldKey(String.fromCodePoint(c))).toBe(String.fromCodePoint(FOLD.get(c)!.codePointAt(0)!))
  })
})
