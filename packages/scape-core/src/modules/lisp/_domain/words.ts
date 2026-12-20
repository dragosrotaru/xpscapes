import { VOICES } from '@xpscapes/plugins'
import { expandMacros } from './macros.ts'
import { CONSTANTS, OPS, PLACES, SIGNALS } from './ops.ts'
import { isList, isText, LispError, splitArguments, type Ast } from './parse.ts'

export type Lookup = (name: string) => Ast | undefined
export type Input = {
  key: string
  min: number
  max: number
  step: number
  unit: string
  fallback: number
  path: string
}
export type Definition = { name: string; inputs: Input[]; body: Ast }
const parsed = new WeakMap<readonly Ast[], Definition>()
const identifier = /^[a-z][a-z0-9_-]*$/
const special = new Set([
  'define',
  'sample',
  'synth',
  'osc',
  'env',
  'grain',
  'filter',
  'chorus',
  'tremolo',
  'drive',
  'pan',
  'range',
  'step',
  'part',
  'partbar',
  'song',
  'songbar',
  ...Object.keys(VOICES),
])
function reserved(name: string) {
  return name in OPS || name in SIGNALS || name in PLACES || name in CONSTANTS || special.has(name)
}
function input(key: string, spec: Ast, index: number): Input {
  if (!identifier.test(key)) throw new LispError('Choose another parameter name for :' + key + '.')
  if (!isList(spec)) throw new LispError('Use (bars 4) or (range 0 1 0.5) for :' + key + '.')
  const bars = spec[0] === 'bars'
  if (!(bars && spec.length === 2) && !(spec[0] === 'range' && spec.length >= 4 && spec.length <= 6))
    throw new LispError('Use (bars default) or (range min max default [step [unit]]) for :' + key + '.')
  const min = bars ? 0.25 : spec[1],
    max = bars ? 64 : spec[2],
    fallback = spec[bars ? 1 : 3],
    step = bars ? 0.25 : (spec[4] ?? 0.001)
  const unit = spec[5]
  if (
    typeof min !== 'number' ||
    typeof max !== 'number' ||
    typeof fallback !== 'number' ||
    typeof step !== 'number' ||
    ![min, max, fallback, step].every(Number.isFinite) ||
    min >= max ||
    fallback < min ||
    fallback > max ||
    step <= 0 ||
    step > max - min ||
    (unit !== undefined && !isText(unit))
  )
    throw new LispError('Check the limits, default, step and optional unit for :' + key + '.')
  return {
    key,
    min,
    max,
    fallback,
    step,
    unit: bars ? 'bars' : (unit?.text ?? ''),
    path: '/' + index + '/' + (bars ? 1 : 3),
  }
}

/** One lexical scope per word. A file name is its public name. */
export function definition(entry: string, form: Ast): Definition {
  const name = entry.slice('words/'.length)
  if (!identifier.test(name) || reserved(name)) throw new LispError('Choose another word name for ' + entry + '.')
  if (!isList(form) || form[0] !== 'define' || form[1] !== name || form.length < 3 || form.length % 2 !== 1)
    throw new LispError('Expected (define ' + name + ' :parameter (range 0 1 0.5) expression) in ' + entry + '.')
  const known = parsed.get(form)
  if (known) return known
  const inputs: Input[] = []
  for (let i = 2; i < form.length - 1; i += 2) {
    const label = form[i]
    if (typeof label !== 'string' || !label.startsWith(':'))
      throw new LispError('Each parameter needs a name with a colon.')
    const key = label.slice(1)
    if (inputs.some((p) => p.key === key)) throw new LispError(':' + key + ' occurs twice in ' + entry + '.')
    inputs.push(input(key, form[i + 1]!, i + 1))
  }
  const body = form.at(-1)!
  if (isText(body) || (isList(body) && typeof body[0] !== 'string'))
    throw new LispError('The last expression in ' + entry + ' must give a number.')
  const result = { name, inputs, body }
  parsed.set(form, result)
  return result
}

export function wordOf(head: Ast | undefined, lookup: Lookup) {
  if (typeof head !== 'string' || !identifier.test(head) || reserved(head)) return
  const entry = 'words/' + head
  const form = lookup(entry)
  return form === undefined ? undefined : definition(entry, form)
}

/** Keep the caller's source paths. An omitted argument is an insertion at the call. */
export function argumentsOf(word: Definition, call: readonly Ast[]) {
  const { plain, named } = splitArguments(call.slice(1))
  if (plain.length) throw new LispError(word.name + ' takes named arguments only.')
  for (const key of named.keys())
    if (!word.inputs.some((p) => p.key === key)) throw new LispError(word.name + ' has no :' + key + '.')
  return word.inputs.map((p) => {
    const value = named.get(p.key) ?? p.fallback
    if (isText(value) || (typeof value === 'number' && (!Number.isFinite(value) || value < p.min || value > p.max)))
      throw new LispError(':' + p.key + ' of ' + word.name + ' must be between ' + p.min + ' and ' + p.max + '.')
    return { ...p, value, index: call.indexOf(':' + p.key) + 1 }
  })
}

/** Expand in the caller before binding. Symbols in other files never capture a local parameter.
 * Keep the expanded tree small, including repeated uses of one argument. */
const compiled = new WeakMap<readonly Ast[], { inputs: Map<string, Ast>; body: Ast }>()
export function expandWord(call: readonly Ast[], lookup: Lookup): Ast | undefined {
  // Reuse the syntax while its definitions are unchanged. The clock and signals stay live.
  const cached = compiled.get(call)
  if (cached) {
    let current = true
    for (const [entry, form] of cached.inputs)
      if (lookup(entry) !== form) {
        current = false
        break
      }
    if (current) return cached.body
  }
  const inputs = new Map<string, Ast>()
  const read: Lookup = (name) => {
    const form = lookup(name)
    if (form !== undefined) inputs.set(name, form)
    return form
  }
  const first = wordOf(call[0], read)
  if (!first) return
  const active = new Set<string>()
  let remaining = 4096
  function visit(value: Ast, locals: Map<string, Ast> | undefined, depth: number): Ast {
    if (--remaining < 0 || depth > 32) throw new LispError('Word expansion is too large in ' + first!.name + '.')
    if (typeof value === 'string' && locals?.has(value)) return visit(locals.get(value)!, undefined, depth + 1)
    if (!isList(value)) return value
    const head = value[0]
    if (typeof head !== 'string') throw new LispError('Expected a numeric expression in ' + first!.name + '.')
    if (head in OPS) {
      const op = OPS[head]!
      if (value.length - 1 < op.min || value.length - 1 > op.max)
        throw new LispError('Check the arguments to ' + head + '.')
      return [head, ...value.slice(1).map((x) => visit(x, locals, depth + 1))]
    }
    const word = wordOf(head, read)
    if (!word) throw new LispError('Unknown word ' + head + ' in ' + first!.name + '.')
    if (active.has(head)) throw new LispError('Word loop through ' + head + '.')
    const next = new Map<string, Ast>()
    for (const { key, value: arg, min, max } of argumentsOf(word, value)) {
      const supplied = visit(arg, locals, depth + 1)
      next.set(key, typeof arg === 'number' ? arg : ['clamp', supplied, min, max])
    }
    active.add(head)
    const bodyAst = expandMacros(word.body, { lookup: read, entry: 'words/' + head, reduceLet: true }).ast
    const result = visit(bodyAst, next, depth + 1)
    active.delete(head)
    return result
  }
  const body = visit(call, undefined, 0)
  compiled.set(call, { inputs, body })
  return body
}
