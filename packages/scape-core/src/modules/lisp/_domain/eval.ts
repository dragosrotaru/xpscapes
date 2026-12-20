import { expandMacros } from './macros.ts'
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

/**
 * The most steps for one value. A step is one number, one word or one list of the form. The entries of a
 * Scape are small: a value that needs more steps is a fault, or a file that someone made to stop the player.
 */
export const MAX_STEPS = 100_000

/**
 * A count of steps. One evaluation makes its own budget. A caller can give one budget to many evaluations,
 * as all the values of one frame, so that the work of the group has a limit too.
 */
export type Budget = { steps: number; readonly limit: number }

export function budget(limit = MAX_STEPS): Budget {
  return { steps: 0, limit }
}

/** The value of an entry, and the least depth at which it was found. */
type Kept = { value: number; depth: number }

/** The value of a number form. `depth` and `work` are for a caller that is in the middle of an evaluation. */
export function evalNumber(ast: Ast, scope: Scope, depth = 0, work: Budget = budget()): number {
  // An entry has one value in one evaluation. To keep it makes a form that names an entry many times cheap:
  // without this, twelve entries that each name the next one eight times need 8^12 steps.
  return value(ast, scope, depth, work, new Map())
}

function value(
  ast: Ast,
  scope: Scope,
  depth: number,
  work: Budget,
  known: Map<string, Kept>,
  locals?: ReadonlyMap<string, number>,
): number {
  if (++work.steps > work.limit) throw new LispError('The value needs too many steps. Make the form smaller.')
  if (typeof ast === 'number') return ast
  if (depth > MAX_DEPTH) throw new LispError('The entries name each other in a loop.')
  if (typeof ast === 'string') {
    const local = locals?.get(ast)
    if (local !== undefined) return local
    const signal = Object.hasOwn(scope.signals, ast) ? scope.signals[ast] : undefined
    if (typeof signal === 'number') return signal
    const constant = CONSTANTS[ast]
    if (constant !== undefined) return constant
    if (ast in SIGNALS) return 0
    // A value found at this depth or deeper is also found here. A deeper use computes again, so a chain
    // that is too deep gives the same fault as before.
    const kept = known.get(ast)
    if (kept !== undefined && depth <= kept.depth) return kept.value
    const other = scope.lookup(ast)
    if (other === undefined) throw new LispError(`"${ast}" is not a known word.`)
    // A sample player is a number: the caller gives its value by its name. With no value, it is silent.
    if (isList(other) && other[0] === 'sample') return 0
    // Other Scape entries do not inherit a caller's lexical `let` bindings.
    const result = value(other, scope, depth + 1, work, known)
    known.set(ast, { value: result, depth })
    return result
  }
  if (isText(ast)) throw new LispError(`The text "${ast.text}" is not a number.`)
  const [head, ...rest] = ast
  if (typeof head !== 'string') throw new LispError('A list must start with the name of a function.')
  if (head === 'let') {
    if (rest.length !== 2 || !isList(rest[0]!)) {
      throw new LispError('Expected (let ((name expr) ...) body).')
    }
    const nextLocals = new Map(locals)
    const seen = new Set<string>()
    for (const binding of rest[0]!) {
      if (!isList(binding) || binding.length !== 2 || typeof binding[0] !== 'string' || binding[0].startsWith(':')) {
        throw new LispError('Each (let ...) binding must be (name expr).')
      }
      if (seen.has(binding[0])) throw new LispError(`"${binding[0]}" occurs twice in (let ...).`)
      seen.add(binding[0])
      // Parallel lexical `let`: evaluate every RHS in the enclosing `locals`.
      nextLocals.set(binding[0], value(binding[1]!, scope, depth + 1, work, known, locals))
    }
    return value(rest[1]!, scope, depth + 1, work, known, nextLocals)
  }
  const op = OPS[head]
  if (!op) {
    if (scope.lookup('macros/' + head) !== undefined) {
      const macroExpanded = expandMacros(ast, { lookup: scope.lookup })
      if (macroExpanded.steps > 0) return value(macroExpanded.ast, scope, depth + 1, work, known, locals)
    }
    const expanded = expandWord(ast, scope.lookup)
    if (expanded !== undefined) return value(expanded, scope, depth + 1, work, known, locals)
    throw new LispError(`"${head}" is not a number function.`)
  }
  if (rest.length < op.min || rest.length > op.max) throw new LispError(`"${head}" has the wrong number of arguments.`)
  return op.js(...rest.map((item) => value(item, scope, depth + 1, work, known, locals)))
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
export function patternValue(ast: Ast, index: number, scope: Scope, depth = 0, work: Budget = budget()): number {
  if (depth > MAX_DEPTH) throw new LispError('The entries name each other in a loop.')
  if (typeof ast === 'string' && typeof scope.signals[ast] !== 'number' && !(ast in SIGNALS) && !(ast in CONSTANTS)) {
    const other = scope.lookup(ast)
    if (other === undefined) throw new LispError(`"${ast}" is not a known word.`)
    return patternValue(other, index, scope, depth + 1, work)
  }
  if (isList(ast) && typeof ast[0] === 'string' && scope.lookup('macros/' + ast[0]) !== undefined) {
    const macroExpanded = expandMacros(ast, { lookup: scope.lookup })
    if (macroExpanded.steps > 0) return patternValue(macroExpanded.ast, index, scope, depth + 1, work)
  }
  if (isList(ast) && (ast.length === 0 || isRow(ast))) {
    if (ast.length === 0) return REST
    const cell = ast[((index % ast.length) + ast.length) % ast.length]!
    if (cell === '.') return REST
    if (cell === 'x') return 1
    if (typeof cell === 'number') return cell
    throw new LispError('A row of steps holds only "x", "." and numbers.')
  }
  return evalNumber(ast, scope, depth, work)
}

/**
 * The value of a pattern at one step of the bar. A rule can use the word `step`, and 0 or less is silent
 * for a drum.
 */
export function patternAt(ast: Ast, step: number, scope: Scope): number {
  return patternValue(ast, step, { ...scope, signals: { ...scope.signals, step } })
}
