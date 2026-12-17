import { isList, isText, parse, print, show, showNumber, type Ast } from '@xpscapes/scape-core/lisp/parse'
import type { LiveEnv } from '../live/env.ts'
import { sourceOf } from '@xpscapes/scape-core/scape/forms'
import { button, el } from './ui.ts'

export type Open = (name: string) => void
export type Edit = ReturnType<typeof editEntry>

/** The current source and spans move together. An external edit invalidates old event handlers. */
export function editEntry(env: LiveEnv, name: string, fallback = '') {
  let text = env.text(name)
  let source = sourceOf(text ?? fallback, env.language)
  let structural = false
  const current = () => !structural && env.text(name) === text
  function write(next: string) {
    if (!current()) return
    const trimmed = next.trim()
    source = sourceOf(trimmed, env.language)
    text = trimmed
    env.set(name, trimmed)
  }
  return {
    env,
    name,
    current,
    form: () => source.form,
    replace: (path: string, literal: string) => write(source.replace(path, literal)),
    symbol: (path: string, symbol: string) => {
      write(source.replace(path, symbol))
      structural = true
    },
    number: (path: string, value: number, key?: string) => write(source.change(path, value, key)),
  }
}

export function pick(label: string, words: readonly string[], value: string, set: (next: string) => void) {
  const node = el('select')
  node.setAttribute('aria-label', label)
  for (const word of new Set([...words, value])) {
    const option = el('option', '', word)
    option.value = word
    node.append(option)
  }
  node.value = value
  node.addEventListener('change', () => set(node.value))
  return node
}

export function rowEditor(edit: Edit, row: readonly Ast[], path: string, notes: boolean) {
  const grid = el('div', 'mini-grid')
  row.forEach((cell, i) => {
    const target = path + '/' + i
    const title = (notes ? 'Degree' : 'Step') + ' ' + (i + 1)
    if (notes) {
      const input = el('input')
      input.type = 'number'
      input.step = '1'
      input.placeholder = '·'
      input.value = cell === '.' ? '' : String(cell === 'x' ? 1 : cell)
      input.title = title + ' · Clear for a rest'
      input.setAttribute('aria-label', title)
      input.addEventListener('change', () => {
        if (input.validity.valid) edit.replace(target, input.value === '' ? '.' : showNumber(input.valueAsNumber))
        input.classList.toggle('on', input.value !== '')
      })
      input.classList.toggle('on', cell !== '.')
      grid.append(input)
    } else {
      let on = cell === 'x' || (typeof cell === 'number' && cell > 0)
      const toggle = button(String(i + 1), 'step-key', title, () => {
        on = !on
        edit.replace(target, on ? 'x' : '.')
        paint()
      })
      function paint() {
        toggle.classList.toggle('on', on)
        toggle.setAttribute('aria-pressed', String(on))
      }
      paint()
      grid.append(toggle)
    }
  })
  return grid
}

export function literalRow(value: Ast): value is readonly Ast[] {
  return isList(value) && value.length > 0 && value.every((x) => typeof x === 'number' || x === '.' || x === 'x')
}

/** Retain the tree, including references. Each input rewrites just its own token. */
export function tree(edit: Edit, open: Open | undefined, value: Ast = edit.form(), path = ''): HTMLElement {
  if (isList(value)) {
    const group = el('span', 'expression-list')
    value.forEach((v, i) => {
      if (i === 0 && typeof v === 'string' && open && edit.env.text('words/' + v) !== undefined)
        group.append(button(v, 'formula', 'Open words/' + v, () => open('words/' + v)))
      else group.append(tree(edit, open, v, path + '/' + i))
    })
    if (!value.length) group.textContent = '()'
    return group
  }
  if (typeof value === 'string' && edit.env.text(value) !== undefined && open)
    return button(value, 'formula', 'Open ' + value, () => open(value))
  const title = edit.name + path
  const input = el('input')
  input.title = title
  input.setAttribute('aria-label', title)
  if (typeof value === 'number') {
    input.type = 'number'
    input.step = 'any'
    input.value = String(value)
    input.addEventListener('change', () => {
      if (Number.isFinite(input.valueAsNumber)) edit.number(path, input.valueAsNumber)
      else input.value = String(value)
    })
  } else if (isText(value)) {
    if (/^#[0-9a-f]{6}$/i.test(value.text)) input.type = 'color'
    input.value = value.text
    input.addEventListener('change', () => {
      try {
        edit.replace(path, print({ text: input.value }, edit.env.language))
      } catch {
        input.value = value.text
      }
    })
  } else {
    // Only accept one symbol. A new expression belongs in the code box.
    if (!open || value.startsWith(':')) return el('span', 'word', value)
    input.value = value
    input.size = Math.max(1, value.length)
    input.addEventListener('change', () => {
      try {
        if (parse(input.value, { language: edit.env.language }) === input.value) {
          edit.symbol(path, input.value)
          return
        }
      } catch {
        /* Restore the previous symbol. */
      }
      input.value = show(value)
    })
  }
  return input
}

export function expressionView(env: LiveEnv, open: Open) {
  const node = el('div', 'expression')
  let previous: Edit | undefined
  function refresh(name: string) {
    if (name === previous?.name && previous.current()) return
    node.replaceChildren()
    previous = undefined
    if (env.text(name) === undefined) return
    try {
      previous = editEntry(env, name)
      node.append(tree(previous, open))
    } catch {
      /* The code box displays the reader fault. */
    }
  }
  return { node, refresh }
}
