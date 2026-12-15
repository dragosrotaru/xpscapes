/** The fixed parts of the instrument: the tracks, the scales, and the shape of the sound settings. */

export const STEPS = 16
export const ROLL_ROWS = 8
export const SLOT_NAMES = ['I', 'II', 'III', 'IV'] as const

export const DRUMS = ['kick', 'clap', 'hat', 'openHat', 'cymbala'] as const
export type Drum = (typeof DRUMS)[number]
export const ROLLS = ['bass', 'lyre'] as const
export type Roll = (typeof ROLLS)[number]
export type Track = Drum | Roll
export const TRACKS: readonly Track[] = [...DRUMS, ...ROLLS]

export const TRACK_LABELS: Record<Track, string> = {
  kick: 'Kick',
  clap: 'Clap',
  hat: 'Hat',
  openHat: 'Open hat',
  cymbala: 'Cymbala',
  bass: 'Bass',
  lyre: 'Lyre',
}

/** The scales, by the word that the entry `scale` of the Scape holds. */
export const SCALES = {
  phrygian: { label: 'Phrygian', semitones: [0, 1, 3, 5, 7, 8, 10, 12] },
  'phrygian-dominant': { label: 'Phrygian dominant', semitones: [0, 1, 4, 5, 7, 8, 10, 12] },
  aeolian: { label: 'Aeolian', semitones: [0, 2, 3, 5, 7, 8, 10, 12] },
  dorian: { label: 'Dorian', semitones: [0, 2, 3, 5, 7, 9, 10, 12] },
} as const
export type ScaleName = keyof typeof SCALES

/** The keys, by the word that the entry `key` of the Scape holds. The place in the list is the semitone above C. */
export const KEYS = ['c', 'c#', 'd', 'd#', 'e', 'f', 'f#', 'g', 'g#', 'a', 'a#', 'b'] as const

/** What the sound engine needs to know. [[../live/sound.ts]] reads it from the Scape on each step. */
export type Sound = {
  bpm: number
  swing: number
  root: number
  scale: ScaleName
  /** 0 to 1 each. */
  filter: number
  reverb: number
  echo: number
  drive: number
  pump: number
  pad: number
  bassTone: number
  kickDepth: number
  volume: number
  levels: Record<Track, number>
  mutes: Record<Track, boolean>
}
