import { isList } from '@xpscapes/scape-core/lisp/parse'
import type { LiveEnv } from './env.ts'

/**
 * The parts of a song. The entry `song` is a list of parts, each with a name and a length in bars:
 * `((dawn 8) (herd 16) (peak 16))`. The song starts again after its last part.
 * Each part gives the Scape language numbers that the music and the picture can use.
 */

export type Part = { name: string; bars: number }

/** The parts of the song, or an empty list when the Scape has no entry `song` or the entry has a fault. */
export function readSong(env: Pick<LiveEnv, 'form' | 'clear' | 'fault'>): Part[] {
  const form = env.form('song')
  if (form === undefined || !isList(form)) return []
  const parts: Part[] = []
  for (const item of form) {
    if (!isList(item) || typeof item[0] !== 'string' || typeof item[1] !== 'number' || item[1] <= 0) {
      env.fault('song', new Error('Each part of a song is a name and a number of bars: ((dawn 8) (peak 16)).'))
      return []
    }
    parts.push({ name: item[0], bars: item[1] })
  }
  env.clear('song')
  return parts
}

/**
 * The numbers of the song at `bars` (bars played, with a fraction):
 * - the name of each part: 1 while that part plays, 0 when not;
 * - `part`: how far the part that plays is, 0 to 1; `partbar`: the bars into that part;
 * - `song`: how far the song is, 0 to 1; `songbar`: the bars into the song.
 * `to` gets the numbers. A name of a part must not be a word of the language, such as `kick` or `drop`.
 */
export function songNumbers(parts: readonly Part[], bars: number, to: Record<string, number>): void {
  const total = parts.reduce((sum, part) => sum + part.bars, 0)
  if (total <= 0) return
  const at = ((bars % total) + total) % total
  to.song = at / total
  to.songbar = at
  let start = 0
  for (const part of parts) to[part.name] = 0
  for (const part of parts) {
    if (at < start + part.bars) {
      to[part.name] = 1
      to.part = (at - start) / part.bars
      to.partbar = at - start
      return
    }
    start += part.bars
  }
}

/**
 * The scene of each part of the song. The entry `journey` is a list of a part, a scene and, if wanted, the kind
 * of change into it: `((dawn scene/dawn melt) (herd scene/herd zoom))`.
 * Gives the scene and the kind of change for the part that plays, or nothing when that part has no scene.
 */
export function sceneOfPart(
  env: LiveEnv,
  part: string,
): { scene: string; change?: string; palette?: string } | undefined {
  const form = env.form('journey')
  if (form === undefined || !isList(form)) return undefined
  for (const item of form) {
    if (isList(item) && item[0] === part && typeof item[1] === 'string') {
      const word = (index: number) => (typeof item[index] === 'string' ? item[index] : undefined)
      return { scene: item[1], change: word(2), palette: word(3) }
    }
  }
  return undefined
}

/** A part can select a new palette without repeating a transition into the same scene. */
export function followJourney(env: LiveEnv, part: string): void {
  const next = sceneOfPart(env, part)
  if (!next) return
  if (env.word('scene', '') !== next.scene) {
    if (next.change) env.playWord('look/change', next.change)
    env.playWord('scene', next.scene)
  }
  if (next.palette && env.word('look/palette', '') !== next.palette) env.playWord('look/palette', next.palette)
}
