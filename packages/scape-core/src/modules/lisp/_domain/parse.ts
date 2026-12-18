/**
 * The reader of the Scape language. The syntax is that of Pal: S-expressions.
 * A file holds one form: a number, a word, a text in double quotes, or a list in parentheses.
 * `1e-7` is a number, and a text can hold a quote: `"say \"hi\""`.
 */

/** A number, a word (string), a text, or a list. */
export type Ast = number | string | Text | readonly Ast[]
export type Text = { readonly text: string }

/** The number of the language. `:language` in scape.pal can name it. A Scape that names no language has it. */
export const LANGUAGE = 2
export type Language = typeof LANGUAGE

/** A fault in a file of the Scape. The message is for the person who edits the file. */
export class LispError extends Error {}

export function isText(ast: Ast): ast is Text {
  return typeof ast === 'object' && !Array.isArray(ast)
}

export function isList(ast: Ast): ast is readonly Ast[] {
  return Array.isArray(ast)
}

const NUMBER = /^-?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/
/** The escapes of a text, by the character after the backslash. */
const ESCAPES: Record<string, string> = { '"': '"', '\\': '\\', n: '\n', t: '\t' }

type Token = { value: string | Text; start: number; end: number }

function tokens(source: string): Token[] {
  const out: Token[] = []
  let i = 0
  while (i < source.length) {
    const c = source[i]!
    if (/\s/.test(c)) {
      i += 1
    } else if (c === ';') {
      while (i < source.length && source[i] !== '\n') i += 1
    } else if (c === '(' || c === ')') {
      out.push({ value: c, start: i, end: i + 1 })
      i += 1
    } else if (c === '"') {
      const start = i
      let text = ''
      i += 1
      for (;;) {
        if (i >= source.length) throw new LispError('A text has no closing quote.')
        const d = source[i]!
        if (d === '"') break
        if (d === '\\') {
          const next = source[i + 1]
          const value = next === undefined ? undefined : ESCAPES[next]
          if (value === undefined) {
            throw new LispError(
              `"\\${next ?? ''}" is not known in a text. Write \\" for a quote and \\\\ for a backslash.`,
            )
          }
          text += value
          i += 2
        } else {
          text += d
          i += 1
        }
      }
      i += 1
      out.push({ value: { text }, start, end: i })
    } else {
      let end = i
      while (end < source.length && !/[\s()";]/.test(source[end]!)) end += 1
      out.push({ value: source.slice(i, end), start: i, end })
      i = end
    }
  }
  return out
}

export type Span = { start: number; end: number }
export type ParseOptions = {
  /** Gets the place of each form in the source, by its path: '' for the whole form, '/0' for its first item. */
  spans?: Map<string, Span>
}

/** The deepest nesting of a form. It equals the depth limit of the canonical encoding (256) and stops a stack overflow. */
export const MAX_PARSE_DEPTH = 256

/** Reads the one form of a file. */
export function parse(source: string, options: ParseOptions = {}): Ast {
  const { spans } = options
  const list = tokens(source)
  let at = 0
  const form = (path: string, depth: number): Ast => {
    const first = at
    const value = read(path, depth)
    if (spans) spans.set(path, { start: list[first]!.start, end: list[at - 1]!.end })
    return value
  }
  const read = (path: string, depth: number): Ast => {
    const token = list[at]?.value
    at += 1
    if (token === undefined) throw new LispError('A parenthesis is not closed.')
    if (typeof token !== 'string') return token
    if (token === ')') throw new LispError('There is a ")" with no "(" before it.')
    if (token !== '(') {
      if (!NUMBER.test(token)) return token
      const value = Number(token)
      if (!Number.isFinite(value)) throw new LispError(`The number ${token} is too large.`)
      return value
    }
    if (depth >= MAX_PARSE_DEPTH) throw new LispError('The form is nested too deeply.')
    const items: Ast[] = []
    while (list[at]?.value !== ')') {
      if (at >= list.length) throw new LispError('A parenthesis is not closed.')
      items.push(form(spans ? path + '/' + items.length : '', depth + 1))
    }
    at += 1
    return items
  }
  if (list.length === 0) throw new LispError('The file is empty.')
  const result = form('', 0)
  if (at < list.length) throw new LispError('The file has more than one form. Put them in one list.')
  return result
}

/** Writes a number with no more than 3 decimals and no zeros at the end. */
export function showNumber(value: number): string {
  return String(Math.round(value * 1000) / 1000)
}

/** Writes a form for a person to read. It rounds each number. `print` gives the reader the same form back. */
export function show(ast: Ast): string {
  if (typeof ast === 'number') return showNumber(ast)
  if (typeof ast === 'string') return ast
  if (isText(ast)) return `"${ast.text}"`
  return `(${ast.map(show).join(' ')})`
}

function printNumber(value: number): string {
  if (!Number.isFinite(value)) throw new LispError('A number that is not finite cannot be written.')
  // `String` gives the shortest digits that read back as the same number.
  return Object.is(value, -0) ? '-0' : String(value)
}

function printText(text: string): string {
  return `"${text.replace(/[\\"\n\t]/g, (c) => (c === '\n' ? '\\n' : c === '\t' ? '\\t' : '\\' + c))}"`
}

/**
 * Writes a form so that `parse` gives the same form back, with each number exact.
 * It writes no comments. It refuses a form that the language cannot hold: it never writes a different one.
 */
export function print(ast: Ast): string {
  if (typeof ast === 'number') return printNumber(ast)
  if (isText(ast)) return printText(ast.text)
  if (typeof ast === 'string') {
    // A word that would read back as a number, as a parenthesis or as two words is not a word of this language.
    if (ast === '' || /[\s()";]/.test(ast) || NUMBER.test(ast)) {
      throw new LispError(`"${ast}" cannot be written as a word.`)
    }
    return ast
  }
  return `(${ast.map(print).join(' ')})`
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
