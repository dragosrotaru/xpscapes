import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LAYERS, VOICES } from '../index.ts'
import { check as checkGrammar } from '../../scape-core/src/modules/grammar/_domain/grammar.ts'
import { compilePicture, compilePictureGlsl, type Scape } from '../../scape-core/src/modules/lisp/_domain/compile.ts'
import { CONSTANTS, OPS, PLACES, SIGNALS } from '../../scape-core/src/modules/lisp/_domain/ops.ts'
import { LispError, parse } from '../../scape-core/src/modules/lisp/_domain/parse.ts'
import { playerProfile, usage } from '../../scape-core/src/modules/scape/_domain/capabilities.ts'
import { controlsOf, inspect } from '../../scape-core/src/modules/scape/_domain/inspect.ts'
import { layerDefaults } from './defaults.ts'
import { layers } from './index.ts'

const LIB_WGSL = readFileSync(join(import.meta.dirname, 'lib.wgsl'), 'utf8')
const LIB_GLSL = readFileSync(join(import.meta.dirname, 'lib.glsl'), 'utf8')
const POST_WGSL = readFileSync(join(import.meta.dirname, '../../../apps/player/src/modules/visual/post.wgsl'), 'utf8')

const EMPTY_SCAPE: Scape = {
  lookup: () => undefined,
  isImage: () => false,
  isModel: () => false,
  isVideo: () => false,
  isWord: () => false,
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

const PROCEDURAL_LAYERS = ['particles', 'stars', 'ribbons', 'grid'] as const

describe('procedural GPU visual layers (particles, stars, ribbons, grid)', () => {
  it('registers all four layers with expected defaults and zero namespace collisions', () => {
    for (const name of PROCEDURAL_LAYERS) {
      expect(name in layers).toBe(true)
      expect(name in LAYERS).toBe(true)
      expect(name in VOICES).toBe(false)
      expect(name in OPS).toBe(false)
      expect(name in SIGNALS).toBe(false)
      expect(name in PLACES).toBe(false)
      expect(name in CONSTANTS).toBe(false)
      expect(playerProfile('full').has(`layer/${name}@1`)).toBe(true)
    }

    expect(layerDefaults.particles).toEqual({
      count: 48,
      speed: 0.6,
      size: 0.025,
      spread: 1.0,
      drift: 0.4,
      glow: 0.8,
      seed: 0,
    })
    expect(layerDefaults.stars).toEqual({ density: 1.0, speed: 0.4, twinkle: 0.6, warp: 0.0, seed: 0 })
    expect(layerDefaults.ribbons).toEqual({ count: 5, amp: 0.35, freq: 2.2, speed: 0.7, width: 0.025, glow: 0.8 })
    expect(layerDefaults.grid).toEqual({ scale: 6.0, tilt: 0.65, speed: 0.5, glow: 0.8, width: 0.03 })
  })

  it.each([
    ['particles', '(particles)', 'return particlesLayer(p, 48.0, 0.6, 0.025, 1.0, 0.4, 0.8, 0.0);'],
    ['stars', '(stars)', 'return starsLayer(p, 1.0, 0.4, 0.6, 0.0, 0.0);'],
    ['ribbons', '(ribbons)', 'return ribbonsLayer(p, 5.0, 0.35, 2.2, 0.7, 0.025, 0.8);'],
    ['grid', '(grid)', 'return gridLayer(p, 6.0, 0.65, 0.5, 0.8, 0.03);'],
  ])('compiles %s with default options cleanly via compilePicture and inspect', (name, code, expectedCall) => {
    const picture = compilePicture(parse(code), EMPTY_SCAPE, [], [])
    expect(picture.missing).toEqual([])
    expect(picture.wgsl).toContain(expectedCall)
    expect(picture.wgsl).toContain('fn root(p: vec2f) -> vec3f')
    expect(isBalanced(`${LIB_WGSL}\n${picture.wgsl}\n${POST_WGSL}`)).toBe(true)

    const inv = inspect({ picture: code })
    expect(inv.entries.picture?.fault).toBeUndefined()
    expect(inv.entries.picture?.missing).toEqual([])
    const keys = controlsOf(inv).map((c) => c.key)
    expect(keys).toEqual(Object.keys(layerDefaults[name as (typeof PROCEDURAL_LAYERS)[number]]))
    expect(usage({ picture: code })).toEqual([`layer/${name}@1`])
    expect(checkGrammar(JSON.stringify([{ layer: name }]), 'picture').used).toContain(`layer/${name}@1`)
  })

  it('compiles all four layers with reactive expressions and premultiplied RGBA stack composition', () => {
    const code = `(stack
      (shade 0.04)
      (stars :density (remap (ease level) 0 1 0.8 1.8) :speed (+ 0.4 (* 1.2 rise)) :twinkle (+ 0.5 (* 0.5 high)) :warp (+ 0.1 (* 1.1 drop)) :seed 3)
      (grid :scale 8 :tilt (+ 0.6 (* 0.08 (sin time))) :speed (+ 0.5 (* 0.9 low)) :glow (+ 0.7 (* 0.6 kick)) :width 0.028)
      (fade 0.85 (particles :count 64 :speed (+ 0.5 bass) :size (+ 0.02 (* 0.01 kick)) :spread 1.25 :drift (+ 0.3 (* 0.5 mid)) :glow 0.9 :seed 9))
      (hue (* 0.05 time) (ribbons :count 7 :amp (+ 0.3 (* 0.25 lyre)) :freq 2.5 :speed (+ 0.6 (* 0.4 level)) :width 0.022 :glow (+ 0.8 (* 0.4 bass)))))`
    const picture = compilePicture(parse(code), EMPTY_SCAPE, [], [])
    expect(picture.missing).toEqual([])
    expect(picture.wgsl).toContain('starsLayer(p,')
    expect(picture.wgsl).toContain('gridLayer(p,')
    expect(picture.wgsl).toContain('particlesLayer(p,')
    expect(picture.wgsl).toContain('ribbonsLayer(p,')
    expect(picture.wgsl).toContain('over(')
    expect(isBalanced(`${LIB_WGSL}\n${picture.wgsl}\n${POST_WGSL}`)).toBe(true)

    const inv = inspect({ picture: code })
    expect(inv.entries.picture?.fault).toBeUndefined()
    expect(inv.entries.picture?.missing).toEqual([])
    const used = usage({ picture: code })
    for (const name of PROCEDURAL_LAYERS) {
      expect(used).toContain(`layer/${name}@1`)
    }
  })

  it.each(PROCEDURAL_LAYERS)('rejects unknown :options and unexpected positional args on %s', (name) => {
    expect(() => compilePicture(parse(`(${name} :bogus 1)`), EMPTY_SCAPE, [], [])).toThrow(LispError)
    expect(() => compilePicture(parse(`(${name} :bogus 1)`), EMPTY_SCAPE, [], [])).toThrow(`"${name}" has no ":bogus"`)
    expect(() => compilePicture(parse(`(${name} :constructor 1)`), EMPTY_SCAPE, [], [])).toThrow(LispError)
    expect(() => compilePicture(parse(`(${name} 0.5)`), EMPTY_SCAPE, [], [])).toThrow(LispError)
    expect(() => compilePicture(parse(`(${name} 0.5)`), EMPTY_SCAPE, [], [])).toThrow(
      `"${name}" takes 0 plain arguments`,
    )
  })

  it('keeps struct U layout untouched and enforces safe WGSL guards in lib.wgsl', () => {
    const structMatch = LIB_WGSL.match(/struct U \{([\s\S]*?)\}/)
    expect(structMatch).not.toBeNull()
    const fields = structMatch![1]!
      .split('\n')
      .map((line) => line.replace(/\/\/.*$/, '').trim())
      .filter(Boolean)
      .map((line) => line.split(':')[0]!.trim())
    expect(fields).toEqual([
      'res_time',
      'beat',
      'hits',
      'tones',
      'levels',
      'trail',
      'look',
      'fx',
      'col0',
      'col1',
      'col2',
      'col3',
      'k',
      'img',
      'change',
    ])

    const sectionIndex = LIB_WGSL.indexOf(
      '// ---------------------------------------------------------------- Procedural layers',
    )
    expect(sectionIndex).toBeGreaterThan(0)
    const section = LIB_WGSL.slice(sectionIndex)
    expect(isBalanced(section)).toBe(true)
    expect(section).toContain('fn particlesLayer(')
    expect(section).toContain('fn starsLayer(')
    expect(section).toContain('fn ribbonsLayer(')
    expect(section).toContain('fn gridLayer(')
    // Bounded loops for mobile/WebGPU safety.
    expect(section).toContain('clamp(floor(count + 0.5), 1.0, 96.0)')
    expect(section).toContain('clamp(floor(count + 0.5), 1.0, 12.0)')
    // Zero screen-space derivative intrinsics in non-uniform branches.
    expect(section).not.toMatch(/\b(fwidth|dpdx|dpdy|dpdxFine|dpdyFine|dpdxCoarse|dpdyCoarse)\b/)
    // Zero common WGSL reserved keywords used as declarations.
    const declared = [...section.matchAll(/\b(?:let|var)\s+([a-zA-Z_][a-zA-Z0-9_]*)\b/g)].map((m) => m[1]!)
    const reserved = new Set([
      'mod',
      'type',
      'ref',
      'filter',
      'target',
      'smooth',
      'final',
      'move',
      'set',
      'get',
      'pass',
      'layout',
      'size',
      'offset',
      'from',
      'in',
      'out',
      'step',
      'sample',
    ])
    for (const ident of declared) {
      expect(reserved.has(ident)).toBe(false)
    }
  })

  it('keeps lib.glsl in strict GLSL ES 3.00 parity with lib.wgsl and compiles procedural layers cleanly', () => {
    expect(LIB_GLSL.startsWith('#version 300 es\n')).toBe(true)
    expect(LIB_GLSL).toContain('precision highp float;')
    expect(LIB_GLSL).toContain('precision highp sampler2DArray;')
    expect(isBalanced(LIB_GLSL)).toBe(true)

    // UBO field order and names match WGSL struct U identically.
    const uboMatch = LIB_GLSL.match(/layout\(std140\)\s+uniform\s+U\s*\{([\s\S]*?)\}\s*u;/)
    expect(uboMatch).not.toBeNull()
    const fields = uboMatch![1]!
      .split('\n')
      .map((line) => line.replace(/\/\/.*$/, '').trim())
      .filter(Boolean)
      .map((line) => line.replace(/^vec4\s+/, '').replace(/(?:\[\d+\])?;$/, ''))
    expect(fields).toEqual([
      'res_time',
      'beat',
      'hits',
      'tones',
      'levels',
      'trail',
      'look',
      'fx',
      'col0',
      'col1',
      'col2',
      'col3',
      'k',
      'img',
      'change',
    ])

    // Zero WGSL-only tokens or trailing commas in lib.glsl.
    const stripped = LIB_GLSL.split('\n')
      .map((line) => line.replace(/\/\/.*$/, ''))
      .join('\n')
    expect(stripped).not.toMatch(/\b(?:vec[234][fiu]|mat2x2f|fn|let|var|select|atan2|textureSample(?:Level)?)\b/)
    expect(stripped).not.toMatch(/\b(?:f32|i32|u32)\s*\(/)
    expect(stripped).not.toContain('->')
    expect(stripped).not.toMatch(/,\s*\)/)
    expect(stripped).not.toMatch(/\b(?:fwidth|dFdx|dFdy)\b/)

    // Procedural layers compile identically to GLSL ES 3.00.
    for (const name of PROCEDURAL_LAYERS) {
      const pic = compilePictureGlsl(parse(`(${name})`), EMPTY_SCAPE, [], [])
      expect(pic.missing).toEqual([])
      expect(pic.glsl).toContain(`${name}Layer(p,`)
      expect(pic.glsl).toContain('vec3 root(vec2 p)')
      expect(isBalanced(`${LIB_GLSL}\n${pic.glsl}`)).toBe(true)
    }
  })
})
