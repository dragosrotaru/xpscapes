import { describe, it, expect } from 'vitest'
import { mkdtempSync, symlinkSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pack, unpack, playback, digest } from './package'
import { readSelection } from '../../tools/selection'

const bytes = (s: string) => new TextEncoder().encode(s)
const art = new Map([
  ['scape.pal', bytes('(scape "Morning" :language 2)')],
  ['content/tone.pal', bytes('1e-7')],
  ['content/bells.wav', bytes('same bytes')],
  ['content/chord.wav', bytes('same bytes')],
  ['statements/idea.cbor', bytes('idea')],
  ['public/screens/other/index.html', bytes('<p>Screen</p>')],
])
describe('portable files', () => {
  it('stores each object once, checks an external pin and reconstructs a session', async () => {
    const { data, id } = await pack(art)
    expect(id).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect((await pack(new Map([...art].toReversed()))).data).toEqual(data)
    expect(new TextDecoder().decode(data).split('same bytes')).toHaveLength(2)
    const item = await unpack(data, id)
    expect(item.files.get('statements/idea.cbor')).toEqual(bytes('idea'))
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
    ])
      await expect(pack(new Map([...art, [name, bytes('no')]]))).rejects.toThrow()
    await expect(pack(new Map([['content/only.pal', bytes('1')]]))).rejects.toThrow()
  })
  it('keeps a book and its public statement independent of any player', async () => {
    const book = new Map([
      ['book.txt', bytes('Part one')],
      ['statements/reply.cbor', bytes('the reply')],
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
