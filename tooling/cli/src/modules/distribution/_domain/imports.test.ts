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
      're-export',
      'side-effect',
    ])
    expect(scan.computed).toEqual(['pathToFileURL(file'])
    expect(foreignImports(scan)).toEqual(['lazy-package', 'multi-line', 'old-package', 're-export', 'side-effect'])
  })

  it('gives nothing foreign for a program with only node: imports', () => {
    expect(foreignImports(scanImports('import { a } from "node:fs";\nawait import(name);\n'))).toEqual([])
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
