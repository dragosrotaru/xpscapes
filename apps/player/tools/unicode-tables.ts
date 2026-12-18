/**
 * Makes the frozen Unicode 16.0.0 data of `tree1` with no network: packages/protocol/data/unicode-16.0.0.json and,
 * from that file, the constants [[../../../packages/protocol/src/modules/release/_constants/unicode-16.ts]] of
 * [[../../../packages/protocol/src/modules/release/_domain/tree.ts]]. Then it formats both with the oxfmt of the
 * repository. No Unicode data file is downloaded or committed.
 *
 * Run from the root:
 *   node apps/player/tools/unicode-tables.ts write [python]   make the data file and the constants
 *   node apps/player/tools/unicode-tables.ts test [python]    make the data again and compare it with the file
 *   node apps/player/tools/unicode-tables.ts check <CaseFolding.txt> <DerivedAge.txt> [<DerivedCoreProperties.txt>]
 *                                                             compare the file with official files that a person gives
 *
 * Node gives the assigned code points (`\P{Cn}` minus `\p{Cs}`) and Default_Ignorable_Code_Point. The tool checks
 * the regular expression data of Node itself, not the label `process.versions.unicode`. Python gives the full case
 * folding (`str.casefold()`) through unicode-casefold.py; its version can be 16.0 or later, because the folding of a
 * code point that Unicode 16.0 assigns does not change in a later version (the stability policy; an assumption).
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const DATA = 'packages/protocol/data/unicode-16.0.0.json'
const CONSTANTS = 'packages/protocol/src/modules/release/_constants/unicode-16.ts'
const SCRIPT = fileURLToPath(new URL('./unicode-casefold.py', import.meta.url))
const MAX = 0x10ffff

/** The 16 code points that HFS+ ignores in a name (`git fsck --strict` flags the same 16). */
const HFS_IGNORABLE = [
  0x200c, 0x200d, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x206a, 0x206b, 0x206c, 0x206d, 0x206e,
  0x206f, 0xfeff,
]
/** Nuskhuri (the C fold of Asomtavruli) to Mkhedruli: HFS+ merges Asomtavruli with Mkhedruli by its own table. */
const GEORGIAN = {
  ranges: [
    [0x2d00, 0x2d25],
    [0x2d27, 0x2d27],
    [0x2d2d, 0x2d2d],
  ],
  delta: 0x10d0 - 0x2d00,
}
/** Folds that NTFS makes and CaseFolding.txt does not: dotless i to i (the key `ntfs`). */
const NTFS_FOLD = [[0x0131, 0x0069]]

const ABOUT = [
  'The frozen Unicode 16.0.0 data of tree1, made by apps/player/tools/unicode-tables.ts with no network.',
  'Ranges [lo, hi] are inclusive decimal code points, in ascending order, disjoint.',
  'hfsIgnorable, fold and ntfs give code points as 4 to 6 upper-case hex digits.',
  'assigned: the code points that Unicode 16.0 assigns, private use included, surrogates and the 66 noncharacters',
  'excluded. defaultIgnorable: Default_Ignorable_Code_Point, unassigned code points included; only showPath uses it.',
  'A fold row is [code point, status, targets separated by spaces]: a line of CaseFolding.txt with status C (one',
  'target) or F (more targets), in ascending numeric order. An ntfs row is [code point, target]: a fold that',
  'NTFS makes and CaseFolding.txt does not. No code point has two rows.',
  'The fold key of a text: NFD; drop each hfsIgnorable code point; replace each code point by the targets of its',
  'fold or ntfs row, once (no target is folded again or is hfsIgnorable); add georgian.delta to each output',
  'code point in georgian.ranges; NFC.',
  'UNICODE_DATA_SHA256 is the SHA-256 of JSON.stringify({unicode, assigned, defaultIgnorable, hfsIgnorable,',
  'georgian, fold, ntfs}) in that key order, with no space.',
].join(' ')

type Range = [number, number]
type FoldRow = [string, 'C' | 'F', string]
interface Data {
  version: 1
  about: string
  unicode: '16.0.0'
  made: Record<string, string | number>
  assigned: Range[]
  defaultIgnorable: Range[]
  hfsIgnorable: string[]
  georgian: { ranges: Range[]; delta: number }
  fold: FoldRow[]
  ntfs: [string, string][]
}

const hex = (n: number) => n.toString(16).toUpperCase().padStart(4, '0')
const cp = (c: number) => String.fromCodePoint(c)
const isNoncharacter = (c: number) => (c >= 0xfdd0 && c <= 0xfdef) || (c & 0xfffe) === 0xfffe
const count = (r: readonly Range[]) => r.reduce((n, [a, b]) => n + b - a + 1, 0)

function ranges(test: (c: number) => boolean): Range[] {
  const out: Range[] = []
  for (let c = 0; c <= MAX; c++) {
    if (!test(c)) continue
    const last = out[out.length - 1]
    if (last && last[1] === c - 1) last[1] = c
    else out.push([c, c])
  }
  return out
}

/** The keys that the hash covers, in this order. `made`, `version` and `about` are not data. */
function dataHash(
  d: Pick<Data, 'assigned' | 'defaultIgnorable' | 'hfsIgnorable' | 'georgian' | 'fold' | 'ntfs'>,
): string {
  const { assigned, defaultIgnorable, hfsIgnorable, georgian, fold, ntfs } = d
  const text = JSON.stringify({ unicode: '16.0.0', assigned, defaultIgnorable, hfsIgnorable, georgian, fold, ntfs })
  return createHash('sha256').update(text).digest('hex')
}

function probeNode(): void {
  const assigned = /\P{Cn}/u
  // U+16D67 is new in Unicode 16.0, U+088F is new in 17.0.
  if (!assigned.test('\u{16D67}') || assigned.test('\u{088F}'))
    throw new Error('This Node has the Unicode data of another version than 16.0. Run the tool with Node 24.13.0.')
}

function make(python: string): Data {
  probeNode()
  const cn = /\P{Cn}/u
  const cs = /\p{Cs}/u
  const di = /\p{Default_Ignorable_Code_Point}/u
  for (let c = 0; c <= MAX; c++)
    if (isNoncharacter(c) && cn.test(cp(c)))
      throw new Error('The noncharacter U+' + hex(c) + ' is not Cn in this Node.')
  const assigned = ranges((c) => cn.test(cp(c)) && !cs.test(cp(c)))
  const defaultIgnorable = ranges((c) => di.test(cp(c)))
  const run = spawnSync(python, ['-I', SCRIPT], {
    input: JSON.stringify({ ranges: assigned }),
    maxBuffer: 1 << 26,
    env: { PATH: process.env.PATH ?? '' },
  })
  if (run.error) throw new Error(python + ' did not start: ' + run.error.message)
  if (run.status !== 0) throw new Error(python + ' failed: ' + run.stderr.toString().trim())
  const py = JSON.parse(run.stdout.toString()) as { python: string; unicode: string; fold: [number, number[]][] }
  const folded = new Set(py.fold.map(([c]) => c))
  const ignorable = new Set(HFS_IGNORABLE)
  for (const [c, targets] of py.fold)
    for (const t of targets)
      if (folded.has(t) || ignorable.has(t))
        throw new Error('The fold of U+' + hex(c) + ' gives U+' + hex(t) + ', which folds again or is ignored.')
  for (const [c, t] of NTFS_FOLD)
    if (folded.has(c!) || folded.has(t!)) throw new Error('U+' + hex(c!) + ' has a fold row of Unicode already.')
  const fold = py.fold.map(([c, t]): FoldRow => [hex(c), t.length === 1 ? 'C' : 'F', t.map(hex).join(' ')])
  const foldC = fold.filter((f) => f[1] === 'C').length
  return {
    version: 1,
    about: ABOUT,
    unicode: '16.0.0',
    made: {
      tool: 'apps/player/tools/unicode-tables.ts',
      node: process.versions.node,
      nodeUnicodeData: '16.0',
      icu: process.versions.icu ?? '',
      python: py.python,
      pythonUnicode: py.unicode,
      assignedRanges: assigned.length,
      assignedCodePoints: count(assigned),
      defaultIgnorableRanges: defaultIgnorable.length,
      defaultIgnorableCodePoints: count(defaultIgnorable),
      foldC,
      foldF: fold.length - foldC,
      ntfs: NTFS_FOLD.length,
    },
    assigned,
    defaultIgnorable,
    hfsIgnorable: HFS_IGNORABLE.map(hex),
    georgian: GEORGIAN as Data['georgian'],
    fold,
    ntfs: NTFS_FOLD.map(([c, t]) => [hex(c!), hex(t!)]),
  }
}

const code = (h: string) => parseInt(h, 16)
const rows = (r: readonly Range[]) => '[' + r.map(([a, b]) => '[' + a + ', ' + b + ']').join(', ') + ']'
const say = (line: string) => process.stdout.write(line + '\n')

function constants(d: Data): string {
  const foldRows = d.fold.map(([c, , t]) => '[' + [code(c), ...t.split(' ').map(code)].join(', ') + ']')
  return [
    '// Generated by apps/player/tools/unicode-tables.ts from packages/protocol/data/unicode-16.0.0.json. Do not edit.',
    '// Made with Node ' +
      d.made.node +
      ' (Unicode data 16.0, ICU ' +
      d.made.icu +
      ') and Python ' +
      d.made.python +
      ' (Unicode ' +
      d.made.pythonUnicode +
      ').',
    '// ' +
      d.made.assignedRanges +
      ' assigned ranges (' +
      d.made.assignedCodePoints +
      ' code points); ' +
      d.made.defaultIgnorableRanges +
      ' Default_Ignorable ranges (' +
      d.made.defaultIgnorableCodePoints +
      ' code points);',
    '// ' + d.made.foldC + ' C + ' + d.made.foldF + ' F fold rows; ' + d.made.ntfs + ' NTFS fold row.',
    '// The data file says what each value means (its key "about").',
    '',
    "export const UNICODE_VERSION = '16.0.0'",
    "export const UNICODE_DATA_SHA256 = '" + dataHash(d) + "'",
    '',
    '/** Code point, then its targets: the C and F rows of CaseFolding.txt. */',
    'const FOLD_ROWS: readonly (readonly number[])[] = [' + foldRows.join(', ') + ']',
    'export const FOLD: ReadonlyMap<number, string> = new Map(',
    '  FOLD_ROWS.map(([c, ...t]) => [c!, String.fromCodePoint(...t)]),',
    ')',
    'export const NTFS_FOLD: ReadonlyMap<number, string> = new Map([' +
      d.ntfs.map(([c, t]) => '[' + code(c) + ', String.fromCodePoint(' + code(t) + ')]').join(', ') +
      '])',
    '/** The ranges of the assigned code points (inclusive). */',
    'export const ASSIGNED: readonly (readonly [number, number])[] = ' + rows(d.assigned),
    '/** The ranges of Default_Ignorable_Code_Point (inclusive), unassigned code points included. */',
    'export const ESCAPE_DI: readonly (readonly [number, number])[] = ' + rows(d.defaultIgnorable),
    'export const HFS_IGNORABLE: ReadonlySet<number> = new Set([' + d.hfsIgnorable.map(code).join(', ') + '])',
    'export const GEORGIAN: { readonly ranges: readonly (readonly [number, number])[]; readonly delta: number } = {',
    '  ranges: ' + rows(d.georgian.ranges) + ',',
    '  delta: ' + d.georgian.delta + ',',
    '}',
    '',
  ].join('\n')
}

/** The data keys of a file made now, compared with the file. */
function compare(fresh: Data, file: Data): string[] {
  const out: string[] = []
  for (const k of ['unicode', 'assigned', 'defaultIgnorable', 'hfsIgnorable', 'georgian', 'fold', 'ntfs'] as const)
    if (JSON.stringify(fresh[k]) !== JSON.stringify(file[k]))
      out.push(k + ' differs from the data that this computer makes')
  return out
}

function ucdLines(path: string, name: string): string[][] {
  const text = readFileSync(path, 'utf8')
  const first = text.split('\n', 1)[0]!.trim()
  if (first !== '# ' + name + '-16.0.0.txt') throw new Error('This is ' + first + ', not the file of Unicode 16.0.0.')
  return text
    .split('\n')
    .map((l) => l.replace(/#.*/, '').trim())
    .filter(Boolean)
    .map((l) => l.split(';').map((x) => x.trim()))
}

function codeRange(field: string): Range {
  const [a, b = a] = field.split('..').map((x) => parseInt(x, 16))
  return [a!, b!]
}

function check(d: Data, foldingPath: string, agePath: string, propertiesPath?: string): string {
  const files: [string, string][] = [
    [foldingPath, 'CaseFolding'],
    [agePath, 'DerivedAge'],
  ]
  if (propertiesPath) files.push([propertiesPath, 'DerivedCoreProperties'])
  for (const [path] of files)
    say('SHA-256 ' + createHash('sha256').update(readFileSync(path)).digest('hex') + '  ' + path)
  const official = ucdLines(foldingPath, 'CaseFolding')
    .filter((f) => f[1] === 'C' || f[1] === 'F')
    .map((f) => f[0] + ';' + f[1] + ';' + f[2])
  const ours = d.fold.map((f) => f.join(';'))
  for (let i = 0; i < Math.max(official.length, ours.length); i++)
    if (official[i] !== ours[i])
      return (
        'The fold rows differ at row ' +
        i +
        ': CaseFolding.txt has ' +
        (official[i] ?? 'no row') +
        ', the data has ' +
        (ours[i] ?? 'no row') +
        '.'
      )
  const assigned = codeSet(d.assigned)
  const age = new Set<number>()
  for (const [r] of ucdLines(agePath, 'DerivedAge')) {
    const [a, b] = codeRange(r!)
    for (let c = a; c <= b; c++) if (!isNoncharacter(c) && !(c >= 0xd800 && c <= 0xdfff)) age.add(c)
  }
  for (let c = 0; c <= MAX; c++)
    if (age.has(c) !== assigned.has(c))
      return (
        'U+' + hex(c) + ' is ' + (age.has(c) ? '' : 'not ') + 'assigned in DerivedAge.txt, and the data says otherwise.'
      )
  if (propertiesPath) {
    const di = new Set<number>()
    for (const [r, p] of ucdLines(propertiesPath, 'DerivedCoreProperties')) {
      if (p !== 'Default_Ignorable_Code_Point') continue
      const [a, b] = codeRange(r!)
      for (let c = a; c <= b; c++) di.add(c)
    }
    const ignorable = codeSet(d.defaultIgnorable)
    for (let c = 0; c <= MAX; c++)
      if (di.has(c) !== ignorable.has(c)) return 'U+' + hex(c) + ' differs in Default_Ignorable_Code_Point.'
  }
  return 'equal'
}

function codeSet(r: readonly Range[]): Set<number> {
  const out = new Set<number>()
  for (const [a, b] of r) for (let c = a; c <= b; c++) out.add(c)
  return out
}

function format(paths: string[]): void {
  const run = spawnSync('pnpm', ['exec', 'oxfmt', '--config', '.oxfmtrc.json', ...paths], {
    cwd: ROOT,
    stdio: 'inherit',
  })
  if (run.status !== 0) throw new Error('oxfmt failed on ' + paths.join(' ') + '.')
}

function main(command?: string, a?: string, b?: string, c?: string): void {
  if (command === 'write') {
    const d = make(a ?? 'python3')
    writeFileSync(ROOT + DATA, JSON.stringify(d) + '\n')
    writeFileSync(ROOT + CONSTANTS, constants(d))
    format([DATA, CONSTANTS])
    say(JSON.stringify({ ...d.made, sha256: dataHash(d) }))
  } else if (command === 'test') {
    const file = JSON.parse(readFileSync(ROOT + DATA, 'utf8')) as Data
    const out = compare(make(a ?? 'python3'), file)
    for (const line of out) say(line)
    if (out.length > 0) process.exit(1)
    say('equal')
  } else if (command === 'check' && a && b) {
    const result = check(JSON.parse(readFileSync(ROOT + DATA, 'utf8')) as Data, a, b, c)
    say(result)
    if (result !== 'equal') process.exit(1)
  } else {
    process.stderr.write(
      'Use: write [python] | test [python] | check <CaseFolding.txt> <DerivedAge.txt> [<DerivedCoreProperties.txt>]\n',
    )
    process.exit(2)
  }
}

const [command, a, b, c] = process.argv.slice(2)
try {
  main(command, a, b, c)
} catch (error) {
  process.stderr.write((error as Error).message + '\n')
  process.exit(1)
}
