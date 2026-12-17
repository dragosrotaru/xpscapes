/**
 * The imports in the text of a JavaScript module, found with patterns and not with a parser. The bundle of the
 * tool is plain output of the bundler, so each static import starts a line.
 */
export type ImportScan = {
  /** Each module name that a static import, a dynamic import or a `require` gives as a text. */
  names: string[]
  /** Each dynamic import with an expression in place of a text. Only the running program knows its value. */
  computed: string[]
}

const STATIC = /^[ \t]*(?:import|export)\b[^;'"`]*?\bfrom\s*(["'])([^"'\n]*)\1/gm
const BARE = /^[ \t]*import\s*(["'])([^"'\n]*)\1/gm
const DYNAMIC = /(?<![.\w$])import\s*\(\s*(?:(["'`])([^"'`\n]*)\1\s*[,)]|([^)]*)\))/g
const REQUIRE = /(?<![.\w$])require\s*\(\s*(["'`])([^"'`\n]*)\1/g

export function scanImports(code: string): ImportScan {
  const names = new Set<string>()
  const computed: string[] = []
  for (const pattern of [STATIC, BARE, REQUIRE]) for (const match of code.matchAll(pattern)) names.add(match[2]!)
  for (const match of code.matchAll(DYNAMIC)) {
    if (match[2] !== undefined) names.add(match[2])
    else if (match[3]?.trim()) computed.push(match[3].trim())
  }
  return { names: [...names].toSorted(), computed }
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
