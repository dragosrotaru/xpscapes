import { evalNumber, type Scope } from '@xpscapes/scape-core/lisp/eval'
import { isList, show, showNumber, type Ast } from '@xpscapes/scape-core/lisp/parse'
import { OPS } from '@xpscapes/scape-core/lisp/ops'
import { DEFAULT_VOLUME } from '../live/sound.ts'
import type { LiveEnv } from '../live/env.ts'
import { KEYS, SCALES } from '@xpscapes/scape-core/scape/state'
import {
  describeField,
  groupsOf,
  layersOf,
  limits,
  wordGroups,
  type Field,
  type Group,
} from '@xpscapes/scape-core/scape/forms'
import { editEntry, literalRow, pick, rowEditor, tree, type Edit, type Open } from './editor.ts'
import { wordPanel } from './word.ts'
import { inspector } from './inspect.ts'
import { shape, trace } from './plots.ts'
import type { Surface } from './surface.ts'
import { button, el, slider } from './ui.ts'

type View = { node: HTMLElement; current: () => boolean; tick: () => void }
type Host = { env: LiveEnv; open?: Open; scope?: Scope; reveal: Open; inspector: ReturnType<typeof inspector> }

function label(name: string) {
  if (name === 'sound/kickdepth') return 'Kick depth'
  if (name === 'sound/basstone') return 'Bass tone'
  return name.slice(name.indexOf('/') + 1).replaceAll('-', ' ')
}
function at(form: Ast, path: string) {
  for (const i of path.split('/').slice(1)) {
    if (!isList(form)) return undefined
    form = form[Number(i)]!
  }
  return form
}

function dial(edit: Edit, field: Field, step: number, unit: string, midiTarget?: string) {
  const { key, min, max } = field
  let value = Number(field.value)
  return slider({
    label: key,
    title: edit.name + ' · ' + key,
    min,
    max,
    step,
    midiTarget,
    get: () => value,
    format: (x) => showNumber(x) + unit,
    set: (x) => {
      if (!edit.current()) return
      if (field.insert !== undefined) {
        const block = at(edit.form(), field.path)
        if (!block || !isList(block)) return
        edit.number(field.path, x, field.insert)
        field.path += '/' + (block.length + (field.insert ? 1 : 0))
        field.insert = undefined
      } else edit.number(field.path, x)
      value = x
    },
  }).node
}

function makeView(host: Host, name: string, compact: boolean): View {
  const { env, open, scope } = host
  const edit = editEntry(env, name, name === 'sound/volume' ? String(DEFAULT_VOLUME) : undefined)
  const form = edit.form()
  const updates: (() => void)[] = []
  const node = el(compact ? 'div' : 'article', compact ? 'parameter' : 'patch')
  const tick = () => {
    for (const update of updates) update()
  }
  const view = { node, current: edit.current, tick }
  function number(value: Ast | undefined) {
    if (typeof value === 'number') return value
    if (!scope || value === undefined) return undefined
    try {
      const n = evalNumber(value, scope)
      return Number.isFinite(n) ? n : undefined
    } catch {
      return undefined
    }
  }

  function formula(key: string, path: string, value: Ast) {
    const box = el('details', 'rule')
    const result = el('output')
    const summary = el('summary', '', el('span', '', key + ' ƒ'), result)
    summary.title = show(value)
    box.append(summary)
    if ((path || name.startsWith('control/')) && number(value) !== undefined)
      box.append(
        button('Preview', 'formula', 'Compare changes to ' + key, () =>
          host.inspector.focus(name, path, path ? key : 'value'),
        ),
      )
    if (scope) {
      const history: number[] = []
      const plot = trace('Recent values of ' + key)
      box.append(plot.node)
      updates.push(() => {
        const n = number(at(edit.form(), path))
        result.textContent = n === undefined ? '—' : showNumber(n)
        if (n === undefined || !box.open) return
        history.push(n)
        if (history.length > 80) history.shift()
        const low = Math.min(0, ...history),
          high = Math.max(1, ...history)
        if (history.length > 1) plot.draw(history.map((x) => (2 * (x - low)) / (high - low) - 1))
      })
    } else result.textContent = 'linked'
    box.append(el('div', 'expression', tree(edit, open, value, path)))
    return box
  }

  function blockView(group: Group) {
    const { block, path, fields } = group
    const part = el('div', 'module')
    const head = el('h3', '', group.title)
    part.append(head)
    const kind = block[0]
    if (typeof kind === 'string' && kind.startsWith('synth/') && env.text(kind) !== undefined) {
      head.replaceChildren(button(kind + ' ↗', 'formula', 'Show this synth', () => host.reveal(kind)))
    }
    const words =
      kind === 'osc' && block[1] !== 'table'
        ? ['sine', 'saw', 'triangle', 'square']
        : kind === 'filter'
          ? ['lowpass', 'highpass', 'bandpass']
          : kind === 'grain' || kind === 'sample'
            ? env.soundNames()
            : []
    if ((kind === 'image' || kind === 'video' || kind === 'model') && typeof block[1] === 'string') {
      const files = env.fileNames().filter((file) => env[kind](file) !== undefined)
      head.append(pick('File for ' + name + path, files, block[1], (word) => edit.replace(path + '/1', word)))
    }
    if (words.length && typeof block[1] === 'string') {
      head.textContent = String(kind)
      head.append(pick(name + path + ' ' + kind, words, block[1], (word) => edit.replace(path + '/1', word)))
    }
    if (formIsSynth && ['osc', 'env', 'tremolo', 'chorus', 'filter', 'drive'].includes(String(kind))) {
      const plot = trace((kind === 'osc' ? 'Oscillator' : group.title) + ' preview')
      part.append(plot.node)
      let last = ''
      updates.push(() => {
        const current = at(edit.form(), path)
        if (!current || !isList(current)) return
        const params = new Map(
          fields.map((f) => [
            f.key,
            f.insert !== undefined ? f.fallback : (number(at(edit.form(), f.path)) ?? f.fallback),
          ]),
        )
        const id = JSON.stringify([current[1], current[2], [...params.values()]])
        if (id === last) return
        last = id
        plot.draw(shape(current, (key) => params.get(key) ?? 0))
      })
    }
    if (group.harmonics) {
      const harmonics = el('div', 'harmonics')
      group.harmonics.forEach((f, i) => {
        const { value, path: pathToHarmonic } = f
        if (typeof value !== 'number') {
          harmonics.append(formula(f.key, pathToHarmonic, value))
          return
        }
        const bar = el('input')
        bar.type = 'range'
        bar.min = String(f.min)
        bar.max = String(f.max)
        bar.step = String(describeField(f, 'synth').step)
        bar.value = String(value)
        bar.setAttribute('aria-label', 'Harmonic ' + (i + 1))
        bar.addEventListener('input', () => edit.number(pathToHarmonic, bar.valueAsNumber))
        harmonics.append(bar)
      })
      part.append(harmonics)
    }
    for (const f of fields.toSorted((a, b) => Number(b.key === 'level') - Number(a.key === 'level'))) {
      if (typeof f.value !== 'number') {
        part.append(formula(f.key, f.path, f.value))
        continue
      }
      const { step, unit } = describeField(f, formIsSynth ? 'synth' : groups.length ? 'instrument' : 'layer')
      part.append(dial(edit, f, step, unit ? ' ' + unit : '', `${edit.name}#${path}:${f.key}`))
    }
    if (!groups.length) return part
    block.forEach((word, i) => {
      if (typeof word !== 'string' || !word.startsWith(':') || fields.some((f) => ':' + f.key === word)) return
      const row = block[i + 1]
      if (row === undefined) return
      const rowPath = path + '/' + (i + 1)
      part.append(el('h4', '', word.slice(1)))
      if ([':when', ':accent', ':slide', ':notes'].includes(word) && literalRow(row))
        part.append(rowEditor(edit, row, rowPath, word === ':notes'))
      else part.append(el('div', 'expression', tree(edit, open, row, rowPath)))
    })
    return part
  }

  const formIsSynth = isList(form) && form[0] === 'synth'
  const groups = groupsOf(name, form)
  const words = wordGroups(name, form, env.form)
  for (const group of words) {
    const panel = wordPanel(
      edit,
      group,
      scope,
      (f) =>
        typeof f.value === 'number'
          ? dial(edit, f, f.step!, f.unit ? ' ' + f.unit : '', `${edit.name}#${group.path}@${group.word}:${f.key}`)
          : formula(f.key, f.path, f.value),
      (f) => host.inspector.focus(name, f.path, f.key),
      host.reveal,
    )
    node.append(panel.node)
    updates.push(panel.tick)
  }
  if (!compact) {
    const title = el('div', 'patch-title', el('strong', '', label(name)))
    title.title = name
    if (open) title.append(button('↗', 'open-source', 'Open ' + name, () => open(name)))
    node.prepend(title)
  }
  if (words.some((w) => w.path === '')) {
    tick()
    return view
  }
  if (groups.length) {
    node.append(...groups.map(blockView))
  } else if (typeof form === 'number') {
    const { min, max, step, unit } = limits(name, form)
    node.append(
      dial(
        edit,
        { key: label(name), min, max, value: form, fallback: form, path: '' },
        step,
        unit ? ' ' + unit : '',
        edit.name,
      ),
    )
    if (name.startsWith('control/'))
      node.append(
        button('Connected controls', 'formula', 'See what this control changes', () =>
          host.inspector.focus(name, '', 'value'),
        ),
      )
  } else if (typeof form === 'string' && ['key', 'scale', 'look/change'].includes(name)) {
    const choices = name === 'key' ? KEYS : name === 'scale' ? Object.keys(SCALES) : ['fade', 'melt', 'zoom', 'swirl']
    node.append(
      el(
        'label',
        'pick',
        el('span', 'slider-label', label(name)),
        pick(name, choices, form, (word) => edit.replace('', word)),
      ),
    )
  } else if (name.startsWith('pattern/') && literalRow(form)) {
    node.append(rowEditor(edit, form, '', /\/(bass|lyre)$/.test(name)))
  } else if (name === 'journey' && isList(form)) {
    for (const [i, item] of form.entries()) {
      if (!isList(item) || typeof item[0] !== 'string' || typeof item[1] !== 'string') {
        node.append(tree(edit, open, item, '/' + i))
        continue
      }
      const line = el(
        'div',
        'journey',
        item[0],
        pick('Scene for ' + item[0], env.names('scene'), item[1], (word) => edit.replace('/' + i + '/1', word)),
      )
      if (typeof item[2] === 'string')
        line.append(
          pick('Transition for ' + item[0], ['fade', 'melt', 'zoom', 'swirl'], item[2], (word) =>
            edit.replace('/' + i + '/2', word),
          ),
        )
      if (typeof item[3] === 'string')
        line.append(
          pick(
            'Palette for ' + item[0],
            env.names('palette').map((name) => name.slice('palette/'.length)),
            item[3],
            (word) => edit.replace('/' + i + '/3', word),
          ),
        )
      node.append(line)
    }
  } else if (compact || (isList(form) && typeof form[0] === 'string' && OPS[form[0]])) {
    node.append(formula(label(name), '', form))
  } else {
    const layers = layersOf(form)
    if (layers.length) {
      node.append(...layers.map(blockView))
      // Use a separate editor for the source tree to keep its values in sync.
      if (open) node.append(button('Expression', 'formula', 'Edit ' + name, () => open(name)))
    } else node.append(el('div', 'expression', tree(edit, open)))
  }
  tick()
  return view
}

/** Keep each mounted editor during changes to other entries and while its own slider moves. */
function region(host: Host, node: HTMLElement, compact: boolean) {
  const views = new Map<string, View>()
  let order = ''
  let latest = ''
  let lastWords = ''
  function refresh(names: string[], dependencies: string) {
    const wordSources = JSON.stringify(host.env.names('words').map((key) => host.env.text(key)))
    const rebuildWords = wordSources !== lastWords
    lastWords = wordSources
    const rebuild = latest !== dependencies
    latest = dependencies
    const key = names.join('|')
    const changed = key !== order
    order = key
    if (changed) for (const name of views.keys()) if (!names.includes(name)) views.delete(name)
    for (const name of names) {
      const old = views.get(name)
      if (!rebuild && (!rebuildWords || name.startsWith('words/')) && old?.current()) continue
      let next: View
      try {
        next = makeView(host, name, compact)
      } catch {
        const text = host.env.text(name)
        next = {
          node: host.open
            ? button(name + ' · check code', 'formula', 'Edit ' + name, () => host.open?.(name))
            : el('span', 'formula', name + ' · check code'),
          current: () => host.env.text(name) === text,
          tick: () => {},
        }
      }
      views.set(name, next)
      old?.node.replaceWith(next.node)
    }
    if (changed) node.replaceChildren(...names.map((n) => views.get(n)!.node))
    node.classList.toggle('hidden', !names.length)
  }
  return {
    node,
    refresh,
    tick: () => {
      for (const view of views.values()) view.tick()
    },
  }
}

export function board(env: LiveEnv, open?: Open, signals?: Scope['signals']) {
  const listening = inspector(env, signals)
  const host = { env, open, reveal, inspector: listening, scope: signals ? { signals, lookup: env.form } : undefined }
  const transport = region(host, el('div', 'transport-values'), true)
  const tabs = el('nav', 'rack-tabs')
  const rack = region(host, el('div', 'patch-grid'), false)
  const jump = el('div', 'jump')
  const panel = el('section', 'panel board', listening.node, tabs, jump, rack.node)
  const rails = el('div', 'rails')
  const sections = ['Shared controls', 'Sound', 'Stage controls'].map((title) => {
    const part = region(host, el('div', 'sliders'), true)
    const node = el('section', 'panel', el('h2', '', title), part.node)
    rails.append(node)
    return { node, part }
  })
  let active = ''
  let previous = ''
  let deps = ''
  let surface: Surface
  let indexKey = ''
  function reveal(name: string) {
    const group = surface.groups.find((g) => g.names.includes(name))
    if (!group) return
    choose(group.title)
    const card = rack.node.children[group.names.indexOf(name)]
    if (card instanceof HTMLElement) {
      card.tabIndex = -1
      card.focus({ preventScroll: true })
      card.scrollIntoView({ block: 'nearest' })
    }
  }
  function choose(title: string) {
    active = title
    for (const child of tabs.children)
      child.setAttribute('aria-pressed', String(child.getAttribute('data-group') === active))
    const names = surface.groups.find((g) => g.title === active)?.names ?? []
    rack.refresh(names, deps)
    if (indexKey !== names.join('|')) {
      indexKey = names.join('|')
      jump.replaceChildren()
      if (names.length > 5) {
        const select = pick('Jump to control', ['Jump to…', ...names], 'Jump to…', (name) => {
          reveal(name)
          select.selectedIndex = 0
        })
        jump.append(select)
      }
    }
  }
  function refresh(next: Surface) {
    surface = next
    listening.refresh()
    deps = JSON.stringify([next.names.filter((n) => n !== 'sound/volume'), env.fileNames()])
    transport.refresh(next.transport, deps)
    const lists = [next.shared, next.sound, next.looks]
    sections.forEach(({ node, part }, i) => {
      const names = lists[i]!
      node.classList.toggle('hidden', !names.length)
      part.refresh(names, deps)
    })
    rails.classList.toggle(
      'hidden',
      lists.every((list) => !list.length),
    )
    panel.classList.toggle('hidden', !next.groups.length && listening.node.hidden)
    const key = JSON.stringify(next.groups)
    if (key !== previous) {
      previous = key
      tabs.replaceChildren(
        ...next.groups.map(({ title, names }) => {
          const tab = button(title, '', title, () => choose(title))
          tab.dataset.group = title
          tab.setAttribute('aria-label', title)
          tab.append(el('span', 'count', String(names.length)))
          return tab
        }),
      )
    }
    choose(next.groups.some((g) => g.title === active) ? active : (next.groups[0]?.title ?? ''))
    tick()
  }
  function tick() {
    listening.tick()
    transport.tick()
    rack.tick()
    for (const { part } of sections) part.tick()
  }
  return { node: panel, transport: transport.node, rails, refresh, tick, reveal }
}
