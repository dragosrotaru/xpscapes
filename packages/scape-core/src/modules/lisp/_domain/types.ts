import { LAYERS, VOICES } from '@xpscapes/plugins'
import { expandMacros } from './macros.ts'
import { CONSTANTS, OPS, PLACES, SIGNALS, table } from './ops.ts'
import { isList, isText, parse, type Ast, type Span } from './parse.ts'

/**
 * Optional value, unit, and timing-rate type checker for `.pal` files.
 *
 * Type annotations live strictly in `;@type` comments so adding, editing, or
 * removing annotations leaves `print(parse(source))` and `closure2:` digests
 * bit-identical.
 *
 * Rate lattice:
 *   static < control < { audio, frame }
 * `audio` and `frame` are incomparable: combining them or placing a higher-rate
 * expression inside a lower-rate slot produces a hard `RATE_MISMATCH` error.
 */

export const UNITS = [
  'Hz',
  'bars',
  '0..1',
  '-1..1',
  'dB',
  'rad',
  's',
  'ms',
  'semitones',
  'steps',
  'bpm',
  'int',
  'scalar',
] as const

export type Unit = (typeof UNITS)[number]

const UNIT_SET: ReadonlySet<string> = new Set(UNITS)

/** Physical / dimensional units that do not freely coerce into one another. */
const DIMENSIONAL_UNITS: ReadonlySet<Unit> = new Set([
  'Hz',
  'bars',
  'dB',
  'rad',
  's',
  'ms',
  'semitones',
  'steps',
  'bpm',
])

export const RATE_TIERS = ['static', 'control', 'audio', 'frame'] as const
export type RateTier = (typeof RATE_TIERS)[number]

const RATE_SET: ReadonlySet<string> = new Set(RATE_TIERS)

export type ValueKind =
  | 'number'
  | 'layer'
  | 'synth'
  | 'voice'
  | 'pattern'
  | 'text'
  | 'symbol'
  | 'list'
  | 'dmx'
  | 'song'
  | 'palette'
  | 'macro'
  | 'word'
  | 'unknown'

export type Interval = readonly [min: number, max: number]

export type InferredType = {
  readonly kind: ValueKind
  readonly unit?: Unit
  readonly rate: RateTier
  readonly interval?: Interval
}

export type TypeDiagnosticSeverity = 'error' | 'warning'

export type TypeDiagnosticCode =
  | 'RATE_MISMATCH'
  | 'BOUNDS_VIOLATION'
  | 'PRAGMA_SYNTAX'
  | 'UNIT_MISMATCH'
  | 'RANGE_EXCEEDED'

export type TypeDiagnostic = {
  readonly code: TypeDiagnosticCode
  readonly severity: TypeDiagnosticSeverity
  readonly message: string
  readonly path: string
  readonly span?: Span
  readonly entry?: string
}

export type TypePragma = {
  readonly line: number
  readonly span: Span
  readonly path?: string
  readonly unit?: Unit
  readonly range?: Interval
  readonly rate?: RateTier
  readonly raw: string
}

export type ParsePragmasResult = {
  readonly pragmas: readonly TypePragma[]
  readonly diagnostics: readonly TypeDiagnostic[]
}

export type CheckPalTypesOptions = {
  /** Logical entry name such as `"picture"`, `"synth/veil"`, `"control/glow"`, `"band/keys"`, `"dmx"`, `"song"`, `"tempo"`. */
  entry?: string
  /** Other entries in the Scape for cross-entry type resolution, word definitions, and macro expansion. */
  texts?: Readonly<Record<string, string>>
  /** Precomputed external symbol types (for custom signals or audio-rate bindings). */
  env?: Readonly<Record<string, InferredType>>
  /** Known song part names (treated as control-rate `0..1` signals). */
  songParts?: ReadonlySet<string>
  /** Expand macros when `texts` contains `macros/*` entries (default: `true`). */
  expandMacros?: boolean
}

export type TypeCheckResult = {
  readonly type: InferredType
  readonly pragmas: readonly TypePragma[]
  readonly types: ReadonlyMap<string, InferredType>
  readonly diagnostics: readonly TypeDiagnostic[]
  readonly errors: readonly TypeDiagnostic[]
  readonly warnings: readonly TypeDiagnostic[]
  readonly ok: boolean
}

/** True when `actual <= allowed` in the rate lattice `static < control < {audio, frame}`. */
export function rateSatisfies(actual: RateTier, allowed: RateTier): boolean {
  if (actual === allowed) return true
  if (actual === 'static') return true
  if (actual === 'control') return allowed === 'audio' || allowed === 'frame'
  return false
}

/** Least upper bound in `static < control < {audio, frame}`, or `'conflict'` for `audio` vs `frame`. */
export function joinRate(a: RateTier, b: RateTier): RateTier | 'conflict' {
  if (a === b) return a
  if (a === 'static') return b
  if (b === 'static') return a
  if (a === 'control') return b
  if (b === 'control') return a
  return 'conflict'
}

/** True when `actual` can flow into a slot expecting `expected` without a unit mismatch warning. */
export function unitsCompatible(actual: Unit | undefined, expected: Unit | undefined): boolean {
  if (actual === undefined || expected === undefined) return true
  if (actual === expected) return true
  if (actual === 'scalar' || expected === 'scalar') return true
  if (actual === '0..1' && expected === '-1..1') return true
  if (actual === 'int' && (expected === 'steps' || expected === 'bpm' || expected === 'bars')) return true
  if (expected === 'int' && !DIMENSIONAL_UNITS.has(actual)) return true
  return false
}

const MAX_PRAGMA_LENGTH = 512

const RANGE_TOKEN =
  /^\[\s*(-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*\.\.\s*(-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*\]$/

function tokenizePragmaBody(body: string): string[] | null {
  const tokens: string[] = []
  let i = 0
  while (i < body.length) {
    while (i < body.length && /\s/.test(body[i]!)) i++
    if (i >= body.length) break
    if (body[i] === '[') {
      const close = body.indexOf(']', i)
      if (close < 0) return null
      tokens.push(body.slice(i, close + 1))
      i = close + 1
    } else {
      let end = i
      while (end < body.length && !/\s/.test(body[end]!) && body[end] !== '[') end++
      tokens.push(body.slice(i, end))
      i = end
    }
  }
  return tokens
}

function nextCodeOffset(source: string, from: number): number {
  let i = from
  while (i < source.length) {
    const c = source[i]!
    if (/\s/.test(c)) {
      i++
    } else if (c === ';') {
      while (i < source.length && source[i] !== '\n') i++
    } else {
      return i
    }
  }
  return source.length
}

function nodeAtPath(root: Ast, path: string): Ast | undefined {
  if (path === '') return root
  let cur: Ast = root
  for (const seg of path.slice(1).split('/')) {
    if (!isList(cur)) return undefined
    const idx = Number(seg)
    if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined
    cur = cur[idx]!
  }
  return cur
}

/**
 * Parses `;@type <Unit>? [<min>..<max>]? @<rate>?` comment pragmas from Pal source text.
 * Strings are skipped so `";@type ..."` inside quotes is never treated as a pragma.
 * When `source` parses as valid Pal, each pragma receives the AST slash-path of the
 * immediately following expression.
 */
export function parseTypePragmas(source: string): ParsePragmasResult {
  const rawPragmas: {
    line: number
    span: Span
    nextOffset: number
    unit?: Unit
    range?: Interval
    rate?: RateTier
    raw: string
  }[] = []
  const diagnostics: TypeDiagnostic[] = []

  let i = 0
  let line = 1
  while (i < source.length) {
    const c = source[i]!
    if (c === '\n') {
      line++
      i++
      continue
    }
    if (c === '"') {
      i++
      while (i < source.length) {
        const d = source[i]!
        if (d === '\n') line++
        if (d === '\\') {
          i += 2
          continue
        }
        if (d === '"') {
          i++
          break
        }
        i++
      }
      continue
    }
    if (c === ';') {
      const start = i
      const commentLine = line
      while (i < source.length && source[i] !== '\n') i++
      const end = i
      const raw = source.slice(start, end)
      if (!raw.startsWith(';@type')) continue
      if (raw.length > MAX_PRAGMA_LENGTH) {
        diagnostics.push({
          code: 'PRAGMA_SYNTAX',
          severity: 'error',
          message: `Type pragma exceeds maximum length of ${MAX_PRAGMA_LENGTH} characters.`,
          path: '',
          span: { start, end },
        })
        continue
      }

      const afterTag = raw.slice(';@type'.length)
      if (afterTag.length > 0 && !/^\s/.test(afterTag)) {
        diagnostics.push({
          code: 'PRAGMA_SYNTAX',
          severity: 'error',
          message: `Malformed type pragma "${raw}". Expected whitespace after ";@type".`,
          path: '',
          span: { start, end },
        })
        continue
      }

      const tokens = tokenizePragmaBody(afterTag.trim())
      if (tokens === null || tokens.length === 0) {
        diagnostics.push({
          code: 'PRAGMA_SYNTAX',
          severity: 'error',
          message: `Malformed type pragma "${raw}". Provide at least a unit, [min..max] range, or @rate.`,
          path: '',
          span: { start, end },
        })
        continue
      }

      let unit: Unit | undefined
      let range: Interval | undefined
      let rate: RateTier | undefined
      let bad = false

      for (const tok of tokens) {
        if (tok.startsWith('[')) {
          if (range !== undefined) {
            diagnostics.push({
              code: 'PRAGMA_SYNTAX',
              severity: 'error',
              message: `Duplicate range "${tok}" in type pragma.`,
              path: '',
              span: { start, end },
            })
            bad = true
            break
          }
          const m = RANGE_TOKEN.exec(tok)
          if (!m) {
            diagnostics.push({
              code: 'PRAGMA_SYNTAX',
              severity: 'error',
              message: `Invalid range "${tok}" in type pragma. Use [min..max] with finite numbers.`,
              path: '',
              span: { start, end },
            })
            bad = true
            break
          }
          const lo = Number(m[1])
          const hi = Number(m[2])
          if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo > hi) {
            diagnostics.push({
              code: 'PRAGMA_SYNTAX',
              severity: 'error',
              message: `Invalid range "${tok}" in type pragma: min must be <= max and finite.`,
              path: '',
              span: { start, end },
            })
            bad = true
            break
          }
          range = [lo, hi]
        } else if (tok.startsWith('@')) {
          if (rate !== undefined) {
            diagnostics.push({
              code: 'PRAGMA_SYNTAX',
              severity: 'error',
              message: `Duplicate rate "${tok}" in type pragma.`,
              path: '',
              span: { start, end },
            })
            bad = true
            break
          }
          const r = tok.slice(1)
          if (!RATE_SET.has(r)) {
            diagnostics.push({
              code: 'PRAGMA_SYNTAX',
              severity: 'error',
              message: `Unknown rate "${tok}" in type pragma. Use @static, @control, @audio, or @frame.`,
              path: '',
              span: { start, end },
            })
            bad = true
            break
          }
          rate = r as RateTier
        } else {
          if (unit !== undefined) {
            diagnostics.push({
              code: 'PRAGMA_SYNTAX',
              severity: 'error',
              message: `Unexpected or duplicate unit token "${tok}" in type pragma.`,
              path: '',
              span: { start, end },
            })
            bad = true
            break
          }
          if (!UNIT_SET.has(tok)) {
            diagnostics.push({
              code: 'PRAGMA_SYNTAX',
              severity: 'error',
              message: `Unknown unit "${tok}" in type pragma. Valid units: ${UNITS.join(', ')}.`,
              path: '',
              span: { start, end },
            })
            bad = true
            break
          }
          unit = tok as Unit
        }
      }

      if (bad) continue

      const nextOffset = nextCodeOffset(source, end)
      if (nextOffset >= source.length || source[nextOffset] === ')') {
        diagnostics.push({
          code: 'PRAGMA_SYNTAX',
          severity: 'error',
          message: 'A ;@type pragma must appear immediately before an expression.',
          path: '',
          span: { start, end },
        })
        continue
      }

      rawPragmas.push({
        line: commentLine,
        span: { start, end },
        nextOffset,
        ...(unit !== undefined ? { unit } : {}),
        ...(range !== undefined ? { range } : {}),
        ...(rate !== undefined ? { rate } : {}),
        raw,
      })
      continue
    }
    i++
  }

  // Attach each pragma to the AST slash-path whose span starts at `nextOffset`.
  let spans: Map<string, Span> | undefined
  let ast: Ast | undefined
  try {
    spans = new Map<string, Span>()
    ast = parse(source, { spans })
  } catch {
    spans = undefined
  }

  const startToPath = new Map<number, string>()
  if (spans) {
    for (const [path, span] of spans) {
      const existing = startToPath.get(span.start)
      if (existing === undefined || path.length < existing.length) {
        startToPath.set(span.start, path)
      }
    }
  }

  const pragmas: TypePragma[] = rawPragmas.map((p) => {
    let attachedPath = startToPath.get(p.nextOffset)
    // If a pragma is placed directly before `:key <value>`, attach it to `<value>`.
    if (attachedPath !== undefined && ast !== undefined && spans) {
      const target = nodeAtPath(ast, attachedPath)
      if (typeof target === 'string' && target.startsWith(':')) {
        const lastSlash = attachedPath.lastIndexOf('/')
        if (lastSlash >= 0) {
          const parentPath = attachedPath.slice(0, lastSlash)
          const idx = Number(attachedPath.slice(lastSlash + 1))
          const siblingPath = parentPath + '/' + (idx + 1)
          if (spans.has(siblingPath)) attachedPath = siblingPath
        }
      }
    }
    return {
      line: p.line,
      span: p.span,
      ...(attachedPath !== undefined ? { path: attachedPath } : {}),
      ...(p.unit !== undefined ? { unit: p.unit } : {}),
      ...(p.range !== undefined ? { range: p.range } : {}),
      ...(p.rate !== undefined ? { rate: p.rate } : {}),
      raw: p.raw,
    }
  })

  return { pragmas, diagnostics }
}

type SlotContract = {
  readonly rate: RateTier
  readonly unit?: Unit
  /** Hard domain bounds: static out-of-range values emit `BOUNDS_VIOLATION` errors. */
  readonly hardBounds?: Interval
  /** Advisory bounds: dynamic inferred intervals outside emit `RANGE_EXCEEDED` warnings. */
  readonly softBounds?: Interval
}

const SYNTH_BLOCK_SLOTS: Readonly<Record<string, Readonly<Record<string, SlotContract>>>> = table({
  osc: table({
    voices: { rate: 'control', unit: 'int', hardBounds: [1, 8] },
    detune: { rate: 'control', unit: '0..1', hardBounds: [0, 1] },
    pitch: { rate: 'control', unit: 'semitones', hardBounds: [-48, 48] },
    octave: { rate: 'control', unit: 'int', hardBounds: [-4, 4] },
    level: { rate: 'control', unit: '0..1', hardBounds: [0, 1] },
    fm: { rate: 'control', unit: 'scalar', hardBounds: [0, 12] },
    ratio: { rate: 'control', unit: 'scalar', hardBounds: [0.125, 16] },
  }),
  grain: table({
    position: { rate: 'control', unit: '0..1', hardBounds: [0, 1] },
    spread: { rate: 'control', unit: '0..1', hardBounds: [0, 1] },
    size: { rate: 'control', unit: 's', hardBounds: [0.01, 1] },
    density: { rate: 'control', unit: 'Hz', hardBounds: [1, 60] },
  }),
  env: table({
    attack: { rate: 'control', unit: 's', hardBounds: [0, 10] },
    decay: { rate: 'control', unit: 's', hardBounds: [0, 10] },
    sustain: { rate: 'control', unit: '0..1', hardBounds: [0, 1] },
    release: { rate: 'control', unit: 's', hardBounds: [0, 15] },
  }),
  filter: table({
    cutoff: { rate: 'control', unit: 'Hz', hardBounds: [20, 20000] },
    res: { rate: 'control', unit: '0..1', hardBounds: [0, 1] },
    depth: { rate: 'control', unit: 'scalar', hardBounds: [0, 8] },
    rate: { rate: 'control', unit: 'Hz', hardBounds: [0.01, 30] },
  }),
  pan: table({
    position: { rate: 'control', unit: '-1..1', hardBounds: [-1, 1] },
    depth: { rate: 'control', unit: '0..1', hardBounds: [0, 1] },
    rate: { rate: 'control', unit: 'Hz', hardBounds: [0.01, 30] },
  }),
  chorus: table({
    depth: { rate: 'control', unit: '0..1', hardBounds: [0, 1] },
    rate: { rate: 'control', unit: 'Hz', hardBounds: [0.01, 30] },
  }),
  tremolo: table({
    depth: { rate: 'control', unit: '0..1', hardBounds: [0, 1] },
    rate: { rate: 'control', unit: 'Hz', hardBounds: [0.01, 30] },
  }),
  drive: table({
    amount: { rate: 'control', unit: '0..1', hardBounds: [0, 1] },
  }),
})

const VOICE_SLOTS: Readonly<Record<string, SlotContract>> = table({
  level: { rate: 'control', unit: '0..1', hardBounds: [0, 1] },
  gain: { rate: 'control', unit: '0..1', hardBounds: [0, 1] },
  pan: { rate: 'control', unit: '-1..1', hardBounds: [-1, 1] },
  hall: { rate: 'control', unit: '0..1', hardBounds: [0, 1] },
  echo: { rate: 'control', unit: '0..1', hardBounds: [0, 1] },
  pump: { rate: 'control', unit: '0..1', hardBounds: [0, 1] },
  from: { rate: 'control', unit: '0..1', hardBounds: [0, 1] },
  tone: { rate: 'control', unit: '0..1', hardBounds: [0, 1] },
  decay: { rate: 'control', unit: '0..1', hardBounds: [0, 1] },
  drive: { rate: 'control', unit: '0..1', hardBounds: [0, 1] },
  res: { rate: 'control', unit: '0..1', hardBounds: [0, 1] },
  down: { rate: 'control', unit: '0..1', hardBounds: [0, 1] },
  gate: { rate: 'control', unit: 'steps', hardBounds: [0.1, 512] },
  bars: { rate: 'control', unit: 'bars', hardBounds: [0.1, 256] },
  loop: { rate: 'control', unit: 'bars', hardBounds: [0, 256] },
  octave: { rate: 'control', unit: 'int', hardBounds: [-4, 4] },
  pitch: { rate: 'control', unit: 'semitones', hardBounds: [-48, 48] },
  cutoff: { rate: 'control', unit: 'Hz', hardBounds: [20, 20000] },
  bpm: { rate: 'static', unit: 'bpm', hardBounds: [20, 300] },
})

/** CPU-only picture layer slots that reject GPU pixel positions `x, y, r, a` (matching `compile.ts`). */
const CPU_LAYER_SLOTS: Readonly<Record<string, Readonly<Record<string, SlotContract>>>> = table({
  video: table({
    speed: { rate: 'control', unit: 'scalar' },
  }),
  model: table({
    turn: { rate: 'control', unit: 'rad' },
    tilt: { rate: 'control', unit: 'rad' },
    light: { rate: 'control', unit: 'scalar' },
  }),
  text: table({
    value: { rate: 'control', unit: 'scalar' },
    digits: { rate: 'control', unit: 'int', hardBounds: [0, 4] },
    size: { rate: 'control', unit: '0..1', hardBounds: [0.02, 1] },
    align: { rate: 'control', unit: '-1..1', hardBounds: [-1, 1] },
    weight: { rate: 'control', unit: 'int', hardBounds: [100, 900] },
    mono: { rate: 'control', unit: '0..1', hardBounds: [0, 1] },
    box: { rate: 'control', unit: '0..1', hardBounds: [0, 1] },
    tint: { rate: 'frame', unit: '0..1' },
    repeat: { rate: 'frame', unit: '0..1' },
  }),
})

const DMX_FIXTURE_SLOTS: Readonly<Record<string, SlotContract>> = table({
  address: { rate: 'static', unit: 'int', hardBounds: [1, 512] },
  universe: { rate: 'static', unit: 'int', hardBounds: [0, 16] },
  fps: { rate: 'static', unit: 'int', hardBounds: [1, 44] },
  pixels: { rate: 'static', unit: 'int', hardBounds: [1, 170] },
  'master-value': { rate: 'static', unit: 'int', hardBounds: [0, 255] },
  channels: { rate: 'static', unit: 'int', hardBounds: [1, 64] },
  'mode-ch': { rate: 'static', unit: 'int', hardBounds: [1, 64] },
  'off-val': { rate: 'static', unit: 'int', hardBounds: [0, 255] },
  'active-val': { rate: 'static', unit: 'int', hardBounds: [0, 255] },
  'pattern-ch': { rate: 'static', unit: 'int', hardBounds: [1, 64] },
  'color-ch': { rate: 'static', unit: 'int', hardBounds: [1, 64] },
  'intensity-ch': { rate: 'static', unit: 'int', hardBounds: [1, 64] },
  'min-energy': { rate: 'static', unit: '0..1', hardBounds: [0, 1] },
})

const DMX_ENUM_KEYS = new Set(['layout', 'master', 'role', 'band', 'source'])
const DMX_BYTE_LIST_KEYS = new Set(['patterns', 'colors'])

/** Fallback contracts for universal named options when used on standalone or custom forms. */
const UNIVERSAL_SLOTS: Readonly<Record<string, SlotContract>> = table({
  cutoff: { rate: 'control', unit: 'Hz', hardBounds: [20, 20000] },
  gain: { rate: 'control', unit: '0..1', hardBounds: [0, 1] },
  bpm: { rate: 'static', unit: 'bpm', hardBounds: [20, 300] },
  address: { rate: 'static', unit: 'int', hardBounds: [1, 512] },
  universe: { rate: 'static', unit: 'int', hardBounds: [0, 16] },
  fps: { rate: 'static', unit: 'int', hardBounds: [1, 44] },
})

const BOUNDED_UNIT_SIGNALS = new Set([
  'kick',
  'clap',
  'hat',
  'cymbala',
  'bass',
  'lyre',
  'level',
  'low',
  'mid',
  'high',
  'beat',
  'bar',
  'playing',
  'rise',
  'drop',
  'snare',
])

function signalType(name: string): InferredType | undefined {
  if (name in PLACES) {
    if (name === 'a') return { kind: 'number', unit: 'rad', rate: 'frame', interval: [-Math.PI, Math.PI] }
    return { kind: 'number', unit: 'scalar', rate: 'frame' }
  }
  if (name in CONSTANTS) {
    const v = CONSTANTS[name]!
    return { kind: 'number', unit: 'scalar', rate: 'static', interval: [v, v] }
  }
  if (BOUNDED_UNIT_SIGNALS.has(name)) {
    return { kind: 'number', unit: '0..1', rate: 'control', interval: [0, 1] }
  }
  if (name === 'bars') return { kind: 'number', unit: 'bars', rate: 'control', interval: [0, Infinity] }
  if (name === 'time' || name === 'real') return { kind: 'number', unit: 's', rate: 'control', interval: [0, Infinity] }
  if (name === 'step') return { kind: 'number', unit: 'steps', rate: 'control', interval: [0, Infinity] }
  if (name in SIGNALS || name === 'part' || name === 'partbar' || name === 'songbar') {
    return { kind: 'number', unit: 'scalar', rate: 'control' }
  }
  return undefined
}

function isStepRow(ast: readonly Ast[]): boolean {
  if (ast.length === 0) return true
  const first = ast[0]
  return first === 'x' || first === '.' || typeof first === 'number'
}

function finiteInterval(i: Interval | undefined): i is Interval {
  return i !== undefined && Number.isFinite(i[0]) && Number.isFinite(i[1])
}

function addIntervals(a: Interval | undefined, b: Interval | undefined): Interval | undefined {
  if (!a || !b) return undefined
  const lo = a[0] + b[0]
  const hi = a[1] + b[1]
  return Number.isNaN(lo) || Number.isNaN(hi) ? undefined : [lo, hi]
}

function subIntervals(a: Interval | undefined, b: Interval | undefined): Interval | undefined {
  if (!a || !b) return undefined
  const lo = a[0] - b[1]
  const hi = a[1] - b[0]
  return Number.isNaN(lo) || Number.isNaN(hi) ? undefined : [lo, hi]
}

function mulIntervals(a: Interval | undefined, b: Interval | undefined): Interval | undefined {
  if (!finiteInterval(a) || !finiteInterval(b)) return undefined
  const p = [a[0] * b[0], a[0] * b[1], a[1] * b[0], a[1] * b[1]]
  return [Math.min(...p), Math.max(...p)]
}

function divIntervals(a: Interval | undefined, b: Interval | undefined): Interval | undefined {
  if (!finiteInterval(a) || !finiteInterval(b)) return undefined
  if (b[0] <= 0 && b[1] >= 0) return undefined
  const q = [a[0] / b[0], a[0] / b[1], a[1] / b[0], a[1] / b[1]]
  return [Math.min(...q), Math.max(...q)]
}

function hullIntervals(a: Interval | undefined, b: Interval | undefined): Interval | undefined {
  if (!a || !b) return undefined
  return [Math.min(a[0], b[0]), Math.max(a[1], b[1])]
}

function isStaticPoint(t: InferredType): number | undefined {
  if (t.rate !== 'static' || !finiteInterval(t.interval)) return undefined
  return t.interval[0] === t.interval[1] ? t.interval[0] : undefined
}

const DATA_ONLY_ENTRIES = new Set(['key', 'scale', 'look/palette', 'journey', 'slot'])

/**
 * Runs three-axis (`Kind x Unit x Rate` + interval bounds) static type checking on a `.pal` source string.
 *
 * Hard errors (`severity: 'error'`): `RATE_MISMATCH`, `BOUNDS_VIOLATION`, `PRAGMA_SYNTAX`.
 * Advisory warnings (`severity: 'warning'`): `UNIT_MISMATCH`, `RANGE_EXCEEDED`.
 */
export function checkPalTypes(source: string, options: CheckPalTypesOptions = {}): TypeCheckResult {
  return checkPalTypesInternal(source, options, new Set())
}

function checkPalTypesInternal(source: string, options: CheckPalTypesOptions, visiting: Set<string>): TypeCheckResult {
  const entry = options.entry
  const { pragmas, diagnostics: pragmaDiagnostics } = parseTypePragmas(source)
  const diagnostics: TypeDiagnostic[] = pragmaDiagnostics.map((d) => (entry ? { ...d, entry } : d))
  const types = new Map<string, InferredType>()

  let spans = new Map<string, Span>()
  let ast: Ast
  try {
    ast = parse(source, { spans })
  } catch {
    const fallback: InferredType = { kind: 'unknown', rate: 'static' }
    const errors = diagnostics.filter((d) => d.severity === 'error')
    const warnings = diagnostics.filter((d) => d.severity === 'warning')
    return { type: fallback, pragmas, types, diagnostics, errors, warnings, ok: errors.length === 0 }
  }

  // Index pragmas by their attached AST path.
  const pragmaByPath = new Map<string, TypePragma>()
  for (const p of pragmas) {
    if (p.path !== undefined) pragmaByPath.set(p.path, p)
  }

  // Expand macros if texts has `macros/*` and macro expansion is enabled.
  const parsedTexts = new Map<string, Ast>()
  let hasMacros = false
  if (options.texts) {
    for (const [k, v] of Object.entries(options.texts)) {
      if (k.startsWith('macros/')) hasMacros = true
      try {
        parsedTexts.set(k, parse(v))
      } catch {
        /* Skip unparseable sibling entries */
      }
    }
  }
  const lookup = (name: string) => parsedTexts.get(name)

  // Song part names from options or sibling `song` entry.
  const songParts = new Set<string>(options.songParts ?? [])
  const songForm = lookup('song')
  if (songForm && isList(songForm)) {
    for (const item of songForm) {
      if (isList(item) && typeof item[0] === 'string') {
        if (item[0] === 'part' && typeof item[1] === 'string') songParts.add(item[1])
        else songParts.add(item[0])
      }
    }
  }

  let effectiveAst = ast
  let provenanceSpan: (path: string) => Span | undefined = (p) => spans.get(p)
  if (
    hasMacros &&
    options.expandMacros !== false &&
    entry !== 'song' &&
    entry !== 'journey' &&
    !entry?.startsWith('macros/')
  ) {
    try {
      const expanded = expandMacros(ast, { lookup, entry: entry ?? '', spans, reduceLet: true })
      if (expanded.steps > 0) {
        effectiveAst = expanded.ast
        provenanceSpan = (p) => expanded.provenance.get(p)?.span ?? spans.get(p)
        // Map any root pragma on `""` cleanly to `""`.
      }
    } catch {
      /* Macro faults are surfaced by macros/inspect */
    }
  }

  function emit(
    code: TypeDiagnosticCode,
    severity: TypeDiagnosticSeverity,
    message: string,
    path: string,
    spanOverride?: Span,
  ): void {
    const span = spanOverride ?? provenanceSpan(path)
    diagnostics.push({
      code,
      severity,
      message,
      path,
      ...(span ? { span } : {}),
      ...(entry ? { entry } : {}),
    })
  }

  const entryTypeCache = new Map<string, InferredType>()
  function resolveEntryType(name: string): InferredType | undefined {
    if (options.env && Object.hasOwn(options.env, name)) return options.env[name]
    const cached = entryTypeCache.get(name)
    if (cached) return cached
    const otherSource = options.texts && Object.hasOwn(options.texts, name) ? options.texts[name] : undefined
    if (otherSource === undefined) return undefined
    if (visiting.has(name)) return { kind: 'number', rate: 'control' }
    visiting.add(name)
    const sub = checkPalTypesInternal(otherSource, { ...options, entry: name }, visiting)
    visiting.delete(name)
    entryTypeCache.set(name, sub.type)
    return sub.type
  }

  function applyPragma(inferred: InferredType, path: string): InferredType {
    const pragma = pragmaByPath.get(path)
    if (!pragma) return inferred
    if (pragma.rate !== undefined && !rateSatisfies(inferred.rate, pragma.rate)) {
      emit(
        'RATE_MISMATCH',
        'error',
        `Expression has rate @${inferred.rate}, which exceeds declared @${pragma.rate}.`,
        path,
      )
    }
    if (pragma.unit !== undefined && inferred.unit !== undefined && !unitsCompatible(inferred.unit, pragma.unit)) {
      emit(
        'UNIT_MISMATCH',
        'warning',
        `Expression has unit ${inferred.unit}, which does not match declared unit ${pragma.unit}.`,
        path,
      )
    }
    const targetRange: Interval | undefined =
      pragma.range ?? (pragma.unit === '0..1' ? [0, 1] : pragma.unit === '-1..1' ? [-1, 1] : undefined)
    if (targetRange && finiteInterval(inferred.interval)) {
      if (inferred.interval[0] < targetRange[0] || inferred.interval[1] > targetRange[1]) {
        emit(
          'RANGE_EXCEEDED',
          'warning',
          `Inferred interval [${inferred.interval[0]}..${inferred.interval[1]}] exceeds declared range [${targetRange[0]}..${targetRange[1]}].`,
          path,
        )
      }
    }
    const effectiveRate =
      pragma.rate !== undefined && rateSatisfies(inferred.rate, pragma.rate) ? pragma.rate : inferred.rate
    const effectiveInterval = inferred.interval ?? pragma.range
    return {
      kind: inferred.kind,
      ...(pragma.unit !== undefined
        ? { unit: pragma.unit }
        : inferred.unit !== undefined
          ? { unit: inferred.unit }
          : {}),
      rate: effectiveRate,
      ...(effectiveInterval !== undefined ? { interval: effectiveInterval } : {}),
    }
  }

  function checkSlot(actual: InferredType, contract: SlotContract, slotLabel: string, path: string): void {
    if (!rateSatisfies(actual.rate, contract.rate)) {
      emit('RATE_MISMATCH', 'error', `Slot ${slotLabel} requires rate <= @${contract.rate}, got @${actual.rate}.`, path)
    }
    if (contract.unit && actual.unit && !unitsCompatible(actual.unit, contract.unit)) {
      emit('UNIT_MISMATCH', 'warning', `Slot ${slotLabel} expects unit ${contract.unit}, got ${actual.unit}.`, path)
    }
    const staticVal = isStaticPoint(actual)
    if (contract.hardBounds) {
      const [lo, hi] = contract.hardBounds
      if (staticVal !== undefined) {
        if (staticVal < lo || staticVal > hi) {
          emit(
            'BOUNDS_VIOLATION',
            'error',
            `Slot ${slotLabel} value ${staticVal} is outside hard bounds [${lo}..${hi}].`,
            path,
          )
        }
      } else if (finiteInterval(actual.interval)) {
        if (actual.interval[0] < lo || actual.interval[1] > hi) {
          emit(
            'RANGE_EXCEEDED',
            'warning',
            `Slot ${slotLabel} inferred interval [${actual.interval[0]}..${actual.interval[1]}] exceeds [${lo}..${hi}].`,
            path,
          )
        }
      }
    } else if (contract.softBounds && finiteInterval(actual.interval)) {
      const [lo, hi] = contract.softBounds
      if (actual.interval[0] < lo || actual.interval[1] > hi) {
        emit(
          'RANGE_EXCEEDED',
          'warning',
          `Slot ${slotLabel} inferred interval [${actual.interval[0]}..${actual.interval[1]}] exceeds [${lo}..${hi}].`,
          path,
        )
      }
    }
  }

  function combineRates(rates: readonly RateTier[], path: string): RateTier {
    let acc: RateTier = 'static'
    for (const r of rates) {
      const next = joinRate(acc, r)
      if (next === 'conflict') {
        emit('RATE_MISMATCH', 'error', `Cannot combine @${acc} and @${r} rates in one expression.`, path)
        return acc
      }
      acc = next
    }
    return acc
  }

  function checkSongForm(node: readonly Ast[], path: string): InferredType {
    const start = node[0] === 'song' ? 1 : 0
    for (let i = start; i < node.length; i++) {
      const part = node[i]!
      const partPath = path + '/' + i
      if (!isList(part)) continue
      const barsIndex = part[0] === 'part' ? 2 : 1
      const barsNode = part[barsIndex]
      if (barsNode !== undefined) {
        const barsPath = partPath + '/' + barsIndex
        const barsType = infer(barsNode, barsPath, new Map(), 'number')
        if (!rateSatisfies(barsType.rate, 'static')) {
          emit('RATE_MISMATCH', 'error', `Song part bars must be @static, got @${barsType.rate}.`, barsPath)
        }
        const staticVal = isStaticPoint(barsType)
        if (staticVal !== undefined && staticVal <= 0) {
          emit('BOUNDS_VIOLATION', 'error', `Song part bars must be positive, got ${staticVal}.`, barsPath)
        }
      }
    }
    return { kind: 'song', rate: 'static' }
  }

  function checkDmxForm(node: readonly Ast[], path: string): InferredType {
    for (let i = 1; i < node.length; i++) {
      const item = node[i]!
      const itemPath = path + '/' + i
      if (typeof item === 'string' && item.startsWith(':')) {
        const key = item.slice(1)
        const val = node[i + 1]
        if (val !== undefined) {
          const valPath = path + '/' + (i + 1)
          if (key === 'fps') {
            const t = infer(val, valPath, new Map(), 'number')
            checkSlot(t, DMX_FIXTURE_SLOTS.fps!, 'dmx :fps', valPath)
          }
          i++
        }
        continue
      }
      if (!isList(item) || typeof item[0] !== 'string') continue
      const subHead = item[0]
      if (subHead === ':fps' && item.length >= 2) {
        const t = infer(item[1]!, itemPath + '/1', new Map(), 'number')
        checkSlot(t, DMX_FIXTURE_SLOTS.fps!, 'dmx :fps', itemPath + '/1')
        continue
      }
      if (subHead === ':layout') continue
      // Fixture form: `(pixel-bar id :address 1 :universe 1 ...)`
      for (let j = 1; j < item.length; j++) {
        const token = item[j]!
        if (typeof token === 'string' && token.startsWith(':')) {
          const key = token.slice(1)
          const val = item[j + 1]
          if (val === undefined) continue
          const valPath = itemPath + '/' + (j + 1)
          j++
          if (DMX_ENUM_KEYS.has(key)) continue
          if (DMX_BYTE_LIST_KEYS.has(key) && isList(val)) {
            val.forEach((b, idx) => {
              const bt = infer(b, valPath + '/' + idx, new Map(), 'number')
              checkSlot(
                bt,
                { rate: 'static', unit: 'int', hardBounds: [0, 255] },
                `${subHead} :${key}[${idx}]`,
                valPath + '/' + idx,
              )
            })
            continue
          }
          const contract = DMX_FIXTURE_SLOTS[key]
          if (contract) {
            const t = infer(val, valPath, new Map(), 'number')
            checkSlot(t, contract, `${subHead} :${key}`, valPath)
          }
        }
      }
    }
    return { kind: 'dmx', rate: 'static' }
  }

  function checkSynthBlock(
    block: readonly Ast[],
    path: string,
    locals: ReadonlyMap<string, InferredType>,
  ): InferredType {
    const kind = String(block[0])
    const slots = SYNTH_BLOCK_SLOTS[kind] ?? {}
    let rate: RateTier = 'static'
    for (let i = 1; i < block.length; i++) {
      const item = block[i]!
      // Skip waveform/filter-type/sound choice at index 1.
      if (i === 1 && (kind === 'osc' || kind === 'filter' || kind === 'grain')) continue
      // Harmonic table for `(osc table (h1 h2 ...))`
      if (i === 2 && kind === 'osc' && block[1] === 'table' && isList(item)) {
        for (let h = 0; h < item.length; h++) {
          const hp = `${path}/2/${h}`
          const ht = infer(item[h]!, hp, locals, 'number')
          checkSlot(ht, { rate: 'control', unit: '-1..1', hardBounds: [-1, 1] }, `osc H${h + 1}`, hp)
          rate = combineRates([rate, ht.rate], path)
        }
        continue
      }
      if (typeof item === 'string' && item.startsWith(':')) {
        const key = item.slice(1)
        const val = block[i + 1]
        if (val === undefined) continue
        const vp = path + '/' + (i + 1)
        i++
        const vt = infer(val, vp, locals, 'number')
        const contract = slots[key] ?? { rate: 'control' }
        checkSlot(vt, contract, `${kind} :${key}`, vp)
        rate = combineRates([rate, vt.rate], path)
      }
    }
    return { kind: 'synth', rate }
  }

  function checkVoiceCall(node: readonly Ast[], path: string, locals: ReadonlyMap<string, InferredType>): InferredType {
    const head = String(node[0])
    const voice = VOICES[head]
    const extraParams = new Map((voice?.parameters ?? []).map((p) => [p.key, p]))
    let rate: RateTier = 'control'
    for (let i = 1; i < node.length; i++) {
      const item = node[i]!
      if (i === 1 && head === 'sample' && typeof item === 'string' && !item.startsWith(':')) continue
      if (typeof item === 'string' && item.startsWith(':')) {
        const key = item.slice(1)
        const val = node[i + 1]
        if (val === undefined) continue
        const vp = path + '/' + (i + 1)
        i++
        if (key === 'in') continue
        if (key === 'when' || key === 'notes' || key === 'accent' || key === 'slide') {
          if (isList(val) && isStepRow(val)) {
            types.set(vp, { kind: 'pattern', rate: 'control' })
          } else {
            const ruleLocals = new Map(locals)
            ruleLocals.set('step', { kind: 'number', unit: 'steps', rate: 'control', interval: [0, Infinity] })
            const pt = infer(val, vp, ruleLocals, 'number')
            checkSlot(pt, { rate: 'control' }, `${head} :${key}`, vp)
          }
          continue
        }
        if (key === 'chord' && isList(val)) {
          for (let c = 0; c < val.length; c++) {
            const cp = vp + '/' + c
            const ct = infer(val[c]!, cp, locals, 'number')
            checkSlot(ct, { rate: 'control', unit: 'semitones' }, `${head} :chord[${c}]`, cp)
          }
          continue
        }
        const vt = infer(val, vp, locals, 'number')
        const extra = extraParams.get(key)
        const contract: SlotContract =
          VOICE_SLOTS[key] ?? (extra ? { rate: 'control', hardBounds: [extra.min, extra.max] } : { rate: 'control' })
        checkSlot(vt, contract, `${head} :${key}`, vp)
        rate = combineRates([rate, vt.rate], path)
      }
    }
    return { kind: 'voice', rate }
  }

  function checkLayerCall(node: readonly Ast[], path: string, locals: ReadonlyMap<string, InferredType>): InferredType {
    const head = String(node[0])
    const cpuSlots = CPU_LAYER_SLOTS[head]
    let rate: RateTier = 'static'
    for (let i = 1; i < node.length; i++) {
      const item = node[i]!
      // Skip asset name or text literal at index 1 for media/text layers.
      if (i === 1 && (head === 'image' || head === 'model' || head === 'video') && typeof item === 'string') continue
      if (i === 1 && head === 'text' && isText(item)) continue
      if (typeof item === 'string' && item.startsWith(':')) {
        const key = item.slice(1)
        const val = node[i + 1]
        if (val === undefined) continue
        const vp = path + '/' + (i + 1)
        i++
        if (key === 'herd') continue
        const vt = infer(val, vp, locals, 'number')
        const cpuContract = cpuSlots?.[key]
        if (cpuContract) {
          checkSlot(vt, cpuContract, `${head} :${key}`, vp)
        } else {
          // GPU shader layer options allow up to @frame, rejecting @audio.
          checkSlot(vt, { rate: 'frame' }, `${head} :${key}`, vp)
        }
        rate = combineRates([rate, vt.rate], path)
      } else {
        const cp = path + '/' + i
        const ct = infer(item, cp, locals, 'any')
        if (ct.kind === 'number') {
          checkSlot(ct, { rate: 'frame' }, `${head} arg ${i}`, cp)
        }
        rate = combineRates([rate, ct.rate], path)
      }
    }
    return { kind: 'layer', rate }
  }

  function checkWordDefinition(node: readonly Ast[], path: string): InferredType {
    const locals = new Map<string, InferredType>()
    for (let i = 2; i < node.length - 1; i += 2) {
      const label = node[i]
      const spec = node[i + 1]
      if (typeof label !== 'string' || !label.startsWith(':') || spec === undefined || !isList(spec)) continue
      const key = label.slice(1)
      if (spec[0] === 'bars' && typeof spec[1] === 'number') {
        locals.set(key, { kind: 'number', unit: 'bars', rate: 'control', interval: [0.25, 64] })
      } else if (spec[0] === 'range' && typeof spec[1] === 'number' && typeof spec[2] === 'number') {
        const rawUnit = spec[5]
        const unit = rawUnit && isText(rawUnit) && UNIT_SET.has(rawUnit.text) ? (rawUnit.text as Unit) : undefined
        locals.set(key, {
          kind: 'number',
          ...(unit ? { unit } : {}),
          rate: 'control',
          interval: [spec[1], spec[2]],
        })
      }
    }
    const body = node.at(-1)
    if (body !== undefined) {
      return infer(body, path + '/' + (node.length - 1), locals, 'number')
    }
    return { kind: 'word', rate: 'control' }
  }

  function checkOpCall(
    head: string,
    args: readonly Ast[],
    path: string,
    locals: ReadonlyMap<string, InferredType>,
  ): InferredType {
    const argTypes = args.map((arg, i) => infer(arg, path + '/' + (i + 1), locals, 'number'))
    const rate = combineRates(
      argTypes.map((t) => t.rate),
      path,
    )

    // Helper for additive / comparison ops where dimensional units must match.
    const checkMatchingUnits = (): Unit | undefined => {
      let chosen: Unit | undefined
      for (let i = 0; i < argTypes.length; i++) {
        const u = argTypes[i]!.unit
        if (!u || !DIMENSIONAL_UNITS.has(u)) continue
        if (chosen === undefined) chosen = u
        else if (chosen !== u) {
          emit(
            'UNIT_MISMATCH',
            'warning',
            `Operator "${head}" combines incompatible units ${chosen} and ${u}.`,
            path + '/' + (i + 1),
          )
        }
      }
      return chosen
    }

    switch (head) {
      case '+': {
        const unit = checkMatchingUnits()
        let interval = argTypes[0]?.interval
        for (let i = 1; i < argTypes.length; i++) interval = addIntervals(interval, argTypes[i]!.interval)
        return { kind: 'number', ...(unit ? { unit } : {}), rate, ...(interval ? { interval } : {}) }
      }
      case '-': {
        const unit = checkMatchingUnits()
        if (argTypes.length === 1) {
          const i0 = argTypes[0]!.interval
          const interval: Interval | undefined = i0 ? [-i0[1], -i0[0]] : undefined
          return {
            kind: 'number',
            ...(argTypes[0]!.unit ? { unit: argTypes[0]!.unit } : {}),
            rate,
            ...(interval ? { interval } : {}),
          }
        }
        let interval = argTypes[0]?.interval
        for (let i = 1; i < argTypes.length; i++) interval = subIntervals(interval, argTypes[i]!.interval)
        return { kind: 'number', ...(unit ? { unit } : {}), rate, ...(interval ? { interval } : {}) }
      }
      case '*': {
        let interval = argTypes[0]?.interval
        const dimUnits: Unit[] = []
        for (let i = 0; i < argTypes.length; i++) {
          if (i > 0) interval = mulIntervals(interval, argTypes[i]!.interval)
          const u = argTypes[i]!.unit
          if (u && DIMENSIONAL_UNITS.has(u)) dimUnits.push(u)
        }
        // Scaling a single dimensional value by scalars preserves its unit.
        const unit = dimUnits.length === 1 ? dimUnits[0] : undefined
        return { kind: 'number', ...(unit ? { unit } : {}), rate, ...(interval ? { interval } : {}) }
      }
      case '/': {
        const a = argTypes[0]
        const b = argTypes[1]
        if (!a || !b) return { kind: 'number', rate }
        const interval = divIntervals(a.interval, b.interval)
        // Dividing identical dimensional units cancels to dimensionless scalar (e.g. `(/ bars length)`).
        let unit: Unit | undefined
        if (a.unit && DIMENSIONAL_UNITS.has(a.unit)) {
          unit = b.unit === a.unit ? 'scalar' : b.unit && DIMENSIONAL_UNITS.has(b.unit) ? 'scalar' : a.unit
        }
        return { kind: 'number', ...(unit ? { unit } : {}), rate, ...(interval ? { interval } : {}) }
      }
      case 'min':
      case 'max': {
        const unit = checkMatchingUnits()
        const a = argTypes[0]?.interval
        const b = argTypes[1]?.interval
        const interval: Interval | undefined =
          a && b
            ? head === 'min'
              ? [Math.min(a[0], b[0]), Math.min(a[1], b[1])]
              : [Math.max(a[0], b[0]), Math.max(a[1], b[1])]
            : undefined
        return { kind: 'number', ...(unit ? { unit } : {}), rate, ...(interval ? { interval } : {}) }
      }
      case 'clamp': {
        const x = argTypes[0]
        if (!x) return { kind: 'number', rate }
        const lo = argTypes[1]?.interval
        const hi = argTypes[2]?.interval
        let interval: Interval | undefined
        if (finiteInterval(lo) && finiteInterval(hi) && lo[0] <= hi[1]) {
          if (finiteInterval(x.interval)) {
            const clampedLo = Math.max(lo[0], Math.min(hi[1], x.interval[0]))
            const clampedHi = Math.max(lo[0], Math.min(hi[1], x.interval[1]))
            interval = [Math.min(clampedLo, clampedHi), Math.max(clampedLo, clampedHi)]
          } else {
            interval = [lo[0], hi[1]]
          }
        }
        return { kind: 'number', ...(x.unit ? { unit: x.unit } : {}), rate, ...(interval ? { interval } : {}) }
      }
      case 'remap': {
        const outLo = argTypes[3]?.interval
        const outHi = argTypes[4]?.interval
        const interval: Interval | undefined =
          finiteInterval(outLo) && finiteInterval(outHi)
            ? [Math.min(outLo[0], outHi[0]), Math.max(outLo[1], outHi[1])]
            : undefined
        return { kind: 'number', rate, ...(interval ? { interval } : {}) }
      }
      case 'mix': {
        const unit = checkMatchingUnits()
        const a = argTypes[0]?.interval
        const b = argTypes[1]?.interval
        const t = argTypes[2]?.interval
        const interval =
          finiteInterval(a) && finiteInterval(b) && finiteInterval(t) && t[0] >= 0 && t[1] <= 1
            ? hullIntervals(a, b)
            : undefined
        return { kind: 'number', ...(unit ? { unit } : {}), rate, ...(interval ? { interval } : {}) }
      }
      case 'sin':
      case 'cos':
        return { kind: 'number', unit: '-1..1', rate, interval: [-1, 1] }
      case 'fract':
      case 'tri':
      case 'sawtooth':
      case 'square':
      case 'pulse-wave':
      case 'gate':
      case 'ease':
      case 'ease-in':
      case 'ease-out':
      case 'smoothstep':
      case 'noise':
      case 'stroke':
      case 'fill':
      case '<':
      case '>':
      case '=':
        if (head === '<' || head === '>' || head === '=') checkMatchingUnits()
        return { kind: 'number', unit: '0..1', rate, interval: [0, 1] }
      case 'abs': {
        const i0 = argTypes[0]?.interval
        let interval: Interval | undefined
        if (finiteInterval(i0)) {
          interval = i0[0] >= 0 ? i0 : i0[1] <= 0 ? [-i0[1], -i0[0]] : [0, Math.max(-i0[0], i0[1])]
        }
        return {
          kind: 'number',
          ...(argTypes[0]?.unit ? { unit: argTypes[0].unit } : {}),
          rate,
          ...(interval ? { interval } : {}),
        }
      }
      case 'floor': {
        const i0 = argTypes[0]?.interval
        const interval: Interval | undefined = finiteInterval(i0) ? [Math.floor(i0[0]), Math.floor(i0[1])] : undefined
        return { kind: 'number', unit: 'int', rate, ...(interval ? { interval } : {}) }
      }
      case 'sqrt': {
        const i0 = argTypes[0]?.interval
        const interval: Interval | undefined =
          finiteInterval(i0) && i0[0] >= 0 ? [Math.sqrt(i0[0]), Math.sqrt(i0[1])] : undefined
        return { kind: 'number', rate, ...(interval ? { interval } : {}) }
      }
      case 'exp': {
        const i0 = argTypes[0]?.interval
        const interval: Interval | undefined =
          finiteInterval(i0) && i0[1] <= 700 ? [Math.exp(i0[0]), Math.exp(i0[1])] : undefined
        return { kind: 'number', rate, ...(interval ? { interval } : {}) }
      }
      case 'mod': {
        const m = argTypes[1]?.interval
        const interval: Interval | undefined = finiteInterval(m) && m[0] > 0 ? [0, m[1]] : undefined
        return {
          kind: 'number',
          ...(argTypes[0]?.unit ? { unit: argTypes[0].unit } : {}),
          rate,
          ...(interval ? { interval } : {}),
        }
      }
      case 'quant': {
        const i0 = argTypes[0]?.interval
        const steps = argTypes[1]?.interval
        const interval: Interval | undefined =
          finiteInterval(i0) && finiteInterval(steps) && steps[0] > 0
            ? [Math.floor(i0[0] * steps[0]) / steps[0], Math.floor(i0[1] * steps[1]) / steps[1]]
            : undefined
        return {
          kind: 'number',
          ...(argTypes[0]?.unit ? { unit: argTypes[0].unit } : {}),
          rate,
          ...(interval ? { interval } : {}),
        }
      }
      case 'pow': {
        const a = argTypes[0] ? isStaticPoint(argTypes[0]) : undefined
        const b = argTypes[1] ? isStaticPoint(argTypes[1]) : undefined
        const val = a !== undefined && b !== undefined ? Math.abs(a) ** b : undefined
        const interval: Interval | undefined = val !== undefined && Number.isFinite(val) ? [val, val] : undefined
        return { kind: 'number', rate, ...(interval ? { interval } : {}) }
      }
      case 'if': {
        const thenT = argTypes[1]
        const elseT = argTypes[2]
        if (!thenT || !elseT) return { kind: 'number', rate }
        if (thenT.unit && elseT.unit && !unitsCompatible(thenT.unit, elseT.unit)) {
          emit(
            'UNIT_MISMATCH',
            'warning',
            `Branches of "if" return incompatible units ${thenT.unit} and ${elseT.unit}.`,
            path,
          )
        }
        const unit = thenT.unit ?? elseT.unit
        const interval = hullIntervals(thenT.interval, elseT.interval)
        return { kind: 'number', ...(unit ? { unit } : {}), rate, ...(interval ? { interval } : {}) }
      }
      default:
        return { kind: 'number', rate }
    }
  }

  function infer(
    node: Ast,
    path: string,
    locals: ReadonlyMap<string, InferredType>,
    expected: 'number' | 'any',
  ): InferredType {
    let result: InferredType

    if (typeof node === 'number') {
      result = { kind: 'number', rate: 'static', interval: [node, node] }
    } else if (isText(node)) {
      result = { kind: 'text', rate: 'static' }
    } else if (typeof node === 'string') {
      if (node.startsWith(':')) {
        result = { kind: 'symbol', rate: 'static' }
      } else if (locals.has(node)) {
        result = locals.get(node)!
      } else if (options.env && Object.hasOwn(options.env, node)) {
        result = options.env[node]!
      } else {
        const sig = signalType(node)
        if (sig) {
          result = sig
        } else if (songParts.has(node)) {
          result = { kind: 'number', unit: '0..1', rate: 'control', interval: [0, 1] }
        } else {
          const resolved = resolveEntryType(node)
          if (resolved) {
            result = resolved
          } else if (node.startsWith('control/')) {
            result = { kind: 'number', rate: 'control' }
          } else if (node.startsWith('look/') || node.startsWith('play/')) {
            result = { kind: 'number', rate: 'control' }
          } else if (expected === 'number') {
            result = { kind: 'number', rate: 'control' }
          } else {
            result = { kind: 'symbol', rate: 'static' }
          }
        }
      }
    } else if (node.length === 0) {
      result = { kind: 'list', rate: 'static' }
    } else {
      const head = node[0]
      if (head === 'macro') {
        result = { kind: 'macro', rate: 'static' }
      } else if (head === 'define') {
        result = checkWordDefinition(node, path)
      } else if (head === 'let' && node.length === 3 && isList(node[1]!)) {
        const nextLocals = new Map(locals)
        let rate: RateTier = 'static'
        const rawBindings = node[1]!
        for (let i = 0; i < rawBindings.length; i++) {
          const pair = rawBindings[i]!
          if (isList(pair) && pair.length === 2 && typeof pair[0] === 'string') {
            const rhsType = infer(pair[1]!, `${path}/1/${i}/1`, locals, 'any')
            nextLocals.set(pair[0], rhsType)
            rate = combineRates([rate, rhsType.rate], path)
          }
        }
        const bodyType = infer(node[2]!, path + '/2', nextLocals, expected)
        result = { ...bodyType, rate: combineRates([rate, bodyType.rate], path) }
      } else if (head === 'dmx' || (entry === 'dmx' && path === '')) {
        result = checkDmxForm(node, path)
      } else if (head === 'song' || (entry === 'song' && path === '')) {
        result = checkSongForm(node, path)
      } else if (head === 'synth') {
        let rate: RateTier = 'static'
        for (let i = 1; i < node.length; i++) {
          const b = node[i]!
          if (isList(b)) {
            const bt = checkSynthBlock(b, path + '/' + i, locals)
            rate = combineRates([rate, bt.rate], path)
          }
        }
        result = { kind: 'synth', rate }
      } else if (typeof head === 'string' && head in SYNTH_BLOCK_SLOTS) {
        result = checkSynthBlock(node, path, locals)
      } else if (typeof head === 'string' && (head in VOICES || head === 'sample' || head.startsWith('synth/'))) {
        result = checkVoiceCall(node, path, locals)
      } else if (typeof head === 'string' && head in LAYERS) {
        result = checkLayerCall(node, path, locals)
      } else if (typeof head === 'string' && head in OPS) {
        result = checkOpCall(head, node.slice(1), path, locals)
      } else if (typeof head === 'string' && lookup('words/' + head) !== undefined) {
        // Word invocation: validate named args against word definition's ranges & units.
        const wordForm = lookup('words/' + head)!
        const wordDef = isList(wordForm) && wordForm[0] === 'define' ? wordForm : undefined
        const wordSlots = new Map<string, SlotContract>()
        if (wordDef) {
          for (let i = 2; i < wordDef.length - 1; i += 2) {
            const lbl = wordDef[i]
            const spec = wordDef[i + 1]
            if (typeof lbl !== 'string' || !lbl.startsWith(':') || spec === undefined || !isList(spec)) continue
            const k = lbl.slice(1)
            if (spec[0] === 'bars') {
              wordSlots.set(k, { rate: 'control', unit: 'bars', hardBounds: [0.25, 64] })
            } else if (spec[0] === 'range' && typeof spec[1] === 'number' && typeof spec[2] === 'number') {
              const rawUnit = spec[5]
              const u = rawUnit && isText(rawUnit) && UNIT_SET.has(rawUnit.text) ? (rawUnit.text as Unit) : undefined
              wordSlots.set(k, { rate: 'control', ...(u ? { unit: u } : {}), hardBounds: [spec[1], spec[2]] })
            }
          }
        }
        let rate: RateTier = resolveEntryType('words/' + head)?.rate ?? 'control'
        for (let i = 1; i < node.length; i++) {
          const item = node[i]!
          if (typeof item === 'string' && item.startsWith(':')) {
            const key = item.slice(1)
            const val = node[i + 1]
            if (val === undefined) continue
            const vp = path + '/' + (i + 1)
            i++
            const vt = infer(val, vp, locals, 'number')
            const slot = wordSlots.get(key)
            if (slot) checkSlot(vt, slot, `${head} :${key}`, vp)
            rate = combineRates([rate, vt.rate], path)
          }
        }
        result = { kind: 'number', rate }
      } else if (node.every((x) => isText(x))) {
        result = { kind: 'palette', rate: 'static' }
      } else if (isStepRow(node)) {
        result = { kind: 'pattern', rate: 'control' }
      } else {
        // Generic form: still validate universal named slots (`:cutoff`, `:gain`, `:bpm`, `:address`, `:universe`, `:fps`).
        let rate: RateTier = 'static'
        for (let i = 1; i < node.length; i++) {
          const item = node[i]!
          if (typeof item === 'string' && item.startsWith(':')) {
            const key = item.slice(1)
            const val = node[i + 1]
            if (val === undefined) continue
            const vp = path + '/' + (i + 1)
            i++
            const vt = infer(val, vp, locals, 'any')
            const univ = UNIVERSAL_SLOTS[key]
            if (univ) checkSlot(vt, univ, `${typeof head === 'string' ? head : 'form'} :${key}`, vp)
            rate = combineRates([rate, vt.rate], path)
          } else {
            const ct = infer(item, path + '/' + i, locals, 'any')
            rate = combineRates([rate, ct.rate], path)
          }
        }
        result = { kind: 'list', rate }
      }
    }

    const finalType = applyPragma(result, path)
    types.set(path, finalType)
    return finalType
  }

  let rootType: InferredType
  if (entry && (DATA_ONLY_ENTRIES.has(entry) || entry.startsWith('palette/') || entry.startsWith('voice/'))) {
    rootType = applyPragma({ kind: entry.startsWith('palette/') ? 'palette' : 'symbol', rate: 'static' }, '')
    types.set('', rootType)
  } else if (entry?.startsWith('pattern/')) {
    if (isList(effectiveAst) && isStepRow(effectiveAst)) {
      rootType = applyPragma({ kind: 'pattern', rate: 'control' }, '')
      types.set('', rootType)
    } else {
      const ruleLocals = new Map<string, InferredType>([
        ['step', { kind: 'number', unit: 'steps', rate: 'control', interval: [0, Infinity] }],
      ])
      rootType = infer(effectiveAst, '', ruleLocals, 'number')
      checkSlot(rootType, { rate: 'control' }, entry, '')
    }
  } else {
    rootType = infer(effectiveAst, '', new Map(), entry?.startsWith('control/') || entry === 'tempo' ? 'number' : 'any')
    // Entry-level rate contracts.
    if (entry?.startsWith('control/') || entry === 'swing') {
      checkSlot(rootType, { rate: 'control' }, entry, '')
    } else if (entry === 'tempo') {
      checkSlot(rootType, { rate: 'control', unit: 'bpm', hardBounds: [20, 300] }, 'tempo', '')
    } else if (entry?.startsWith('synth/') || entry?.startsWith('band/') || entry?.startsWith('play/')) {
      checkSlot(rootType, { rate: 'control' }, entry, '')
    }
  }

  const errors = diagnostics.filter((d) => d.severity === 'error')
  const warnings = diagnostics.filter((d) => d.severity === 'warning')
  return {
    type: rootType,
    pragmas,
    types,
    diagnostics,
    errors,
    warnings,
    ok: errors.length === 0,
  }
}

/** Checks every entry in a Scape text map with shared cross-entry type resolution. */
export function checkScapeTypes(texts: Readonly<Record<string, string>>): Record<string, TypeCheckResult> {
  const out: Record<string, TypeCheckResult> = Object.create(null)
  for (const name of Object.keys(texts).toSorted()) {
    out[name] = checkPalTypes(texts[name]!, { entry: name, texts })
  }
  return out
}
