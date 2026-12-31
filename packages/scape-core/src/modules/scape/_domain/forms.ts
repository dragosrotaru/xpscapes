import { argumentsOf, definition, wordOf, type Lookup } from '../../lisp/_domain/words.ts'
import { LAYER_NAMES } from '../../lisp/_domain/compile.ts'
import { LAYERS, VOICES } from '@xpscapes/plugins'
import { isList, parse, splitArguments, print, type Ast, type Span } from '../../lisp/_domain/parse.ts'
import { readBlock, type Parameter } from '@xpscapes/plugins/synthesis'

export function sourceOf(text: string) {
  const spans = new Map<string, Span>()
  const form = parse(text, { spans })
  function replace(path: string, literal: string) {
    const span = spans.get(path)!
    return text.slice(0, span.start) + literal + text.slice(span.end)
  }
  function change(path: string, value: number, key?: string) {
    const span = spans.get(path)!
    const number = print(value)
    return key !== undefined
      ? text.slice(0, span.end - 1) + (key ? ' :' + key : '') + ' ' + number + text.slice(span.end - 1)
      : replace(path, number)
  }
  return { form, spans, change, replace }
}

/** The empty insert key appends a positional argument. Omitted insert means replace a token. */
export type Field = Parameter & { value: Ast; path: string; insert?: string; unit?: string; step?: number }
export function describeField(field: Field, role: 'synth' | 'instrument' | 'layer') {
  const { key } = field
  const unit =
    role === 'synth' && ['rate', 'cutoff'].includes(key)
      ? 'Hz'
      : role === 'synth' && ['attack', 'release', 'decay', 'size'].includes(key)
        ? 's'
        : key === 'pitch'
          ? 'semitones'
          : key === 'gate'
            ? 'steps'
            : key === 'bars' || key === 'loop'
              ? 'bars'
              : ''
  const step = /^H\d+$/.test(key)
    ? 0.01
    : role === 'layer' && key === 'weight'
      ? 100
      : ['voices', 'octave', 'cutoff', 'down', 'tiles', 'panels', 'count', 'seed', 'digits', 'align', 'mono'].includes(
            key,
          )
        ? 1
        : 0.001
  const timing = role === 'layer' ? 'frame' : 'note'
  return { unit, step, timing }
}

export type Group = { title: string; fields: Field[]; harmonics?: Field[]; path: string; block: readonly Ast[] }

export function groupsOf(name: string, form: Ast): Group[] {
  if (!isList(form)) return []
  const groups: Group[] = []
  function group(title: string, block: readonly Ast[], path: string, params: Parameter[]) {
    const fields = params.map((p) => {
      const index = block.indexOf(':' + p.key)
      return index < 0
        ? { ...p, value: p.fallback, path, insert: p.key }
        : { ...p, value: block[index + 1]!, path: path + '/' + (index + 1) }
    })
    const harmonics =
      block[0] === 'osc' && block[1] === 'table' && isList(block[2]!)
        ? block[2]!.map((value, i) => ({
            key: 'H' + (i + 1),
            value,
            path: path + '/2/' + i,
            min: -1,
            max: 1,
            fallback: 0,
          }))
        : undefined
    groups.push({ title, fields, path, block, harmonics })
  }
  if (form[0] === 'synth') {
    form.slice(1).forEach((block, i) => {
      if (!isList(block)) return
      const params: Parameter[] = []
      const info = readBlock(block, { signals: {}, lookup: () => undefined }, (p) => params.push(p))
      const label =
        info.kind === 'osc' ? info.wave : info.kind === 'filter' ? info.type : info.kind === 'grain' ? info.sound : ''
      group(`${i + 1} · ${info.kind} ${label}`.trimEnd(), block, '/' + (i + 1), params)
    })
  } else if (name.startsWith('band/') || name.startsWith('play/')) {
    splitArguments(form.slice(1))
    const band = name.startsWith('band/')
    const params: Parameter[] = []
    function add(key: string, fallback: number, min = 0, max = 1) {
      params.push({ key, fallback, min, max })
    }
    add('level', 0.8)
    if (band) add('pan', 0, -1)
    for (const key of ['hall', 'echo', 'pump']) add(key, !band && key === 'hall' ? 0.2 : 0)
    const kind = String(form[0])
    const voice = VOICES[kind]
    const pitched = kind.startsWith('synth/') || kind === 'sample' || voice?.base !== undefined
    if (kind.startsWith('synth/') || voice?.controls.includes('gate') || form.includes(':gate')) add('gate', 1, 0.1, 32)
    if (pitched && band) add('octave', 0, -4, 4)
    if (pitched) add('pitch', 0, -48, 48)
    if (kind === 'sample') add('from', 0)
    for (const { key, min, max, fallback } of voice?.parameters ?? []) add(key, fallback, min, max)
    for (const key of voice?.controls ?? []) {
      if (key === 'gate') continue
      if (key === 'bars') add(key, 1, 0.1, 32)
      else add(key, { tone: 0.5, decay: 0.5, res: 0.3, drive: 0.4, down: 0 }[key])
    }
    if (!band) add('loop', 0, 0, 32)
    group(String(form[0]), form, '', params)
  }
  return groups
}

/** Walk nested picture layers. The same option can occur on several layers of a stack. */
export function layersOf(form: Ast) {
  const groups: Group[] = []
  function visit(block: Ast, path: string) {
    if (!isList(block) || typeof block[0] !== 'string') return
    const title = block[0]
    const layer = LAYERS[title]
    if (!layer) return
    const defaults = layer.defaults ?? {}
    const fields: Field[] = []
    const args = splitArguments(block.slice(1))
    const amount = layer.amount
    if (amount !== undefined && !args.plain.length)
      fields.push({ key: 'amount', path, insert: '', min: 0, max: 1, fallback: amount, value: amount })
    function field(key: string, value: Ast, index: number) {
      const [min, max] = layerRange(title, key, typeof value === 'number' ? value : 0)
      fields.push({
        key,
        value,
        path: index < 0 ? path : path + '/' + index,
        insert: index < 0 ? key : undefined,
        fallback: typeof value === 'number' ? value : 0,
        min,
        max,
      })
    }
    for (const [key, fallback] of Object.entries(defaults)) {
      const index = block.indexOf(':' + key)
      if (index < 0 && typeof fallback !== 'number') continue
      if (title === 'field' && !block.includes(':herd') && ['count', 'gallop'].includes(key)) continue
      if (index < 0) field(key, fallback, -1)
      else if (block[index + 1] !== undefined) field(key, block[index + 1]!, index + 1)
    }
    for (let i = 1; i < block.length; i++) {
      const item = block[i]!
      if (typeof item === 'string' && item.startsWith(':')) {
        const key = item.slice(1)
        const value = block[++i]
        if (value !== undefined && !Object.hasOwn(defaults, key) && key !== 'herd') field(key, value, i)
      } else if (typeof item === 'number' || numericArgument(title, i)) field(plainLabel(title, i), item, i)
      else visit(item, path + '/' + i)
    }
    if (fields.length || title === 'model') groups.push({ title, block, path, fields })
  }
  visit(form, '')
  return groups
}
function numericArgument(title: string, index: number) {
  if (['rgb', 'light', 'shade', 'mist', 'columns', 'steam'].includes(title)) return true
  if (title === 'move') return index <= 2
  return (
    index === 1 &&
    ['blend', 'tint', 'fade', 'bright', 'hue', 'rotate', 'zoom', 'kaleid', 'swirl', 'warp', 'tile', 'pixel'].includes(
      title,
    )
  )
}
function plainLabel(title: string, i: number) {
  if (title === 'rgb') return ['red', 'green', 'blue', 'cover'][i - 1] ?? 'value'
  if (title === 'move') return i === 1 ? 'x' : 'y'
  if (title === 'shade') return i === 1 ? 'value' : 'cover'
  return 'amount'
}
function layerRange(title: string, key: string, value: number): [number, number] {
  let min = 0,
    max = 1
  if (['panels', 'tiles', 'seed'].includes(key)) {
    min = 1
    max = 100
  } else if (['turn', 'tilt', 'roll', 'spin', 'rotate', 'twist', 'angle'].includes(key) || title === 'rotate') {
    min = -6.284
    max = 6.284
  } else if (['along', 'out', 'forward'].includes(key)) {
    min = -100
    max = 100
  } else if (['x', 'y', 'cx', 'cy'].includes(key)) {
    min = -2
    max = 2
  } else if (
    ['zoom', 'power', 'far', 'count'].includes(key) ||
    (key === 'eye' && title !== 'oculus') ||
    ['zoom', 'kaleid', 'tile', 'pixel'].includes(title)
  ) {
    max = 24
  } else if (title === 'text' && key === 'digits') {
    min = 0
    max = 4
  } else if (title === 'text' && key === 'align') {
    min = -1
    max = 1
  } else if (title === 'text' && key === 'weight') {
    min = 100
    max = 900
  } else if (title === 'text' && key === 'size') {
    min = 0.02
    max = 1
  } else if (title === 'bloom' && key === 'radius') {
    min = 0
    max = 0.5
  } else if (title === 'bloom' && (key === 'amount' || key === 'threshold')) {
    min = 0
    max = 2
  } else if (title === 'aberration' && key === 'amount') {
    min = 0
    max = 0.25
  } else if (title === 'vignette' && key === 'softness') {
    min = 0.05
    max = 2
  } else if (title === 'grade' && key === 'lift') {
    min = -1
    max = 1
  } else if (title === 'grade' && key === 'gamma') {
    min = 0.1
    max = 4
  } else if (title === 'grade' && (key === 'contrast' || key === 'saturation' || key === 'gain')) {
    min = 0
    max = 4
  } else if (title === 'strobe' && key === 'rate') {
    min = 0
    max = 30
  } else if (['glow', 'heat', 'peaks', 'swell', 'speed'].includes(key) || title === 'bright') max = 4
  return [Math.min(min, value), Math.max(max, value)]
}

export function limits(name: string, value: number) {
  switch (name) {
    case 'tempo':
      return { min: 40, max: 220, step: 1, unit: 'bpm' }
    case 'swing':
      return { min: 0, max: 0.9, step: 0.01 }
    case 'look/auto':
      return { min: 0, max: 64, step: 1, unit: 'bars' }
    case 'look/delay':
      return { min: 0, max: 2500, step: 1, unit: 'ms' }
    case 'look/trail-turn':
    case 'look/trail-zoom':
      return { min: -0.1, max: 0.1, step: 0.001 }
    case 'look/melt':
      return { min: 0, max: 2, step: 0.001 }
  }
  const size = Math.min(Number.MAX_VALUE, Math.max(1, 10 ** Math.ceil(Math.log10(Math.abs(value) || 1))))
  return { min: value < 0 ? -size : 0, max: size, step: size / 1000 }
}

export function readDefinition(entry: string, form: Ast) {
  const def = definition(entry, form)
  if (LAYER_NAMES.includes(def.name)) throw new Error('The picture already uses the name ' + def.name + '.')
  return def
}
export type WordGroup = Group & { word: string; defaults: boolean }
export function wordGroups(name: string, form: Ast, lookup: Lookup): WordGroup[] {
  if (name.startsWith('words/')) {
    const def = readDefinition(name, form)
    return [
      {
        title: def.name + ' · defaults',
        word: def.name,
        defaults: true,
        path: '',
        block: [def.name],
        fields: def.inputs.map((p) => ({ ...p, value: p.fallback })),
      },
    ]
  }
  // Section names are data, even if a word of the same name exists.
  if (name === 'song' || name === 'journey') return []
  const out: WordGroup[] = []
  function visit(value: Ast, path: string, context: string) {
    if (!isList(value)) return
    const word = wordOf(value[0], lookup)
    if (word) {
      const fields = argumentsOf(word, value).map(({ index, ...p }) => ({
        ...p,
        path: index ? path + '/' + index : path,
        insert: index ? undefined : p.key,
      }))
      out.push({
        title: word.name + (context ? ' · ' + context : ''),
        word: word.name,
        defaults: false,
        block: value,
        path,
        fields,
      })
    }
    value.forEach((child, i) => {
      const prev = value[i - 1]
      const label =
        typeof prev === 'string' && prev.startsWith(':')
          ? prev.slice(1)
          : typeof value[0] === 'string' && LAYER_NAMES.includes(value[0])
            ? value[0]
            : context
      if (prev !== ':in' && isList(child)) visit(child, path + '/' + i, label)
    })
  }
  visit(form, '', '')
  return out
}
