import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { classifyScapeFile, classifyScapeFiles, inventoryDirectory, isPlayableContentPath } from '../inventory.ts'

const REPO_ROOT = join(import.meta.dirname, '..', '..')

describe('4-class Scape file inventory (D1)', () => {
  it('classifies entry, media, author, program and shared files accurately', () => {
    expect(classifyScapeFile('scape.pal')).toBe('entry')
    expect(classifyScapeFile('content/tempo.pal')).toBe('entry')
    expect(classifyScapeFile('content/band/keys.PAL')).toBe('entry')

    expect(classifyScapeFile('content/audio/kick.wav')).toBe('media')
    expect(classifyScapeFile('content/audio/DRUM.WAV')).toBe('media')
    expect(classifyScapeFile('content/mesh/horse.GLB')).toBe('media')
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
    expect(classifyScapeFile('harness/screens/sea/main.js')).toBe('program')
    expect(classifyScapeFile('harness/screens/sea/matter.glsl')).toBe('program')
    expect(classifyScapeFile('content/tuesday/index.html')).toBe('program')
    expect(classifyScapeFile('content/tuesday/host.js')).toBe('program')
    expect(classifyScapeFile('content/tuesday/vendor/three.module.min.js')).toBe('program')
    // Fail closed on unrecognized or active extensions under content/
    expect(classifyScapeFile('content/unknown/script.wasm')).toBe('program')
    expect(classifyScapeFile('content/unknown/mystery.xyz')).toBe('program')

    // Shared architecture files outside the Scape surface return null
    expect(classifyScapeFile('harness/src/live/env.ts')).toBeNull()
    expect(classifyScapeFile('plugins/visual/garden.ts')).toBeNull()
    expect(classifyScapeFile('scripts/work.mjs')).toBeNull()
    expect(classifyScapeFile('site/app/page.tsx')).toBeNull()
    expect(classifyScapeFile('../escape.pal')).toBeNull()
  })

  it('groups mixed path lists into deterministic sorted classes and flags programs and unplayable paths', () => {
    const inv = classifyScapeFiles([
      'content/tempo.pal',
      'scape.pal',
      'content/kick.wav',
      'content/audio/DRUM.WAV',
      'content/audio/drum.WAV',
      'author/notes.md',
      'public/screens/demo/app.js',
      'harness/src/core/inspect.ts',
    ])
    expect(inv).toEqual({
      entry: ['content/tempo.pal', 'scape.pal'],
      media: ['content/audio/DRUM.WAV', 'content/audio/drum.WAV', 'content/kick.wav'],
      author: ['author/notes.md'],
      program: ['public/screens/demo/app.js'],
      unplayable: ['content/audio/DRUM.WAV'],
      hasProgram: true,
    })
    expect(isPlayableContentPath('content/audio/drum.WAV')).toBe(true)
    expect(isPlayableContentPath('content/audio/DRUM.WAV')).toBe(false)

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
      expect(inv.hasProgram).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('names the exact six origin/scape/* branches that carry program files', () => {
    const refs = execFileSync('git', ['for-each-ref', '--format=%(refname:strip=3)', 'refs/remotes/origin/scape/'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    })
      .trim()
      .split('\n')
      .filter(Boolean)
    if (refs.length < 15) return

    const programBranches: string[] = []
    for (const branch of refs) {
      const files = execFileSync(
        'git',
        [
          'ls-tree',
          '-r',
          '-z',
          '--name-only',
          `refs/remotes/origin/${branch}`,
          '--',
          'scape.pal',
          'content',
          'author',
          'public/screens',
          'harness/screens',
        ],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      )
        .split('\0')
        .filter(Boolean)
      const inv = classifyScapeFiles(files)
      if (inv.hasProgram) programBranches.push(branch)
    }

    expect(programBranches.toSorted()).toEqual([
      'scape/fools-court',
      'scape/inner-sea',
      'scape/last-broadcast',
      'scape/last-king',
      'scape/prove-you-exist',
      'scape/prove-you-exist-tuesday',
    ])
  })
})
