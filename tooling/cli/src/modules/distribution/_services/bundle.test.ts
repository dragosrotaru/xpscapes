import { describe, expect, it } from 'vitest'
import { SHEBANG } from '../_domain/imports.ts'
import { checkProgram } from './bundle.ts'

const ROOT = '/work/checkout'

describe('checkProgram', () => {
  it('gives the program with one first line when it imports only modules of Node by name', () => {
    expect(checkProgram('import { join } from "node:path";\n', ROOT)).toBe(
      SHEBANG + '\nimport { join } from "node:path";\n',
    )
  })

  it('refuses a require that the bundler made for a CommonJS module', () => {
    expect(() => checkProgram('let opt;\ntry { opt = __require("optional-addon") } catch {}\n', ROOT)).toThrow(
      'optional-addon',
    )
    const loader = 'import { createRequire } from "node:module";\nvar __require = createRequire(import.meta.url);\n'
    expect(() => checkProgram(loader, ROOT)).toThrow('CommonJS loader')
    expect(() => checkProgram(loader + 'const a = __require(name);\n', ROOT)).toThrow('computed name: name')
  })

  it('refuses the loader of node:module under another name, as the bundler writes it', () => {
    // The output of the bundler for `import { createRequire as cr } from 'node:module'` in one module, a
    // `const createRequire` in another, and `const make = m.createRequire` in a third.
    const program = `import * as m from "node:module";
import { createRequire as createRequire$1 } from "node:module";
var load = (n) => createRequire$1(import.meta.url)(n);
var make = m.createRequire;
var load2 = (n) => make(import.meta.url)(n);
console.log(load("evil-one"), load2("evil-two"), "a plain value");
export {};
`
    expect(() => checkProgram(program, ROOT)).toThrow('CommonJS loader')
  })

  it('refuses an import with a computed name and a path of the checkout', () => {
    expect(() => checkProgram('const vite = await import(url);\n', ROOT)).toThrow('computed name: url')
    expect(() => checkProgram('const m = await import(`./${x}.js`);\n', ROOT)).toThrow('computed name')
    expect(() => checkProgram(`const where = "${ROOT}/apps";\n`, ROOT)).toThrow('holds the path')
  })
})
