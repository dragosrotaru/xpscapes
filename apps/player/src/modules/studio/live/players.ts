import { evalNumber, patternAt, type Scope } from '@xpscapes/scape-core/lisp/eval'
import { isList, LispError, print, splitArguments, type Ast } from '@xpscapes/scape-core/lisp/parse'
import { STEPS, type Track } from '@xpscapes/scape-core/scape/state'
import type { LiveEnv } from './env.ts'
import { fileOf } from './sound.ts'

/**
 * How the music reads the samples of the Scape.
 * A sample player is an entry under `play/`: `(sample assets/horn :when (x . . .) :level 0.8)`.
 * A track plays a sound file in place of its own sound when the entry `voice/<track>` names one.
 */

export const PLAYERS = 'play'

const OPTIONS = ['when', 'level', 'pitch', 'hall', 'echo', 'from', 'loop', 'pump']

export type Player = {
  /** The name of the entry. */
  name: string
  /** The sound entry that it plays. */
  sound: string
  options: ReadonlyMap<string, Ast>
}

/** Reads a player entry. A form with a fault gives nothing and goes in the faults of the Scape. */
export function readPlayer(env: LiveEnv, name: string): Player | undefined {
  try {
    const form = env.form(name)
    if (form === undefined || !isList(form) || form[0] !== 'sample') {
      throw new LispError('A player is a form that starts with "sample": (sample assets/horn :when (x . . .)).')
    }
    const args = splitArguments(form.slice(1))
    const sound = args.plain[0]
    if (args.plain.length !== 1 || typeof sound !== 'string') {
      throw new LispError('"sample" takes the name of one sound file, then options such as :level 0.8.')
    }
    if (env.sound(sound) === undefined) {
      throw new LispError(
        `"${sound}" is not a sound file of the Scape. Put a .wav, .mp3, .ogg, .flac or .m4a file in content/assets.`,
      )
    }
    for (const key of args.named.keys()) {
      if (!OPTIONS.includes(key)) {
        throw new LispError(`"sample" has no ":${key}". It has: ${OPTIONS.map((option) => `:${option}`).join(' ')}.`)
      }
    }
    return { name, sound, options: args.named }
  } catch (error) {
    env.fault(name, error)
    return undefined
  }
}

/** The value of a number option of a player now. It can use the music and the word `step`. */
export function playerNumber(player: Player, key: string, fallback: number, scope: Scope): number {
  const form = player.options.get(key)
  return form === undefined ? fallback : evalNumber(form, scope)
}

/**
 * Does the player start its sound on this step? `:when` is a pattern, as for a drum.
 * With no `:when`, it starts on the first step of the bar. A loop of 2 bars starts on each second bar.
 */
export function playerStarts(player: Player, step: number, bar: number, scope: Scope): boolean {
  const when = player.options.get('when')
  if (when !== undefined) return patternAt(when, step, scope) > 0
  const loop = Math.round(playerNumber(player, 'loop', 0, scope))
  return step === 0 && (loop <= 1 || bar % loop === 0)
}

/** The 16 steps of a player, for the grid. A fault gives an empty row. */
export function playerSteps(player: Player, scope: Scope): boolean[] {
  return Array.from({ length: STEPS }, (_, step) => {
    try {
      return playerStarts(player, step, 0, scope)
    } catch {
      return false
    }
  })
}

/** The text of a player entry with a new row of steps as its `:when`. The comment lines at the top stay. */
export function withSteps(env: LiveEnv, name: string, steps: readonly boolean[]): string {
  const form = env.form(name)
  if (form === undefined || !isList(form)) return env.text(name) ?? ''
  const row: Ast[] = steps.map((on) => (on ? 'x' : '.'))
  const next: Ast[] = []
  let placed = false
  for (let i = 0; i < form.length; i++) {
    next.push(form[i]!)
    if (form[i] === ':when') {
      next.push(row)
      placed = true
      i += 1
    }
  }
  if (!placed) next.push(':when', row)
  const comments = (env.text(name) ?? '').split('\n').filter((line) => line.trimStart().startsWith(';'))
  return [...comments, print(next, env.language)].join('\n')
}

/** The sound entry that a track plays in place of its own sound, if the entry `voice/<track>` names one. */
export function voiceOf(env: LiveEnv, track: Track): string | undefined {
  const entry = `voice/${fileOf(track)}`
  const word = env.word(entry, '')
  if (word === '') return undefined
  if (env.sound(word) === undefined) {
    env.fault(entry, new LispError(`"${word}" is not a sound file of the Scape.`))
    return undefined
  }
  env.clear(entry)
  return word
}
