import { patternAt, REST, type Scope } from '@xpscapes/scape-core/lisp/eval'
import { showNumber } from '@xpscapes/scape-core/lisp/parse'
import {
  KEYS,
  ROLL_ROWS,
  SCALES,
  STEPS,
  TRACKS,
  type Drum,
  type ScaleName,
  type Sound,
  type Track,
} from '@xpscapes/scape-core/scape/state'
import type { LiveEnv } from './env.ts'

/** How the music reads the Scape: the names of the entries, the sound settings, and the patterns. */

export const DEFAULT_VOLUME = 0.8

const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value))

/** The word for a track in the name of an entry. */
export function fileOf(track: Track): string {
  return track.toLowerCase()
}

export function patternName(slot: number, track: Track): string {
  return `pattern/${slot}/${fileOf(track)}`
}

/** The pattern that plays: 1 to 4. */
export function slotOf(env: LiveEnv, signals: Scope['signals']): number {
  return clamp(Math.round(env.number('slot', signals, 1)), 1, 4)
}

export function isDrum(track: Track): track is Drum {
  return track !== 'bass' && track !== 'lyre'
}

function perTrack<T>(read: (track: Track) => T): Record<Track, T> {
  return Object.fromEntries(TRACKS.map((track) => [track, read(track)])) as Record<Track, T>
}

/** The sound settings now. A setting can follow the music, so read them again on each step. */
export function tempoOf(env: LiveEnv, signals: Scope['signals']): number {
  return clamp(env.number('tempo', signals, 122), 40, 220)
}

export function readSound(env: LiveEnv, signals: Scope['signals']): Sound {
  const unit = (name: string, fallback: number): number => clamp(env.number(name, signals, fallback), 0, 1)
  const key = KEYS.indexOf(env.word('key', 'a') as (typeof KEYS)[number])
  const scale = env.word('scale', 'phrygian')
  return {
    bpm: tempoOf(env, signals),
    swing: clamp(env.number('swing', signals, 0), 0, 0.9),
    root: key < 0 ? 9 : key,
    scale: scale in SCALES ? (scale as ScaleName) : 'phrygian',
    filter: unit('sound/filter', 1),
    reverb: unit('sound/reverb', 0.4),
    echo: unit('sound/echo', 0.3),
    drive: unit('sound/drive', 0.3),
    pump: unit('sound/pump', 0.7),
    pad: unit('sound/pad', 0.4),
    bassTone: unit('sound/basstone', 0.4),
    kickDepth: unit('sound/kickdepth', 0.6),
    volume: unit('sound/volume', DEFAULT_VOLUME),
    levels: perTrack((track) => unit(`level/${fileOf(track)}`, 0.6)),
    mutes: perTrack((track) => env.number(`mute/${fileOf(track)}`, signals, 0) > 0.5),
  }
}

/**
 * What a track plays at one step of its pattern: `REST`, or 1 for a drum, or the scale degree for a note.
 * A fault in the pattern gives `REST` and goes in the faults of the Scape.
 */
export function stepOf(env: LiveEnv, slot: number, track: Track, step: number, signals: Scope['signals']): number {
  const name = patternName(slot, track)
  const form = env.form(name)
  if (form === undefined) return REST
  try {
    const value = patternAt(form, step, { signals, lookup: env.form })
    env.clear(name)
    if (isDrum(track)) return value > 0 ? 1 : REST
    return value < 0 ? REST : clamp(Math.round(value), 0, ROLL_ROWS - 1)
  } catch (error) {
    env.fault(name, error)
    return REST
  }
}

/** The 16 steps of a track, for the grid. */
export function barOf(env: LiveEnv, slot: number, track: Track, signals: Scope['signals']): number[] {
  return Array.from({ length: STEPS }, (_, step) => stepOf(env, slot, track, step, signals))
}

/** The text of a row of steps, as the grid writes it to the Scape. */
export function rowText(track: Track, steps: readonly number[]): string {
  const cells = steps.map((value) => (value === REST ? '.' : isDrum(track) ? 'x' : showNumber(value)))
  const beats = [0, 4, 8, 12].map((start) => cells.slice(start, start + 4).join(' '))
  return `(${beats.join('  ')})`
}
