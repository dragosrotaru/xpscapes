import type { LayerCompiler } from '../../lisp/_domain/compile.ts'
import type { Track } from './state.ts'
import { CONSTANTS, OPS, PLACES, table } from '../../lisp/_domain/ops.ts'
import type { Arguments, Ast } from '../../lisp/_domain/parse.ts'

/** What a note needs to know. Each number that a kind does not use is ignored. */
export type Note = {
  /** The pitch as a MIDI note number. 69 is the A over middle C. */
  midi: number
  /** The length of one 16th note, in seconds, and how many of them the note holds. */
  stepSeconds: number
  gate: number
  /** True for a louder and brighter note. */
  accent: boolean
  /** True when the pitch glides to this note from the note before. Only the acid line uses it. */
  slide: boolean
  /** 0 to 1 each: the colour of the sound, its length, how rough it is, how sharp its filter is. */
  tone: number
  decay: number
  drive: number
  res: number
  /** The notes of a chord, in semitones over `midi`. Only the saw stab uses it. */
  chord: readonly number[]
  /** For a sweep: how many seconds it takes, and true when it falls. */
  seconds: number
  down: boolean
  /** Numeric options declared by this voice, evaluated on each hit. */
  parameters: Readonly<Record<string, number>>
}

export type Voice = (ctx: BaseAudioContext, out: AudioNode, time: number, note: Note, kit: Kit) => void

/** What the voices share. */
export type Kit = {
  /** Two seconds of white noise. */
  noise: AudioBuffer
  /** The acid line of each instrument: one oscillator that lives on, so its pitch can glide. */
  lines: Map<string, AcidLine>
  /** The name of the instrument that plays, to find its acid line. */
  name: string
}

type AcidLine = { osc: OscillatorNode; filter: BiquadFilterNode; amp: GainNode }

export const BAND_OPTIONS = [
  'when',
  'notes',
  'accent',
  'slide',
  'in',
  'level',
  'pan',
  'hall',
  'echo',
  'pump',
  'octave',
  'gate',
  'tone',
  'decay',
  'drive',
  'res',
  'chord',
  'bars',
  'down',
  'pitch',
  'from',
]

export type VoiceSpec = {
  play: Voice
  /** MIDI pitch for scale degree zero. Omit this for drums and effects. */
  base?: number
  track?: Track
  parameters?: readonly { key: string; min: number; max: number; fallback: number }[]
  controls: readonly ('gate' | 'tone' | 'decay' | 'drive' | 'res' | 'bars' | 'down')[]
}

export type LayerForm = (compiler: LayerCompiler, args: Arguments, name: string) => string
export type LayerSpec = {
  compile: LayerForm
  defaults?: Record<string, Ast>
  amount?: number
}

export type ScapePlugin = {
  voices?: Record<string, VoiceSpec>
  layers?: Record<string, LayerSpec>
}

/** Resolve the same vocabulary in the player, the board and the file client. */
export function registerPlugins(...plugins: ScapePlugin[]) {
  const VOICES = table<VoiceSpec>({})
  const LAYERS = table<LayerSpec>({})
  function add<T>(target: Record<string, T>, entries: Record<string, T> = {}) {
    for (const [name, spec] of Object.entries(entries)) {
      if (
        !/^[a-z][a-z0-9_-]*$/.test(name) ||
        name in VOICES ||
        name in LAYERS ||
        name in OPS ||
        name in CONSTANTS ||
        name in PLACES ||
        ['sample', 'synth', 'define'].includes(name)
      )
        throw Error('Invalid or duplicate plugin name: ' + name)
      target[name] = spec
    }
  }
  for (const plugin of plugins) {
    for (const voice of Object.values(plugin.voices ?? {})) {
      const keys = new Set(BAND_OPTIONS)
      for (const { key, min, max, fallback } of voice.parameters ?? []) {
        if (
          !/^[a-z][a-z0-9_-]*$/.test(key) ||
          keys.has(key) ||
          ![min, max, fallback].every(Number.isFinite) ||
          min >= max ||
          fallback < min ||
          fallback > max
        )
          throw Error('Invalid voice parameter: ' + key)
        keys.add(key)
      }
    }
    add(VOICES, plugin.voices)
    add(LAYERS, plugin.layers)
  }
  return { VOICES, LAYERS }
}
