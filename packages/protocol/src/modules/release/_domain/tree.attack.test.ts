import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { HFS_IGNORABLE } from '../_constants/unicode-16.ts'
import {
  attributesFault,
  foldKey,
  showPath,
  sortListing,
  TreeFault,
  treeId,
  treeListingFault,
  type TreeEntry,
  type TreeListingItem,
} from './tree.ts'

/**
 * Attacks on the pure function (the guide docs/packages/protocol/tree1.md, 'The record', 'The rules of the paths' and
 * 'The fold key'): each case here once passed when it must not, or had no test.
 */

const encoder = new TextEncoder()
const bytes = (text: string) => encoder.encode(text)
const sha = (data: string | Uint8Array) => new Uint8Array(createHash('sha256').update(data).digest())
const entry = (path: string | Uint8Array, mode = '100644', data = ''): TreeEntry => ({
  path: typeof path === 'string' ? bytes(path) : path,
  mode,
  size: Buffer.byteLength(data),
  sha256: sha(data),
})
const item = (path: string | Uint8Array, mode = '100644', size: number | null = 0): TreeListingItem => ({
  path: typeof path === 'string' ? bytes(path) : path,
  mode,
  size,
})
const code = (...paths: string[]) => treeListingFault(sortListing(paths.map((p) => item(p))))?.code ?? null
const read = (text: string | Uint8Array) => attributesFault(typeof text === 'string' ? bytes(text) : text)
const cp = (c: number) => String.fromCodePoint(c)

describe('attributesFault reads a line as Git reads it', () => {
  // Git 2.56.1, check-attr and archive: `"*.txt"eol=crlf` gives a.txt CRLF, `"*.md"export-ignore` drops b.md,
  // a UTF-8 BOM at the start is skipped. A token split alone missed each of these.
  it('reads the attributes right after the closing quote of a quoted pattern', () => {
    expect(read('"*.txt"eol=crlf\n')).toBe('eol')
    expect(read('"*.md"export-ignore\n')).toBe('export-ignore')
    expect(read('"c d"ident\n')).toBe('ident')
    expect(read('\t"*.txt"-text\n')).toBe('text')
    expect(read('"*.t\\170t"filter=x\n')).toBe('filter')
    expect(read('"a\\"b"export-subst\n')).toBe('export-subst')
    expect(read('"*.txt" eol=crlf\n')).toBe('eol')
  })

  it('skips a UTF-8 BOM at the start of the file', () => {
    expect(read(new Uint8Array([0xef, 0xbb, 0xbf, ...bytes('"*.txt"eol=crlf\n')]))).toBe('eol')
    expect(read(new Uint8Array([0xef, 0xbb, 0xbf, ...bytes('# text\n')]))).toBeNull()
  })

  it('reads a pattern that Git does not unquote up to the first blank, as Git does', () => {
    // Git: an escape that it refuses or no closing quote leaves the pattern up to the first blank.
    expect(read('"*.t\\qxt"eol=crlf\n')).toBeNull()
    expect(read('"*.txt\n')).toBeNull()
    expect(read('"*.t\\qxt" eol=crlf\n')).toBe('eol')
    expect(read('"*.txt"#eol=crlf\n')).toBeNull()
  })
})

describe('the order of the checks inside phase 2', () => {
  it('gives F12 before F13 when one path holds both', () => {
    // U+0378 is unassigned; e + U+0301 is not NFC.
    expect(code('é͸')).toBe('unassigned')
    expect(code('͸/é')).toBe('unassigned')
  })

  it('gives the first item in listing order when a listing is not sorted', () => {
    const listing = [item('b\u0001'), item('a\\')]
    expect(treeListingFault(listing)?.code).toBe('control')
    expect(treeListingFault(listing.toReversed())?.code).toBe('backslash')
  })
})

describe('F19 uses the fold key for a device name', () => {
  it('refuses a device name that only the fold key shows', () => {
    // HFS+ ignorables drop out of the fold key: a check of the lower case alone passes these.
    for (const name of ['CO‌N', 'c‍on', 'NUL﻿.txt', '‪aux.a.b']) expect([name, code(name)]).toEqual([name, 'windows-name'])
    // Fullwidth letters are not folded to ASCII, so a fullwidth CON is not a device name and is allowed.
    expect(code('ＣＯＮ')).toBeNull()
  })
})

describe('F17 in a listing in walk order', () => {
  it('refuses a folder whose next item is under another folder of the same length', () => {
    const listing = [item('a', '40000', null), item('b', '40000', null), item('b/x')]
    expect(treeListingFault(listing)).toEqual({
      code: 'empty-folder',
      text: 'The folder a is empty in Git. A checkout cannot hold an empty folder. Remove it in Git, commit, and sign again.',
    })
    expect(treeListingFault([item('a', '40000', null), item('b/x')])?.code).toBe('empty-folder')
  })
})

describe('the 16 code points that HFS+ ignores', () => {
  it('folds each one away at the start, in the middle and at the end of a name', () => {
    expect(HFS_IGNORABLE.size).toBe(16)
    for (const c of HFS_IGNORABLE) {
      const x = cp(c)
      for (const name of [x + 'ab', 'a' + x + 'b', 'ab' + x]) {
        expect(foldKey(name)).toBe('ab')
        expect([c, name, code('ab', name)]).toEqual([c, name, 'collision'])
        expect([c, name, code('d/' + name + '/x', 'd/ab/y')]).toEqual([c, name, 'collision'])
      }
      // Alone it is allowed; showPath escapes it.
      expect(code(x)).toBeNull()
      expect(showPath(bytes(x))).toBe('\\u{' + c.toString(16).toUpperCase() + '}')
      for (const git of ['.' + x + 'git', '.g' + x + 'it', '.git' + x, '.gitmodules' + x, x + '.gitmodules'])
        expect([c, git, code(git + '/x')]).toEqual([c, git, 'git-name'])
    }
  })

  it('does not fold the other Default_Ignorable code points', () => {
    for (const c of [0x00ad, 0x034f, 0x115f, 0x180b, 0x200b, 0x2060, 0xfe00, 0xffa0]) {
      expect(code('ab', 'a' + cp(c) + 'b')).toBeNull()
      expect(code('.g' + cp(c) + 'it/x')).toBeNull()
    }
  })
})

describe('each spelling of .git and .gitmodules', () => {
  it('refuses the spellings that a disk reads as .git or .gitmodules', () => {
    for (const name of [
      '.git',
      '.GIT',
      '.gIt',
      '.gıt',
      '.GıT',
      '.gitmodules',
      '.GITMODULES',
      '.gitmoduleſ',
      '.GITMODULEſ',
      '.gıtmodules',
      '.git.',
      '.git . ',
      '.gitmodules. .',
      '.git:x',
      '.gitmodules::$DATA',
      'GIT~1',
      'git~9',
      'GITMOD~1',
      'GI7EBA~1',
      'git~01',
    ])
      expect([name, code(name + '/x')]).toEqual([name, 'git-name'])
  })

  it('allows the names that no disk reads so', () => {
    for (const name of ['.gİt', '.ǵit', 'git', '.git~1', 'git~', 'git~a', '.gitx', 'x.git', '.gitmodule', '.ｇｉｔ'])
      expect([name, code(name + '/x')]).toEqual([name, null])
  })
})

describe('no two trees share an ID, and no tree has two', () => {
  it('gives each of these near trees its own ID', async () => {
    const trees: TreeEntry[][] = [
      [entry('a', '100644', 'x')],
      [entry('a', '120000', 'x')],
      [entry('a', '100755', 'x')],
      [entry('a', '100644', '')],
      [entry('b', '100644', '')],
      [entry('a', '100644', ''), entry('b', '100644', '')],
      [entry('a/b', '100644', '')],
      [entry('a b', '100644', '')],
      [entry('ab', '100644', '')],
      [entry('a', '100644', 'x'), entry('ab', '100644', '')],
      [entry('a', '100644', 'xa'), entry('b', '100644', '')],
      [entry('\u{FEFF}a', '100644', '')],
      [entry('a\u{E000}', '100644', '')],
    ]
    const ids = new Set<string>()
    for (const t of trees) ids.add(await treeId(t))
    expect(ids.size).toBe(trees.length)
  })

  it('gives one ID for one tree, whatever object the caller passes', async () => {
    const a = [entry('a', '100644', 'x'), entry('b', '120000', 'a')]
    const b = a.map((e) => ({ ...e, path: Buffer.from(e.path), sha256: Buffer.from(e.sha256) }))
    expect(await treeId(b)).toBe(await treeId(a))
  })

  it('refuses a folder entry in treeId with F3, and an unsorted list with F15', async () => {
    await expect(treeId([entry('a', '40000')])).rejects.toBeInstanceOf(TreeFault)
    await expect(treeId([entry('b'), entry('a')])).rejects.toMatchObject({ code: 'order' })
    await expect(treeId([entry('a'), entry('a', '120000')])).rejects.toMatchObject({ code: 'order' })
  })
})

describe('code points at the edges of the data', () => {
  it('refuses each of the 66 noncharacters and allows each private-use plane at its edges', () => {
    for (let p = 0; p <= 0x10; p++)
      for (const c of [p * 0x10000 + 0xfffe, p * 0x10000 + 0xffff]) expect(code('a' + cp(c))).toBe('unassigned')
    for (let c = 0xfdd0; c <= 0xfdef; c++) expect(code('a' + cp(c))).toBe('unassigned')
    for (const c of [0xe000, 0xf8ff, 0xf0000, 0xffffd, 0x100000, 0x10fffd]) expect(code('a' + cp(c))).toBeNull()
    expect(code('a�')).toBeNull()
    expect(code('a\u{16D67}')).toBeNull()
    expect(code('a࢏')).toBe('unassigned')
  })

  it('refuses every C0 and C1 control with F10, and a byte form of a surrogate or an overlong form with F8', () => {
    for (let c = 0; c <= 0x9f; c++) {
      if ((c >= 0x20 && c < 0x7f) || c === 0x2f) continue
      expect([c, code('a' + cp(c))]).toEqual([c, 'control'])
    }
    for (const b of [
      [0xc0, 0xaf],
      [0xc1, 0xbf],
      [0xe0, 0x80, 0xaf],
      [0xf0, 0x80, 0x80, 0xaf],
      [0xed, 0xa0, 0x80],
      [0xed, 0xbf, 0xbf],
      [0xf4, 0x90, 0x80, 0x80],
      [0xf5, 0x80, 0x80, 0x80],
    ])
      expect(treeListingFault([item(new Uint8Array([0x61, ...b]))])?.code).toBe('utf8')
  })
})
