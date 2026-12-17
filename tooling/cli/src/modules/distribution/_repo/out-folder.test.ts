import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { testEnv, type TestEnv } from '../../../testing.ts'
import { text as utf8Text, utf8 } from '../../shared/_domain/bytes.ts'
import { checkOutFolder, placeFiles } from './out-folder.ts'

// A test can make one call of renameSync fail, as a file with the immutable flag or of another owner does.
const rename = vi.hoisted(() => ({ calls: 0, failAt: 0 }))
vi.mock('node:fs', async (load) => {
  const fs = await load<typeof import('node:fs')>()
  const renameSync: typeof fs.renameSync = (from, to) => {
    rename.calls += 1
    if (rename.calls === rename.failAt)
      throw Object.assign(Error(`EPERM: operation not permitted, rename '${from}'`), { code: 'EPERM' })
    fs.renameSync(from, to)
  }
  return { ...fs, renameSync }
})

let t: TestEnv
beforeEach(() => {
  t = testEnv()
  rename.calls = 0
  rename.failAt = 0
})
afterEach(() => t.cleanup())

const set = (word: string) => [
  { name: 'a.tgz', data: utf8(word + ' archive') },
  { name: 'a.tgz.sha256', data: utf8(word + ' digest') },
  { name: 'a.json', data: utf8(word + ' index') },
]

describe('the folder of the download', () => {
  it('refuses a folder below a plain file and writes nothing', () => {
    writeFileSync(join(t.dir, 'file'), 'plain')
    expect(() => checkOutFolder(join(t.dir, 'file', 'out'))).toThrow('is not a folder')
    expect(() => placeFiles(join(t.dir, 'file', 'out'), set('new'))).toThrow('is not a folder')
    expect(readFileSync(join(t.dir, 'file'), 'utf8')).toBe('plain')
    expect(() => checkOutFolder(join(t.dir, 'new', 'deep'))).not.toThrow()
    expect(existsSync(join(t.dir, 'new'))).toBe(false)
  })

  it('makes the folder, writes the set with mode 644 and replaces an older set', () => {
    const out = join(t.dir, 'dist', 'cli')
    placeFiles(out, set('old'))
    writeFileSync(join(out, 'other.txt'), 'kept')
    const paths = placeFiles(out, set('new'))
    expect(paths).toEqual(['a.tgz', 'a.tgz.sha256', 'a.json'].map((name) => join(out, name)))
    expect(readdirSync(out).toSorted()).toEqual(['a.json', 'a.tgz', 'a.tgz.sha256', 'other.txt'])
    expect(readFileSync(join(out, 'a.tgz'), 'utf8')).toBe('new archive')
    expect(statSync(join(out, 'a.json')).mode & 0o777).toBe(0o644)
  })

  it('refuses a folder in place of a file and leaves no part of the new set', () => {
    const out = join(t.dir, 'out')
    placeFiles(out, set('old'))
    mkdirSync(join(out, 'blocked'))
    expect(() => placeFiles(out, [...set('new'), { name: 'blocked', data: utf8('x') }])).toThrow('not a plain file')
    expect(readdirSync(out).toSorted()).toEqual(['a.json', 'a.tgz', 'a.tgz.sha256', 'blocked'])
    expect(readFileSync(join(out, 'a.tgz'), 'utf8')).toBe('old archive')
  })

  it('keeps the whole older set when any rename fails', () => {
    const out = join(t.dir, 'out')
    placeFiles(out, set('old'))
    // Three renames move the older files away, three put the new files in.
    for (let failAt = 1; failAt <= 6; failAt++) {
      rename.calls = 0
      rename.failAt = failAt
      expect(() => placeFiles(out, set('new'))).toThrow('EPERM')
      expect(readdirSync(out).toSorted()).toEqual(['a.json', 'a.tgz', 'a.tgz.sha256'])
      for (const file of set('old')) expect(readFileSync(join(out, file.name), 'utf8')).toBe(utf8Text(file.data))
    }
    rename.failAt = 0
    placeFiles(out, set('new'))
    expect(readFileSync(join(out, 'a.tgz.sha256'), 'utf8')).toBe('new digest')
  })

  it('removes a new file again when a later rename fails and no older file was there', () => {
    const out = join(t.dir, 'fresh')
    rename.failAt = 2
    expect(() => placeFiles(out, set('new'))).toThrow('EPERM')
    expect(readdirSync(out)).toEqual([])
  })
})
