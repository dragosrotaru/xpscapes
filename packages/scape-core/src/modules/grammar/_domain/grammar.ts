import { LAYERS, VOICES } from '@xpscapes/plugins'
import { patchOf, readBlock, type Parameter } from '@xpscapes/plugins/synthesis/patch'
import { playerProfile, usage } from '../../scape/_domain/capabilities.ts'
import { compilePicture } from '../../lisp/_domain/compile.ts'
import { evalNumber } from '../../lisp/_domain/eval.ts'
import { CONSTANTS, OPS, PLACES, SIGNALS } from '../../lisp/_domain/ops.ts'
import { parse, print, type Ast } from '../../lisp/_domain/parse.ts'

export type Target = 'number' | 'picture' | 'synth'
export const MAX_RESPONSE_BYTES = 32768
const limits = { depth: 4, arguments: 4, layers: 4, oscillators: 4, bytes: MAX_RESPONSE_BYTES }
const scope = { signals: {}, lookup: () => undefined }
const scape = { ...scope, isWord: () => false, isImage: () => false, isVideo: () => false, isModel: () => false }

function describe<T, U>(table: Record<string, T>, project: (value: T) => U): Record<string, U> {
  return Object.fromEntries(
    Object.keys(table)
      .toSorted()
      .map((name) => [name, project(table[name]!)]),
  )
}

/** The vocabulary describes all registrations. The grammar offers a self-contained subset. */
function vocabulary() {
  return {
    operators: describe(OPS, ({ min, max }) => ({ min, max })),
    signals: Object.keys(SIGNALS).toSorted(),
    places: Object.keys(PLACES).toSorted(),
    constants: describe(CONSTANTS, (n) => n),
    layers: describe(LAYERS, ({ defaults, amount }) => ({ defaults: defaults ?? {}, amount: amount ?? null })),
    voices: describe(VOICES, ({ controls, base, parameters }) => ({
      controls,
      base: base ?? null,
      parameters: parameters ?? [],
    })),
    capabilities: [...playerProfile('full')].toSorted(),
  }
}

// The only JSON Schema constructs we emit. The local check uses these same rules.
type Rule =
  | { enum: string[] }
  | { type: 'number'; minimum: number; maximum: number }
  | { type: 'array'; minItems: number; maxItems: number; items: Rule; prefixItems?: Rule[] }
  | { type: 'object'; properties: Record<string, Rule>; additionalProperties: false; required: string[] }
  | { anyOf: Rule[] }
  | { $ref: string }

type Definitions = Record<string, Rule>
const record = (properties: Definitions, ...required: string[]): Rule => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})
const ref = (name: string): Rule => ({ $ref: '#/$defs/' + name })

function numbers(defs: Definitions, words: ReturnType<typeof vocabulary>, pixel: boolean) {
  const symbols = [...words.signals, ...Object.keys(words.constants), ...(pixel ? words.places : [])]
  defs.atom = { anyOf: [{ type: 'number', minimum: -20000, maximum: 20000 }, { enum: symbols }] }
  // Group operators by arity. Every call spends one level before it can use another call.
  const groups = new Map<string, { min: number; max: number; names: string[] }>()
  for (const [name, op] of Object.entries(words.operators)) {
    const { min } = op
    const max = op.min === op.max ? op.max : Math.min(op.max, limits.arguments)
    if (min > max) continue
    const key = min + '-' + max
    const group = groups.get(key) ?? { min, max, names: [] as string[] }
    group.names.push(name)
    groups.set(key, group)
  }
  let item = ref('atom')
  for (let depth = 1; depth <= limits.depth; depth++) {
    const anyOf = [ref('atom')]
    for (const { min, max, names } of groups.values()) {
      anyOf.push({ type: 'array', prefixItems: [{ enum: names }], items: item, minItems: min + 1, maxItems: max + 1 })
    }
    defs['n' + depth] = { anyOf }
    item = ref('n' + depth)
  }
  return item
}

function picture(defs: Definitions, n: Rule): Rule {
  const anyOf: Rule[] = []
  for (const name of Object.keys(LAYERS).toSorted()) {
    const { defaults, amount, fallback } = LAYERS[name]!
    // Layers with mandatory media, string literal, or child layers need a different input grammar.
    if (
      (!defaults && amount === undefined) ||
      fallback?.mode === 'passthrough-child' ||
      ['image', 'video', 'model', 'text'].includes(name)
    )
      continue
    const fields: Definitions = { layer: { enum: [name] } }
    if (amount !== undefined) fields.amount = n
    if (defaults) fields.options = record(describe(defaults, () => n))
    anyOf.push(record(fields, 'layer'))
  }
  defs.layer = { anyOf }
  return { type: 'array', items: ref('layer'), minItems: 1, maxItems: limits.layers }
}

function synth(): Rule {
  function options(block: Ast) {
    const params: Parameter[] = []
    readBlock(block, scope, (p) => params.push(p))
    return record(Object.fromEntries(params.map((p) => [p.key, { type: 'number', minimum: p.min, maximum: p.max }])))
  }
  const osc = record(
    { wave: { enum: ['sine', 'saw', 'triangle', 'square'] }, options: options(['osc', 'sine']) },
    'wave',
  )
  const filter = record(
    { type: { enum: ['lowpass', 'highpass', 'bandpass'] }, options: options(['filter', 'lowpass']) },
    'type',
  )
  return record(
    {
      oscillators: { type: 'array', items: osc, minItems: 1, maxItems: limits.oscillators },
      filter,
      env: options(['env']),
    },
    'oscillators',
  )
}

export function grammar(target: Target) {
  if (!['number', 'picture', 'synth'].includes(target)) throw Error('Choose number, picture or synth.')
  const words = vocabulary()
  const defs: Definitions = {}
  const root = target === 'synth' ? synth() : numbers(defs, words, target === 'picture')
  const rule = target === 'picture' ? picture(defs, root) : root
  const schema = { $schema: 'https://json-schema.org/draft/2020-12/schema', $defs: defs, ...rule }
  return { version: 1 as const, target, limits: { ...limits }, vocabulary: structuredClone(words), schema }
}

function matches(rule: Rule, value: unknown, defs: Definitions): boolean {
  if ('$ref' in rule) return matches(defs[rule.$ref.slice('#/$defs/'.length)]!, value, defs)
  if ('enum' in rule) return typeof value === 'string' && rule.enum.includes(value)
  if ('anyOf' in rule) return rule.anyOf.some((r) => matches(r, value, defs))
  if (rule.type === 'number') return typeof value === 'number' && value >= rule.minimum && value <= rule.maximum
  if (rule.type === 'array')
    return (
      Array.isArray(value) &&
      value.length >= rule.minItems &&
      value.length <= rule.maxItems &&
      value.every((item, i) => matches(rule.prefixItems?.[i] ?? rule.items, item, defs))
    )
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    rule.required.every((key) => Object.hasOwn(value, key)) &&
    Object.entries(value).every(
      ([key, item]) => Object.hasOwn(rule.properties, key) && matches(rule.properties[key]!, item, defs),
    )
  )
}

type Options = Record<string, Ast>
type Layer = { layer: string; amount?: Ast; options?: Options }
type Patch = {
  oscillators: { wave: string; options?: Options }[]
  filter?: { type: string; options?: Options }
  env?: Options
}

function named(options: Options = {}) {
  return Object.keys(options)
    .toSorted()
    .flatMap((key) => [':' + key, options[key]!])
}

/** Only call after checking the local schema. Keep names and option order independent of JSON key order. */
function form(target: Target, value: unknown): Ast {
  if (target === 'number') return value as Ast
  if (target === 'picture')
    return [
      'stack',
      ...(value as Layer[]).map(({ layer, amount, options }) => [
        layer,
        ...(amount === undefined ? [] : [amount]),
        ...named(options),
      ]),
    ]
  const { oscillators, filter, env } = value as Patch
  const blocks: Ast[] = oscillators.map(({ wave, options }) => ['osc', wave, ...named(options)])
  if (filter) blocks.push(['filter', filter.type, ...named(filter.options)])
  if (env) blocks.push(['env', ...named(env)])
  return ['synth', ...blocks]
}

/** Always use the local constraints, even if a provider claims to have applied them. */
export function check(raw: string, target: Target) {
  if (typeof raw !== 'string') throw Error('Expected a JSON text from the model.')
  if (raw.length > limits.bytes || new TextEncoder().encode(raw).length > limits.bytes)
    throw Error('Model response exceeds the size limit.')
  const { schema } = grammar(target)
  const value: unknown = JSON.parse(raw)
  if (!matches(schema, value, schema.$defs)) throw Error('The response does not match the ' + target + ' grammar.')
  const source = print(form(target, value))
  const ast = parse(source)
  if (target === 'picture') compilePicture(ast, scape, [], [])
  if (target === 'synth') patchOf(ast, scope)
  if (target === 'number' && !Number.isFinite(evalNumber(ast, scope))) throw Error('The number must be finite at rest.')
  const key = target === 'picture' ? 'picture' : target === 'synth' ? 'synth/entry' : 'entry'
  return { target, source, used: usage({ [key]: source }) }
}
