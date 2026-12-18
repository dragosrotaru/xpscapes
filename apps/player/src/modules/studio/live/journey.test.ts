import { describe, expect, it, vi } from 'vitest'
import { LiveEnv } from './env.ts'
import { memorySource } from '@xpscapes/scape-core/scape/source'
import { followJourney, readSong, songNumbers } from './song.ts'

const texts = {
  song: '((dawn 1) (peak 1) (calm 1))',
  journey: '((dawn scene/sun melt gold) (peak scene/sun zoom red) (calm scene/moon fade blue))',
  scene: 'scene/home',
  'look/palette': 'paper',
}

describe('the journey', () => {
  it('plays a whole song, shares the current look, and leaves the source alone', async () => {
    const source = memorySource({ title: 'Song', language: 2, used: [], requires: [], texts, media: {} })
    const env = await LiveEnv.connect(source)
    const display = await LiveEnv.connect(source)
    const song = readSong(env)
    for (let bar = 0; bar < 3; bar++) {
      const signals: Record<string, number> = {}
      songNumbers(song, bar, signals)
      followJourney(env, song.find((p) => signals[p.name] === 1)!.name)
      expect(display.word('look/palette', '')).toBe(['gold', 'red', 'blue'][bar])
      expect(display.form('scene')).toBe(bar < 2 ? 'scene/sun' : 'scene/moon')
      expect(display.word('look/change', '')).toBe(bar < 2 ? 'melt' : 'fade')
      expect(env.snapshot()).toEqual(texts)
      expect((await source.all()).texts).toEqual(texts)
    }
    const late = await LiveEnv.connect(source)
    expect(late.form('scene')).toBe('scene/moon')
    env.endJourney()
    expect(late.form('scene')).toBe('scene/home')
    expect(display.form('look/change')).toBeUndefined()
  })

  it('saves a deliberate editor change even if playback changes the scene while a write waits', async () => {
    vi.useFakeTimers()
    try {
      const source = memorySource({ title: 'Song', language: 2, used: [], requires: [], texts, media: {} })
      const env = await LiveEnv.connect({ ...source, mode: 'editor' })
      followJourney(env, 'dawn')
      env.set('scene', 'scene/manual')
      expect(env.form('scene')).toBe('scene/manual')
      followJourney(env, 'calm')
      await vi.runAllTimersAsync()
      expect((await source.all()).texts.scene).toBe('scene/manual')
      expect(env.form('scene')).toBe('scene/moon')
      env.endJourney()
      expect(env.form('scene')).toBe('scene/manual')
    } finally {
      vi.useRealTimers()
    }
  })
})
