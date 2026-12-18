import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { decodeCanonical, domainSha256, readCanonicalRecord } from '@xpscapes/protocol/canonical'
import { closure, inspect } from '../../scape/_domain/inspect.ts'
import { closureText, type Texts } from '../../scape/_domain/resolve.ts'
import {
  CLOSURE_ID,
  closureBytes,
  closureId,
  closureIds,
  closureVersion,
  WRITE_VERSION,
  type ClosureInput,
} from './closure.ts'
import { independentFaults } from '../../../../conformance/closure/independent.ts'
import { pack } from './package.ts'
import { borrow } from './reuse.ts'

type File = { text: string } | { base64: string }
type Vector = {
  name: string
  entry: string
  files: Record<string, File>
  closure1: string
  closure2: string
  bytes: string
}
type Relation = { a: string; b: string; closure1: 'equal' | 'different'; closure2: 'equal' | 'different' }

const body = (file: File) =>
  'text' in file ? new TextEncoder().encode(file.text) : new Uint8Array(Buffer.from(file.base64, 'base64'))

const sha = 'sha256:' + 'a'.repeat(64)
const texts: Texts = {
  'control/light': '0.55',
  'play/horn': '(sample assets/horn :when (x . x .))',
  'band/pad': '(synth (osc saw) :notes (0 3 5))',
}

function input(root: string, extension = 'wav', digest: string | null = sha): ClosureInput {
  const files = ['assets/horn']
  return {
    root,
    closure: closure(inspect(texts, {}, files), root, files),
    texts,
    language: 1,
    files: { 'assets/horn': { digest, extension } },
  }
}

/** A part of one entry with this text. */
function lone(text: string): ClosureInput {
  const all: Texts = { 'control/light': text }
  return {
    root: 'control/light',
    closure: closure(inspect(all, {}, []), 'control/light', []),
    texts: all,
    language: 1,
    files: {},
  }
}

describe('the closure ID', () => {
  it('knows two versions and writes version 1 today', () => {
    expect(WRITE_VERSION).toBe(1)
    expect(closureVersion('closure1:' + 'a'.repeat(64))).toBe(1)
    expect(closureVersion('closure2:' + 'a'.repeat(64))).toBe(2)
    for (const value of ['closure3:' + 'a'.repeat(64), 'closure2:' + 'A'.repeat(64), 'closure1:', 7, undefined])
      expect(closureVersion(value)).toBeUndefined()
    expect(CLOSURE_ID.exec('closure2:' + 'b'.repeat(64))?.[1]).toBe('2')
  })

  it('keeps version 1 as the plain SHA-256 of closureText', async () => {
    const part = input('play/horn')
    const text = closureText(part.closure, texts, { language: 1, fileIds: { 'assets/horn': sha } })
    expect(await closureId(1, part)).toBe('closure1:' + createHash('sha256').update(text).digest('hex'))
    expect(await closureId(1, input('play/horn', 'mp3'))).toBe(await closureId(1, part))
  })

  it('hashes the csexp1 record of version 2 with its own domain', async () => {
    const part = input('play/horn')
    const bytes = closureBytes(part)
    expect(await closureId(2, part)).toBe('closure2:' + (await domainSha256('xpscapes:closure2', bytes)))
    const { fields } = readCanonicalRecord(decodeCanonical(bytes), 'closure')
    expect([...fields.keys()]).toEqual([
      'capabilities',
      'context',
      'entries',
      'files',
      'language',
      'root',
      'rules',
      'signals',
      'v',
    ])
    expect(fields.get('root')).toEqual({ kind: 'str', value: 'play/horn' })
    expect(fields.get('files')).toEqual({
      kind: 'list',
      items: [
        {
          kind: 'list',
          items: [
            { kind: 'str', value: 'assets/horn' },
            { kind: 'str', value: 'wav' },
            { kind: 'str', value: sha },
          ],
        },
      ],
    })
    expect(await closureIds(part)).toEqual({ 1: await closureId(1, part), 2: await closureId(2, part) })
  })

  it('binds the root and the extension in lower case in version 2 only', async () => {
    const wav = await closureIds(input('play/horn'))
    expect((await closureIds(input('play/horn', '.WAV')))[2]).toBe(wav[2])
    expect((await closureIds(input('play/horn', 'mp3')))[2]).not.toBe(wav[2])
    const unknown = await closureIds(input('play/horn', 'wav', null))
    expect(unknown[1]).not.toBe(wav[1])
    expect(unknown[2]).not.toBe(wav[2])
  })

  it('refuses an input that does not describe one closure', async () => {
    const part = input('play/horn')
    expect(() => closureBytes({ ...part, root: 'band/pad' })).toThrow(/root/)
    expect(() => closureBytes({ ...part, files: {} })).toThrow(/file record/)
    expect(() => closureBytes(input('play/horn', 'w.av'))).toThrow(/extension/)
    expect(() => closureBytes({ ...part, texts: {} })).toThrow(/no text/)
    await expect(closureId(1, { ...part, root: 'band/pad' })).rejects.toThrow(/root/)
    await expect(closureId(3 as 1, part)).rejects.toThrow(/version/)
  })

  it('gives no version 2 ID to a part with a text that does not read', async () => {
    // Version 1 gives a text that does not read the form "text:" and the text. A word can print as the same
    // form, so the empty text and the word text: share one closure1. Version 2 must not repeat that.
    expect(await closureId(1, lone(''))).toBe(await closureId(1, lone('text:')))
    await expect(closureId(2, lone(''))).rejects.toThrow(/does not read/)
    await expect(closureIds(lone(''))).rejects.toThrow(/does not read/)
    expect(await closureId(2, lone('text:'))).toMatch(/^closure2:[0-9a-f]{64}$/)
    // A context entry with a fault stops version 2 too.
    const band: Texts = { 'band/pad': '(synth (osc saw) :notes (0 3 5))', tempo: '(' }
    const needs = closure(inspect(band, {}, []), 'band/pad', [])
    expect(needs.context).toContain('tempo')
    const withContext: ClosureInput = { root: 'band/pad', closure: needs, texts: band, language: 1, files: {} }
    expect(await closureId(1, withContext)).toMatch(/^closure1:/)
    expect(() => closureBytes(withContext)).toThrow('The entry tempo does not read.')
  })
})

/** The closure2 ID of record bytes, with no code of the encoder. */
const id = (changed: Buffer) =>
  'closure2:' + createHash('sha256').update('xpscapes:closure2\0', 'utf8').update(changed).digest('hex')
/** One csexp1 atom. */
const atom = (tag: string, text: string) => Buffer.from(`${1 + Buffer.byteLength(text)}:${tag}${text}`, 'utf8')

describe('the conformance vectors', () => {
  const path = new URL('../../../../conformance/closure/vectors.json', import.meta.url)
  const { vectors, relations } = JSON.parse(readFileSync(path, 'utf8')) as { vectors: Vector[]; relations: Relation[] }
  it.each(vectors)('gives the fixed IDs and bytes for $name', async (vector) => {
    const item = await pack(new Map(Object.entries(vector.files).map(([name, file]) => [name, body(file)])))
    const part = await borrow(item.data, vector.entry, { pin: item.id })
    expect(part.ids).toEqual({ 1: vector.closure1, 2: vector.closure2 })
    const bytes = new Uint8Array(Buffer.from(vector.bytes, 'hex'))
    expect('closure2:' + (await domainSha256('xpscapes:closure2', bytes))).toBe(vector.closure2)
  })

  it.each(vectors)('holds for a second reader that shares no code with the encoder: $name', (vector) => {
    expect(independentFaults(vector)).toEqual([])
    // The second reader finds a changed byte, a changed root and a wrong ID.
    const other = vector.bytes.replace(/..$/, (last) => (last === '29' ? '28' : '29'))
    expect(independentFaults({ ...vector, bytes: other })).not.toEqual([])
    expect(independentFaults({ ...vector, entry: vector.entry + 'x' })).toContain(
      'The root is not the entry of the vector.',
    )
    expect(independentFaults({ ...vector, closure2: 'closure2:' + '0'.repeat(64) })).not.toEqual([])
  })

  it('the second reader refuses a record that the real reader refuses, also with a matching hash', () => {
    const base = vectors.find((vector) => vector.name === 'plain-entry')!
    const bytes = Buffer.from(base.bytes, 'hex')
    const latin = bytes.toString('latin1')
    const two = Buffer.concat([Buffer.from('9:i'), Buffer.from([0, 0, 0, 0, 0, 0, 0, 2])])
    const field = (key: string, value: Buffer) =>
      Buffer.concat([Buffer.from('('), atom('k', key), value, Buffer.from(')')])
    const at = latin.indexOf('(2:kv')
    const rules = latin.indexOf('(6:krules')
    const changed: [string, Buffer, RegExp][] = [
      // The field v twice, at the end.
      ['v twice', Buffer.concat([bytes.subarray(0, -1), field('v', two), Buffer.from(')')]), /not after the key v/],
      // The field signals twice: a map of the fields would keep the fixed order of the keys.
      [
        'signals twice',
        Buffer.concat([bytes.subarray(0, at), field('signals', Buffer.from('()')), bytes.subarray(at)]),
        /not after/,
      ],
      // The rules as a text in place of a whole number.
      [
        'rules as a text',
        Buffer.concat([
          bytes.subarray(0, rules),
          field('rules', atom('t', '1')),
          bytes.subarray(latin.indexOf(')', rules) + 1),
        ]),
        /rules is not a whole number/,
      ],
    ]
    expect(at).toBeGreaterThan(0)
    expect(rules).toBeGreaterThan(0)
    for (const [name, other, fault] of changed) {
      // The real reader refuses the first two. The hash matches in each case, so only the form can refuse.
      const faults = independentFaults({ ...base, bytes: other.toString('hex'), closure2: id(other) })
      expect(faults.join(' '), name).toMatch(fault)
    }
    for (const [, other] of changed.slice(0, 2))
      expect(() => readCanonicalRecord(decodeCanonical(new Uint8Array(other)), 'closure')).toThrow()
  })

  it('holds each relation between two vectors', () => {
    const byName = new Map(vectors.map((vector) => [vector.name, vector]))
    expect(relations.length).toBeGreaterThanOrEqual(8)
    for (const relation of relations) {
      const a = byName.get(relation.a)!
      const b = byName.get(relation.b)!
      expect(a.closure1 === b.closure1, relation.a + ' ' + relation.b).toBe(relation.closure1 === 'equal')
      expect(a.closure2 === b.closure2, relation.a + ' ' + relation.b).toBe(relation.closure2 === 'equal')
    }
  })
})
