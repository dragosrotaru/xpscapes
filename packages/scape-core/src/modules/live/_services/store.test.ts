import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { formatRecord, type EditRecord, type Writer } from '../_domain/history.ts'
import { LIVE_FOLDER, openLive, type Live } from './store.ts'

const NOT_PLAIN = 'the live folder is not a plain folder'
const player: Writer = { via: 'live', by: 'player' }
const tool: Writer = { via: 'tool', by: 'claude' }
const LS = String.fromCharCode(0x2028)

let root: string
let content: string
let live: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'live-store-'))
  content = join(root, 'content')
  live = join(root, LIVE_FOLDER)
  mkdirSync(content)
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function open(now?: () => Date) {
  return openLive({ live, content, now })
}
function hash(text: string) {
  return 'sha256:' + createHash('sha256').update(text.trim(), 'utf8').digest('hex')
}
function file(name: string) {
  return join(content, name + '.pal')
}
/** The number and the name of each record that a store reads. */
function view(store: Live) {
  return store.records().map((record) => `${record.n}:${record.name}`)
}
function logLines() {
  return readFileSync(join(live, 'history.ndjson'), 'utf8').split('\n').filter(Boolean)
}
/** Each record of a name starts where the record before it ended, and the last one is the disk now. */
function expectChains(records: EditRecord[]) {
  const last = new Map<string, string | null>()
  for (const record of records) {
    if (record.kind !== 'entry') continue
    expect(record.before, `record ${record.n} of ${record.name}`).toBe(last.get(record.name) ?? null)
    last.set(record.name, record.after)
  }
  for (const [name, after] of last) {
    const path = file(name)
    expect(after, name).toBe(existsSync(path) ? hash(readFileSync(path, 'utf8')) : null)
  }
  return last
}

describe('the live folder', () => {
  it('makes no folder until the first write, then a folder that Git ignores', () => {
    const store = open()
    expect(store.session()).toEqual({})
    expect(store.history()).toEqual({ records: [], more: false })
    expect(store.records()).toEqual([])
    expect(store.text(hash('x'))).toBeUndefined()
    expect(existsSync(live)).toBe(false)
    expect(store.writeEntry('pad', '(sine 440)', player)).toEqual({ status: 'written', text: '(sine 440)' })
    expect(readFileSync(join(live, '.gitignore'), 'utf8')).toBe('*\n')
    expect(lstatSync(join(live, 'history.ndjson')).mode & 0o777).toBe(0o644)
    expect(existsSync(join(live, 'lock'))).toBe(false)
  })

  it('refuses a link or a file at each level of the folder', () => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'live-elsewhere-'))
    try {
      const levels: [string, (path: string) => void][] = [
        [live, (path) => symlinkSync(elsewhere, path)],
        [live, (path) => writeFileSync(path, '')],
        [join(live, 'session'), (path) => symlinkSync(elsewhere, path)],
        [join(live, 'session', 'look'), (path) => symlinkSync(elsewhere, path)],
        [join(live, 'lock'), (path) => symlinkSync(elsewhere, path)],
        [join(live, 'lock'), (path) => writeFileSync(path, '')],
        [join(live, 'history.ndjson'), (path) => symlinkSync(join(elsewhere, 'log'), path)],
      ]
      for (const [path, make] of levels) {
        rmSync(live, { recursive: true, force: true })
        rmSync(file('pad'), { force: true })
        // Seed a valid log first, so that the read functions have something to hide.
        const seed = open()
        seed.writeEntry('pad', 'one', player)
        seed.setSession('look/palette', 'warm')
        const [first] = seed.records()
        rmSync(path, { recursive: true, force: true })
        mkdirSync(join(path, '..'), { recursive: true })
        make(path)
        writeFileSync(join(elsewhere, 'log'), formatRecord({ ...first!, n: 9 }) + '\n')
        const store = open()
        expect(() => store.writeEntry('pad', 'two', player), path).toThrow(NOT_PLAIN)
        expect(() => store.editEntry('pad', 'one', 'two', {}, player)).toThrow(NOT_PLAIN)
        expect(() => store.removeEntry('pad', player)).toThrow(NOT_PLAIN)
        expect(() => store.setSession('scene', 'intro')).toThrow(NOT_PLAIN)
        expect(() => store.undo(1, player)).toThrow(NOT_PLAIN)
        expect(() => store.markRelease('stmt1:' + 'c'.repeat(64), hash('m'), tool)).toThrow(NOT_PLAIN)
        expect(store.observeEntry('pad', 'one')).toBeUndefined()
        expect(store.observeMedia('sky', 3)).toBeUndefined()
        expect(store.history()).toEqual({ records: [], more: false })
        expect(store.records()).toEqual([])
        expect(store.text(hash('one'))).toBeUndefined()
        expect(store.session()).toEqual({})
        // Nothing went through the link.
        expect(readFileSync(join(elsewhere, 'log'), 'utf8').split('\n').filter(Boolean)).toHaveLength(1)
        expect(existsSync(join(elsewhere, 'palette.pal'))).toBe(false)
        expect(existsSync(join(elsewhere, 'owner'))).toBe(false)
        expect(readFileSync(file('pad'), 'utf8')).toBe('one\n')
      }
    } finally {
      rmSync(elsewhere, { recursive: true, force: true })
    }
  })
})

describe('entries', () => {
  it('writes the bytes of the player and records each write', () => {
    const store = open(() => new Date(Date.UTC(2026, 11, 18, 1, 30)))
    expect(store.writeEntry('band/pad', '  (sine 440)\n\n', player)).toEqual({ status: 'written', text: '(sine 440)' })
    expect(readFileSync(file('band/pad'), 'utf8')).toBe('(sine 440)\n')
    expect(store.writeEntry('band/pad', '(sine 220)', tool, { create: true })).toEqual({ status: 'exists' })
    expect(readFileSync(file('band/pad'), 'utf8')).toBe('(sine 440)\n')
    expect(store.writeEntry('lead', '(saw 1)', tool, { create: true })).toEqual({ status: 'written', text: '(saw 1)' })
    const [first, second] = store.records()
    expect(first).toEqual({
      v: 1,
      n: 1,
      time: '2026-12-18T01:30:00.000Z',
      kind: 'entry',
      name: 'band/pad',
      before: null,
      after: hash('(sine 440)'),
      via: 'live',
      by: 'player',
      text: '(sine 440)',
    })
    expect(second).toMatchObject({ n: 2, name: 'lead', via: 'tool', by: 'claude', before: null })
    // The same text again changes no record.
    store.writeEntry('lead', '(saw 1)', tool)
    expect(store.records()).toHaveLength(2)
  })

  it('refuses bad names, paths and texts', () => {
    const store = open()
    symlinkSync(tmpdir(), join(content, 'alias'))
    for (const name of ['Pad', '../pad', 'pad/', '', 'a b'])
      expect(() => store.writeEntry(name, 'x', player)).toThrow('bad name')
    expect(() => store.writeEntry('alias/pad', 'x', player)).toThrow('bad path')
    for (const text of ['x'.repeat(64 * 1024 + 1), 'lone \ud800'])
      expect(() => store.writeEntry('pad', text, player)).toThrow('bad text')
    // A checked edit never empties an entry.
    for (const text of ['', '  \n']) expect(() => store.editEntry('pad', 'x', text, {}, player)).toThrow('bad text')
    expect(store.writeEntry('pad', ' ' + 'x'.repeat(64 * 1024) + ' ', player).status).toBe('written')
    expect(() => store.writeEntry('pad', 'x', { via: 'live', by: 'bad\nlabel' })).toThrow('bad label')
    expect(() => store.writeEntry('pad', 'x', { via: 'web' as 'live', by: null })).toThrow('bad writer')
    expect(() => store.editEntry('pad', 'a', 'b', { 'Bad name': 'x' }, player)).toThrow('bad name')
    expect(() => store.removeEntry('alias/pad', player)).toThrow('bad path')
  })

  it('writes nothing where a media file uses the name', () => {
    const store = open()
    mkdirSync(join(content, 'pics'))
    writeFileSync(join(content, 'pics', 'sky.png'), 'png')
    writeFileSync(join(content, 'pics', 'skyline.txt'), 'x')
    // An extension is lower case: moon.PNG is not a media file.
    writeFileSync(join(content, 'pics', 'moon.PNG'), 'png')
    expect(store.writeEntry('pics/sky', '(x)', player)).toEqual({ status: 'media' })
    expect(existsSync(file('pics/sky'))).toBe(false)
    expect(store.writeEntry('pics/skyline', '(x)', player).status).toBe('written')
    expect(store.writeEntry('pics/moon', '(x)', player).status).toBe('written')
    expect(store.records().map((record) => record.name)).toEqual(['pics/skyline', 'pics/moon'])
  })

  it('edits only the middle of a file when the source did not change', () => {
    const store = open()
    writeFileSync(file('pad'), '\n  (sine 440)  \n\n')
    writeFileSync(file('lead'), '(saw 1)\n')
    expect(store.editEntry('pad', '(sine 440)', ' (sine 220) ', { lead: '(saw 1)' }, player)).toEqual({
      status: 'written',
      text: '(sine 220)',
    })
    expect(readFileSync(file('pad'), 'utf8')).toBe('\n  (sine 220)  \n\n')
    expect(store.editEntry('pad', '(sine 440)', '(x)', {}, player)).toEqual({
      status: 'conflict',
      current: '(sine 220)',
    })
    expect(store.editEntry('pad', '(sine 220)', '(x)', { lead: '(saw 2)' }, player)).toEqual({
      status: 'conflict',
      current: '(sine 220)',
    })
    expect(store.editEntry('pad', '(sine 220)', '(x)', { other: '(y)' }, player)).toEqual({
      status: 'conflict',
      current: '(sine 220)',
    })
    expect(store.editEntry('gone', '(a)', '(b)', {}, player)).toEqual({ status: 'conflict', current: null })
    expect(readFileSync(file('pad'), 'utf8')).toBe('\n  (sine 220)  \n\n')
    const [record] = store.records()
    // The first record of a file that the log did not know holds the text before as `base`.
    expect(record).toMatchObject({
      before: hash('(sine 440)'),
      after: hash('(sine 220)'),
      base: '(sine 440)',
      text: '(sine 220)',
    })
    expect(store.text(hash('(sine 440)'))).toBe('(sine 440)')
  })

  it('removes a file and records no file after', () => {
    const store = open()
    store.writeEntry('pad', '(a)', player)
    expect(store.removeEntry('pad', tool)).toEqual({ removed: true })
    expect(existsSync(file('pad'))).toBe(false)
    expect(store.removeEntry('pad', tool)).toEqual({ removed: false })
    const records = store.records()
    expect(records).toHaveLength(2)
    expect(records[1]).toMatchObject({ before: hash('(a)'), after: null, by: 'claude' })
    expect(records[1]).not.toHaveProperty('text')
    expect(records[1]).not.toHaveProperty('base')
  })

  it('adds a catch-up record when the file changed outside the store', () => {
    const store = open()
    store.writeEntry('pad', '(a)', player)
    writeFileSync(file('pad'), '(b)\n')
    store.writeEntry('pad', '(c)', tool)
    const records = store.records()
    expect(records.map((record) => [record.via, record.by, record.text])).toEqual([
      ['live', 'player', '(a)'],
      ['file', null, '(b)'],
      ['tool', 'claude', '(c)'],
    ])
    // The text before is in the log already, so the record holds no `base`.
    expect(records[2]).not.toHaveProperty('base')
    writeFileSync(file('pad'), '(d)\n')
    rmSync(file('pad'))
    store.removeEntry('pad', tool)
    expect(store.records().slice(3)).toMatchObject([{ via: 'file', before: hash('(c)'), after: null }])
    expectChains(store.records())
  })

  it('holds texts with quotes, back slashes, line breaks, separators and emoji', () => {
    const store = open()
    const texts = ['"say" \\ "it"', 'one\ntwo\r\nthree', `line${LS}separator`, '(text "🌊🎛️")']
    for (const text of texts) store.writeEntry('pad', text, tool)
    expect(logLines()).toHaveLength(texts.length)
    for (const text of texts) expect(store.text(hash(text))).toBe(text)
    expect(store.records().map((record) => record.text)).toEqual(texts)
    expect(readFileSync(file('pad'), 'utf8')).toBe(texts.at(-1) + '\n')
  })

  it('never writes over or removes a file whose text it cannot hold', () => {
    const store = open()
    const bad = Buffer.from([0x28, 0xff, 0xfe, 0x29])
    const long = 'x'.repeat(64 * 1024 + 6) + '\n'
    writeFileSync(file('pad'), bad)
    writeFileSync(file('long'), long)
    writeFileSync(file('big'), 'x'.repeat(1024 * 1024 + 1))
    // A write or a removal would lose a text that no record can hold. The store refuses, and the file stays.
    for (const name of ['pad', 'long', 'big']) {
      expect(() => store.writeEntry(name, '(a)', player), name).toThrow('cannot hold')
      expect(() => store.removeEntry(name, player), name).toThrow('cannot hold')
    }
    expect(() => store.editEntry('long', long.trim(), '(a)', {}, player)).toThrow('cannot hold')
    expect(readFileSync(file('pad')).equals(bad)).toBe(true)
    expect(readFileSync(file('long'), 'utf8')).toBe(long)
    expect(store.records()).toEqual([])
    // The watcher sees a file that is not UTF-8: the store reads the bytes itself and records nothing.
    writeFileSync(file('other'), Buffer.from([0x28, 0xff, 0x29]))
    expect(store.observeEntry('other', null)).toBeUndefined()
    expect(store.records()).toEqual([])
    // A person repairs the file itself. Then each write works again, and no record says "no file" falsely.
    writeFileSync(file('pad'), '(fixed)\n')
    expect(store.writeEntry('pad', '(a)', player).status).toBe('written')
    const [write] = store.records()
    expect(write).toMatchObject({ before: hash('(fixed)'), base: '(fixed)', after: hash('(a)') })
    expect(store.undo(write!.n, player)).toMatchObject({ status: 'done', text: '(fixed)' })
    expect(readFileSync(file('pad'), 'utf8')).toBe('(fixed)\n')
  })

  it('does not undo into a file whose text it cannot hold', () => {
    const store = open()
    store.writeEntry('pad', '(a)', player)
    store.writeEntry('pad', '(b)', player)
    writeFileSync(file('pad'), 'x'.repeat(70 * 1024))
    expect(store.undo(2, player)).toEqual({ status: 'changed' })
    expect(readFileSync(file('pad'), 'utf8')).toHaveLength(70 * 1024)
  })
})

describe('the watcher', () => {
  it('records a change that a program made to a file, once', () => {
    const store = open()
    // A plain program writes the file. The watcher gives the store only the name and the text it knew before.
    writeFileSync(file('pad'), '(a)\n')
    const first = store.observeEntry('pad', '(old)')
    expect(first).toMatchObject({
      n: 1,
      via: 'file',
      by: null,
      before: hash('(old)'),
      after: hash('(a)'),
      base: '(old)',
      text: '(a)',
    })
    expect(store.observeEntry('pad', '(old)')).toBeUndefined()
    rmSync(file('pad'))
    expect(store.observeEntry('pad', '(a)')).toMatchObject({ before: hash('(a)'), after: null })
    expect(store.observeEntry('pad')).toBeUndefined()
    expect(store.observeEntry('new')).toBeUndefined()
    writeFileSync(file('same'), '(s)\n')
    expect(store.observeEntry('same', '(s)')).toBeUndefined()
    writeFileSync(file('fresh'), '(f)\n')
    expect(store.observeEntry('fresh')).toMatchObject({ before: null, after: hash('(f)') })
    expect(store.observeEntry('Bad')).toBeUndefined()
    expect(store.observeMedia('pics/sky', 120)).toMatchObject({
      kind: 'media',
      name: 'pics/sky',
      size: 120,
      before: null,
      after: null,
    })
    expect(store.observeMedia('pics/sky', null)?.size).toBeNull()
    expect(store.observeMedia('pics/sky', -1)).toBeUndefined()
    expect(store.records()).toHaveLength(5)
  })

  it('records what the disk holds, not a text that the watcher read before another writer wrote', () => {
    const player1 = open()
    const bridge = open()
    player1.writeEntry('pad', '(one)', player)
    // The watcher of the player read "(two)" from a plain write. Before it gets the lock, a tool writes "(three)".
    writeFileSync(file('pad'), '(two)\n')
    bridge.writeEntry('pad', '(three)', tool)
    // The watcher now tells the store. The store reads the file: the record of the tool has that text already.
    expect(player1.observeEntry('pad', '(one)')).toBeUndefined()
    const records = player1.records()
    expectChains(records)
    expect(records.at(-1)).toMatchObject({ via: 'tool', after: hash('(three)') })
    expect(records.map((record) => record.text)).toEqual(['(one)', '(two)', '(three)'])
    expect(readFileSync(file('pad'), 'utf8')).toBe('(three)\n')
  })

  it('appends nothing for a write that another store recorded', () => {
    const a = open()
    const b = open()
    a.writeEntry('pad', '(a)', player)
    expect(b.observeEntry('pad', null)).toBeUndefined()
    expect(b.records()).toHaveLength(1)
  })
})

describe('history and undo', () => {
  it('lists records in pages with no texts', () => {
    const store = open()
    for (let i = 1; i <= 60; i++) store.writeEntry('pad', `(n ${i})`, player)
    const page = store.history()
    expect(page.records).toHaveLength(50)
    expect(page.more).toBe(true)
    expect(page.records[0]!.n).toBe(11)
    expect(page.records.at(-1)!.n).toBe(60)
    for (const record of page.records) {
      expect(record).not.toHaveProperty('text')
      expect(record).not.toHaveProperty('base')
    }
    expect(store.history({ limit: 5, before: 11 }).records.map((record) => record.n)).toEqual([6, 7, 8, 9, 10])
    expect(store.history({ limit: 5, before: 4 })).toMatchObject({
      more: false,
      records: [{ n: 1 }, { n: 2 }, { n: 3 }],
    })
    expect(store.history({ limit: 1000 }).records).toHaveLength(60)
    expect(store.history({ limit: 0 }).records).toHaveLength(50)
    expect(store.records(58).map((record) => record.text)).toEqual(['(n 59)', '(n 60)'])
  })

  it('takes back an edit with a new edit, and an undo of an undo is a redo', () => {
    const store = open()
    store.writeEntry('pad', '(a)', player)
    store.writeEntry('pad', '(b)', player)
    const undone = store.undo(2, tool)
    expect(undone).toMatchObject({
      status: 'done',
      text: '(a)',
      record: { n: 3, undoes: 2, before: hash('(b)'), after: hash('(a)'), by: 'claude' },
    })
    expect(readFileSync(file('pad'), 'utf8')).toBe('(a)\n')
    expect(store.undo(2, tool)).toEqual({ status: 'changed' })
    expect(store.undo(3, tool)).toMatchObject({ status: 'done', text: '(b)', record: { undoes: 3 } })
    expect(readFileSync(file('pad'), 'utf8')).toBe('(b)\n')
    // Undo of the first write removes the file only when the disk still holds its text.
    expect(store.undo(1, tool)).toEqual({ status: 'changed' })
    store.writeEntry('new', '(n)', player)
    expect(store.undo(5, tool)).toMatchObject({ status: 'done', text: null, record: { after: null } })
    expect(existsSync(file('new'))).toBe(false)
    expect(store.undo(6, tool)).toMatchObject({ status: 'done', text: '(n)' })
    expect(store.undo(99, tool)).toEqual({ status: 'no-record' })
    expect(store.undo(1.5, tool)).toEqual({ status: 'no-record' })
    store.observeMedia('sky', 1)
    store.markRelease('stmt1:' + 'c'.repeat(64), hash('manifest'), { via: 'tool', by: null })
    const [media, release] = store.records().slice(-2)
    expect(release).toMatchObject({
      kind: 'release',
      name: 'stmt1:' + 'c'.repeat(64),
      manifest: hash('manifest'),
      by: null,
    })
    expect(store.undo(media!.n, tool)).toEqual({ status: 'not-an-edit' })
    expect(store.undo(release!.n, tool)).toEqual({ status: 'not-an-edit' })
    expectChains(store.records())
  })

  it('needs the text before to undo, and never trusts a text with another hash', () => {
    const store = open()
    writeFileSync(file('pad'), '(new)\n')
    const lie = '(not the old text)'
    // A hand-written record: its `base` is not the text of its `before` hash.
    mkdirSync(live)
    writeFileSync(
      join(live, 'history.ndjson'),
      formatRecord({
        v: 1,
        n: 1,
        time: '2026-12-18T01:30:00.000Z',
        kind: 'entry',
        name: 'pad',
        before: hash('(old)'),
        after: hash('(new)'),
        via: 'tool',
        by: 'x',
        text: '(new)',
        base: lie,
      }) + '\n',
    )
    expect(store.text(hash('(old)'))).toBeUndefined()
    expect(store.text(hash('(new)'))).toBe('(new)')
    expect(store.text('sha256:bad')).toBeUndefined()
    expect(store.undo(1, tool)).toEqual({ status: 'no-text' })
    expect(readFileSync(file('pad'), 'utf8')).toBe('(new)\n')
  })
})

describe('the log', () => {
  it('skips damaged, too long, out of order and hand-written lines and is never rewritten', () => {
    const store = open()
    store.writeEntry('pad', '(a)', player)
    const good = store.records()[0]!
    const path = join(live, 'history.ndjson')
    appendFileSync(path, '{"v":1,broken\n')
    appendFileSync(path, 'x'.repeat(1024 * 1024 + 10) + '\n')
    appendFileSync(path, JSON.stringify({ ...good, n: 1, text: '(copy)' }) + '\n')
    appendFileSync(path, Buffer.from([0xff, 0x0a]))
    // A hand-written line in another key order is a valid record.
    const hand = {
      text: '(hand)',
      after: hash('(hand)'),
      before: hash('(a)'),
      v: 1,
      n: 6,
      time: good.time,
      kind: 'entry',
      name: 'pad',
      via: 'file',
      by: 'me',
    }
    appendFileSync(path, JSON.stringify(hand) + '\n')
    // A line with a number far above its own line number is not a record of the store. So a hand-written
    // line with a very large number cannot use up the numbers and stop each later write.
    const huge = { ...hand, text: '(huge)', before: hash('(hand)'), after: hash('(huge)') }
    appendFileSync(path, JSON.stringify({ ...huge, n: Number.MAX_SAFE_INTEGER }) + '\n')
    appendFileSync(path, JSON.stringify({ ...huge, n: 2 ** 20 + 9 }) + '\n')
    const before = readFileSync(path)
    expect(store.records().map((record) => record.n)).toEqual([1, 6])
    expect(store.text(hash('(huge)'))).toBeUndefined()
    writeFileSync(file('pad'), '(hand)\n')
    store.writeEntry('pad', '(b)', player)
    expect(store.records().map((record) => record.n)).toEqual([1, 6, 7])
    expect(readFileSync(path).subarray(0, before.length).equals(before)).toBe(true)
    expect(store.text(hash('(hand)'))).toBe('(hand)')
    expectChains(store.records())
  })

  it('keeps the later records of a log from which a person removed lines by hand', () => {
    const store = open()
    for (let i = 1; i <= 6; i++) store.writeEntry('pad', `(text ${i})`, player)
    const path = join(live, 'history.ndjson')
    const kept = readFileSync(path, 'utf8')
      .split('\n')
      .filter((line, i) => line && i !== 1 && i !== 2)
    writeFileSync(path, kept.join('\n') + '\n')
    // Records 2 and 3 are gone. Records 4, 5 and 6 are now on lines 2, 3 and 4, and they stay records.
    expect(store.records().map((record) => record.n)).toEqual([1, 4, 5, 6])
    expect(
      open()
        .records()
        .map((record) => record.n),
    ).toEqual([1, 4, 5, 6])
    store.writeEntry('pad', '(after)', player)
    expect(store.records().map((record) => record.n)).toEqual([1, 4, 5, 6, 7])
    expect(store.undo(7, player)).toMatchObject({ status: 'done', text: '(text 6)' })
  })

  it('reads a log the same way in a running store and in a new one, also after a rewrite in place', () => {
    const running = open()
    running.writeEntry('a', 'one two', player)
    running.writeEntry('b', '(b)', player)
    running.writeEntry('c', '(c)', player)
    const path = join(live, 'history.ndjson')
    // A program writes the log again in place: the same file, the same size, one more line break (the space
    // in the text of record 1 becomes a line break, so record 1 is now two lines that are no records).
    const bytes = readFileSync(path, 'utf8')
    const changed = bytes.replace('"one two"', '"one\ntwo"')
    expect(changed.length).toBe(bytes.length)
    const inode = lstatSync(path).ino
    writeFileSync(path, changed)
    expect(lstatSync(path).ino).toBe(inode)
    // Then a hand-written line with a number far above the others, and a write of the running store.
    const far = { ...running.records().at(-1)!, n: 5 + 2 ** 20, name: 'z', text: '(z)', after: hash('(z)') }
    appendFileSync(path, JSON.stringify(far) + '\n')
    running.writeEntry('a', 'next', player)
    const fresh = open()
    expect(view(fresh)).toEqual(view(running))
    expect(fresh.text(hash('next'))).toBe('next')
    // The rewrite destroyed record 1, the only record with the text before "next". Both stores say so.
    const last = running.records().at(-1)!.n
    expect(fresh.undo(last, player)).toEqual({ status: 'no-text' })
    expect(running.undo(last, player)).toEqual({ status: 'no-text' })
    expect(view(open())).toEqual(view(running))
  })

  it('closes a line that a stopped writer left with no line break', () => {
    const store = open()
    store.writeEntry('pad', '(a)', player)
    appendFileSync(join(live, 'history.ndjson'), '{"v":1,"n":2,"ti')
    expect(store.records()).toHaveLength(1)
    store.writeEntry('pad', '(b)', player)
    expect(store.records().map((record) => [record.n, record.text])).toEqual([
      [1, '(a)'],
      [2, '(b)'],
    ])
    expect(open().records()).toHaveLength(2)
  })

  it('reads the log again when it is removed or made shorter', () => {
    const store = open()
    store.writeEntry('pad', '(a)', player)
    store.writeEntry('pad', '(b)', player)
    rmSync(join(live, 'history.ndjson'))
    expect(store.records()).toEqual([])
    store.writeEntry('pad', '(c)', player)
    // The store knows no record of the name now: no catch-up, and the text before is the base.
    expect(store.records()).toMatchObject([{ n: 1, before: hash('(b)'), base: '(b)', text: '(c)' }])
    store.writeEntry('pad', '(d)', player)
    const lines = logLines()
    truncateSync(join(live, 'history.ndjson'), Buffer.byteLength(lines[0]! + '\n'))
    expect(store.records().map((record) => record.n)).toEqual([1])
    store.writeEntry('pad', '(e)', player)
    expect(store.records().map((record) => [record.n, record.via, record.text])).toEqual([
      [1, 'live', '(c)'],
      [2, 'file', '(d)'],
      [3, 'live', '(e)'],
    ])
  })

  it('keeps a complete chain for each name under 200 interleaved writes of two stores', () => {
    const stores = [open(), open()]
    const names = ['pad', 'lead', 'band/bass']
    let seed = 7
    const next = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31)
    for (let i = 0; i < 200; i++) {
      const store = stores[next() % 2]!
      const name = names[next() % names.length]!
      const choice = next() % 10
      if (choice === 0) store.removeEntry(name, player)
      else if (choice === 1 && existsSync(file(name))) writeFileSync(file(name), `(outside ${i})\n`)
      else if (choice === 2) store.observeEntry(name)
      else if (choice === 3) {
        const current = existsSync(file(name)) ? readFileSync(file(name), 'utf8').trim() : ''
        store.editEntry(name, current, `(edit ${i})`, {}, tool)
      } else store.writeEntry(name, `(write ${i} "${LS}")`, i % 2 ? player : tool)
    }
    for (const name of names) if (existsSync(file(name))) stores[0]!.writeEntry(name, '(final ' + name + ')', player)
    const records = stores[1]!.records()
    expect(records.map((record) => record.n)).toEqual(records.map((_, i) => i + 1))
    expect(stores[0]!.records()).toEqual(records)
    expectChains(records)
  })
})

describe('session words', () => {
  it('keeps the words as files, outside the history', () => {
    const store = open()
    expect(store.setSession('scene', 'intro')).toEqual({ changed: true })
    expect(store.setSession('scene', 'intro')).toEqual({ changed: false })
    expect(store.setSession('look/palette', 'warm')).toEqual({ changed: true })
    expect(readFileSync(join(live, 'session', 'scene.pal'), 'utf8')).toBe('intro\n')
    expect(readFileSync(join(live, 'session', 'look', 'palette.pal'), 'utf8')).toBe('warm\n')
    expect(open().session()).toEqual({ scene: 'intro', 'look/palette': 'warm' })
    expect(store.setSession('scene', null)).toEqual({ changed: true })
    expect(store.setSession('scene', null)).toEqual({ changed: false })
    expect(store.session()).toEqual({ 'look/palette': 'warm' })
    expect(store.records()).toEqual([])
    expect(() => store.setSession('other' as 'scene', 'x')).toThrow('bad name')
    expect(() => store.setSession('scene', 'Bad Value')).toThrow('bad name')
    expect(() => store.setSession('scene', '')).toThrow('bad name')
  })

  it('ignores a session file that is not plain or valid, and replaces it on write', () => {
    const store = open()
    store.setSession('look/change', 'fade')
    const elsewhere = join(root, 'target.pal')
    writeFileSync(elsewhere, 'secret\n')
    const path = join(live, 'session', 'scene.pal')
    symlinkSync(elsewhere, path)
    expect(store.session()).toEqual({ 'look/change': 'fade' })
    expect(store.setSession('scene', 'intro')).toEqual({ changed: true })
    expect(lstatSync(path).isFile()).toBe(true)
    expect(readFileSync(elsewhere, 'utf8')).toBe('secret\n')
    writeFileSync(join(live, 'session', 'look', 'change.pal'), 'x'.repeat(2000))
    writeFileSync(join(live, 'session', 'look', 'palette.pal'), 'Not A Name\n')
    expect(store.session()).toEqual({ scene: 'intro' })
    writeFileSync(path, 'outro')
    expect(store.session()).toEqual({ scene: 'outro' })
  })
})

/** A small script file in the temp folder, for a real second process. */
function script(body: string) {
  const path = join(root, `child-${Math.random().toString(36).slice(2)}.mjs`)
  writeFileSync(path, body)
  return path
}
function run(path: string, args: string[] = []) {
  const child = spawn(process.execPath, [path, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  let err = ''
  child.stdout!.on('data', (data) => (out += data))
  child.stderr!.on('data', (data) => (err += data))
  const line = (text: string) =>
    new Promise<void>((resolve, reject) => {
      const check = () => (out.includes(text) ? resolve() : undefined)
      child.stdout!.on('data', check)
      child.on('exit', () => (out.includes(text) ? resolve() : reject(new Error('child stopped: ' + err))))
      check()
    })
  const exit = new Promise<number | null>((resolve) => child.on('exit', resolve))
  return { child, line, exit, output: () => out + err }
}
function lockAs(pid: number) {
  mkdirSync(join(live, 'lock'), { recursive: true })
  writeFileSync(join(live, 'lock', 'owner'), pid + '\n')
}

describe('the lock', () => {
  it('waits for the lock of a real second process', async () => {
    open().writeEntry('pad', '(a)', player)
    const holder = run(
      script(`
        import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
        import { join } from 'node:path'
        const lock = join(process.argv[2], 'lock')
        mkdirSync(lock)
        writeFileSync(join(lock, 'owner'), process.pid + '\\n')
        console.log('held')
        setTimeout(() => { rmSync(lock, { recursive: true }); process.exit(0) }, 400)
      `),
      [live],
    )
    await holder.line('held')
    const start = Date.now()
    expect(open().writeEntry('pad', '(b)', player).status).toBe('written')
    expect(Date.now() - start).toBeGreaterThanOrEqual(200)
    expect(await holder.exit).toBe(0)
    expect(open().records()).toHaveLength(2)
  })

  it('breaks the lock of a process that is gone, and a lock that is old', async () => {
    const gone = run(script('process.exit(0)'))
    await gone.exit
    lockAs(gone.child.pid!)
    const start = Date.now()
    expect(open().writeEntry('pad', '(a)', player).status).toBe('written')
    expect(Date.now() - start).toBeLessThan(1000)
    lockAs(process.ppid)
    const old = new Date(Date.now() - 60_000)
    utimesSync(join(live, 'lock'), old, old)
    expect(open().writeEntry('pad', '(b)', player).status).toBe('written')
    expect(existsSync(join(live, 'lock'))).toBe(false)
  })

  it('gives up with busy after 5 seconds', () => {
    open().writeEntry('pad', '(a)', player)
    lockAs(process.ppid)
    const start = Date.now()
    expect(() => open().writeEntry('pad', '(b)', player)).toThrow('busy')
    expect(Date.now() - start).toBeGreaterThanOrEqual(5000)
    // Keep the lock younger than 10 seconds for the second wait.
    const fresh = new Date()
    utimesSync(join(live, 'lock'), fresh, fresh)
    writeFileSync(file('pad'), '(c)\n')
    const waited = Date.now()
    expect(open().observeEntry('pad')).toBeUndefined()
    // A watcher waits a short time only: the change gets a catch-up record at the next write.
    expect(Date.now() - waited).toBeLessThan(2000)
    // A lock of another process stays.
    expect(readFileSync(join(live, 'lock', 'owner'), 'utf8')).toBe(process.ppid + '\n')
  }, 20_000)

  it('keeps one chain when a real second process writes at the same time', async () => {
    const store = pathToFileURL(join(import.meta.dirname, 'store.ts')).href
    const writer = run(
      script(`
        const { openLive } = await import(${JSON.stringify(store)})
        const [live, content] = process.argv.slice(2)
        const store = openLive({ live, content })
        const pause = new Int32Array(new SharedArrayBuffer(4))
        for (let i = 0; i < 100; i++) {
          const name = ['pad', 'lead'][i % 2]
          if (i % 7 === 6) store.removeEntry(name, { via: 'tool', by: 'child' })
          else store.writeEntry(name, '(child ' + i + ')', { via: 'tool', by: 'child' })
          if (i > 0) continue
          // The parent writes after this first record. The child waits for one record of the parent, so the
          // two processes surely write in turn at least one time. The other 99 writes race.
          const mine = store.records().length
          console.log('ready')
          const until = Date.now() + 20000
          while (!store.records().slice(mine).some((record) => record.by === 'player')) {
            if (Date.now() > until) throw new Error('The parent did not write.')
            Atomics.wait(pause, 0, 0, 5)
          }
        }
        console.log('done')
      `),
      [live, content],
    )
    const parent = open()
    parent.writeEntry('pad', '(start)', player)
    await writer.line('ready')
    for (let i = 0; i < 100; i++) {
      const name = ['lead', 'pad'][i % 2]!
      if (i % 5 === 4) writeFileSync(file(name), `(outside ${i})\n`)
      else parent.writeEntry(name, `(parent ${i})`, player)
    }
    expect(await writer.exit, writer.output()).toBe(0)
    parent.writeEntry('pad', '(end pad)', player)
    parent.writeEntry('lead', '(end lead)', player)
    const records = parent.records()
    expect(records.map((record) => record.n)).toEqual(records.map((_, i) => i + 1))
    expect(new Set(records.map((record) => record.by))).toEqual(new Set(['player', 'child', null]))
    expect(records.filter((record) => record.by === 'child').length).toBeGreaterThan(80)
    // The two processes wrote at the same time: records of the parent sit between records of the child.
    const byChild = records.map((record) => record.by === 'child')
    const between = records.slice(byChild.indexOf(true), byChild.lastIndexOf(true))
    expect(between.some((record) => record.by === 'player')).toBe(true)
    expectChains(records)
    expect(existsSync(join(live, 'lock'))).toBe(false)
  }, 30_000)
})

const fixed = () => new Date('2026-12-18T01:30:00.000Z')
const storeUrl = () => pathToFileURL(join(import.meta.dirname, 'store.ts')).href

/** Runs one store call in a real child process: a call that blocks must not hang the test. */
function inChild(body: string) {
  const path = script(`
    const { openLive } = await import(${JSON.stringify(storeUrl())})
    const [live, content] = process.argv.slice(2)
    const store = openLive({ live, content })
    ${body}
  `)
  return spawnSync(process.execPath, [path, live, content], { timeout: 5000, encoding: 'utf8' })
}

describe('attacks', () => {
  it('does not act on another record when the log was rewritten in place', () => {
    const store = open(fixed)
    store.writeEntry('a', 'one', player)
    store.writeEntry('b', 'two', player)
    store.writeEntry('c', 'tri', player)
    const [one, two, three] = logLines()
    expect(two!.length).toBe(three!.length)
    // An editor writes the same bytes in another order into the same file (the same inode).
    writeFileSync(join(live, 'history.ndjson'), [one, three, two, ''].join('\n'))
    const result = store.undo(2, player)
    // Record 2 is the write of `b`. The file of `c` must stay.
    expect(existsSync(file('c'))).toBe(true)
    if (result.status === 'done') expect(result.record.name).toBe('b')
    for (const record of store.history().records) expect(record.n).toBeGreaterThan(0)
    const listed = store.records()
    expect(new Set(listed.map((record) => record.n)).size).toBe(listed.length)
  })

  it('keeps its own record when a direct writer left a whole record with no line break', () => {
    const store = open(fixed)
    store.writeEntry('pad', 'one', player)
    const [first] = store.records()
    const stub = formatRecord({ ...first!, n: 2, name: 'lead', by: 'direct' })
    appendFileSync(join(live, 'history.ndjson'), stub)
    store.writeEntry('pad', 'two', tool)
    const records = store.records()
    expect(records.filter((record) => record.by === 'claude')).toHaveLength(1)
    expect(new Set(records.map((record) => record.n)).size).toBe(records.length)
    expect(records.at(-1)!.after).toBe(hash('two'))
  })

  it('does not hang on a FIFO at a session file', () => {
    open().setSession('scene', 'intro')
    rmSync(join(live, 'session', 'scene.pal'))
    execFileSync('mkfifo', [join(live, 'session', 'scene.pal')])
    const result = inChild(`console.log(JSON.stringify(store.session()))`)
    expect(result.signal, result.stderr).toBeNull()
    expect(result.stdout.trim()).toBe('{}')
  })

  it('does not hang on a FIFO at an entry file', () => {
    execFileSync('mkfifo', [file('pad')])
    const result = inChild(`
      try { store.writeEntry('pad', 'one', { via: 'live', by: null }) } catch (error) { console.log(error.message) }
      try { store.editEntry('lead', 'x', 'y', { pad: 'one' }, { via: 'live', by: null }) } catch (error) { console.log(error.message) }
      console.log('done')
    `)
    expect(result.signal, result.stderr).toBeNull()
    expect(result.stdout).toContain('done')
    expect(lstatSync(file('pad')).isFIFO()).toBe(true)
  })

  it('makes the last record equal the disk when the file cannot be written', () => {
    const store = open()
    mkdirSync(join(content, 'ro'))
    store.writeEntry('ro/pad', 'one', player)
    chmodSync(join(content, 'ro'), 0o555)
    chmodSync(file('ro/pad'), 0o444)
    try {
      expect(() => store.writeEntry('ro/new', 'two', player)).toThrow()
      expect(() => store.writeEntry('ro/pad', 'two', player)).toThrow()
    } finally {
      chmodSync(join(content, 'ro'), 0o755)
    }
    expect(readFileSync(file('ro/pad'), 'utf8')).toBe('one\n')
    expect(existsSync(join(live, 'lock'))).toBe(false)
    const records = store.records()
    expectChains(records)
    expect(existsSync(file('ro/new'))).toBe(false)
  })

  it('releases the lock when a write throws', () => {
    const store = open()
    store.writeEntry('pad', 'one', player)
    mkdirSync(file('dir'))
    expect(() => store.writeEntry('dir', 'two', player)).toThrow()
    expect(() => store.editEntry('pad', 'one', 'two', { Bad: 'x' }, player)).toThrow('bad name')
    expect(existsSync(join(live, 'lock'))).toBe(false)
    expect(store.records()).toHaveLength(1)
  })

  it('refuses each name that is not NAME and finds a media file of the same name', () => {
    const store = open()
    for (const name of ['Pad', '../pad', 'a//b', 'a/./b', 'a/../b', '/pad', 'pad/', 'pad.pal', 'a\\b', '', ' pad'])
      expect(() => store.writeEntry(name, 'x', player), name).toThrow('bad name')
    writeFileSync(join(content, 'sky.png'), 'x')
    expect(store.writeEntry('sky', 'x', player)).toEqual({ status: 'media' })
    expect(existsSync(file('sky'))).toBe(false)
  })

  it('takes texts at the limits and refuses the rest', () => {
    const store = open()
    expect(store.writeEntry('a', 'x'.repeat(64 * 1024), player).status).toBe('written')
    for (const text of ['x'.repeat(64 * 1024 + 1), 'a\uD800b'])
      expect(() => store.writeEntry('b', text, player)).toThrow('bad text')
    const hard = 'a\u0000"\\\n' + LS + '\u{1F600}b'
    store.writeEntry('b', hard, player)
    store.writeEntry('b', 'plain', player)
    const [, write] = store.records().slice(-2)
    expect(store.text(write!.before!)).toBe(hard)
    expect(store.undo(write!.n, player)).toMatchObject({ status: 'done', text: hard })
    expect(readFileSync(file('b'), 'utf8')).toBe(hard + '\n')
  })

  it('holds an entry with no text, as the player could always write one', () => {
    const store = open()
    store.writeEntry('pad', '(a)', player)
    // A text of white space only is the empty text. The file gets one line break, as before the history.
    for (const text of ['', ' \n\t ', LS]) {
      expect(store.writeEntry('pad', text, player)).toMatchObject({ status: 'written', text: '' })
      expect(readFileSync(file('pad'), 'utf8')).toBe('\n')
    }
    const empty = store.records().at(-1)!
    expect(empty).toMatchObject({ before: hash('(a)'), after: hash(''), text: '' })
    expect(store.text(hash(''))).toBe('')
    // No file and a file with no text are two states.
    expect(store.removeEntry('pad', player)).toEqual({ removed: true })
    expect(store.records().at(-1)).toMatchObject({ before: hash(''), after: null })
    // A program writes a file with no text: the watcher records it.
    writeFileSync(file('pad'), '\n\n')
    expect(store.observeEntry('pad')).toMatchObject({ via: 'file', before: null, after: hash(''), text: '' })
    // A checked edit and an undo go from and to the empty text.
    expect(store.editEntry('pad', '', '(b)', {}, tool)).toEqual({ status: 'written', text: '(b)' })
    const edit = store.records().at(-1)!
    expect(store.undo(edit.n, player)).toMatchObject({ status: 'done', text: '' })
    expect(readFileSync(file('pad'), 'utf8').trim()).toBe('')
    expect(existsSync(file('pad'))).toBe(true)
    expectChains(store.records())
  })

  it('gives the empty answer and never throws when the folder cannot be read', () => {
    const store = open()
    store.writeEntry('pad', 'one', player)
    store.setSession('scene', 'intro')
    chmodSync(live, 0o000)
    try {
      const fresh = open()
      expect(fresh.history()).toEqual({ records: [], more: false })
      expect(fresh.records()).toEqual([])
      expect(fresh.text(hash('one'))).toBeUndefined()
      expect(fresh.session()).toEqual({})
      expect(fresh.observeEntry('pad', 'one')).toBeUndefined()
      expect(fresh.observeMedia('sky', 1)).toBeUndefined()
    } finally {
      chmodSync(live, 0o755)
    }
  })

  it('keeps complete chains through 500 writes, edits, removals and undos of two processes and a direct writer', async () => {
    const names = ['pad', 'lead', 'bass']
    const child = run(
      script(`
        const { openLive } = await import(${JSON.stringify(storeUrl())})
        const [live, content] = process.argv.slice(2)
        const store = openLive({ live, content })
        const me = { via: 'tool', by: 'child' }
        const names = ${JSON.stringify(names)}
        console.log('ready')
        for (let i = 0; i < 200; i++) {
          const name = names[i % 3]
          if (i % 9 === 8) store.removeEntry(name, me)
          else if (i % 4 === 3) {
            const last = store.records().filter((r) => r.kind === 'entry').at(-1)
            if (last) store.undo(last.n, me)
          } else if (i % 5 === 2) {
            try {
              const now = (await import('node:fs')).readFileSync(content + '/' + name + '.pal', 'utf8').trim()
              store.editEntry(name, now, '(child edit ' + i + ')', {}, me)
            } catch {}
          } else store.writeEntry(name, '(child ' + i + ')', me)
        }
        console.log('done')
      `),
      [live, content],
    )
    const parent = open()
    parent.writeEntry('pad', '(start)', player)
    await child.line('ready')
    const undone: { text: string | null; status: string }[] = []
    for (let i = 0; i < 300; i++) {
      const name = names[i % 3]!
      if (i % 6 === 5) writeFileSync(file(name), `(direct ${i})\n`)
      else if (i % 11 === 10) rmSync(file(name), { force: true })
      else if (i % 4 === 1) {
        const last = parent
          .records()
          .filter((record) => record.kind === 'entry')
          .at(-1)!
        const result = parent.undo(last.n, player)
        if (result.status === 'done') undone.push({ text: result.text, status: result.status })
      } else if (i % 7 === 3) parent.removeEntry(name, player)
      else parent.writeEntry(name, `(parent ${i})`, player)
    }
    expect(await child.exit, child.output()).toBe(0)
    // The watcher of the player sees the files now.
    for (const name of names) parent.observeEntry(name)
    const records = parent.records()
    expect(records.map((record) => record.n)).toEqual(records.map((_, i) => i + 1))
    expect(records.length).toBeGreaterThan(400)
    expect(undone.length).toBeGreaterThan(10)
    expectChains(records)
    // Each text of the chain can come back, and each undo wrote the text of the record before.
    for (const record of records) {
      if (record.kind !== 'entry') continue
      if (record.after !== null) expect(hash(parent.text(record.after)!)).toBe(record.after)
      if (record.undoes !== undefined) {
        const target = records[record.undoes - 1]!
        expect(record.after).toBe(target.before)
        expect(record.name).toBe(target.name)
      }
    }
    expect(existsSync(join(live, 'lock'))).toBe(false)
  }, 60_000)

  it('lets one breaker at a time take an old lock when many processes find it at once', async () => {
    for (let round = 0; round < 3; round++) {
      rmSync(live, { recursive: true, force: true })
      rmSync(file('pad'), { force: true })
      lockAs(process.pid)
      const old = new Date(Date.now() - 60_000)
      utimesSync(join(live, 'lock'), old, old)
      const at = Date.now() + 1500
      const path = script(`
        const { openLive } = await import(${JSON.stringify(storeUrl())})
        const [live, content, at, id] = process.argv.slice(2)
        const store = openLive({ live, content })
        while (Date.now() < Number(at)) {}
        for (let i = 0; i < 5; i++) store.writeEntry('pad', 'p' + id + '-' + i, { via: 'tool', by: 'c' + id })
      `)
      const children = Array.from({ length: 12 }, (_, id) => run(path, [live, content, String(at), String(id)]))
      for (const child of children) expect(await child.exit, child.output()).toBe(0)
      const records = open().records()
      expect(records.map((record) => record.n)).toEqual(records.map((_, i) => i + 1))
      expect(records).toHaveLength(60)
      expectChains(records)
    }
  }, 60_000)
})
