import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { unpack } from '../../deps.ts'
import { start } from '../../main.ts'
import { testEnv, type TestEnv } from '../../testing.ts'
import { own, utf8 } from '../shared/_domain/bytes.ts'
import { writePackage } from './pack.ts'

let t: TestEnv
let scape: string

beforeEach(() => {
  t = testEnv()
  scape = join(t.dir, 'night')
  mkdirSync(join(scape, 'content', 'band'), { recursive: true })
  mkdirSync(join(scape, 'statements'))
  writeFileSync(join(scape, 'scape.pal'), '(scape "Night Walk")\n')
  writeFileSync(join(scape, 'content', 'tempo.pal'), '96\n')
  writeFileSync(join(scape, 'content', 'band', 'keys.pal'), 'tempo\n')
  // Files that never travel: a note of the author, the project file and a hidden file.
  writeFileSync(join(scape, 'content', 'notes.md'), 'private')
  writeFileSync(join(scape, 'xpscapes.json'), '{}')
  writeFileSync(join(scape, '.secret'), 'private')
})
afterEach(() => t.cleanup())

const run = (...argv: string[]) => start(argv, { ...t.env, cwd: scape })

describe('xpscapes pack', () => {
  it('writes a package of the playable files only and prints its manifest', async () => {
    expect(await run('pack', '--json')).toBe(0)
    const result = JSON.parse(t.io.stdout.join('\n'))
    expect(result.files).toEqual(['content/band/keys.pal', 'content/tempo.pal', 'scape.pal'])
    expect(result.manifest).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(result.file).toBe(join(scape, 'releases', `night-walk-${result.manifest.slice(7, 19)}.scape`))
    const item = await unpack(own(readFileSync(result.file)), result.manifest)
    expect([...item.files.keys()]).toEqual(result.files)
  })

  it('gives the same bytes for the same files, and does the work once', async () => {
    await run('pack', '--json')
    const first = JSON.parse(t.io.stdout.splice(0).join('\n'))
    expect(first.state).toBe('written')
    await run('pack', '--json')
    const second = JSON.parse(t.io.stdout.join('\n'))
    expect(second).toEqual({ ...first, state: 'unchanged' })
  })

  it('never replaces a file that holds something else', async () => {
    writeFileSync(join(scape, 'taken.scape'), 'other')
    expect(await run('pack', '--out', 'taken.scape')).toBe(1)
    expect(readFileSync(join(scape, 'taken.scape'), 'utf8')).toBe('other')
    expect(t.io.stderr.join('\n')).toContain('is there already')
  })

  it('names a fault of an entry and still packs', async () => {
    writeFileSync(join(scape, 'content', 'picture.pal'), '(rings :count nothing-here)\n')
    expect(await run('pack')).toBe(0)
    expect(t.io.stderr.join('\n')).toContain('Check picture')
  })

  it('refuses a folder with no Scape, a bad header and a link in the content', async () => {
    expect(await start(['pack'], { ...t.env, cwd: t.dir })).toBe(1)
    expect(t.io.stderr.join('\n')).toContain('No Scape here')
    writeFileSync(join(scape, 'scape.pal'), '(scape)\n')
    expect(await run('pack')).toBe(1)
    expect(t.io.stderr.join('\n')).toContain('Check scape.pal')
    writeFileSync(join(scape, 'scape.pal'), '(scape "Night Walk")\n')
    writeFileSync(join(t.dir, 'outside.pal'), '1\n')
    symlinkSync(join(t.dir, 'outside.pal'), join(scape, 'content', 'linked.pal'))
    expect(await run('pack', '--json')).toBe(0)
    // A link is no file of the Scape: the walk leaves it out.
    expect(JSON.parse(t.io.stdout.join('\n')).files).not.toContain('content/linked.pal')
    expect(existsSync(join(scape, 'releases'))).toBe(true)
  })

  it('never follows a link at releases out of the Scape', async () => {
    const outside = join(t.dir, 'outside')
    mkdirSync(outside)
    symlinkSync(outside, join(scape, 'releases'))
    expect(await run('pack')).toBe(1)
    expect(t.takeErr()).toContain('is a link')
    expect(readdirSync(outside)).toEqual([])
    // The writer refuses the link too, so a command that names the file itself also writes nothing.
    expect(() => writePackage(join(scape, 'releases', 'night.scape'), utf8('x'))).toThrow('is a link')
    expect(readdirSync(outside)).toEqual([])
  })

  it('refuses a file at releases', async () => {
    writeFileSync(join(scape, 'releases'), 'mine')
    expect(await run('pack')).toBe(1)
    expect(t.takeErr()).toContain('not a folder')
    expect(readFileSync(join(scape, 'releases'), 'utf8')).toBe('mine')
  })

  it('refuses an --out path behind a link inside the Scape', async () => {
    const outside = join(t.dir, 'outside')
    mkdirSync(join(outside, 'deep'), { recursive: true })
    symlinkSync(outside, join(scape, 'away'))
    expect(await run('pack', '--out', 'away/deep/night.scape')).toBe(1)
    expect(t.takeErr()).toContain('is a link')
    expect(readdirSync(join(outside, 'deep'))).toEqual([])
    // A file outside the Scape is the choice of the person.
    expect(await run('pack', '--out', join(outside, 'night.scape'))).toBe(0)
    expect(existsSync(join(outside, 'night.scape'))).toBe(true)
  })

  it('packs the public records in statements', async () => {
    writeFileSync(join(scape, 'statements', 'borrow-0001.json'), '{"borrowed":true}')
    writeFileSync(join(scape, 'statements', 'Private Notes.txt'), 'no')
    await run('pack', '--json')
    expect(JSON.parse(t.io.stdout.join('\n')).files).toEqual([
      'content/band/keys.pal',
      'content/tempo.pal',
      'scape.pal',
      'statements/borrow-0001.json',
    ])
  })
})
