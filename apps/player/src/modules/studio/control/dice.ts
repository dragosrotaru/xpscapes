import { STEPS, type Drum, type Roll } from '@xpscapes/scape-core/scape/state'

/** A random row for one track. Each track has its own rule, so the result still sounds like techno. */

function chance(p: number): boolean {
  return Math.random() < p
}

function pick<T>(items: readonly T[]): T {
  return items[Math.floor(Math.random() * items.length)]!
}

function each(rule: (step: number) => boolean): boolean[] {
  return Array.from({ length: STEPS }, (_, step) => rule(step))
}

export function rollDrum(drum: Drum): boolean[] {
  switch (drum) {
    case 'kick':
      return each((step) => step % 4 === 0 || (step % 2 === 0 && chance(0.1)) || (step > 12 && chance(0.2)))
    case 'clap':
      return each((step) => step === 4 || step === 12 || (step % 2 === 1 && chance(0.06)))
    case 'hat':
      return each((step) => (step % 4 === 2 ? chance(0.9) : chance(0.4)))
    case 'openHat':
      return each((step) => step % 4 === 2 && chance(0.6))
    case 'cymbala':
      return each(() => chance(0.14))
  }
}

/** The bass stays near the root. The lyre moves more and plays less. */
const BASS_DEGREES = [0, 0, 0, 0, 0, 1, 3, 4, 6, 7]
const LYRE_DEGREES = [0, 1, 2, 3, 4, 4, 5, 7]

export function rollNotes(roll: Roll): number[] {
  return Array.from({ length: STEPS }, (_, step) => {
    if (roll === 'bass') {
      // Fewer notes on the kick: the two fight for the same low frequencies.
      return chance(step % 4 === 0 ? 0.15 : 0.6) ? pick(BASS_DEGREES) : -1
    }
    return chance(step % 2 === 0 ? 0.35 : 0.15) ? pick(LYRE_DEGREES) : -1
  })
}
