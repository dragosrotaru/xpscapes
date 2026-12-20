import { degreeSemitones } from '../../audio/engine.ts'
import { VOICES } from '@xpscapes/plugins'
import { BAND_OPTIONS as OPTIONS, type Note } from '@xpscapes/scape-core/scape/plugins'
import { evalNumber, patternValue, REST, type Scope } from '@xpscapes/scape-core/lisp/eval'
import { isList, LispError, splitArguments, type Ast } from '@xpscapes/scape-core/lisp/parse'
import type { Sound, Track } from '@xpscapes/scape-core/scape/state'
import type { LiveEnv } from './env.ts'

/**
 * The band of a Scape: each entry under `band/` is one instrument.
 * `(donk :notes (. . 0 .) :level 0.8 :in (peak))` is a donk bass that plays its row in the part `peak`.
 * The first word is the kind of instrument: a name in `VOICES`, a synth entry, or `sample` with the name of a sound file.
 */

export const BAND = 'band'

export type Instrument = {
  /** The name of the entry. */
  name: string
  kind: string
  /** For the kind `sample`: the sound entry that it plays. */
  sound?: string
  options: ReadonlyMap<string, Ast>
  /** The parts of the song that it plays in. Empty is each part. */
  parts: readonly string[]
  /** True when the voice capability is an optional `:used` capability unavailable on this host. */
  degraded?: true
  /** Capability ID that degraded to silence when `degraded` is true. */
  capability?: string
}

function unsupportedVoiceCapability(kind: string, unsupported: readonly string[]): string | undefined {
  if (unsupported.length === 0) return undefined
  if (kind.startsWith('synth/')) return unsupported.find((cap) => cap.startsWith('voice/synth@'))
  if (kind === 'sample') {
    return unsupported.find((cap) => cap.startsWith('voice/sample@') || cap.startsWith('media/sound@'))
  }
  const v1 = `voice/${kind}@1`
  if (unsupported.includes(v1)) return v1
  const prefix = `voice/${kind}@`
  return unsupported.find((cap) => cap.startsWith(prefix))
}

type Cached = { form: Ast | undefined; sample?: string; address?: string; instrument?: Instrument }
const caches = new WeakMap<LiveEnv, Map<string, Cached>>()

/** Reads a band entry. A form with a fault gives nothing and goes in the faults of the Scape. */
export function readInstrument(env: LiveEnv, name: string): Instrument | undefined {
  let cache = caches.get(env)
  if (!cache) {
    cache = new Map()
    caches.set(env, cache)
  }
  let form: Ast | undefined
  let instrument: Instrument | undefined
  let sample: string | undefined
  try {
    form = env.form(name)
    const known = cache.get(name)
    if (known && known.form === form && (!known.sample || env.sound(known.sample) === known.address))
      return known.instrument
    const kind = form !== undefined && isList(form) ? form[0] : undefined
    if (form === undefined || !isList(form) || typeof kind !== 'string') {
      throw new LispError(
        `An instrument starts with its kind: ${[...Object.keys(VOICES), 'synth/name', 'sample'].join(', ')}.`,
      )
    }
    const degradedCapability = unsupportedVoiceCapability(kind, env.unsupported ?? [])
    if (degradedCapability !== undefined) {
      const args = splitArguments(form.slice(1))
      const parts = args.named.get('in')
      instrument = {
        name,
        kind,
        options: args.named,
        parts: parts === undefined ? [] : (isList(parts) ? parts : [parts]).filter((part) => typeof part === 'string'),
        degraded: true,
        capability: degradedCapability,
      }
      env.clear(name)
    } else {
      if (!(kind.startsWith('synth/') || kind in VOICES || kind === 'sample')) {
        throw new LispError(
          `An instrument starts with its kind: ${[...Object.keys(VOICES), 'synth/name', 'sample'].join(', ')}.`,
        )
      }
      const args = splitArguments(form.slice(1))
      for (const key of args.named.keys()) {
        if (!OPTIONS.includes(key) && !VOICES[kind]?.parameters?.some((p) => p.key === key))
          throw new LispError(`"${kind}" has no ":${key}".`)
      }
      const sound = args.plain[0]
      if (kind === 'sample' && typeof sound === 'string') sample = sound
      if (kind === 'sample' && (typeof sound !== 'string' || env.sound(sound) === undefined)) {
        throw new LispError('"sample" needs the name of a sound file of the Scape, as assets/whinny.')
      }
      if (!args.named.has('when') && !args.named.has('notes')) {
        throw new LispError(
          `"${kind}" needs a pattern: ":when (x . . .)" for a drum, or ":notes (0 . 3 .)" for a note.`,
        )
      }
      const parts = args.named.get('in')
      instrument = {
        name,
        kind,
        sound: kind === 'sample' ? (sound as string) : undefined,
        options: args.named,
        parts: parts === undefined ? [] : (isList(parts) ? parts : [parts]).filter((part) => typeof part === 'string'),
      }
      env.clear(name)
    }
  } catch (error) {
    env.fault(name, error)
  }
  cache.set(name, { form, instrument, sample, address: sample ? env.sound(sample) : undefined })
  return instrument
}

/** Does the instrument play in the part of the song that plays now? */
export function inPart(instrument: Instrument, signals: Scope['signals']): boolean {
  return instrument.parts.length === 0 || instrument.parts.some((part) => (signals[part] ?? 0) > 0.5)
}

export function numberOf(instrument: Instrument, key: string, fallback: number, scope: Scope): number {
  const form = instrument.options.get(key)
  return form === undefined ? fallback : evalNumber(form, scope)
}

export type Hit = {
  /** The scale degree of the note, for an instrument with `:notes`. A drum has 0. */
  degree: number
  accent: boolean
  slide: boolean
}

/**
 * What the instrument plays at the place `index` of its rows, or nothing.
 * `index` counts 16th notes from the start of the part of the song, so a row can be many bars long.
 */
export function hitAt(instrument: Instrument, index: number, scope: Scope): Hit | undefined {
  if (instrument.degraded) return undefined
  const notes = instrument.options.get('notes')
  const when = instrument.options.get('when')
  let degree = 0
  if (notes !== undefined) {
    degree = patternValue(notes, index, scope)
    if (degree === REST) return undefined
  }
  if (when !== undefined && patternValue(when, index, scope) <= 0) return undefined
  const flag = (key: string): boolean => {
    const row = instrument.options.get(key)
    return row !== undefined && patternValue(row, index, scope) > 0
  }
  return { degree, accent: flag('accent'), slide: flag('slide') }
}

const unit = (value: number): number => Math.min(1, Math.max(0, value))

/** The note that the engine plays for a hit: its pitch from the key and the scale of the Scape, and its sound. */
export function noteOf(instrument: Instrument, hit: Hit, sound: Sound, stepSeconds: number, scope: Scope): Note {
  const n = (key: string, fallback: number): number => numberOf(instrument, key, fallback, scope)
  const chord = instrument.options.get('chord')
  const parameters: Record<string, number> = Object.create(null)
  for (const { key, fallback, min, max } of VOICES[instrument.kind]?.parameters ?? [])
    parameters[key] = Math.max(min, Math.min(max, n(key, fallback)))
  const base =
    (instrument.kind === 'sample' ? 60 : (VOICES[instrument.kind]?.base ?? 48)) +
    sound.root +
    12 * Math.round(n('octave', 0))
  return {
    midi: base + degreeSemitones(sound, Math.round(hit.degree)) + n('pitch', 0),
    stepSeconds,
    gate: Math.max(0.1, n('gate', 1)),
    accent: hit.accent,
    slide: hit.slide,
    tone: unit(n('tone', 0.5)),
    decay: unit(n('decay', 0.5)),
    drive: unit(n('drive', 0.4)),
    res: unit(n('res', 0.3)),
    // The chord is in scale degrees over the note: (0 2 4) is a triad of the scale.
    chord:
      chord !== undefined && isList(chord)
        ? chord
            .filter((item) => typeof item === 'number')
            .map(
              (item) =>
                degreeSemitones(sound, Math.round(hit.degree) + item) - degreeSemitones(sound, Math.round(hit.degree)),
            )
        : [],
    seconds: n('bars', 1) * 16 * stepSeconds,
    down: n('down', 0) > 0.5,
    parameters,
  }
}

/** The word of the old tracks that the picture gets for a hit of this kind, so `kick` and `bass` still move it. */
export const TRACK_OF: Record<string, Track> = {
  kick: 'kick',
  clap: 'clap',
  snare: 'clap',
  hat: 'hat',
  ride: 'cymbala',
  donk: 'bass',
  sub: 'bass',
  acid: 'bass',
  saw: 'lyre',
  pluck: 'lyre',
  ...Object.fromEntries(
    Object.entries(VOICES)
      .filter(([, voice]) => voice.track)
      .map(([kind, voice]) => [kind, voice.track!]),
  ),
}
