import { describe, it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, symlinkSync, writeFileSync, mkdirSync, rmSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pack, unpack, playback, digest, fileRole, isPackedPath, packageAgainstSource } from './package.ts'
import { readSelection } from '../_services/selection.ts'
import { FILE_TYPES } from '../../scape/_domain/media.ts'
import { readContent } from '../../scape/_services/content.ts'

const bytes = (s: string) => new TextEncoder().encode(s)
const art = new Map([
  ['scape.pal', bytes('(scape "Morning" :language 2)')],
  ['content/tone.pal', bytes('1e-7')],
  ['content/bells.wav', bytes('same bytes')],
  ['content/chord.wav', bytes('same bytes')],
  ['statements/idea.json', bytes('idea')],
  ['public/screens/other/index.html', bytes('<p>Screen</p>')],
])
const sha = (text: string) => digest(bytes(text))
describe('portable files', () => {
  it('gives the same package ID for the files of a published Scape', async () => {
    const corpus = JSON.parse(
      readFileSync(join(import.meta.dirname, '../../../../test-vectors/pal-corpus-v1.json'), 'utf8'),
    ) as { blobs: Record<string, string>; entries: { branch: string; path: string; sha256: string }[] }
    const files = new Map(
      corpus.entries
        .filter((entry) => entry.branch === 'scape/aurora')
        .map((entry) => [entry.path, bytes(corpus.blobs[entry.sha256]!)]),
    )
    expect(files.size).toBe(20)
    // The bytes of the package format must not change: a release signs this ID.
    expect((await pack(files)).id).toBe('sha256:dea22136b8c97506e87ca8a1cae3c39c6017789562b97ff81bb08911642167f5')
  })
  it('stores each object once, checks an external pin and reconstructs a session', async () => {
    const { data, id } = await pack(art)
    expect(id).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect((await pack(new Map([...art].toReversed()))).data).toEqual(data)
    expect(new TextDecoder().decode(data).split('same bytes')).toHaveLength(2)
    const item = await unpack(data, id)
    expect(item.files.get('statements/idea.json')).toEqual(bytes('idea'))
    expect(item.programs.size).toBe(1)
    const view = playback(item)
    try {
      expect(view.snapshot.language).toBe(2)
      expect(view.snapshot.texts).toEqual({ tone: '1e-7' })
      expect(view.snapshot.media.bells).toMatchObject({ kind: 'sound', mime: 'audio/wav' })
      expect(view.snapshot.media.bells!.url).toMatch(/^blob:/)
      expect(await (await fetch(view.snapshot.media.bells!.url)).text()).toBe('same bytes')
    } finally {
      view.close()
    }
    await expect(unpack(data, await digest(bytes('else')))).rejects.toThrow(/digest/)
    for (const index of [0, 12, 45, data.length - 1]) {
      const changed = data.slice()
      changed[index] = changed[index]! ^ 1
      await expect(unpack(changed, id)).rejects.toThrow()
    }
    await expect(unpack(data.slice(0, -1), id)).rejects.toThrow()
    await expect(unpack(new Uint8Array([...data, 1]), id)).rejects.toThrow()
  })
  it('refuses a manifest with a byte-order mark: one package has one ID', async () => {
    const { data } = await pack(art)
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
    const size = view.getUint32(8)
    const manifest = new Uint8Array([0xef, 0xbb, 0xbf, ...data.subarray(44, 44 + size)])
    const head = new Uint8Array(12)
    head.set(data.subarray(0, 8))
    new DataView(head.buffer).setUint32(8, manifest.length)
    const id = await digest(manifest)
    const sum = Uint8Array.from(id.slice(7).match(/../g)!, (b) => parseInt(b, 16))
    const marked = new Uint8Array([...head, ...sum, ...manifest, ...data.subarray(44 + size)])
    await expect(unpack(marked)).rejects.toThrow('The manifest of the package is not valid JSON.')
    await expect(unpack(marked, id)).rejects.toThrow('The manifest of the package is not valid JSON.')
  })
  it('gives back the checked rows of the manifest, in its order, and a caller cannot change them', async () => {
    const { data, id } = await pack(art)
    const { rows, files } = await unpack(data, id)
    expect(rows).toEqual([
      ['content/bells.wav', await sha('same bytes'), 10],
      ['content/chord.wav', await sha('same bytes'), 10],
      ['content/tone.pal', await sha('1e-7'), 4],
      ['public/screens/other/index.html', await sha('<p>Screen</p>'), 13],
      ['scape.pal', await sha('(scape "Morning" :language 2)'), 29],
      ['statements/idea.json', await sha('idea'), 4],
    ])
    for (const [path, key, size] of rows) {
      expect(await digest(files.get(path)!)).toBe(key)
      expect(files.get(path)!.byteLength).toBe(size)
    }
    expect(Object.isFrozen(rows)).toBe(true)
    expect(rows.every((row) => Object.isFrozen(row))).toBe(true)
    expect(() => (rows as unknown as unknown[]).push(['x', 'y', 0])).toThrow()
    expect(() => {
      ;(rows[0] as unknown as unknown[])[2] = 99
    }).toThrow()
    // A second read gives rows of its own.
    expect((await unpack(data, id)).rows).not.toBe(rows)
  })
  it('keeps vector images in an image data URL and preserves their exact bytes', async () => {
    const source =
      '<svg xmlns="http://www.w3.org/2000/svg"><title>Étoile</title><script type="application/json">{}</script><!--' +
      'x'.repeat(25001) +
      '--></svg>'
    const files = new Map(art).set('content/sky.svg', bytes(source))
    const { data } = await pack(files)
    const view = playback(await unpack(data))
    try {
      const image = view.snapshot.media.sky!
      expect(image.mime).toBe('image/svg+xml')
      expect(image.url.startsWith('data:image/svg+xml;base64,')).toBe(true)
      expect(Buffer.from(image.url.split(',')[1]!, 'base64').toString()).toBe(source)
    } finally {
      view.close()
    }
  })
  it('refuses unsafe names and ambiguous forms', async () => {
    for (const name of [
      '.git/config',
      'content/../author/chat.md',
      'content/story.js',
      'private/diary.md',
      'statements/private/chat.json',
      'content/tone.png',
      'author/idea.txt',
      'public/screens/x/../other.js',
      'content//bad.pal',
      'content/sky.PAL',
      'content/horn.WAV',
      'statements/idea.cbor',
      'statements/idea.stmt',
    ])
      await expect(pack(new Map([...art, [name, bytes('no')]]))).rejects.toThrow()
    await expect(pack(new Map([['content/only.pal', bytes('1')]]))).rejects.toThrow()
  })
  it('keeps a book and its public statement independent of any player', async () => {
    const book = new Map([
      ['book.txt', bytes('Part one')],
      ['statements/reply.json', bytes('the reply')],
    ])
    const { data, id } = await pack(book)
    const result = await unpack(data, id)
    expect(result.book).toBe('Part one')
    expect(result.files.size).toBe(2)
    expect(() => playback(result)).toThrow()
  })
  it('never walks history or includes an unlisted file and rejects symlinks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'xp-pack-'))
    try {
      mkdirSync(join(dir, 'content'))
      writeFileSync(join(dir, 'scape.pal'), '(scape "Wind")')
      writeFileSync(join(dir, 'content', 'wind.pal'), '1')
      writeFileSync(join(dir, 'content', 'private.pal'), 'private note')
      symlinkSync(join(dir, 'content', 'private.pal'), join(dir, 'content', 'link.pal'))
      const list = ['scape.pal', 'content/wind.pal']
      const { data } = await pack(readSelection(dir, list))
      expect(new TextDecoder().decode(data)).not.toContain('private')
      expect(() => readSelection(dir, [...list, 'content/link.pal'])).toThrow()
      expect(() => readSelection(dir, [...list, 'content/wind.pal'])).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/** Paths that the tool packs, by their name. */
const PACKED = [
  'scape.pal',
  'content/tempo.pal',
  'content/band/keys.pal',
  'content/a/b-c/d_e/0f.pal',
  'content/9.pal',
  ...Object.keys(FILE_TYPES).map((extension) => 'content/media/one' + extension),
  'statements/idea.json',
  'statements/a_b-0.json',
]
/** Paths that the tool does not pack, by their name. */
const NOT_PACKED = [
  '',
  'book.txt',
  'public/screens/other/index.html',
  'README.md',
  'scape.PAL',
  'content/scape.pal/x',
  'content/notes.txt',
  'content/Tempo.pal',
  'content/tempo.PAL',
  'content/horn.WAV',
  'content/Band/keys.pal',
  'content/a.b/c.pal',
  'content/a.b.pal',
  'content/.pal',
  'content/_x.pal',
  'content/-x.pal',
  'content/x/.png',
  'content//x.pal',
  'content/x/../y.pal',
  'content/x',
  'content/x.',
  'content.pal',
  'contents/x.pal',
  'statements/Idea.json',
  'statements/idea.JSON',
  'statements/x/idea.json',
  'statements/idea.json.txt',
  'statements/.json',
  'statements/idé.json',
  'content/é.pal',
  'scape.pal/x',
  '/scape.pal',
  './scape.pal',
]

describe('the paths that the tool packs (isPackedPath)', () => {
  it('takes scape.pal, the entries and media of content/ and the records directly in statements/', () => {
    for (const path of PACKED) expect(isPackedPath(path), path).toBe(true)
    for (const path of NOT_PACKED) expect(isPackedPath(path), path).toBe(false)
  })
  it('agrees with the roles of the package for each path that it takes', () => {
    for (const path of PACKED) expect(['header', 'entry', 'media', 'statement']).toContain(fileRole(path))
    for (const path of NOT_PACKED) {
      let role: string | undefined
      try {
        role = fileRole(path)
      } catch {
        role = undefined
      }
      expect(['header', 'entry', 'media', 'statement'], path).not.toContain(role)
    }
  })
  it('takes exactly the plain files of a content folder that the walk of the player reads', () => {
    const dir = mkdtempSync(join(tmpdir(), 'xp-names-'))
    try {
      const content = join(dir, 'content')
      const names = [
        'tempo.pal',
        'band/keys.pal',
        'band/deep/er/most.ogg',
        'Upper.pal',
        'Folder/x.pal',
        'dot.ted/x.pal',
        'two.dots.pal',
        'notes.txt',
        'loud.WAV',
        '.hidden.pal',
        '_under.pal',
        'x/.png',
        'trail.',
        'noext',
        'é.pal',
        'sp ace.pal',
        ...Object.keys(FILE_TYPES).map((extension) => 'media/one' + extension.replace('.', '')),
        ...Object.keys(FILE_TYPES).map((extension) => 'media/one-' + extension.slice(1) + extension),
      ]
      for (const name of names) {
        mkdirSync(join(content, name, '..'), { recursive: true })
        writeFileSync(join(content, name), 'x')
      }
      symlinkSync('tempo.pal', join(content, 'link.pal'))
      mkdirSync(join(content, 'folder.pal'))
      const all: string[] = []
      const walk = (folder: string, prefix: string) => {
        for (const item of readdirSync(folder, { withFileTypes: true })) {
          if (item.isDirectory()) walk(join(folder, item.name), prefix + item.name + '/')
          else if (item.isFile()) all.push(prefix + item.name)
        }
      }
      walk(content, 'content/')
      const taken = [...readContent(content).files.values()].map((path) => 'content/' + path.slice(content.length + 1))
      expect(taken.toSorted()).toEqual(all.filter(isPackedPath).toSorted())
      expect(taken).toContain('content/band/deep/er/most.ogg')
      expect(taken).not.toContain('content/link.pal')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

type Source = { path: Uint8Array; mode: string; size: number; sha256: Uint8Array }
const raw = (path: string) => Uint8Array.from(path, (c) => c.charCodeAt(0))
const sum = (text: string) => new Uint8Array(createHash('sha256').update(text).digest())
const row = (path: string, text: string) =>
  [path, 'sha256:' + createHash('sha256').update(text).digest('hex'), bytes(text).length] as const
const file = (path: string | Uint8Array, text: string, mode = '100644'): Source => ({
  path: typeof path === 'string' ? raw(path) : path,
  mode,
  size: bytes(text).length,
  sha256: sum(text),
})
const none = { paths: [], more: 0 }
const scape = row('scape.pal', '(scape "Morning")')
function* many() {
  for (let i = 0; i <= 100_000; i++) yield file(`f${i}`, '')
}
/** At most 20 paths in the order of their bytes, and the count of the rest. */
const bound = (paths: string[]) => {
  const sorted = paths.toSorted((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  return { paths: sorted.slice(0, 20), more: Math.max(0, sorted.length - 20) }
}
/** The slow reference of `packageAgainstSource`: a search over the whole source for each path. */
const slow = (rows: (readonly [string, string, number])[], source: Source[]) => {
  if (!rows.some((r) => r[0] === 'scape.pal')) return null
  const lists = { absent: [] as string[], differs: [] as string[], link: [] as string[], omitted: [] as string[] }
  const at = (path: string) => source.find((s) => Buffer.from(s.path).toString('latin1') === path)
  let same = 0
  for (const [path, id, size] of rows) {
    const s = at(path)
    if (!s) lists.absent.push(path)
    else if (s.mode === '120000') lists.link.push(path)
    else if ('sha256:' + Buffer.from(s.sha256).toString('hex') === id && s.size === size) same++
    else lists.differs.push(path)
  }
  for (const s of source) {
    if (s.path.some((b) => b > 0x7f)) continue
    const path = Buffer.from(s.path).toString('latin1')
    if (rows.some((r) => r[0] === path) || !isPackedPath(path)) continue
    lists[s.mode === '120000' ? 'link' : 'omitted'].push(path)
  }
  return {
    files: rows.length,
    same,
    absent: bound(lists.absent),
    differs: bound(lists.differs),
    link: bound(lists.link),
    omitted: bound(lists.omitted),
  }
}

describe('packageAgainstSource', () => {
  it('gives null for a package that is not a Scape', () => {
    expect(packageAgainstSource([row('book.txt', 'Part one')], [file('book.txt', 'Part one')])).toBeNull()
  })
  it('counts each row that is a file of the source with the same bytes, also an executable file', () => {
    const rows = [row('content/tone.pal', '1'), scape]
    const source = [file('content/tone.pal', '1', '100755'), file('scape.pal', '(scape "Morning")'), file('x.md', 'x')]
    expect(packageAgainstSource(rows, source)).toEqual({
      files: 2,
      same: 2,
      absent: none,
      differs: none,
      link: none,
      omitted: none,
    })
  })
  it('puts each path into its list, and one path into one list only', () => {
    const rows = [
      row('content/gone.pal', '1'),
      row('content/linked.pal', '2'),
      row('content/other.pal', '3'),
      row('content/size.pal', '4'),
      scape,
    ]
    const source = [
      file('content/linked.pal', 'content/target.pal', '120000'),
      file('content/other.pal', '9'),
      // The same SHA-256 with another size: other bytes.
      { ...file('content/size.pal', '4'), size: 5 },
      file('scape.pal', '(scape "Morning")'),
      file('content/new.pal', 'new'),
      file('content/link.wav', 'content/new.pal', '120000'),
      file('statements/idea.json', 'idea', '100755'),
      // Not packed paths: in no list.
      file('book.txt', 'b'),
      file('content/notes.txt', 'n'),
      file('notes/link.pal', 'x', '120000'),
    ]
    expect(packageAgainstSource(rows, source)).toEqual({
      files: 5,
      same: 1,
      absent: { paths: ['content/gone.pal'], more: 0 },
      differs: { paths: ['content/other.pal', 'content/size.pal'], more: 0 },
      link: { paths: ['content/link.wav', 'content/linked.pal'], more: 0 },
      omitted: { paths: ['content/new.pal', 'statements/idea.json'], more: 0 },
    })
  })
  it('keeps 20 paths of a list in the order of their bytes and counts the rest', () => {
    const names = Array.from({ length: 25 }, (_, i) => `content/f${String(24 - i).padStart(2, '0')}.pal`)
    const result = packageAgainstSource(
      [scape],
      [file('scape.pal', '(scape "Morning")'), ...names.map((n) => file(n, n))],
    )
    expect(result!.omitted).toEqual({ paths: names.toSorted().slice(0, 20), more: 5 })
    const absent = packageAgainstSource(
      [...names.toSorted().map((n) => row(n, n)), scape],
      [file('scape.pal', '(scape "Morning")')],
    )
    expect(absent!.absent).toEqual({ paths: names.toSorted().slice(0, 20), more: 5 })
    expect(absent!.absent.paths).toHaveLength(20)
  })
  it('puts a source path with a byte above 0x7f into no list', () => {
    const source = [
      file('scape.pal', '(scape "Morning")'),
      file(new Uint8Array([...raw('content/caf'), 0xc3, 0xa9, ...raw('.pal')]), 'x'),
      file(new Uint8Array([...raw('content/a'), 0xff, ...raw('.pal')]), 'y', '120000'),
    ]
    expect(packageAgainstSource([scape], source)).toEqual({
      files: 1,
      same: 1,
      absent: none,
      differs: none,
      link: none,
      omitted: none,
    })
  })
  it('gives each row as absent for an empty source', () => {
    expect(packageAgainstSource([row('content/a.pal', '1'), scape], [])).toEqual({
      files: 2,
      same: 0,
      absent: { paths: ['content/a.pal', 'scape.pal'], more: 0 },
      differs: none,
      link: none,
      omitted: none,
    })
  })
  it('refuses two rows with one path: else one path is counted as the same bytes and listed as other bytes', () => {
    const rows = [scape, row('content/a.pal', '1'), row('content/a.pal', '2')]
    const source = [file('scape.pal', '(scape "Morning")'), file('content/a.pal', '1')]
    expect(() => packageAgainstSource(rows, source)).toThrow(RangeError)
    expect(() => packageAgainstSource([scape, row('content/b.pal', '1'), row('content/b.pal', '1')], [])).toThrow(
      RangeError,
    )
  })
  it('refuses a source with more than 100 000 entries', () => {
    expect(() => packageAgainstSource([scape], many())).toThrow(RangeError)
  })
  it('gives the answer of a slow reference for 2 000 random inputs', () => {
    // A fixed generator: the same inputs on each run.
    let seed = 12345
    const next = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed % n
    }
    const pool = ['scape.pal', 'book.txt', 'content/a.pal', 'content/b.wav', 'content/c/d.pal', 'content/E.pal']
    pool.push('statements/s.json', 'statements/x/y.json', 'content/notes.txt', 'public/screens/p/i.html')
    for (let i = 0; i < 30; i++) pool.push(`content/f${i}.pal`)
    const texts = ['1', '2', '22', '']
    const modes = ['100644', '100755', '120000']
    let scapes = 0
    for (let run = 0; run < 2000; run++) {
      const pick = (count: number) => pool.filter(() => next(100) < count)
      const rows = pick(next(2) === 0 ? 30 : 80)
        .toSorted()
        .map((path) => row(path, texts[next(texts.length)]!))
      if (next(5) > 0 && !rows.some((r) => r[0] === 'scape.pal')) rows.push(row('scape.pal', '1'))
      rows.sort((a, b) => (a[0] < b[0] ? -1 : 1))
      const source: Source[] = pick(next(2) === 0 ? 40 : 90).map((path) =>
        file(path, texts[next(texts.length)]!, modes[next(modes.length)]),
      )
      if (next(4) === 0) source.push(file(new Uint8Array([...raw('content/'), 0x80 + next(0x80), ...raw('.pal')]), '1'))
      const want = slow(rows, source)
      if (want !== null) scapes++
      expect(packageAgainstSource(rows, source)).toEqual(want)
    }
    expect(scapes).toBeGreaterThan(1000)
  })
})
