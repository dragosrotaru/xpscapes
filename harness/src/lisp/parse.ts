/**
 * The reader of the Scape language. The syntax is that of Pal: S-expressions.
 * A file holds one form: a number, a word, a text in double quotes, or a list in parentheses.
 */

/** A number, a word (string), a text, or a list. */
export type Ast = number | string | Text | readonly Ast[]
export type Text = { readonly text: string }

/** A fault in a file of the Scape. The message is for the person who edits the file. */
export class LispError extends Error {}

export function isText(ast: Ast): ast is Text {
  return typeof ast === 'object' && !Array.isArray(ast)
}

export function isList(ast: Ast): ast is readonly Ast[] {
  return Array.isArray(ast)
}

const NUMBER = /^-?(\d+\.?\d*|\.\d+)$/

function tokens(source: string, offsets?: number[]): (string | Text)[] {
  const out: (string | Text)[] = []
  let i = 0
  while (i < source.length) {
    const c = source[i]!
    if (!/\s/.test(c) && c !== ';') offsets?.push(i)
    if (/\s/.test(c)) {
      i += 1
    } else if (c === ';') {
      while (i < source.length && source[i] !== '\n') i += 1
    } else if (c === '(' || c === ')') {
      out.push(c)
      i += 1
    } else if (c === '"') {
      const end = source.indexOf('"', i + 1)
      if (end < 0) throw new LispError('A text has no closing quote.')
      out.push({ text: source.slice(i + 1, end) })
      i = end + 1
    } else {
      let end = i
      while (end < source.length && !/[\s()";]/.test(source[end]!)) end += 1
      out.push(source.slice(i, end))
      i = end
    }
  }
  return out
}

/** Reads the one form of a file. */
export type Span = { start: number; end: number }
export function parse(source: string, spans?: Map<string, Span>): Ast {
  const offsets = spans ? ([] as number[]) : undefined
  const list = tokens(source, offsets)
  let at = 0
  const form = (path: string): Ast => {
    const first = at
    const value = read(path)
    if (offsets) {
      const token = list[at - 1]!
      spans!.set(path, {
        start: offsets[first]!,
        end: offsets[at - 1]! + (typeof token === 'string' ? token.length : token.text.length + 2),
      })
    }
    return value
  }
  const read = (path: string): Ast => {
    const token = list[at]
    at += 1
    if (token === undefined) throw new LispError('A parenthesis is not closed.')
    if (typeof token !== 'string') return token
    if (token === ')') throw new LispError('There is a ")" with no "(" before it.')
    if (token !== '(') return NUMBER.test(token) ? Number(token) : token
    const items: Ast[] = []
    while (list[at] !== ')') {
      if (at >= list.length) throw new LispError('A parenthesis is not closed.')
      items.push(form(offsets ? path + '/' + items.length : ''))
    }
    at += 1
    return items
  }
  if (list.length === 0) throw new LispError('The file is empty.')
  const result = form('')
  if (at < list.length) throw new LispError('The file has more than one form. Put them in one list.')
  return result
}

/** Writes a number with no more than 3 decimals and no zeros at the end. */
export function showNumber(value: number): string {
  return String(Math.round(value * 1000) / 1000)
}

export function show(ast: Ast): string {
  if (typeof ast === 'number') return showNumber(ast)
  if (typeof ast === 'string') return ast
  if (isText(ast)) return `"${ast.text}"`
  return `(${ast.map(show).join(' ')})`
}

/** The arguments of a form, in two groups: the plain ones, and the ones with a name, as `:level 0.8`. */
export type Arguments = { plain: Ast[]; named: Map<string, Ast> }

export function splitArguments(items: readonly Ast[]): Arguments {
  const plain: Ast[] = []
  const named = new Map<string, Ast>()
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    if (typeof item === 'string' && item.startsWith(':')) {
      const value = items[i + 1]
      if (value === undefined) throw new LispError(`"${item}" has no value after it.`)
      if (named.has(item.slice(1))) throw new LispError(`"${item}" occurs twice. Keep one value.`)
      named.set(item.slice(1), value)
      i += 1
    } else {
      plain.push(item)
    }
  }
  return { plain, named }
}
