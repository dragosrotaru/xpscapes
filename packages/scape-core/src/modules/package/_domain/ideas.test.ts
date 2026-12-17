import { describe, expect, it } from 'vitest'
import { digest, pack, unpack } from './package.ts'
import { publicIdea, readIdeas } from './ideas.ts'

const bytes = (text: string) => new TextEncoder().encode(text)
const raw = (body: Uint8Array) => new TextDecoder().decode(body)

async function fixture(data: Uint8Array<ArrayBuffer>) {
  const id = await digest(data)
  return new Map([['statements/idea-' + id.slice(7) + '.json', data]])
}

describe('public ideas', () => {
  it('addresses only the exact selected public text and preserves it as data', async () => {
    const text = '  A room in the rain. 🌙\n<script>doNothing()</script>  '
    const idea = await publicIdea({ text })
    expect(raw(idea.bytes)).toBe(JSON.stringify({ public: true, text, parents: [] }))
    expect(idea.id).toBe(await digest(idea.bytes))
    expect(idea.path).toBe('statements/idea-' + idea.id.slice(7) + '.json')
    expect(await publicIdea({ parents: [], text })).toEqual(idea)
    expect(await readIdeas(new Map([[idea.path, idea.bytes]]))).toEqual([{ id: idea.id, text, parents: [] }])
  })

  it('reconstructs a fork and a joint reply offline, with a separate public work as a target', async () => {
    const first = await publicIdea({ text: 'Let the lights follow the waves.' })
    const a = await publicIdea({ text: 'At high tide.', parents: [first.id] })
    const b = await publicIdea({ text: 'At low tide.', parents: [first.id] })
    const scape = await pack(
      new Map([
        ['scape.pal', bytes('(scape "Tide")')],
        [first.path, first.bytes],
      ]),
    )
    const last = await publicIdea({ text: 'Both tides.', parents: [b.id, a.id], work: scape.id })
    const files = new Map([
      ['book.txt', bytes('A story of two tides.')],
      [last.path, last.bytes],
      [b.path, b.bytes],
      [a.path, a.bytes],
      [first.path, first.bytes],
    ])
    const book = await pack(files)
    const item = await unpack(book.data, book.id)
    expect(item.book).toBe('A story of two tides.')
    const trail = await readIdeas(item.files)
    expect(trail).toEqual(await readIdeas(new Map([...files].toReversed())))
    expect(trail).toHaveLength(4)
    expect(trail[0]?.id).toBe(first.id)
    expect(trail[3]).toEqual({ id: last.id, text: 'Both tides.', parents: [b.id, a.id], work: scape.id })

    // The external pin detects removal even if no other idea points to this last reply.
    files.delete(last.path)
    await expect(unpack((await pack(files)).data, book.id)).rejects.toThrow(/digest/)
    files.delete(first.path)
    await expect(readIdeas(files)).rejects.toThrow(/missing.*parent/i)
  })

  it('rejects changed bytes and malformed names even in a new package', async () => {
    const first = await publicIdea({ text: 'A' })
    const second = await publicIdea({ text: 'B' })
    const altered = await pack(
      new Map([
        ['book.txt', bytes('Story')],
        [first.path, second.bytes],
      ]),
    )
    await expect(readIdeas((await unpack(altered.data)).files)).rejects.toThrow(/digest/)
    await expect(readIdeas(new Map([['statements/idea-note.json', second.bytes]]))).rejects.toThrow()
  })

  it('does not discover ideas in a journal or reinterpret other statements', async () => {
    const data = (await publicIdea({ text: 'A' })).bytes
    expect(
      await readIdeas(
        new Map([
          ['journal/idea.json', data],
          ['statements/credit.json', data],
          ['statements/idea.cbor', data],
        ]),
      ),
    ).toEqual([])
  })

  it('rejects private metadata, invalid text and invalid references before writing', async () => {
    const id = await digest(bytes('example'))
    for (const input of [
      { text: 'A', private: false },
      { text: 'A', journal: id },
      { text: 'A', source: 'chat' },
      { text: 'A', work: 'file:///etc' },
      { text: 'A', work: id.toUpperCase() },
      { text: 'A', parents: ['no'] },
      { text: 'A', parents: [id, id] },
      { text: 'A', parents: Array.from({ length: 17 }, (_, i) => 'sha256:' + i.toString(16).padStart(64, '0')) },
      { text: '' },
      { text: '  ' },
      { text: '\ud800' },
      { text: '🌀'.repeat(4096) },
    ])
      await expect(publicIdea(input)).rejects.toThrow()
  })

  it('never copies inherited links or echoes malformed source in an error', async () => {
    const input = Object.assign(Object.create({ work: await digest(bytes('private')) }), { text: 'A' })
    expect(await publicIdea(input)).toEqual(await publicIdea({ text: 'A' }))
    await expect(readIdeas(await fixture(bytes('private')))).rejects.toThrow('Invalid public idea format.')
  })

  it('checks strict JSON and byte bounds even if the file has the right digest', async () => {
    for (const data of [
      bytes('null'),
      bytes('{}'),
      bytes('[]'),
      bytes('{"public":false,"text":"A","parents":[]}'),
      bytes('{"public":true,"text":"A","text":"B","parents":[]}'),
      bytes('{"public":true,"text":"A","parents":[],"journal":"secret"}'),
      bytes('{"public":true,"text":"A","parents":null}'),
      bytes('{"public":true,"text":"A","parents":[42]}'),
      bytes('{"public":true,"text":"A","parents":[],"work":{}}'),
      bytes('\ufeff{"public":true,"text":"A","parents":[]}'),
      new Uint8Array([255]),
      new Uint8Array(16385),
    ])
      await expect(readIdeas(await fixture(data))).rejects.toThrow()
  })

  it('bounds the trail length', async () => {
    const files = new Map<string, Uint8Array>()
    for (let i = 0; i < 257; i++) {
      const idea = await publicIdea({ text: 'Scene ' + i })
      files.set(idea.path, idea.bytes)
    }
    await expect(readIdeas(files)).rejects.toThrow(/too many/i)
  })
})
