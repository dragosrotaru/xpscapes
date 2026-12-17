/**
 * The imports in the text of a JavaScript module, found with patterns and not with a parser. The bundle of the
 * tool is plain output of the bundler, so each static import starts a line.
 */
export type ImportScan = {
  /** Each module name that a static import, a dynamic import or a `require` gives as a text. */
  names: string[]
  /** Each dynamic import or `require` with an expression in place of a text. Only the running program knows it. */
  computed: string[]
  /**
   * Each CommonJS loader: each `__require`, the loader that the bundler makes for a `require` in a CommonJS
   * module, and each `createRequire`, with or without a call. The bundler can give `createRequire` another name,
   * such as `createRequire$1`, and a module can read it from `node:module` before the call. A loader can load
   * any file, so its use cannot be checked here.
   */
  loaders: string[]
}

const STATIC = /^[ \t]*(?:import|export)\b[^;'"`]*?\bfrom\s*(["'])([^"'\n]*)\1/gm
const BARE = /^[ \t]*import\s*(["'])([^"'\n]*)\1/gm
// `__require` is the name that the bundler gives to `require` in the CommonJS modules that it bundles.
const REQUIRE = /(?<![.\w$])(?:__)?require\s*\(\s*(?:(["'`])([^"'`\n]*)\1\s*\)|([^)]*)\))/g
const DYNAMIC = /(?<![.\w$])import\s*\(\s*(?:(["'`])([^"'`\n]*)\1\s*[,)]|([^)]*)\))/g
// The word alone: `createRequire$1(` and `m.createRequire` hold it too. A text that holds it is refused as well.
const LOADER = /(?<![\w$])(?:__require|createRequire)\b/g

export function scanImports(code: string): ImportScan {
  const names = new Set<string>()
  const computed: string[] = []
  for (const pattern of [STATIC, BARE]) for (const match of code.matchAll(pattern)) names.add(match[2]!)
  for (const pattern of [REQUIRE, DYNAMIC]) {
    for (const match of code.matchAll(pattern)) {
      const [, quote, name, expression] = match
      // A template text with a ${...} part is an expression too.
      if (name !== undefined && !(quote === '`' && name.includes('${'))) names.add(name)
      else if (name !== undefined) computed.push('`' + name + '`')
      else if (expression?.trim()) computed.push(expression.trim())
    }
  }
  const loaders = [...code.matchAll(LOADER)].map((match) => match[0])
  return { names: [...names].toSorted(), computed, loaders }
}

/** The names that are not a built-in module of Node. A program with one of them needs another file. */
export function foreignImports(scan: ImportScan): string[] {
  return scan.names.filter((name) => !name.startsWith('node:'))
}

export const SHEBANG = '#!/usr/bin/env node'

/** The text with exactly one first line `#!/usr/bin/env node`. */
export function withShebang(code: string): string {
  const body = code.replace(/^(?:#![^\n]*\n)+/, '')
  const out = SHEBANG + '\n' + body
  if (out.split(SHEBANG).length !== 2) throw Error(`The program holds the line ${SHEBANG} more than once.`)
  return out
}
