/**
 * Layer 0 canonical `csexp1` bridge for Scape Lisp ASTs (`form1:` content IDs).
 * Lives in `@xpscapes/scape-core` so `@xpscapes/protocol` stays completely independent of Lisp.
 */
import {
  cList,
  cKw,
  cNum,
  cStr,
  cSym,
  domainSha256,
  encodeCanonical,
  type CanonicalValue,
} from '@xpscapes/protocol/canonical'
import { isList, isText, type Ast } from './parse.ts'

/** Convert a parsed Scape Lisp AST into a typed canonical value (`form1:`). */
export function astToCanonical(ast: Ast): CanonicalValue {
  if (typeof ast === 'number') return cNum(ast)
  if (typeof ast === 'string') return ast.startsWith(':') ? cKw(ast.slice(1)) : cSym(ast)
  if (isText(ast)) return cStr(ast.text)
  if (isList(ast)) return cList(ast.map(astToCanonical))
  throw new Error('Unknown Scape AST node.')
}

/** Convert a canonical value back into a Scape Lisp AST. */
export function canonicalToAst(value: CanonicalValue): Ast {
  switch (value.kind) {
    case 'num':
      return value.value
    case 'sym':
      return value.value
    case 'kw':
      return ':' + value.value
    case 'str':
      return { text: value.value }
    case 'list':
      return value.items.map(canonicalToAst)
    default:
      throw new Error(`Canonical kind "${value.kind}" is not valid in a Scape Lisp form.`)
  }
}

export async function formId(ast: Ast): Promise<string> {
  return 'form1:' + (await domainSha256('xpscapes:form1', encodeCanonical(astToCanonical(ast))))
}
