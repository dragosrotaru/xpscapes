import { describe, expect, it } from 'vitest'
import {
  LABEL,
  MAX_LINE,
  SESSION_NAMES,
  formatRecord,
  isRecordText,
  isSessionName,
  parseRecord,
  readLabel,
  summary,
  type EditRecord,
} from './history.ts'

const A = 'sha256:' + 'a'.repeat(64)
const B = 'sha256:' + 'b'.repeat(64)
const TIME = '2026-12-18T01:30:00.000Z'

function entry(fields: Partial<EditRecord> = {}): EditRecord {
  return {
    v: 1,
    n: 2,
    time: TIME,
    kind: 'entry',
    name: 'band/pad',
    before: A,
    after: B,
    via: 'live',
    by: 'claude',
    text: '(sine 440)',
    ...fields,
  }
}

describe('session names and labels', () => {
  it('knows the three session words', () => {
    expect(SESSION_NAMES).toEqual(['scene', 'look/palette', 'look/change'])
    for (const name of SESSION_NAMES) expect(isSessionName(name)).toBe(true)
    for (const name of ['look', 'pad', '', null, 3, 'scene/']) expect(isSessionName(name)).toBe(false)
  })
  it('reads a label as a hint and refuses each other value', () => {
    expect(readLabel(undefined)).toBeNull()
    expect(readLabel(null)).toBeNull()
    expect(readLabel('')).toBeNull()
    expect(readLabel('claude')).toBe('claude')
    expect(readLabel('codex 1.2@home:dev+x_y-z')).toBe('codex 1.2@home:dev+x_y-z')
    expect(readLabel('a'.repeat(64))).toBe('a'.repeat(64))
    for (const bad of [' lead', 'a'.repeat(65), 'x\n', 'x\u001b[31m', 'é', 42, {}, 'a/b', '-x'])
      expect(() => readLabel(bad)).toThrow('bad label')
    expect(LABEL.test('x\n')).toBe(false)
  })
})

describe('records', () => {
  it('formats keys in the order of the type, on one line', () => {
    const line = formatRecord({ text: 'x', ...entry({ undoes: 1, base: 'y' }), n: 3 })
    expect(line).not.toContain('\n')
    expect(Object.keys(JSON.parse(line))).toEqual([
      'v',
      'n',
      'time',
      'kind',
      'name',
      'before',
      'after',
      'via',
      'by',
      'undoes',
      'text',
      'base',
    ])
    expect(parseRecord(line)).toEqual(entry({ undoes: 1, base: 'y', n: 3 }))
  })
  it('keeps hard texts through a line', () => {
    for (const text of [
      '"quoted" \\ back',
      'one\ntwo\r\nthree',
      'sep\u2028par\u2029end',
      'emoji 🎛️ 🌊',
      '\u0000 nul'.trim(),
    ]) {
      const record = entry({ text })
      const line = formatRecord(record)
      expect(line).not.toMatch(/\n/)
      expect(line.split('\n')).toHaveLength(1)
      expect(parseRecord(line)?.text).toBe(text)
    }
    expect(() => formatRecord(entry({ text: 'lone \ud800 half' }))).toThrow('bad record')
    expect(parseRecord(JSON.stringify(entry({ text: 'lone \ud800 half' })))).toBeUndefined()
  })
  it('gives a summary with no texts', () => {
    const record = entry({ base: 'old' })
    expect(summary(record)).toEqual({ ...record, text: undefined, base: undefined } as unknown as EditRecord)
    expect('text' in summary(record)).toBe(false)
    expect('base' in summary(record)).toBe(false)
    expect(record.text).toBe('(sine 440)')
  })
  it('takes media and release records', () => {
    const media: EditRecord = {
      v: 1,
      n: 1,
      time: TIME,
      kind: 'media',
      name: 'pics/sky',
      before: null,
      after: null,
      via: 'file',
      by: null,
      size: 10,
    }
    expect(parseRecord(formatRecord(media))).toEqual(media)
    expect(parseRecord(formatRecord({ ...media, size: null }))?.size).toBeNull()
    const release: EditRecord = {
      v: 1,
      n: 4,
      time: TIME,
      kind: 'release',
      name: 'stmt1:' + 'c'.repeat(64),
      before: null,
      after: null,
      via: 'tool',
      by: null,
      manifest: A,
    }
    expect(parseRecord(formatRecord(release))).toEqual(release)
  })
  it('refuses each line that is not one valid record', () => {
    const good = entry()
    const bad: unknown[] = [
      { ...good, v: 2 },
      { ...good, n: 0 },
      { ...good, n: 1.5 },
      { ...good, n: 2 ** 53 },
      { ...good, n: '2' },
      { ...good, time: '2026-12-18T01:30:00Z' },
      { ...good, time: '2026-12-18 01:30:00.000Z' },
      { ...good, kind: 'other' },
      { ...good, name: 'Band/pad' },
      { ...good, name: '../pad' },
      { ...good, before: 'sha256:' + 'A'.repeat(64) },
      { ...good, after: 'sha1:' + 'a'.repeat(40) },
      { ...good, before: B },
      { ...good, before: null, after: null, text: undefined },
      { ...good, via: 'web' },
      { ...good, by: 'bad\u001blabel' },
      { ...good, by: '' },
      { ...good, extra: 1 },
      { ...good, undoes: 2 },
      { ...good, undoes: 0 },
      { ...good, text: undefined },
      { ...good, after: null },
      { ...good, text: ' padded ' },
      { ...good, text: 'x'.repeat(64 * 1024 + 1) },
      { ...good, before: null, base: 'x' },
      { ...good, size: 3 },
      { ...good, manifest: A },
      { v: 1, n: 1, time: TIME, kind: 'media', name: 'sky', before: A, after: null, via: 'file', by: null, size: 1 },
      { v: 1, n: 1, time: TIME, kind: 'media', name: 'sky', before: null, after: null, via: 'file', by: null },
      {
        v: 1,
        n: 1,
        time: TIME,
        kind: 'media',
        name: 'sky',
        before: null,
        after: null,
        via: 'file',
        by: null,
        size: -1,
      },
      {
        v: 1,
        n: 3,
        time: TIME,
        kind: 'media',
        name: 'sky',
        before: null,
        after: null,
        via: 'file',
        by: null,
        size: 1,
        undoes: 1,
      },
      {
        v: 1,
        n: 1,
        time: TIME,
        kind: 'release',
        name: 'sky',
        before: null,
        after: null,
        via: 'tool',
        by: null,
        manifest: A,
      },
      {
        v: 1,
        n: 1,
        time: TIME,
        kind: 'release',
        name: 'stmt1:' + 'c'.repeat(64),
        before: null,
        after: null,
        via: 'tool',
        by: null,
      },
      [good],
      null,
      'text',
    ]
    for (const value of bad) {
      expect(parseRecord(JSON.stringify(value)), JSON.stringify(value)?.slice(0, 200)).toBeUndefined()
      // formatRecord keeps only the keys of the type, so an unknown key does not reach the line.
      if (value && typeof value === 'object' && !Array.isArray(value) && !('extra' in value))
        expect(() => formatRecord(value as EditRecord)).toThrow('bad record')
    }
    for (const line of ['', '{', 'null', '{"v":1', '\u0000', JSON.stringify(good) + 'x'])
      expect(parseRecord(line)).toBeUndefined()
    expect(parseRecord('{"__proto__":{"x":1},' + JSON.stringify(good).slice(1))).toBeUndefined()
    expect(parseRecord(' '.repeat(MAX_LINE) + JSON.stringify(good))).toBeUndefined()
    expect(parseRecord(JSON.stringify(good))).toEqual(good)
    expect(JSON.parse(formatRecord({ ...good, extra: 1 } as EditRecord))).not.toHaveProperty('extra')
  })
  it('takes the empty text: an entry file can hold no text', () => {
    const empty = 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    const record = { ...entry(), after: empty, text: '', base: '' } as EditRecord
    expect(parseRecord(formatRecord(record))).toEqual(record)
    expect(isRecordText('')).toBe(true)
    expect(isRecordText(' ')).toBe(false)
  })

  it('takes a hand-written line with another key order and white space', () => {
    const line =
      ' {"text":"(sine 440)","by":"claude","via":"live","after":"' +
      B +
      '","before":"' +
      A +
      '","name":"band/pad","kind":"entry","time":"' +
      TIME +
      '","n":2,"v":1} '
    const record = parseRecord(line)
    expect(record).toEqual(entry())
    expect(Object.keys(record!)[0]).toBe('v')
  })
})
