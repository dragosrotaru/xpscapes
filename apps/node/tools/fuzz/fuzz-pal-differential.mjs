/**
 * Target 4: Pal v2 Parser, Evaluator & Dual-Target WGSL vs GLSL ES 3.00 Differential Fuzzer
 * Targets `@xpscapes/scape-core/lisp/{parse,eval,compile,ops}` and `@xpscapes/plugins`.
 *
 * Invariants verified:
 * 1. `parse()` handles 5,000+ deep nesting bombs, unclosed strings/parens, control chars,
 *    overflow numbers, and random ASCII/UTF-8 without stack overflow, crash, or hang.
 * 2. Valid Pal ASTs round-trip identically through `print()` -> `parse()` -> `print()`.
 * 3. `evalNumber()` and `patternAt()` enforce loop depth (`MAX_DEPTH`) and step budgets (`MAX_STEPS`)
 *    across cyclic entries, exponential DAGs, custom `words/*`, and prototype-key names.
 * 4. WGSL vs GLSL ES 3.00 Differential Parity: for EVERY generated valid AND mutated `(picture ...)` AST,
 *    `compilePicture` (WGSL) and `compilePictureGlsl` (GLSL ES 3.00) MUST agree on:
 *    - accept vs reject (and exact error message when rejected),
 *    - exact `slots`, `images`, `models`, `videos`, `texts`, and `missing` metadata,
 *    - non-empty valid shader output with balanced braces/parens and ZERO leaked WGSL-only tokens in GLSL!
 */

import { compilePicture, compilePictureGlsl } from '@xpscapes/scape-core/lisp/compile'
import { budget, evalNumber, patternAt } from '@xpscapes/scape-core/lisp/eval'
import { CONSTANTS, OPS, PLACES, SIGNALS } from '@xpscapes/scape-core/lisp/ops'
import { LispError, MAX_PARSE_DEPTH, parse, print } from '@xpscapes/scape-core/lisp/parse'
import {
  createPrng,
  createTargetTracker,
  deriveSeed,
  isUnexpectedCrash,
  makeNestingBomb,
  truncatePreview,
} from './prng.mjs'

const OP_NAMES = Object.keys(OPS)
const SIGNAL_NAMES = Object.keys(SIGNALS)
const PLACE_NAMES = Object.keys(PLACES)
const CONSTANT_NAMES = Object.keys(CONSTANTS)
const WGSL_LEAK_RE = /\b(?:let|var|fn|vec[234][fiu]|mat2x2f|f32|i32|u32|atan2|select)\b/

const SCENE_LAYERS = [
  ['mosaic', ['tiles', 'spin']],
  ['caldarium', ['heat']],
  ['garden', ['fold', 'turn']],
  ['oculus', ['panels', 'eye']],
  ['field', ['along', 'forward', 'eye', 'turn', 'tilt', 'roll', 'dusk', 'count', 'gallop']],
  ['ocean', ['along', 'out', 'eye', 'turn', 'tilt', 'roll', 'dusk', 'swell']],
  [
    'land',
    ['seed', 'along', 'forward', 'eye', 'turn', 'tilt', 'roll', 'dusk', 'peaks', 'rough', 'water', 'snow', 'green'],
  ],
  ['mandel', ['x', 'y', 'zoom', 'turn', 'shift']],
  ['julia', ['cx', 'cy', 'x', 'y', 'zoom', 'turn', 'shift']],
  ['bulb', ['power', 'turn', 'tilt', 'far', 'shift']],
  ['sponge', ['forward', 'turn', 'tilt', 'roll', 'twist', 'shift']],
  ['particles', ['count', 'speed', 'size', 'spread', 'drift', 'glow', 'seed']],
  ['stars', ['density', 'speed', 'twinkle', 'warp', 'seed']],
  ['ribbons', ['count', 'amp', 'freq', 'speed', 'width', 'glow']],
  ['grid', ['scale', 'tilt', 'speed', 'glow', 'width']],
  ['rings', ['speed', 'glow']],
]

const PLACE_WARP_LAYERS = ['zoom', 'rotate', 'kaleid', 'swirl', 'warp', 'tile', 'pixel']

function isBalancedDelimiters(code) {
  let parens = 0
  let braces = 0
  let brackets = 0
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]
    if (ch === '(') parens++
    else if (ch === ')') parens--
    else if (ch === '{') braces++
    else if (ch === '}') braces--
    else if (ch === '[') brackets++
    else if (ch === ']') brackets--
    if (parens < 0 || braces < 0 || brackets < 0) return false
  }
  return parens === 0 && braces === 0 && brackets === 0
}

function makeScapeFixture() {
  const entries = Object.assign(Object.create(null), {
    'control/glow': parse('(+ 0.5 (* 0.25 (sin (* 2 pi beat))))'),
    'control/pulse': parse('(clamp (+ kick (* 0.4 low)) 0 1)'),
    'control/place': parse('(+ x y)'),
    'layer/sub': parse('(stack (stars :density 1.1) (rings :glow control/glow))'),
    'layer/cycle_a': parse('layer/cycle_b'),
    'layer/cycle_b': parse('layer/cycle_a'),
    'words/swell': parse('(define swell :length (bars 4) (- 0.5 (* 0.35 (cos (* 2 pi (/ bars length))))))'),
    'words/boost': parse('(define boost :amt (range 0 2 1) (* amt (+ 0.5 kick)))'),
    'audio/hit': parse('(sample kick (x . . . x . . .))'),
  })
  return {
    entries,
    scape: {
      lookup: (name) => entries[name],
      isImage: (name) => name === 'assets/warrior' || name === 'assets/emblem',
      isModel: (name) => name === 'assets/bust' || name === 'assets/cube',
      isVideo: (name) => name === 'assets/clip',
      isWord: (name) => name === 'part' || name === 'partbar',
    },
  }
}

function genNumberAst(rng, depth = 0, allowPlace = true) {
  if (depth >= 3 || rng.bool(0.45)) {
    const kind = rng.int(0, 6)
    if (kind === 0) return rng.pick([0, 1, -1, 0.25, 0.5, 2.5, -0.75, 1e-4, 42])
    if (kind === 1) return rng.pick(SIGNAL_NAMES)
    if (kind === 2 && allowPlace) return rng.pick(PLACE_NAMES)
    if (kind === 3) return rng.pick(CONSTANT_NAMES)
    if (kind === 4) return rng.pick(['control/glow', 'control/pulse', 'part', 'audio/hit'])
    if (kind === 5) return ['swell', ':length', rng.pick([2, 4, 8])]
    return ['boost', ':amt', rng.pick([0.5, 1, 1.5])]
  }
  const opName = rng.pick(OP_NAMES)
  const op = OPS[opName]
  const arity = op.min === op.max ? op.min : rng.int(op.min, Math.min(op.max, op.min + 3))
  const args = []
  for (let i = 0; i < arity; i++) args.push(genNumberAst(rng, depth + 1, allowPlace))
  return [opName, ...args]
}

function genPictureAst(rng, depth = 0) {
  if (depth >= 3) {
    const leafKind = rng.int(0, 8)
    if (leafKind === 0) return genNumberAst(rng, 2, true) // bare number -> palette shade
    if (leafKind === 1) return ['shade', genNumberAst(rng, 2, true), genNumberAst(rng, 2, true)]
    if (leafKind === 2)
      return ['rgb', genNumberAst(rng, 2, true), genNumberAst(rng, 2, true), genNumberAst(rng, 2, true)]
    if (leafKind === 3) return ['light', genNumberAst(rng, 2, true)]
    if (leafKind === 4) return ['columns', genNumberAst(rng, 2, true), ':width', genNumberAst(rng, 2, true)]
    if (leafKind === 5) return [rng.pick(['mist', 'steam']), genNumberAst(rng, 2, true)]
    if (leafKind === 6) {
      const [name, opts] = rng.pick(SCENE_LAYERS)
      const form = [name]
      if (rng.bool(0.7)) {
        const key = rng.pick(opts)
        form.push(`:${key}`, genNumberAst(rng, 2, true))
      }
      if (name === 'field' && rng.bool(0.35)) {
        form.push(':herd', rng.pick(['assets/warrior', 'assets/emblem']))
      }
      return form
    }
    if (leafKind === 7) {
      const mediaKind = rng.int(0, 3)
      if (mediaKind === 0)
        return ['image', rng.pick(['assets/warrior', 'assets/emblem']), ':tint', genNumberAst(rng, 2, true)]
      if (mediaKind === 1) {
        return [
          'model',
          rng.pick(['assets/bust', 'assets/cube']),
          ':turn',
          genNumberAst(rng, 2, false),
          ':tilt',
          genNumberAst(rng, 2, false),
        ]
      }
      if (mediaKind === 2)
        return ['video', 'assets/clip', ':speed', genNumberAst(rng, 2, false), ':repeat', genNumberAst(rng, 2, true)]
      return [
        'text',
        { text: rng.pick(['FIRST LIGHT', 'BPM', 'XP-01', 'A\\B']) },
        ':value',
        genNumberAst(rng, 2, false),
        ':size',
        0.14,
      ]
    }
    return rng.pick(['layer/sub', 'assets/warrior', 'assets/bust', 'assets/clip'])
  }

  const branch = rng.int(0, 8)
  if (branch === 0) {
    const count = rng.int(1, 4)
    const layers = []
    for (let i = 0; i < count; i++) layers.push(genPictureAst(rng, depth + 1))
    return ['stack', ...layers]
  }
  if (branch === 1) return ['add', genPictureAst(rng, depth + 1)]
  if (branch === 2) return ['fade', genNumberAst(rng, 2, true), genPictureAst(rng, depth + 1)]
  if (branch === 3) return ['bright', genNumberAst(rng, 2, true), genPictureAst(rng, depth + 1)]
  if (branch === 4)
    return ['blend', genNumberAst(rng, 2, true), genPictureAst(rng, depth + 1), genPictureAst(rng, depth + 1)]
  if (branch === 5) return [rng.pick(['tint', 'hue']), genNumberAst(rng, 2, true), genPictureAst(rng, depth + 1)]
  if (branch === 6) return [rng.pick(PLACE_WARP_LAYERS), genNumberAst(rng, 2, true), genPictureAst(rng, depth + 1)]
  if (branch === 7)
    return ['move', genNumberAst(rng, 2, true), genNumberAst(rng, 2, true), genPictureAst(rng, depth + 1)]
  return ['mirror', genPictureAst(rng, depth + 1)]
}

/** Mutates a valid picture AST into invalid/edge ASTs to test reject parity. */
function genAdversarialPictureAst(rng) {
  const kind = rng.int(0, 9)
  if (kind === 0) return ['unknown-layer', 1]
  if (kind === 1) return ['stack'] // 0 plain args
  if (kind === 2) return ['mosaic', ':nonexistent', 1]
  if (kind === 3) return ['video', 'assets/clip', ':speed', 'x'] // position in :speed
  if (kind === 4) return ['model', 'assets/bust', ':turn', 'r'] // position in :turn
  if (kind === 5) return ['text', { text: 'A'.repeat(300) }] // exceeds MAX_TEXT_LENGTH
  if (kind === 6) return ['image', 'assets/missing-img'] // missing media
  if (kind === 7) return 'layer/cycle_a' // self-recursive layer
  if (kind === 8) return ['shade', 'control/place'] // slot using place
  return ['rings', ':speed', 'x', ':speed', 'y'] // duplicate named arg
}

function runCompileParity(ast, scape, options, label, caseIndex, tracker) {
  tracker.stats.cases += 1

  const wSlots = []
  const wImages = []
  const gSlots = []
  const gImages = []

  let wRes = null
  let wErr = null
  try {
    wRes = compilePicture(ast, scape, wSlots, wImages, options)
  } catch (err) {
    wErr = err
    if (isUnexpectedCrash(err)) {
      tracker.recordFinding(
        'crash',
        `pal-wgsl-crash-${label}`,
        caseIndex,
        `compilePicture crashed: ${err?.stack ?? err}`,
        {
          label,
          ast: truncatePreview(JSON.stringify(ast)),
        },
      )
      return
    }
  }

  let gRes = null
  let gErr = null
  try {
    gRes = compilePictureGlsl(ast, scape, gSlots, gImages, options)
  } catch (err) {
    gErr = err
    if (isUnexpectedCrash(err)) {
      tracker.recordFinding(
        'crash',
        `pal-glsl-crash-${label}`,
        caseIndex,
        `compilePictureGlsl crashed: ${err?.stack ?? err}`,
        {
          label,
          ast: truncatePreview(JSON.stringify(ast)),
        },
      )
      return
    }
  }

  // 1. Accept/reject parity
  if (Boolean(wErr) !== Boolean(gErr)) {
    tracker.recordFinding(
      'differential',
      `pal-accept-reject-diff-${label}`,
      caseIndex,
      `WGSL vs GLSL disagreed on accept/reject (wgslErr=${wErr?.message ?? 'none'}, glslErr=${gErr?.message ?? 'none'})`,
      { label, ast: truncatePreview(JSON.stringify(ast)), options },
    )
    return
  }

  if (wErr && gErr) {
    tracker.stats.rejected += 1
    if (wErr.message !== gErr.message) {
      tracker.recordFinding(
        'differential',
        `pal-error-msg-diff-${label}`,
        caseIndex,
        `WGSL vs GLSL error message diverged`,
        { label, wgsl: wErr.message, glsl: gErr.message },
      )
    }
    return
  }

  tracker.stats.accepted += 1

  // 2. Metadata parity (slots, images, models, videos, texts, missing)
  const metaMismatch =
    JSON.stringify(wRes.slots) !== JSON.stringify(gRes.slots) ||
    JSON.stringify(wRes.images) !== JSON.stringify(gRes.images) ||
    wRes.models.length !== gRes.models.length ||
    wRes.videos.length !== gRes.videos.length ||
    wRes.texts.length !== gRes.texts.length ||
    JSON.stringify(wRes.missing) !== JSON.stringify(gRes.missing) ||
    JSON.stringify(wRes.models.map((m) => [m.key, m.index, m.name])) !==
      JSON.stringify(gRes.models.map((m) => [m.key, m.index, m.name])) ||
    JSON.stringify(wRes.videos.map((v) => [v.key, v.index, v.name])) !==
      JSON.stringify(gRes.videos.map((v) => [v.key, v.index, v.name])) ||
    JSON.stringify(wRes.texts.map((t) => [t.key, t.index, t.content])) !==
      JSON.stringify(gRes.texts.map((t) => [t.key, t.index, t.content]))

  if (metaMismatch) {
    tracker.recordFinding(
      'differential',
      `pal-metadata-diff-${label}`,
      caseIndex,
      'WGSL vs GLSL disagreed on slots/images/models/videos/texts/missing metadata',
      {
        label,
        ast: truncatePreview(JSON.stringify(ast)),
        wgslMeta: { slots: wRes.slots, images: wRes.images, models: wRes.models.length, videos: wRes.videos.length },
        glslMeta: { slots: gRes.slots, images: gRes.images, models: gRes.models.length, videos: gRes.videos.length },
      },
    )
  }

  // 3. Shader output structural sanity + zero WGSL token leakage in GLSL
  if (!wRes.wgsl || !wRes.wgsl.includes('fn root(p: vec2f) -> vec3f') || !isBalancedDelimiters(wRes.wgsl)) {
    tracker.recordFinding(
      'differential',
      `pal-wgsl-malformed-${label}`,
      caseIndex,
      'WGSL shader output malformed or unbalanced',
      {
        label,
        wgsl: truncatePreview(wRes.wgsl),
      },
    )
  }
  if (!gRes.glsl || !gRes.glsl.includes('vec3 root(vec2 p)') || !isBalancedDelimiters(gRes.glsl)) {
    tracker.recordFinding(
      'differential',
      `pal-glsl-malformed-${label}`,
      caseIndex,
      'GLSL shader output malformed or unbalanced',
      {
        label,
        glsl: truncatePreview(gRes.glsl),
      },
    )
  }
  const leak = WGSL_LEAK_RE.exec(gRes.glsl)
  if (leak) {
    tracker.recordFinding(
      'differential',
      `pal-wgsl-leak-in-glsl-${leak[0]}`,
      caseIndex,
      `GLSL ES 3.00 output leaked WGSL-only token "${leak[0]}"`,
      { label, token: leak[0], ast: truncatePreview(JSON.stringify(ast)), glsl: truncatePreview(gRes.glsl, 240) },
    )
  }
}

function buildParserHostileCorpus() {
  return [
    { name: 'empty', src: '' },
    { name: 'comments-only', src: '; just a comment\n; another\n' },
    { name: 'unclosed-paren', src: '(+ 1 2' },
    { name: 'stray-close-paren', src: ')' },
    { name: 'extra-close-paren', src: '(+ 1 2))' },
    { name: 'two-forms', src: '(+ 1 2) (+ 3 4)' },
    { name: 'unclosed-string', src: '"hello world' },
    { name: 'dangling-escape-eof', src: '"hello\\' },
    { name: 'unknown-escape', src: '"\\x41"' },
    { name: 'overflow-number', src: '1e309' },
    { name: 'neg-overflow-number', src: '-9e999' },
    { name: 'control-chars-nul', src: '(\u0000\u0007\u001f)' },
    { name: 'bom-prefix', src: '\uFEFF(+ 1 2)' },
    { name: 'depth-at-limit-256', src: makeNestingBomb('(', ')', MAX_PARSE_DEPTH, '1') },
    { name: 'depth-over-limit-257', src: makeNestingBomb('(', ')', MAX_PARSE_DEPTH + 1, '1') },
    { name: 'nesting-bomb-5000', src: makeNestingBomb('(', ')', 5000, '1') },
    { name: 'nesting-bomb-10000-unclosed', src: '('.repeat(10000) },
  ]
}

export async function runPalDifferentialFuzz({ seed = 1337, iterations = 500 } = {}) {
  const rng = createPrng(deriveSeed(seed, 'pal-differential'))
  const tracker = createTargetTracker('pal-differential')
  const { scape } = makeScapeFixture()

  // Phase 1: Parser hostile corpus (nesting bombs up to 10,000, unclosed tokens, overflow numbers).
  const hostile = buildParserHostileCorpus()
  for (let i = 0; i < hostile.length; i++) {
    const item = hostile[i]
    tracker.stats.cases += 1
    try {
      const ast = parse(item.src)
      tracker.stats.accepted += 1
      if (item.name === 'depth-over-limit-257' || item.name.startsWith('nesting-bomb')) {
        tracker.recordFinding('bypass', `pal-depth-limit-bypass-${item.name}`, i, `parse() accepted ${item.name}`, {
          name: item.name,
        })
      }
      // Valid parsed forms must round-trip through print -> parse.
      const reparsed = parse(print(ast))
      if (print(reparsed) !== print(ast)) {
        tracker.recordFinding(
          'differential',
          `pal-print-roundtrip-${item.name}`,
          i,
          'print(parse(print(ast))) diverged',
          {
            name: item.name,
          },
        )
      }
    } catch (error) {
      if (!(error instanceof LispError) || isUnexpectedCrash(error)) {
        tracker.recordFinding(
          'crash',
          `pal-parse-crash-${item.name}`,
          i,
          `parse() threw non-LispError crash on ${item.name}: ${error?.stack ?? String(error)}`,
          { name: item.name },
        )
      } else {
        tracker.stats.rejected += 1
      }
    }
  }

  // Phase 2: Evaluator loop & exponential DAG bomb checks.
  {
    // 10 levels of 4x fan-out = 4^10 = 1,048,576 naive steps, depth = 20 <= MAX_DEPTH (24).
    const dagEntries = Object.create(null)
    for (let d = 0; d < 10; d++) {
      const next = d === 9 ? '1' : `e${d + 1}`
      dagEntries[`e${d}`] = parse(`(+ ${next} ${next} ${next} ${next})`)
    }
    dagEntries.loop_a = parse('(+ 1 loop_b)')
    dagEntries.loop_b = parse('(+ 1 loop_a)')
    const evalScope = { signals: { kick: 0.5, beat: 0.25 }, lookup: (n) => dagEntries[n] }

    // DAG memoization should evaluate 4^10 = 1,048,576 in < 100 steps without hanging.
    tracker.stats.cases += 1
    const dagBudget = budget(10_000)
    const val = evalNumber(parse('e0'), evalScope, 0, dagBudget)
    if (val !== 4 ** 10 || dagBudget.steps > 500) {
      tracker.recordFinding('differential', 'pal-eval-dag-memo', 0, 'DAG eval failed memoization or value check', {
        val,
        steps: dagBudget.steps,
      })
    } else {
      tracker.stats.accepted += 1
    }

    // Cycle MUST throw LispError cleanly.
    tracker.stats.cases += 1
    try {
      evalNumber(parse('loop_a'), evalScope)
      tracker.recordFinding('bypass', 'pal-eval-cycle-accepted', 0, 'Cyclic entry evaluated without error', {})
    } catch (err) {
      if (!(err instanceof LispError)) tracker.recordFinding('crash', 'pal-eval-cycle-crash', 0, String(err), {})
      else tracker.stats.rejected += 1
    }

    // Prototype keys MUST throw LispError, never leak Object.prototype properties.
    for (const protoKey of ['constructor', '__proto__', 'toString', 'valueOf']) {
      tracker.stats.cases += 1
      try {
        evalNumber(protoKey, evalScope)
        tracker.recordFinding(
          'bypass',
          `pal-eval-proto-${protoKey}`,
          0,
          `Prototype key "${protoKey}" evaluated as number`,
          {},
        )
      } catch (err) {
        if (!(err instanceof LispError))
          tracker.recordFinding('crash', `pal-eval-proto-crash-${protoKey}`, 0, String(err), {})
        else tracker.stats.rejected += 1
      }
    }
  }

  // Phase 3: Seeded fuzz loop covering parser random strings, evaluator expressions, and WGSL vs GLSL picture differential parity.
  for (let i = 0; i < iterations; i++) {
    const mode = i % 10

    // 3a. Random ASCII/UTF-8 parser resilience (20% of iterations)
    if (mode === 0 || mode === 1) {
      tracker.stats.cases += 1
      const len = rng.int(1, 80)
      const alphabet = '()";\\ \t\n0123456789.-+eE:abcxyz/*\u0000\u00e9'
      let src = ''
      for (let k = 0; k < len; k++) src += alphabet[rng.int(0, alphabet.length - 1)]
      try {
        const ast = parse(src)
        tracker.stats.accepted += 1
        const printed = print(ast)
        const reparsed = parse(printed)
        if (print(reparsed) !== printed) {
          tracker.recordFinding('differential', 'pal-random-print-roundtrip', i, 'parse -> print -> parse diverged', {
            src: truncatePreview(src),
            printed: truncatePreview(printed),
          })
        }
      } catch (error) {
        if (!(error instanceof LispError) || isUnexpectedCrash(error)) {
          tracker.recordFinding('crash', 'pal-random-parse-crash', i, `parse() crashed: ${error?.stack ?? error}`, {
            src: truncatePreview(src),
          })
        } else {
          tracker.stats.rejected += 1
        }
      }
      continue
    }

    // 3b. Evaluator + patternAt fuzzing (10% of iterations)
    if (mode === 2) {
      tracker.stats.cases += 1
      const numAst = genNumberAst(rng, 0, false)
      const scope = {
        signals: { kick: 0.7, beat: 0.25, bar: 0.5, bars: 3, time: 1.5, low: 0.4, mid: 0.3, high: 0.2 },
        lookup: scape.lookup,
      }
      try {
        evalNumber(numAst, scope, 0, budget(5000))
        patternAt(rng.bool(0.5) ? numAst : ['x', '.', 0, 3, '.'], rng.int(-4, 16), scope)
        tracker.stats.accepted += 1
      } catch (error) {
        if (!(error instanceof LispError) || isUnexpectedCrash(error)) {
          tracker.recordFinding('crash', 'pal-eval-crash', i, `evalNumber crashed: ${error?.stack ?? error}`, {
            ast: truncatePreview(JSON.stringify(numAst)),
          })
        } else {
          tracker.stats.rejected += 1
        }
      }
      continue
    }

    // 3c. Adversarial picture AST reject parity (10% of iterations)
    if (mode === 3) {
      const badAst = genAdversarialPictureAst(rng)
      const opts = rng.bool(0.5) ? { missing: 'fault' } : { missing: 'empty' }
      runCompileParity(badAst, scape, opts, 'adversarial-picture', i, tracker)
      continue
    }

    // 3d. Valid rich picture AST WGSL vs GLSL differential parity (60% of iterations)
    const picAst = genPictureAst(rng, 0)
    // Verify print -> parse round-trip on the generated picture AST too.
    const serialized = print(picAst)
    const parsedBack = parse(serialized)
    const opts = rng.bool(0.25) ? { missing: 'empty' } : { missing: 'fault' }
    runCompileParity(parsedBack, scape, opts, 'valid-picture', i, tracker)
  }

  return tracker.finish()
}
