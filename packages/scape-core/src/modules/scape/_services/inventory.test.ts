import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { classifyScapeFile, classifyScapeFiles, inventoryDirectory, isPlayableContentPath } from './inventory.ts'

describe('4-class Scape file inventory (D1)', () => {
  it('classifies entry, media, author, program and shared files accurately', () => {
    expect(classifyScapeFile('scape.pal')).toBe('entry')
    expect(classifyScapeFile('content/tempo.pal')).toBe('entry')

    expect(classifyScapeFile('content/audio/kick.wav')).toBe('media')
    expect(classifyScapeFile('content/mesh/horse.glb')).toBe('media')
    expect(classifyScapeFile('content/visual/card.svg')).toBe('media')
    expect(classifyScapeFile('content/video/loop.mp4')).toBe('media')

    expect(classifyScapeFile('author/README.md')).toBe('author')
    expect(classifyScapeFile('author/pye-cards.mts')).toBe('author')
    expect(classifyScapeFile('content/game/plan.md')).toBe('author')
    expect(classifyScapeFile('content/game/state.json')).toBe('author')
    expect(classifyScapeFile('content/tuesday/vendor/LICENSE')).toBe('author')

    expect(classifyScapeFile('public/screens/fools-court/index.html')).toBe('program')
    expect(classifyScapeFile('public/screens/last-broadcast/app.js')).toBe('program')
    expect(classifyScapeFile('public/screens/last-king/art/crown.png')).toBe('program')
    expect(classifyScapeFile('content/tuesday/index.html')).toBe('program')
    expect(classifyScapeFile('content/tuesday/host.js')).toBe('program')
    expect(classifyScapeFile('content/tuesday/vendor/three.module.min.js')).toBe('program')
    // Fail closed on unrecognized or active extensions under content/
    expect(classifyScapeFile('content/unknown/script.wasm')).toBe('program')
    expect(classifyScapeFile('content/unknown/mystery.xyz')).toBe('program')
    // An extension is lower case: these are not an entry or a media file.
    expect(classifyScapeFile('content/band/keys.PAL')).toBe('program')
    expect(classifyScapeFile('content/audio/drum.WAV')).toBe('program')

    // Shared architecture files outside the Scape surface return null
    expect(classifyScapeFile('apps/player/src/modules/studio/live/env.ts')).toBeNull()
    expect(classifyScapeFile('apps/player/public/screens/sea/main.js')).toBeNull()
    expect(classifyScapeFile('packages/plugins/visuals/garden.ts')).toBeNull()
    expect(classifyScapeFile('tooling/workspace/work.mjs')).toBeNull()
    expect(classifyScapeFile('apps/site/app/page.tsx')).toBeNull()
    expect(classifyScapeFile('../escape.pal')).toBeNull()
  })

  it('groups mixed path lists into deterministic sorted classes and flags programs and unplayable paths', () => {
    const inv = classifyScapeFiles([
      'content/tempo.pal',
      'scape.pal',
      'content/kick.wav',
      'content/audio/DRUM.wav',
      'content/audio/drum.WAV',
      'author/notes.md',
      'public/screens/demo/app.js',
      'packages/scape-core/src/modules/scape/_domain/inspect.ts',
    ])
    expect(inv).toEqual({
      entry: ['content/tempo.pal', 'scape.pal'],
      media: ['content/audio/DRUM.wav', 'content/kick.wav'],
      author: ['author/notes.md'],
      program: ['content/audio/drum.WAV', 'public/screens/demo/app.js'],
      unplayable: ['content/audio/DRUM.wav'],
      hasProgram: true,
    })
    expect(isPlayableContentPath('content/audio/drum.wav')).toBe(true)
    expect(isPlayableContentPath('content/audio/drum.WAV')).toBe(false)
    expect(isPlayableContentPath('content/audio/DRUM.wav')).toBe(false)

    const clean = classifyScapeFiles(['scape.pal', 'content/tempo.pal', 'content/kick.wav', 'author/README.md'])
    expect(clean.hasProgram).toBe(false)
    expect(clean.program).toEqual([])
    expect(clean.unplayable).toEqual([])
  })

  it('walks a directory fixture cleanly and ignores symlinks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'xpscapes-inv-'))
    try {
      mkdirSync(join(dir, 'content', 'audio'), { recursive: true })
      mkdirSync(join(dir, 'author'), { recursive: true })
      mkdirSync(join(dir, 'public', 'screens', 'demo'), { recursive: true })
      writeFileSync(join(dir, 'scape.pal'), '(scape "Demo")\n')
      writeFileSync(join(dir, 'content', 'tempo.pal'), '120\n')
      writeFileSync(join(dir, 'content', 'audio', 'hit.wav'), 'RIFF')
      writeFileSync(join(dir, 'author', 'notes.md'), '# Notes\n')
      writeFileSync(join(dir, 'public', 'screens', 'demo', 'index.html'), '<h1>hi</h1>\n')
      symlinkSync('/etc/hosts', join(dir, 'content', 'sneaky.pal'))

      const inv = inventoryDirectory(dir)
      expect(inv.entry).toEqual(['content/tempo.pal', 'scape.pal'])
      expect(inv.media).toEqual(['content/audio/hit.wav'])
      expect(inv.author).toEqual(['author/notes.md'])
      expect(inv.program).toEqual(['public/screens/demo/index.html'])
      expect(inv.unplayable).toEqual([])
      expect(inv.hasProgram).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('identifies the exact six program-bearing Scape layouts from archive-safe fixtures (no .git needed)', () => {
    const branchProfiles: Record<string, string[]> = {
      'scape/aurora': ['scape.pal', 'content/tempo.pal', 'content/synth/veil.pal'],
      'scape/ebb': ['scape.pal', 'content/tempo.pal', 'content/picture.pal'],
      'scape/fools-court': [
        'scape.pal',
        'content/tempo.pal',
        'public/screens/fools-court/index.html',
        'public/screens/fools-court/court.js',
      ],
      'scape/horse-dream': ['scape.pal', 'content/tempo.pal', 'content/audio/hoof.wav', 'content/video/ride.mp4'],
      'scape/inhale': ['scape.pal', 'content/tempo.pal', 'content/synth/veil.pal'],
      'scape/inner-sea': [
        'scape.pal',
        'content/tempo.pal',
        'public/screens/sea/index.html',
        'public/screens/sea/main.js',
      ],
      'scape/last-broadcast': [
        'scape.pal',
        'content/tempo.pal',
        'public/screens/last-broadcast/index.html',
        'public/screens/last-broadcast/app.js',
      ],
      'scape/last-king': [
        'scape.pal',
        'content/tempo.pal',
        'public/screens/last-king/audio.js',
        'public/screens/last-king/art/crown.png',
      ],
      'scape/prove-you-exist': [
        'scape.pal',
        'content/tempo.pal',
        'author/README.md',
        'author/pye-cards.mts',
        'public/screens/chapter-one/index.html',
      ],
      'scape/prove-you-exist-crescendo': ['scape.pal', 'content/tempo.pal', 'author/README.md', 'author/pye-cards.mts'],
      'scape/prove-you-exist-pre-dream': ['scape.pal', 'content/tempo.pal', 'author/README.md', 'author/pye-cards.mts'],
      'scape/prove-you-exist-tuesday': [
        'scape.pal',
        'content/tempo.pal',
        'author/pye-cards.mts',
        'content/tuesday/index.html',
        'content/tuesday/host.js',
        'public/screens/chapter-one/index.html',
      ],
      'scape/teutoburg': ['scape.pal', 'content/tempo.pal', 'content/mesh/shield.stl'],
      'scape/thermae': ['scape.pal', 'content/tempo.pal', 'content/picture.pal'],
      'scape/western': [
        'scape.pal',
        'content/tempo.pal',
        'content/game/plan.md',
        'content/game/state.json',
        'content/mesh/hat.glb',
      ],
    }

    const programBranches = Object.entries(branchProfiles)
      .filter(([, paths]) => classifyScapeFiles(paths).hasProgram)
      .map(([branch]) => branch)
      .toSorted()

    expect(programBranches).toEqual([
      'scape/fools-court',
      'scape/inner-sea',
      'scape/last-broadcast',
      'scape/last-king',
      'scape/prove-you-exist',
      'scape/prove-you-exist-tuesday',
    ])
  })
})
