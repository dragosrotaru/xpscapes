import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { closureId } from '../../package/_domain/closure.ts'
import { closure, inspect } from '../../scape/_domain/inspect.ts'
import { readContent } from '../../scape/_services/content.ts'
import { parse, print } from './parse.ts'
import {
  checkPalTypes,
  checkScapeTypes,
  joinRate,
  parseTypePragmas,
  rateSatisfies,
  UNITS,
  unitsCompatible,
} from './types.ts'

const FIRST_LIGHT_CONTENT = join(import.meta.dirname, '../../../../../../examples/first-light/content')
const STDLIB_DOC_PATH = join(import.meta.dirname, '../../../../../../docs/packages/scape-core/stdlib.md')
const CORPUS_PATH = join(import.meta.dirname, '../../../../test-vectors/pal-corpus-v1.json')

function extractLispBlocks(markdown: string): { heading: string; code: string }[] {
  const blocks: { heading: string; code: string }[] = []
  const lines = markdown.split('\n')
  let heading = 'top'
  let inBlock = false
  let buffer: string[] = []
  for (const line of lines) {
    if (!inBlock && /^#{1,4}\s+/.test(line)) heading = line.replace(/^#{1,4}\s+/, '').trim()
    if (!inBlock && /^```(?:lisp|pal)\s*$/.test(line.trim())) {
      inBlock = true
      buffer = []
      continue
    }
    if (inBlock && /^```\s*$/.test(line.trim())) {
      blocks.push({ heading, code: buffer.join('\n').trim() })
      inBlock = false
      buffer = []
      continue
    }
    if (inBlock) buffer.push(line)
  }
  return blocks
}

function padClosureId(texts: Record<string, string>) {
  return closureId({ root: 'band/pad', closure: closure(inspect(texts), 'band/pad'), texts, files: {} })
}

function extractVoiceExamples(markdown: string): { voice: string; code: string }[] {
  const examples: { voice: string; code: string }[] = []
  const pattern = /\|\s*`(rhodes|organ|rim|tom|brass|marimba|shaker|arp)`\s*\|[^\n]*\|\s*`(\([^`]+\))`\s*\|/g
  for (const match of markdown.matchAll(pattern)) {
    examples.push({ voice: match[1]!, code: match[2]! })
  }
  return examples
}

describe('parseTypePragmas and closure2 mathematical invariance', () => {
  it('parses flexible ;@type comment pragmas and attaches them to following expressions', () => {
    const src = [';@type Hz [20..20000] @control', '(+ 300 (* 1800 control/light))'].join('\n')
    const { pragmas, diagnostics } = parseTypePragmas(src)
    expect(diagnostics).toEqual([])
    expect(pragmas).toHaveLength(1)
    expect(pragmas[0]).toMatchObject({
      line: 1,
      path: '',
      unit: 'Hz',
      range: [20, 20000],
      rate: 'control',
    })

    // Flexible combinations: unit only, unit + rate, range + rate, rate only, negative ranges
    for (const [pragmaLine, expected] of [
      [';@type Hz', { unit: 'Hz' }],
      [';@type 0..1 @frame', { unit: '0..1', rate: 'frame' }],
      [';@type bars [1..16] @static', { unit: 'bars', range: [1, 16], rate: 'static' }],
      [';@type [-1..1] @audio', { range: [-1, 1], rate: 'audio' }],
      [';@type @control', { rate: 'control' }],
      [';@type -1..1', { unit: '-1..1' }],
    ] as const) {
      const parsed = parseTypePragmas(`${pragmaLine}\n0.5`)
      expect(parsed.diagnostics).toEqual([])
      expect(parsed.pragmas[0]).toMatchObject({ path: '', ...expected })
    }
  })

  it('supports all 13 documented units and attaches sub-expression pragmas', () => {
    for (const unit of UNITS) {
      const { pragmas, diagnostics } = parseTypePragmas(`;@type ${unit}\n1`)
      expect(diagnostics).toEqual([])
      expect(pragmas[0]?.unit).toBe(unit)
    }

    const nested = [
      '(synth',
      '  (osc saw)',
      '  (filter lowpass',
      '    ;@type Hz [20..20000] @control',
      '    :cutoff (+ 300 (* 1800 control/light))))',
    ].join('\n')
    const { pragmas, diagnostics } = parseTypePragmas(nested)
    expect(diagnostics).toEqual([])
    expect(pragmas).toHaveLength(1)
    expect(pragmas[0]?.path).toBe('/2/3')
  })

  it('ignores ;@type inside quoted string literals and flags malformed pragmas as PRAGMA_SYNTAX', () => {
    const insideString = '(text ";@type bogus @nope" :size 0.14)'
    expect(parseTypePragmas(insideString)).toEqual({ pragmas: [], diagnostics: [] })

    for (const bad of [
      ';@type\n1',
      ';@typeHz\n1',
      ';@type parsecs\n1',
      ';@type Hz [100..20]\n1',
      ';@type Hz [20..20000\n1',
      ';@type Hz @warp\n1',
      ';@type Hz bars\n1',
      ';@type Hz @control',
    ]) {
      const res = parseTypePragmas(bad)
      expect(res.diagnostics.some((d) => d.code === 'PRAGMA_SYNTAX' && d.severity === 'error')).toBe(true)
    }
  })

  it('proves mathematical invariance: adding, editing, or deleting ;@type pragmas keeps print(parse(src)) and closure2 bit-identical', async () => {
    const baseTexts = {
      key: 'd',
      scale: 'aeolian',
      tempo: '96',
      'control/light': '0.55',
      'synth/veil': '(synth (osc saw) (filter lowpass :cutoff (+ 300 (* 1800 control/light))))',
      'band/pad': '(synth/veil :notes (0 . 3 . 5 . 3 .))',
    }
    const annotatedTexts = {
      ...baseTexts,
      tempo: ';@type bpm [20..300] @static\n96',
      'control/light': ';@type 0..1 [0..1] @control\n0.55',
      'synth/veil': [
        '(synth',
        '  (osc saw)',
        '  (filter lowpass',
        '    :cutoff',
        '    ;@type Hz [20..20000] @control',
        '    (+ 300 (* 1800 control/light))))',
      ].join('\n'),
    }
    const editedPragmasTexts = {
      ...baseTexts,
      tempo: ';@type scalar @control\n96',
      'control/light': ';@type scalar [0..2] @static\n0.55',
      'synth/veil':
        '(synth (osc saw) (filter lowpass :cutoff\n;@type Hz [100..5000] @control\n(+ 300 (* 1800 control/light))))',
    }

    for (const key of Object.keys(baseTexts) as (keyof typeof baseTexts)[]) {
      expect(print(parse(annotatedTexts[key]))).toBe(print(parse(baseTexts[key])))
      expect(print(parse(editedPragmasTexts[key]))).toBe(print(parse(baseTexts[key])))
    }

    const baseId = await padClosureId(baseTexts)
    expect(await padClosureId(annotatedTexts)).toBe(baseId)
    expect(await padClosureId(editedPragmasTexts)).toBe(baseId)
  })
})

describe('three-axis rate lattice, hard errors, and advisory warnings', () => {
  it('enforces the partial order static < control < {audio, frame}', () => {
    expect(rateSatisfies('static', 'static')).toBe(true)
    expect(rateSatisfies('static', 'control')).toBe(true)
    expect(rateSatisfies('static', 'audio')).toBe(true)
    expect(rateSatisfies('static', 'frame')).toBe(true)
    expect(rateSatisfies('control', 'static')).toBe(false)
    expect(rateSatisfies('control', 'control')).toBe(true)
    expect(rateSatisfies('control', 'audio')).toBe(true)
    expect(rateSatisfies('control', 'frame')).toBe(true)
    expect(rateSatisfies('audio', 'control')).toBe(false)
    expect(rateSatisfies('audio', 'frame')).toBe(false)
    expect(rateSatisfies('audio', 'audio')).toBe(true)
    expect(rateSatisfies('frame', 'control')).toBe(false)
    expect(rateSatisfies('frame', 'audio')).toBe(false)
    expect(rateSatisfies('frame', 'frame')).toBe(true)

    expect(joinRate('static', 'control')).toBe('control')
    expect(joinRate('control', 'frame')).toBe('frame')
    expect(joinRate('control', 'audio')).toBe('audio')
    expect(joinRate('audio', 'frame')).toBe('conflict')
    expect(joinRate('frame', 'audio')).toBe('conflict')

    expect(unitsCompatible('Hz', 'Hz')).toBe(true)
    expect(unitsCompatible('scalar', 'Hz')).toBe(true)
    expect(unitsCompatible('0..1', '-1..1')).toBe(true)
    expect(unitsCompatible('bars', 'Hz')).toBe(false)
  })

  it('emits hard RATE_MISMATCH errors for frame signals in CPU-only slots, audio in non-audio, and control in static', () => {
    // Frame signals (`x`, `y`, `r`, `a`) in CPU-only layer slots: text :size, model :turn, video :speed
    expect(checkPalTypes('(text "HI" :size x)', { entry: 'picture' }).errors.map((e) => e.code)).toContain(
      'RATE_MISMATCH',
    )
    expect(checkPalTypes('(model assets/statue :turn y)', { entry: 'picture' }).errors.map((e) => e.code)).toContain(
      'RATE_MISMATCH',
    )
    expect(checkPalTypes('(video assets/clip :speed r)', { entry: 'picture' }).errors.map((e) => e.code)).toContain(
      'RATE_MISMATCH',
    )

    // Frame signal in synth, band, control
    expect(
      checkPalTypes('(synth (osc saw) (filter lowpass :cutoff (+ 300 (* 1000 x))))', { entry: 'synth/bad' }).errors.map(
        (e) => e.code,
      ),
    ).toContain('RATE_MISMATCH')
    expect(checkPalTypes('(saw :notes (0 . 3 .) :level a)', { entry: 'band/bad' }).errors.map((e) => e.code)).toContain(
      'RATE_MISMATCH',
    )
    expect(checkPalTypes('(+ 0.5 (* 0.2 x))', { entry: 'control/bad' }).errors.map((e) => e.code)).toContain(
      'RATE_MISMATCH',
    )

    // Audio-rate signal inside control slot and frame slot
    const audioEnv = { 'audio/sig': { kind: 'number' as const, unit: '0..1' as const, rate: 'audio' as const } }
    expect(
      checkPalTypes('(synth (osc saw :level audio/sig))', { entry: 'synth/a', env: audioEnv }).errors.map(
        (e) => e.code,
      ),
    ).toContain('RATE_MISMATCH')
    expect(
      checkPalTypes('(rings :glow audio/sig)', { entry: 'picture', env: audioEnv }).errors.map((e) => e.code),
    ).toContain('RATE_MISMATCH')
    expect(checkPalTypes('(+ audio/sig x)', { env: audioEnv }).errors.map((e) => e.code)).toContain('RATE_MISMATCH')

    // Control/frame signals inside static-only slots: song bars, dmx :address / :universe / :fps
    expect(checkPalTypes('((intro kick) (peak 8))', { entry: 'song' }).errors.map((e) => e.code)).toContain(
      'RATE_MISMATCH',
    )
    expect(
      checkPalTypes('(dmx (:fps kick) (rgb-par p1 :address beat :universe x))', { entry: 'dmx' }).errors.filter(
        (e) => e.code === 'RATE_MISMATCH',
      ).length,
    ).toBe(3)
  })

  it('emits hard BOUNDS_VIOLATION errors for out-of-domain static literals', () => {
    expect(
      checkPalTypes('(synth (osc saw) (filter lowpass :cutoff 50000))', { entry: 'synth/v' }).errors.map((e) => e.code),
    ).toContain('BOUNDS_VIOLATION')
    expect(
      checkPalTypes('(dmx (rgb-par wash :address 999 :universe 1))', { entry: 'dmx' }).errors.map((e) => e.code),
    ).toContain('BOUNDS_VIOLATION')
    expect(
      checkPalTypes('(dmx (rgb-par wash :address 1 :universe 99))', { entry: 'dmx' }).errors.map((e) => e.code),
    ).toContain('BOUNDS_VIOLATION')
    expect(checkPalTypes('(clock :bpm 0)').errors.map((e) => e.code)).toContain('BOUNDS_VIOLATION')
    expect(checkPalTypes('0', { entry: 'tempo' }).errors.map((e) => e.code)).toContain('BOUNDS_VIOLATION')
    expect(checkPalTypes('((intro 0))', { entry: 'song' }).errors.map((e) => e.code)).toContain('BOUNDS_VIOLATION')
  })

  it('checks types across macro-expanded expressions', () => {
    const texts = {
      'macros/lp': '(macro (lp ?freq) (synth (osc saw) (filter lowpass :cutoff ?freq)))',
      'synth/ok': '(lp (+ 300 (* 1200 kick)))',
      'synth/bad-rate': '(lp (+ 300 (* 1200 x)))',
      'synth/bad-bounds': '(lp 50000)',
    }
    expect(checkPalTypes(texts['synth/ok'], { entry: 'synth/ok', texts }).errors).toEqual([])
    expect(
      checkPalTypes(texts['synth/bad-rate'], { entry: 'synth/bad-rate', texts }).errors.map((e) => e.code),
    ).toContain('RATE_MISMATCH')
    expect(
      checkPalTypes(texts['synth/bad-bounds'], { entry: 'synth/bad-bounds', texts }).errors.map((e) => e.code),
    ).toContain('BOUNDS_VIOLATION')
  })

  it('emits non-blocking advisory UNIT_MISMATCH and RANGE_EXCEEDED warnings', () => {
    const texts = {
      'control/freq': ';@type Hz [20..20000] @control\n(+ 300 (* 1800 kick))',
      'control/len': ';@type bars [1..16] @static\n4',
      'control/bad-add': '(+ control/freq control/len)',
      'synth/bad-unit': '(synth (osc saw) (filter lowpass :cutoff control/len))',
      'control/over': ';@type 0..1 [0..1] @control\n(+ 0.5 (* 1.5 kick))',
    }

    const addRes = checkPalTypes(texts['control/bad-add'], { entry: 'control/bad-add', texts })
    expect(addRes.ok).toBe(true)
    expect(addRes.errors).toEqual([])
    expect(addRes.warnings.map((w) => w.code)).toContain('UNIT_MISMATCH')

    const unitSlot = checkPalTypes(texts['synth/bad-unit'], { entry: 'synth/bad-unit', texts })
    expect(unitSlot.warnings.map((w) => w.code)).toContain('UNIT_MISMATCH')

    const overRes = checkPalTypes(texts['control/over'], { entry: 'control/over', texts })
    expect(overRes.ok).toBe(true)
    expect(overRes.errors).toEqual([])
    expect(overRes.warnings.map((w) => w.code)).toContain('RANGE_EXCEEDED')
    expect(overRes.type.interval).toEqual([0.5, 2])
  })

  it('allows pixel x inside GPU layers and hit marker x inside step rows', () => {
    expect(checkPalTypes('(light (stroke (sd-circle x y 0.3) 0.01))', { entry: 'picture' }).errors).toEqual([])
    expect(checkPalTypes('(rim :when (x . x .) :tone 0.5)', { entry: 'band/rim' }).errors).toEqual([])
    expect(checkPalTypes('(x . . . x . . .)', { entry: 'pattern/1/kick' }).errors).toEqual([])
  })
})

describe('zero false positives on First Light, stdlib templates, and the 15-Scape corpus', () => {
  it('produces ZERO hard errors and ZERO warnings on examples/first-light/content/**/*.pal', () => {
    const { texts } = readContent(FIRST_LIGHT_CONTENT)
    expect(Object.keys(texts).length).toBeGreaterThan(0)
    const results = checkScapeTypes(texts)
    const allErrors = Object.entries(results).flatMap(([entry, r]) =>
      r.errors.map((e) => `${entry}: ${e.code} ${e.message}`),
    )
    const allWarnings = Object.entries(results).flatMap(([entry, r]) =>
      r.warnings.map((w) => `${entry}: ${w.code} ${w.message}`),
    )
    expect(allErrors).toEqual([])
    expect(allWarnings).toEqual([])
  })

  it('produces ZERO hard errors across every template and voice example in docs/packages/scape-core/stdlib.md', () => {
    const markdown = readFileSync(STDLIB_DOC_PATH, 'utf8')
    const pictures = extractLispBlocks(markdown)
    const voices = extractVoiceExamples(markdown)
    expect(pictures.length).toBeGreaterThanOrEqual(9)
    expect(voices.length).toBe(8)

    for (const block of pictures) {
      const res = checkPalTypes(block.code, { entry: 'picture' })
      expect(res.errors, `Template "${block.heading}" had unexpected errors`).toEqual([])
    }
    for (const ex of voices) {
      const res = checkPalTypes(ex.code, { entry: `band/${ex.voice}` })
      expect(res.errors, `Voice example "${ex.voice}" had unexpected errors`).toEqual([])
    }
  })

  it('produces ZERO hard errors across all valid entries of the 15-Scape corpus', () => {
    type Corpus = { blobs: Record<string, string>; entries: { branch: string; path: string; sha256: string }[] }
    const corpus = JSON.parse(readFileSync(CORPUS_PATH, 'utf8')) as Corpus
    const branches = new Map<string, Record<string, string>>()
    for (const entry of corpus.entries) {
      if (!entry.path.startsWith('content/') || !entry.path.endsWith('.pal')) continue
      const texts = branches.get(entry.branch) ?? {}
      texts[entry.path.slice('content/'.length, -'.pal'.length)] = corpus.blobs[entry.sha256]!.trim()
      branches.set(entry.branch, texts)
    }
    expect(branches.size).toBe(15)

    const failures: string[] = []
    for (const [branch, texts] of branches) {
      const checked = checkScapeTypes(texts)
      for (const [name, res] of Object.entries(checked)) {
        for (const err of res.errors) {
          failures.push(`${branch}/${name}: ${err.code} ${err.message}`)
        }
      }
    }
    expect(failures).toEqual([])
  })
})
