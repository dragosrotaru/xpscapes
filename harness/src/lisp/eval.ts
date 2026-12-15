import { expandWord } from './words.ts'
import { CONSTANTS, OPS, SIGNALS } from './ops.ts'
import { isList, isText, LispError, type Ast } from './parse.ts'

/**
 * Evaluates the number forms of the Scape in the browser: each control, and each step of a pattern.
 * The picture does not come here: [[compile.ts]] turns it into code for the graphics card.
 */

export type Scope = {
  /** The numbers from the music, by the names in `SIGNALS`, and `step` in a pattern. */
  signals: Readonly<Record<string, number>>
  /** The form of another entry of the Scape, by its name. */
  lookup: (name: string) => Ast | undefined
}

/** An entry can name an entry that names an entry. More than this many steps is a loop. */
const MAX_DEPTH = 24

export function evalNumber(ast: Ast, scope: Scope, depth = 0): number {
  if (typeof ast === 'number') return ast
  if (depth > MAX_DEPTH) throw new LispError('The entries name each other in a loop.')
  if (typeof ast === 'string') {
    const signal = scope.signals[ast]
    if (typeof signal === 'number') return signal
    const constant = CONSTANTS[ast]
    if (constant !== undefined) return constant
    if (ast in SIGNALS) return 0
    const other = scope.lookup(ast)
    if (other === undefined) throw new LispError(`"${ast}" is not a known word.`)
    // A sample player is a number: the caller gives its value by its name. With no value, it is silent.
    if (isList(other) && other[0] === 'sample') return 0
    return evalNumber(other, scope, depth + 1)
  }
  if (isText(ast)) throw new LispError(`The text "${ast.text}" is not a number.`)
  const [head, ...rest] = ast
  if (typeof head !== 'string') throw new LispError('A list must start with the name of a function.')
  const op = OPS[head]
  if (!op) {
    const expanded = expandWord(ast, scope.lookup)
    if (expanded !== undefined) return evalNumber(expanded, scope, depth + 1)
    throw new LispError(`"${head}" is not a number function.`)
  }
  if (rest.length < op.min || rest.length > op.max) throw new LispError(`"${head}" has the wrong number of arguments.`)
  return op.js(...rest.map((item) => evalNumber(item, scope, depth + 1)))
}

/** `-1` is a step with no sound. */
export const REST = -1

/** A list that starts with `x`, `.` or a number is a row of steps. Any other form is a rule. */
function isRow(ast: readonly Ast[]): boolean {
  const first = ast[0]
  return first === 'x' || first === '.' || typeof first === 'number'
}

/**
 * The value of a pattern at one place: `REST`, or a number (1 for a hit, the scale degree for a note).
 * A pattern is a row of steps, `(x . . . x . . .)` or `(0 . 3 . 5)`: `index` picks the step, and a row that
 * is shorter starts again. Or it is a rule: a number form, evaluated with the numbers of `scope`.
 */
export function patternValue(ast: Ast, index: number, scope: Scope, depth = 0): number {
  if (depth > MAX_DEPTH) throw new LispError('The entries name each other in a loop.')
  if (typeof ast === 'string' && typeof scope.signals[ast] !== 'number' && !(ast in SIGNALS) && !(ast in CONSTANTS)) {
    const other = scope.lookup(ast)
    if (other === undefined) throw new LispError(`"${ast}" is not a known word.`)
    return patternValue(other, index, scope, depth + 1)
  }
  if (isList(ast) && (ast.length === 0 || isRow(ast))) {
    if (ast.length === 0) return REST
    const cell = ast[((index % ast.length) + ast.length) % ast.length]!
    if (cell === '.') return REST
    if (cell === 'x') return 1
    if (typeof cell === 'number') return cell
    throw new LispError('A row of steps holds only "x", "." and numbers.')
  }
  return evalNumber(ast, scope, depth)
}

/**
 * The value of a pattern at one step of the bar. A rule can use the word `step`, and 0 or less is silent
 * for a drum.
 */
export function patternAt(ast: Ast, step: number, scope: Scope): number {
  return patternValue(ast, step, { ...scope, signals: { ...scope.signals, step } })
}
