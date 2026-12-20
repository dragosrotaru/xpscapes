import { expandMacros } from '../../lisp/_domain/macros.ts'
import { isList, LispError, parse, print, type Ast } from '../../lisp/_domain/parse.ts'
import type { Scope } from '../../lisp/_domain/eval.ts'
import { sourceOf } from './forms.ts'
import { controlsOf, inspect, related, type Control, type Inventory, type Texts } from './inspect.ts'
import { patchOf } from '@xpscapes/plugins/synthesis'

export type Change = { name: string; before: string; after: string }
export type Proposal = Change & {
  affected: string[]
  differences: { control: Control; next: number }[]
}

/** Only invert arithmetic that is provably linear in one named input. */
function linear(ast: Ast, name: string): { factor: number; offset: number } | undefined {
  if (typeof ast === 'number') return { factor: 0, offset: ast }
  if (ast === name) return { factor: 1, offset: 0 }
  if (!isList(ast) || ast.length !== 3) return
  const left = linear(ast[1]!, name),
    right = linear(ast[2]!, name)
  if (!left || !right) return
  switch (ast[0]) {
    case '+':
      return { factor: left.factor + right.factor, offset: left.offset + right.offset }
    case '-':
      return { factor: left.factor - right.factor, offset: left.offset - right.offset }
    case '*':
      if (left.factor && right.factor) return
      return { factor: left.factor * right.offset + right.factor * left.offset, offset: left.offset * right.offset }
    case '/':
      if (right.factor || !right.offset) return
      return { factor: left.factor / right.offset, offset: left.offset / right.offset }
    default:
      return
  }
}

export function sharedInput(inventory: Inventory, field: Control) {
  if (field.reads.length !== 1) return
  const name = field.reads[0]!
  const input = inventory.entries[name]?.controls.find((c) => c.path === '' && c.key === 'value')
  if (!input || typeof input.value !== 'number' || !name.startsWith('control/')) return
  const link = linear(field.value, name)
  if (!link?.factor) return
  const ends = [link.factor * input.min + link.offset, link.factor * input.max + link.offset]
  const min = Math.max(field.min, Math.min(...ends)),
    max = Math.min(field.max, Math.max(...ends))
  if (!(min < max)) return
  return { name, min, max, ...link }
}

export function describeChange(
  texts: Texts,
  inventory: Inventory,
  name: string,
  after: string,
  signals: Scope['signals'] = {},
): Proposal {
  const before = texts[name]
  if (before === undefined) throw new LispError('The entry no longer exists.')
  const changed = { ...texts, [name]: after }
  const affected = [name, ...related(inventory, name, 'usedBy')]
  const next = inspect(changed, signals, [])
  const differences: Proposal['differences'] = []
  const lookup = (key: string) => (Object.hasOwn(changed, key) ? parse(changed[key]!) : undefined)
  const hasMacros = Object.keys(changed).some((k) => k.startsWith('macros/'))
  for (const key of affected) {
    const entry = next.entries[key]!
    if (entry.fault) throw new LispError(key + ' · ' + entry.fault)
    if (key.startsWith('synth/')) {
      const form = lookup(key)
      const effective = form && hasMacros ? expandMacros(form, { lookup, entry: key, reduceLet: true }).ast : form
      patchOf(effective, { signals, lookup })
    }
    const fields = new Map(entry.controls.map((c) => [c.id, c]))
    for (const control of inventory.entries[key]!.controls) {
      const value = fields.get(control.id)?.current
      if (value === undefined || control.current === undefined || Math.abs(control.current - value) < 1e-9) continue
      differences.push({ control, next: value })
    }
  }
  return { name, before, after, affected, differences }
}

export function propose(
  texts: Texts,
  id: string,
  value: number,
  mode: 'local' | 'shared',
  signals: Scope['signals'] = {},
) {
  const inventory = inspect(texts, signals, [])
  const field = controlsOf(inventory).find((c) => c.id === id)
  if (!field || field.current === undefined) throw new LispError('Select a control with a current value.')
  if (!Number.isFinite(value) || value < field.min || value > field.max)
    throw new LispError('Outside the control range.')
  const link = sharedInput(inventory, field)
  if (value === field.current) {
    const name = mode === 'shared' && link ? link.name : field.entry
    return describeChange(texts, inventory, name, texts[name]!, signals)
  }
  if (mode === 'shared') {
    if (!link || value < link.min || value > link.max) throw new LispError('This value is outside the shared range.')
    const source = sourceOf(texts[link.name]!)
    // Three decimals on the input can be a whole hertz or more at the output.
    const raw = (value - link.offset) / link.factor
    const literal = print(raw)
    return describeChange(texts, inventory, link.name, source.replace('', literal), signals)
  }
  if (field.readonly) {
    throw new LispError(
      `This control is defined in macro "${field.origin?.entry ?? field.entry}" and is read-only at the call site.`,
    )
  }
  const text = texts[field.entry]!
  const source = sourceOf(text)
  let after
  if (typeof field.value === 'number') after = source.change(field.path, value, field.insert)
  else {
    // Keep references and comments intact. Prefer adjusting an existing additive constant.
    const delta = value - field.current
    const sum = isList(field.value) && field.value[0] === '+' ? field.value : undefined
    const index = sum?.findIndex((n) => typeof n === 'number') ?? -1
    const literal = sum?.[index]
    const previous = text.slice(field.span.start, field.span.end)
    after =
      typeof literal === 'number'
        ? source.change(field.path + '/' + index, literal + delta)
        : source.replace(field.path, '(+ ' + previous + ' ' + print(delta) + ')')
  }
  return describeChange(texts, inventory, field.entry, after, signals)
}
