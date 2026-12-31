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

const POST_FX_LAYERS = ['bloom', 'aberration', 'vignette', 'grade', 'strobe'] as const

describe('composable post-FX visual layers (bloom, aberration, vignette, grade, strobe)', () => {
  it('registers all 5 post-FX layers with explicit layer/*@1 capabilities while keeping all 42 existing layers intact', () => {
    expect(Object.keys(LAYERS).length).toBe(47)
    for (const legacy of [
      'stack',
      'oculus',
      'rings',
      'mosaic',
      'caldarium',
      'garden',
      'particles',
      'stars',
      'ribbons',
      'grid',
      'hue',
      'tint',
      'fade',
    ]) {
      expect(legacy in LAYERS).toBe(true)
    }

    for (const name of POST_FX_LAYERS) {
      expect(name in layers).toBe(true)
      expect(name in LAYERS).toBe(true)
      expect(LAYERS[name]!.capability).toBe(`layer/${name}@1`)
      expect(LAYERS[name]!.fallback).toEqual({ mode: 'passthrough-child', childIndex: 0 })
      expect(name in VOICES).toBe(false)
      expect(name in OPS).toBe(false)
      expect(name in SIGNALS).toBe(false)
      expect(name in PLACES).toBe(false)
      expect(name in CONSTANTS).toBe(false)
      expect(playerProfile('full').has(`layer/${name}@1`)).toBe(true)
    }

    expect(layerDefaults.bloom).toEqual({ amount: 0.5, threshold: 0.6, radius: 0.03 })
    expect(layerDefaults.aberration).toEqual({ amount: 0.02, angle: 0 })
    expect(layerDefaults.vignette).toEqual({ amount: 0.6, softness: 0.5 })
    expect(layerDefaults.grade).toEqual({ contrast: 1, saturation: 1, lift: 0, gamma: 1, gain: 1 })
    expect(layerDefaults.strobe).toEqual({ amount: 0.8, rate: 8 })
  })

  it.each([
    ['bloom', '(bloom (oculus))', 'bloomExtract('],
    ['aberration', '(aberration (oculus))', 'rTap.r'],
    ['vignette', '(vignette (oculus))', 'fxVignette('],
    ['grade', '(grade (oculus))', 'fxGrade('],
    ['strobe', '(strobe (oculus))', 'fxStrobe('],
  ])('compiles %s cleanly to both WGSL and GLSL ES 3.00 with defaults', (name, code, expectedMarker) => {
    const ast = parse(code)
    const wgslPic = compilePicture(ast, EMPTY_SCAPE, [], [])
    expect(wgslPic.missing).toEqual([])
    expect(wgslPic.degraded).toEqual([])
    expect(wgslPic.wgsl).toContain(expectedMarker)
    expect(wgslPic.wgsl).toContain('oculus(p,')
    expect(wgslPic.wgsl).toContain('fn root(p: vec2f) -> vec3f')
    expect(isBalanced(`${LIB_WGSL}\n${wgslPic.wgsl}\n${POST_WGSL}`)).toBe(true)

    const glslPic = compilePictureGlsl(ast, EMPTY_SCAPE, [], [])
    expect(glslPic.missing).toEqual([])
    expect(glslPic.degraded).toEqual([])
    expect(glslPic.glsl).toContain(expectedMarker)
    expect(glslPic.glsl).toContain('oculus(p,')
    expect(glslPic.glsl).toContain('vec3 root(vec2 p)')
    expect(glslPic.glsl).not.toMatch(/\b(?:vec[234]f|let|var|fn|select|atan2)\b/)
    expect(isBalanced(`${LIB_GLSL}\n${glslPic.glsl}`)).toBe(true)

    const inv = inspect({ picture: code })
    expect(inv.entries.picture?.fault).toBeUndefined()
    expect(inv.entries.picture?.missing).toEqual([])
    expect(usage({ picture: code })).toContain(`layer/${name}@1`)
    const controlKeys = controlsOf(inv).map((c) => c.key)
    for (const key of Object.keys(layerDefaults[name as (typeof POST_FX_LAYERS)[number]])) {
      expect(controlKeys).toContain(key)
    }
  })

  it('compiles nested chains of all 5 post-FX layers with reactive signals in both WGSL and GLSL', () => {
    const code = `(vignette
      (grade
        (bloom
          (aberration
            (strobe (stack (shade 0.05) (oculus) (rings :glow (+ 0.4 kick))) :amount (* 0.3 drop) :rate 12)
            :amount (+ 0.01 (* 0.03 kick)) :angle (* 0.5 time))
          :amount (+ 0.4 (* 0.6 level)) :threshold 0.55 :radius 0.035)
        :contrast 1.15 :saturation 1.25 :lift 0.02 :gamma 1.05 :gain 1.1)
      :amount 0.55 :softness 0.6)`

    const ast = parse(code)
    const wgslPic = compilePicture(ast, EMPTY_SCAPE, [], [])
    const glslPic = compilePictureGlsl(ast, EMPTY_SCAPE, [], [])

    for (const marker of ['fxStrobe(', 'rTap.r', 'bloomExtract(', 'fxGrade(', 'fxVignette(']) {
      expect(wgslPic.wgsl).toContain(marker)
      expect(glslPic.glsl).toContain(marker)
    }
    expect(isBalanced(`${LIB_WGSL}\n${wgslPic.wgsl}\n${POST_WGSL}`)).toBe(true)
    expect(isBalanced(`${LIB_GLSL}\n${glslPic.glsl}`)).toBe(true)
    expect(glslPic.glsl).not.toMatch(/\b(?:vec[234]f|let|var|fn|select|atan2)\b/)

    const used = usage({ picture: code })
    for (const name of POST_FX_LAYERS) {
      expect(used).toContain(`layer/${name}@1`)
    }
  })

  it('degrades optional unsupported post-FX layers cleanly via passthrough-child in both WGSL and GLSL', () => {
    for (const name of POST_FX_LAYERS) {
      const ast = parse(`(${name} (mosaic))`)
      const options = { optionalUnsupported: new Set([`layer/${name}@1`]) }
      const wgslPic = compilePicture(ast, EMPTY_SCAPE, [], [], options)
      const glslPic = compilePictureGlsl(ast, EMPTY_SCAPE, [], [], options)
      expect(wgslPic.degraded).toEqual([`layer/${name}@1`])
      expect(glslPic.degraded).toEqual([`layer/${name}@1`])
      expect(wgslPic.wgsl).toContain('mosaic(p,')
      expect(glslPic.glsl).toContain('mosaic(p,')
    }
  })

  it.each(POST_FX_LAYERS)('rejects missing child layer, extra positional args, and unknown :options on %s', (name) => {
    expect(() => compilePicture(parse(`(${name})`), EMPTY_SCAPE, [], [])).toThrow(LispError)
    expect(() => compilePicture(parse(`(${name} (oculus) (garden))`), EMPTY_SCAPE, [], [])).toThrow(LispError)
    expect(() => compilePicture(parse(`(${name} (oculus) :bogus 1)`), EMPTY_SCAPE, [], [])).toThrow(
      `"${name}" has no ":bogus"`,
    )
  })
})
