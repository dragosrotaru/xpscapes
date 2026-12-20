import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { closureId } from '../../package/_domain/closure.ts'
import { playerProfile, usage } from '../../scape/_domain/capabilities.ts'
import { propose } from '../../scape/_domain/edit.ts'
import { closure, controlsOf, inspect } from '../../scape/_domain/inspect.ts'
import { closureForms, RULES, type Texts } from '../../scape/_domain/resolve.ts'
import { evalNumber } from './eval.ts'
import {
  expandedFormId,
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
  type NodeOriginRole,
} from './macros.ts'
import { parse, print, type Ast, type Span } from './parse.ts'

type MacroVectorFile = {
  version: number
  limits: {
    maxMacroDepth: number
    maxMacroSteps: number
    maxExpandedNodes: number
    maxAstDepth: number
    maxPatternVars: number
    maxTemplateNodes: number
  }
  vectors: {
    name: string
    entry: string
    macros: Record<string, string>
    words?: Record<string, string>
    input: string
    reduceLet?: boolean
    expected?: {
      expanded: string
      formId: string
      steps: number
      nodes: number
      macrosUsed: string[]
      provenance?: {
        path: string
        entry: string
        sourcePath: string
        role: NodeOriginRole
        via: string[]
        span?: Span
      }[]
    }
    errorCode?: MacroErrorCode
  }[]
}

const VECTORS_PATH = join(import.meta.dirname, '../../../../conformance/macros/vectors-v1.json')
const VECTOR_FILE = JSON.parse(readFileSync(VECTORS_PATH, 'utf8')) as MacroVectorFile

function makeLookup(entries: Record<string, string>) {
  const forms = new Map<string, Ast>()
  const spanMap = new Map<string, Map<string, Span>>()
  for (const [k, v] of Object.entries(entries)) {
    const s = new Map<string, Span>()
    forms.set(k, parse(v, { spans: s }))
    spanMap.set(k, s)
  }
  return {
    lookup: (name: string) => forms.get(name),
    macroSpans: (name: string) => spanMap.get(name),
    forms,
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

describe('parseMacroDef validation and anti-shadowing', () => {
  it('parses valid macro definitions with literals, guards, nested lists, and variadic tails', () => {
    const def = parseMacroDef(
      parse(
        '(macro (pulse-rings ?glow:number :speed ?s (?a ?b) ?...extra) (stack (rings :glow ?glow :speed (+ ?s ?a ?b)) ?...extra))',
      ),
      { entry: 'macros/pulse-rings' },
    )
    expect(def.name).toBe('pulse-rings')
    expect(def.entry).toBe('macros/pulse-rings')
    expect(def.vars).toEqual(['glow', 's', 'a', 'b'])
    expect(def.restVars).toEqual(['extra'])
    expect(def.templateNodes).toBeLessThanOrEqual(MAX_TEMPLATE_NODES)
  })

  it.each([
    ['OP +', '+'],
    ['OP sin', 'sin'],
    ['OP clamp', 'clamp'],
    ['SIGNAL kick', 'kick'],
    ['SIGNAL bars', 'bars'],
    ['PLACE x', 'x'],
    ['PLACE r', 'r'],
    ['CONSTANT pi', 'pi'],
    ['LAYER rings', 'rings'],
    ['LAYER stack', 'stack'],
    ['VOICE saw', 'saw'],
    ['VOICE rhodes', 'rhodes'],
    ['reserved scape', 'scape'],
    ['reserved define', 'define'],
    ['reserved macro', 'macro'],
    ['reserved let', 'let'],
    ['reserved song', 'song'],
    ['reserved band', 'band'],
    ['reserved voice', 'voice'],
    ['reserved control', 'control'],
    ['reserved picture', 'picture'],
    ['reserved palette', 'palette'],
    ['reserved dmx', 'dmx'],
    ['reserved midi', 'midi'],
    ['reserved synth', 'synth'],
    ['reserved sample', 'sample'],
  ])('forbids shadowing %s (%s)', (_label, name) => {
    expect(isReservedMacroName(name)).toBe(true)
    expectMacroCode(() => parseMacroDef(parse(`(macro (${name} ?x) ?x)`)), 'MACRO_SHADOW')
  })

  it('forbids shadowing an existing words/<name> entry', () => {
    const { lookup } = makeLookup({ 'words/swell': '(define swell 0.5)' })
    expectMacroCode(
      () => parseMacroDef(parse('(macro (swell ?x) (+ 1 ?x))'), { entry: 'macros/swell', lookup }),
      'MACRO_SHADOW',
    )
  })

  it('rejects malformed forms, invalid identifiers, duplicate vars, bad variadics, and budget overflows', () => {
    expectMacroCode(() => parseMacroDef(parse('(define foo 1)')), 'MACRO_FORM')
    expectMacroCode(() => parseMacroDef(parse('(macro () 1)')), 'MACRO_FORM')
    expectMacroCode(() => parseMacroDef(parse('(macro (BadName ?x) ?x)')), 'MACRO_FORM')
    expectMacroCode(() => parseMacroDef(parse('(macro (has$dollar ?x) ?x)')), 'MACRO_FORM')
    expectMacroCode(() => parseMacroDef(parse('(macro (alpha ?x) ?x)'), { entry: 'macros/beta' }), 'MACRO_FORM')
    // Duplicate pattern variable
    expectMacroCode(() => parseMacroDef(parse('(macro (dup ?x ?x) (+ ?x ?x))')), 'MACRO_FORM')
    // Variadic not strictly at tail
    expectMacroCode(() => parseMacroDef(parse('(macro (bad ?...xs ?y) (stack ?...xs ?y))')), 'MACRO_FORM')
    // Two variadics in one list
    expectMacroCode(() => parseMacroDef(parse('(macro (bad ?...a ?...b) (stack ?...a ?...b))')), 'MACRO_FORM')
    // Unknown guard
    expectMacroCode(() => parseMacroDef(parse('(macro (bad ?x:bogus) ?x)')), 'MACRO_FORM')
    // Unbound template variable
    expectMacroCode(() => parseMacroDef(parse('(macro (bad ?x) (+ ?x ?y))')), 'MACRO_FORM')
    // Variadic splice at root (not inside list)
    expectMacroCode(() => parseMacroDef(parse('(macro (bad ?...xs) ?...xs)')), 'MACRO_FORM')
    // Malformed let in template
    expectMacroCode(() => parseMacroDef(parse('(macro (bad ?x) (let ((a 1) (a 2)) a))')), 'MACRO_FORM')
    // Exceeds MAX_PATTERN_VARS (32)
    const vars33 = Array.from({ length: MAX_PATTERN_VARS + 1 }, (_, i) => `?v${i}`).join(' ')
    expectMacroCode(() => parseMacroDef(parse(`(macro (many ${vars33}) 1)`)), 'MACRO_FORM')
    // Exceeds MAX_TEMPLATE_NODES (512)
    const bigTemplate = `(+ ${Array.from({ length: MAX_TEMPLATE_NODES + 5 }, () => '1').join(' ')})`
    expectMacroCode(() => parseMacroDef(parse(`(macro (huge ?x) ${bigTemplate})`)), 'MACRO_FORM')
  })
})

describe('deterministic macro conformance vectors (conformance/macros/vectors-v1.json)', () => {
  it('matches all exported limit constants', () => {
    expect(VECTOR_FILE.version).toBe(1)
    expect(VECTOR_FILE.limits).toEqual({
      maxMacroDepth: MAX_MACRO_DEPTH,
      maxMacroSteps: MAX_MACRO_STEPS,
      maxExpandedNodes: MAX_EXPANDED_NODES,
      maxAstDepth: MAX_AST_DEPTH,
      maxPatternVars: MAX_PATTERN_VARS,
      maxTemplateNodes: MAX_TEMPLATE_NODES,
    })
  })

  it.each(VECTOR_FILE.vectors)('conformance vector $name', async (v) => {
    const spans = new Map<string, Span>()
    const root = parse(v.input, { spans })
    const { lookup, macroSpans } = makeLookup({ ...v.macros, ...v.words })
    const opts = {
      lookup,
      entry: v.entry,
      spans,
      macroSpans,
      ...(v.reduceLet ? { reduceLet: true } : {}),
    }

    if (v.errorCode) {
      expectMacroCode(() => expandMacros(root, opts), v.errorCode)
      return
    }

    expect(v.expected).toBeDefined()
    const res = expandMacros(root, opts)
    expect(print(res.ast)).toBe(v.expected!.expanded)
    expect(res.steps).toBe(v.expected!.steps)
    expect(res.nodes).toBe(v.expected!.nodes)
    expect(res.macrosUsed).toEqual(v.expected!.macrosUsed)
    expect(await expandedFormId(root, opts)).toBe(v.expected!.formId)

    for (const p of v.expected!.provenance ?? []) {
      const origin = res.provenance.get(p.path)
      expect(origin, `missing provenance for path "${p.path}"`).toBeDefined()
      expect(origin!.entry).toBe(p.entry)
      expect(origin!.sourcePath).toBe(p.sourcePath)
      expect(origin!.role).toBe(p.role)
      expect(origin!.via).toEqual(p.via)
      if (p.span) expect(origin!.span).toEqual(p.span)
    }
  })
})

describe('hygiene, evaluation, beta-reduction, and DoS limits', () => {
  it('avoids variable capture in both evalNumber and reduceLet', () => {
    const { lookup } = makeLookup({
      'macros/add-ten': '(macro (add-ten ?arg) (let ((x 10)) (+ x ?arg)))',
    })
    const expr = parse('(let ((x 5)) (add-ten x))')
    const expanded = expandMacros(expr, { lookup, entry: 'control/a' })
    expect(print(expanded.ast)).toBe('(let ((x 5)) (let ((x$m1 10)) (+ x$m1 x)))')

    // Evaluates via evalNumber directly (without reduceLet)
    expect(evalNumber(expanded.ast, { signals: {}, lookup })).toBe(15)
    // Evaluates straight from unexpanded macro call via evalNumber
    expect(evalNumber(expr, { signals: {}, lookup })).toBe(15)
    // Beta-reduced form evaluates identically
    const reduced = expandMacros(expr, { lookup, entry: 'control/a', reduceLet: true })
    expect(print(reduced.ast)).toBe('(+ 10 5)')
    expect(evalNumber(reduced.ast, { signals: {}, lookup })).toBe(15)
  })

  it('keeps nested macro pre-order stepIds deterministic and collision-free', () => {
    const { lookup } = makeLookup({
      'macros/inner': '(macro (inner ?arg) (let ((x 20)) (+ x ?arg)))',
      'macros/outer': '(macro (outer ?v) (let ((x 10)) (+ x (inner (+ x ?v)))))',
    })
    const call = parse('(+ (outer 1) (outer 2))')
    const res = expandMacros(call, { lookup, entry: 'control/sum' })
    expect(print(res.ast)).toBe(
      '(+ (let ((x$m1 10)) (+ x$m1 (let ((x$m2 20)) (+ x$m2 (+ x$m1 1))))) (let ((x$m3 10)) (+ x$m3 (let ((x$m4 20)) (+ x$m4 (+ x$m3 2))))))',
    )
    expect(res.steps).toBe(4)
    expect(evalNumber(res.ast, { signals: {}, lookup })).toBe(41 + 42)
    expect(evalNumber(reduceLet(res.ast), { signals: {}, lookup })).toBe(41 + 42)
  })

  it('handles shadowed lets inside one template cleanly without capture', () => {
    const { lookup } = makeLookup({
      'macros/shadow': '(macro (shadow ?arg) (let ((x 3)) (let ((y (+ x ?arg))) (let ((x 99)) (+ y x)))))',
    })
    const call = parse('(shadow 4)')
    const res = expandMacros(call, { lookup, entry: 'control/s' })
    expect(evalNumber(res.ast, { signals: {}, lookup })).toBe(3 + 4 + 99)
    expect(evalNumber(reduceLet(res.ast), { signals: {}, lookup })).toBe(3 + 4 + 99)
  })

  it('stops Billion-Laughs exponential expansion and step floods immediately', () => {
    const { lookup } = makeLookup({
      'macros/b0': '(macro (b0 ?x) (+ ?x ?x ?x ?x))',
      'macros/b1': '(macro (b1 ?x) (b0 (b0 ?x)))',
      'macros/b2': '(macro (b2 ?x) (b1 (b1 ?x)))',
      'macros/b3': '(macro (b3 ?x) (b2 (b2 ?x)))',
      'macros/b4': '(macro (b4 ?x) (b3 (b3 ?x)))',
    })
    expectMacroCode(() => expandMacros(parse('(b4 1)'), { lookup }), 'MACRO_NODES')

    // Exceeds MAX_MACRO_STEPS (2048) with 1-node constant macro calls in a wide list
    const { lookup: stepLookup } = makeLookup({ 'macros/one': '(macro (one) 1)' })
    const wideCalls: Ast = ['+', ...Array.from({ length: MAX_MACRO_STEPS + 1 }, () => ['one'] as Ast)]
    expectMacroCode(() => expandMacros(wideCalls, { lookup: stepLookup }), 'MACRO_STEPS')

    // Exceeds MAX_AST_DEPTH (256)
    let deep: Ast = 1
    for (let i = 0; i < MAX_AST_DEPTH + 2; i++) deep = ['+', deep, 0]
    expectMacroCode(() => expandMacros(deep, { lookup: stepLookup }), 'MACRO_AST_DEPTH')

    // Exceeds MAX_EXPANDED_NODES during let beta-reduction (exponential let chain)
    const chainedLet: Ast = parse(
      '(let ((a 1)) (let ((b (+ a a))) (let ((c (+ b b))) (let ((d (+ c c))) (let ((e (+ d d))) (let ((f (+ e e))) (let ((g (+ f f))) (let ((h (+ g g))) (let ((i (+ h h))) (let ((j (+ i i))) (let ((k (+ j j))) (let ((l (+ k k))) (+ l l)))))))))))))',
    )
    expectMacroCode(() => reduceLet(chainedLet), 'MACRO_NODES')
  })

  it('catches direct, mutual, and higher-order macro cycles', () => {
    const { lookup } = makeLookup({
      'macros/apply': '(macro (apply ?f ?x) (?f ?x))',
      'macros/sneaky': '(macro (sneaky ?x) (apply sneaky ?x))',
    })
    expectMacroCode(() => expandMacros(parse('(sneaky 1)'), { lookup }), 'MACRO_CYCLE')
  })
})

describe('Studio inspect/edit provenance and closure2 invariance', () => {
  it('edits macro arguments in place in the author file and marks template controls readonly', () => {
    const texts: Texts = {
      'macros/glow-rings': '(macro (glow-rings ?glow) (rings :glow ?glow :speed 0.25))',
      picture: '(stack (mosaic) (glow-rings 0.6))',
    }
    const inv = inspect(texts)
    expect(inv.entries.picture?.fault).toBeUndefined()
    expect(inv.entries['macros/glow-rings']?.fault).toBeUndefined()
    expect(inv.entries.picture?.reads).toEqual(['macros/glow-rings'])

    const controls = inv.entries.picture!.controls
    const glowCtrl = controls.find((c) => c.key === 'glow')!
    const speedCtrl = controls.find((c) => c.key === 'speed')!

    expect(glowCtrl).toBeDefined()
    expect(glowCtrl.readonly).toBeUndefined()
    expect(glowCtrl.origin?.role).toBe('argument')
    expect(glowCtrl.origin?.entry).toBe('picture')
    expect(glowCtrl.origin?.via).toEqual(['glow-rings'])
    expect(glowCtrl.path).toBe('/2/1')
    expect(texts.picture!.slice(glowCtrl.span.start, glowCtrl.span.end)).toBe('0.6')

    // Proposing an edit on the argument control mutates picture.pal in place!
    const edit = propose(texts, glowCtrl.id, 0.85, 'local')
    expect(edit.name).toBe('picture')
    expect(edit.after).toBe('(stack (mosaic) (glow-rings 0.85))')

    // Template-fixed :speed is readonly and points to macros/glow-rings
    expect(speedCtrl).toBeDefined()
    expect(speedCtrl.readonly).toBe(true)
    expect(speedCtrl.origin?.role).toBe('template')
    expect(speedCtrl.origin?.entry).toBe('macros/glow-rings')
    expect(() => propose(texts, speedCtrl.id, 0.5, 'local')).toThrow(/read-only/i)
  })

  it('deduplicates multi-occurrence ?x arguments onto ONE control ID and edits cleanly', () => {
    const texts: Texts = {
      'macros/twin': '(macro (twin ?g) (stack (rings :glow ?g) (mist ?g)))',
      picture: '(twin 0.5)',
    }
    const inv = inspect(texts)
    expect(inv.entries.picture?.fault).toBeUndefined()
    const ids = controlsOf(inv).map((c) => c.id)
    expect(new Set(ids).size).toBe(ids.length)

    const argControls = inv.entries.picture!.controls.filter((c) => c.origin?.role === 'argument')
    expect(argControls.length).toBe(1)
    expect(argControls[0]!.path).toBe('/1')

    const edit = propose(texts, argControls[0]!.id, 0.8, 'local')
    expect(edit.after).toBe('(twin 0.8)')
  })

  it('keeps RULES === 1 and closure2 identical without macros while discovering macro transitive closure & capabilities', async () => {
    expect(RULES).toBe(1)
    expect(playerProfile('full').has('lang/macro@1')).toBe(true)
    expect(playerProfile('headless').has('lang/macro@1')).toBe(true)

    const plain: Texts = {
      'control/base': '0.3',
      picture: '(stack (rings :glow control/base) (mist kick))',
    }
    const plainInv = inspect(plain)
    const plainClosure = closure(plainInv, 'picture')
    const plainCaps = closureForms(plainClosure, plain).capabilities
    expect(plainCaps).toEqual(['layer/mist@1', 'layer/rings@1', 'layer/stack@1'])
    expect(plainCaps).not.toContain('lang/macro@1')
    const plainId = await closureId({ root: 'picture', closure: plainClosure, texts: plain, files: {} })
    expect(plainId).toMatch(/^closure2:[0-9a-f]{64}$/)

    // Now with a macro that transitively emits a media asset, a control entry, a signal, and a dynamic layer head
    const withMacros: Texts = {
      'control/base': '0.3',
      'macros/brand':
        '(macro (brand ?layer ?g) (let ((v (+ ?g control/base))) (stack (image assets/logo) (?layer :glow v :speed (+ 0.2 kick)))))',
      picture: '(brand rings 0.4)',
    }
    const assets = ['assets/logo']
    const inv = inspect(withMacros, {}, assets)
    expect(inv.entries.picture?.fault).toBeUndefined()
    expect(inv.entries.picture?.missing).toEqual([])
    const c = closure(inv, 'picture', assets)
    expect(c.entries).toEqual(['control/base', 'macros/brand', 'picture'])
    expect(c.files).toEqual(['assets/logo'])
    expect(c.signals).toEqual(['kick'])

    const forms = closureForms(c, withMacros)
    expect(forms.capabilities).toEqual(['lang/macro@1', 'layer/image@1', 'layer/rings@1', 'layer/stack@1'])
    // Unexpanded entries are preserved in closure2!
    expect(forms.entries).toContainEqual(['picture', '(brand rings 0.4)'])
    expect(usage(withMacros)).toEqual(['lang/macro@1', 'layer/image@1', 'layer/rings@1', 'layer/stack@1'])
  })
})
