import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { EditRecord } from '../../../deps.ts'
import { hasControl } from '../../shared/_domain/plain.ts'
import { changeLines, compareFiles, entryMarks, entryOf, markChanges, sinceRelease, unlistedLines } from './changes.ts'

const hashOf = (text: string) => 'sha256:' + createHash('sha256').update(text, 'utf8').digest('hex')
const h = (n: number) => 'sha256:' + n.toString(16).padStart(64, '0')

let n = 0
function entry(name: string, text: string | null, more: Partial<EditRecord> = {}): EditRecord {
  n++
  return {
    v: 1,
    n,
    time: '2026-12-17T00:00:00.000Z',
    kind: 'entry',
    name,
    before: null,
    after: text === null ? null : hashOf(text),
    via: 'live',
    by: null,
    ...(text === null ? {} : { text }),
    ...more,
  }
}
function release(manifest: string): EditRecord {
  n++
  return {
    v: 1,
    n,
    time: '2026-12-17T00:00:00.000Z',
    kind: 'release',
    name: 'stmt1:' + '0'.repeat(64),
    before: null,
    after: null,
    via: 'tool',
    by: null,
    manifest,
  }
}

describe('compareFiles', () => {
  it('gives each file as added when there are no old files, sorted by path', () => {
    const now = new Map([
      ['scape.pal', h(1)],
      ['content/b.pal', h(2)],
      ['content/a.pal', h(3)],
    ])
    expect(compareFiles(undefined, now)).toEqual([
      { path: 'content/a.pal', change: 'added' },
      { path: 'content/b.pal', change: 'added' },
      { path: 'scape.pal', change: 'added' },
    ])
  })

  it('finds an added, a changed and a removed file, and leaves out a file that is the same', () => {
    const old = new Map([
      ['scape.pal', h(1)],
      ['content/tempo.pal', h(2)],
      ['content/old.pal', h(3)],
      ['content/sky.png', h(4)],
    ])
    const now = new Map([
      ['scape.pal', h(1)],
      ['content/tempo.pal', h(5)],
      ['content/new.pal', h(6)],
      ['content/sky.png', h(7)],
    ])
    expect(compareFiles(old, now)).toEqual([
      { path: 'content/new.pal', change: 'added' },
      { path: 'content/old.pal', change: 'removed' },
      { path: 'content/sky.png', change: 'changed' },
      { path: 'content/tempo.pal', change: 'changed' },
    ])
    expect(compareFiles(old, old)).toEqual([])
  })
})

describe('entryOf', () => {
  it('gives the entry name of a path, and nothing for other files', () => {
    expect(entryOf('content/band/keys.pal')).toBe('band/keys')
    expect(entryOf('content/sky.png')).toBeUndefined()
    expect(entryOf('scape.pal')).toBeUndefined()
    expect(entryOf('statements/a.json')).toBeUndefined()
  })

  it('gives the entry name for each letter case of the extension, as the player and the package read it', () => {
    expect(entryOf('content/tempo.PAL')).toBe('tempo')
    expect(entryOf('content/band/keys.Pal')).toBe('band/keys')
    const marked = markChanges([{ path: 'content/tempo.PAL', change: 'changed' }], [], new Map(), hashOf)
    expect(marked[0]!.marks).toEqual(['no record'])
  })
})

describe('sinceRelease', () => {
  it('keeps the records after the last mark of the accepted manifest, or all of them', () => {
    const a = entry('a', '1')
    const mark = release(h(9))
    const b = entry('a', '2')
    const other = release(h(8))
    const c = entry('a', '3')
    const all = [a, mark, b, other, c]
    expect(sinceRelease(all, h(9))).toEqual([b, other, c])
    expect(sinceRelease(all, h(7))).toEqual(all)
    expect(sinceRelease(all, undefined)).toEqual(all)
    expect(sinceRelease([a, mark, b, release(h(9)), c], h(9))).toEqual([c])
  })
})

describe('entryMarks', () => {
  it('gives each kind of writer once, in the order of the log', () => {
    const records = [
      entry('tempo', '1', { by: 'claude', via: 'tool' }),
      entry('tempo', '2', { by: 'player' }),
      entry('tempo', '3'),
      entry('tempo', '4', { via: 'file' }),
      entry('tempo', '5', { by: 'claude', via: 'tool' }),
      entry('other', '6', { by: 'codex', via: 'tool' }),
    ]
    expect(entryMarks('tempo', records, hashOf('5'), hashOf)).toEqual([
      'label claude',
      'the player',
      'no label',
      'file change',
    ])
  })

  it('says no record when the last record does not hold the text of the file now', () => {
    const records = [entry('tempo', '1', { by: 'claude' })]
    expect(entryMarks('tempo', records, hashOf('2'), hashOf)).toEqual(['label claude', 'no record'])
    expect(entryMarks('tempo', [], hashOf('2'), hashOf)).toEqual(['no record'])
    // The store cannot hold the text of the file now: no record can hold it.
    expect(entryMarks('tempo', records, undefined, hashOf)).toEqual(['label claude', 'no record'])
  })

  it('says no record for a record whose text is not the text of its hash', () => {
    const lie = { ...entry('tempo', '1', { by: 'claude' }), text: 'something else' }
    expect(entryMarks('tempo', [lie], hashOf('1'), hashOf)).toEqual(['label claude', 'no record'])
  })

  it('takes a removal whose last record says that there is no file', () => {
    const records = [entry('old', '1'), entry('old', null, { before: hashOf('1'), by: 'claude' })]
    expect(entryMarks('old', records, null, hashOf)).toEqual(['no label', 'label claude'])
    expect(entryMarks('old', records.slice(0, 1), null, hashOf)).toEqual(['no label', 'no record'])
  })
})

describe('markChanges and the lines', () => {
  it('marks entries only and gives one line for each change', () => {
    const changes = markChanges(
      [
        { path: 'content/sky.png', change: 'changed' },
        { path: 'content/tempo.pal', change: 'changed' },
      ],
      [entry('tempo', '7', { by: 'claude' })],
      new Map([['content/tempo.pal', hashOf('7')]]),
      hashOf,
    )
    expect(changes).toEqual([
      { path: 'content/sky.png', change: 'changed', marks: [] },
      { path: 'content/tempo.pal', change: 'changed', marks: ['label claude'] },
    ])
    const lines = changeLines(
      { kind: 'release', sequence: 2, manifest: h(1), from: 'package', where: 'releases/x.scape' },
      changes,
    )
    expect(lines).toHaveLength(3)
    expect(lines[0]).toContain('since release 2')
    expect(lines[1]).toBe('    changed  content/sky.png')
    expect(lines[2]).toBe('    changed  content/tempo.pal  (label claude)')
  })

  it('lists each of 300 changes, and says that each file is new for the first release', () => {
    const changes = Array.from({ length: 300 }, (_, i) => ({
      path: `content/e${String(i).padStart(3, '0')}.pal`,
      change: 'added' as const,
      marks: [],
    }))
    const lines = changeLines({ kind: 'first' }, changes)
    expect(lines).toHaveLength(301)
    expect(lines[0]).toContain('each file is new: 300 files')
    expect(lines.at(-1)).toBe('    added    content/e299.pal')
    expect(changeLines({ kind: 'release', sequence: 0, manifest: h(1), from: 'git', where: 'sha1:ab' }, [])).toEqual([
      '  Changes   no file changed since release 0 that you accepted',
    ])
  })

  it('never prints a control character of a path or a mark', () => {
    const lines = changeLines({ kind: 'first' }, [
      { path: 'content/\u001b[2Jx.pal', change: 'added', marks: ['label \u001b]0;evil\u0007', '‮abc'] },
    ])
    for (const line of lines) expect(hasControl(line)).toBe(false)
    expect(lines[1]).toContain('label ?]0;evil?')
    const unlisted = unlistedLines(3, ['content/\u0007.pal'])
    expect(unlisted[1]).toBe('    file     content/?.pal')
  })
})
