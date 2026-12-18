import { describe, it, expect } from 'vitest'
import { mkdtempSync, symlinkSync, writeFileSync, mkdirSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pack, unpack, playback, digest } from './package.ts'
import { readSelection } from '../_services/selection.ts'

const bytes = (s: string) => new TextEncoder().encode(s)
const art = new Map([
  ['scape.pal', bytes('(scape "Morning" :language 2)')],
  ['content/tone.pal', bytes('1e-7')],
  ['content/bells.wav', bytes('same bytes')],
  ['content/chord.wav', bytes('same bytes')],
  ['statements/idea.json', bytes('idea')],
  ['public/screens/other/index.html', bytes('<p>Screen</p>')],
])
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
