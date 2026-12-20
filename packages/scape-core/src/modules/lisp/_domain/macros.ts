import { LAYERS, VOICES } from '@xpscapes/plugins'
import { formId } from './ast-canonical.ts'
import { CONSTANTS, OPS, PLACES, SIGNALS } from './ops.ts'
import { isList, isText, LispError, type Ast, type Span, type Text } from './parse.ts'

/**
 * Hygienic bounded AST macros for Pal (`macros/<name>.pal`).
 *
 * A macro transforms syntax before evaluation or compilation:
 * `(macro (<name> <pattern...>) <template>)`
 *
 * Hygiene is deterministic with zero randomness: every macro invocation receives
 * a pre-order `stepId` (`1, 2, ...`, reset per root entry), and template-introduced
 * `(let ((v expr) ...) body)` bindings rename to `<v>$m<stepId>` (with `_2`, `_3`
 * only if the same template re-binds `v` in a nested `let`). Caller arguments carry
 * the caller's lexical environment and are never captured by template bindings.
 */

export const MAX_MACRO_DEPTH = 32
export const MAX_MACRO_STEPS = 2_048
export const MAX_EXPANDED_NODES = 4_096
export const MAX_AST_DEPTH = 256
export const MAX_PATTERN_VARS = 32
export const MAX_TEMPLATE_NODES = 512

export type MacroErrorCode =
  | 'MACRO_FORM'
  | 'MACRO_SHADOW'
  | 'MACRO_CYCLE'
  | 'MACRO_DEPTH'
  | 'MACRO_STEPS'
  | 'MACRO_NODES'
  | 'MACRO_AST_DEPTH'
  | 'MACRO_MATCH'
  | 'MACRO_GUARD'

/** Structured macro fault with a machine-readable `code`. */
export class MacroError extends LispError {
  readonly code: MacroErrorCode
  readonly macro?: string
  constructor(code: MacroErrorCode, message: string, macro?: string) {
    super(message)
    this.name = 'MacroError'
    this.code = code
    if (macro !== undefined) this.macro = macro
  }
}

export type MacroGuard = 'number' | 'symbol' | 'text' | 'list'

const VALID_GUARDS = new Set<MacroGuard>(['number', 'symbol', 'text', 'list'])
const IDENTIFIER = /^[a-z][a-z0-9_-]*$/
const SINGLE_VAR = /^\?([a-z][a-z0-9_-]*)(?::([a-z]+))?$/
const REST_VAR = /^\?\.\.\.([a-z][a-z0-9_-]*)(?::([a-z]+))?$/

/** Reserved form heads that a macro name may never shadow. */
export const RESERVED_MACRO_FORMS: ReadonlySet<string> = new Set([
  'scape',
  'define',
  'macro',
  'let',
  'song',
  'band',
  'voice',
  'control',
  'picture',
  'palette',
  'dmx',
  'midi',
  'sample',
  'synth',
  'osc',
  'env',
  'grain',
  'filter',
  'chorus',
  'tremolo',
  'drive',
  'pan',
  'range',
  'step',
  'part',
  'partbar',
  'songbar',
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
])

export function isReservedMacroName(name: string): boolean {
  return (
    name in OPS ||
    name in SIGNALS ||
    name in PLACES ||
    name in CONSTANTS ||
    name in LAYERS ||
    name in VOICES ||
    RESERVED_MACRO_FORMS.has(name)
  )
}

export type PatternNode =
  | { readonly kind: 'literal'; readonly value: number | string | Text }
  | { readonly kind: 'var'; readonly name: string; readonly guard?: MacroGuard }
  | { readonly kind: 'rest'; readonly name: string; readonly guard?: MacroGuard }
  | { readonly kind: 'list'; readonly items: readonly PatternNode[] }

export type MacroDef = {
  readonly name: string
  readonly entry: string
  readonly pattern: readonly PatternNode[]
  readonly vars: readonly string[]
  readonly restVars: readonly string[]
  readonly template: Ast
  readonly templateNodes: number
}

export type MacroLookup = (name: string) => Ast | undefined

export type ParseMacroOptions = {
  /** Entry path such as `"macros/pulse-rings"`. When set, `<name>` must match the file stem. */
  entry?: string
  /** Optional Scape entry lookup used to reject shadowing `words/<name>`. */
  lookup?: MacroLookup
}

function parseGuard(raw: string | undefined, token: string, macroName: string): MacroGuard | undefined {
  if (raw === undefined) return undefined
  if (!VALID_GUARDS.has(raw as MacroGuard)) {
    throw new MacroError(
      'MACRO_FORM',
      `Unknown pattern guard "${raw}" in "${token}". Use number, symbol, text, or list.`,
      macroName,
    )
  }
  return raw as MacroGuard
}

function parsePatternList(
  items: readonly Ast[],
  vars: Set<string>,
  restVars: Set<string>,
  macroName: string,
  depth: number,
): PatternNode[] {
  if (depth >= MAX_AST_DEPTH) {
    throw new MacroError('MACRO_AST_DEPTH', 'Macro pattern is nested too deeply.', macroName)
  }
  const out: PatternNode[] = []
  let seenRest = false
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    if (seenRest) {
      throw new MacroError(
        'MACRO_FORM',
        'Variadic pattern variable "...xs" must be the last element of its list pattern.',
        macroName,
      )
    }
    if (isList(item)) {
      out.push({ kind: 'list', items: parsePatternList(item, vars, restVars, macroName, depth + 1) })
      continue
    }
    if (typeof item === 'string' && item.startsWith('?')) {
      const restMatch = REST_VAR.exec(item)
      if (restMatch) {
        if (i !== items.length - 1) {
          throw new MacroError(
            'MACRO_FORM',
            `Variadic pattern variable "${item}" must be the last element of its list pattern.`,
            macroName,
          )
        }
        const varName = restMatch[1]!
        const guard = parseGuard(restMatch[2], item, macroName)
        if (vars.has(varName) || restVars.has(varName)) {
          throw new MacroError('MACRO_FORM', `Duplicate pattern variable "?${varName}".`, macroName)
        }
        restVars.add(varName)
        if (vars.size + restVars.size > MAX_PATTERN_VARS) {
          throw new MacroError(
            'MACRO_FORM',
            `Macro "${macroName}" exceeds ${MAX_PATTERN_VARS} pattern variables.`,
            macroName,
          )
        }
        seenRest = true
        out.push(guard ? { kind: 'rest', name: varName, guard } : { kind: 'rest', name: varName })
        continue
      }
      const singleMatch = SINGLE_VAR.exec(item)
      if (singleMatch) {
        const varName = singleMatch[1]!
        const guard = parseGuard(singleMatch[2], item, macroName)
        if (vars.has(varName) || restVars.has(varName)) {
          throw new MacroError('MACRO_FORM', `Duplicate pattern variable "?${varName}".`, macroName)
        }
        vars.add(varName)
        if (vars.size + restVars.size > MAX_PATTERN_VARS) {
          throw new MacroError(
            'MACRO_FORM',
            `Macro "${macroName}" exceeds ${MAX_PATTERN_VARS} pattern variables.`,
            macroName,
          )
        }
        out.push(guard ? { kind: 'var', name: varName, guard } : { kind: 'var', name: varName })
        continue
      }
      throw new MacroError(
        'MACRO_FORM',
        `Invalid pattern variable "${item}". Use ?name, ?name:guard, or ?...name.`,
        macroName,
      )
    }
    out.push({ kind: 'literal', value: item })
  }
  return out
}

function validateTemplate(
  ast: Ast,
  vars: ReadonlySet<string>,
  restVars: ReadonlySet<string>,
  macroName: string,
): number {
  let count = 0
  function visit(node: Ast, insideList: boolean, depth: number): void {
    if (++count > MAX_TEMPLATE_NODES) {
      throw new MacroError(
        'MACRO_FORM',
        `Macro "${macroName}" template exceeds ${MAX_TEMPLATE_NODES} AST nodes.`,
        macroName,
      )
    }
    if (depth >= MAX_AST_DEPTH) {
      throw new MacroError('MACRO_AST_DEPTH', `Macro "${macroName}" template is nested too deeply.`, macroName)
    }
    if (typeof node === 'string' && node.startsWith('?')) {
      const restMatch = REST_VAR.exec(node)
      if (restMatch && restMatch[2] === undefined) {
        const name = restMatch[1]!
        if (!restVars.has(name)) {
          throw new MacroError('MACRO_FORM', `Unknown variadic pattern variable "${node}" in template.`, macroName)
        }
        if (!insideList) {
          throw new MacroError(
            'MACRO_FORM',
            `Variadic splice "${node}" must appear inside a list in template.`,
            macroName,
          )
        }
        return
      }
      const singleMatch = SINGLE_VAR.exec(node)
      if (singleMatch && singleMatch[2] === undefined) {
        const name = singleMatch[1]!
        if (!vars.has(name)) {
          throw new MacroError('MACRO_FORM', `Unknown pattern variable "${node}" in template.`, macroName)
        }
        return
      }
      throw new MacroError('MACRO_FORM', `Invalid pattern reference "${node}" in template.`, macroName)
    }
    if (!isList(node)) return
    if (node[0] === 'let') {
      if (node.length !== 3 || !isList(node[1]!)) {
        throw new MacroError('MACRO_FORM', 'Expected (let ((name expr) ...) body) in macro template.', macroName)
      }
      count += 2 // 'let' symbol + bindings list
      if (count > MAX_TEMPLATE_NODES) {
        throw new MacroError(
          'MACRO_FORM',
          `Macro "${macroName}" template exceeds ${MAX_TEMPLATE_NODES} AST nodes.`,
          macroName,
        )
      }
      const seenLocals = new Set<string>()
      for (const pair of node[1]!) {
        if (++count > MAX_TEMPLATE_NODES) {
          throw new MacroError(
            'MACRO_FORM',
            `Macro "${macroName}" template exceeds ${MAX_TEMPLATE_NODES} AST nodes.`,
            macroName,
          )
        }
        if (!isList(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || !IDENTIFIER.test(pair[0])) {
          throw new MacroError(
            'MACRO_FORM',
            'Each (let ...) binding must be (name expr) with a lowercase identifier name.',
            macroName,
          )
        }
        if (seenLocals.has(pair[0])) {
          throw new MacroError('MACRO_FORM', `Duplicate local "${pair[0]}" in (let ...) binding list.`, macroName)
        }
        seenLocals.add(pair[0])
        if (++count > MAX_TEMPLATE_NODES) {
          throw new MacroError(
            'MACRO_FORM',
            `Macro "${macroName}" template exceeds ${MAX_TEMPLATE_NODES} AST nodes.`,
            macroName,
          )
        }
        visit(pair[1]!, false, depth + 3)
      }
      visit(node[2]!, false, depth + 1)
      return
    }
    for (const child of node) visit(child, true, depth + 1)
  }
  visit(ast, false, 0)
  return count
}

const parsedDefs = new WeakMap<readonly Ast[], MacroDef>()

/** Parses and validates `(macro (<name> <pattern...>) <template>)`. */
export function parseMacroDef(form: Ast, options: ParseMacroOptions = {}): MacroDef {
  if (!isList(form) || form.length !== 3 || form[0] !== 'macro') {
    throw new MacroError('MACRO_FORM', 'Expected (macro (<name> <pattern...>) <template>).')
  }
  const headList = form[1]!
  if (!isList(headList) || headList.length === 0 || typeof headList[0] !== 'string') {
    throw new MacroError('MACRO_FORM', 'Expected a non-empty macro signature (<name> <pattern...>).')
  }
  const name = headList[0]
  if (isReservedMacroName(name)) {
    throw new MacroError('MACRO_SHADOW', `Macro "${name}" cannot shadow a built-in form or name.`, name)
  }
  if (!IDENTIFIER.test(name)) {
    throw new MacroError(
      'MACRO_FORM',
      `Invalid macro name "${name}". Use lowercase letters, digits, hyphens, or underscores.`,
      name,
    )
  }
  const entry = options.entry ?? 'macros/' + name
  if (options.entry !== undefined && (!options.entry.startsWith('macros/') || options.entry.slice(7) !== name)) {
    throw new MacroError('MACRO_FORM', `Macro name "${name}" must match its entry name "${options.entry}".`, name)
  }
  if (options.lookup?.('words/' + name) !== undefined) {
    throw new MacroError('MACRO_SHADOW', `Macro "${name}" cannot shadow existing word "words/${name}".`, name)
  }

  const cached = parsedDefs.get(form)
  if (cached && cached.entry === entry) return cached

  const vars = new Set<string>()
  const restVars = new Set<string>()
  const pattern = parsePatternList(headList.slice(1), vars, restVars, name, 1)
  const template = form[2]!
  const templateNodes = validateTemplate(template, vars, restVars, name)

  const def: MacroDef = {
    name,
    entry,
    pattern,
    vars: [...vars],
    restVars: [...restVars],
    template,
    templateNodes,
  }
  parsedDefs.set(form, def)
  return def
}

export type NodeOriginRole = 'direct' | 'argument' | 'template'

/** Source-span provenance for one node in an expanded AST. */
export type NodeOrigin = {
  readonly entry: string
  readonly sourcePath: string
  readonly span?: Span
  readonly role: NodeOriginRole
  readonly via: readonly string[]
}

/** Side-table mapping expanded slash-paths (`""`, `"/1"`, `"/1/2"`) to source origins. */
export type ProvenanceMap = Map<string, NodeOrigin>

export type ExpandMacroOptions = {
  /** Entry lookup returning AST for `"macros/<name>"` and optionally `"words/<name>"`. */
  lookup: MacroLookup
  /** Logical entry name of the root source (default: `""`). */
  entry?: string
  /** Optional UTF-16 source spans of the root entry (from `parse(source, { spans })`). */
  spans?: ReadonlyMap<string, Span>
  /** Optional source spans for macro entries (`"macros/<name>"`). */
  macroSpans?: (entry: string) => ReadonlyMap<string, Span> | undefined
  /** Deterministically beta-reduce hygienic `(let ...)` forms after macro expansion. */
  reduceLet?: boolean
}

export type ExpandMacroResult = {
  readonly ast: Ast
  readonly provenance: ProvenanceMap
  readonly steps: number
  readonly nodes: number
  readonly macrosUsed: readonly string[]
}

type ConcreteTree =
  | {
      readonly kind: 'atom'
      readonly value: number | string | Text
      readonly origin: NodeOrigin
      readonly active: ReadonlySet<string>
    }
  | {
      readonly kind: 'list'
      readonly items: readonly Tree[]
      readonly origin: NodeOrigin
      readonly active: ReadonlySet<string>
    }

/**
 * Lazy O(1) wrapper around a caller argument spliced into a macro template.
 * Preserves exact outer-to-inner `via` and `'argument'` provenance without
 * deep-cloning arguments before the node budget runs.
 */
type Tree = ConcreteTree | { readonly kind: 'splice'; readonly node: Tree; readonly macro: string }

const EMPTY_ACTIVE: ReadonlySet<string> = new Set()

function collectSymbols(ast: Ast, into: Set<string>, skipPatternVars: boolean, depth = 0): void {
  if (depth >= MAX_AST_DEPTH) return
  if (typeof ast === 'string') {
    if (!ast.startsWith(':') && (!skipPatternVars || !ast.startsWith('?'))) {
      into.add(ast)
    }
    return
  }
  if (!isList(ast)) return
  for (const child of ast) collectSymbols(child, into, skipPatternVars, depth + 1)
}

function astToTree(
  ast: Ast,
  entry: string,
  spans: ReadonlyMap<string, Span> | undefined,
  path: string,
  depth = 0,
): ConcreteTree {
  if (depth >= MAX_AST_DEPTH) {
    throw new MacroError('MACRO_AST_DEPTH', `AST exceeded maximum depth ${MAX_AST_DEPTH}.`)
  }
  const span = spans?.get(path)
  const origin: NodeOrigin = span
    ? { entry, sourcePath: path, span, role: 'direct', via: [] }
    : { entry, sourcePath: path, role: 'direct', via: [] }
  if (!isList(ast)) return { kind: 'atom', value: ast, origin, active: EMPTY_ACTIVE }
  return {
    kind: 'list',
    items: ast.map((child, i) => astToTree(child, entry, spans, path + '/' + i, depth + 1)),
    origin,
    active: EMPTY_ACTIVE,
  }
}

function wrapSplice(node: Tree, macros: readonly string[]): Tree {
  let out = node
  for (const macro of macros) out = { kind: 'splice', node: out, macro }
  return out
}

function unwrapSplice(tree: Tree): { concrete: ConcreteTree; macros: string[] } {
  const reversed: string[] = []
  let cur = tree
  while (cur.kind === 'splice') {
    reversed.push(cur.macro)
    cur = cur.node
  }
  reversed.reverse()
  return { concrete: cur, macros: reversed }
}

function checkGuard(node: ConcreteTree, guard: MacroGuard, macroName: string, varName: string): void {
  const ok =
    guard === 'number'
      ? node.kind === 'atom' && typeof node.value === 'number'
      : guard === 'symbol'
        ? node.kind === 'atom' && typeof node.value === 'string' && !node.value.startsWith(':')
        : guard === 'text'
          ? node.kind === 'atom' && isText(node.value)
          : node.kind === 'list'
  if (!ok) {
    throw new MacroError(
      'MACRO_GUARD',
      `Argument for "?${varName}:${guard}" in macro "${macroName}" did not match guard "${guard}".`,
      macroName,
    )
  }
}

function literalsEqual(expected: number | string | Text, actual: ConcreteTree): boolean {
  if (actual.kind !== 'atom') return false
  if (isText(expected)) return isText(actual.value) && actual.value.text === expected.text
  return actual.value === expected
}

type Bindings = {
  singles: Map<string, Tree>
  rests: Map<string, readonly Tree[]>
}

function matchPattern(
  pattern: readonly PatternNode[],
  args: readonly Tree[],
  bindings: Bindings,
  macroName: string,
): void {
  const hasRest = pattern.length > 0 && pattern[pattern.length - 1]!.kind === 'rest'
  const fixedLen = hasRest ? pattern.length - 1 : pattern.length
  if (hasRest ? args.length < fixedLen : args.length !== fixedLen) {
    throw new MacroError(
      'MACRO_MATCH',
      `Macro "${macroName}" expected ${hasRest ? 'at least ' : ''}${fixedLen} argument(s), got ${args.length}.`,
      macroName,
    )
  }
  for (let i = 0; i < fixedLen; i++) {
    const pat = pattern[i]!
    const arg = args[i]!
    const { concrete, macros } = unwrapSplice(arg)
    switch (pat.kind) {
      case 'literal':
        if (!literalsEqual(pat.value, concrete)) {
          throw new MacroError(
            'MACRO_MATCH',
            `Macro "${macroName}" argument ${i + 1} did not match pattern.`,
            macroName,
          )
        }
        break
      case 'var':
        if (pat.guard) checkGuard(concrete, pat.guard, macroName, pat.name)
        bindings.singles.set(pat.name, arg)
        break
      case 'list':
        if (concrete.kind !== 'list') {
          throw new MacroError('MACRO_MATCH', `Macro "${macroName}" expected a list at argument ${i + 1}.`, macroName)
        }
        matchPattern(
          pat.items,
          macros.length ? concrete.items.map((child) => wrapSplice(child, macros)) : concrete.items,
          bindings,
          macroName,
        )
        break
      case 'rest':
        break
    }
  }
  if (hasRest) {
    const restPat = pattern[fixedLen]!
    if (restPat.kind === 'rest') {
      const tail = args.slice(fixedLen)
      if (restPat.guard) {
        for (const item of tail) checkGuard(unwrapSplice(item).concrete, restPat.guard, macroName, restPat.name)
      }
      bindings.rests.set(restPat.name, tail)
    }
  }
}

/** Appends outer-to-inner macro provenance and marks caller-origin nodes as `'argument'`. */
function markOrigin(origin: NodeOrigin, extraVia: readonly string[], asArgument: boolean): NodeOrigin {
  if (extraVia.length === 0 && !asArgument) return origin
  const role: NodeOriginRole = asArgument && origin.role === 'direct' ? 'argument' : origin.role
  const via = extraVia.length ? [...origin.via, ...extraVia] : origin.via
  return origin.span
    ? { entry: origin.entry, sourcePath: origin.sourcePath, span: origin.span, role, via }
    : { entry: origin.entry, sourcePath: origin.sourcePath, role, via }
}

const MAX_INSTANTIATED_NODES = MAX_EXPANDED_NODES * 8

function instantiateTemplate(
  def: MacroDef,
  bindings: Bindings,
  stepId: number,
  templateActive: ReadonlySet<string>,
  via: readonly string[],
  macroSpans: ReadonlyMap<string, Span> | undefined,
  avoid: Set<string>,
  work: { instantiated: number },
): Tree {
  const localCounts = new Map<string, number>()
  let stepNodes = 0

  function countInstantiated(): void {
    if (++stepNodes > MAX_EXPANDED_NODES || ++work.instantiated > MAX_INSTANTIATED_NODES) {
      throw new MacroError('MACRO_NODES', `Macro expansion exceeded ${MAX_EXPANDED_NODES} AST nodes.`, def.name)
    }
  }

  function nextHygienicName(local: string): string {
    let count = (localCounts.get(local) ?? 0) + 1
    let candidate = count === 1 ? `${local}$m${stepId}` : `${local}$m${stepId}_${count}`
    while (avoid.has(candidate)) {
      count++
      candidate = `${local}$m${stepId}_${count}`
    }
    localCounts.set(local, count)
    avoid.add(candidate)
    return candidate
  }

  function templateOrigin(path: string): NodeOrigin {
    const span = macroSpans?.get(path)
    return span
      ? { entry: def.entry, sourcePath: path, span, role: 'template', via }
      : { entry: def.entry, sourcePath: path, role: 'template', via }
  }

  function build(node: Ast, path: string, renames: ReadonlyMap<string, string>): Tree {
    countInstantiated()
    if (typeof node === 'string') {
      if (node.startsWith('?')) {
        const match = SINGLE_VAR.exec(node)
        if (match) {
          return { kind: 'splice', node: bindings.singles.get(match[1]!)!, macro: def.name }
        }
      }
      const renamed = !node.startsWith(':') ? renames.get(node) : undefined
      return {
        kind: 'atom',
        value: renamed ?? node,
        origin: templateOrigin(path),
        active: templateActive,
      }
    }
    if (!isList(node)) {
      return { kind: 'atom', value: node, origin: templateOrigin(path), active: templateActive }
    }
    if (node[0] === 'let' && node.length === 3 && isList(node[1]!)) {
      countInstantiated()
      const letHead: ConcreteTree = {
        kind: 'atom',
        value: 'let',
        origin: templateOrigin(path + '/0'),
        active: templateActive,
      }
      const nextRenames = new Map(renames)
      const pairTrees: ConcreteTree[] = []
      const rawBindings = node[1]!
      for (let i = 0; i < rawBindings.length; i++) {
        countInstantiated()
        const pair = rawBindings[i] as readonly Ast[]
        const varName = pair[0] as string
        const exprNode = pair[1]!
        // Evaluate binding RHS in outer `renames` (parallel `let`).
        const exprTree = build(exprNode, `${path}/1/${i}/1`, renames)
        const fresh = nextHygienicName(varName)
        nextRenames.set(varName, fresh)
        const varTree: ConcreteTree = {
          kind: 'atom',
          value: fresh,
          origin: templateOrigin(`${path}/1/${i}/0`),
          active: templateActive,
        }
        pairTrees.push({
          kind: 'list',
          items: [varTree, exprTree],
          origin: templateOrigin(`${path}/1/${i}`),
          active: templateActive,
        })
      }
      const bindingsList: ConcreteTree = {
        kind: 'list',
        items: pairTrees,
        origin: templateOrigin(path + '/1'),
        active: templateActive,
      }
      const bodyTree = build(node[2]!, path + '/2', nextRenames)
      return {
        kind: 'list',
        items: [letHead, bindingsList, bodyTree],
        origin: templateOrigin(path),
        active: templateActive,
      }
    }
    const items: Tree[] = []
    for (let i = 0; i < node.length; i++) {
      const child = node[i]!
      if (typeof child === 'string' && child.startsWith('?...')) {
        const restMatch = REST_VAR.exec(child)
        if (restMatch) {
          for (const elem of bindings.rests.get(restMatch[1]!)!) {
            countInstantiated()
            items.push({ kind: 'splice', node: elem, macro: def.name })
          }
          continue
        }
      }
      items.push(build(child, path + '/' + i, renames))
    }
    return { kind: 'list', items, origin: templateOrigin(path), active: templateActive }
  }

  // Template sits at '/2' inside `(macro (<name> ...) <template>)`.
  return build(def.template, '/2', new Map())
}

type FinalTree =
  | { readonly kind: 'atom'; readonly value: number | string | Text; readonly origin: NodeOrigin }
  | { readonly kind: 'list'; readonly items: readonly FinalTree[]; readonly origin: NodeOrigin }

function reduceLetTree(root: FinalTree): { tree: FinalTree; nodes: number } {
  let nodes = 0

  function countNode(depth: number): void {
    if (++nodes > MAX_EXPANDED_NODES) {
      throw new MacroError('MACRO_NODES', `Expanded AST exceeded ${MAX_EXPANDED_NODES} nodes during let reduction.`)
    }
    if (depth >= MAX_AST_DEPTH) {
      throw new MacroError('MACRO_AST_DEPTH', `Expanded AST exceeded depth ${MAX_AST_DEPTH} during let reduction.`)
    }
  }

  function cloneWithBudget(tree: FinalTree, depth: number): FinalTree {
    countNode(depth)
    if (tree.kind === 'atom') return tree
    return {
      kind: 'list',
      items: tree.items.map((child) => cloneWithBudget(child, depth + 1)),
      origin: tree.origin,
    }
  }

  function subst(tree: FinalTree, env: ReadonlyMap<string, FinalTree>, depth: number): FinalTree {
    if (depth >= MAX_AST_DEPTH) {
      throw new MacroError('MACRO_AST_DEPTH', `Expanded AST exceeded depth ${MAX_AST_DEPTH} during let reduction.`)
    }
    if (tree.kind === 'atom') {
      if (typeof tree.value === 'string' && !tree.value.startsWith(':') && env.has(tree.value)) {
        return cloneWithBudget(env.get(tree.value)!, depth)
      }
      countNode(depth)
      return tree
    }
    if (
      tree.items[0]?.kind === 'atom' &&
      tree.items[0].value === 'let' &&
      tree.items.length === 3 &&
      tree.items[1]?.kind === 'list'
    ) {
      const nextEnv = new Map(env)
      const seen = new Set<string>()
      for (const pair of tree.items[1].items) {
        if (
          pair.kind !== 'list' ||
          pair.items.length !== 2 ||
          pair.items[0]?.kind !== 'atom' ||
          typeof pair.items[0].value !== 'string' ||
          pair.items[0].value.startsWith(':')
        ) {
          throw new MacroError('MACRO_FORM', 'Malformed (let ...) binding during reduction.')
        }
        const varName = pair.items[0].value
        if (seen.has(varName)) {
          throw new MacroError('MACRO_FORM', `Duplicate local "${varName}" in (let ...).`)
        }
        seen.add(varName)
        // Evaluate each RHS in the enclosing `env` (parallel lexical `let`).
        nextEnv.set(varName, subst(pair.items[1]!, env, depth + 1))
      }
      return subst(tree.items[2]!, nextEnv, depth + 1)
    }
    countNode(depth)
    return {
      kind: 'list',
      items: tree.items.map((child) => subst(child, env, depth + 1)),
      origin: tree.origin,
    }
  }

  const reduced = subst(root, new Map(), 0)
  return { tree: reduced, nodes }
}

function concreteToFinal(tree: ConcreteTree): FinalTree {
  if (tree.kind === 'atom') return { kind: 'atom', value: tree.value, origin: tree.origin }
  return {
    kind: 'list',
    items: tree.items.map((child) => concreteToFinal(unwrapSplice(child).concrete)),
    origin: tree.origin,
  }
}

function finalToAst(tree: FinalTree, provenance: ProvenanceMap, path: string): Ast {
  provenance.set(path, tree.origin)
  if (tree.kind === 'atom') return tree.value
  return tree.items.map((child, i) => finalToAst(child, provenance, path + '/' + i))
}

/**
 * Deterministically beta-reduces `(let ((v expr) ...) body)` forms in an AST
 * while enforcing `MAX_EXPANDED_NODES` and `MAX_AST_DEPTH`.
 */
export function reduceLet(ast: Ast): Ast {
  const tree = concreteToFinal(astToTree(ast, '', undefined, ''))
  const { tree: reduced } = reduceLetTree(tree)
  return finalToAst(reduced, new Map(), '')
}

/**
 * Expands all Pal macro invocations in `ast` under strict recursion, step,
 * node-count, and AST-depth budgets, returning the expanded `Ast` and a
 * side-table `ProvenanceMap` linking every expanded slash-path back to its
 * source span.
 */
export function expandMacros(ast: Ast, options: ExpandMacroOptions): ExpandMacroResult {
  const entry = options.entry ?? ''
  const rootTree = astToTree(ast, entry, options.spans, '')

  // Song, journey, and macro definition entries hold data/definitions, never macro calls.
  if (entry === 'song' || entry === 'journey' || entry.startsWith('macros/')) {
    const provenance: ProvenanceMap = new Map()
    let nodes = 0
    const count = (t: ConcreteTree, depth: number): void => {
      if (++nodes > MAX_EXPANDED_NODES) {
        throw new MacroError('MACRO_NODES', `Expanded AST exceeded ${MAX_EXPANDED_NODES} nodes.`)
      }
      if (depth >= MAX_AST_DEPTH) {
        throw new MacroError('MACRO_AST_DEPTH', `AST exceeded maximum depth ${MAX_AST_DEPTH}.`)
      }
      if (t.kind === 'list') for (const c of t.items) count(unwrapSplice(c).concrete, depth + 1)
    }
    count(rootTree, 0)
    const out = finalToAst(concreteToFinal(rootTree), provenance, '')
    return { ast: out, provenance, steps: 0, nodes, macrosUsed: [] }
  }

  const defCache = new Map<string, MacroDef | null>()

  function lookupMacro(name: string): MacroDef | undefined {
    if (!IDENTIFIER.test(name) || isReservedMacroName(name)) return undefined
    if (defCache.has(name)) return defCache.get(name) ?? undefined
    const macroEntry = 'macros/' + name
    const raw = options.lookup(macroEntry)
    if (raw === undefined) {
      defCache.set(name, null)
      return undefined
    }
    const def = parseMacroDef(raw, { entry: macroEntry, lookup: options.lookup })
    defCache.set(name, def)
    return def
  }

  function wordBodyOf(name: string): Ast | undefined {
    if (!IDENTIFIER.test(name) || isReservedMacroName(name)) return undefined
    const raw = options.lookup('words/' + name)
    if (!raw || !isList(raw) || raw[0] !== 'define' || raw.length < 3) return undefined
    return raw[raw.length - 1]
  }

  function checkWordMacroCycle(
    wordName: string,
    activeMacros: ReadonlySet<string>,
    activeWords: ReadonlySet<string>,
  ): void {
    const visitedWords = new Set<string>()
    const visitedMacros = new Set<string>()

    function walk(node: Ast, depth: number): void {
      if (depth >= MAX_AST_DEPTH || !isList(node)) return
      const head = node[0]
      if (typeof head === 'string') {
        if (activeMacros.has(head)) {
          throw new MacroError(
            'MACRO_CYCLE',
            `Macro/word cycle detected through "${head}" and "words/${wordName}".`,
            head,
          )
        }
        if (activeWords.has(head)) {
          throw new MacroError('MACRO_CYCLE', `Macro/word cycle detected through "words/${head}".`)
        }
        const m = lookupMacro(head)
        if (m && !visitedMacros.has(head)) {
          visitedMacros.add(head)
          walk(m.template, depth + 1)
        } else if (!visitedWords.has(head)) {
          const wBody = wordBodyOf(head)
          if (wBody !== undefined) {
            visitedWords.add(head)
            walk(wBody, depth + 1)
          }
        }
      }
      for (let i = 1; i < node.length; i++) walk(node[i]!, depth + 1)
    }

    visitedWords.add(wordName)
    const body = wordBodyOf(wordName)
    if (body !== undefined) walk(body, 0)
  }

  const rootWords: ReadonlySet<string> = entry.startsWith('words/')
    ? new Set([entry.slice('words/'.length)])
    : EMPTY_ACTIVE

  class HygieneRetry extends Error {}

  const baseAvoid = new Set<string>()
  collectSymbols(ast, baseAvoid, false)

  let steps = 0
  let macrosUsed = new Set<string>()

  function runAttempt(): FinalTree {
    steps = 0
    let expandedNodes = 0
    const work = { instantiated: 0 }
    macrosUsed = new Set<string>()
    const avoid = new Set(baseAvoid)

    function copyData(tree: Tree, astDepth: number, inheritedVia: readonly string[], asArgument: boolean): FinalTree {
      if (tree.kind === 'splice') {
        return copyData(tree.node, astDepth, [tree.macro, ...inheritedVia], true)
      }
      if (astDepth >= MAX_AST_DEPTH) {
        throw new MacroError('MACRO_AST_DEPTH', `Expanded AST exceeded maximum depth ${MAX_AST_DEPTH}.`)
      }
      if (++expandedNodes > MAX_EXPANDED_NODES) {
        throw new MacroError('MACRO_NODES', `Macro expansion exceeded ${MAX_EXPANDED_NODES} AST nodes.`)
      }
      const origin = markOrigin(tree.origin, inheritedVia, asArgument)
      if (tree.kind === 'atom') return { kind: 'atom', value: tree.value, origin }
      return {
        kind: 'list',
        items: tree.items.map((c) => copyData(c, astDepth + 1, inheritedVia, asArgument)),
        origin,
      }
    }

    function expand(
      tree: Tree,
      macroDepth: number,
      astDepth: number,
      inheritedVia: readonly string[],
      asArgument: boolean,
      enclosingBinders: ReadonlySet<string>,
    ): FinalTree {
      if (tree.kind === 'splice') {
        return expand(tree.node, macroDepth, astDepth, [tree.macro, ...inheritedVia], true, enclosingBinders)
      }
      if (astDepth >= MAX_AST_DEPTH) {
        throw new MacroError('MACRO_AST_DEPTH', `Expanded AST exceeded maximum depth ${MAX_AST_DEPTH}.`)
      }
      if (tree.kind === 'atom') {
        if (++expandedNodes > MAX_EXPANDED_NODES) {
          throw new MacroError('MACRO_NODES', `Macro expansion exceeded ${MAX_EXPANDED_NODES} AST nodes.`)
        }
        return {
          kind: 'atom',
          value: tree.value,
          origin: markOrigin(tree.origin, inheritedVia, asArgument),
        }
      }

      const rawHead = tree.items[0]
      const unwrappedHead = rawHead ? unwrapSplice(rawHead) : undefined
      const head = unwrappedHead?.concrete

      // Preserve `(let ((v expr) ...) body)` binders; expand only binding RHS expressions and body.
      if (head?.kind === 'atom' && head.value === 'let' && tree.items.length === 3) {
        const rawBindings = unwrapSplice(tree.items[1]!).concrete
        if (rawBindings.kind === 'list') {
          if ((expandedNodes += 3) > MAX_EXPANDED_NODES) {
            throw new MacroError('MACRO_NODES', `Macro expansion exceeded ${MAX_EXPANDED_NODES} AST nodes.`)
          }
          const headVia = [...(unwrappedHead?.macros ?? []), ...inheritedVia]
          const nextHead: FinalTree = {
            kind: 'atom',
            value: 'let',
            origin: markOrigin(head.origin, headVia, asArgument || (unwrappedHead?.macros.length ?? 0) > 0),
          }
          const pairs: FinalTree[] = []
          let nextEnclosingBinders: Set<string> | undefined
          for (const rawPair of rawBindings.items) {
            const unwrappedPair = unwrapSplice(rawPair)
            const pair = unwrappedPair.concrete
            if (pair.kind !== 'list' || pair.items.length !== 2) {
              throw new MacroError('MACRO_FORM', 'Each (let ...) binding must be (name expr).')
            }
            const unwrappedVar = unwrapSplice(pair.items[0]!)
            const binder = unwrappedVar.concrete
            if (binder.kind !== 'atom' || typeof binder.value !== 'string' || binder.value.startsWith(':')) {
              throw new MacroError('MACRO_FORM', 'Each (let ...) binding must start with an identifier name.')
            }
            if ((expandedNodes += 2) > MAX_EXPANDED_NODES) {
              throw new MacroError('MACRO_NODES', `Macro expansion exceeded ${MAX_EXPANDED_NODES} AST nodes.`)
            }
            if (binder.origin.role === 'template') {
              nextEnclosingBinders ??= new Set(enclosingBinders)
              nextEnclosingBinders.add(binder.value)
            }
            const pairVia = [...unwrappedPair.macros, ...inheritedVia]
            const varVia = [...unwrappedVar.macros, ...pairVia]
            const rhs = expand(
              pair.items[1]!,
              macroDepth,
              astDepth + 3,
              pairVia,
              asArgument || unwrappedPair.macros.length > 0,
              enclosingBinders,
            )
            pairs.push({
              kind: 'list',
              items: [
                {
                  kind: 'atom',
                  value: binder.value,
                  origin: markOrigin(binder.origin, varVia, asArgument || varVia.length > inheritedVia.length),
                },
                rhs,
              ],
              origin: markOrigin(pair.origin, pairVia, asArgument || unwrappedPair.macros.length > 0),
            })
          }
          const bindingsList: FinalTree = {
            kind: 'list',
            items: pairs,
            origin: markOrigin(rawBindings.origin, inheritedVia, asArgument),
          }
          const body = expand(
            tree.items[2]!,
            macroDepth,
            astDepth + 1,
            inheritedVia,
            asArgument,
            nextEnclosingBinders ?? enclosingBinders,
          )
          return {
            kind: 'list',
            items: [nextHead, bindingsList, body],
            origin: markOrigin(tree.origin, inheritedVia, asArgument),
          }
        }
      }

      // Macro invocation check.
      if (head?.kind === 'atom' && typeof head.value === 'string') {
        const def = lookupMacro(head.value)
        if (def) {
          if (tree.active.has(def.name) || head.active.has(def.name)) {
            throw new MacroError('MACRO_CYCLE', `Macro cycle detected through "${def.name}".`, def.name)
          }
          if (macroDepth >= MAX_MACRO_DEPTH) {
            throw new MacroError(
              'MACRO_DEPTH',
              `Macro expansion exceeded maximum nesting depth ${MAX_MACRO_DEPTH} at "${def.name}".`,
              def.name,
            )
          }
          if (++steps > MAX_MACRO_STEPS) {
            throw new MacroError(
              'MACRO_STEPS',
              `Macro expansion exceeded ${MAX_MACRO_STEPS} steps at "${def.name}".`,
              def.name,
            )
          }
          const stepId = steps
          macrosUsed.add(def.name)

          const templateSymbols = new Set<string>()
          collectSymbols(def.template, templateSymbols, true)
          if (enclosingBinders.size > 0) {
            let collided = false
            for (const sym of templateSymbols) {
              if (enclosingBinders.has(sym)) {
                baseAvoid.add(sym)
                collided = true
              }
            }
            if (collided) throw new HygieneRetry()
          }
          for (const sym of templateSymbols) avoid.add(sym)

          const rawArgs = inheritedVia.length
            ? tree.items.slice(1).map((a) => wrapSplice(a, inheritedVia))
            : tree.items.slice(1)

          const bindings: Bindings = { singles: new Map(), rests: new Map() }
          matchPattern(def.pattern, rawArgs, bindings, def.name)

          const templateActive = new Set(tree.active)
          for (const name of head.active) templateActive.add(name)
          templateActive.add(def.name)

          const callVia = [...tree.origin.via, ...inheritedVia, def.name]
          const instantiated = instantiateTemplate(
            def,
            bindings,
            stepId,
            templateActive,
            callVia,
            options.macroSpans?.(def.entry),
            avoid,
            work,
          )
          return expand(instantiated, macroDepth + 1, astDepth, [], false, enclosingBinders)
        }

        // Cross-recursion check between active macros and `words/*` definitions.
        if ((tree.active.size > 0 || head.active.size > 0) && wordBodyOf(head.value) !== undefined) {
          if (rootWords.has(head.value)) {
            throw new MacroError('MACRO_CYCLE', `Macro/word cycle detected through "words/${head.value}".`)
          }
          const activeMacros = new Set(tree.active)
          for (const name of head.active) activeMacros.add(name)
          checkWordMacroCycle(head.value, activeMacros, rootWords)
        }
      }

      // Regular list: count this list node and expand children.
      if (++expandedNodes > MAX_EXPANDED_NODES) {
        throw new MacroError('MACRO_NODES', `Macro expansion exceeded ${MAX_EXPANDED_NODES} AST nodes.`)
      }
      const nextItems: FinalTree[] = []
      for (let i = 0; i < tree.items.length; i++) {
        const child = tree.items[i]!
        const prev = i > 0 ? unwrapSplice(tree.items[i - 1]!).concrete : undefined
        // `:in (peak)` names song sections, never macro invocations.
        if (prev?.kind === 'atom' && prev.value === ':in') {
          nextItems.push(copyData(child, astDepth + 1, inheritedVia, asArgument))
        } else {
          nextItems.push(expand(child, macroDepth, astDepth + 1, inheritedVia, asArgument, enclosingBinders))
        }
      }
      return {
        kind: 'list',
        items: nextItems,
        origin: markOrigin(tree.origin, inheritedVia, asArgument),
      }
    }

    return expand(rootTree, 0, 0, [], false, EMPTY_ACTIVE)
  }

  let finalTree!: FinalTree
  for (let attempt = 0; attempt < 32; attempt++) {
    try {
      finalTree = runAttempt()
      break
    } catch (err) {
      if (err instanceof HygieneRetry && attempt < 31) continue
      throw err
    }
  }
  if (options.reduceLet) {
    finalTree = reduceLetTree(finalTree).tree
  }

  const provenance: ProvenanceMap = new Map()
  const finalAst = finalToAst(finalTree, provenance, '')
  return {
    ast: finalAst,
    provenance,
    steps,
    nodes: provenance.size,
    macrosUsed: [...macrosUsed].toSorted(),
  }
}

/** Content-addressed `form1:` digest of a macro-expanded AST. */
export async function expandedFormId(ast: Ast, options: ExpandMacroOptions): Promise<string> {
  const { ast: expanded } = expandMacros(ast, options)
  return formId(expanded)
}
