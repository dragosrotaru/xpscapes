import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { contentPath, readContent, readTitle, resolveScapeRoot, scapeTitle } from './content.ts'
import { compilePicture } from '../../lisp/_domain/compile.ts'
import { parse } from '../../lisp/_domain/parse.ts'
import { readSong, songNumbers } from '../../../../../../apps/player/src/modules/studio/live/song.ts'

describe('one Scape per branch', () => {
  it('uses a nonempty, quoted name', () => {
    expect(scapeTitle('; first line\n(scape "River")')).toBe('River')
    for (const text of ['(scape river)', '(scape " ")', '(scape "River" "Wind")', '(play "River")'])
      expect(() => scapeTitle(text)).toThrow()
  })
  it('keeps edits under content and rejects duplicate file names', () => {
    const root = mkdtempSync(join(tmpdir(), 'content-'))
    try {
      symlinkSync(tmpdir(), join(root, 'alias'))
      expect(contentPath(root, 'alias/pad.pal')).toBeUndefined()
      expect(contentPath(root, '../scape.pal')).toBeUndefined()
      expect(contentPath(root, 'band/pad.pal')).toBe(join(root, 'band/pad.pal'))
      writeFileSync(join(root, 'pad.pal'), '42')
      writeFileSync(join(root, 'pad.wav'), '')
      expect(() => readContent(root)).toThrow(/Two files/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  it('skips a file with an upper-case extension: it is not an entry or a media file', () => {
    const root = mkdtempSync(join(tmpdir(), 'content-'))
    try {
      writeFileSync(join(root, 'pad.pal'), '42')
      writeFileSync(join(root, 'lead.PAL'), '1')
      writeFileSync(join(root, 'horn.WAV'), '')
      const { texts, assets } = readContent(root)
      expect(Object.keys(texts)).toEqual(['pad'])
      expect(assets).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  it('compiles the picture of this checkout when present', () => {
    const { texts, files } = readContent()
    if (!texts.picture) return
    const forms = new Map(Object.entries(texts).map(([name, text]) => [name, parse(text)]))
    const parts = readSong({
      form: (name) => forms.get(name),
      clear: () => {},
      fault: (_, error) => {
        throw error
      },
    })
    const signals: Record<string, number> = {}
    songNumbers(parts, 0, signals)
    const picture = compilePicture(
      forms.get('picture')!,
      {
        lookup: (name) => forms.get(name),
        isImage: (name) => /\.(png|jpg|jpeg|webp|gif|svg)$/.test(files.get(name) ?? ''),
        isModel: (name) => /\.(glb|obj|stl)$/.test(files.get(name) ?? ''),
        isVideo: (name) => /\.(mp4|webm)$/.test(files.get(name) ?? ''),
        isWord: (name) => typeof signals[name] === 'number',
      },
      [],
      [],
    )
    expect(picture.wgsl).toContain('fn root(')
  })
})

describe('resolveScapeRoot', () => {
  it('defaults to examples/first-light/ without probing root files', () => {
    const checkout = mkdtempSync(join(tmpdir(), 'scape-default-'))
    try {
      mkdirSync(join(checkout, 'content'), { recursive: true })
      writeFileSync(join(checkout, 'scape.pal'), '(scape "Root Scape")\n')
      const starter = join(checkout, 'examples', 'first-light')
      mkdirSync(join(starter, 'content'), { recursive: true })
      writeFileSync(join(starter, 'scape.pal'), '(scape "First Light")\n')
      writeFileSync(join(starter, 'content', 'tempo.pal'), '116\n')
      const resolved = resolveScapeRoot(checkout, {})
      expect(resolved).toBe(starter)
      expect(readTitle(resolved)).toBe('First Light')
      expect(readContent(join(resolved, 'content')).texts.tempo).toBe('116\n')
    } finally {
      rmSync(checkout, { recursive: true, force: true })
    }
  })

  it('honors explicit XPSCAPES_SCAPE overrides (., relative, and absolute) and ignores blank values', () => {
    const checkout = mkdtempSync(join(tmpdir(), 'scape-env-'))
    try {
      const starter = join(checkout, 'examples', 'first-light')
      mkdirSync(join(checkout, 'content'), { recursive: true })
      writeFileSync(join(checkout, 'scape.pal'), '(scape "Root Scape")\n')
      expect(resolveScapeRoot(checkout, { XPSCAPES_SCAPE: '.' })).toBe(resolve(checkout))
      expect(readTitle(resolveScapeRoot(checkout, { XPSCAPES_SCAPE: '.' }))).toBe('Root Scape')
      expect(resolveScapeRoot(checkout, { XPSCAPES_SCAPE: 'apps/site/examples/mirage' })).toBe(
        resolve(checkout, 'apps/site/examples/mirage'),
      )
      const abs = join(tmpdir(), 'external-scape')
      expect(resolveScapeRoot(checkout, { XPSCAPES_SCAPE: `  ${abs}  ` })).toBe(abs)
      expect(resolveScapeRoot(checkout, { XPSCAPES_SCAPE: '   ' })).toBe(starter)
    } finally {
      rmSync(checkout, { recursive: true, force: true })
    }
  })

  it('returns examples/first-light/ even on an empty folder without guessing or falling back', () => {
    const checkout = mkdtempSync(join(tmpdir(), 'scape-empty-'))
    try {
      expect(resolveScapeRoot(checkout, {})).toBe(join(checkout, 'examples', 'first-light'))
    } finally {
      rmSync(checkout, { recursive: true, force: true })
    }
  })
})
