import { describe, it, expect } from 'vitest'
import { mkdtempSync, symlinkSync, writeFileSync, mkdirSync, rmSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pack, unpack, playback, digest, fileRole, isPackedPath } from './package.ts'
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
