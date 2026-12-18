import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LAYERS, VOICES } from '@xpscapes/plugins'
import { check as checkGrammar } from '../../grammar/_domain/grammar.ts'
import { inspect } from '../../scape/_domain/inspect.ts'
import { shadowed, songWords } from '../../scape/_domain/resolve.ts'
import { compilePicture, type Scape } from './compile.ts'
import { evalNumber, type Scope } from './eval.ts'
import { CONSTANTS, OPS, PLACES, SIGNALS } from './ops.ts'
import { isList, LispError, parse, type Ast } from './parse.ts'

const NEW_OPS = [
  'sawtooth',
  'square',
  'pulse-wave',
  'gate',
  'remap',
  'ease',
  'ease-in',
  'ease-out',
  'quant',
  'sd-circle',
  'sd-box',
  'sd-ring',
  'sd-seg',
  'smin',
  'stroke',
  'fill',
] as const

const WGSL_BUILTINS = new Set([
  'abs',
  'atan2',
  'clamp',
  'cos',
  'dot',
  'exp',
  'floor',
  'fract',
  'length',
  'max',
  'min',
  'mix',
  'pow',
  'select',
  'sin',
  'smoothstep',
  'sqrt',
  'step',
  'vec2f',
  'vec3f',
  'vec4f',
])

const LIB_WGSL = readFileSync(join(import.meta.dirname, '../../../../../plugins/visuals/lib.wgsl'), 'utf8')
const POST_WGSL = readFileSync(
  join(import.meta.dirname, '../../../../../../apps/player/src/modules/visual/post.wgsl'),
  'utf8',
)
const CORPUS_PATH = join(import.meta.dirname, '../../../../test-vectors/pal-corpus-v1.json')

function evalExpr(source: string, signals: Record<string, number> = {}, entries: Record<string, string> = {}): number {
  const forms = new Map(Object.entries(entries).map(([name, text]) => [name, parse(text)]))
  const scope: Scope = { signals, lookup: (name) => forms.get(name) }
  return evalNumber(parse(source), scope)
}

function makeScape(entries: Record<string, string> = {}): Scape {
  const forms = new Map(Object.entries(entries).map(([name, text]) => [name, parse(text)]))
  return {
    lookup: (name) => forms.get(name),
    isImage: () => false,
    isModel: () => false,
    isVideo: () => false,
    isWord: () => false,
  }
}

/** Parse top-level `fn name(arg1: T, ...)` signatures from `lib.wgsl`. */
function wgslFunctions(source: string): Map<string, number> {
  const map = new Map<string, number>()
  for (const match of source.matchAll(/^fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)/gm)) {
    const params = match[2]!.trim()
    const count = params === '' ? 0 : params.split(',').filter((part) => part.trim() !== '').length
    map.set(match[1]!, count)
  }
  return map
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

describe('Standard Library v1: waves & envelopes', () => {
  it('evaluates sawtooth as a 0..1 rising ramp over fract(x)', () => {
    expect(evalExpr('(sawtooth 0)')).toBe(0)
    expect(evalExpr('(sawtooth 0.25)')).toBeCloseTo(0.25)
    expect(evalExpr('(sawtooth 1)')).toBe(0)
    expect(evalExpr('(sawtooth 2.75)')).toBeCloseTo(0.75)
    expect(evalExpr('(sawtooth -0.25)')).toBeCloseTo(0.75)
    expect(evalExpr('(sawtooth -1)')).toBe(0)
  })

  it('evaluates square at 50% duty cycle', () => {
    expect(evalExpr('(square 0)')).toBe(1)
    expect(evalExpr('(square 0.499)')).toBe(1)
    expect(evalExpr('(square 0.5)')).toBe(0)
    expect(evalExpr('(square 0.999)')).toBe(0)
    expect(evalExpr('(square 1)')).toBe(1)
    expect(evalExpr('(square -0.25)')).toBe(0)
    expect(evalExpr('(square -0.75)')).toBe(1)
  })

  it('evaluates pulse-wave with clamped duty width and matches square at 0.5', () => {
    expect(evalExpr('(pulse-wave 0 0.25)')).toBe(1)
    expect(evalExpr('(pulse-wave 0.24 0.25)')).toBe(1)
    expect(evalExpr('(pulse-wave 0.25 0.25)')).toBe(0)
    expect(evalExpr('(pulse-wave 0.9 0.25)')).toBe(0)
    expect(evalExpr('(pulse-wave -0.8 0.25)')).toBe(1)
    expect(evalExpr('(pulse-wave -0.7 0.25)')).toBe(0)
    // Clamping width to [0, 1]
    expect(evalExpr('(pulse-wave 0 0)')).toBe(0)
    expect(evalExpr('(pulse-wave 0 -0.5)')).toBe(0)
    expect(evalExpr('(pulse-wave 0.999 1)')).toBe(1)
    expect(evalExpr('(pulse-wave 0.999 2.5)')).toBe(1)
    for (const x of [-1.75, -0.5, -0.1, 0, 0.25, 0.49, 0.5, 0.75, 1.1]) {
      expect(evalExpr(`(pulse-wave ${x} 0.5)`)).toBe(evalExpr(`(square ${x})`))
    }
  })

  it('evaluates gate as x >= threshold', () => {
    expect(evalExpr('(gate 0.5 0.5)')).toBe(1)
    expect(evalExpr('(gate 0.6 0.5)')).toBe(1)
    expect(evalExpr('(gate 0.499 0.5)')).toBe(0)
    expect(evalExpr('(gate -1 -2)')).toBe(1)
    expect(evalExpr('(gate -2 -1)')).toBe(0)
    expect(evalExpr('(gate 0 0)')).toBe(1)
  })
})

describe('Standard Library v1: curves & shaping', () => {
  it('remaps linearly, clamps ends, supports inverted ranges, and guards zero span', () => {
    expect(evalExpr('(remap 0.5 0 1 10 20)')).toBeCloseTo(15)
    expect(evalExpr('(remap -2 0 1 10 20)')).toBe(10)
    expect(evalExpr('(remap 4 0 1 10 20)')).toBe(20)
    // Inverted output range
    expect(evalExpr('(remap 0.25 0 1 100 0)')).toBeCloseTo(75)
    // Inverted input range
    expect(evalExpr('(remap 0.25 1 0 0 100)')).toBeCloseTo(75)
    expect(evalExpr('(remap 2 1 0 0 100)')).toBe(0)
    expect(evalExpr('(remap -1 1 0 0 100)')).toBe(100)
    // Degenerate zero-span input never produces NaN
    expect(evalExpr('(remap 0.5 0.5 0.5 10 20)')).toBe(20)
    expect(evalExpr('(remap 0.4 0.5 0.5 10 20)')).toBe(10)
    expect(evalExpr('(remap 0.6 0.5 0.5 10 20)')).toBe(20)
    expect(Number.isFinite(evalExpr('(remap 0 0 0 0 1)'))).toBe(true)
  })

  it('evaluates smooth cubic ease with 0..1 clamping', () => {
    expect(evalExpr('(ease -5)')).toBe(0)
    expect(evalExpr('(ease 0)')).toBe(0)
    expect(evalExpr('(ease 0.25)')).toBeCloseTo(0.15625)
    expect(evalExpr('(ease 0.5)')).toBeCloseTo(0.5)
    expect(evalExpr('(ease 0.75)')).toBeCloseTo(0.84375)
    expect(evalExpr('(ease 1)')).toBe(1)
    expect(evalExpr('(ease 5)')).toBe(1)
  })

  it('evaluates ease-in and ease-out with clamping and non-positive exponent guards', () => {
    expect(evalExpr('(ease-in -1 2)')).toBe(0)
    expect(evalExpr('(ease-in 0 2)')).toBe(0)
    expect(evalExpr('(ease-in 0.5 2)')).toBeCloseTo(0.25)
    expect(evalExpr('(ease-in 0.5 3)')).toBeCloseTo(0.125)
    expect(evalExpr('(ease-in 0.25 0.5)')).toBeCloseTo(0.5)
    expect(evalExpr('(ease-in 2 2)')).toBe(1)

    expect(evalExpr('(ease-out -1 2)')).toBe(0)
    expect(evalExpr('(ease-out 0 2)')).toBe(0)
    expect(evalExpr('(ease-out 0.5 2)')).toBeCloseTo(0.75)
    expect(evalExpr('(ease-out 0.5 3)')).toBeCloseTo(0.875)
    expect(evalExpr('(ease-out 1 2)')).toBe(1)
    expect(evalExpr('(ease-out 2 2)')).toBe(1)

    // Symmetry: ease-out(t, p) == 1 - ease-in(1 - t, p)
    for (const t of [0, 0.15, 0.5, 0.85, 1]) {
      expect(evalExpr(`(ease-out ${t} 2.5)`)).toBeCloseTo(1 - evalExpr(`(ease-in ${1 - t} 2.5)`))
    }

    // Non-positive exponent guards never produce Infinity or NaN
    expect(evalExpr('(ease-in 0 0)')).toBe(1)
    expect(evalExpr('(ease-in 0 -2)')).toBe(1)
    expect(evalExpr('(ease-in 0.5 -2)')).toBe(1)
    expect(evalExpr('(ease-out 1 0)')).toBe(0)
    expect(evalExpr('(ease-out 1 -2)')).toBe(0)
    expect(evalExpr('(ease-out 0.5 -2)')).toBe(0)
  })

  it('quantizes into steps and passes through safely when steps <= 0', () => {
    expect(evalExpr('(quant 0 4)')).toBe(0)
    expect(evalExpr('(quant 0.24 4)')).toBe(0)
    expect(evalExpr('(quant 0.25 4)')).toBeCloseTo(0.25)
    expect(evalExpr('(quant 0.74 4)')).toBeCloseTo(0.5)
    expect(evalExpr('(quant 0.99 4)')).toBeCloseTo(0.75)
    expect(evalExpr('(quant 1 4)')).toBe(1)
    expect(evalExpr('(quant -0.1 4)')).toBeCloseTo(-0.25)
    // Zero-division and negative-step guards
    expect(evalExpr('(quant 0.37 0)')).toBeCloseTo(0.37)
    expect(evalExpr('(quant 0.37 -4)')).toBeCloseTo(0.37)
  })
})

describe('Standard Library v1: 2D SDF primitives & smooth blending', () => {
  it('computes exact 2D circle SDF', () => {
    expect(evalExpr('(sd-circle 0 0 0.5)')).toBeCloseTo(-0.5)
    expect(evalExpr('(sd-circle 0.5 0 0.5)')).toBeCloseTo(0)
    expect(evalExpr('(sd-circle 0 -0.5 0.5)')).toBeCloseTo(0)
    expect(evalExpr('(sd-circle 3 4 2)')).toBeCloseTo(3)
    expect(evalExpr('(sd-circle 3 4 0)')).toBeCloseTo(5)
  })

  it('computes exact Inigo Quilez 2D box SDF', () => {
    // Interior: negative distance to closest edge
    expect(evalExpr('(sd-box 0 0 0.4 0.2)')).toBeCloseTo(-0.2)
    expect(evalExpr('(sd-box 0.35 0 0.4 0.2)')).toBeCloseTo(-0.05)
    // Boundary: edge and corner
    expect(evalExpr('(sd-box 0.4 0.1 0.4 0.2)')).toBeCloseTo(0)
    expect(evalExpr('(sd-box 0.4 0.2 0.4 0.2)')).toBeCloseTo(0)
    // Exterior: facing edge vs facing corner
    expect(evalExpr('(sd-box 0.7 0.1 0.4 0.2)')).toBeCloseTo(0.3)
    expect(evalExpr('(sd-box 0.7 0.6 0.4 0.2)')).toBeCloseTo(0.5)
    // Four-quadrant symmetry
    for (const [sx, sy] of [
      [1, 1],
      [-1, 1],
      [1, -1],
      [-1, -1],
    ] as const) {
      expect(evalExpr(`(sd-box ${sx * 0.7} ${sy * 0.6} 0.4 0.2)`)).toBeCloseTo(0.5)
    }
    // Zero-extent box reduces to distance to origin
    expect(evalExpr('(sd-box 3 4 0 0)')).toBeCloseTo(5)
  })

  it('computes exact 2D ring SDF', () => {
    expect(evalExpr('(sd-ring 0.5 0 0.5 0.05)')).toBeCloseTo(-0.05)
    expect(evalExpr('(sd-ring 0.45 0 0.5 0.05)')).toBeCloseTo(0)
    expect(evalExpr('(sd-ring 0.55 0 0.5 0.05)')).toBeCloseTo(0)
    expect(evalExpr('(sd-ring 0.75 0 0.5 0.05)')).toBeCloseTo(0.2)
    expect(evalExpr('(sd-ring 0 0 0.5 0.05)')).toBeCloseTo(0.45)
  })

  it('computes exact 2D line-segment SDF including degenerate a == b', () => {
    expect(evalExpr('(sd-seg 0 0 -1 0 1 0)')).toBeCloseTo(0)
    expect(evalExpr('(sd-seg 0 0.5 -1 0 1 0)')).toBeCloseTo(0.5)
    expect(evalExpr('(sd-seg -4 4 -1 0 1 0)')).toBeCloseTo(5)
    expect(evalExpr('(sd-seg 4 -4 -1 0 1 0)')).toBeCloseTo(5)
    expect(evalExpr('(sd-seg 0 1 0 0 1 1)')).toBeCloseTo(Math.SQRT1_2)
    // Degenerate zero-length segment a == b never produces NaN
    expect(evalExpr('(sd-seg 3 4 0 0 0 0)')).toBeCloseTo(5)
    expect(evalExpr('(sd-seg 1 2 1 2 1 2)')).toBe(0)
  })

  it('computes polynomial smooth minimum smin and guards k <= 0', () => {
    // k <= 0 falls back cleanly to exact min(a, b) with zero NaN
    expect(evalExpr('(smin 0.2 0.5 0)')).toBe(0.2)
    expect(evalExpr('(smin 0.5 0.2 0)')).toBe(0.2)
    expect(evalExpr('(smin 0.2 0.5 -0.3)')).toBe(0.2)
    // Outside blend band |a - b| >= k: exact min
    expect(evalExpr('(smin 0.1 0.9 0.2)')).toBeCloseTo(0.1)
    // Equal values: a - k / 4
    expect(evalExpr('(smin 0.5 0.5 0.4)')).toBeCloseTo(0.4)
    // Inside blend band: symmetric and strictly below min(a, b)
    const ab = evalExpr('(smin 0.3 0.45 0.4)')
    const ba = evalExpr('(smin 0.45 0.3 0.4)')
    expect(ab).toBe(ba)
    expect(ab).toBeLessThan(0.3)
  })

  it('computes anti-aliased stroke and fill masks with zero/negative width guards', () => {
    expect(evalExpr('(stroke 0 0.1)')).toBe(1)
    expect(evalExpr('(stroke 0.05 0.1)')).toBeCloseTo(0.5)
    expect(evalExpr('(stroke -0.05 0.1)')).toBeCloseTo(0.5)
    expect(evalExpr('(stroke 0.1 0.1)')).toBe(0)
    expect(evalExpr('(stroke -0.2 0.1)')).toBe(0)
    // Zero and negative width guards
    expect(evalExpr('(stroke 0 0)')).toBe(1)
    expect(evalExpr('(stroke 1 0)')).toBe(0)
    expect(evalExpr('(stroke 0 -0.1)')).toBe(1)
    expect(evalExpr('(stroke 1 -0.1)')).toBe(0)

    expect(evalExpr('(fill -0.05 0.05)')).toBe(1)
    expect(evalExpr('(fill -1 0.05)')).toBe(1)
    expect(evalExpr('(fill 0 0.05)')).toBeCloseTo(0.5)
    expect(evalExpr('(fill 0.05 0.05)')).toBe(0)
    expect(evalExpr('(fill 1 0.05)')).toBe(0)
    // Zero and negative edge guards
    expect(evalExpr('(fill -1 0)')).toBe(1)
    expect(evalExpr('(fill 0 0)')).toBeCloseTo(0.5)
    expect(evalExpr('(fill 1 0)')).toBe(0)
    expect(evalExpr('(fill -1 -0.1)')).toBe(1)
    expect(evalExpr('(fill 1 -0.1)')).toBe(0)
  })

  it('rejects wrong argument counts for every new op', () => {
    for (const name of NEW_OPS) {
      const op = OPS[name]!
      const tooFew = Array.from({ length: op.min - 1 }, () => '1').join(' ')
      const tooMany = Array.from({ length: op.max + 1 }, () => '1').join(' ')
      expect(() => evalExpr(`(${name}${tooFew ? ' ' + tooFew : ''})`)).toThrow(LispError)
      expect(() => evalExpr(`(${name} ${tooMany})`)).toThrow(LispError)
    }
  })
})

describe('Standard Library v1: WGSL compilation, composition & corpus safety', () => {
  it('compiles every new op to valid WGSL referencing only builtins or lib.wgsl helpers', () => {
    const helpers = wgslFunctions(LIB_WGSL)
    const scape = makeScape()
    const samples: Record<(typeof NEW_OPS)[number], { expr: string; expectSubstr: string }> = {
      sawtooth: { expr: '(sawtooth beat)', expectSubstr: 'fract(u.beat.x)' },
      square: { expr: '(square beat)', expectSubstr: 'select(0.0, 1.0, fract(u.beat.x) < 0.5)' },
      'pulse-wave': {
        expr: '(pulse-wave beat 0.25)',
        expectSubstr: 'select(0.0, 1.0, fract(u.beat.x) < clamp(0.25, 0.0, 1.0))',
      },
      gate: { expr: '(gate kick 0.5)', expectSubstr: 'select(0.0, 1.0, u.hits.x >= 0.5)' },
      remap: { expr: '(remap x -1 1 0 1)', expectSubstr: 'remapVal(p.x, -1.0, 1.0, 0.0, 1.0)' },
      ease: { expr: '(ease beat)', expectSubstr: 'smoothstep(0.0, 1.0, u.beat.x)' },
      'ease-in': { expr: '(ease-in beat 2)', expectSubstr: 'easeIn(u.beat.x, 2.0)' },
      'ease-out': { expr: '(ease-out beat 2)', expectSubstr: 'easeOut(u.beat.x, 2.0)' },
      quant: { expr: '(quant x 8)', expectSubstr: 'quantVal(p.x, 8.0)' },
      'sd-circle': { expr: '(sd-circle x y 0.3)', expectSubstr: 'sdCircle(vec2f(p.x, p.y), 0.3)' },
      'sd-box': { expr: '(sd-box x y 0.4 0.2)', expectSubstr: 'sdBox(vec2f(p.x, p.y), vec2f(0.4, 0.2))' },
      'sd-ring': { expr: '(sd-ring x y 0.5 0.04)', expectSubstr: 'sdRing(vec2f(p.x, p.y), 0.5, 0.04)' },
      'sd-seg': {
        expr: '(sd-seg x y -0.5 0 0.5 0)',
        expectSubstr: 'sdSeg(vec2f(p.x, p.y), vec2f(-0.5, 0.0), vec2f(0.5, 0.0))',
      },
      smin: { expr: '(smin r 0.5 0.1)', expectSubstr: 'sminVal(length(p), 0.5, 0.1)' },
      stroke: {
        expr: '(stroke (sd-circle x y 0.3) 0.02)',
        expectSubstr: 'sdfStroke(sdCircle(vec2f(p.x, p.y), 0.3), 0.02)',
      },
      fill: { expr: '(fill (sd-circle x y 0.3) 0.01)', expectSubstr: 'sdfFill(sdCircle(vec2f(p.x, p.y), 0.3), 0.01)' },
    }

    for (const name of NEW_OPS) {
      const { expr, expectSubstr } = samples[name]
      const compiled = compilePicture(parse(expr), scape, [], [])
      expect(compiled.wgsl).toContain(expectSubstr)
      const fullShader = `${LIB_WGSL}\n${compiled.wgsl}\n${POST_WGSL}`
      expect(isBalanced(fullShader)).toBe(true)
      expect(compiled.wgsl).not.toMatch(/\b(NaN|Infinity|undefined)\b/)

      // Verify every helper call in OPS[name].wgsl exists in WGSL builtins or lib.wgsl with exact arity
      const argTokens = Array.from({ length: OPS[name]!.min }, (_, i) => `${i + 1}.0`)
      const emitted = OPS[name]!.wgsl(...argTokens)
      for (const call of emitted.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
        const fnName = call[1]!
        expect(WGSL_BUILTINS.has(fnName) || helpers.has(fnName)).toBe(true)
      }
    }

    // Check exact parameter counts for all new lib.wgsl helpers
    expect(helpers.get('remapVal')).toBe(5)
    expect(helpers.get('easeIn')).toBe(2)
    expect(helpers.get('easeOut')).toBe(2)
    expect(helpers.get('quantVal')).toBe(2)
    expect(helpers.get('sdCircle')).toBe(2)
    expect(helpers.get('sdBox')).toBe(2)
    expect(helpers.get('sdRing')).toBe(3)
    expect(helpers.get('sdSeg')).toBe(3)
    expect(helpers.get('sminVal')).toBe(3)
    expect(helpers.get('sdfStroke')).toBe(2)
    expect(helpers.get('sdfFill')).toBe(2)
  })

  it('compiles declarative 2D SDF layers with shade, fade, rgb, light, tile, rotate, and words', () => {
    const entries = {
      'control/pulse': '(remap (ease-out (sawtooth (* 0.25 bars)) 2) 0 1 0.15 0.45)',
      'words/orb':
        '(define orb :size (range 0.05 0.8 0.3 0.01) :edge (range 0.001 0.1 0.01 0.001) (fill (sd-circle x y size) edge))',
      picture: `(stack
        (shade 0.1)
        (fade (fill (smin (sd-circle (- x 0.2) y control/pulse) (sd-box (+ x 0.2) y 0.2 0.2) 0.12) 0.01) (mosaic))
        (tile 4 (rotate (* 0.5 time) (shade 0.8 (orb :size 0.25))))
        (rgb 1 0.8 0.2 (stroke (sd-ring x y 0.45 0.02) 0.015))
        (light (* (+ 0.2 (ease kick)) (stroke (sd-seg x y -0.5 -0.3 0.5 0.3) 0.02))))`,
    }
    const scape = makeScape(entries)
    const slots: string[] = []
    const picture = compilePicture(parse(entries.picture), scape, slots, [])
    expect(slots).toEqual(['control/pulse'])
    expect(picture.wgsl).toContain(
      'sminVal(sdCircle(vec2f((p.x - 0.2), p.y), u.k[0].x), sdBox(vec2f((p.x + 0.2), p.y), vec2f(0.2, 0.2)), 0.12)',
    )
    expect(picture.wgsl).toContain('sdfFill(sdCircle(vec2f(p.x, p.y), 0.25), 0.01)')
    expect(picture.wgsl).toContain('sdfStroke(sdRing(vec2f(p.x, p.y), 0.45, 0.02), 0.015)')
    expect(picture.wgsl).toContain('sdfStroke(sdSeg(vec2f(p.x, p.y), vec2f(-0.5, -0.3), vec2f(0.5, 0.3)), 0.02)')
    expect(picture.wgsl).toContain('fn root(p: vec2f) -> vec3f')
    expect(isBalanced(`${LIB_WGSL}\n${picture.wgsl}\n${POST_WGSL}`)).toBe(true)

    // Inspector finds zero missing references and zero faults
    const inv = inspect(entries)
    expect(inv.entries.picture?.missing).toEqual([])
    expect(inv.entries.picture?.fault).toBeUndefined()
    expect(inv.entries['control/pulse']?.missing).toEqual([])
    expect(inv.entries['control/pulse']?.signals).toEqual(['bars'])
    expect(inv.entries['words/orb']?.missing).toEqual([])
    expect(inv.entries['words/orb']?.fault).toBeUndefined()

    // Position-dependent SDF entry is rejected from uniform slot, signal-only curve is allowed
    const withPosEntry = makeScape({ 'control/mask': '(fill (sd-circle x y 0.3) 0.01)' })
    expect(() => compilePicture(parse('(mist control/mask)'), withPosEntry, [], [])).toThrow(/position/)
  })

  it('offers all 16 new ops (including 5-arg remap and 6-arg sd-seg) in constrained grammar', () => {
    for (const name of NEW_OPS) {
      const args = Array.from({ length: OPS[name]!.min }, (_, i) => i + 1)
      expect(checkGrammar(JSON.stringify([name, ...args]), 'number').source).toBe(`(${name} ${args.join(' ')})`)
    }
  })

  it('has zero collisions with VOICES, LAYERS, SIGNALS, PLACES, CONSTANTS, step, or any of the 15 Scapes', () => {
    expect('saw' in OPS).toBe(false)
    expect('saw' in VOICES).toBe(true)
    expect('step' in OPS).toBe(false)

    for (const name of NEW_OPS) {
      expect(name in VOICES).toBe(false)
      expect(name in LAYERS).toBe(false)
      expect(name in SIGNALS).toBe(false)
      expect(name in PLACES).toBe(false)
      expect(name in CONSTANTS).toBe(false)
    }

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

    const newSet = new Set<string>(NEW_OPS)
    for (const [, texts] of branches) {
      const forms = new Map<string, Ast>()
      for (const [name, text] of Object.entries(texts)) {
        try {
          forms.set(name, parse(text))
        } catch {
          /* Keep corpus parsing resilient as in agreement.test.ts. */
        }
      }
      const song = songWords((n) => forms.get(n))
      expect(shadowed(forms.keys(), song)).toEqual([])
      for (const entryName of forms.keys()) {
        expect(newSet.has(entryName)).toBe(false)
        if (entryName.startsWith('words/')) {
          expect(newSet.has(entryName.slice('words/'.length))).toBe(false)
        }
      }
      for (const part of song) {
        expect(newSet.has(part)).toBe(false)
      }
      // Verify no existing call head in any corpus AST collides with a new op
      const walkHeads = (ast: Ast): void => {
        if (!isList(ast)) return
        if (typeof ast[0] === 'string') expect(newSet.has(ast[0])).toBe(false)
        for (const item of ast) walkHeads(item)
      }
      for (const form of forms.values()) walkHeads(form)
    }
  })
})
