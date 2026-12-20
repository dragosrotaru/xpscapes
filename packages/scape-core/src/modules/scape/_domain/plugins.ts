import type { LayerCompiler } from '../../lisp/_domain/compile.ts'
import type { Track } from './state.ts'
import { CONSTANTS, OPS, PLACES, table } from '../../lisp/_domain/ops.ts'
import type { Arguments, Ast } from '../../lisp/_domain/parse.ts'
import {
  CapabilityContractError,
  CapabilityRegistry,
  MissingCapabilityError,
  parseCapabilityId,
  type CapabilityContract,
  type CapabilityDomain,
  type FallbackPolicy,
} from './capability-abi.ts'

export {
  CapabilityContractError,
  CapabilityRegistry,
  MissingCapabilityError,
  parseCapabilityId,
  type CapabilityContract,
  type CapabilityDomain,
  type FallbackPolicy,
}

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
  /** Optional explicit capability identifier, such as `voice/rings@1`, required for cross-domain head coexistence. */
  capability?: string
  /** Optional fallback policy when this voice is declared optional in `:used`. */
  fallback?: FallbackPolicy
  play: Voice
  /** MIDI pitch for scale degree zero. Omit this for drums and effects. */
  base?: number
  track?: Track
  parameters?: readonly { key: string; min: number; max: number; fallback: number }[]
  controls: readonly ('gate' | 'tone' | 'decay' | 'drive' | 'res' | 'bars' | 'down')[]
}

export type LayerForm = (compiler: LayerCompiler, args: Arguments, name: string) => string
export type LayerSpec = {
  /** Optional explicit capability identifier, such as `layer/rings@1`, required for cross-domain head coexistence. */
  capability?: string
  /** Optional fallback policy when this layer is declared optional in `:used`. */
  fallback?: FallbackPolicy
  compile: LayerForm
  defaults?: Record<string, Ast>
  amount?: number
}

export type ScapePlugin = {
  voices?: Record<string, VoiceSpec>
  layers?: Record<string, LayerSpec>
}

function hasMatchingCapability(
  spec: { capability?: string } | undefined,
  domain: 'voice' | 'layer',
  name: string,
): boolean {
  if (!spec?.capability) return false
  const parsed = parseCapabilityId(spec.capability)
  return parsed !== undefined && parsed.domain === domain && parsed.name === name
}

function addPluginEntries<T extends { capability?: string }>(
  domain: 'voice' | 'layer',
  target: Record<string, T>,
  otherDomain: 'voice' | 'layer',
  other: Record<string, { capability?: string }>,
  entries: Record<string, T> = {},
) {
  for (const [name, spec] of Object.entries(entries)) {
    if (spec.capability !== undefined && !hasMatchingCapability(spec, domain, name)) {
      throw Error('Invalid plugin capability: ' + spec.capability)
    }
    const crossDomainAllowed =
      name in other &&
      (hasMatchingCapability(spec, domain, name) || hasMatchingCapability(other[name], otherDomain, name))
    if (
      !/^[a-z][a-z0-9_-]*$/.test(name) ||
      name in target ||
      (name in other && !crossDomainAllowed) ||
      name in OPS ||
      name in CONSTANTS ||
      name in PLACES ||
      ['sample', 'synth', 'define'].includes(name)
    )
      throw Error('Invalid or duplicate plugin name: ' + name)
    target[name] = spec
  }
}

/** Resolve the same vocabulary in the player, the board and the file client. */
export function registerPlugins(...plugins: ScapePlugin[]) {
  const VOICES = table<VoiceSpec>({})
  const LAYERS = table<LayerSpec>({})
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
    addPluginEntries('voice', VOICES, 'layer', LAYERS, plugin.voices)
    addPluginEntries('layer', LAYERS, 'voice', VOICES, plugin.layers)
  }
  return { VOICES, LAYERS }
}
