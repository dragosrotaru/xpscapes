import type { Ast } from '../../scape-core/src/modules/lisp/_domain/parse.ts'

/** Layer options used by both the compiler and the controls. */
export const layerDefaults = {
  mosaic: { tiles: 34, spin: ['*', 0.2, 'time'] },
  caldarium: { heat: 1 },
  garden: { fold: 0.92, turn: 0.35 },
  oculus: { panels: 28, eye: 0.2 },
  columns: { width: 0.1, glow: 1 },
  image: { frame: 0, repeat: 0, tint: 0, ink: 0 },
  video: { tint: 0, repeat: 0 },
  text: { digits: 0, size: 0.14, align: 0, weight: 600, mono: 0, box: 0, tint: 0, repeat: 0 },
  field: {
    along: 0,
    forward: ['*', 3, 'time'],
    eye: 1.7,
    turn: 0,
    tilt: 0,
    roll: 0,
    dusk: 0,
    count: 6,
    gallop: ['+', 'beat', ['*', 2, 'real', ['-', 1, 'playing']]],
  },
  ocean: {
    along: ['*', 1.5, 'time'],
    out: -1.5,
    eye: 1.5,
    turn: 0.5,
    tilt: 0,
    roll: 0,
    dusk: 0,
    swell: 1,
  },
  land: {
    seed: 1,
    along: 0,
    forward: ['*', 8, 'time'],
    eye: 6,
    turn: 0,
    tilt: 0,
    roll: 0,
    dusk: 0,
    peaks: 1,
    rough: 0.5,
    water: 0.3,
    snow: 0.6,
    green: 0.7,
  },
  mandel: { x: -0.7436439, y: 0.1318259, zoom: 0, turn: 0, shift: 0 },
  julia: { cx: -0.8, cy: 0.156, x: 0, y: 0, zoom: 0, turn: 0, shift: 0 },
  bulb: { power: 8, turn: ['*', 0.3, 'time'], tilt: 0.3, far: 2.6, shift: 0 },
  sponge: { forward: ['*', 0.5, 'time'], turn: 0, tilt: 0, roll: 0, twist: 0, shift: 0 },
} satisfies Record<string, Record<string, Ast>>

/** Optional positional amounts accepted by the picture compiler. */
export const layerAmount: Partial<Record<string, number>> = { columns: 0.7, mist: 0.5, steam: 0.5 }
