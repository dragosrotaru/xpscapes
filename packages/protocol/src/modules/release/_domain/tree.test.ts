import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { caseItems, type VectorFile } from '../../../../conformance/tree1/independent.ts'
import { cBytes, cInt, cList, cRecord, cStr, encodeCanonical } from '../../canonical/_domain/canonical.ts'
import {
  attributesFault,
  encodeTree,
  showPath,
  sortListing,
  TREE_ID,
  TREE_LIMITS,
  treeFaultText,
  TreeFault,
  treeId,
  treeListingFault,
  type TreeEntry,
  type TreeListingItem,
} from './tree.ts'

const encoder = new TextEncoder()
const bytes = (text: string) => encoder.encode(text)
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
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
const files = (...paths: string[]) => paths.map((p) => item(p))
const fault = (listing: TreeListingItem[]) => treeListingFault(listing)

const EXAMPLE = [
  entry('README.md', '100644', 'hi\n'),
  entry('link', '120000', 'README.md'),
  entry('run.sh', '100755', '#!/bin/sh\n'),
  entry('same.txt', '100644', 'README.md'),
]
const EXAMPLE_HEX =
  '28363a73747265653128383a6b656e7472696573282831303a74524541444d452e6d64323a746633333a62' +
  '98ea6e4f216f2fb4b69fff9b3a44842c38686ca685f3f55dc48c5d3fb1107be4393a6900000000000000032928353a746c696e6b323a746c' +
  '33333a62b335630551682c19a781afebcf4d07bf978fb1f8ac04c6bf87428ed5106870f5393a6900000000000000092928373a7472756e' +
  '2e7368323a747833333a62a8076d3d28d21e02012b20eaf7dbf75409a6277134439025f282e368e3305abf393a69000000000000000a29' +
  '28393a7473616d652e747874323a746633333a62b335630551682c19a781afebcf4d07bf978fb1f8ac04c6bf87428ed5106870f5393a69' +
  '000000000000000929292928323a6b76393a6900000000000000012929'
const EXAMPLE_ID = 'tree1:bd5c5012d0f1fd9228b4f2ee328a1bb60e537defc0197cbd2175ca47046c3d38'

/**
 * The size of the record by the rule of the guide (docs/packages/protocol/tree1.md, 'The record'): 41 + the sum
 * of 55 + L + digits(L + 1).
 */
const recordSize = (lengths: number[]) => lengths.reduce((n, l) => n + 55 + l + String(l + 1).length, 41)

const TEXT = {
  entries: 'The tree has more than 100000 entries (files and folders).',
  emptyTree: 'The tree of the commit is empty. A release must hold files.',
  windows: (p: string) =>
    'The path ' +
    p +
    ' has a part that Windows cannot hold: one of < > : " | ? *, a dot or space at its end, or a device name such' +
    ' as CON or COM1.',
  git: (p: string) => 'The path ' + p + ' has a part that a disk can read as .git or .gitmodules.',
  collision: (p: string, q: string) =>
    'The paths ' +
    p +
    ' and ' +
    q +
    ' are one path on a disk that ignores case, the Unicode form or some invisible characters.',
}

const tree = (a: string, b: string) => fault(sortListing(files(a, b)))?.code ?? null
const timed = <T>(run: () => T): [T, number] => {
  const start = performance.now()
  const out = run()
  return [out, performance.now() - start]
}
const show = (b: number[] | string) => showPath(typeof b === 'string' ? bytes(b) : new Uint8Array(b))
const read = (text: string) => attributesFault(bytes(text))

/** A path of 1000 bytes in five parts. */
const thousand = (i: number) =>
  String(i).padStart(6, '0') + ['a', 'b', 'c'].map((c) => '/' + c.repeat(250)).join('') + '/' + 'd'.repeat(240)

afterEach(() => {
  vi.restoreAllMocks()
})

describe('tree1 record and ID', () => {
  it('gives the bytes and the ID of the example of the guide', async () => {
    const record = encodeTree(EXAMPLE)
    expect(record.length).toBe(293)
    expect(hex(record)).toBe(EXAMPLE_HEX)
    expect(await treeId(EXAMPLE)).toBe(EXAMPLE_ID)
    expect(EXAMPLE_ID).toMatch(TREE_ID)
    expect(record.length).toBe(recordSize(EXAMPLE.map((e) => e.path.length)))
  })

  it('writes the exact path bytes into the path atom, a leading U+FEFF too', () => {
    for (const path of [
      new Uint8Array([0xef, 0xbb, 0xbf, 0x61]),
      bytes('a\u{E000}'),
      bytes('\u{1F600}.txt'),
      bytes('ﾁ'),
    ]) {
      const record = encodeTree([{ path, mode: '100644', size: 0, sha256: sha('') }])
      const atom = new Uint8Array([...bytes(String(path.length + 1) + ':t'), ...path])
      expect(hex(record)).toContain(hex(atom))
      expect(record.length).toBe(recordSize([path.length]))
    }
  })

  it('matches the size rule for paths whose length + 1 has more digits', () => {
    for (const n of [1, 8, 9, 98, 99, 998, 999, 1024]) {
      const path = Array.from({ length: n }, (_, i) => (i % 200 === 199 && i !== n - 1 ? '/' : 'a')).join('')
      expect(path.length).toBe(n)
      expect(encodeTree([entry(path)]).length).toBe(recordSize([n]))
    }
  })

  it('refuses an unsorted list, a duplicate, a folder mode and a submodule', async () => {
    const unsorted = [entry('b'), entry('a')]
    await expect(treeId(unsorted)).rejects.toThrow(TreeFault)
    await expect(treeId(unsorted)).rejects.toMatchObject({
      code: 'order',
      text: 'The tree lists a after b. A Git tree lists each path once, in the order of its bytes.',
    })
    await expect(treeId([entry('a'), entry('a')])).rejects.toMatchObject({
      code: 'order',
      text: 'The tree lists a after a. A Git tree lists each path once, in the order of its bytes.',
    })
    await expect(treeId([entry('a', '40000')])).rejects.toMatchObject({
      code: 'mode',
      text: 'The path a has the Git mode 40000. A release holds only the modes 100644, 100755 and 120000.',
    })
    await expect(treeId([entry('a', '160000')])).rejects.toMatchObject({
      code: 'submodule',
      text: 'The path a is a submodule. A release cannot hold a submodule.',
    })
    await expect(treeId([])).rejects.toMatchObject({ code: 'empty-folder', text: TEXT.emptyTree })
  })

  it('sorts by bytes, not by UTF-16 units', async () => {
    const astral = entry('\u{1F600}.txt')
    const privateUse = entry('～.txt')
    expect(sortListing([astral, privateUse])).toEqual([privateUse, astral])
    const input = [privateUse, astral]
    expect(sortListing(input)).not.toBe(input)
    await expect(treeId([astral, privateUse])).rejects.toMatchObject({ code: 'order' })
    expect(await treeId([privateUse, astral])).toMatch(TREE_ID)
  })

  it('needs a 32-byte digest', async () => {
    await expect(treeId([{ ...entry('a'), sha256: new Uint8Array(20) }])).rejects.toThrow(TypeError)
  })
})

/** The reference: the record built as csexp1 nodes and encoded by `encodeCanonical`. `encodeTree` must give its bytes. */
const referenceRecord = (entries: readonly TreeEntry[]) =>
  encodeCanonical(
    cRecord('tree1', {
      entries: cList(
        entries.map((e) =>
          cList([
            cStr(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(e.path)),
            cStr({ '100644': 'f', '100755': 'x', '120000': 'l' }[e.mode]!),
            cBytes(e.sha256),
            cInt(BigInt(e.size)),
          ]),
        ),
      ),
      v: cInt(1n),
    }),
  )

/** A fixed pseudo-random sequence (xorshift32), so that each run checks the same lists. */
function random(seed: number) {
  let x = seed
  return (n: number) => {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    return (x >>> 0) % n
  }
}

describe('encodeTree against the csexp1 builder', () => {
  it('gives the bytes of the builder for the example of the guide', () => {
    expect(hex(encodeTree(EXAMPLE))).toBe(hex(referenceRecord(EXAMPLE)))
    expect(hex(referenceRecord(EXAMPLE))).toBe(EXAMPLE_HEX)
  })

  it('gives the bytes of the builder for each valid vector', () => {
    const vectors = JSON.parse(
      readFileSync(new URL('../../../../test-vectors/tree1-v1.json', import.meta.url), 'utf8'),
    ) as VectorFile
    expect(vectors.valid.length).toBeGreaterThan(10)
    for (const c of vectors.valid) {
      const entries = caseItems(c) as TreeEntry[]
      expect(hex(encodeTree(entries)), c.name).toBe(hex(referenceRecord(entries)))
    }
  })

  it('gives the bytes of the builder for 2 000 random lists', () => {
    const next = random(0x7ee1)
    // One character of each UTF-8 length class: 1, 2, 3 and 4 bytes. None folds to another or makes a device name.
    const letters = ['a', 'b', 'z', '0', '9', '-', '_', 'é', 'ж', 'ש', '中', 'ア', '\u{E000}', '😀', '𝄞', '\u{20000}']
    const modes = ['100644', '100755', '120000']
    const sizes = [0, 1, 255, 256, 65535, 65536, 2 ** 24, 2 ** 30 - 1, 2 ** 30]
    const part = (most: number) => {
      let text = ''
      const length = 1 + next(most)
      for (let i = 0; i < length; i++) text += letters[next(letters.length)]
      return text
    }
    const kinds = new Set<string>()
    const lengths = new Set<number>()
    for (let list = 0; list < 2000; list++) {
      const count = 1 + next(list % 100 === 0 ? 400 : 30)
      const paths = new Map<string, Uint8Array>()
      for (let i = 0; i < count; i++) {
        // A folder name starts with `d` and a file name with a digit, so that no file meets a folder.
        const parts = Array.from({ length: next(4) }, () => 'd' + part(next(3) === 0 ? 60 : 4))
        parts.push(String(i) + part(list % 50 === 0 ? 60 : 8))
        const path = bytes(parts.join('/'))
        if (path.length > TREE_LIMITS.pathBytes) continue
        paths.set(hex(path), path)
      }
      if (list % 10 === 0) {
        // A path of 990 to 1024 bytes, so that the length of its atom has four digits.
        const length = 990 + next(35)
        const path = bytes([...Array<string>(4).fill('y'.repeat(200)), 'q'.repeat(length - 804)].join('/'))
        paths.set(hex(path), path)
      }
      // The files of a tree hold at most 4 GiB together, so a size never takes more than what is left.
      let left = TREE_LIMITS.allBlobBytes
      const entries = sortListing(
        [...paths.values()].map((path) => {
          const sha256 = new Uint8Array(32).map(() => next(256))
          const size = Math.min(left, next(4) === 0 ? sizes[next(sizes.length)]! : next(2 ** 30 + 1))
          left -= size
          return { path, mode: modes[next(modes.length)]!, size, sha256 }
        }),
      )
      expect(treeListingFault(entries)).toBeNull()
      expect(hex(encodeTree(entries))).toBe(hex(referenceRecord(entries)))
      for (const e of entries) {
        kinds.add(e.mode)
        lengths.add(String(e.path.length + 1).length)
      }
    }
    expect([...kinds].toSorted()).toEqual(['100644', '100755', '120000'])
    expect([...lengths].toSorted()).toEqual([1, 2, 3, 4])
  })
})

describe('faults of a listing, each code with its text', () => {
  const cases: [string, TreeListingItem[], string, string][] = [
    ['F1', Array.from({ length: 100001 }, (_, i) => item(String(i).padStart(6, '0'))), 'entries', TEXT.entries],
    [
      'F2',
      [item('sub', '160000', null)],
      'submodule',
      'The path sub is a submodule. A release cannot hold a submodule.',
    ],
    [
      'F3',
      [item('a', '100664')],
      'mode',
      'The path a has the Git mode 100664. A release holds only the modes 100644, 100755 and 120000.',
    ],
    [
      'F4',
      [item('a/'.repeat(512) + 'b')],
      'path-long',
      'The path ' + 'a/'.repeat(512) + 'b is longer than 1024 bytes.',
    ],
    ['F5', [item('big', '100644', 2 ** 30 + 1)], 'file-big', 'The file big is larger than 1 GiB.'],
    [
      'F6',
      [1, 2, 3, 4, 5].map((i) => item('f' + i, '100644', 2 ** 30)),
      'files-big',
      'The files of the tree are larger than 4 GiB together.',
    ],
    [
      'F7',
      Array.from({ length: 16000 }, (_, i) =>
        item(
          String(i).padStart(5, '0') +
            '/' +
            'x'.repeat(250) +
            '/' +
            'y'.repeat(250) +
            '/' +
            'z'.repeat(250) +
            '/' +
            'w'.repeat(250),
        ),
      ),
      'record-big',
      'The record of the tree is larger than 16 MiB.',
    ],
    [
      'F17',
      [item('a', '40000', null), item('b')],
      'empty-folder',
      'The folder a is empty in Git. A checkout cannot hold an empty folder. Remove it in Git, commit, and sign again.',
    ],
    ['F17 empty listing', [], 'empty-folder', TEXT.emptyTree],
    ['F8', [item(new Uint8Array([0x61, 0xe9]))], 'utf8', 'The path a\\xE9 is not UTF-8.'],
    ['F9', [item('/etc/passwd')], 'absolute', 'The path /etc/passwd starts with "/".'],
    ['F10', [item('a\nb')], 'control', 'The path a\\u{A}b holds a control character.'],
    ['F10 DEL', [item('a\u{7F}')], 'control', 'The path a\\u{7F} holds a control character.'],
    ['F10 C1', [item('a\u{85}')], 'control', 'The path a\\u{85} holds a control character.'],
    ['F11', [item('a\\b')], 'backslash', 'The path a\\u{5C}b holds a backslash.'],
    [
      'F12',
      [item('a\u{FDD0}')],
      'unassigned',
      'The path a\u{FDD0} holds a code point that Unicode 16.0 does not assign.',
    ],
    ['F13', [item('cafe\u{301}')], 'nfc', 'The path cafe\u{301} is not in the Unicode form NFC.'],
    ['F14a', [item('a//b')], 'empty-part', 'The path a//b has an empty part.'],
    ['F14a end', [item('a/')], 'empty-part', 'The path a/ has an empty part.'],
    ['F14b', [item('a/../b')], 'dot-part', 'The path a/../b has a part "." or "..".'],
    [
      'F14c',
      [item('a'.repeat(256))],
      'part-long',
      'The path ' + 'a'.repeat(256) + ' has a part longer than 255 bytes.',
    ],
    ['F14d', [item('a/.Git/x')], 'git-name', TEXT.git('a/.Git/x')],
    ['F19', [item('a:b')], 'windows-name', TEXT.windows('a:b')],
    [
      'F15',
      files('b', 'a'),
      'order',
      'The tree lists a after b. A Git tree lists each path once, in the order of its bytes.',
    ],
    ['F16', files('Strasse.ts', 'Straße.ts'), 'collision', TEXT.collision('Straße.ts', 'Strasse.ts')],
  ]
  for (const [name, listing, code, text] of cases)
    it(name + ' ' + code, () => {
      expect(fault(listing)).toEqual({ code, text })
    })

  it('F0: refuses a runtime whose NFC is older than Unicode 16.0', async () => {
    const real = String.prototype.normalize
    vi.spyOn(String.prototype, 'normalize').mockImplementation(function (this: string, form?: string) {
      return this === '\u{16D67}\u{16D67}' ? this : real.call(this, form)
    })
    const text = 'This program knows a Unicode version older than 16.0, so it cannot check the paths of a tree.'
    expect(fault(files('a'))).toEqual({ code: 'unicode', text })
    await expect(treeId([entry('a')])).rejects.toMatchObject({ code: 'unicode', text })
  })

  it('gives the texts of the faults that only a reader finds (F17, F18, F14e)', () => {
    expect(treeFaultText('link-nul', bytes('l'))).toBe(
      'The link l holds a NUL byte in its target. No disk can hold this link.',
    )
    expect(treeFaultText('tree-name', bytes('a/b'))).toBe(
      'A Git tree in a/b holds a name that is empty or holds "/". Git does not make such a tree.',
    )
    expect(treeFaultText('empty-folder', bytes('a/e'))).toBe(
      'The folder a/e is empty in Git. A checkout cannot hold an empty folder. Remove it in Git, commit, and sign again.',
    )
    expect(treeFaultText('empty-folder')).toBe(TEXT.emptyTree)
    expect(treeFaultText('empty-folder', new Uint8Array(0))).toBe(TEXT.emptyTree)
    expect(treeFaultText('mode', bytes('a\u{1B}'), '10\u{1B}[0m')).toBe(
      'The path a\\u{1B} has the Git mode 10\\u{1B}[0m. A release holds only the modes 100644, 100755 and 120000.',
    )
    expect(treeFaultText('order', bytes('a'), bytes('b'))).toBe(
      'The tree lists a after b. A Git tree lists each path once, in the order of its bytes.',
    )
  })

  it('runs the phases in order: a later item fails an earlier phase first', () => {
    // Phase 1 (F5 on the second item) comes before phase 2 (F9 on the first).
    expect(fault([item('/a'), item('b', '100644', 2 ** 30 + 1)])?.code).toBe('file-big')
    // Phase 2 (F11 on the second) comes before phase 3 (order on the first pair).
    expect(fault([item('b'), item('a\\')])?.code).toBe('backslash')
    // Phase 3 comes before phase 4.
    expect(fault([item('b'), item('B'), item('a')])?.code).toBe('order')
    // Inside phase 2, the table order: empty part before dot part, control before backslash and unassigned.
    expect(fault([item('./a//b')])?.code).toBe('empty-part')
    expect(fault([item('\\\u{1}\u{378}')])?.code).toBe('control')
    expect(fault([item('\\\u{378}')])?.code).toBe('backslash')
    expect(fault([item('.git:')])?.code).toBe('git-name')
  })

  it('reads a listing in walk order with its folders', () => {
    expect(fault([item('a-b'), item('a', '40000', null), item('a/x'), item('b', '100755', 3)])).toBeNull()
    expect(fault([item('a', '40000', null), item('ab')])?.code).toBe('empty-folder')
    expect(fault([item('a', '40000', null)])?.code).toBe('empty-folder')
    // Folders count toward F1 once (phase 0 counts items, phase 4 counts files and distinct folders).
    expect(
      fault([item('a', '40000', null), ...files(...Array.from({ length: 99998 }, (_, i) => 'a/' + i).toSorted())]),
    ).toBeNull()
  })

  it('refuses each character, end and device name that Windows cannot hold (F19)', () => {
    const refused = ['a<b', 'a>b', 'a:b', 'a"b', 'a|b', 'a?b', 'a*b', 'x.', 'x ', 'dir./x', 'CON', 'con.txt']
    refused.push('Lpt1', 'com9.a.b', 'nul', 'PRN.md', 'aux.tar.gz', 'COM1', 'lpt9.x', 'x/Con')
    for (const name of refused) expect(fault(files(name))).toEqual({ code: 'windows-name', text: TEXT.windows(name) })
    // The neighbours: com0, conx and the other names are allowed. Full width letters do not fold to ASCII.
    const allowed = ['com0', 'conx', 'com10', 'lpt0', 'console.txt', 'acon', 'a.con', 'x.y', '.x', 'a-b_c', "it's"]
    allowed.push('a b', 'ＣＯＮ', 'con-x.txt')
    for (const name of allowed) expect(fault(files(name))).toBeNull()
  })

  it('refuses a device name with spaces before its dot, CONIN$, CONOUT$ and a superscript digit (F19)', () => {
    const refused = ['CON .txt', 'nul  .tar.gz', 'aux ', 'conin$', 'CONOUT$.log', 'ConIn$ .x']
    refused.push('COM¹', 'lpt².txt', 'Com³ .x', 'LPT¹', 'com²', 'a/lpt³')
    for (const name of refused) expect(fault(files(name))).toEqual({ code: 'windows-name', text: TEXT.windows(name) })
    // A space inside the name, a fourth superscript, two digits or more letters: not a device.
    const allowed = ['com0', 'lpt0', 'conx', 'conin', 'con x.txt', 'com⁴', 'com10', 'conin$x', '$con']
    allowed.push(' con', 'conout', 'conout$$', 'com¹¹', 'lpt⁰', 'com¹x.txt')
    for (const name of allowed) expect(fault(files(name))).toBeNull()
    expect(fault(sortListing(files('com0', 'lpt0', 'conx', 'conin', 'con x.txt', 'com⁴')))).toBeNull()
  })

  it('refuses each Git name (F14d)', () => {
    const names = [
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
      '.GITMODULES.',
      '.gıt',
      'a/.Git/x',
      '.g\u{200C}it/config',
    ]
    for (const x of [
      0x200c, 0x200d, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x206a, 0x206b, 0x206c, 0x206d, 0x206e,
      0x206f, 0xfeff,
    ])
      names.push('.g' + String.fromCodePoint(x) + 'it')
    for (const name of names)
      expect(fault(files(name))).toEqual({ code: 'git-name', text: TEXT.git(showPath(bytes(name))) })
    for (const name of [
      '.gitignore',
      '.github/x',
      'git',
      '.gitx',
      'git~',
      'git~a',
      '.g\u{AD}it',
      '.g\u{2060}it',
      'x.git',
    ])
      expect(fault(files(name))).toBeNull()
  })

  it('allows the names that the rules of the paths allow', () => {
    for (const listing of [
      files('～.txt', '\u{1F600}.txt'),
      files('\u{FEFF}a'),
      files('a\u{E000}'),
      files('ab'),
      files('a\u{200C}b'),
      [item('l', '120000', 9), item('same.txt', '100644', 9)],
      [item('empty', '100644', 0)],
    ])
      expect(fault(listing)).toBeNull()
  })

  it('refuses each collision pair and names the earlier path', () => {
    const pairs: [string, string, string, string][] = [
      ['Strasse.ts', 'Straße.ts', 'Straße.ts', 'Strasse.ts'],
      ['pluginſ/a', 'plugins/b', 'pluginſ/', 'plugins/'],
      ['Ⴀ.txt', 'ა.txt', 'ა.txt', 'Ⴀ.txt'],
      ['ab', 'a\u{200C}b', 'a\\u{200C}b', 'ab'],
      ['a', 'a/b', 'a/', 'a'],
      ['Docs/x', 'docs/y', 'docs/', 'Docs/'],
      ['ἀ\u{307}ι', 'ᾀ\u{307}', 'ᾀ\u{307}', 'ἀ\u{307}ι'],
    ]
    for (const [a, b, p, q] of pairs) {
      const listing = sortListing(files(a, b))
      expect(fault(listing)).toEqual({ code: 'collision', text: TEXT.collision(p, q) })
    }
  })

  it('treats the four Turkish pairs as the ntfs row says (NTFS merges ı with i)', () => {
    expect(tree('i', 'ı')).toBe('collision')
    expect(tree('I', 'ı')).toBe('collision')
    expect(tree('i', 'İ')).toBeNull()
    expect(tree('I', 'İ')).toBeNull()
    expect(tree('i\u{307}', 'İ')).toBe('collision')
  })
})

describe('limits, each at the limit and one above', { timeout: 120000 }, () => {
  it('entries: 100 000 items, then 100 001; files and folders together', () => {
    const at = Array.from({ length: 100000 }, (_, i) => item(String(i).padStart(6, '0')))
    const [ok, ms] = timed(() => fault(at))
    expect(ok).toBeNull()
    expect(ms).toBeLessThan(15000)
    expect(fault([...at, item('999999')])?.code).toBe('entries')
    // 99 999 files and one folder are 100 000 entries; one more file is over.
    const under = Array.from({ length: 99999 }, (_, i) => item('d/' + String(i).padStart(5, '0')))
    expect(fault(under)).toBeNull()
    expect(fault([...under, item('e')])).toEqual({ code: 'entries', text: TEXT.entries })
  })

  it('checks collisions on 100 000 entries in linear time (phase 4: 1.6 s on the bench)', () => {
    // 99 955 files under a chain of 45 folders: 100 000 entries, paths of 95 bytes.
    const chain = 'a/'.repeat(45)
    const listing = Array.from({ length: 99955 }, (_, i) => item(chain + String(i).padStart(5, '0')))
    const [ok, ms] = timed(() => fault(listing))
    expect(ok).toBeNull()
    expect(ms).toBeLessThan(15000)
    // The deepest chain that the record limit lets through: 15 000 files under 505 folders.
    const deep = 'a/'.repeat(505)
    const long = Array.from({ length: 15000 }, (_, i) => item(deep + String(i).padStart(5, '0')))
    const [ok2, ms2] = timed(() => fault(long))
    expect(ok2).toBeNull()
    expect(ms2).toBeLessThan(15000)
    // A collision at the end of the 100 000 entries: 99 953 files, then Zz and zz.
    const clash = [...listing.slice(0, 99953), item(chain + 'Zz'), item(chain + 'zz')]
    const [found, ms3] = timed(() => fault(clash))
    expect(found).toEqual({ code: 'collision', text: TEXT.collision(chain + 'zz', chain + 'Zz') })
    expect(ms3).toBeLessThan(15000)
  })

  it('path bytes: 1024, then 1025', () => {
    const path = ('p'.repeat(204) + '/').repeat(5).slice(0, 1024)
    expect(path.length).toBe(1024)
    expect(fault(files(path))).toBeNull()
    expect(fault(files(path + 'r'))?.code).toBe('path-long')
  })

  it('part bytes: 255, then 256, in bytes not characters', () => {
    expect(fault(files('a'.repeat(255)))).toBeNull()
    expect(fault(files('é'.repeat(127) + 'a'))).toBeNull()
    expect(fault(files('é'.repeat(128)))?.code).toBe('part-long')
    expect(fault(files('\u{1F600}'.repeat(63) + 'abc'))).toBeNull()
    expect(fault(files('\u{1F600}'.repeat(64)))?.code).toBe('part-long')
  })

  it('blob bytes: 2^30, then 2^30 + 1; all blob bytes: 2^32, then 2^32 + 1', () => {
    expect(fault([item('a', '100644', 2 ** 30)])).toBeNull()
    expect(fault([item('a', '100644', 2 ** 30 + 1)])?.code).toBe('file-big')
    const four = [1, 2, 3, 4].map((i) => item('f' + i, '100644', 2 ** 30))
    expect(fault(four)).toBeNull()
    expect(fault([...four, item('f5', '100644', 1)])?.code).toBe('files-big')
    expect(fault([...four, item('f5', '100644', null)])).toBeNull()
  })

  it('record bytes: exactly 16 MiB, then one byte more', () => {
    // 15 842 paths of 1000 bytes add 1059 bytes each; one path of 439 bytes adds 497: 16 777 216 in all.
    const listing = Array.from({ length: 15842 }, (_, i) => item(thousand(i)))
    const last = 'z/' + 'e'.repeat(250) + '/' + 'f'.repeat(186)
    expect(last.length).toBe(439)
    expect(recordSize([...listing.map((x) => x.path.length), 439])).toBe(TREE_LIMITS.recordBytes)
    const [ok, ms] = timed(() => fault([...listing, item(last)]))
    expect(ok).toBeNull()
    expect(ms).toBeLessThan(15000)
    expect(fault([...listing, item(last + 'g')])?.code).toBe('record-big')
    const record = encodeTree([...listing, item(last)].map((x) => ({ ...x, size: 0, sha256: sha('') })))
    expect(record.length).toBe(TREE_LIMITS.recordBytes)
  })

  it('names the limits of the guide', () => {
    expect(TREE_LIMITS).toEqual({
      entries: 100000,
      pathBytes: 1024,
      partBytes: 255,
      blobBytes: 1073741824,
      allBlobBytes: 4294967296,
      recordBytes: 16777216,
      attributesBytes: 65536,
      paxBytes: 8192,
      tarBytes: 5368709120,
    })
    expect(TREE_ID.test('tree1:' + 'a'.repeat(64))).toBe(true)
    expect(TREE_ID.test('tree1:' + 'A'.repeat(64))).toBe(false)
    expect(TREE_ID.test('tree1:' + 'a'.repeat(63))).toBe(false)
  })
})

describe('showPath', () => {
  it('shows each class of byte and code point', () => {
    expect(show('plain/ascii.txt')).toBe('plain/ascii.txt')
    expect(show('café/日本/\u{1F600}')).toBe('café/日本/\u{1F600}')
    expect(show('a\u{0}b\u{1F}')).toBe('a\\u{0}b\\u{1F}')
    expect(show('\u{7F}\u{80}\u{9F}\u{A0}')).toBe('\\u{7F}\\u{80}\\u{9F}\u{A0}')
    expect(show('a\\b')).toBe('a\\u{5C}b')
    expect(show('\u{2028}\u{2029}')).toBe('\\u{2028}\\u{2029}')
    // Default_Ignorable: assigned and unassigned ones, the HFS+ ones too.
    expect(show('a\u{200C}b\u{AD}c\u{FEFF}d\u{2060}e\u{2065}f\u{E0FFF}')).toBe(
      'a\\u{200C}b\\u{AD}c\\u{FEFF}d\\u{2060}e\\u{2065}f\\u{E0FFF}',
    )
    // Not escaped: private use, unassigned code points that are not Default_Ignorable.
    expect(show('\u{E000}\u{378}')).toBe('\u{E000}\u{378}')
  })

  it('shows each byte of an invalid part as \\xHH', () => {
    expect(show([0xe2, 0x82, 0xe2, 0x82, 0xac])).toBe('\\xE2\\x82€')
    expect(show([0x80, 0x61])).toBe('\\x80a')
    expect(show([0xc0, 0xaf])).toBe('\\xC0\\xAF')
    expect(show([0xed, 0xa0, 0x80])).toBe('\\xED\\xA0\\x80')
    expect(show([0xf4, 0x90, 0x80, 0x80])).toBe('\\xF4\\x90\\x80\\x80')
    expect(show([0xf5, 0xff, 0xfe])).toBe('\\xF5\\xFF\\xFE')
    expect(show([0x61, 0xe2, 0x82])).toBe('a\\xE2\\x82')
    expect(show([0xe2, 0x41])).toBe('\\xE2A')
    expect(show([0xf0, 0x9f, 0x98])).toBe('\\xF0\\x9F\\x98')
    expect(show([0xe0, 0x9f, 0x80])).toBe('\\xE0\\x9F\\x80')
  })

  it('splits as the WHATWG decoder splits', () => {
    // Each U+FFFD of the replacement decoder stands for one maximal subpart; showPath gives its bytes.
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
    for (let n = 0; n < 2000; n++) {
      const b = new Uint8Array(Array.from({ length: 6 }, (_, i) => (n * 7919 + i * 104729) % 256))
      const replaced = decoder.decode(b)
      const shown = showPath(b)
      const valid = replaced.replace(/\u{FFFD}/gu, '')
      expect(
        shown
          .replace(/\u{FFFD}/gu, '')
          .replace(/\\x[0-9A-F]{2}/g, '')
          .replace(/\\u\{([0-9A-F]+)\}/g, (_, h: string) => String.fromCodePoint(parseInt(h, 16))),
      ).toBe(valid)
    }
  })
})

describe('attributesFault', () => {
  it('refuses each attribute that changes the bytes, and the forms of a token', () => {
    for (const name of [
      'filter',
      'export-subst',
      'export-ignore',
      'text',
      'eol',
      'crlf',
      'ident',
      'working-tree-encoding',
    ])
      expect(read('*.txt ' + name + '\n')).toBe(name)
    expect(read('*.txt -text')).toBe('text')
    expect(read('*.txt !eol')).toBe('eol')
    expect(read('*.txt eol=crlf')).toBe('eol')
    expect(read('*.txt filter=lfs diff=lfs')).toBe('filter')
    expect(read('*.txt\reol=crlf')).toBe('eol')
    expect(read('*.md\rexport-ignore\r\n')).toBe('export-ignore')
    expect(read('*.txt\ttext')).toBe('text')
    expect(read('[attr]keep export-subst\n*.c keep')).toBe('export-subst')
    expect(read('a\nb ident -diff\n')).toBe('ident')
    expect(read('"a b" text')).toBe('text')
  })

  it('allows comments, patterns and other attributes', () => {
    expect(read('')).toBeNull()
    expect(read('# export-ignore\n  # text\n\t#eol\n')).toBeNull()
    expect(read('export-ignore\n')).toBeNull()
    expect(read('*.png binary\n*.ts diff merge=union linguist-generated -diff\n')).toBeNull()
    expect(read('*.txt textual eolx export-ignored Text')).toBeNull()
  })

  it('ends a line at its first NUL and reads the lines after it, as Git does', () => {
    // git archive leaves out a.md for this file; git check-attr reads the line after a NUL from the work folder.
    expect(read('*.md export-ignore\0\n')).toBe('export-ignore')
    expect(read('*.md export-ignore\0x')).toBe('export-ignore')
    expect(read('*.md diff\0 export-ignore\n*.txt ident\n')).toBe('ident')
    expect(read('*.txt\0 export-ignore\n')).toBeNull()
    expect(read('"a\0"eol=crlf\n')).toBeNull()
  })

  it('reads an octal escape of a quoted pattern only with a first digit of 0 to 3', () => {
    // Git sets eol on A for \101 and on the byte FF for \377; \400 and \x make no quoted pattern.
    expect(read('"\\101"eol=crlf\n')).toBe('eol')
    expect(read('"\\400"eol=crlf\n')).toBeNull()
    expect(read('"\\377"eol=crlf\n')).toBe('eol')
    expect(read('"a\\x"eol=crlf\n')).toBeNull()
  })

  it('refuses a file over 64 KiB', () => {
    expect(attributesFault(new Uint8Array(TREE_LIMITS.attributesBytes).fill(0x20))).toBeNull()
    expect(attributesFault(new Uint8Array(TREE_LIMITS.attributesBytes + 1).fill(0x20))).toBe('a file over 64 KiB')
  })
})

describe('purity', () => {
  it('imports nothing from Node in tree.ts and the Unicode constants', () => {
    for (const file of ['./tree.ts', '../_constants/unicode-16.ts']) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8')
      expect(source).not.toMatch(/from\s+['"]node:/)
      expect(source).not.toMatch(/import\(\s*['"]node:/)
      expect(source).not.toMatch(/require\(/)
      for (const m of source.matchAll(/from\s+['"]([^'"]+)['"]/g)) expect(m[1]).toMatch(/^\.\.?\//)
    }
  })
})
