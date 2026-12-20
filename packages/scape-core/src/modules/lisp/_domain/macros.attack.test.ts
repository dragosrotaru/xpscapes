import { performance } from 'node:perf_hooks'
import { describe, expect, it } from 'vitest'
import {
  renderRingsVoice,
  ringsVoice,
  RINGS_DEFAULT_SEED,
  RINGS_MAX_FRAMES,
} from '../../../../../plugins/synthesis/rings-voice.ts'
import { usage } from '../../scape/_domain/capabilities.ts'
import {
  CapabilityContractError,
  validateCapabilityContract,
  validateCapabilityInvocation,
  type CapabilityContract,
} from '../../scape/_domain/capability-abi.ts'
import { inspect } from '../../scape/_domain/inspect.ts'
import type { Kit, Note } from '../../scape/_domain/plugins.ts'
import { compilePicture, compilePictureGlsl, type Scape } from './compile.ts'
import { evalNumber, patternValue } from './eval.ts'
import {
  expandMacros,
  isReservedMacroName,
  MacroError,
  MAX_AST_DEPTH,
  MAX_EXPANDED_NODES,
  MAX_MACRO_DEPTH,
  MAX_MACRO_STEPS,
  MAX_PATTERN_VARS,
  MAX_TEMPLATE_NODES,
  parseMacroDef,
  reduceLet,
  type MacroErrorCode,
} from './macros.ts'
import { LispError, parse, print, type Ast } from './parse.ts'
import { checkPalTypes, parseTypePragmas } from './types.ts'

function makeLookup(entries: Record<string, string>) {
  const forms = new Map<string, Ast>()
  for (const [k, v] of Object.entries(entries)) {
    forms.set(k, parse(v))
  }
  return (name: string) => forms.get(name)
}

function makeScape(entries: Record<string, string>): Scape {
  const lookup = makeLookup(entries)
  return {
    lookup,
    isImage: () => false,
    isModel: () => false,
    isVideo: () => false,
    isWord: () => false,
  }
}

function expectMacroCode(fn: () => unknown, code: MacroErrorCode): void {
  try {
    fn()
    expect.unreachable(`Expected MacroError(${code})`)
  } catch (err) {
    expect(err).toBeInstanceOf(MacroError)
    expect((err as MacroError).code).toBe(code)
  }
}

describe('Attack 1: Expansion-suffix hygiene collisions', () => {
  it('never captures a caller symbol literally named x$m1 at stepId 1', () => {
    const lookup = makeLookup({
      'macros/add-ten': '(macro (add-ten ?arg) (let ((x 10)) (+ x ?arg)))',
    })
    const expr = parse('(let ((x$m1 5)) (add-ten x$m1))')
    const expanded = expandMacros(expr, { lookup, entry: 'control/a' })

    expect(evalNumber(expanded.ast, { signals: {}, lookup })).toBe(15)
    expect(evalNumber(expr, { signals: {}, lookup })).toBe(15)

    const reduced = expandMacros(expr, { lookup, entry: 'control/a', reduceLet: true })
    expect(print(reduced.ast)).toBe('(+ 10 5)')
    expect(evalNumber(reduced.ast, { signals: {}, lookup })).toBe(15)
  })

  it('never captures caller symbols x$m1 and x$m1_2 simultaneously', () => {
    const lookup = makeLookup({
      'macros/add-ten': '(macro (add-ten ?arg) (let ((x 10)) (+ x ?arg)))',
    })
    const expr = parse('(let ((x$m1 5) (x$m1_2 7)) (add-ten (+ x$m1 x$m1_2)))')
    const expanded = expandMacros(expr, { lookup, entry: 'control/a' })

    expect(evalNumber(expanded.ast, { signals: {}, lookup })).toBe(22)
    expect(evalNumber(reduceLet(expanded.ast), { signals: {}, lookup })).toBe(22)
  })

  it('never captures caller symbol x$m2 when a nested macro expands at stepId 2', () => {
    const lookup = makeLookup({
      'macros/inner': '(macro (inner ?arg) (let ((x 20)) (+ x ?arg)))',
      'macros/outer': '(macro (outer ?v) (let ((x 10)) (+ x (inner ?v))))',
    })
    const expr = parse('(let ((x$m2 5)) (outer x$m2))')
    const expanded = expandMacros(expr, { lookup, entry: 'control/a' })

    expect(evalNumber(expanded.ast, { signals: {}, lookup })).toBe(35)
    expect(evalNumber(reduceLet(expanded.ast), { signals: {}, lookup })).toBe(35)
  })

  it('never captures caller symbol foo$m1$m2 or nested-shadow suffix x$m1_2', () => {
    const lookup = makeLookup({
      'macros/shadow': '(macro (shadow ?arg) (let ((x 3)) (let ((x 99)) (+ x ?arg))))',
      'macros/use-foo': '(macro (use-foo ?arg) (let ((foo 40)) (+ foo ?arg)))',
    })
    const shadowExpr = parse('(let ((x$m1_2 5)) (shadow x$m1_2))')
    const shadowExpanded = expandMacros(shadowExpr, { lookup, entry: 'control/a' })
    expect(evalNumber(shadowExpanded.ast, { signals: {}, lookup })).toBe(104)
    expect(evalNumber(reduceLet(shadowExpanded.ast), { signals: {}, lookup })).toBe(104)

    const fooExpr = parse('(let ((foo$m1$m2 6)) (use-foo foo$m1$m2))')
    const fooExpanded = expandMacros(fooExpr, { lookup, entry: 'control/a' })
    expect(evalNumber(fooExpanded.ast, { signals: {}, lookup })).toBe(46)
    expect(evalNumber(reduceLet(fooExpanded.ast), { signals: {}, lookup })).toBe(46)
  })

  it('never captures a template own literal free symbol x$m1', () => {
    const lookup = makeLookup({
      'macros/free-ref': '(macro (free-ref ?arg) (let ((x 10)) (+ x x$m1 ?arg)))',
      x$m1: '5',
    })
    const expr = parse('(free-ref 2)')
    const expanded = expandMacros(expr, { lookup, entry: 'control/a' })

    expect(evalNumber(expanded.ast, { signals: {}, lookup })).toBe(17)
    expect(evalNumber(reduceLet(expanded.ast), { signals: {}, lookup })).toBe(17)
  })

  it('never lets an outer macro binder capture a free x$m1 introduced by an inner macro', () => {
    const lookup = makeLookup({
      'macros/emit-free': '(macro (emit-free) x$m1)',
      'macros/wrap': '(macro (wrap) (let ((x 10)) (+ x (emit-free))))',
      x$m1: '5',
    })
    const expr = parse('(wrap)')
    const expanded = expandMacros(expr, { lookup, entry: 'control/a' })

    expect(evalNumber(expanded.ast, { signals: {}, lookup })).toBe(15)
    expect(evalNumber(reduceLet(expanded.ast), { signals: {}, lookup })).toBe(15)
  })

  it('preserves hygiene for shadowed caller bindings, inner caller let forms, and pixel places', () => {
    const lookup = makeLookup({
      'macros/my-macro': '(macro (my-macro ?arg) (let ((v 99)) (+ v ?arg)))',
      'macros/bind-a': '(macro (bind-a ?arg) (let ((a 99)) (+ a ?arg)))',
      'macros/bind-x': '(macro (bind-x ?arg) (let ((x 10)) (+ x ?arg)))',
    })

    // Caller (let ((v 10)) (my-macro v))
    const e1 = parse('(let ((v 10)) (my-macro v))')
    expect(evalNumber(expandMacros(e1, { lookup }).ast, { signals: {}, lookup })).toBe(109)
    expect(evalNumber(expandMacros(e1, { lookup, reduceLet: true }).ast, { signals: {}, lookup })).toBe(109)

    // Caller passes (let ((a 1)) a) inside ?arg while macro binds a
    const e2 = parse('(bind-a (let ((a 1)) a))')
    expect(evalNumber(expandMacros(e2, { lookup }).ast, { signals: {}, lookup })).toBe(100)
    expect(evalNumber(expandMacros(e2, { lookup, reduceLet: true }).ast, { signals: {}, lookup })).toBe(100)

    // Caller passes pixel coordinate x into macro binding x
    const e3 = parse('(bind-x x)')
    expect(print(expandMacros(e3, { lookup, reduceLet: true }).ast)).toBe('(+ 10 x)')
  })
})

describe('Attack 2: Blow-up, exponential let reduction, variadic amplification, and recursion limits', () => {
  it('aborts 8^6 = 262,144-node template duplication immediately under 20 ms', () => {
    const lookup = makeLookup({
      'macros/dup': '(macro (dup ?x) (stack ?x ?x ?x ?x ?x ?x ?x ?x))',
    })
    const expr = parse('(dup (dup (dup (dup (dup (dup (mosaic)))))))')
    const start = performance.now()
    expectMacroCode(() => expandMacros(expr, { lookup }), 'MACRO_NODES')
    expect(performance.now() - start).toBeLessThan(20)
  })

  it('aborts 15-level exponential let chain in reduceLet immediately under 20 ms', () => {
    const vars = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o']
    let src = '(stack o o)'
    for (let i = vars.length - 1; i >= 1; i--) {
      src = `(let ((${vars[i]} (stack ${vars[i - 1]} ${vars[i - 1]}))) ${src})`
    }
    src = `(let ((a (stack (mosaic) (mosaic)))) ${src})`
    const ast = parse(src)

    const start = performance.now()
    expectMacroCode(() => reduceLet(ast), 'MACRO_NODES')
    expect(performance.now() - start).toBeLessThan(20)

    const startExpand = performance.now()
    expectMacroCode(() => expandMacros(ast, { lookup: () => undefined, reduceLet: true }), 'MACRO_NODES')
    expect(performance.now() - startExpand).toBeLessThan(20)
  })

  it('enforces MAX_AST_DEPTH on deeply nested let forms passed to reduceLet without stack overflow', () => {
    let deepLet: Ast = 1
    for (let i = 0; i < MAX_AST_DEPTH + 10; i++) deepLet = ['let', [['a', 1]], deepLet]
    expectMacroCode(() => reduceLet(deepLet), 'MACRO_AST_DEPTH')

    let emptyDeepLet: Ast = 1
    for (let i = 0; i < MAX_AST_DEPTH + 10; i++) emptyDeepLet = ['let', [], emptyDeepLet]
    expectMacroCode(() => reduceLet(emptyDeepLet), 'MACRO_AST_DEPTH')
  })

  it('blocks variadic ?...xs tail-call amplification before building huge intermediate lists', () => {
    // Even if the final macro discards ?...xs, intermediate 4^7 * 2 = 32,768 splicing must abort with MACRO_NODES.
    const lookup = makeLookup({
      'macros/v0': '(macro (v0 ?...xs) (v1 ?...xs ?...xs ?...xs ?...xs))',
      'macros/v1': '(macro (v1 ?...xs) (v2 ?...xs ?...xs ?...xs ?...xs))',
      'macros/v2': '(macro (v2 ?...xs) (v3 ?...xs ?...xs ?...xs ?...xs))',
      'macros/v3': '(macro (v3 ?...xs) (v4 ?...xs ?...xs ?...xs ?...xs))',
      'macros/v4': '(macro (v4 ?...xs) (v5 ?...xs ?...xs ?...xs ?...xs))',
      'macros/v5': '(macro (v5 ?...xs) (v6 ?...xs ?...xs ?...xs ?...xs))',
      'macros/v6': '(macro (v6 ?...xs) (discard ?...xs ?...xs ?...xs ?...xs))',
      'macros/discard': '(macro (discard ?...xs) 1)',
    })
    const start = performance.now()
    expectMacroCode(() => expandMacros(parse('(v0 1 2)'), { lookup }), 'MACRO_NODES')
    expect(performance.now() - start).toBeLessThan(20)

    // Nested variadic argument amplification also aborts fast.
    const nestedLookup = makeLookup({
      'macros/vdup': '(macro (vdup ?...xs) (stack ?...xs ?...xs ?...xs ?...xs))',
    })
    const start2 = performance.now()
    expectMacroCode(
      () => expandMacros(parse('(vdup (vdup (vdup (vdup (vdup (vdup 1 2))))))'), { lookup: nestedLookup }),
      'MACRO_NODES',
    )
    expect(performance.now() - start2).toBeLessThan(20)
  })

  it('catches direct, 2-cycle, 3-cycle, and Y-combinator self-application macro recursion', () => {
    const lookup = makeLookup({
      'macros/self': '(macro (self ?x) (self ?x))',
      'macros/alpha': '(macro (alpha ?x) (beta ?x))',
      'macros/beta': '(macro (beta ?x) (alpha ?x))',
      'macros/c1': '(macro (c1 ?x) (c2 ?x))',
      'macros/c2': '(macro (c2 ?x) (c3 ?x))',
      'macros/c3': '(macro (c3 ?x) (c1 ?x))',
      'macros/omega': '(macro (omega ?f) (?f ?f))',
    })
    expectMacroCode(() => expandMacros(parse('(self 1)'), { lookup }), 'MACRO_CYCLE')
    expectMacroCode(() => expandMacros(parse('(alpha 1)'), { lookup }), 'MACRO_CYCLE')
    expectMacroCode(() => expandMacros(parse('(c1 1)'), { lookup }), 'MACRO_CYCLE')
    expectMacroCode(() => expandMacros(parse('(omega omega)'), { lookup }), 'MACRO_CYCLE')
  })

  it('detects macros/* <-> words/* cross-recursion in both directions and supports valid macros inside words/*', () => {
    // Cross-recursion: macro m expands to words/w whose body calls macro m.
    const cyclicEntries = {
      'macros/m': '(macro (m ?x) (w :a ?x))',
      'words/w': '(define w :a (range 0 1 0.5) (m a))',
      'control/c': '(m 0.5)',
      'control/d': '(w :a 0.5)',
    }
    const cyclicLookup = makeLookup(cyclicEntries)
    expectMacroCode(() => expandMacros(parse('(m 0.5)'), { lookup: cyclicLookup }), 'MACRO_CYCLE')
    expectMacroCode(() => expandMacros(parse('(m a)'), { lookup: cyclicLookup, entry: 'words/w' }), 'MACRO_CYCLE')
    expect(() => evalNumber(parse('(m 0.5)'), { signals: {}, lookup: cyclicLookup })).toThrow(LispError)
    expect(() => evalNumber(parse('(w :a 0.5)'), { signals: {}, lookup: cyclicLookup })).toThrow(LispError)
    expect(() => compilePicture(parse('(rings :glow (m 0.5))'), makeScape(cyclicEntries), [], [])).toThrow(LispError)
    expect(() => compilePictureGlsl(parse('(rings :glow (w :a 0.5))'), makeScape(cyclicEntries), [], [])).toThrow(
      LispError,
    )
    const cyclicInv = inspect(cyclicEntries)
    expect(cyclicInv.entries['words/w']?.fault).toBeDefined()
    expect(cyclicInv.entries['control/c']?.fault).toBeDefined()

    // Valid non-cyclic macro inside a word works consistently everywhere.
    const validEntries = {
      'macros/twice': '(macro (twice ?x) (+ ?x ?x))',
      'words/swell': '(define swell :a (range 0 1 0.5) (twice a))',
      'control/c': '(swell :a 0.25)',
      picture: '(rings :glow (swell :a 0.25))',
    }
    const validLookup = makeLookup(validEntries)
    expect(evalNumber(parse('(swell :a 0.25)'), { signals: {}, lookup: validLookup })).toBeCloseTo(0.5)
    expect(inspect(validEntries).entries['control/c']?.fault).toBeUndefined()
    expect(inspect(validEntries).entries['words/swell']?.fault).toBeUndefined()
    expect(compilePicture(parse('(rings :glow (swell :a 0.25))'), makeScape(validEntries), [], []).wgsl).toContain(
      '0.25 + 0.25',
    )
    expect(compilePictureGlsl(parse('(rings :glow (swell :a 0.25))'), makeScape(validEntries), [], []).glsl).toContain(
      '0.25 + 0.25',
    )
  })

  it('enforces exact boundaries for MAX_MACRO_DEPTH, MAX_MACRO_STEPS, MAX_EXPANDED_NODES, MAX_AST_DEPTH, MAX_PATTERN_VARS, and MAX_TEMPLATE_NODES', () => {
    expect(MAX_MACRO_DEPTH).toBe(32)
    expect(MAX_MACRO_STEPS).toBe(2048)
    expect(MAX_EXPANDED_NODES).toBe(4096)
    expect(MAX_AST_DEPTH).toBe(256)
    expect(MAX_PATTERN_VARS).toBe(32)
    expect(MAX_TEMPLATE_NODES).toBe(512)
    // MAX_MACRO_DEPTH: 32 succeeds, 33 throws MACRO_DEPTH
    const chain: Record<string, string> = {}
    for (let i = 0; i < MAX_MACRO_DEPTH; i++) {
      chain[`macros/m${i}`] = `(macro (m${i} ?x) (m${i + 1} ?x))`
    }
    chain[`macros/m${MAX_MACRO_DEPTH}`] = `(macro (m${MAX_MACRO_DEPTH} ?x) ?x)`
    const okDepth = expandMacros(parse('(m1 42)'), { lookup: makeLookup(chain) })
    expect(okDepth.ast).toBe(42)
    expect(okDepth.steps).toBe(MAX_MACRO_DEPTH)
    expectMacroCode(() => expandMacros(parse('(m0 42)'), { lookup: makeLookup(chain) }), 'MACRO_DEPTH')

    // MAX_MACRO_STEPS: 2048 succeeds, 2049 throws MACRO_STEPS
    const oneLookup = makeLookup({ 'macros/one': '(macro (one) 1)' })
    const exactSteps: Ast = ['+', ...Array.from({ length: MAX_MACRO_STEPS }, () => ['one'] as Ast)]
    expect(expandMacros(exactSteps, { lookup: oneLookup }).steps).toBe(MAX_MACRO_STEPS)
    const overSteps: Ast = ['+', ...Array.from({ length: MAX_MACRO_STEPS + 1 }, () => ['one'] as Ast)]
    expectMacroCode(() => expandMacros(overSteps, { lookup: oneLookup }), 'MACRO_STEPS')

    // MAX_EXPANDED_NODES: 4096 succeeds, 4097 throws MACRO_NODES
    const exactNodes: Ast = ['+', ...Array.from({ length: MAX_EXPANDED_NODES - 2 }, () => 1)]
    expect(expandMacros(exactNodes, { lookup: () => undefined }).nodes).toBe(MAX_EXPANDED_NODES)
    const overNodes: Ast = ['+', ...Array.from({ length: MAX_EXPANDED_NODES - 1 }, () => 1)]
    expectMacroCode(() => expandMacros(overNodes, { lookup: () => undefined }), 'MACRO_NODES')

    // MAX_AST_DEPTH: 256 throws MACRO_AST_DEPTH
    let deep: Ast = 1
    for (let i = 0; i < MAX_AST_DEPTH; i++) deep = ['+', deep, 0]
    expectMacroCode(() => expandMacros(deep, { lookup: () => undefined }), 'MACRO_AST_DEPTH')

    // MAX_PATTERN_VARS: 32 succeeds, 33 throws MACRO_FORM
    const v32 = Array.from({ length: MAX_PATTERN_VARS }, (_, i) => `?v${i}`).join(' ')
    const v33 = Array.from({ length: MAX_PATTERN_VARS + 1 }, (_, i) => `?v${i}`).join(' ')
    expect(parseMacroDef(parse(`(macro (ok32 ${v32}) 1)`)).vars.length).toBe(MAX_PATTERN_VARS)
    expectMacroCode(() => parseMacroDef(parse(`(macro (bad33 ${v33}) 1)`)), 'MACRO_FORM')

    // MAX_TEMPLATE_NODES: 512 succeeds, 513 throws MACRO_FORM
    const t512 = `(+ ${Array.from({ length: MAX_TEMPLATE_NODES - 2 }, () => '1').join(' ')})`
    const t513 = `(+ ${Array.from({ length: MAX_TEMPLATE_NODES - 1 }, () => '1').join(' ')})`
    expect(parseMacroDef(parse(`(macro (ok512) ${t512})`)).templateNodes).toBe(MAX_TEMPLATE_NODES)
    expectMacroCode(() => parseMacroDef(parse(`(macro (bad513) ${t513})`)), 'MACRO_FORM')
  })
})

describe('Attack 3: Prototype-pollution names, reserved names, and compile/eval/usage consistency', () => {
  it.each([
    '__proto__',
    'constructor',
    'toString',
    'valueOf',
    'hasOwnProperty',
    'let',
    'macro',
    'define',
    'rings',
    'kick',
    'x',
    'time',
  ])('rejects reserved or prototype-polluting macro name "%s"', (name) => {
    expect(isReservedMacroName(name)).toBe(true)
    expect(() => parseMacroDef(parse(`(macro (${name} ?v) ?v)`))).toThrow(MacroError)
  })

  it('rejects macro shadowing words/<name> consistently in evalNumber, compilePicture, and inspect', () => {
    const entries = {
      'macros/swell': '(macro (swell ?v) (+ 1 ?v))',
      'words/swell': '(define swell :a (range 0 1 0.5) a)',
    }
    const lookup = makeLookup(entries)
    expectMacroCode(() => evalNumber(parse('(swell 0.5)'), { signals: {}, lookup }), 'MACRO_SHADOW')
    expectMacroCode(
      () => compilePicture(parse('(rings :glow (swell 0.5))'), makeScape(entries), [], []),
      'MACRO_SHADOW',
    )
    expect(inspect({ ...entries, 'control/c': '(swell 0.5)' }).entries['control/c']?.fault).toMatch(/shadow/i)
  })

  it('does not enter a retry loop in evalNumber when a rogue reserved macro entry exists', () => {
    const lookup = makeLookup({
      'macros/rings': '(macro (rings ?x) ?x)',
    })
    expect(() => evalNumber(parse('(rings 1)'), { signals: {}, lookup })).toThrow(/not a number function/)
  })

  it('expands macros in patternValue when a macro produces a step row', () => {
    const lookup = makeLookup({
      'macros/four': '(macro (four) (x . . . x . . .))',
    })
    expect(patternValue(parse('(four)'), 0, { signals: {}, lookup })).toBe(1)
    expect(patternValue(parse('(four)'), 1, { signals: {}, lookup })).toBe(-1)
  })

  it('expands macros in referenced scene/* and control/* entries in both WGSL and GLSL compilation', () => {
    const entries = {
      'macros/glow-rings': '(macro (glow-rings ?g) (let ((v (clamp ?g 0 1))) (rings :glow v :speed 0.25)))',
      'macros/twice': '(macro (twice ?a) (+ ?a ?a))',
      'scene/hero': '(glow-rings 0.6)',
      'control/mist-amt': '(twice 0.15)',
      picture: '(stack scene/hero (mist control/mist-amt))',
    }
    const wgslSlots: string[] = []
    const glslSlots: string[] = []
    const wgsl = compilePicture(parse(entries.picture), makeScape(entries), wgslSlots, [])
    const glsl = compilePictureGlsl(parse(entries.picture), makeScape(entries), glslSlots, [])

    expect(wgsl.slots).toEqual(['control/mist-amt'])
    expect(glsl.slots).toEqual(['control/mist-amt'])
    expect(wgsl.wgsl).toContain('clamp(0.6, 0.0, 1.0)')
    expect(glsl.glsl).toContain('clamp(0.6, 0.0, 1.0)')
    expect(wgsl.wgsl).toContain('mistLayer(p, u.k[0].x)')
    expect(glsl.glsl).toContain('mistLayer(p, u.k[0].x)')

    // Macro-generated pixel place inside a control entry is caught by usesPlace.
    const badPlace = {
      'macros/px': '(macro (px) x)',
      'control/bad': '(px)',
      picture: '(mist control/bad)',
    }
    expect(() => compilePicture(parse(badPlace.picture), makeScape(badPlace), [], [])).toThrow(/position/)
    expect(() => compilePictureGlsl(parse(badPlace.picture), makeScape(badPlace), [], [])).toThrow(/position/)

    // Hostile macro bomb aborts cleanly in both WGSL and GLSL compilers under 20 ms.
    const bomb = {
      'macros/dup': '(macro (dup ?x) (stack ?x ?x ?x ?x ?x ?x ?x ?x))',
      picture: '(dup (dup (dup (dup (dup (dup (mosaic)))))))',
    }
    const t0 = performance.now()
    expectMacroCode(() => compilePicture(parse(bomb.picture), makeScape(bomb), [], []), 'MACRO_NODES')
    expectMacroCode(() => compilePictureGlsl(parse(bomb.picture), makeScape(bomb), [], []), 'MACRO_NODES')
    expect(performance.now() - t0).toBeLessThan(20)
  })

  it('does not misclassify visual-only macro templates using rings as voice/rings@1 in usage()', () => {
    const visualOnly = {
      'macros/glow-rings': '(macro (glow-rings ?g) (rings :glow ?g :speed 0.25))',
      picture: '(stack (mosaic) (glow-rings 0.6))',
    }
    expect(usage(visualOnly)).toEqual(['lang/macro@1', 'layer/mosaic@1', 'layer/rings@1', 'layer/stack@1'])

    const audioOnly = {
      'macros/chime-rings': '(macro (chime-rings ?d) (rings :notes (0 . 2 .) :damping ?d))',
      'band/chime': '(chime-rings 0.7)',
    }
    expect(usage(audioOnly)).toEqual(['lang/macro@1', 'voice/rings@1'])
  })
})

describe('Attack 4: Hostile ;@type pragmas, interval edge cases, and prototype slot safety', () => {
  it('handles huge ReDoS digit runs and token floods in ;@type pragmas under 20 ms', () => {
    const redosPragma = `;@type [${'1'.repeat(50_000)}a]\n1`
    const t0 = performance.now()
    const r1 = parseTypePragmas(redosPragma)
    expect(performance.now() - t0).toBeLessThan(20)
    expect(r1.diagnostics.some((d) => d.code === 'PRAGMA_SYNTAX')).toBe(true)

    const floodPragma = `;@type ${'Hz '.repeat(20_000)}\n1`
    const t1 = performance.now()
    const r2 = parseTypePragmas(floodPragma)
    expect(performance.now() - t1).toBeLessThan(20)
    expect(r2.diagnostics.some((d) => d.code === 'PRAGMA_SYNTAX')).toBe(true)
  })

  it('rejects reversed bounds, NaN/Infinity/overflow bounds, unknown units/rates, and pragma before ")"', () => {
    for (const bad of [
      ';@type Hz [200..10]\n50',
      ';@type Hz [NaN..10]\n5',
      ';@type Hz [0..Infinity]\n5',
      ';@type Hz [-Infinity..1]\n0',
      ';@type Hz [0..1e999]\n1',
      ';@type lightyears @control\n1',
      ';@type Hz @quantum\n1',
      '(+ 1 2\n;@type Hz @control\n)',
    ]) {
      const res = parseTypePragmas(bad)
      expect(
        res.diagnostics.some((d) => d.code === 'PRAGMA_SYNTAX' && d.severity === 'error'),
        bad,
      ).toBe(true)
    }
  })

  it('handles division by zero, under-arity ops, and deep nesting without crashing', () => {
    const divZero = checkPalTypes('(/ 1 0)')
    expect(divZero.ok).toBe(true)
    expect(divZero.type.interval).toBeUndefined()

    // Under-arity expressions must never throw TypeError.
    for (const malformed of ['(/)', '(/ 1)', '(clamp)', '(if 1)', '(if 1 2)', '(-)']) {
      expect(() => checkPalTypes(malformed)).not.toThrow()
    }

    // Deep nesting (240 levels) completes safely and quickly.
    const depth = 240
    const deepSrc = '(+ 1 '.repeat(depth) + '0' + ')'.repeat(depth)
    const t0 = performance.now()
    const deepRes = checkPalTypes(deepSrc)
    expect(performance.now() - t0).toBeLessThan(50)
    expect(deepRes.ok).toBe(true)
    expect(deepRes.type.interval).toEqual([depth, depth])
  })

  it('never leaks Object.prototype properties as slot contracts in checkPalTypes', () => {
    for (const [src, entry] of [
      ['(constructor :toString kick)', undefined],
      ['(synth (osc saw :toString kick))', 'synth/a'],
      ['(saw :notes (0) :toString kick)', 'band/a'],
      ['(text "HI" :toString kick)', 'picture'],
      ['(dmx (rgb-par p1 :constructor kick))', 'dmx'],
      ['(custom :toString kick :__proto__ kick :valueOf kick)', undefined],
    ] as const) {
      const res = checkPalTypes(src, entry ? { entry } : {})
      expect(
        res.errors.filter((e) => e.message.includes('@undefined')),
        `${src} leaked prototype slot`,
      ).toEqual([])
    }
  })
})

describe('Attack 5: voice/rings@1 extreme and hostile parameter clamping', () => {
  it('always returns finite bounded PCM for extreme frames, sampleRate, freqHz, velocity, and seeds', () => {
    const cases = [
      { frames: 0, sampleRate: 48000, freqHz: 261.6, velocity: 0.8, expectedLen: 1 },
      { frames: -1, sampleRate: 48000, freqHz: 261.6, velocity: 0.8, expectedLen: 1 },
      {
        frames: RINGS_MAX_FRAMES + 5000,
        sampleRate: 48000,
        freqHz: 261.6,
        velocity: 0.8,
        expectedLen: RINGS_MAX_FRAMES,
      },
      { frames: 256, sampleRate: 0, freqHz: 261.6, velocity: 0.8, expectedLen: 256 },
      { frames: 256, sampleRate: -48000, freqHz: 261.6, velocity: 0.8, expectedLen: 256 },
      { frames: 256, sampleRate: 48000, freqHz: 0, velocity: 0.8, expectedLen: 256 },
      { frames: 256, sampleRate: 48000, freqHz: -100, velocity: 0.8, expectedLen: 256 },
      { frames: 256, sampleRate: 48000, freqHz: 40000, velocity: 0.8, expectedLen: 256 },
      { frames: 256, sampleRate: 48000, freqHz: 261.6, velocity: 1e9, expectedLen: 256 },
      { frames: 256, sampleRate: 48000, freqHz: 261.6, velocity: -1e9, expectedLen: 256 },
      {
        frames: Number.NaN,
        sampleRate: Number.NEGATIVE_INFINITY,
        freqHz: Number.POSITIVE_INFINITY,
        velocity: Number.NaN,
        expectedLen: 24000,
      },
    ]

    for (const c of cases) {
      const pcm = renderRingsVoice({
        freqHz: c.freqHz,
        sampleRate: c.sampleRate,
        frames: c.frames,
        velocity: c.velocity,
        seed: c.frames < 0 ? -1n : RINGS_DEFAULT_SEED + (1n << 100n),
        structure: 0.5,
        brightness: 0.7,
        damping: 0.5,
        position: 0.5,
        drive: 1e9,
      })
      expect(pcm.length).toBe(c.expectedLen)
      // Spot-check all samples for short buffers and stride + boundaries for max-length buffer.
      const step = pcm.length > 4096 ? 128 : 1
      for (let i = 0; i < pcm.length; i += step) {
        const s = pcm[i]!
        expect(Number.isFinite(s)).toBe(true)
        expect(s).toBeGreaterThanOrEqual(-1)
        expect(s).toBeLessThanOrEqual(1)
      }
      expect(Number.isFinite(pcm[pcm.length - 1]!)).toBe(true)
    }
  })

  it('never throws RangeError in ringsVoice on extreme finite midi or schedule time (1e308)', () => {
    const out = {} as AudioNode
    const ctx = {
      sampleRate: 48000,
      createBuffer: (_ch: number, len: number) => {
        const data = new Float32Array(len)
        return { getChannelData: () => data } as unknown as AudioBuffer
      },
      createBufferSource: () =>
        ({
          buffer: null,
          connect: (t: AudioNode) => t,
          start: () => {},
          addEventListener: () => {},
        }) as unknown as AudioBufferSourceNode,
      createGain: () => ({ gain: { value: 1 }, connect: (t: AudioNode) => t }) as unknown as GainNode,
    } as unknown as BaseAudioContext
    const kit: Kit = { noise: {} as AudioBuffer, lines: new Map(), name: 'band/rings' }
    const note: Note = {
      midi: 1e308,
      stepSeconds: 0.125,
      gate: 1,
      accent: false,
      slide: false,
      tone: 0.5,
      decay: 0.5,
      drive: 0.2,
      res: 0.3,
      chord: [0],
      seconds: 1,
      down: false,
      parameters: { structure: 0.3, brightness: 0.6, damping: 0.5, position: 0.5 },
    }
    expect(() => ringsVoice(ctx, out, 1e308, note, kit)).not.toThrow()
  })
})

describe('Attack 6: Capability ABI hostile contracts and variadic invocation validation', () => {
  const validBase: CapabilityContract = {
    v: 1,
    id: 'layer/demo@1',
    domain: 'layer',
    name: 'demo',
    major: 1,
    profiles: ['full'],
    syntax: {
      head: 'demo',
      positional: [],
      named: [
        { key: 'alpha', kind: 'number', default: 0.5, min: 0, max: 1, step: 0.01 },
        { key: 'beta', kind: 'number', default: 1, min: 0, max: 2, step: 0.1 },
      ],
    },
    fallback: { mode: 'empty-rgba' },
  }

  it('rejects prototype keys (__proto__), unsorted named params, bad min/max/step, bad IDs, and required-after-optional positionals', () => {
    const jsonWithProto = JSON.parse(
      JSON.stringify(validBase).replace('{', '{"__proto__":{"polluted":true},'),
    ) as unknown
    const nestedProto = JSON.parse(
      JSON.stringify(validBase).replace('"fallback":{', '"fallback":{"__proto__":{},'),
    ) as unknown

    const badContracts: unknown[] = [
      jsonWithProto,
      nestedProto,
      Object.create({ v: 1 }),
      // Unsorted syntax.named
      {
        ...validBase,
        syntax: { ...validBase.syntax, named: [validBase.syntax.named[1]!, validBase.syntax.named[0]!] },
      },
      // min >= max (both equal and reversed)
      { ...validBase, syntax: { ...validBase.syntax, named: [{ key: 'a', kind: 'number', min: 1, max: 1 }] } },
      { ...validBase, syntax: { ...validBase.syntax, named: [{ key: 'a', kind: 'number', min: 2, max: 1 }] } },
      // step <= 0 and non-finite
      { ...validBase, syntax: { ...validBase.syntax, named: [{ key: 'a', kind: 'number', step: 0 }] } },
      { ...validBase, syntax: { ...validBase.syntax, named: [{ key: 'a', kind: 'number', step: -0.5 }] } },
      { ...validBase, syntax: { ...validBase.syntax, named: [{ key: 'a', kind: 'number', step: Number.NaN }] } },
      // Invalid capability IDs
      { ...validBase, id: 'layer/demo@0', major: 0 },
      { ...validBase, id: 'layer/demo@01', major: 1 },
      { ...validBase, id: 'evil/demo@1', domain: 'evil' },
      { ...validBase, id: 'layer/Demo@1', name: 'Demo' },
      { ...validBase, id: 'layer/__proto__@1', name: '__proto__' },
      // Required positional after optional positional
      {
        ...validBase,
        syntax: {
          ...validBase.syntax,
          positional: [
            { key: 'opt', kind: 'number', required: false },
            { key: 'req', kind: 'number', required: true },
          ],
        },
      },
    ]

    for (const bad of badContracts) {
      expect(() => validateCapabilityContract(bad)).toThrow(CapabilityContractError)
    }
  })

  it('validates variadic argument kinds in validateCapabilityInvocation', () => {
    const varNum: CapabilityContract = {
      ...validBase,
      syntax: {
        head: 'demo',
        positional: [],
        variadic: { min: 1, max: 4, kind: 'number' },
        named: [],
      },
    }
    expect(validateCapabilityInvocation(varNum, parse('(demo 1 2 3)')).ok).toBe(true)
    const badNum = validateCapabilityInvocation(varNum, parse('(demo 1 "not-a-number")'))
    expect(badNum.ok).toBe(false)
    if (!badNum.ok) expect(badNum.code).toBe('TYPE_MISMATCH')

    const varText: CapabilityContract = {
      ...validBase,
      syntax: {
        head: 'demo',
        positional: [],
        variadic: { min: 1, max: 4, kind: 'text' },
        named: [],
      },
    }
    expect(validateCapabilityInvocation(varText, parse('(demo "ok")')).ok).toBe(true)
    const badText = validateCapabilityInvocation(varText, parse('(demo 42)'))
    expect(badText.ok).toBe(false)
    if (!badText.ok) expect(badText.code).toBe('TYPE_MISMATCH')
  })
})
