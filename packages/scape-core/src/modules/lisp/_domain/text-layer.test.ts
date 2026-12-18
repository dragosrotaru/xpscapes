import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LAYERS, VOICES } from '@xpscapes/plugins'
import { check as checkGrammar, grammar } from '../../grammar/_domain/grammar.ts'
import { playerProfile, usage } from '../../scape/_domain/capabilities.ts'
import { sourceOf } from '../../scape/_domain/forms.ts'
import { controlsOf, inspect } from '../../scape/_domain/inspect.ts'
import { compilePicture, MAX_IMAGES, MAX_TEXT_LENGTH, type Scape } from './compile.ts'
import { CONSTANTS, OPS, PLACES, SIGNALS } from './ops.ts'
import { isList, LispError, parse, type Ast } from './parse.ts'

const LIB_WGSL = readFileSync(join(import.meta.dirname, '../../../../../plugins/visuals/lib.wgsl'), 'utf8')
const POST_WGSL = readFileSync(
  join(import.meta.dirname, '../../../../../../apps/player/src/modules/visual/post.wgsl'),
  'utf8',
)
const CORPUS_PATH = join(import.meta.dirname, '../../../../test-vectors/pal-corpus-v1.json')

function makeScape(entries: Record<string, string> = {}, words: readonly string[] = []): Scape {
  const forms = new Map(Object.entries(entries).map(([name, text]) => [name, parse(text)]))
  const wordSet = new Set(words)
  return {
    lookup: (name) => forms.get(name),
    isImage: (name) => name === 'assets/poster',
    isModel: (name) => name === 'assets/statue',
    isVideo: (name) => name === 'assets/clip',
    isWord: (name) => wordSet.has(name),
  }
}

function isBalanced(source: string): boolean {
  const pairs: Record<string, string> = { ')': '(', '}': '{', ']': '[' }
  const stack: string[] = []
  for (const line of source.split('\n')) {
    const code = line.replace(/\/\/.*$/, '')
    for (const ch of code) {
      if (ch === '(' || ch === '{' || ch === '[') stack.push(ch)
      else if (ch in pairs && stack.pop() !== pairs[ch]) return false
    }
  }
  return stack.length === 0
}

describe('declarative (text ...) layer compiler (layer/text@1)', () => {
  it('registers text cleanly without colliding with OPS, VOICES, signals, or constants', () => {
    expect('text' in LAYERS).toBe(true)
    expect('text' in OPS).toBe(false)
    expect('text' in VOICES).toBe(false)
    expect('text' in SIGNALS).toBe(false)
    expect('text' in PLACES).toBe(false)
    expect('text' in CONSTANTS).toBe(false)
  })

  it('compiles a minimal static text layer with defaults into imageLayer WGSL', () => {
    const images: string[] = []
    const picture = compilePicture(parse('(text "FIRST LIGHT")'), makeScape(), [], images)
    expect(picture.wgsl).toContain('imageLayer(p, tex0, u.img[0], 0.0, 0.0, 0.0, 0.0)')
    expect(picture.texts).toHaveLength(1)
    expect(picture.texts[0]).toMatchObject({
      index: 0,
      content: 'FIRST LIGHT',
      digits: 0,
      size: 0.14,
      align: 0,
      weight: 600,
      mono: 0,
      box: 0,
    })
    expect(picture.texts[0]!.value).toBeUndefined()
    expect(picture.texts[0]!.key.startsWith('text ')).toBe(true)
    expect(images).toEqual([picture.texts[0]!.key])
  })

  it('compiles dynamic :value, {} placeholder, empty counter label, multiline text, and all options', () => {
    const scape = makeScape({ 'control/opacity': '0.8' }, ['bpm'])
    const src = `(stack
      (text "BPM {}" :value bpm :digits 0 :size 0.12 :align -1 :weight 700 :mono 1 :box control/opacity :tint kick :repeat 0)
      (text "" :value (+ 10 (* 2 bars)) :digits 2 :mono 1)
      (text "ACT II\\nTHE QUIET SEA" :align 1 :box 0.75 :tint (+ 0.5 (* 0.5 x)) :repeat (> y 0)))`
    const picture = compilePicture(parse(src), scape, [], [])

    expect(picture.texts).toHaveLength(3)
    expect(picture.texts[0]).toMatchObject({
      index: 0,
      content: 'BPM {}',
      value: 'bpm',
      digits: 0,
      size: 0.12,
      align: -1,
      weight: 700,
      mono: 1,
      box: 'control/opacity',
    })
    expect(picture.texts[1]).toMatchObject({
      index: 1,
      content: '',
      value: ['+', 10, ['*', 2, 'bars']],
      digits: 2,
      mono: 1,
    })
    expect(picture.texts[2]).toMatchObject({
      index: 2,
      content: 'ACT II\nTHE QUIET SEA',
      align: 1,
      box: 0.75,
    })
    expect(picture.texts[2]!.value).toBeUndefined()

    // Shader-side :tint and :repeat may use signals and pixel position.
    expect(picture.wgsl).toContain('imageLayer(p, tex0, u.img[0], 0.0, 0.0, u.hits.x, 0.0)')
    expect(picture.wgsl).toContain(
      'imageLayer(p, tex2, u.img[2], 0.0, select(0.0, 1.0, p.y > 0.0), (0.5 + (0.5 * p.x)), 0.0)',
    )
    expect(isBalanced(`${LIB_WGSL}\n${picture.wgsl}\n${POST_WGSL}`)).toBe(true)
  })

  it('deduplicates identical TextUse keys and shares textures even when GPU :tint or :repeat differs', () => {
    const images: string[] = []
    const picture = compilePicture(
      parse(`(stack
        (text "PULSE" :size 0.18 :box 0.5)
        (move 0.1 -0.2 (text "PULSE" :size 0.18 :box 0.5 :tint 1 :repeat 1))
        (text "PULSE" :size 0.18 :box 0.5 :value 0))`),
      makeScape(),
      [],
      images,
    )
    // First two share tex0; third has `:value 0` (distinct from omitted `:value`), so it gets tex1.
    expect(picture.texts).toHaveLength(2)
    expect(picture.texts[0]!.index).toBe(0)
    expect(picture.texts[1]!.index).toBe(1)
    expect(images).toHaveLength(2)
    expect(picture.wgsl).toContain('imageLayer(p, tex0, u.img[0], 0.0, 0.0, 0.0, 0.0)')
    expect(picture.wgsl).toContain('imageLayer(p, tex0, u.img[0], 0.0, 1.0, 1.0, 0.0)')
    expect(picture.wgsl).toContain('imageLayer(p, tex1, u.img[1], 0.0, 0.0, 0.0, 0.0)')
  })

  it('preserves pre-allocated texture slots across compiles and enforces MAX_IMAGES = 12', () => {
    expect(MAX_IMAGES).toBe(12)
    expect(LIB_WGSL).toContain('img: array<vec4f, 12>')
    for (let i = 0; i < MAX_IMAGES; i++) {
      expect(LIB_WGSL).toContain(`@group(0) @binding(${2 + i}) var tex${i}: texture_2d_array<f32>;`)
    }
    expect(LIB_WGSL).toContain('@group(0) @binding(14) var lastFrame: texture_2d<f32>;')

    const first = compilePicture(parse('(text "TITLE")'), makeScape(), [], [])
    const existingKey = first.texts[0]!.key
    const places = Array.from({ length: MAX_IMAGES }, (_, i) => (i === 11 ? existingKey : ''))
    const second = compilePicture(parse('(text "TITLE")'), makeScape(), [], places)
    expect(second.texts[0]!.index).toBe(11)
    expect(second.wgsl).toContain('imageLayer(p, tex11, u.img[11], 0.0, 0.0, 0.0, 0.0)')

    // Exactly 12 distinct text layers succeed and bind tex0..tex11.
    const twelve = `(stack ${Array.from({ length: MAX_IMAGES }, (_, i) => `(text "CARD ${i}")`).join(' ')})`
    const full = compilePicture(parse(twelve), makeScape(), [], [])
    expect(full.texts).toHaveLength(12)
    expect(full.images).toHaveLength(12)
    expect(full.wgsl).toContain('imageLayer(p, tex0, u.img[0], 0.0, 0.0, 0.0, 0.0)')
    expect(full.wgsl).toContain('imageLayer(p, tex11, u.img[11], 0.0, 0.0, 0.0, 0.0)')
    expect(isBalanced(`${LIB_WGSL}\n${full.wgsl}\n${POST_WGSL}`)).toBe(true)

    // 13 distinct text layers exceeds MAX_IMAGES (12).
    const tooMany = `(stack ${Array.from({ length: MAX_IMAGES + 1 }, (_, i) => `(text "CARD ${i}")`).join(' ')})`
    expect(() => compilePicture(parse(tooMany), makeScape(), [], [])).toThrow(
      /more than 12 images, models, videos, or text layers/,
    )
  })

  it('rejects pixel position (x, y, r, a) directly and indirectly on all CPU-side text options', () => {
    const scape = makeScape({ 'pos/radius': '(+ 0.1 r)' })
    const cpuOptions = ['value', 'digits', 'size', 'align', 'weight', 'mono', 'box'] as const
    for (const option of cpuOptions) {
      for (const expr of ['x', 'y', 'r', 'a', '(+ 1 x)', 'pos/radius']) {
        expect(() => compilePicture(parse(`(text "HUD" :${option} ${expr})`), scape, [], [])).toThrow(
          /does not use the position/,
        )
      }
    }
  })

  it('rejects non-text first argument, wrong arity, unknown options, invalid values, and >256 char strings', () => {
    const scape = makeScape({ 'scene/bg': '(mosaic)' })
    expect(() => compilePicture(parse('(text)'), scape, [], [])).toThrow(LispError)
    expect(() => compilePicture(parse('(text 42)'), scape, [], [])).toThrow(/quoted text/)
    expect(() => compilePicture(parse('(text kick)'), scape, [], [])).toThrow(/quoted text/)
    expect(() => compilePicture(parse('(text (mosaic))'), scape, [], [])).toThrow(/quoted text/)
    expect(() => compilePicture(parse('(text "A" "B")'), scape, [], [])).toThrow(/plain arguments/)
    expect(() => compilePicture(parse('(text "HI" :color 1)'), scape, [], [])).toThrow(/has no ":color"/)
    expect(() => compilePicture(parse('(text "HI" :size 0.1 :size 0.2)'), scape, [], [])).toThrow(/occurs twice/)
    expect(() => compilePicture(parse('(text "HI" :value "120")'), scape, [], [])).toThrow(/must be a number/)
    expect(() => compilePicture(parse('(text "HI" :value scene/bg)'), scape, [], [])).toThrow(/must be a number/)
    expect(() => compilePicture(parse('(text "HI" :size unknown-entry)'), scape, [], [])).toThrow(/must be a number/)

    // Exact boundary at MAX_TEXT_LENGTH = 256.
    const exact = 'A'.repeat(MAX_TEXT_LENGTH)
    expect(compilePicture(parse(`(text "${exact}")`), scape, [], []).texts[0]!.content).toBe(exact)
    const tooLong = 'A'.repeat(MAX_TEXT_LENGTH + 1)
    expect(() => compilePicture(parse(`(text "${tooLong}")`), scape, [], [])).toThrow(/exceeds 256/)
  })

  it('composes natively with stack, move, rotate, zoom, fade, bright, hue, swirl, warp, and add', () => {
    const expr = `(stack
      (mosaic)
      (fade (ease kick) (move 0 -0.65 (text "SUBTITLE" :size 0.09 :box 0.8)))
      (bright 1.2 (hue (* 0.1 time) (rotate 0.05 (zoom 1.1 (text "TITLE" :tint 1)))))
      (add (swirl 0.2 (warp 0.1 (text "BAR {}" :value bars :mono 1)))))`
    const picture = compilePicture(parse(expr), makeScape(), [], [])
    expect(picture.texts).toHaveLength(3)
    expect(picture.wgsl).toContain('over(sum,')
    expect(picture.wgsl).toContain('rot(0.05)')
    expect(picture.wgsl).toContain('swirl(p, 0.2)')
    expect(picture.wgsl).toContain('warpBy(p, 0.1)')
    expect(picture.wgsl).toContain('hueTurn(')
    expect(isBalanced(`${LIB_WGSL}\n${picture.wgsl}\n${POST_WGSL}`)).toBe(true)
  })

  it('advertises layer/text@1 in capabilities, inspector controls, and grammar vocabulary', () => {
    expect(playerProfile('full').has('layer/text@1')).toBe(true)
    expect(playerProfile('audio-only').has('layer/text@1')).toBe(false)
    expect(usage({ picture: '(stack (mosaic) (text "HELLO" :value bars))' })).toEqual([
      'layer/mosaic@1',
      'layer/stack@1',
      'layer/text@1',
    ])

    const inv = inspect({
      'control/gain': '0.5',
      picture: '(text "control/missing" :value control/gain :box 0.7)',
    })
    expect(inv.entries.picture?.fault).toBeUndefined()
    // Quoted literal text is never treated as an entry link; :value dependency is tracked.
    expect(inv.entries.picture?.reads).toEqual(['control/gain'])
    expect(inv.entries.picture?.missing).toEqual([])
    const textControls = controlsOf(inv).filter((c) => c.entry === 'picture')
    expect(textControls.map((c) => c.key)).toEqual(
      expect.arrayContaining(['digits', 'size', 'align', 'weight', 'mono', 'box', 'tint', 'repeat', 'value']),
    )
    const sizeControl = textControls.find((c) => c.key === 'size')!
    expect(sourceOf('(text "HELLO")').change('', 0.2, sizeControl.insert)).toBe('(text "HELLO" :size 0.2)')

    const vocab = grammar('number').vocabulary
    expect(vocab.capabilities).toContain('layer/text@1')
    expect(vocab.layers.text?.defaults).toEqual({
      digits: 0,
      size: 0.14,
      align: 0,
      weight: 600,
      mono: 0,
      box: 0,
      tint: 0,
      repeat: 0,
    })
    expect(() => checkGrammar('[{"layer":"text"}]', 'picture')).toThrow(/grammar/)
  })

  it('has zero collisions with any entry name or bare word across all 15 Scapes in pal-corpus-v1.json', () => {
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

    const collisions: string[] = []
    function visit(branch: string, entryName: string, ast: Ast): void {
      if (typeof ast === 'string' && ast === 'text') collisions.push(`${branch}:${entryName} uses word "text"`)
      else if (isList(ast)) for (const item of ast) visit(branch, entryName, item)
    }
    for (const [branch, texts] of branches) {
      for (const [name, source] of Object.entries(texts)) {
        if (name === 'text' || name === 'words/text') collisions.push(`${branch}:${name}`)
        try {
          visit(branch, name, parse(source))
        } catch {
          /* Ignore invalid corpus entries */
        }
      }
    }
    expect(collisions).toEqual([])
  })
})
