import { describe, expect, it } from 'vitest'
import { CapabilityRegistry, type CapabilityContract, type FallbackPolicy } from '../../scape/_domain/capability-abi.ts'
import { compilePicture, compilePictureGlsl, type Scape } from './compile.ts'
import { LispError, parse } from './parse.ts'

const EMPTY_SCAPE: Scape = {
  lookup: () => undefined,
  isImage: () => false,
  isModel: () => false,
  isVideo: () => false,
  isWord: () => false,
}

describe('compilePicture optional :used capability fallback semantics', () => {
  it('returns an empty degraded list when all layers are supported', () => {
    const wgsl = compilePicture(parse('(stack (garden) (rings :glow 0.7))'), EMPTY_SCAPE, [], [])
    const glsl = compilePictureGlsl(parse('(stack (garden) (rings :glow 0.7))'), EMPTY_SCAPE, [], [])
    expect(wgsl.degraded).toEqual([])
    expect(glsl.degraded).toEqual([])
  })

  it('degrades optional unsupported generator layers to empty-rgba in both WGSL and GLSL while keeping siblings intact', () => {
    const ast = parse('(stack (garden) (hologram :depth 2 :glow (+ 0.3 kick)) (mist 0.25))')
    const options = { optionalUnsupported: new Set(['layer/hologram@1']) }

    const wgsl = compilePicture(ast, EMPTY_SCAPE, [], [], options)
    expect(wgsl.missing).toEqual([])
    expect(wgsl.degraded).toEqual(['layer/hologram@1'])
    expect(wgsl.wgsl).toContain('garden(p,')
    expect(wgsl.wgsl).toContain('mistLayer(p, 0.25)')
    expect(wgsl.wgsl).toContain('return vec4f(0.0);')
    expect(wgsl.wgsl).toContain('over(')

    const glsl = compilePictureGlsl(ast, EMPTY_SCAPE, [], [], options)
    expect(glsl.missing).toEqual([])
    expect(glsl.degraded).toEqual(['layer/hologram@1'])
    expect(glsl.glsl).toContain('garden(p,')
    expect(glsl.glsl).toContain('mistLayer(p, 0.25)')
    expect(glsl.glsl).toContain('return vec4(0.0);')
    expect(glsl.glsl).toContain('over(')
  })

  it('supports passthrough-child fallback policies via Map or CapabilityRegistry in both WGSL and GLSL', () => {
    const wrapperContract: CapabilityContract = {
      v: 1,
      id: 'layer/prism@1',
      domain: 'layer',
      name: 'prism',
      major: 1,
      profiles: ['full'],
      syntax: {
        head: 'prism',
        positional: [
          { key: 'amount', kind: 'number', required: true },
          { key: 'layer', kind: 'layer', required: true },
        ],
        named: [],
      },
      fallback: { mode: 'passthrough-child', childIndex: 1 },
    }
    const registry = new CapabilityRegistry([wrapperContract])
    const ast = parse('(prism 0.4 (mosaic))')
    const unsupported = new Set(['layer/prism@1'])

    const wgslViaRegistry = compilePicture(ast, EMPTY_SCAPE, [], [], {
      optionalUnsupported: unsupported,
      fallbacks: registry,
    })
    expect(wgslViaRegistry.degraded).toEqual(['layer/prism@1'])
    expect(wgslViaRegistry.wgsl).toContain('mosaic(p,')
    expect(wgslViaRegistry.wgsl).not.toContain('return vec4f(0.0);')

    const mapFallbacks = new Map<string, FallbackPolicy>([
      ['layer/prism@1', { mode: 'passthrough-child', childIndex: 1 }],
    ])
    const glslViaMap = compilePictureGlsl(ast, EMPTY_SCAPE, [], [], {
      optionalUnsupported: unsupported,
      fallbacks: mapFallbacks,
    })
    expect(glslViaMap.degraded).toEqual(['layer/prism@1'])
    expect(glslViaMap.glsl).toContain('mosaic(p,')
    expect(glslViaMap.glsl).not.toContain('return vec4(0.0);')
  })

  it('matches versioned optional unsupported capabilities and deduplicates Picture.degraded', () => {
    const ast = parse('(stack (future-fx :amount 1) (future-fx :amount 2) (rings :glow 0.5))')
    const options = { optionalUnsupported: new Set(['layer/future-fx@2', 'layer/rings@1']) }

    const wgsl = compilePicture(ast, EMPTY_SCAPE, [], [], options)
    expect(wgsl.degraded).toEqual(['layer/future-fx@2', 'layer/rings@1'])
    expect(wgsl.missing).toEqual([])
  })

  it('still throws LispError for undeclared typo layers not listed in optionalUnsupported', () => {
    const ast = parse('(stack (garden) (hologram-typo :depth 2))')
    const options = { optionalUnsupported: new Set(['layer/hologram@1']) }

    expect(() => compilePicture(ast, EMPTY_SCAPE, [], [], options)).toThrow(LispError)
    expect(() => compilePicture(ast, EMPTY_SCAPE, [], [], options)).toThrow(/hologram-typo/)
    expect(() => compilePictureGlsl(ast, EMPTY_SCAPE, [], [], options)).toThrow(LispError)
    expect(() => compilePicture(parse('(hologram :depth 2)'), EMPTY_SCAPE, [], [])).toThrow(LispError)
  })
})

describe('compilePicture and compilePictureGlsl macro expansion parity', () => {
  it('expands hygienic macros identically to direct forms in both WGSL and GLSL', () => {
    const macroEntries: Record<string, string> = {
      'macros/pulse-rings':
        '(macro (pulse-rings ?glow :speed ?s) (let ((g (clamp ?glow 0 1))) (rings :glow g :speed (* ?s (+ 1 (* 0.5 kick))))))',
      'control/bright': '0.7',
    }
    const forms = new Map(Object.entries(macroEntries).map(([k, v]) => [k, parse(v)]))
    const scape: Scape = {
      lookup: (name) => forms.get(name),
      isImage: () => false,
      isModel: () => false,
      isVideo: () => false,
      isWord: () => false,
    }

    const macroAst = parse('(stack (garden) (pulse-rings control/bright :speed 0.25))')
    const directAst = parse(
      '(stack (garden) (rings :glow (clamp control/bright 0 1) :speed (* 0.25 (+ 1 (* 0.5 kick)))))',
    )

    const wgslMacro = compilePicture(macroAst, scape, [], [])
    const wgslDirect = compilePicture(directAst, scape, [], [])
    expect(wgslMacro.wgsl).toBe(wgslDirect.wgsl)
    expect(wgslMacro.slots).toEqual(wgslDirect.slots)

    const glslMacro = compilePictureGlsl(macroAst, scape, [], [])
    const glslDirect = compilePictureGlsl(directAst, scape, [], [])
    expect(glslMacro.glsl).toBe(glslDirect.glsl)
    expect(glslMacro.slots).toEqual(glslDirect.slots)
  })
})
