import type {
  CapabilityContract,
  ParamContract,
  ParamKind,
  RateTier,
  Unit,
} from '../../scape-core/src/modules/scape/_domain/capability-abi.ts'

/** Live audio analysis frame passed into signal operators. */
export type AudioFrameState = {
  /** Linear magnitude spectrum bins (e.g. `Float32Array` 0..1 or `Uint8Array` 0..255). */
  readonly spectrum?: ArrayLike<number>
  /** Audio sample rate in Hz (default `48000`). */
  readonly sampleRate?: number
  /** Optional FFT size in samples (defaults to `spectrum.length * 2`). */
  readonly fftSize?: number
  /** Broadband RMS loudness in `0..1`. */
  readonly rms?: number
  /** Named audio level channels (e.g. `low`, `mid`, `high`). */
  readonly levels?: Readonly<Record<string, number>>
}

/** Per-channel live MIDI state snapshot. */
export type MidiChannelState = {
  /** Last MIDI note number (`0..127`). */
  readonly note?: number
  /** Last note velocity (`0..127` or normalized `0..1`). */
  readonly velocity?: number
  /** Note gate state (`0` or `1`). */
  readonly gate?: number
  /** Pitch bend (`-1..1`, or 14-bit `0..16383` centered at `8192`). */
  readonly bend?: number
  /** Control Change values keyed by CC number (`0..127` or normalized `0..1`). */
  readonly cc?: Readonly<Record<number, number>>
}

/** Live MIDI frame state passed into `sig/midi` and signal graphs. */
export type MidiFrameState = MidiChannelState & {
  /** Per-channel MIDI states keyed by MIDI channel `1..16`. */
  readonly channels?: Readonly<Record<number, MidiChannelState>>
}

/** Deterministic per-frame evaluation context for stateful CHOP signal operators. */
export type SignalContext = {
  /** Frame delta time in seconds (`>= 0`). */
  readonly dt: number
  /** Phase within the current beat (`0..1`). */
  readonly beatPhase: number
  /** Phase within the current bar (`0..1`). */
  readonly barPhase: number
  /** Current tempo in beats per minute (`> 0`). */
  readonly bpm: number
  /** Whether the transport / master clock is currently playing. */
  readonly playing: boolean
  /** Optional live audio frame (spectrum, sample rate, broadband RMS). */
  readonly audio?: AudioFrameState
  /** Optional live MIDI frame (note, velocity, CC, pitch bend, gate). */
  readonly midi?: MidiFrameState
  /** Optional named signal channels for multi-input ops (`sig/mix`, `sig/sample-hold`). */
  readonly channels?: Readonly<Record<string, number>>
  /** Optional explicit trigger scalar for latched operators (`sig/sample-hold`). */
  readonly trigger?: number
  /** Optional monotonic clock timestamp in ms. */
  readonly nowMs?: number
}

export type SignalRate = Extract<RateTier, 'frame' | 'control'>

export type SignalParamSpec = {
  readonly key: string
  readonly kind: ParamKind
  readonly default?: number | string | boolean
  readonly min?: number
  readonly max?: number
  readonly step?: number
  readonly unit?: Unit
  readonly description?: string
  readonly enum?: readonly string[]
}

export type SignalBounds = readonly [min: number, max: number]

/** Declarative `xpscapes-capability@1`-compatible metadata for a `sig/*` operator. */
export type SignalOperatorMetadata = {
  /** Operator identifier such as `sig/smooth`. */
  readonly id: string
  /** Versioned `xpscapes-capability@1` identifier such as `sig/smooth@1`. */
  readonly capabilityId: string
  readonly domain: 'sig'
  readonly name: string
  readonly major: 1
  readonly inputs: readonly SignalParamSpec[]
  readonly units: Unit
  readonly rate: SignalRate
  readonly bounds: SignalBounds
  readonly description: string
}

/** Pure stateful per-instance signal processing cell. */
export type SignalCell = {
  readonly id: string
  step(input: number, ctx: SignalContext): number
  reset(): void
}

export type SignalOperatorFactory<P extends Record<string, unknown> = Record<string, unknown>> = (
  params?: Partial<P>,
) => SignalCell

export type SignalOperatorDef<P extends Record<string, unknown> = Record<string, unknown>> = {
  readonly meta: SignalOperatorMetadata
  readonly create: SignalOperatorFactory<P>
}

const KEY_NORMALIZE = /^[a-z][a-z0-9_-]*$/

function toParamContract(spec: SignalParamSpec): ParamContract | undefined {
  const key = spec.key.toLowerCase().replace(/[^a-z0-9_-]/g, '-')
  if (!KEY_NORMALIZE.test(key)) return undefined
  const defaultAst =
    typeof spec.default === 'number'
      ? spec.default
      : typeof spec.default === 'boolean'
        ? spec.default
          ? 1
          : 0
        : typeof spec.default === 'string'
          ? spec.default
          : undefined
  const kind: ParamKind = typeof spec.default === 'boolean' ? 'number' : spec.kind
  return {
    key,
    kind,
    ...(defaultAst !== undefined ? { default: defaultAst } : {}),
    ...(spec.min !== undefined ? { min: spec.min } : {}),
    ...(spec.max !== undefined ? { max: spec.max } : {}),
    ...(spec.step !== undefined ? { step: spec.step } : {}),
    ...(spec.unit !== undefined ? { unit: spec.unit } : {}),
    rate: 'control',
  }
}

/** Converts a signal operator's declarative metadata into a valid `xpscapes-capability@1` contract. */
export function toCapabilityContract(meta: SignalOperatorMetadata): CapabilityContract {
  const named: ParamContract[] = []
  const seen = new Set<string>()
  for (const spec of meta.inputs) {
    const param = toParamContract(spec)
    if (!param || seen.has(param.key)) continue
    seen.add(param.key)
    named.push(param)
  }
  named.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  return {
    v: 1,
    id: meta.capabilityId,
    domain: 'sig',
    name: meta.name,
    major: meta.major,
    profiles: ['full', 'audio-only', 'headless', 'hardware'],
    syntax: {
      head: meta.name,
      positional: [],
      named,
    },
    fallback: { mode: 'placeholder' },
  }
}
