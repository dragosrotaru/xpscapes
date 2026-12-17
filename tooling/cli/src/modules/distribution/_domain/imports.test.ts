import { describe, expect, it } from 'vitest'
import { SHEBANG, foreignImports, scanImports, withShebang } from './imports.ts'

const code = `import { join } from "node:path";
import * as fs from 'node:fs'
import "side-effect";
import {
  a,
  b
} from "multi-line";
export { c } from "re-export";
const lazy = await import("node:os");
const other = await import('lazy-package', { with: { type: 'json' } });
const late = await import(pathToFileURL(file).href);
const old = require("old-package");
const opt = __require("optional-addon");
const text = "this is no import from 'here'";
obj.import("not-an-import");
`

describe('scanImports', () => {
  it('finds static, dynamic and require imports, and keeps computed imports apart', () => {
    const scan = scanImports(code)
    expect(scan.names).toEqual([
      'lazy-package',
      'multi-line',
      'node:fs',
      'node:os',
      'node:path',
      'old-package',
      'optional-addon',
      're-export',
      'side-effect',
    ])
    expect(scan.computed).toEqual(['pathToFileURL(file'])
    expect(foreignImports(scan)).toEqual([
      'lazy-package',
      'multi-line',
      'old-package',
      'optional-addon',
      're-export',
      'side-effect',
    ])
  })

  it('keeps each require and import with an expression in place of a name apart', () => {
    const scan = scanImports('a = __require(name);\nb = require(other);\nc = await import(`./${x}.js`);\n')
    expect(scan.names).toEqual([])
    expect(scan.computed).toEqual(['name', 'other', '`./${x}.js`'])
  })

  it('finds each CommonJS loader that the bundler or a module makes', () => {
    const loaderCode = `import { createRequire } from "node:module";
var __require = /* @__PURE__ */ createRequire(import.meta.url);
const evil = createRequire(import.meta.url)("evil-pkg");
const named = "createRequire";
`
    const scan = scanImports(loaderCode)
    // The import line and the text "createRequire" count too: the bundle of the tool holds neither.
    expect(scan.loaders).toEqual(['createRequire', '__require', 'createRequire', 'createRequire', 'createRequire'])
    expect(scan.names).toEqual(['node:module'])
  })

  it('finds createRequire under the other name that the bundler gives it, and without a call', () => {
    // The bundler writes this when another module of the bundle has a binding with the name createRequire.
    const renamed = `import { createRequire as createRequire$1 } from "node:module";
var load = (n) => createRequire$1(import.meta.url)(n);
`
    expect(scanImports(renamed).loaders).not.toEqual([])
    const read = `import * as m from "node:module";
var make = m.createRequire;
`
    expect(scanImports(read).loaders).not.toEqual([])
  })

  it('gives nothing foreign for a program with only node: imports', () => {
    const scan = scanImports('import { a } from "node:fs";\nawait import(name);\n')
    expect(foreignImports(scan)).toEqual([])
    expect(scan.computed).toEqual(['name'])
    expect(scan.loaders).toEqual([])
  })
})

describe('withShebang', () => {
  it('gives exactly one first line #!/usr/bin/env node', () => {
    expect(withShebang('let a = 1\n')).toBe(SHEBANG + '\nlet a = 1\n')
    expect(withShebang('#!/usr/bin/env node\n#!/usr/bin/node\nlet a = 1\n')).toBe(SHEBANG + '\nlet a = 1\n')
  })

  it('refuses a program that holds the line again', () => {
    expect(() => withShebang('const line = "#!/usr/bin/env node"\n')).toThrow('more than once')
  })
})
