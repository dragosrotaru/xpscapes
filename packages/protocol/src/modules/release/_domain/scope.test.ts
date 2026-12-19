import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { sha256Hex } from '../../../lib/sha256.ts'
import { roleOf as roleOfRole } from './role.ts'
import {
  CHECKPOINT_GRANT,
  CHECKPOINT_ROTATION,
  checkpointConflict,
  checkpointMoves,
  checkpointOlder,
  effectiveRegistryDeadline,
  FOLDER_ID_FORM,
  folderName,
  parseScopeTime,
  roleOf,
  SCOPE_TIME_FORM,
  type Role,
  type ScopeCheckpoint,
} from './scope.ts'

describe('the role of a project', () => {
  it('is the prefix software: or registry: with a valid name', () => {
    expect(roleOf('software:xpscapes-cli')).toBe('software')
    expect(roleOf('registry:xpscapes')).toBe('registry')
    expect(roleOf('software:0')).toBe('software')
    expect(roleOf('software:a.b_c-d')).toBe('software')
    expect(roleOf('registry:' + 'a'.repeat(64))).toBe('registry')
  })

  it('is null for a project with no role, another prefix or a bad name', () => {
    for (const project of [
      'project1:aurora',
      'xpscapes',
      '',
      'software',
      'software:',
      'registry:',
      'software:Cli',
      'software:-cli',
      'software:.cli',
      'software:_cli',
      'software:cli tool',
      'software:cli/2',
      'software:cli:2',
      'software:été',
      'software:cli\n',
      'registry:' + 'a'.repeat(65),
      'Software:cli',
      ' software:cli',
      'agent:cli',
      'softwares:cli',
    ])
      expect(roleOf(project), JSON.stringify(project)).toBeNull()
    expect(roleOf(7 as unknown as string)).toBeNull()
  })
})

/** The folder of an ID that is not safe, from the hash of Node. */
const hashed = (id: string) => 'sha256-' + createHash('sha256').update(id, 'utf8').digest('hex')
const cp = (sequence: number, id: string, rotation: string | null, segment: string | null) => ({
  id: 'stmt1:' + id.repeat(64),
  sequence,
  rotation,
  segment,
})

describe('one home for the role', () => {
  it('is a file with no import, and the scope module gives the same function', () => {
    const text = readFileSync(join(import.meta.dirname, 'role.ts'), 'utf8')
    expect(text).not.toMatch(/^\s*import\b/m)
    expect(text).not.toMatch(/\bfrom\s+['"]/)
    expect(roleOf).toBe(roleOfRole)
    const rotation = readFileSync(join(import.meta.dirname, 'rotation.ts'), 'utf8')
    expect(rotation).toContain("from './role.ts'")
    expect(rotation).not.toContain("from './scope.ts'")
  })
})

describe('the hash of a folder name', () => {
  it('is the SHA-256 of node:crypto at each length around a block', () => {
    for (const length of [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000, 70_000]) {
      const data = Uint8Array.from({ length }, (_, i) => (i * 31 + length) & 0xff)
      expect(sha256Hex(data), String(length)).toBe(createHash('sha256').update(data).digest('hex'))
    }
  })
})

describe('the name of a folder', () => {
  it('keeps a safe ID with encodeURIComponent', () => {
    expect(folderName('software:xp-cli')).toBe('software%3Axp-cli')
    expect(folderName('release/2')).toBe('release%2F2')
    expect(folderName('main')).toBe('main')
    expect(folderName('a' + 'b'.repeat(99))).toBe('a' + 'b'.repeat(99))
    expect(folderName('com10')).toBe('com10')
    expect(folderName('sha256')).toBe('sha256')
  })

  it('gives sha256- and the hex SHA-256 of the UTF-8 bytes to each other ID', () => {
    for (const id of [
      'Main',
      'my scape',
      'release+1',
      'été',
      'x.',
      '',
      '-a',
      'a' + 'b'.repeat(100),
      'sha256-abc',
      'con',
      'nul.txt',
      'lpt9',
      'com0.a.b',
      'a<b',
      'a%3Ab',
    ])
      expect(folderName(id), JSON.stringify(id)).toBe(hashed(id))
  })

  it('keeps a name at 100 characters or less: more colons or slashes give the hash form', () => {
    expect(folderName('a' + ':'.repeat(33))).toBe('a' + '%3A'.repeat(33))
    expect(folderName('a' + ':'.repeat(33))).toHaveLength(100)
    for (const id of ['a' + ':'.repeat(34), 'a' + '/'.repeat(99), 'a' + ':'.repeat(99)]) {
      expect(folderName(id), JSON.stringify(id)).toBe(hashed(id))
      expect(folderName(id).length).toBeLessThanOrEqual(100)
    }
  })

  it('refuses an ID that is not valid Unicode text, so a lone surrogate never shares a folder with U+FFFD', () => {
    expect(() => folderName('a\uD800')).toThrow(FOLDER_ID_FORM)
    expect(() => folderName('\uDC00b')).toThrow(FOLDER_ID_FORM)
    expect(folderName('a\uFFFD')).toBe(hashed('a\uFFFD'))
    expect(folderName('a\uD83D\uDE00')).toBe(hashed('a\uD83D\uDE00'))
    // A byte-order mark at the start is valid text: it is kept, not read as a fault.
    expect(folderName('\uFEFFa')).toBe(hashed('\uFEFFa'))
    expect(folderName('\uFEFFa')).not.toBe(folderName('a'))
  })

  it('never gives one folder to two IDs and never a name that a disk refuses', () => {
    const ids = ['software:a', 'software%3Aa', 'Software:a', 'a/b', 'a%2Fb', 'x', 'x.', 'con', 'con.']
    const names = ids.map(folderName)
    expect(new Set(names).size).toBe(ids.length)
    for (const name of names) {
      expect(name).not.toMatch(/[<>:"\\|?* ]|\.$/)
      expect(name.startsWith('sha256-') || !name.includes('sha256-')).toBe(true)
    }
  })
})

describe('the guard of a checkpoint', () => {
  const S = 'stmt1:' + '1'.repeat(64)
  const R = 'stmt1:' + '3'.repeat(64)

  it('allows each move with no stored checkpoint', () => {
    expect(checkpointMoves(null, cp(0, 'a', null, null))).toBeNull()
    expect(checkpointMoves(null, cp(0, 'a', R, S))).toBeNull()
  })

  it('refuses a move between a segment and none, first', () => {
    expect(checkpointMoves(cp(5, 'a', null, null), cp(6, 'b', null, S))).toBe(
      'A checkpoint under a grant cannot become one without a grant, or the other way.',
    )
    expect(checkpointMoves(cp(5, 'a', null, S), cp(4, 'b', null, null))).toBe(CHECKPOINT_GRANT)
    expect(checkpointMoves(cp(5, 'a', null, S), cp(6, 'b', null, S))).toBeNull()
  })

  it('refuses an older number with the text of the tool', () => {
    expect(checkpointMoves(cp(5, 'a', null, null), cp(4, 'b', null, null))).toBe(
      'You accepted release 5 of this branch already. Release 4 is older and cannot replace it.',
    )
    expect(checkpointMoves(cp(5, 'a', null, null), cp(6, 'b', null, null))).toBeNull()
  })

  it('refuses the same number with any other key, and keeps the same checkpoint', () => {
    const text =
      'You accepted another release 5 of this branch already. Two releases with one number are a conflict: ask the owners.'
    expect(checkpointMoves(cp(5, 'a', null, null), cp(5, 'b', null, null))).toBe(text)
    expect(checkpointMoves(cp(5, 'a', null, null), cp(5, 'a', R, null))).toBe(text)
    expect(checkpointMoves(cp(5, 'a', null, S), cp(5, 'a', null, 'stmt1:' + '2'.repeat(64)))).toBe(text)
    expect(checkpointMoves(cp(5, 'a', R, S), cp(5, 'b', null, S))).toBe(text)
    expect(checkpointMoves(cp(5, 'a', R, S), cp(5, 'a', R, S))).toBeNull()
  })

  it('refuses a move back to the first policy inside one segment, and allows it in a new one', () => {
    expect(checkpointMoves(cp(5, 'a', R, S), cp(6, 'b', null, S))).toBe(
      'You accepted a release under a change of owners. A release under the first policy cannot replace it.',
    )
    expect(checkpointMoves(cp(5, 'a', R, null), cp(6, 'b', null, null))).toBe(CHECKPOINT_ROTATION)
    expect(checkpointMoves(cp(5, 'a', R, S), cp(6, 'b', null, 'stmt1:' + '2'.repeat(64)))).toBeNull()
    expect(checkpointMoves(cp(5, 'a', null, S), cp(6, 'b', R, S))).toBeNull()
  })
})

describe('the guard of a checkpoint with two rules at once', () => {
  const S = 'stmt1:' + '1'.repeat(64)
  const S2 = 'stmt1:' + '2'.repeat(64)
  const R = 'stmt1:' + '3'.repeat(64)

  it('gives the text of the first rule in the order: segment, older, same number, rotation', () => {
    // A segment change wins over an older number, over the same number, and over a move back to null.
    expect(checkpointMoves(cp(5, 'a', null, S), cp(4, 'b', null, null))).toBe(CHECKPOINT_GRANT)
    expect(checkpointMoves(cp(5, 'a', null, null), cp(5, 'a', null, S))).toBe(CHECKPOINT_GRANT)
    expect(checkpointMoves(cp(5, 'a', R, S), cp(6, 'b', null, null))).toBe(CHECKPOINT_GRANT)
    // An older number wins over a move back to null in the same segment.
    expect(checkpointMoves(cp(5, 'a', R, S), cp(4, 'b', null, S))).toBe(checkpointOlder(5, 4))
    expect(checkpointMoves(cp(5, 'a', R, null), cp(4, 'a', null, null))).toBe(checkpointOlder(5, 4))
    // The same number wins over a move back to null.
    expect(checkpointMoves(cp(5, 'a', R, null), cp(5, 'a', null, null))).toBe(checkpointConflict(5))
    expect(checkpointMoves(cp(5, 'a', R, S), cp(5, 'a', null, S))).toBe(checkpointConflict(5))
    // An older number with another segment (both set) is older, not a conflict.
    expect(checkpointMoves(cp(5, 'a', R, S), cp(4, 'a', R, S2))).toBe(checkpointOlder(5, 4))
  })

  it('gives each answer of a search over small checkpoints from the four rules in order', () => {
    const segments = [null, S, S2]
    const rotations = [null, R]
    const points: ScopeCheckpoint[] = []
    for (const sequence of [4, 5, 6])
      for (const id of ['a', 'b'])
        for (const rotation of rotations)
          for (const segment of segments) points.push(cp(sequence, id, rotation, segment))
    const texts = new Set<string | null>()
    for (const stored of points)
      for (const next of points) {
        let want: string | null = null
        if ((stored.segment === null) !== (next.segment === null)) want = CHECKPOINT_GRANT
        else if (next.sequence < stored.sequence) want = checkpointOlder(stored.sequence, next.sequence)
        else if (next.sequence === stored.sequence && JSON.stringify(next) !== JSON.stringify(stored))
          want = checkpointConflict(stored.sequence)
        else if (next.segment === stored.segment && stored.rotation !== null && next.rotation === null)
          want = CHECKPOINT_ROTATION
        expect(checkpointMoves(stored, next), JSON.stringify([stored, next])).toBe(want)
        texts.add(want?.slice(0, 20) ?? null)
      }
    expect(texts.size).toBe(5)
  })
})

describe('a time of a scope and the deadline of a registry', () => {
  it('reads exactly YYYY-MM-DDTHH:MM:SSZ of a real date and time', () => {
    expect(parseScopeTime('2027-03-01T00:00:00Z')).toBe(Date.UTC(2027, 2, 1))
    expect(parseScopeTime('2028-02-29T23:59:59Z')).toBe(Date.UTC(2028, 1, 29, 23, 59, 59))
    for (const text of [
      '2027-02-29T00:00:00Z',
      '2027-04-31T00:00:00Z',
      '2027-03-01T24:00:00Z',
      '2027-03-01T23:60:00Z',
      '2027-03-01T23:59:60Z',
      '2027-03-01T00:00:00.000Z',
      '2027-03-01T00:00:00+00:00',
      '2027-03-01T00:00Z',
      '2027-03-01 00:00:00Z',
      '2027-3-01T00:00:00Z',
      ' 2027-03-01T00:00:00Z',
      '',
      7 as unknown as string,
    ])
      expect(() => parseScopeTime(text), String(text)).toThrow(SCOPE_TIME_FORM)
    expect(SCOPE_TIME_FORM).toBe('The time is not in the form YYYY-MM-DDTHH:MM:SSZ.')
  })

  it('is the minimum of the three ends, with no tolerance', () => {
    const r = { expires: '2027-04-01T00:00:00Z' }
    const e = { expires: '2027-05-01T00:00:00Z' }
    expect(effectiveRegistryDeadline('2027-03-01T00:00:00Z', r, e)).toBe(Date.UTC(2027, 2, 1))
    expect(effectiveRegistryDeadline('2027-06-01T00:00:00Z', r, e)).toBe(Date.UTC(2027, 3, 1))
    expect(effectiveRegistryDeadline('2027-06-01T00:00:00Z', e, r)).toBe(Date.UTC(2027, 3, 1))
    expect(effectiveRegistryDeadline(null, e)).toBe(Date.UTC(2027, 4, 1))
    expect(effectiveRegistryDeadline(null, e, r)).toBe(Date.UTC(2027, 3, 1))
  })

  it('reads the two expires with the parser of the registry, and usableUntil only in the one form', () => {
    expect(() => effectiveRegistryDeadline(null, { expires: 'soon' })).toThrow(
      'Invalid ISO-8601 timestamp for expires.',
    )
    expect(() =>
      effectiveRegistryDeadline(null, { expires: '2027-04-01T00:00:00Z' }, { expires: '2027-02-30T00:00:00Z' }),
    ).toThrow('Unparseable timestamp for expires.')
    expect(() => effectiveRegistryDeadline('2027-03-01T00:00:00.000Z', { expires: '2027-04-01T00:00:00Z' })).toThrow(
      SCOPE_TIME_FORM,
    )
  })
})

describe('the vector file scope-v1.json', () => {
  const file = JSON.parse(
    readFileSync(join(import.meta.dirname, '../../../../test-vectors/scope-v1.json'), 'utf8'),
  ) as {
    version: number
    about: string
    folders: { id: string; folder: string }[]
    roles: { project: string; role: Role | null }[]
    checkpointMoves: { name: string; stored: ScopeCheckpoint | null; next: ScopeCheckpoint; refusal: string | null }[]
    deadlines: {
      name: string
      usableUntil: string | null
      registry: { expires: string }
      entry: { expires: string } | null
      deadline: number
    }[]
  }

  it('has exactly the names that the other readers use', () => {
    expect(Object.keys(file)).toEqual([
      'version',
      'about',
      'folders',
      'roles',
      'checkpointMoves',
      'deadlines',
      'grants',
      'revokes',
      'heads',
      'bootstraps',
    ])
    expect(file.version).toBe(1)
    for (const c of file.checkpointMoves) {
      expect(Object.keys(c)).toEqual(['name', 'stored', 'next', 'refusal'])
      for (const point of c.stored === null ? [c.next] : [c.stored, c.next])
        expect(Object.keys(point)).toEqual(['id', 'sequence', 'rotation', 'segment'])
    }
    for (const c of file.deadlines)
      expect(Object.keys(c)).toEqual(['name', 'usableUntil', 'registry', 'entry', 'deadline'])
  })

  it('gives each folder, role, move and deadline', () => {
    for (const c of file.folders) expect(folderName(c.id), JSON.stringify(c.id)).toBe(c.folder)
    for (const c of file.roles) expect(roleOf(c.project), JSON.stringify(c.project)).toBe(c.role)
    for (const c of file.checkpointMoves) expect(checkpointMoves(c.stored, c.next), c.name).toBe(c.refusal)
    for (const c of file.deadlines)
      expect(effectiveRegistryDeadline(c.usableUntil, c.registry, c.entry === null ? undefined : c.entry), c.name).toBe(
        c.deadline,
      )
  })

  it('holds each rule of the guard on each side, and each case of the deadline', () => {
    const refusals = new Set(file.checkpointMoves.map((c) => c.refusal?.slice(0, 30) ?? null))
    expect(refusals.size).toBe(5)
    const minimum = (c: (typeof file.deadlines)[number]) =>
      [c.usableUntil, c.registry.expires, c.entry?.expires].filter((t) => t != null).map((t) => Date.parse(t!))
    for (const c of file.deadlines) expect(c.deadline).toBe(Math.min(...minimum(c)))
    expect(file.deadlines.some((c) => c.usableUntil === null)).toBe(true)
    expect(file.deadlines.some((c) => c.entry === null)).toBe(true)
  })
})
