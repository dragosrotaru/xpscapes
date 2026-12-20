import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  expandedFormId,
  expandMacros,
  MacroError,
  MAX_AST_DEPTH,
  MAX_EXPANDED_NODES,
  MAX_MACRO_DEPTH,
  MAX_MACRO_STEPS,
  MAX_PATTERN_VARS,
  MAX_TEMPLATE_NODES,
  type MacroErrorCode,
  type NodeOriginRole,
} from '../../src/modules/lisp/_domain/macros.ts'
import { parse, print, type Ast, type Span } from '../../src/modules/lisp/_domain/parse.ts'

type ProvenanceExpectation = {
  path: string
  entry: string
  sourcePath: string
  role: NodeOriginRole
  via: string[]
  span?: Span
}

type VectorCase = {
  name: string
  entry: string
  macros: Record<string, string>
  words?: Record<string, string>
  input: string
  reduceLet?: boolean
  provenancePaths?: string[]
}

export type MacroConformanceVector = {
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
    provenance?: ProvenanceExpectation[]
  }
  errorCode?: MacroErrorCode
}

function depthChain(count: number): { macros: Record<string, string>; input: string } {
  const macros: Record<string, string> = {}
  for (let i = 0; i < count; i++) {
    const next = i + 1 < count ? `(d${i + 1} ?x)` : '(+ ?x 1)'
    macros[`macros/d${i}`] = `(macro (d${i} ?x) ${next})`
  }
  return { macros, input: '(d0 1)' }
}

const CASES: VectorCase[] = [
  {
    name: 'y_basic_keyword_pattern',
    entry: 'picture',
    macros: {
      'macros/pulse-rings':
        '(macro (pulse-rings ?glow :speed ?s) (let ((g (clamp ?glow 0 1))) (rings :glow g :speed (* ?s (+ 1 (* 0.5 kick))))))',
    },
    input: '(pulse-rings 0.6 :speed 0.25)',
    provenancePaths: ['', '/1/0/1/1', '/2', '/2/4/1', '/2/4/2/2/1'],
  },
  {
    name: 'y_basic_reduce_let',
    entry: 'picture',
    macros: {
      'macros/pulse-rings':
        '(macro (pulse-rings ?glow :speed ?s) (let ((g (clamp ?glow 0 1))) (rings :glow g :speed (* ?s (+ 1 (* 0.5 kick))))))',
    },
    input: '(pulse-rings 0.6 :speed 0.25)',
    reduceLet: true,
    provenancePaths: ['', '/2', '/2/1', '/4/1'],
  },
  {
    name: 'y_syntactic_guards_all',
    entry: 'picture',
    macros: {
      'macros/badge':
        '(macro (badge ?label:text ?val:symbol ?size:number ?bg:list) (stack ?bg (text ?label :value ?val :size ?size)))',
    },
    input: '(badge "LIVE" kick 0.14 (mosaic))',
    provenancePaths: ['/1', '/2/1', '/2/3', '/2/5'],
  },
  {
    name: 'n_guard_number_rejects_text',
    entry: 'control/a',
    macros: {
      'macros/scale': '(macro (scale ?n:number ?expr) (* ?n ?expr))',
    },
    input: '(scale "fast" kick)',
  },
  {
    name: 'n_guard_list_rejects_number',
    entry: 'picture',
    macros: {
      'macros/wrap': '(macro (wrap ?layer:list) (fade 0.5 ?layer))',
    },
    input: '(wrap 42)',
  },
  {
    name: 'n_guard_symbol_rejects_keyword',
    entry: 'control/a',
    macros: {
      'macros/read-sig': '(macro (read-sig ?sig:symbol) (+ 0.1 ?sig))',
    },
    input: '(read-sig :speed)',
  },
  {
    name: 'y_variadic_tail_empty',
    entry: 'picture',
    macros: {
      'macros/framed': '(macro (framed ?...layers) (stack (shade 0.1) ?...layers))',
    },
    input: '(framed)',
  },
  {
    name: 'y_variadic_tail_many',
    entry: 'picture',
    macros: {
      'macros/framed': '(macro (framed ?first ?...rest) (stack ?first ?...rest (mist 0.2)))',
    },
    input: '(framed (shade 0.1) (mosaic) (rings :glow 0.4))',
    provenancePaths: ['/1', '/2', '/3', '/4'],
  },
  {
    name: 'y_nested_macros_preorder_hygiene',
    entry: 'control/sum',
    macros: {
      'macros/inner': '(macro (inner ?arg) (let ((x 20)) (+ x ?arg)))',
      'macros/outer': '(macro (outer ?v) (let ((x 10)) (+ x (inner (+ x ?v)))))',
    },
    input: '(outer 5)',
  },
  {
    name: 'y_hygiene_capture_avoidance',
    entry: 'control/hyg',
    macros: {
      'macros/add-ten': '(macro (add-ten ?arg) (let ((x 10)) (+ x ?arg)))',
    },
    input: '(let ((x 5)) (add-ten x))',
    provenancePaths: ['/2/1/0/0', '/2/2/1', '/2/2/2'],
  },
  {
    name: 'y_caller_nested_same_macro',
    entry: 'control/nest',
    macros: {
      'macros/dup': '(macro (dup ?v) (+ ?v ?v))',
    },
    input: '(dup (dup 3))',
  },
  {
    name: 'y_provenance_direct_argument_template',
    entry: 'picture',
    macros: {
      'macros/glow-rings': '(macro (glow-rings ?glow) (rings :glow ?glow :speed 0.25))',
    },
    input: '(stack (mosaic) (glow-rings 0.6))',
    provenancePaths: ['', '/1', '/2', '/2/2', '/2/4'],
  },
  {
    name: 'n_cycle_direct',
    entry: 'control/c',
    macros: {
      'macros/loop': '(macro (loop ?x) (loop ?x))',
    },
    input: '(loop 1)',
  },
  {
    name: 'n_cycle_mutual',
    entry: 'control/c',
    macros: {
      'macros/ping': '(macro (ping ?x) (pong ?x))',
      'macros/pong': '(macro (pong ?x) (ping ?x))',
    },
    input: '(ping 1)',
  },
  {
    name: 'n_billion_laughs_nodes',
    entry: 'control/bomb',
    macros: {
      'macros/b0': '(macro (b0 ?x) (+ ?x ?x ?x ?x))',
      'macros/b1': '(macro (b1 ?x) (b0 (b0 ?x)))',
      'macros/b2': '(macro (b2 ?x) (b1 (b1 ?x)))',
      'macros/b3': '(macro (b3 ?x) (b2 (b2 ?x)))',
      'macros/b4': '(macro (b4 ?x) (b3 (b3 ?x)))',
    },
    input: '(b4 1)',
  },
  {
    name: 'n_depth_limit',
    entry: 'control/deep',
    ...depthChain(MAX_MACRO_DEPTH + 1),
  },
  {
    name: 'n_shadow_word',
    entry: 'control/s',
    macros: {
      'macros/breath': '(macro (breath ?x) (+ 1 ?x))',
    },
    words: {
      'words/breath': '(define breath 0.5)',
    },
    input: '(breath 1)',
  },
  {
    name: 'n_match_arity_mismatch',
    entry: 'picture',
    macros: {
      'macros/pair-rings': '(macro (pair-rings ?a ?b) (rings :glow ?a :speed ?b))',
    },
    input: '(pair-rings 0.5)',
  },
]

export async function buildVectors() {
  const vectors: MacroConformanceVector[] = []
  for (const c of CASES) {
    const spans = new Map<string, Span>()
    const rootAst = parse(c.input, { spans })
    const table = new Map<string, Ast>()
    const macroSpanMap = new Map<string, Map<string, Span>>()
    for (const [k, v] of Object.entries(c.macros)) {
      const ms = new Map<string, Span>()
      table.set(k, parse(v, { spans: ms }))
      macroSpanMap.set(k, ms)
    }
    for (const [k, v] of Object.entries(c.words ?? {})) {
      table.set(k, parse(v))
    }
    const lookup = (name: string) => table.get(name)
    const macroSpans = (name: string) => macroSpanMap.get(name)
    const opts = {
      lookup,
      entry: c.entry,
      spans,
      macroSpans,
      ...(c.reduceLet ? { reduceLet: true } : {}),
    }

    try {
      const res = expandMacros(rootAst, opts)
      const fid = await expandedFormId(rootAst, opts)
      const provenance: ProvenanceExpectation[] | undefined = c.provenancePaths?.map((p) => {
        const o = res.provenance.get(p)!
        return {
          path: p,
          entry: o.entry,
          sourcePath: o.sourcePath,
          role: o.role,
          via: [...o.via],
          ...(o.span ? { span: o.span } : {}),
        }
      })
      vectors.push({
        name: c.name,
        entry: c.entry,
        macros: c.macros,
        ...(c.words ? { words: c.words } : {}),
        input: c.input,
        ...(c.reduceLet ? { reduceLet: true } : {}),
        expected: {
          expanded: print(res.ast),
          formId: fid,
          steps: res.steps,
          nodes: res.nodes,
          macrosUsed: [...res.macrosUsed],
          ...(provenance ? { provenance } : {}),
        },
      })
    } catch (err) {
      if (!(err instanceof MacroError)) throw err
      vectors.push({
        name: c.name,
        entry: c.entry,
        macros: c.macros,
        ...(c.words ? { words: c.words } : {}),
        input: c.input,
        ...(c.reduceLet ? { reduceLet: true } : {}),
        errorCode: err.code,
      })
    }
  }
  return {
    version: 1,
    about: 'Deterministic hygienic bounded AST macro conformance vectors for Pal language 2.',
    limits: {
      maxMacroDepth: MAX_MACRO_DEPTH,
      maxMacroSteps: MAX_MACRO_STEPS,
      maxExpandedNodes: MAX_EXPANDED_NODES,
      maxAstDepth: MAX_AST_DEPTH,
      maxPatternVars: MAX_PATTERN_VARS,
      maxTemplateNodes: MAX_TEMPLATE_NODES,
    },
    vectors,
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = await buildVectors()
  const target = join(import.meta.dirname, 'vectors-v1.json')
  writeFileSync(target, JSON.stringify(out, null, 2) + '\n', 'utf8')
  console.log(`Wrote ${out.vectors.length} macro conformance vectors to ${target}`)
}
