import {
  controlsOf,
  inspect,
  related,
  type Inventory,
  type Control,
  type Texts,
} from '@xpscapes/scape-core/scape/inspect'
import { describeChange, propose, sharedInput, type Proposal, type Change } from '@xpscapes/scape-core/scape/edit'
import { gesture, type Point } from '@xpscapes/scape-core/scape/gesture'
import { sourceOf } from '@xpscapes/scape-core/scape/forms'
import { showNumber } from '@xpscapes/scape-core/lisp/parse'
import { evalNumber, type Scope } from '@xpscapes/scape-core/lisp/eval'
import type { LiveEnv } from '../live/env.ts'
import { tempoOf } from '../live/sound.ts'
import { button, el } from './ui.ts'
import { pick } from './editor.ts'

const pretty = (s: string) => s.split('/').at(-1)!.replaceAll('-', ' ')
const amount = (value: number, unit: string) => showNumber(value) + (unit ? ' ' + unit : '')
function label(c: Control) {
  const name = pretty(c.entry)
  if (c.timing === 'input') return name
  if (c.timing === 'default' || c.timing === 'word') return name + ' · ' + c.key
  return name + ' · ' + (c.timing === 'frame' ? c.group + ' ' : '') + c.key
}

function route(control: Control, trial: Control | undefined, original: Scope, preview: Scope) {
  const before = el('span')
  const after = el('strong')
  const line = el('div', 'listen-route', el('span', '', label(control)), before, after)
  function update() {
    try {
      const current = evalNumber(control.value, original)
      const next = trial ? evalNumber(trial.value, preview) : current
      before.title = ''
      before.textContent = amount(current, control.unit)
      after.hidden = Math.abs(next - current) < 1e-9
      if (!after.hidden) after.textContent = '→ ' + amount(next, control.unit)
    } catch (e) {
      before.title = e instanceof Error ? e.message : String(e)
      before.textContent = '—'
      after.hidden = true
    }
  }
  return { line, update }
}

/** A proposal always uses a frozen source and clock. An audition changes playback in this window only. */
export function inspector(env: LiveEnv, signals?: Scope['signals']) {
  const node = el('section', 'listening')
  const destinations = el('div', 'routes')
  const output = el('div', 'listen-result')
  output.setAttribute('aria-live', 'polite')
  const range = el('input')
  range.type = 'range'
  const value = el('input')
  value.type = 'number'
  const unit = el('span', '')
  const targetRow = el('div', 'listen-target', range, value, unit)
  const heading = el('div', 'listen-header')
  const options = el('div', 'listen-options')
  const actions = el('div', 'listen-actions')
  const detail = el('details', 'listen-source')
  const code = el('pre')
  detail.append(el('summary', '', 'View proposed source'), code)
  let field: Control | undefined
  let texts: Texts = {}
  let clock: Scope['signals'] = {}
  let inventory: Inventory = inspect({})
  let proposal: Proposal | undefined
  let undo: Change | undefined
  let active = false,
    shared = false,
    busy = false
  let points: Point[] | undefined
  let started = 0,
    tempo = 0
  let originalKey = ''
  const compare = button('Original', '', 'Switch playback between the saved and proposed settings', () => {
    active = !active
    env.audition(active ? proposal : undefined)
    showRoutes()
    state()
  })
  const discard = button('Cancel', '', 'Discard the preview', () => reset())
  const keep = button('Keep edit', 'keep-edit', 'Write this edit to the live folder', () => void save(false))
  const revert = button('Undo', '', 'Undo the last kept edit', () => void save(true))
  const capture = button('Record move', '', 'Record this control in musical time', () => record())
  const source = button('Shared', '', 'Change the value feeding this expression', () => switchMode(true))
  const local = button('This use', '', 'Adjust this use and keep its formula', () => switchMode(false))
  const context = el('div', 'listen-context')
  actions.append(compare, keep, discard, revert)
  options.append(local, source, capture)
  node.append(heading, options, targetRow, context, destinations, actions, output, detail)

  function state() {
    compare.hidden = keep.hidden = !proposal || !!points
    compare.textContent = signals ? (active ? 'Hear original' : 'Hear edit') : active ? 'Original' : 'Preview'
    discard.hidden = !proposal && !points
    revert.hidden = !undo || !!proposal || !!points
    capture.textContent = points ? 'Finish take' : 'Record move'
    capture.setAttribute('aria-pressed', String(!!points))
    detail.hidden = !proposal
    for (const input of node.querySelectorAll('button,input,select'))
      if (input instanceof HTMLButtonElement || input instanceof HTMLInputElement || input instanceof HTMLSelectElement)
        input.disabled = busy
    if (proposal)
      output.textContent = points
        ? 'Recording · move the slider'
        : active
          ? signals
            ? 'Local preview · Keep to save'
            : 'Preview only · Keep to send the edit'
          : 'Original settings'
    if (busy) output.textContent = 'Saving…'
  }

  function clear() {
    active = false
    proposal = undefined
    points = undefined
    env.audition()
    detail.open = false
    output.textContent = ''
  }

  function reset(message = '') {
    clear()
    configure()
    output.textContent = message
  }
  function fail(e: unknown) {
    reset(e instanceof Error ? e.message : String(e))
  }
  async function save(back: boolean) {
    const edit = back ? undo : proposal
    if (!edit || busy) return
    const expected: Record<string, string> = Object.create(null)
    if (!back && proposal) {
      for (const key of proposal.affected) {
        expected[key] = texts[key]!
        for (const input of related(inventory, key, 'reads'))
          if (texts[input] !== undefined) expected[input] = texts[input]!
      }
    }
    busy = true
    state()
    try {
      await env.keep(edit, expected)
      undo = back ? undefined : { name: edit.name, before: edit.after, after: edit.before }
      clear()
      originalKey = ''
      busy = false
      refresh()
      output.textContent = (back ? 'Undid edit · ' : 'Kept in live · ') + edit.name
    } catch (e) {
      busy = false
      fail(e)
    }
  }

  let saved: Scope['lookup'] = env.form
  const rows: (() => void)[] = []
  function tick() {
    if (node.hidden) return
    for (const update of rows) update()
  }
  function showRoutes() {
    if (!field) return
    const input = sharedInput(inventory, field)
    const name = input?.name ?? field.entry
    const deps = new Set(related(inventory, name, 'usedBy'))
    const controls = controlsOf(inventory).filter(
      (c) =>
        c.current !== undefined &&
        (c.id === field!.id || (deps.has(c.entry) && c.reads.some((x) => x === name || deps.has(x)))),
    )
    destinations.replaceChildren()
    rows.length = 0
    const next =
      active && proposal
        ? inspect({ ...texts, [proposal.name]: proposal.after }, clock, env.fileNames(), env.language)
        : undefined
    for (const c of controls) {
      const trial = next?.entries[c.entry]?.controls.find((f) => f.id === c.id)
      const row = route(
        c,
        trial,
        { lookup: saved, signals: signals ?? clock },
        { lookup: env.form, signals: signals ?? clock },
      )
      destinations.append(row.line)
      rows.push(row.update)
    }
    tick()
    const consumers = related(inventory, field.entry, 'usedBy')
    const timing =
      field.timing === 'note'
        ? 'Next note'
        : field.timing === 'frame'
          ? 'Next frame'
          : field.timing === 'default'
            ? 'Default for calls without an override'
            : 'Shared input'
    context.textContent = [
      timing,
      input ? 'Linked to ' + input.name : '',
      consumers.length ? 'Feeds ' + consumers.join(', ') : '',
    ]
      .filter(Boolean)
      .join('  ·  ')
  }

  function configure() {
    if (!field) return
    const link = sharedInput(inventory, field)
    source.hidden = local.hidden = !link
    if (!link) shared = false
    local.textContent = pretty(field.entry) + ' only'
    source.textContent = link ? 'Shared · ' + pretty(link.name) : ''
    source.setAttribute('aria-pressed', String(shared))
    local.setAttribute('aria-pressed', String(!shared))
    capture.hidden =
      !signals || field.timing !== 'input' || !field.entry.startsWith('control/') || typeof field.value !== 'number'
    const bounds = shared && link ? link : field
    for (const input of [range, value]) {
      input.min = String(bounds.min)
      input.max = String(bounds.max)
      input.step = String(field.step)
      input.value = showNumber(field.current!)
      input.setAttribute('aria-label', label(field) + (input === range ? ' slider' : ' target'))
    }
    unit.textContent = field.unit
    showRoutes()
    state()
  }

  function switchMode(next: boolean) {
    if (shared === next) return
    const target = value.valueAsNumber
    const trial = !!proposal
    clear()
    shared = next
    configure()
    if (trial) preview(target)
  }

  function present(plan: Proposal) {
    proposal = plan
    active = true
    env.audition(plan)
    code.textContent = plan.name + '.pal\n' + plan.after
    showRoutes()
    state()
  }
  function preview(n: number) {
    if (!field || busy || !Number.isFinite(n)) return
    try {
      if (!proposal && !points) clock = { ...signals }
      const plan = propose(texts, field.id, n, shared ? 'shared' : 'local', clock, env.language)
      if (points) {
        const step = Math.max(1, Math.round(((performance.now() - started) * tempo) / 15000))
        const bar = Math.min(96, step) / 16
        if (points.at(-1)?.bar === bar) points.pop()
        points.push({ bar, value: n })
        if (step >= 96) {
          record()
          return
        }
      }
      present(plan)
      range.value = String(n)
      value.value = String(n)
    } catch (e) {
      fail(e)
    }
  }
  function record() {
    if (!field) return
    try {
      if (points) {
        const after = sourceOf(texts[field.entry]!, env.language).replace('', gesture(points))
        points = undefined
        present(describeChange(texts, inventory, field.entry, after, clock, env.language))
        output.textContent = 'Take ready · restart playback to hear it from bar zero.'
        return
      }
      reset()
      tempo = tempoOf(env, signals ?? clock)
      started = performance.now()
      points = [{ bar: 0, value: field.current! }]
      output.textContent = 'Recording · move the slider, then finish the take.'
      state()
    } catch (e) {
      fail(e)
    }
  }
  range.addEventListener('input', () => preview(range.valueAsNumber))
  value.addEventListener('change', () => preview(value.valueAsNumber))

  function refresh() {
    if (busy) return
    const next = env.snapshot()
    const key = JSON.stringify([next, env.fileNames()])
    if (key === originalKey) return
    const cancelled = !!proposal || !!points
    clear()
    originalKey = key
    texts = next
    const forms = new Map(Object.keys(texts).map((name) => [name, env.form(name)]))
    saved = (name) => forms.get(name)
    clock = { ...signals }
    inventory = inspect(texts, clock, env.fileNames(), env.language)
    const fields = controlsOf(inventory).filter(
      (c) => c.current !== undefined && (c.timing !== 'input' || c.entry.startsWith('control/')),
    )
    node.hidden = !fields.length
    if (!fields.length) return
    const linked = fields.filter((c) => sharedInput(inventory, c))
    const initial =
      fields.find((c) => c.timing === 'word') ||
      linked.find((c) => c.unit) ||
      linked[0] ||
      fields.find((c) => c.entry.startsWith('control/')) ||
      fields[0]!
    const retained = fields.find((c) => c.id === field?.id)
    field = retained ?? initial
    if (!retained) shared = !!sharedInput(inventory, field)
    const select = pick(
      'Explore a control',
      fields.map((c) => c.id),
      field.id,
      (id) => {
        clear()
        field = fields.find((c) => c.id === id)
        shared = !!field && !!sharedInput(inventory, field)
        configure()
      },
    )
    for (const option of select.options) {
      const c = fields[option.index]!
      option.textContent = c.timing === 'input' ? c.entry : c.entry + ' · ' + c.group + ' · ' + c.key
    }
    heading.replaceChildren(el('strong', '', signals ? 'Audition' : 'Explore'), select)
    configure()
    if (cancelled) output.textContent = 'Source changed. The preview stopped.'
  }
  function focus(name: string, path: string, key: string) {
    const control = inventory.entries[name]?.controls.find(
      (c) => c.key === key && c.path === path && c.current !== undefined,
    )
    if (!control) return
    clear()
    field = control
    const select = heading.querySelector('select')
    if (select) select.value = control.id
    shared = !!sharedInput(inventory, control)
    configure()
    node.scrollIntoView({ block: 'nearest' })
    range.focus({ preventScroll: true })
  }
  return { node, refresh, focus, tick }
}
