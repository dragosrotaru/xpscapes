import { evalNumber, type Scope } from '@xpscapes/scape-core/lisp/eval'
import { parse, isList, showNumber, type Language, type Ast } from '@xpscapes/scape-core/lisp/parse'
import { readDefinition, sourceOf, type WordGroup, type Field } from '@xpscapes/scape-core/scape/forms'
import { trace } from './plots.ts'
import { el, button } from './ui.ts'
import type { Edit } from './editor.ts'

/** Sample a word in musical time. Other live signals hold their values for this sketch. */
export function wordCurve(call: Ast, scope: Scope, start: number) {
  const signals: Record<string, number> = { ...scope.signals }
  const values = Array.from({ length: 129 }, (_, i) => {
    const bars = start + i / 16
    Object.assign(signals, { bars, bar: bars % 1, beat: (bars * 4) % 1, step: i % 16 })
    return evalNumber(call, { signals, lookup: scope.lookup })
  })
  if (values.some((v) => !Number.isFinite(v))) throw new Error('Word output must be finite.')
  const low = Math.min(0, ...values),
    high = Math.max(1, ...values)
  return { low, high, points: values.map((x) => (2 * (x - low)) / (high - low) - 1) }
}

export function wordPanel(
  edit: Edit,
  group: WordGroup,
  scope: Scope | undefined,
  drawField: (f: Field) => HTMLElement,
  focus: (f: Field) => void,
  reveal: (name: string) => void,
) {
  const { env, name } = edit
  const { word, fields, defaults } = group
  const eyebrow = el('div', 'word-meta')
  const output = el('output', 'word-value')
  const tag = defaults ? 'Default settings' : (name.startsWith('control/') ? name.slice(8) + ' · ' : '') + group.title
  eyebrow.append(el('strong', '', tag), output)
  const plot = trace('Eight bars of ' + word)
  plot.node.classList.add('word-curve')
  const cursor = el('div', 'word-position')
  plot.node.append(cursor)
  const scale = el('div', 'word-scale')
  const range = el('span')
  const time = el('span')
  scale.append(time, range)
  const panel = el('section', 'module word-panel', eyebrow, plot.node, scale)
  const error = el('div', 'word-error')
  const footer = el('div', 'word-links')
  const actions: (() => void)[] = []
  for (const f of fields) {
    panel.append(drawField(f))
    if (!defaults && typeof f.value === 'number') {
      const reset = button('Inherit ' + f.key, 'formula', 'Use the default from words/' + word, () => {
        if (!edit.current() || f.insert !== undefined) return
        const text = env.text(name)!
        env.set(name, inherit(text, group.path, f.key, env.language))
      })
      footer.append(reset)
      actions.push(() => {
        reset.hidden = f.insert !== undefined
      })
    }
  }
  if (!defaults) footer.append(button('Definition ↗', 'formula', 'Go to words/' + word, () => reveal('words/' + word)))
  if (fields.length)
    footer.append(button('Audition', 'formula', 'Preview a change to ' + word, () => focus(fields[0]!)))
  if (defaults)
    footer.append(
      button('Download .pal', 'formula', 'Save this definition as a Lisp file', () => {
        const text = env.text(name)
        if (!text) return
        const link = el('a')
        link.href = URL.createObjectURL(new Blob([text + '\n'], { type: 'text/plain' }))
        link.download = word + '.pal'
        link.click()
        setTimeout(() => URL.revokeObjectURL(link.href), 1000)
      }),
    )
  panel.append(error, footer)
  let version = -1,
    windowStart = -1
  function tick() {
    for (const update of actions) update()
    const bars = scope?.signals.bars ?? 0
    const start = Math.floor(bars / 8) * 8
    const now = scope ?? { signals: {}, lookup: env.form }
    let call = defaults ? group.block : env.form(name)
    if (!defaults)
      for (const i of group.path.split('/').slice(1)) call = call && isList(call) ? call[Number(i)] : undefined
    if (call === undefined) return
    try {
      if (version !== env.revision || windowStart !== start) {
        const { points, low, high } = wordCurve(call, now, start)
        plot.draw(points)
        time.textContent = 'Bars ' + start + ' – ' + (start + 8)
        range.textContent = showNumber(low) + ' – ' + showNumber(high)
        version = env.revision
        windowStart = start
      }
      output.textContent = showNumber(evalNumber(call, now))
      cursor.hidden = !scope
      cursor.style.left = (bars - start) * 12.5 + '%'
      error.textContent = ''
      plot.node.hidden = scale.hidden = false
    } catch (e) {
      plot.node.hidden = scale.hidden = true
      output.textContent = '—'
      error.textContent = e instanceof Error ? e.message : String(e)
    }
  }
  return { node: panel, tick }
}

export function inherit(text: string, path: string, key: string, language: Language = 1) {
  const source = sourceOf(text, language)
  let block = source.form
  for (const n of path.split('/').slice(1)) {
    if (!isList(block)) return text
    block = block[Number(n)]!
  }
  if (!isList(block)) return text
  const i = block.indexOf(':' + key)
  if (i < 1 || typeof block[i + 1] !== 'number') return text
  const label = source.spans.get(path + '/' + i)!
  const literal = source.spans.get(path + '/' + (i + 1))!
  const gap = text.slice(label.end, literal.start)
  return text.slice(0, label.start).replace(/[ \t]+$/, '') + (gap.includes(';') ? gap : '') + text.slice(literal.end)
}

export function wordEntry(text: string, language: Language = 1) {
  const form = parse(text, { language })
  if (!isList(form) || form[0] !== 'define' || typeof form[1] !== 'string')
    throw new Error('Select a .pal file with one definition.')
  const entry = 'words/' + form[1]
  readDefinition(entry, form)
  return entry
}

export function starterWord(name: string) {
  if (!/^[a-z][a-z0-9_-]*$/.test(name))
    throw new Error('Start with a letter. Use small letters, digits, underscores or hyphens.')
  return (
    '(define ' +
    name +
    '\n  :length (bars 4)\n  :depth (range 0 0.5 0.4 0.01)\n  (- 0.5 (* depth (cos (* 2 pi (/ bars length))))))'
  )
}
