/**
 * Writes the test vectors of `tree1` for [[../../../packages/protocol/src/modules/release/_domain/tree.ts]] to
 * packages/protocol/test-vectors/tree1-v1.json, then formats the file with the oxfmt of the repository.
 * Run from the root with Node 24 and a Git that has `git archive --mtime`: node apps/player/tools/tree1-vectors.ts
 * With `test`, it makes the file again in memory and compares it with the file on disk (a second run gives the same
 * bytes). It needs no network.
 *
 * Three groups of cases. `valid`: trees and their IDs (with the record in hex). `refused`: trees or listings and the
 * code and text of the first fault. `tar`: archives of the tar form (the guide docs/packages/protocol/tree1.md, 'The
 * tar form') with the ID or the refusal. The tool makes the Git archives with `git archive` in throwaway repositories
 * (the environment of the Git reader, fixed dates) and takes the ID of each from the Git objects. It checks its
 * Git-like writer against `git archive` byte for byte before it writes the refused archives with it.
 *
 * Before it writes the file, the tool checks each case with the functions of tree.ts and with the second reader
 * [[../../../packages/protocol/conformance/tree1/independent.ts]]. Each case names what it needs: `normalize` when a
 * path holds a byte of 0x80 or more; `fold` when a reader that folds only A to Z gives another answer.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  encodeTree,
  foldKey,
  sortListing,
  TreeFault,
  treeFaultText,
  treeId,
  treeListingFault,
  type TreeEntry,
} from '@xpscapes/protocol/tree'
import { UNICODE_DATA_SHA256 } from '../../../packages/protocol/src/modules/release/_constants/unicode-16.ts'
import {
  caseItems,
  tarAnswer,
  treeAnswer,
  Tree1Reader,
  type Fault,
  type Need,
  type TarCase,
  type TreeCase,
  type VectorEntry,
} from '../../../packages/protocol/conformance/tree1/independent.ts'

const ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const OUT = 'packages/protocol/test-vectors/tree1-v1.json'

const reader = new Tree1Reader()
const asciiFold = new Tree1Reader(undefined, ['fold'])
const noNormalize = new Tree1Reader(undefined, ['normalize'])

const enc = new TextEncoder()
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const bytesOf = (p: string | Uint8Array) => (typeof p === 'string' ? enc.encode(p) : p)
const sha = (b: Uint8Array) => new Uint8Array(createHash('sha256').update(b).digest())
const concat = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts))

function fail(message: string): never {
  throw new Error(message)
}

/** Equal as JSON values, with sorted keys. */
function same(a: unknown, b: unknown): boolean {
  const sorted = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sorted)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.entries(v)
              .toSorted(([x], [y]) => (x < y ? -1 : 1))
              .map(([k, x]) => [k, sorted(x)]),
          )
        : v
  return JSON.stringify(sorted(a)) === JSON.stringify(sorted(b))
}

// ---------------------------------------------------------------------------------------------------------------
// Tree cases.

const file = (p: string | Uint8Array, blob: string | Uint8Array = 'hi\n', m = '100644'): VectorEntry => ({
  p: hex(bytesOf(p)),
  m,
  b: hex(bytesOf(blob)),
})
const symlink = (p: string, target: string | Uint8Array) => file(p, target, '120000')
/** An entry by its size and SHA-256 only (no blob bytes). */
const sized = (p: string, s: number): VectorEntry => ({ p: hex(bytesOf(p)), m: '100644', s, h: hex(sha(bytesOf(p))) })
const item = (p: string, m: string): VectorEntry => ({ p: hex(bytesOf(p)), m })
const files = (...paths: (string | Uint8Array)[]) => paths.map((p) => file(p))
/** A name for a person: each character that is not visible ASCII as \u{X}. */
const label = (s: string) =>
  s.replace(/[^\x21-\x7e]/gu, (ch) => '\\u{' + ch.codePointAt(0)!.toString(16).toUpperCase() + '}')
const parts = (...lengths: number[]) => lengths.map((n, i) => String.fromCharCode(0x61 + i).repeat(n)).join('/')

interface Spec {
  name: string
  form?: 'tree' | 'listing'
  entries?: VectorEntry[]
  many?: { count: number; pad: number }
  /** Keep the order of the entries (else the tool sorts them by bytes). */
  unsorted?: boolean
  /** null: valid. */
  code: string | null
}

const VALID: Spec[] = [
  {
    name: 'the example of the specification',
    entries: [
      file('README.md'),
      symlink('link', 'README.md'),
      file('run.sh', '#!/bin/sh\n', '100755'),
      file('same.txt', 'README.md'),
    ],
    code: null,
  },
  {
    name: 'a fullwidth tilde beside an emoji (byte order, not UTF-16 order)',
    entries: files('～.txt', '\u{1F600}.txt'),
    code: null,
  },
  { name: 'a link and a file with the same bytes', entries: [symlink('l', 'target'), file('t', 'target')], code: null },
  { name: 'an empty file', entries: [file('empty', '')], code: null },
  { name: 'a byte order mark at the start of a path', entries: files('\u{FEFF}a'), code: null },
  { name: 'a private use code point', entries: files('a\u{E000}'), code: null },
  { name: 'a zero width non-joiner alone', entries: files('a‌b'), code: null },
  { name: 'Turkish: i and dotted capital I', entries: files('i', 'İ'), code: null },
  { name: 'Turkish: I and dotted capital I', entries: files('I', 'İ'), code: null },
  { name: 'com0 and conx are not device names', entries: files('com0', 'conx'), code: null },
  { name: 'an apostrophe and inner dots', entries: files("it's.a.txt"), code: null },
  { name: 'a part of 255 bytes', entries: files(parts(255)), code: null },
  { name: 'a path of 1024 bytes', entries: files(parts(255, 255, 255, 254, 1)), code: null },
  { name: 'a file of 1 GiB', entries: [sized('big', 2 ** 30)], code: null },
  { name: 'files of 4 GiB together', entries: [0, 1, 2, 3].map((i) => sized('big' + i, 2 ** 30)), code: null },
  { name: '100000 entries', many: { count: 100000, pad: 6 }, code: null },
  {
    name: 'F19: names near the device names',
    entries: files('com0', 'lpt0', 'conx', 'conin', 'con x.txt', 'com\u2074', 'com10', 'conin$x', '$con'),
    code: null,
  },
]

const gitNames = [
  '.git',
  '.GIT',
  '.git.',
  '.git ',
  '.git..',
  '.git. .',
  '.git . ',
  '.git:',
  '.git::$INDEX_ALLOCATION',
  'git~1',
  'GIT~1',
  'git~2',
  'GITMOD~1',
  'gi7eba~1',
  '.gitmodules',
  '.Gitmodules.',
  ...[0x200c, 0x200d, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x206a, 0x206b, 0x206c, 0x206d]
    .concat([0x206e, 0x206f, 0xfeff])
    .map((c) => '.g' + String.fromCodePoint(c) + 'it'),
  '.gıt',
]

const pairs: [string, string, string][] = [
  ['s and long s', 's', 'ſ'],
  ['sigma and final sigma', 'σ', 'ς'],
  ['ss and sharp s', 'ss', 'ß'],
  ['ff and the ligature ff', 'ff', 'ﬀ'],
  ['micro sign and mu', 'µ', 'μ'],
  ['theta and the theta symbol', 'θ', 'ϑ'],
  ['capital sharp s and ss', 'ẞ', 'ss'],
  ['Strasse.ts and Straße.ts', 'Strasse.ts', 'Straße.ts'],
  ['a and A', 'a', 'A'],
  ['Cherokee U+AB70 and U+13A0', '\u{AB70}', '\u{13A0}'],
  ['Deseret U+10400 and U+10428', '\u{10400}', '\u{10428}'],
  ['i with a combining dot and dotted capital I', 'i̇', 'İ'],
  ['ab and a ZWNJ b', 'ab', 'a‌b'],
  ['ab and a BOM b', 'ab', 'a﻿b'],
  ['Georgian U+10A0 and U+10D0', 'Ⴀ', 'ა'],
  ['Greek with a dot above and a ypogegrammeni', 'ᾀ̇', 'ἀ̇ι'],
  ['Turkish: i and dotless i (NTFS)', 'i', 'ı'],
  ['Turkish: I and dotless i (NTFS)', 'I', 'ı'],
  ['Georgian Mtavruli U+1C90 and Asomtavruli U+10A0', 'Ა', 'Ⴀ'],
]

const REFUSED: Spec[] = [
  { name: 'F1: 100001 entries', many: { count: 100001, pad: 6 }, code: 'entries' },
  { name: 'F2: a submodule', form: 'listing', entries: [item('sub', '160000')], code: 'submodule' },
  ...['100664', '040000', '0', '120755', '777777'].map((m): Spec => ({
    name: 'F3: the Git mode ' + m,
    form: 'listing',
    entries: [item('a', m)],
    code: 'mode',
  })),
  {
    name: 'F3: a folder is not an entry of treeId',
    entries: [file('a/b'), { ...item('a', '40000'), s: 0 }],
    code: 'mode',
  },
  { name: 'F4: a path of 1025 bytes', entries: files(parts(255, 255, 255, 255, 1)), code: 'path-long' },
  { name: 'F5: a file over 1 GiB', entries: [sized('big', 2 ** 30 + 1)], code: 'file-big' },
  {
    name: 'F6: files over 4 GiB together',
    entries: [0, 1, 2, 3, 4].map((i) => sized('big' + i, 2 ** 30)),
    code: 'files-big',
  },
  { name: 'F7: a record over 16 MiB', many: { count: 100000, pad: 200 }, code: 'record-big' },
  { name: 'F17: an empty listing', form: 'listing', entries: [], code: 'empty-folder' },
  { name: 'F17: an empty tree', entries: [], code: 'empty-folder' },
  {
    name: 'F17: an empty folder in a listing',
    form: 'listing',
    entries: [item('a', '40000'), { ...item('b', '100644'), s: 3 }],
    code: 'empty-folder',
  },
  {
    name: 'F8: an invalid part shows as bytes (E2 82 E2 82 AC)',
    entries: files(new Uint8Array([0xe2, 0x82, 0xe2, 0x82, 0xac])),
    code: 'utf8',
  },
  { name: 'F8: the byte E9', entries: files(new Uint8Array([0x61, 0xe9])), code: 'utf8' },
  { name: 'F8: an overlong slash', entries: files(new Uint8Array([0x61, 0xc0, 0xaf])), code: 'utf8' },
  { name: 'F8: a surrogate', entries: files(new Uint8Array([0x61, 0xed, 0xa0, 0x80])), code: 'utf8' },
  { name: 'F8: a cut sequence at the end', entries: files(new Uint8Array([0x61, 0xf0, 0x9f, 0x98])), code: 'utf8' },
  { name: 'F9: a leading slash', entries: files('/a'), code: 'absolute' },
  { name: 'F10: a newline', entries: files('new\nline'), code: 'control' },
  { name: 'F10: U+007F', entries: files('a\u007F'), code: 'control' },
  { name: 'F10: U+0085', entries: files('a\u0085'), code: 'control' },
  { name: 'F11: a backslash', entries: files('a\\b'), code: 'backslash' },
  { name: 'F12: the noncharacter U+FDD0', entries: files('a\u{FDD0}'), code: 'unassigned' },
  { name: 'F12: the unassigned U+0378', entries: files('a͸'), code: 'unassigned' },
  { name: 'F13: NFD', entries: files('café'), code: 'nfc' },
  { name: 'F14a: two slashes', entries: files('a//b'), code: 'empty-part' },
  { name: 'F14a: a trailing slash', entries: files('a/'), code: 'empty-part' },
  { name: 'F14b: a part ..', entries: files('a/../b'), code: 'dot-part' },
  { name: 'F14b: a part . at the start', entries: files('./a'), code: 'dot-part' },
  { name: 'F14c: a part of 256 bytes', entries: files(parts(256)), code: 'part-long' },
  ...gitNames.map((n): Spec => ({ name: 'F14d: ' + label(n), entries: files(n + '/x'), code: 'git-name' })),
  { name: 'F14d: a nested .Git', entries: files('a/.Git/x'), code: 'git-name' },
  { name: 'F14d: .git with a ZWNJ and a folder', entries: files('.g‌it/config'), code: 'git-name' },
  ...['<', '>', ':', '"', '|', '?', '*'].map((c): Spec => ({
    name: 'F19: the character ' + c,
    entries: files('a' + c + 'b'),
    code: 'windows-name',
  })),
  ...['x.', 'x ', 'CON', 'con.txt', 'Lpt1', 'com9.a.b', 'nul', 'AUX.tar.gz'].map((n): Spec => ({
    name: 'F19: ' + label(n),
    entries: files('d/' + n),
    code: 'windows-name',
  })),
  { name: 'F15: two paths in reverse order', entries: files('b', 'a'), unsorted: true, code: 'order' },
  { name: 'F15: one path twice', entries: files('a', 'a'), unsorted: true, code: 'order' },
  {
    name: 'F15: UTF-16 order is not byte order',
    entries: files('\u{1F600}.txt', '～.txt'),
    unsorted: true,
    code: 'order',
  },
  ...pairs.map((pair): Spec => ({ name: 'F16: ' + pair[0], entries: files(pair[1], pair[2]), code: 'collision' })),
  { name: 'F16: a file a and a file a/b', entries: files('a', 'a/b'), code: 'collision' },
  { name: 'F16: Docs/x and docs/y', entries: files('Docs/x', 'docs/y'), code: 'collision' },
  { name: 'F16: plugins/ and pluginſ/', entries: files('plugins/a', 'pluginſ/b'), code: 'collision' },
  { name: 'showPath: a ZWNJ', entries: files('‌x:'), code: 'windows-name' },
  { name: 'showPath: a line separator', entries: files('a b/..'), code: 'dot-part' },
  { name: 'showPath: a soft hyphen', entries: files('a­b?'), code: 'windows-name' },
  { name: 'showPath: a word joiner and a bidi mark', entries: files('⁠‮/./x'), code: 'dot-part' },
  ...['CON .txt', 'nul  .tar.gz', 'conin$', 'CONOUT$.log', 'COM\u00B9', 'lpt\u00B2.txt', 'Com\u00B3 .x'].map(
    (n): Spec => ({ name: 'F19: ' + label(n), entries: files('d/' + n), code: 'windows-name' }),
  ),
]

const needsOf = (paths: Uint8Array[], foldMatters: boolean): Need[] => {
  const out: Need[] = []
  if (paths.some((p) => p.some((b) => b >= 0x80))) out.push('normalize')
  if (foldMatters) out.push('fold')
  return out
}

/** The answer of tree.ts for one case. */
async function realTree(c: TreeCase): Promise<TreeCase['expect']> {
  const items = caseItems(c)
  if (c.form === 'listing') {
    const found = treeListingFault(items)
    return found ? { code: found.code, text: found.text } : fail(c.name + ': tree.ts finds no fault')
  }
  const entries = items as TreeEntry[]
  try {
    const id = await treeId(entries)
    return 'record' in c.expect ? { id, record: hex(encodeTree(entries)) } : { id }
  } catch (error) {
    if (error instanceof TreeFault) return { code: error.code, text: error.text }
    throw error
  }
}

/** The fold key of a path as tree.ts makes it: the key of each part, joined with "/". */
const realKey = (path: Uint8Array) => hex(enc.encode(new TextDecoder().decode(path).split('/').map(foldKey).join('/')))

async function treeCase(spec: Spec): Promise<TreeCase> {
  let entries = spec.entries
  if (entries && !spec.unsorted)
    entries = sortListing(entries.map((e) => ({ ...e, path: Buffer.from(e.p, 'hex') }))).map(({ path: _, ...e }) => e)
  const c: TreeCase = {
    name: spec.name,
    form: spec.form ?? 'tree',
    ...(entries ? { entries } : {}),
    ...(spec.many ? { many: spec.many } : {}),
    needs: [],
    expect: spec.code === null && !spec.many ? { id: '', record: '' } : { id: '' },
  }
  const real = await realTree(c)
  const code = 'code' in real ? real.code : null
  if (code !== spec.code) fail(`${spec.name}: tree.ts gives ${code ?? 'an ID'}, not ${spec.code ?? 'an ID'}`)
  const second = treeAnswer(reader, { ...c, expect: real })
  if (code === 'collision') {
    const keys = (second as Fault).keys ?? fail(spec.name + ': the second reader gives no keys')
    // Each key must be the fold key of a path or folder of the case, by tree.ts.
    const known = new Set<string>()
    for (const e of caseItems(c))
      for (let i = 0; i <= e.path.length; i++)
        if (i === e.path.length || e.path[i] === 0x2f) known.add(realKey(e.path.subarray(0, i)))
    if (keys[0] !== keys[1] || !known.has(keys[0]!)) fail(spec.name + ': the keys are not the fold keys of tree.ts')
    ;(real as Fault).keys = keys
  }
  if (!same(second, real)) fail(`${spec.name}: the second reader gives ${JSON.stringify(second)}`)
  const paths = caseItems(c).map((e) => e.path)
  c.expect = real
  c.needs = needsOf(paths, !same(treeAnswer(asciiFold, c), real))
  if (!c.needs.includes('normalize') && !same(treeAnswer(noNormalize, c), real))
    fail(spec.name + ': a reader with no normalization gives another answer')
  return c
}

// ---------------------------------------------------------------------------------------------------------------
// Git, in the environment of the Git reader (tree1.md, 'The Git reader').

const HOME = mkdtempSync(join(tmpdir(), 'tree1-vectors-'))
const DATE = '@1700000000 +0000'
const GIT_LIMIT_MS = 120000
const PIPE_INPUT_MAX = 64 * 1024
let inputs = 0

function git(dir: string, args: string[], input?: Uint8Array, extra: Record<string, string> = {}): Buffer {
  const env = {
    PATH: process.env.PATH ?? '',
    HOME,
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CEILING_DIRECTORIES: dirname(realpathSync.native(dir)),
    GIT_AUTHOR_NAME: 'vectors',
    GIT_AUTHOR_EMAIL: 'vectors@example.invalid',
    GIT_COMMITTER_NAME: 'vectors',
    GIT_COMMITTER_EMAIL: 'vectors@example.invalid',
    GIT_AUTHOR_DATE: DATE,
    GIT_COMMITTER_DATE: DATE,
    ...extra,
  }
  const pre = ['--no-pager', '--no-replace-objects', '--no-lazy-fetch', '--no-optional-locks']
  for (const c of [
    'core.fsmonitor=false',
    'core.hooksPath=/dev/null',
    'core.sshCommand=false',
    'protocol.allow=never',
    'log.showSignature=false',
  ])
    pre.push('-c', c)
  // An input larger than 64 KiB goes to Git from a file, not through a pipe: a synchronous write of many MiB into
  // the pipe of Git once waited without end, with Git idle. The bytes and the arguments stay the same.
  const inputFile = input && input.length > PIPE_INPUT_MAX ? join(HOME, 'git-input-' + String(++inputs)) : undefined
  let fd: number | undefined
  try {
    if (inputFile) {
      writeFileSync(inputFile, input!)
      fd = openSync(inputFile, 'r')
    }
    const run = spawnSync('git', [...pre, '-C', dir, ...args], {
      env,
      maxBuffer: 1 << 28,
      // A Git that stops ends the tool with an error; it does not wait without end.
      timeout: GIT_LIMIT_MS,
      killSignal: 'SIGKILL',
      ...(fd === undefined ? { input } : { stdio: [fd, 'pipe', 'pipe'] }),
    })
    if ((run.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT')
      fail(
        'git ' +
          (args.find((a, i) => !a.startsWith('-') && args[i - 1] !== '-c') ?? '') +
          ': no answer in ' +
          String(GIT_LIMIT_MS / 1000) +
          ' s (the time limit ended it)',
      )
    if (run.error) throw run.error
    if (run.status !== 0) fail('git ' + args.join(' ') + ' failed: ' + run.stderr.toString())
    return run.stdout
  } finally {
    if (fd !== undefined) closeSync(fd)
    if (inputFile) rmSync(inputFile, { force: true })
  }
}

type Blob = { mode: string; path: Uint8Array; blob: Uint8Array }
const blob = (path: string | Uint8Array, data: string | Uint8Array = 'hi\n', mode = '100644'): Blob => ({
  mode,
  path: bytesOf(path),
  blob: bytesOf(data),
})

let repos = 0
/** A throwaway repository with one commit of these files (made with plumbing: no checkout, so any path works). */
function repository(list: Blob[], objectFormat: 'sha1' | 'sha256' = 'sha1', date = DATE) {
  const dir = join(HOME, 'r' + repos++)
  mkdirSync(dir)
  git(dir, ['init', '-q', '--object-format=' + objectFormat])
  const index: Uint8Array[] = []
  for (const { mode, path, blob: data } of list) {
    const id = git(dir, ['hash-object', '-w', '--stdin'], data).toString().trim()
    index.push(enc.encode(`${mode} ${id}\t`), path, new Uint8Array([0]))
  }
  git(dir, ['update-index', '-z', '--add', '--index-info'], concat(...index))
  const tree = git(dir, ['write-tree']).toString().trim()
  const dates = { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }
  const commit = git(dir, ['commit-tree', '-m', 'vectors', tree], undefined, dates).toString().trim()
  return { dir, commit, tree }
}

/** The answer of the Git objects of a commit: the entries by `ls-tree`, the bytes by `cat-file`, then tree.ts. */
async function objectsAnswer(dir: string, rev: string): Promise<{ id: string } | Fault> {
  const out = git(dir, ['ls-tree', '-r', '-z', '--full-tree', rev])
  const entries: TreeEntry[] = []
  for (const line of out.toString('latin1').split('\0').filter(Boolean)) {
    const tab = line.indexOf('\t')
    const [mode, , id] = line.slice(0, tab).split(' ')
    const path = new Uint8Array(Buffer.from(line.slice(tab + 1), 'latin1'))
    const data = mode === '160000' ? new Uint8Array(0) : git(dir, ['cat-file', 'blob', id!])
    // The Git reader refuses a link target with a NUL byte (F18); a listing does not show it.
    if (mode === '120000' && data.includes(0)) return { code: 'link-nul', text: treeFaultText('link-nul', path) }
    entries.push({ path, mode: mode!, size: data.length, sha256: sha(data) })
  }
  try {
    return { id: await treeId(entries) }
  } catch (error) {
    if (error instanceof TreeFault) return { code: error.code, text: error.text }
    throw error
  }
}

// ---------------------------------------------------------------------------------------------------------------
// A writer that writes the fields as git archive writes them.

const BLOCK = 512
const oct = (n: number, width: number) => n.toString(8).padStart(width, '0')

interface Header {
  name: Uint8Array
  type: string
  mode: number
  size?: number
  link?: Uint8Array
  prefix?: Uint8Array
  mtime?: number
  magic?: string
}

function header(h: Header): Uint8Array {
  const b = new Uint8Array(BLOCK)
  const put = (at: number, v: string | Uint8Array) => b.set(typeof v === 'string' ? Buffer.from(v, 'latin1') : v, at)
  put(0, h.name)
  put(100, oct(h.mode, 7) + '\0')
  put(108, '0000000\0')
  put(116, '0000000\0')
  put(124, oct(h.size ?? 0, 11) + '\0')
  put(136, oct(h.mtime ?? 1700000000, 11) + '\0')
  put(156, h.type)
  put(157, h.link ?? new Uint8Array(0))
  put(257, h.magic ?? 'ustar\u000000')
  put(265, 'root')
  put(297, 'root')
  put(329, '0000000\0')
  put(337, '0000000\0')
  put(345, h.prefix ?? new Uint8Array(0))
  put(148, '        ')
  put(
    148,
    oct(
      b.reduce((s, x) => s + x, 0),
      7,
    ) + '\0',
  )
  return b
}

const pad = (b: Uint8Array) => concat(b, new Uint8Array(b.length % BLOCK === 0 ? 0 : BLOCK - (b.length % BLOCK)))

/** A pax record: `<len> <key>=<value>` + LF, where `len` counts the whole record. */
function paxRecord(key: string, value: Uint8Array): Uint8Array {
  const body = concat(enc.encode(' ' + key + '='), value, enc.encode('\n'))
  let n = body.length + 1
  while (String(n).length + body.length !== n) n++
  return concat(enc.encode(String(n)), body)
}

function paxHeader(type: 'g' | 'x', name: string, body: Uint8Array): Uint8Array {
  return concat(header({ name: enc.encode(name), type, mode: 0o666, size: body.length }), pad(body))
}

const globalHeader = (commit: string) => paxHeader('g', 'pax_global_header', paxRecord('comment', enc.encode(commit)))

/** Two zero blocks, then zeros up to a multiple of 10240 bytes. */
function finish(body: Uint8Array): Uint8Array {
  const total = Math.ceil((body.length + 2 * BLOCK) / 10240) * 10240
  return concat(body, new Uint8Array(total - body.length))
}

/** The longest prefix that ends before a "/" within the first 155 bytes (as Git splits a long path). */
function prefixLength(path: Uint8Array): number {
  let i = path.length
  if (i > 1 && path[i - 1] === 0x2f) i--
  if (i > 155) i = 155
  do i--
  while (i > 0 && path[i] !== 0x2f)
  return i
}

type Item = { kind: 'file' | 'exec' | 'link' | 'folder'; path: Uint8Array; data: Uint8Array; id: string }

/** One entry as git archive writes it (tar.umask 002). */
function entry(e: Item): Uint8Array {
  const path = e.kind === 'folder' ? concat(e.path, enc.encode('/')) : e.path
  const records: Uint8Array[] = []
  let name = path
  let prefix: Uint8Array = new Uint8Array(0)
  if (path.length > 100) {
    const p = prefixLength(path)
    if (p > 0 && path.length - p - 1 <= 100) [prefix, name] = [path.subarray(0, p), path.subarray(p + 1)]
    else {
      name = enc.encode(e.id + '.data')
      records.push(paxRecord('path', path))
    }
  }
  let link: Uint8Array = new Uint8Array(0)
  if (e.kind === 'link') {
    if (e.data.length > 100) {
      link = enc.encode('see ' + e.id + '.paxheader')
      records.push(paxRecord('linkpath', e.data))
    } else link = e.data
  }
  const ext = records.length > 0 ? paxHeader('x', e.id + '.paxheader', concat(...records)) : new Uint8Array(0)
  const mode = { file: 0o664, exec: 0o775, link: 0o777, folder: 0o775 }[e.kind]
  const type = { file: '0', exec: '0', link: '2', folder: '5' }[e.kind]
  const size = e.kind === 'file' || e.kind === 'exec' ? e.data.length : 0
  const h = header({ name, type, mode, size, link, prefix })
  return concat(ext, h, size > 0 ? pad(e.data) : new Uint8Array(0))
}

/** The items of a commit in the order of git archive: `ls-tree -r -t` lists each folder before its content. */
function itemsOf(dir: string, rev: string): Item[] {
  const out: Item[] = []
  for (const line of git(dir, ['ls-tree', '-r', '-t', '-z', '--full-tree', rev])
    .toString('latin1')
    .split('\0')
    .filter(Boolean)) {
    const tab = line.indexOf('\t')
    const [mode, , id] = line.slice(0, tab).split(' ')
    const path = new Uint8Array(Buffer.from(line.slice(tab + 1), 'latin1'))
    // ls-tree shows the mode of a tree as 040000.
    const folder = mode === '040000' || mode === '160000'
    const data = folder ? new Uint8Array(0) : new Uint8Array(git(dir, ['cat-file', 'blob', id!]))
    const kind = folder ? 'folder' : mode === '120000' ? 'link' : mode === '100755' ? 'exec' : 'file'
    out.push({ kind, path, data, id: id! })
  }
  return out
}

/** The Git blob ID of bytes (for the names of crafted pax headers). */
const blobId = (data: Uint8Array) =>
  createHash('sha1')
    .update('blob ' + data.length + '\0')
    .update(data)
    .digest('hex')
const w = (path: string | Uint8Array, data: string | Uint8Array = 'hi\n', kind: Item['kind'] = 'file'): Item => ({
  kind,
  path: bytesOf(path),
  data: bytesOf(data),
  id: blobId(bytesOf(data)),
})

/** git archive with settings (`-c`) of the person who makes the archive. */
function archive(dir: string, args: string[], config: string[] = []): Uint8Array {
  return new Uint8Array(git(dir, [...config.flatMap((c) => ['-c', c]), 'archive', ...args]))
}

// ---------------------------------------------------------------------------------------------------------------
// Tar cases.

/** The texts of tree1.md, 'The refusals of the tar form', to check the second reader. */
function tarText(code: string, p = '', detail = ''): string {
  const t: Record<string, string> = {
    'tar-compressed': 'The file is compressed. Uncompress it (gunzip), or make it with the command below.',
    'tar-length': 'The length of the file is not a multiple of 512 bytes. The file is cut, or it is not a tar archive.',
    'tar-zero': 'The archive holds a block of zero bytes before more entries. git archive does not write this.',
    'tar-after-end': 'The archive holds bytes that are not zero after its end. git archive does not write this.',
    'tar-cut': 'The archive ends before its end mark. The file is cut. Download it or make it again.',
    'tar-magic': 'A header is not in the POSIX ustar form. git archive does not write this.',
    'tar-checksum': 'A header has a wrong checksum. The archive is damaged.',
    'tar-number': 'A header holds a number that is not plain octal. git archive does not write this.',
    'pax-global':
      'The global pax header is not the first header, comes twice, or does not hold one commit ID and nothing else.',
    'pax-key':
      'A pax header sets "' +
      detail +
      '". The page reads only the keys that git archive writes: path and linkpath, each once.',
    'pax-big':
      'A pax header is larger than 8 KiB. The page cannot check this archive. Check a Git clone with xpscapes verify --source.',
    'pax-record': 'A pax header holds a record that is not "<length> <key>=<value>".',
    'pax-alone': 'A pax header is not followed by a file, a link or a folder.',
    'pax-name':
      'A pax header gives ' + p + ', and the header after it holds another name. git archive does not write this.',
    'tar-size': 'The link or folder ' + p + ' has a size. git archive does not write this.',
    'tar-type': p + ' is ' + detail + '. git archive writes only files, links and folders.',
    'tar-folder':
      'The archive holds the folder ' +
      p +
      ' with nothing under it. A Git tree has no empty folder, and Git writes a submodule so. A release cannot hold a submodule.',
    'tar-twice': 'The archive holds ' + p + ' twice.',
    'tar-attributes':
      p +
      ' sets ' +
      detail +
      '. git archive changes or leaves out files under this setting, so an archive cannot show the signed bytes. Check a Git clone with xpscapes verify --source.',
    'tar-big': 'The archive is larger than 5 GiB. The files of a release are at most 4 GiB together.',
  }
  return t[code] ?? fail('No text for ' + code)
}

interface TarSpec {
  name: string
  about: string
  made: string
  bytes: Uint8Array
  /** The length of the file when it is longer than `bytes` (zeros after them). */
  length?: number
  paths: Uint8Array[]
  /** The answer of the Git objects, for an archive that git archive made. */
  objects?: { id: string } | Fault
  /** `maps`: the archive gives the answer of the Git objects. `differs`: it gives another ID. */
  relation?: 'maps' | 'differs'
  /**
   * The refusal that the case must give: a code of tree1.md, 'The rules of the paths' (the text of tree.ts), or a code
   * of 'The refusals of the tar form' and its parts.
   */
  refusal?: { code: string; p?: string; detail?: string }
  /** The start and the end of the hex digits of the ID that this tool pins for the case. */
  pinned?: [string, string]
}

/** The answer of the tar form with tree.ts after step 9: the listing of the second reader, then sortListing and treeId. */
async function realTar(c: TarCase): Promise<TarCase['expect'] | null> {
  const listing = reader.tarListing(new Uint8Array(Buffer.from(c.tar.base64, 'base64')), c.tar.length)
  if (!('entries' in listing)) return null
  const entries = sortListing(listing.entries)
  try {
    return { entries: entries.length, id: await treeId(entries) }
  } catch (error) {
    if (error instanceof TreeFault) return { code: error.code, text: error.text }
    throw error
  }
}

/** An answer with no keys and no count of entries. */
const bare = (a: object) => Object.fromEntries(Object.entries(a).filter(([k]) => k !== 'keys' && k !== 'entries'))

async function tarCase(spec: TarSpec): Promise<TarCase & { about: string; made: string; objects?: unknown }> {
  let last = spec.bytes.length
  while (last > 0 && spec.bytes[last - 1] === 0) last--
  last = Math.ceil(last / BLOCK) * BLOCK
  const c: TarCase = {
    name: spec.name,
    needs: [],
    tar: {
      length: spec.length ?? spec.bytes.length,
      base64: Buffer.from(spec.bytes.subarray(0, Math.min(last, spec.bytes.length))).toString('base64'),
    },
    expect: { entries: 0, id: '' },
  }
  const got = tarAnswer(reader, c)
  const where = spec.name + ': the second reader gives ' + JSON.stringify(got)
  if (spec.relation === 'maps' && (!spec.objects || !same(bare(got), bare(spec.objects))))
    fail(where + ', not the answer of the Git objects ' + JSON.stringify(spec.objects))
  if (
    spec.relation === 'differs' &&
    (!('id' in got) || !spec.objects || !('id' in spec.objects) || got.id === spec.objects.id)
  )
    fail(where + ', and the Git objects give ' + JSON.stringify(spec.objects))
  if (spec.refusal) {
    const r = spec.refusal
    if (!('code' in got) || got.code !== r.code) fail(where + ', not ' + r.code)
    const text = r.code.startsWith('tar-') || r.code.startsWith('pax-') ? tarText(r.code, r.p, r.detail) : null
    if (text !== null && got.text !== text) fail(where + ', not the text ' + text)
  } else if (!('id' in got)) fail(where)
  if (
    spec.pinned &&
    (!('id' in got) || !got.id.startsWith('tree1:' + spec.pinned[0]) || !got.id.endsWith(spec.pinned[1]))
  )
    fail(where + ', not the ID that the tool pins (' + spec.pinned.join('…') + ')')
  // tree.ts after the listing of the archive.
  const real = await realTar({ ...c, expect: got })
  if (real !== null && !same(real, 'keys' in got ? { code: got.code, text: got.text } : got))
    fail(spec.name + ': tree.ts gives ' + JSON.stringify(real))
  c.expect = got
  c.needs = needsOf(spec.paths, !same(tarAnswer(asciiFold, c), got))
  if (!c.needs.includes('normalize') && !same(tarAnswer(noNormalize, c), got))
    fail(spec.name + ': a reader with no normalization gives another answer')
  if ('keys' in got) {
    const keys = got.keys!
    if (keys[0] !== keys[1] || !spec.paths.some((p) => realKey(p) === keys[0]))
      fail(spec.name + ': the keys are not the fold keys of tree.ts')
  }
  return {
    name: c.name,
    about: spec.about,
    made: spec.made,
    needs: c.needs,
    tar: c.tar,
    expect: c.expect,
    ...(spec.objects ? { objects: spec.objects } : {}),
  }
}

function writerCheck(made: Uint8Array, fromGit: Uint8Array, what: string): void {
  if (Buffer.compare(made, fromGit) !== 0)
    fail('The Git-like writer does not give the bytes of git archive for ' + what)
}

async function tarSpecs(): Promise<TarSpec[]> {
  const out: TarSpec[] = []
  const add = (s: TarSpec) => out.push(s)
  const pathsOf = (list: Blob[]) => list.map((b) => b.path)

  // The example of the guide (tree1.md, 'The record'), and the writer against git archive.
  const example = [
    blob('README.md'),
    blob('link', 'README.md', '120000'),
    blob('run.sh', '#!/bin/sh\n', '100755'),
    blob('same.txt', 'README.md'),
  ]
  const ex = repository(example)
  const exObjects = await objectsAnswer(ex.dir, ex.commit)
  const exArchive = archive(ex.dir, ['--format=tar', '--end-of-options', ex.commit])
  const exItems = itemsOf(ex.dir, ex.commit)
  writerCheck(finish(concat(globalHeader(ex.commit), ...exItems.map(entry))), exArchive, 'the example')
  const pinned: [string, string] = ['bd5c50', '3d38']
  const exPaths = pathsOf(example)
  add({
    name: 'tar-example',
    about: 'The tree of the example of the guide tree1.md.',
    made: 'git archive --format=tar <commit>',
    bytes: exArchive,
    paths: exPaths,
    objects: exObjects,
    relation: 'maps',
    pinned,
  })
  add({
    name: 'tar-umask022',
    about: 'The example with the modes 0644 and 0755.',
    made: 'git -c tar.umask=022 archive --format=tar <commit>',
    bytes: archive(ex.dir, ['--format=tar', '--end-of-options', ex.commit], ['tar.umask=022']),
    paths: exPaths,
    objects: exObjects,
    relation: 'maps',
    pinned,
  })
  const before = process.umask(0o077)
  let user077: Uint8Array
  try {
    user077 = archive(ex.dir, ['--format=tar', '--end-of-options', ex.commit], ['tar.umask=user'])
  } finally {
    process.umask(before)
  }
  add({
    name: 'tar-umask-user077',
    about: 'tar.umask=user under the umask 077: the modes 0600 and 0700.',
    made: 'umask 077; git -c tar.umask=user archive --format=tar <commit>',
    bytes: user077,
    paths: exPaths,
    objects: exObjects,
    relation: 'maps',
    pinned,
  })
  add({
    name: 'tar-of-tree',
    about: 'An archive of the tree, not of the commit: no global header.',
    made: 'git archive --format=tar --mtime=@1700000000 <tree>',
    // Without --mtime, git archive gives a tree the time of now.
    bytes: archive(ex.dir, ['--format=tar', '--mtime=@1700000000', '--end-of-options', ex.tree]),
    paths: exPaths,
    objects: exObjects,
    relation: 'maps',
    pinned,
  })
  add({
    name: 'tar-unsorted',
    about: 'The four entries in reverse order: the reader sorts them.',
    made: 'the Git-like writer',
    bytes: finish(concat(globalHeader(ex.commit), ...exItems.toReversed().map(entry))),
    paths: exPaths,
    objects: exObjects,
    relation: 'maps',
    pinned,
  })
  add({
    name: 'tar-umask0111',
    about: 'tar.umask=0111 removes each x bit: run.sh reads as a plain file, so the ID differs from the commit.',
    made: 'git -c tar.umask=0111 archive --format=tar <commit>',
    bytes: archive(ex.dir, ['--format=tar', '--end-of-options', ex.commit], ['tar.umask=0111']),
    paths: exPaths,
    objects: exObjects,
    relation: 'differs',
    pinned: ['9a20d0', '051a'],
  })
  add({
    name: 'tar-prefix',
    about: 'git archive --prefix=src/: each path starts with src/, so the ID differs from the commit.',
    made: 'git archive --format=tar --prefix=src/ <commit>',
    bytes: archive(ex.dir, ['--format=tar', '--prefix=src/', '--end-of-options', ex.commit]),
    paths: exPaths.map((p) => concat(enc.encode('src/'), p)),
    objects: exObjects,
    relation: 'differs',
    pinned: ['ba0dd0', '3780'],
  })

  // Lengths of paths and links: ustar prefix, pax path, pax linkpath.
  const lengths: Blob[] = []
  for (const n of [99, 100, 101, 155, 156, 255, 256, 300]) {
    let p = 'm' + n
    while (p.length + 41 < n) p += '/' + 'C'.repeat(40)
    lengths.push(blob(p + '/' + 'D'.repeat(n - p.length - 1)))
    if (n <= 256) lengths.push(blob('d' + n + '/' + 'B'.repeat(n - 2 - String(n).length)))
    if (n <= 255) lengths.push(blob('t' + n + 'A'.repeat(n - 1 - String(n).length)))
  }
  lengths.push(
    blob('pp/' + 'N'.repeat(100)),
    blob('é'.repeat(60) + '/' + 'ü'.repeat(30)),
    blob('link100', 't'.repeat(100), '120000'),
    blob('link200', 'u'.repeat(200), '120000'),
    blob('lk/' + 'L'.repeat(150), 'u'.repeat(200), '120000'),
    blob('empty', ''),
    blob('f512', 'a'.repeat(512)),
    blob('f513', 'b'.repeat(513)),
    blob('run.sh', '#!/bin/sh\n', '100755'),
  )
  for (const objectFormat of ['sha1', 'sha256'] as const) {
    const r = repository(lengths, objectFormat)
    const made = archive(r.dir, ['--format=tar', '--end-of-options', r.commit])
    writerCheck(finish(concat(globalHeader(r.commit), ...itemsOf(r.dir, r.commit).map(entry))), made, 'the lengths')
    add({
      name: objectFormat === 'sha1' ? 'tar-lengths' : 'tar-lengths-sha256',
      about:
        'Paths of 99 to 300 bytes (one part, one folder, several folders), the ustar prefix, a pax path, links of 100 and 200 bytes, a link with a long name, an empty file, files of 512 and 513 bytes' +
        (objectFormat === 'sha256' ? '; in a sha256 repository: the same ID, a global comment of 64 hex digits.' : '.'),
      made: 'git archive --format=tar <commit>' + (objectFormat === 'sha256' ? ' (object format sha256)' : ''),
      bytes: made,
      paths: pathsOf(lengths),
      objects: await objectsAnswer(r.dir, r.commit),
      relation: 'maps',
      pinned: ['cfe2b8', 'b30f'],
    })
  }

  // The rules of paths reach the listing.
  const gitMade = async (name: string, about: string, list: Blob[], refusal?: TarSpec['refusal']) => {
    const r = repository(list)
    const made = archive(r.dir, ['--format=tar', '--end-of-options', r.commit])
    writerCheck(finish(concat(globalHeader(r.commit), ...itemsOf(r.dir, r.commit).map(entry))), made, name)
    add({
      name,
      about,
      made: 'git archive --format=tar <commit>',
      bytes: made,
      paths: pathsOf(list),
      objects: await objectsAnswer(r.dir, r.commit),
      relation: 'maps',
      ...(refusal ? { refusal } : {}),
    })
  }
  await gitMade('tar-newline', 'A newline in the name field: F10.', [blob('new\nline')], { code: 'control' })
  await gitMade(
    'tar-newline-pax',
    'A newline inside a pax path: F10.',
    [blob('nl/' + 'x'.repeat(60) + '\n' + 'y'.repeat(60))],
    {
      code: 'control',
    },
  )
  await gitMade('tar-collision', 'Strasse.ts and Straße.ts: F16.', [blob('Straße.ts'), blob('Strasse.ts')], {
    code: 'collision',
  })
  await gitMade('tar-ident-diff', 'A .gitattributes with the pattern ident and the setting -diff: allowed.', [
    blob('.gitattributes', 'ident -diff\n'),
    blob('ident'),
  ])
  await gitMade('tar-folders', 'Folders, nested folders and a long folder name: each has a folder record.', [
    blob('a/b/c/d.txt'),
    blob('a/e.txt'),
    blob('F'.repeat(120) + '/' + 'G'.repeat(120) + '/x'),
    blob('z'),
  ])

  // A commit dated after 2242: the global header holds mtime.
  const late = repository(example, 'sha1', '@9999999999 +0000')
  add({
    name: 'tar-date-9999999999',
    about: 'A commit dated @9999999999: the global header holds mtime=9999999999. The reader does not read it.',
    made: 'git archive --format=tar <commit> (GIT_COMMITTER_DATE=@9999999999 +0000)',
    bytes: archive(late.dir, ['--format=tar', '--end-of-options', late.commit]),
    paths: exPaths,
    objects: await objectsAnswer(late.dir, late.commit),
    relation: 'maps',
    pinned,
  })
  const empty = repository([])
  add({
    name: 'tar-empty-tree',
    about: 'The archive of a commit with an empty tree: F17.',
    made: 'git archive --format=tar <commit>',
    bytes: archive(empty.dir, ['--format=tar', '--end-of-options', empty.commit]),
    paths: [],
    objects: await objectsAnswer(empty.dir, empty.commit),
    relation: 'maps',
    refusal: { code: 'empty-folder' },
  })
  const nul = repository([blob('link', new Uint8Array([0x61, 0x62, 0x63, 0, 0x64, 0x65, 0x66]), '120000')])
  add({
    name: 'tar-link-nul',
    about:
      'A link whose target abc NUL def is at most 100 bytes: git archive cuts it at the NUL, so the archive gives another ID. The Git reader refuses the commit (F18).',
    made: 'git archive --format=tar <commit>',
    bytes: archive(nul.dir, ['--format=tar', '--end-of-options', nul.commit]),
    paths: [enc.encode('link')],
    objects: await objectsAnswer(nul.dir, nul.commit),
  })
  const longNul = concat(enc.encode('abc'), new Uint8Array([0]), enc.encode('d'.repeat(120)))
  const nulPax = repository([blob('link', longNul, '120000')])
  add({
    name: 'tar-link-nul-pax',
    about:
      'A link target of 124 bytes with a NUL byte: git archive writes it in a pax linkpath, and the reader refuses it (F18).',
    made: 'git archive --format=tar <commit>',
    bytes: archive(nulPax.dir, ['--format=tar', '--end-of-options', nulPax.commit]),
    paths: [enc.encode('link')],
    objects: await objectsAnswer(nulPax.dir, nulPax.commit),
    relation: 'maps',
    refusal: { code: 'link-nul' },
  })
  // A submodule: a folder record with nothing under it.
  const hi = git(ex.dir, ['hash-object', '-w', '--stdin'], enc.encode('hi\n')).toString().trim()
  const subTree = git(
    ex.dir,
    ['mktree', '--missing'],
    enc.encode(`160000 commit ${ex.commit}\tsub\n100644 blob ${hi}\tz\n`),
  )
    .toString()
    .trim()
  const subCommit = git(ex.dir, ['commit-tree', '-m', 'vectors', subTree]).toString().trim()
  add({
    name: 'tar-submodule',
    about: 'A submodule shows as a folder record with nothing under it: T17.',
    made: 'git archive --format=tar <commit of a tree with a submodule>',
    bytes: archive(ex.dir, ['--format=tar', '--end-of-options', subCommit]),
    paths: [enc.encode('sub'), enc.encode('z')],
    objects: await objectsAnswer(ex.dir, subCommit),
    refusal: { code: 'tar-folder', p: 'sub' },
  })
  add({
    name: 'tar-gzip',
    about: 'A compressed archive: T1.',
    made: 'git archive --format=tar.gz <commit>',
    bytes: archive(ex.dir, ['--format=tar.gz', '--end-of-options', ex.commit]),
    paths: exPaths,
    refusal: { code: 'tar-compressed' },
  })

  // Refused archives from the writer and edits of real archives.
  const G = globalHeader(ex.commit)
  const crafted = (name: string, about: string, body: Uint8Array, refusal: TarSpec['refusal'], paths: string[]) =>
    add({
      name,
      about,
      made: 'the Git-like writer',
      bytes: finish(body),
      paths: paths.map((p) => enc.encode(p)),
      refusal,
    })
  const F = (p: string, data = 'hi\n') => entry(w(p, data))
  const raw = (h: Header, data?: Uint8Array) => concat(header(h), data ? pad(data) : new Uint8Array(0))
  const x = (records: Uint8Array) => paxHeader('x', '0'.repeat(40) + '.paxheader', records)
  const rec = (k: string, v: string | Uint8Array) => paxRecord(k, bytesOf(v))
  const nm = (s: string) => enc.encode(s)

  crafted(
    'tar-hardlink',
    'A hard link: T16.',
    concat(G, F('README.md'), raw({ name: nm('same.txt'), type: '1', mode: 0o664, link: nm('README.md') })),
    { code: 'tar-type', p: 'same.txt', detail: 'a hard link' },
    ['README.md', 'same.txt'],
  )
  crafted(
    'tar-chardev',
    'A character device: T16.',
    concat(G, raw({ name: nm('c'), type: '3', mode: 0o664 })),
    { code: 'tar-type', p: 'c', detail: 'a device' },
    ['c'],
  )
  crafted(
    'tar-fifo',
    'A FIFO: T16.',
    concat(G, raw({ name: nm('p'), type: '6', mode: 0o664 })),
    { code: 'tar-type', p: 'p', detail: 'a FIFO' },
    ['p'],
  )
  crafted(
    'tar-gnu-longname',
    'A GNU long name: T16.',
    concat(G, raw({ name: nm('././@LongLink'), type: 'L', mode: 0o644, size: 4 }, nm('abc\0')), F('abc')),
    { code: 'tar-type', p: '././@LongLink', detail: 'a GNU long name' },
    ['././@LongLink', 'abc'],
  )
  crafted(
    'tar-gnu-sparse',
    'A GNU sparse file: T16.',
    concat(G, raw({ name: nm('s'), type: 'S', mode: 0o664 })),
    { code: 'tar-type', p: 's', detail: 'a sparse file' },
    ['s'],
  )
  crafted(
    'tar-type-nul',
    'An entry of type NUL (an old plain file): T16.',
    concat(G, raw({ name: nm('f'), type: '\0', mode: 0o664, size: 3 }, nm('hi\n'))),
    { code: 'tar-type', p: 'f', detail: "an entry of type '\\u{0}'" },
    ['f'],
  )
  crafted(
    'tar-type-7',
    'An entry of type 7: T16.',
    concat(G, raw({ name: nm('f'), type: '7', mode: 0o664 })),
    { code: 'tar-type', p: 'f', detail: "an entry of type '7'" },
    ['f'],
  )
  crafted(
    'tar-pax-mtime',
    'A pax header with mtime: T10.',
    concat(G, x(rec('mtime', '1')), F('f')),
    { code: 'pax-key', detail: 'mtime' },
    ['f'],
  )
  crafted(
    'tar-pax-sparse-name',
    'A pax header with GNU.sparse.name: T10.',
    concat(G, x(rec('GNU.sparse.name', 'evil')), F('f')),
    { code: 'pax-key', detail: 'GNU.sparse.name' },
    ['f'],
  )
  crafted(
    'tar-pax-small-size',
    'A pax header with a size of 1 GiB or less: T10.',
    concat(G, x(rec('size', '3')), F('f')),
    { code: 'pax-key', detail: 'size' },
    ['f'],
  )
  crafted(
    'tar-pax-path-twice',
    'A pax header with path twice: T10.',
    concat(G, x(concat(rec('path', 'a'), rec('path', 'b'))), F('0'.repeat(40) + '.data')),
    { code: 'pax-key', detail: 'path' },
    ['a', 'b'],
  )
  const size8g = paxRecord('size', nm('8589934593'))
  crafted(
    'tar-pax-size-8g',
    'A pax size of 8 GiB + 1 (git archive writes it from 8 GiB): F5 before the data.',
    concat(
      G,
      paxHeader('x', blobId(nm('big')) + '.paxheader', size8g),
      raw({ name: nm('big'), type: '0', mode: 0o664 }),
    ),
    { code: 'file-big' },
    ['big'],
  )
  crafted(
    'tar-global-path',
    'A global header with path: T9.',
    concat(paxHeader('g', 'pax_global_header', rec('path', 'evil')), F('f')),
    { code: 'pax-global' },
    ['f'],
  )
  crafted('tar-global-second', 'A second global header: T9.', concat(G, F('f'), G), { code: 'pax-global' }, ['f'])
  crafted('tar-global-not-first', 'A global header after an entry: T9.', concat(F('f'), G), { code: 'pax-global' }, [
    'f',
  ])
  crafted(
    'tar-global-upper-hex',
    'A global comment in upper-case hex: T9.',
    concat(paxHeader('g', 'pax_global_header', rec('comment', ex.commit.toUpperCase())), F('f')),
    { code: 'pax-global' },
    ['f'],
  )
  crafted(
    'tar-pax-name-differs',
    'A pax path and a ustar name that is not <hex>.data: T14.',
    concat(G, x(rec('path', 'src/a.ts')), F('src/evil.ts')),
    { code: 'pax-name', p: 'src/a.ts' },
    ['src/a.ts', 'src/evil.ts'],
  )
  crafted(
    'tar-pax-linkpath-differs',
    'A pax linkpath and a linkname that is not see <hex>.paxheader: T14.',
    concat(G, x(rec('linkpath', 't'.repeat(120))), raw({ name: nm('l'), type: '2', mode: 0o777, link: nm('evil') })),
    { code: 'pax-name', p: 't'.repeat(120) },
    ['l'],
  )
  crafted(
    'tar-pax-last',
    'A pax header before the end: T13.',
    concat(G, F('f'), x(rec('path', 'g'))),
    { code: 'pax-alone' },
    ['f', 'g'],
  )
  crafted(
    'tar-pax-pax',
    'Two pax headers in a row: T13.',
    concat(G, x(rec('path', 'g')), x(rec('path', 'g')), F('f')),
    { code: 'pax-alone' },
    ['f', 'g'],
  )
  crafted(
    'tar-pax-before-fifo',
    'A pax header before a FIFO: T13.',
    concat(G, x(rec('path', 'g')), raw({ name: nm('p'), type: '6', mode: 0o664 })),
    { code: 'pax-alone' },
    ['g', 'p'],
  )
  crafted(
    'tar-pax-big',
    'A pax header of more than 8 KiB: T11.',
    concat(G, x(rec('path', 'a'.repeat(8200))), F('0'.repeat(40) + '.data')),
    { code: 'pax-big' },
    ['a'.repeat(8200)],
  )
  crafted(
    'tar-global-big',
    'A global header of more than 8 KiB: T11.',
    concat(
      paxHeader('g', 'pax_global_header', concat(rec('comment', ex.commit), rec('mtime', '1'.repeat(8200)))),
      F('f'),
    ),
    { code: 'pax-big' },
    ['f'],
  )
  const badRecord = concat(nm('9 path=ab\n'), nm('5 x=y\n'))
  crafted(
    'tar-pax-record',
    'A pax record whose length is wrong: T12.',
    concat(G, x(badRecord), F('f')),
    { code: 'pax-record' },
    ['f'],
  )
  crafted(
    'tar-pax-record-zero',
    'A pax record length with a leading zero: T12.',
    concat(G, x(nm('010 path=a\n')), F('f')),
    { code: 'pax-record' },
    ['f'],
  )
  crafted(
    'tar-link-size',
    'A link with a size: T15.',
    concat(G, raw({ name: nm('l'), type: '2', mode: 0o777, size: 3, link: nm('f') }, nm('abc'))),
    { code: 'tar-size', p: 'l' },
    ['l'],
  )
  crafted(
    'tar-folder-size',
    'A folder with a size: T15.',
    concat(G, raw({ name: nm('d/'), type: '5', mode: 0o775, size: 3 }, nm('abc')), F('d/f')),
    { code: 'tar-size', p: 'd/' },
    ['d/', 'd/f'],
  )
  crafted(
    'tar-folder-alone',
    'A folder record with nothing under it: T17.',
    concat(G, F('f'), entry(w('sub', '', 'folder'))),
    { code: 'tar-folder', p: 'sub' },
    ['f', 'sub'],
  )
  crafted('tar-twice', 'One path twice: T18.', concat(G, F('f'), F('f')), { code: 'tar-twice', p: 'f' }, ['f'])
  crafted(
    'tar-file-and-folder',
    'A file a and a file a/b: F16 by the collision check (phase 4).',
    concat(G, F('a'), entry(w('a', '', 'folder')), F('a/b')),
    { code: 'collision' },
    ['a', 'a/b'],
  )
  crafted(
    'tar-dot-slash',
    'Paths that start with ./ as tar -cf x.tar . writes them: F14b.',
    concat(G, entry(w('.', '', 'folder')), F('./a')),
    { code: 'dot-part' },
    ['./a'],
  )
  const attributes: [string, string, string][] = [
    ['export-subst', '*.txt export-subst\n', 'export-subst'],
    ['text eol=crlf', '* text eol=crlf\n', 'text'],
    ['eol=crlf after a CR', '*.txt\reol=crlf\n', 'eol'],
    ['export-ignore after a CR', '*.md\rexport-ignore\n', 'export-ignore'],
    ['a macro', '[attr]mine filter=x\n', 'filter'],
    ['an unset ident', 'a.txt -ident\n', 'ident'],
  ]
  for (const [what, text, attr] of attributes)
    crafted(
      'tar-attributes-' + what.replaceAll(' ', '-').replaceAll('=', '-'),
      'A .gitattributes with ' + what + ': T19.',
      concat(G, F('.gitattributes', text), F('a.txt')),
      { code: 'tar-attributes', p: '.gitattributes', detail: attr },
      ['.gitattributes', 'a.txt'],
    )
  crafted(
    'tar-attributes-link',
    'A link named .gitattributes: T19.',
    concat(G, entry(w('d/.gitattributes', 'drop.txt', 'link')), F('d/drop.txt')),
    { code: 'tar-attributes', p: 'd/.gitattributes', detail: 'attributes through a link' },
    ['d/.gitattributes', 'd/drop.txt'],
  )
  crafted(
    'tar-attributes-big',
    'A .gitattributes of more than 64 KiB: T19.',
    concat(G, F('.gitattributes', '#'.repeat(65537))),
    { code: 'tar-attributes', p: '.gitattributes', detail: 'a file over 64 KiB' },
    ['.gitattributes'],
  )
  const gnuMagic = F('f')
  gnuMagic.set(nm('ustar  \0'), 257)
  crafted('tar-gnu-magic', 'A header with the GNU magic: T6.', concat(G, gnuMagic), { code: 'tar-magic' }, ['f'])
  const base256 = header({ name: nm('f'), type: '0', mode: 0o664, size: 3 })
  base256.set([0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3], 124)
  base256.set(nm('        '), 148)
  base256.set(
    nm(
      oct(
        base256.reduce((s, b) => s + b, 0),
        7,
      ) + '\0',
    ),
    148,
  )
  crafted(
    'tar-base256',
    'A size in the base-256 form: T8.',
    concat(G, base256, pad(nm('hi\n'))),
    { code: 'tar-number' },
    ['f'],
  )
  const nine = header({ name: nm('f'), type: '0', mode: 0o664 })
  nine.set(nm('0000669\0'), 100)
  nine.set(nm('        '), 148)
  nine.set(
    nm(
      oct(
        nine.reduce((s, b) => s + b, 0),
        7,
      ) + '\0',
    ),
    148,
  )
  crafted('tar-mode-digit-9', 'A mode with the digit 9: T8.', concat(G, nine), { code: 'tar-number' }, ['f'])
  crafted(
    'tar-zero-gap',
    'A zero block between two entries: T3.',
    concat(G, F('a'), new Uint8Array(BLOCK), F('b')),
    { code: 'tar-zero' },
    ['a', 'b'],
  )

  const edit = (name: string, about: string, bytes: Uint8Array, refusal: TarSpec['refusal'], length?: number) =>
    add({
      name,
      about,
      made: 'an edit of the archive of tar-example',
      bytes,
      paths: exPaths,
      refusal,
      ...(length ? { length } : {}),
    })
  const sum = exArchive.slice()
  sum[1024 + 148] = sum[1024 + 148]! ^ 1
  edit('tar-checksum', 'One byte of a checksum changed: T7.', sum, { code: 'tar-checksum' })
  edit(
    'tar-cut-data',
    'The archive cut inside the data of a file (then zeros): T5.',
    concat(exArchive.subarray(0, 1024 + 512 + 100), new Uint8Array(412)),
    { code: 'tar-cut' },
  )
  let lastData = exArchive.length
  while (exArchive[lastData - 1] === 0) lastData--
  const endAt = Math.ceil(lastData / BLOCK) * BLOCK
  edit(
    'tar-one-zero-block',
    'Only one zero block after the last entry: T5.',
    concat(exArchive.subarray(0, endAt), new Uint8Array(BLOCK)),
    { code: 'tar-cut' },
  )
  edit('tar-no-end', 'No zero block after the last entry: T5.', exArchive.subarray(0, endAt), { code: 'tar-cut' })
  const after = exArchive.slice()
  after[after.length - 1] = 1
  edit('tar-bytes-after-end', 'A byte that is not zero after the end mark: T4.', after, { code: 'tar-after-end' })
  edit('tar-length-not-512', 'A length that is not a multiple of 512: T2.', concat(exArchive, new Uint8Array(100)), {
    code: 'tar-length',
  })
  edit(
    'tar-big',
    'A length of 5 GiB + 512 bytes (zeros after the example): T20 before any read.',
    exArchive,
    { code: 'tar-big' },
    2 ** 32 + 2 ** 30 + 512,
  )
  edit(
    'tar-not-big',
    'The example with zeros up to 5 GiB: allowed (the length is not the limit).',
    exArchive,
    undefined,
    2 ** 32 + 2 ** 30,
  )

  // The tar details that the mapping fixes (tree1.md, 'The mapping'; agreed with the reader of the site).
  /** A copy of a header with these fields, and the checksum written as `sum` writes it. */
  const rewrite = (block: Uint8Array, fields: [number, string][], checksum: (n: number) => string) => {
    const h = block.slice(0, BLOCK)
    for (const [at, text] of fields) h.set(Buffer.from(text, 'latin1'), at)
    h.set(nm('        '), 148)
    h.set(Buffer.from(checksum(h.reduce((s, b) => s + b, 0)), 'latin1'), 148)
    return h
  }
  // README.md is the first entry of the example, after the global header and its body.
  const readmeAt = 2 * BLOCK
  const numbers = exArchive.slice()
  numbers.set(
    rewrite(
      exArchive.subarray(readmeAt),
      [
        [100, ' 664 777'],
        [124, '3\u00007777777777'],
      ],
      (n) => oct(n, 6) + '\0 ',
    ),
    readmeAt,
  )
  add({
    name: 'tar-numbers-end',
    about:
      'The header of README.md with the mode " 664 777" (a leading space, then the digits up to a space), the size "3" NUL "7777777777" (the digits up to a NUL, then bytes) and a checksum of six digits, NUL and a space: each number ends at its first NUL or space.',
    made: 'an edit of the archive of tar-example',
    bytes: numbers,
    paths: exPaths,
    objects: exObjects,
    relation: 'maps',
    pinned,
  })
  add({
    name: 'tar-pax-empty',
    about: 'A pax header with a body of zero length before README.md: allowed, it changes nothing.',
    made: 'the Git-like writer',
    bytes: finish(
      concat(
        globalHeader(ex.commit),
        paxHeader('x', exItems[0]!.id + '.paxheader', new Uint8Array(0)),
        ...exItems.map(entry),
      ),
    ),
    paths: exPaths,
    objects: exObjects,
    relation: 'maps',
    pinned,
  })
  crafted(
    'tar-global-empty',
    'A global header with a body of zero length: T9.',
    concat(paxHeader('g', 'pax_global_header', new Uint8Array(0)), F('f')),
    { code: 'pax-global' },
    ['f'],
  )
  const longPath = 'p/' + 'q'.repeat(1023)
  crafted(
    'tar-limits-path-before-size',
    'One member with a pax path of 1025 bytes and a pax size of 8 GiB + 1: F4 comes before F5 and F6.',
    concat(
      G,
      x(concat(rec('path', longPath), size8g)),
      raw({ name: nm('0'.repeat(40) + '.data'), type: '0', mode: 0o664 }),
    ),
    { code: 'path-long' },
    [longPath],
  )
  crafted(
    'tar-attributes-path-order',
    'Two .gitattributes with different settings: b/ (export-ignore) comes first in the archive, a/ (ident) first in the order of the paths. T19 names a/.gitattributes.',
    concat(G, F('b/.gitattributes', '* export-ignore\n'), F('b/x'), F('a/.gitattributes', '* ident\n'), F('a/x')),
    { code: 'tar-attributes', p: 'a/.gitattributes', detail: 'ident' },
    ['b/.gitattributes', 'b/x', 'a/.gitattributes', 'a/x'],
  )
  // Git reads a quoted pattern up to its closing quote, and it skips a UTF-8 BOM at the start of the file.
  const quoted: [string, string, string][] = [
    ['a quoted pattern then eol=crlf', '"*.txt"eol=crlf\n', 'eol'],
    ['a quoted pattern then export-ignore', '"*.md"export-ignore\n', 'export-ignore'],
    ['a quoted pattern, a TAB, ident', '"*.dat"\tident\n', 'ident'],
    ['a BOM and a quoted pattern then eol=crlf', '\uFEFF"*.txt"eol=crlf\n', 'eol'],
    ['a BOM then eol=crlf', '\uFEFF*.txt eol=crlf\n', 'eol'],
    ['an escaped quote in the pattern then filter', '"a\\"b"filter=x\n', 'filter'],
    ['no closing quote, so eol=crlf is a setting', '"*.txt eol=crlf\n', 'eol'],
  ]
  for (const [what, text, attr] of quoted)
    crafted(
      'tar-attributes-' + what.replaceAll(',', '').replaceAll(' ', '-').replaceAll('=', '-'),
      'A .gitattributes with ' + what + ': T19.',
      concat(G, F('.gitattributes', text), F('a.txt')),
      { code: 'tar-attributes', p: '.gitattributes', detail: attr },
      ['.gitattributes', 'a.txt'],
    )
  const allowedAttributes: [string, string][] = [
    ['the setting inside the quoted pattern', '"a eol=crlf"\n'],
    ['a BOM then a comment', '\uFEFF# *.txt eol=crlf\n'],
  ]
  for (const [what, text] of allowedAttributes)
    crafted(
      'tar-attributes-allowed-' + what.replaceAll(' ', '-'),
      'A .gitattributes with ' + what + ': no setting, so the archive gives an ID.',
      concat(G, F('.gitattributes', text), F('a.txt')),
      undefined,
      ['.gitattributes', 'a.txt'],
    )
  // Git reads a line as a C string: the line ends at its first NUL, and the lines after it are read from a file in
  // the work folder. An octal escape of a quoted pattern needs a first digit of 0 to 3.
  const cut: [string, string, string][] = [
    ['export-ignore before a NUL', '*.md export-ignore\0\n', 'export-ignore'],
    ['ident on the line after a NUL', '*.md diff\0 export-ignore\n*.txt ident\n', 'ident'],
    ['an octal escape in the pattern then eol=crlf', '"\\101"eol=crlf\n', 'eol'],
  ]
  for (const [what, text, attr] of cut)
    crafted(
      'tar-attributes-' + what.replaceAll(' ', '-').replaceAll('=', '-'),
      'A .gitattributes with ' + what + ': T19.',
      concat(G, F('.gitattributes', text), F('a.txt')),
      { code: 'tar-attributes', p: '.gitattributes', detail: attr },
      ['.gitattributes', 'a.txt'],
    )
  const allowedCut: [string, string][] = [
    ['export-ignore after a NUL', '*.txt\0 export-ignore\n'],
    ['a NUL in the quoted pattern', '"a\0"eol=crlf\n'],
    ['the octal escape 400 in the pattern', '"\\400"eol=crlf\n'],
    ['an unknown escape in the pattern', '"a\\x"eol=crlf\n'],
  ]
  for (const [what, text] of allowedCut)
    crafted(
      'tar-attributes-allowed-' + what.replaceAll(' ', '-'),
      'A .gitattributes with ' + what + ': no setting, so the archive gives an ID.',
      concat(G, F('.gitattributes', text), F('a.txt')),
      undefined,
      ['.gitattributes', 'a.txt'],
    )
  return out
}

// ---------------------------------------------------------------------------------------------------------------

async function make(): Promise<string> {
  const valid = []
  for (const spec of VALID) valid.push(await treeCase(spec))
  const example = valid[0]!.expect as { id: string }
  if (example.id !== 'tree1:bd5c5012d0f1fd9228b4f2ee328a1bb60e537defc0197cbd2175ca47046c3d38')
    fail('The example does not give the ID of the guide.')
  const refused = []
  for (const spec of REFUSED) refused.push(await treeCase(spec))
  const names = new Set<string>()
  const tar = []
  for (const spec of await tarSpecs()) {
    if (names.has(spec.name)) fail('Two cases have the name ' + spec.name)
    names.add(spec.name)
    tar.push(await tarCase(spec))
  }
  for (const c of [...valid, ...refused]) {
    if (names.has(c.name)) fail('Two cases have the name ' + c.name)
    names.add(c.name)
  }
  const vectors = {
    version: 1,
    about:
      'Vectors of tree1 (docs/packages/protocol/tree1.md). An entry is {p, m, b} (path and blob in hex, the Git mode) or {p, m, s, h} (the size and the hex SHA-256 of a blob that is not here). A listing item may have no size. many: {count, pad} is count entries; path i is the decimal i with zeros in front to pad digits, mode 100644, an empty blob. form "tree": the entries of treeId (expect {id, record} or {code, text}); form "listing": the items of treeListingFault in walk order (an item of mode 40000 is a folder). needs: "normalize" when a path holds a byte of 0x80 or more, "fold" when a reader that folds only A to Z gives another answer; a reader that lacks one reports the case as skipped, never as passed. keys: the hex of the UTF-8 of the fold key of each colliding path or folder. tar: {length, base64}, the bytes up to the last block that is not zero, then zeros up to length; expect {entries, id} or {code, text}; objects: the answer of the Git objects of an archive that git archive made. unicodeData: the SHA-256 of the data keys of packages/protocol/data/unicode-16.0.0.json.',
    unicodeData: UNICODE_DATA_SHA256,
    valid,
    refused,
    tar,
  }
  return JSON.stringify(vectors, null, 2) + '\n'
}

function formatFile(path: string): void {
  const run = spawnSync('pnpm', ['exec', 'oxfmt', '--config', '.oxfmtrc.json', path], { cwd: ROOT, encoding: 'utf8' })
  if (run.status !== 0) fail('oxfmt failed: ' + run.stderr + run.stdout)
}

const mode = process.argv[2] ?? 'write'
try {
  const text = await make()
  if (mode === 'write') {
    writeFileSync(join(ROOT, OUT), text)
    formatFile(OUT)
    process.stdout.write('written to ' + OUT + '\n')
  } else if (mode === 'test') {
    const scratch = mkdtempSync(join(tmpdir(), 'tree1-check-'))
    const copy = join(scratch, 'tree1-v1.json')
    writeFileSync(copy, text)
    const run = spawnSync('pnpm', ['exec', 'oxfmt', '--config', join(ROOT, '.oxfmtrc.json'), copy], {
      cwd: ROOT,
      encoding: 'utf8',
    })
    if (run.status !== 0) fail('oxfmt failed: ' + run.stderr)
    const equal = readFileSync(copy).equals(readFileSync(join(ROOT, OUT)))
    rmSync(scratch, { recursive: true, force: true })
    process.stdout.write(equal ? 'equal\n' : 'differs\n')
    if (!equal) process.exitCode = 1
  } else fail('Use write or test.')
} finally {
  rmSync(HOME, { recursive: true, force: true })
}
