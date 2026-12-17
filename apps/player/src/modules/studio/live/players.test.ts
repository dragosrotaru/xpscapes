import { describe, expect, it } from 'vitest'
import { parse, type Ast } from '@xpscapes/scape-core/lisp/parse'
import type { LiveEnv } from './env.ts'
import { playerNumber, playerStarts, playerSteps, readPlayer, voiceOf, withSteps } from './players.ts'

/** A Scape with only what the players read. */
function show(entries: Record<string, string>, sounds: string[] = ['assets/horn']) {
  const faults = new Map<string, string>()
  const env = {
    form: (name: string): Ast | undefined => (name in entries ? parse(entries[name]!) : undefined),
    text: (name: string) => entries[name],
    sound: (name: string) => (sounds.includes(name) ? `/live/file/${name}.wav?v=1` : undefined),
    word: (name: string, fallback: string) => {
      const form = name in entries ? parse(entries[name]!) : undefined
      return typeof form === 'string' ? form : fallback
    },
    fault: (name: string, error: unknown) => faults.set(name, error instanceof Error ? error.message : String(error)),
    clear: (name: string) => faults.delete(name),
  } as unknown as LiveEnv
  return { env, faults, scope: { signals: { kick: 0.5 }, lookup: env.form } }
}

describe('sample players', () => {
  it('reads a player and its options', () => {
    const { env, scope } = show({ 'play/horn': '(sample assets/horn :when (x . . .) :level (* 2 kick) :pitch -5)' })
    const player = readPlayer(env, 'play/horn')!
    expect(player.sound).toBe('assets/horn')
    expect(playerNumber(player, 'level', 0.8, scope)).toBe(1)
    expect(playerNumber(player, 'hall', 0.2, scope)).toBe(0.2)
    expect([0, 1, 4].map((step) => playerStarts(player, step, 0, scope))).toEqual([true, false, true])
  })

  it('starts a player with no pattern on each bar, and a loop on each of its bars', () => {
    const { env, scope } = show({ 'play/a': '(sample assets/horn)', 'play/b': '(sample assets/horn :loop 2)' })
    const once = readPlayer(env, 'play/a')!
    const loop = readPlayer(env, 'play/b')!
    expect([playerStarts(once, 0, 3, scope), playerStarts(once, 4, 3, scope)]).toEqual([true, false])
    expect([0, 1, 2].map((bar) => playerStarts(loop, 0, bar, scope))).toEqual([true, false, true])
  })

  it('names the fault of a player', () => {
    const { env, faults } = show({
      'play/a': '(sample assets/none)',
      'play/b': '(sample assets/horn :speed 2)',
      'play/c': '0.5',
    })
    expect(readPlayer(env, 'play/a')).toBeUndefined()
    expect(faults.get('play/a')).toContain('is not a sound file')
    readPlayer(env, 'play/b')
    expect(faults.get('play/b')).toContain('has no ":speed"')
    readPlayer(env, 'play/c')
    expect(faults.get('play/c')).toContain('starts with "sample"')
  })

  it('writes a new row of steps and keeps the comment and the options', () => {
    const { env, scope } = show({ 'play/horn': '; a war horn\n(sample assets/horn :when (x . . .) :level 0.5)' })
    const steps = playerSteps(readPlayer(env, 'play/horn')!, scope)
    steps[1] = true
    const text = withSteps(env, 'play/horn', steps)
    expect(text).toBe('; a war horn\n(sample assets/horn :when (x x . . x . . . x . . . x . . .) :level 0.5)')
    const { env: bare } = show({ 'play/horn': '(sample assets/horn :loop 2)' })
    expect(withSteps(bare, 'play/horn', [true, false])).toBe('(sample assets/horn :loop 2 :when (x .))')
  })

  it('gives a track the sound file that its voice entry names', () => {
    const { env, faults } = show({ 'voice/kick': 'assets/horn', 'voice/clap': 'assets/none' })
    expect(voiceOf(env, 'kick')).toBe('assets/horn')
    expect(voiceOf(env, 'hat')).toBeUndefined()
    expect(voiceOf(env, 'clap')).toBeUndefined()
    expect(faults.get('voice/clap')).toContain('is not a sound file')
  })
})
