import { expandWord } from '../lisp/words.ts'
import { evalNumber, type Scope } from '../lisp/eval.ts'
import { CONSTANTS, OPS, PLACES, SIGNALS } from '../lisp/ops.ts'
import { isList, type Language, type Ast, type Span } from '../lisp/parse.ts'
import { describeField, groupsOf, layersOf, limits, sourceOf, wordGroups, readDefinition, type Field } from './forms.ts'

export type Texts = Readonly<Record<string, string>>
export type Control = Field & {
  id: string
  entry: string
  group: string
  span: Span
  unit: string
  step: number
  timing: string
  current?: number
  reads: string[]
}

export type Description = {
  name: string
  reads: string[]
  usedBy: string[]
  missing: string[]
  controls: Control[]
  fault?: string
}

/** Names in the expression, including a missing asset or named entry. Never treat a quoted string as a link. */
function references(ast: Ast, names: Set<string>, numeric = false, locals = new Set<string>()) {
  const found = new Set<string>()
  function visit(value: Ast) {
    if (typeof value === 'string') {
      if (
        locals.has(value) ||
        value.startsWith(':') ||
        value in SIGNALS ||
        value in CONSTANTS ||
        value === 'step' ||
        value === '/'
      )
        return
      if (names.has(value) || (value.includes('/') && value !== '/') || (numeric && !(value in PLACES)))
        found.add(value)
    } else if (isList(value)) {
      const op = value[0]
      if (typeof op === 'string' && op.startsWith('synth/')) found.add(op)
      const call = typeof op === 'string' && !(op in OPS) && numeric && /^[a-z][a-z0-9_-]*$/.test(op)
      if (call) found.add('words/' + op)
      const start = typeof op === 'string' && (!numeric || op in OPS || call) ? 1 : 0
      for (let i = start; i < value.length; i++) {
        // Shape names, part names and waveforms have their own namespaces.
        if ((i === 1 && (op === 'osc' || op === 'filter')) || value[i - 1] === ':in') continue
        visit(value[i]!)
      }
    }
  }
  visit(ast)
  return [...found].toSorted()
}

const error = (e: unknown) => (e instanceof Error ? e.message : String(e))
export function inspect(
  texts: Texts,
  signals: Scope['signals'] = {},
  assets: readonly string[] = [],
  language: Language = 1,
) {
  const names = Object.keys(texts).toSorted()
  const available = new Set([...names, ...assets])
  const forms = new Map<string, Ast>()
  const faults = new Map<string, string>()
  const sources = new Map<string, ReturnType<typeof sourceOf>>()
  for (const name of names) {
    try {
      const source = sourceOf(texts[name]!, language)
      sources.set(name, source)
      forms.set(name, source.form)
    } catch (e) {
      faults.set(name, error(e))
    }
  }
  const song = forms.get('song')
  const songWords = new Set<string>(['part', 'partbar', 'songbar', 'song'])
  if (song !== undefined && isList(song))
    for (const part of song) if (isList(part) && typeof part[0] === 'string') songWords.add(part[0])
  const scope: Scope = { signals, lookup: (n) => forms.get(n) }
  const entries: Record<string, Description> = Object.create(null)
  for (const name of names) {
    const source = sources.get(name)
    const item: Description = { name, reads: [], usedBy: [], missing: [], controls: [] }
    entries[name] = item
    if (!source) {
      item.fault = faults.get(name)
      continue
    }
    const { form, spans } = source
    const dependencies = new Set<string>()
    try {
      if (name.startsWith('words/')) {
        const def = readDefinition(name, form)
        for (const ref of references(def.body, available, true, new Set(def.inputs.map((p) => p.key))))
          if (!songWords.has(ref)) dependencies.add(ref)
      } else for (const ref of references(form, available)) dependencies.add(ref)
    } catch (e) {
      item.fault = error(e)
      continue
    }
    function add(group: string, block: string, field: Field, meta: ReturnType<typeof describeField>) {
      const reads = references(field.value, available, true).filter((n) => !songWords.has(n) && !(n in signals))
      for (const ref of reads) dependencies.add(ref)
      let current
      try {
        const n = evalNumber(field.value, scope)
        if (Number.isFinite(n)) current = n
      } catch {
        /* A per-pixel or unresolved expression has no scalar value here. */
      }
      const id = name + '#' + block + ':' + field.key
      item.controls.push({ ...field, ...meta, id, entry: name, group, span: spans.get(field.path)!, reads, current })
    }
    try {
      const words = wordGroups(name, form, scope.lookup)
      for (const group of words) {
        const entry = 'words/' + group.word
        if (!group.defaults) dependencies.add(entry)
        expandWord(group.block, scope.lookup)
        const timing = group.defaults
          ? 'default'
          : name.startsWith('synth/') || name.startsWith('band/') || name.startsWith('play/')
            ? 'note'
            : name === 'picture' || name.startsWith('scene/')
              ? 'frame'
              : 'word'
        for (const field of group.fields) {
          add(group.title, group.path + '@' + group.word, field, { step: field.step!, unit: field.unit!, timing })
          if (!group.defaults && field.insert !== undefined) item.controls.at(-1)!.reads.push(entry)
        }
      }
      const blocks = groupsOf(name, form)
      const role = blocks.length ? (isList(form) && form[0] === 'synth' ? 'synth' : 'instrument') : 'layer'
      for (const block of blocks.length ? blocks : layersOf(form)) {
        for (const field of [...block.fields, ...(block.harmonics ?? [])])
          add(block.title, block.path, field, describeField(field, role))
      }
      if (
        name.startsWith('control/') ||
        words.some((w) => !w.defaults && w.path === '') ||
        typeof form === 'number' ||
        (isList(form) && typeof form[0] === 'string' && form[0] in OPS)
      ) {
        const { min, max, step, unit } = limits(name, typeof form === 'number' ? form : 1)
        add(
          'Value',
          '',
          {
            key: 'value',
            path: '',
            value: form,
            fallback: 0,
            min,
            max,
          },
          { unit: unit ?? '', step, timing: 'input' },
        )
      }
    } catch (e) {
      item.fault = error(e)
    }
    item.reads = [...dependencies].toSorted()
    item.missing = item.reads.filter((n) => !available.has(n))
  }
  for (const item of Object.values(entries)) {
    for (const name of item.reads) entries[name]?.usedBy.push(item.name)
  }
  return { version: 1 as const, entries }
}

export type Inventory = ReturnType<typeof inspect>
/** Transitive use in either direction. Keep missing references visible. */
export function related(inventory: Inventory, name: string, direction: 'reads' | 'usedBy') {
  const seen = new Set([name])
  for (const key of seen) for (const other of inventory.entries[key]?.[direction] ?? []) seen.add(other)
  seen.delete(name)
  return [...seen]
}

export function controlsOf(inventory: Inventory) {
  return Object.values(inventory.entries).flatMap((entry) => entry.controls)
}
