import type { Voice, VoiceSpec } from '../../scape-core/src/modules/scape/_domain/plugins.ts'

/** Fixed number of 2-pole resonant modes in the `voice/rings@1` bank. */
export const RINGS_MODE_COUNT = 8

/** Default sample rate in Hz for offline `voice/rings@1` rendering. */
export const RINGS_DEFAULT_SAMPLE_RATE = 48_000

/** Hard cap on frames per single render call (10 s at 48 kHz). */
export const RINGS_MAX_FRAMES = 480_000

/** Default 64-bit SplitMix64 seed (`"RINGS_V1"` in ASCII). */
export const RINGS_DEFAULT_SEED = 0x5249_4e47_535f_5631n

/** Default checkpoint sample indices recorded by `measureAudio`. */
export const RINGS_DEFAULT_CHECKPOINTS = [0, 16, 64, 256, 1024, 4096] as const

const MASK64 = 0xffff_ffff_ffff_ffffn
const SPLITMIX_GAMMA = 0x9e37_79b9_7f4a_7c15n
const SPLITMIX_MUL1 = 0xbf58_476d_1ce4_e5b9n
const SPLITMIX_MUL2 = 0x94d0_49bb_1331_11ebn
const INV_2_POW_53 = 1 / 9007199254740992 // Exact 2^-53 in IEEE-754 float64.

const DEFAULT_FREQ_HZ = 261.6255653005986 // Middle C (MIDI 60).
const DEFAULT_STRUCTURE = 0.25
const DEFAULT_BRIGHTNESS = 0.6
const DEFAULT_DAMPING = 0.5
const DEFAULT_POSITION = 0.5

function finite(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function clamp01(value: number, fallback: number): number {
  return clamp(finite(value, fallback), 0, 1)
}

function midiToHz(midi: number): number {
  return 440 * 2 ** ((midi - 69) / 12)
}

/**
 * Deterministic 64-bit SplitMix64 PRNG using `BigInt` for exact parity with Rust `u64`.
 * Never uses `Math.random()`.
 */
export class SplitMix64 {
  private state: bigint

  constructor(seed: bigint) {
    this.state = seed & MASK64
  }

  /** Advances state and returns the next unsigned 64-bit word. */
  nextU64(): bigint {
    this.state = (this.state + SPLITMIX_GAMMA) & MASK64
    let z = this.state
    z = ((z ^ (z >> 30n)) * SPLITMIX_MUL1) & MASK64
    z = ((z ^ (z >> 27n)) * SPLITMIX_MUL2) & MASK64
    return (z ^ (z >> 31n)) & MASK64
  }

  /** Returns a uniform float64 in `[0, 1)` from the top 53 bits. */
  nextUnit(): number {
    return Number(this.nextU64() >> 11n) * INV_2_POW_53
  }

  /** Returns a uniform float64 in `[-1, 1)`. */
  nextBipolar(): number {
    return 2 * this.nextUnit() - 1
  }
}

export type RingsVoiceParams = {
  /** Fundamental pitch in Hz, clamped to `[20, 0.4 * sampleRate]`. */
  readonly freqHz: number
  /** Sample rate in Hz, clamped to `[8000, 192000]`. */
  readonly sampleRate: number
  /** Output PCM length in frames, clamped to `[1, RINGS_MAX_FRAMES]`. */
  readonly frames: number
  /** Strike velocity in `[0, 1]`. */
  readonly velocity: number
  /** 64-bit unsigned SplitMix64 seed for the deterministic burst exciter. */
  readonly seed: bigint
  /** Harmonic-to-inharmonic modal spacing in `[0, 1]` (default `0.25`). */
  readonly structure: number
  /** High-mode exciter and damping tilt in `[0, 1]` (default `0.6`). */
  readonly brightness: number
  /** Exponential decay time control in `[0, 1]` (default `0.5`; higher rings longer). */
  readonly damping: number
  /** Strike point along the resonator in `[0, 1]` (default `0.5`; `sin(k * pi * pos)`). */
  readonly position: number
  /** Optional soft-saturation drive in `[0, 1]` (default `0`). */
  readonly drive?: number
}

/**
 * Pure, deterministic IEEE-754 modal resonator DSP kernel for `voice/rings@1`.
 *
 * Uses a `SplitMix64`-seeded filtered burst exciter driving `M = 8` parallel 2-pole
 * resonant modes with closed-form coefficients and `tanh` soft saturation. Every output
 * sample is guaranteed finite and bounded in `[-1, 1]`.
 */
export function renderRingsVoice(params: RingsVoiceParams): Float64Array {
  const sampleRate = clamp(finite(params.sampleRate, RINGS_DEFAULT_SAMPLE_RATE), 8_000, 192_000)
  const frames = clamp(Math.floor(finite(params.frames, Math.round(sampleRate * 0.5))), 1, RINGS_MAX_FRAMES)
  const maxFundamentalHz = 0.4 * sampleRate
  const nyquistLimit = 0.45 * sampleRate
  const freqHz = clamp(finite(params.freqHz, DEFAULT_FREQ_HZ), 20, maxFundamentalHz)
  const velocity = clamp01(params.velocity, 0.8)
  const structure = clamp01(params.structure, DEFAULT_STRUCTURE)
  const brightness = clamp01(params.brightness, DEFAULT_BRIGHTNESS)
  const damping = clamp01(params.damping, DEFAULT_DAMPING)
  const position = clamp01(params.position, DEFAULT_POSITION)
  const drive = clamp01(params.drive ?? 0, 0)
  const seed = params.seed & MASK64

  const burstLen = Math.max(16, Math.round(sampleRate * 0.004))
  const invSqrtBurst = 1 / Math.sqrt(burstLen)
  const stiffness = structure * structure * 0.12
  const strikePos = clamp(position, 0.02, 0.98)
  const rolloffExp = 1.8 - 1.3 * brightness
  const tauBase = 0.06 * Math.pow(36, damping)
  const decayTilt = 1.2 - 0.7 * brightness

  const a1 = new Float64Array(RINGS_MODE_COUNT)
  const a2 = new Float64Array(RINGS_MODE_COUNT)
  const gain = new Float64Array(RINGS_MODE_COUNT)
  const y1 = new Float64Array(RINGS_MODE_COUNT)
  const y2 = new Float64Array(RINGS_MODE_COUNT)

  for (let m = 0; m < RINGS_MODE_COUNT; m++) {
    const k = m + 1
    const ratio = k * Math.sqrt(1 + stiffness * (k * k - 1))
    const modeHz = freqHz * ratio
    if (modeHz > nyquistLimit) continue
    const amp = Math.sin(k * Math.PI * strikePos) / Math.pow(k, rolloffExp)
    const tau = tauBase / Math.pow(ratio, decayTilt)
    const radius = Math.exp(-1 / (tau * sampleRate))
    const omega = (2 * Math.PI * modeHz) / sampleRate
    a1[m] = 2 * radius * Math.cos(omega)
    a2[m] = radius * radius
    gain[m] = 1.6 * velocity * amp * Math.sin(omega) * invSqrtBurst
  }

  const rng = new SplitMix64(seed)
  const excAlpha = 0.15 + 0.85 * brightness
  const preGain = 1 + 2.5 * drive
  const out = new Float64Array(frames)
  let excState = 0

  for (let n = 0; n < frames; n++) {
    let x = 0
    if (n < burstLen) {
      const raw = rng.nextBipolar() + (n === 0 ? 0.35 : 0)
      excState = excState + excAlpha * (raw - excState)
      x = excState * Math.exp((-5 * n) / burstLen)
    }

    let sum = 0
    for (let m = 0; m < RINGS_MODE_COUNT; m++) {
      const y = gain[m]! * x + a1[m]! * y1[m]! - a2[m]! * y2[m]!
      y2[m] = y1[m]!
      y1[m] = y
      sum += y
    }

    const saturated = Math.tanh(sum * preGain)
    out[n] = Number.isFinite(saturated) ? clamp(saturated, -1, 1) : 0
  }

  return out
}

export type AudioCheckpoint = {
  readonly index: number
  readonly value: number
}

export type AudioMetrics = {
  readonly frames: number
  readonly rms: number
  readonly peak: number
  readonly zeroCrossings: number
  readonly spectralCentroidHz: number
  readonly checkpoints: readonly AudioCheckpoint[]
}

/** In-place iterative radix-2 Cooley-Tukey FFT (`n` must be a power of 2). */
function fftRadix2(re: Float64Array, im: Float64Array): void {
  const n = re.length
  let j = 0
  for (let i = 1; i < n; i++) {
    let bit = n >> 1
    while ((j & bit) !== 0) {
      j ^= bit
      bit >>= 1
    }
    j ^= bit
    if (i < j) {
      const tr = re[i]!
      re[i] = re[j]!
      re[j] = tr
      const ti = im[i]!
      im[i] = im[j]!
      im[j] = ti
    }
  }

  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1
    const angleStep = (-2 * Math.PI) / size
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < half; k++) {
        const angle = angleStep * k
        const wr = Math.cos(angle)
        const wi = Math.sin(angle)
        const even = start + k
        const odd = even + half
        const or = re[odd]!
        const oi = im[odd]!
        const tr = wr * or - wi * oi
        const ti = wr * oi + wi * or
        re[odd] = re[even]! - tr
        im[odd] = im[even]! - ti
        re[even] = re[even]! + tr
        im[even] = im[even]! + ti
      }
    }
  }
}

/**
 * Pure deterministic audio metrics for cross-language conformance checking.
 * Computes RMS, peak, zero crossings, Hann-windowed radix-2 FFT spectral centroid, and sample checkpoints.
 */
export function measureAudio(
  samples: ArrayLike<number>,
  sampleRate: number,
  checkpointIndices: readonly number[] = RINGS_DEFAULT_CHECKPOINTS,
): AudioMetrics {
  const frames = samples.length
  let sumSq = 0
  let peak = 0
  let zeroCrossings = 0

  for (let i = 0; i < frames; i++) {
    const s = samples[i]!
    sumSq += s * s
    const abs = Math.abs(s)
    if (abs > peak) peak = abs
    if (i > 0 && samples[i - 1]! >= 0 !== s >= 0) zeroCrossings += 1
  }

  const rms = frames > 0 ? Math.sqrt(sumSq / frames) : 0

  let fftSize = 1
  const maxWindow = Math.min(frames, 4096)
  while (fftSize * 2 <= maxWindow) fftSize *= 2

  let spectralCentroidHz = 0
  if (fftSize >= 2 && Number.isFinite(sampleRate) && sampleRate > 0) {
    const re = new Float64Array(fftSize)
    const im = new Float64Array(fftSize)
    for (let i = 0; i < fftSize; i++) {
      const hann = 0.5 * (1 - Math.cos((2 * Math.PI * i) / fftSize))
      re[i] = samples[i]! * hann
    }
    fftRadix2(re, im)
    let magSum = 0
    let weightedSum = 0
    const half = fftSize >> 1
    const binHz = sampleRate / fftSize
    for (let k = 0; k <= half; k++) {
      const mag = Math.hypot(re[k]!, im[k]!)
      magSum += mag
      weightedSum += k * binHz * mag
    }
    spectralCentroidHz = magSum > 0 ? weightedSum / magSum : 0
  }

  const checkpoints: AudioCheckpoint[] = []
  for (const index of checkpointIndices) {
    if (Number.isSafeInteger(index) && index >= 0 && index < frames) {
      checkpoints.push({ index, value: samples[index]! })
    }
  }

  return { frames, rms, peak, zeroCrossings, spectralCentroidHz, checkpoints }
}

/** Deterministic 64-bit seed derived from note identity and schedule time (zero `Math.random()`). */
function deriveNoteSeed(midi: number, time: number, instrumentName: string): bigint {
  let hash = RINGS_DEFAULT_SEED
  const safeMidi = clamp(finite(midi, 60), -1_000, 1_000)
  const safeTime = clamp(finite(time, 0), 0, 1_000_000_000)
  const midiBits = BigInt(Math.round(safeMidi * 1000)) & MASK64
  const timeBits = BigInt(Math.round(safeTime * 1000)) & MASK64
  hash = ((hash ^ midiBits) * SPLITMIX_MUL1) & MASK64
  hash = ((hash ^ timeBits) * SPLITMIX_MUL2) & MASK64
  for (let i = 0; i < instrumentName.length; i++) {
    hash = ((hash ^ BigInt(instrumentName.charCodeAt(i))) * 0x100000001b3n) & MASK64
  }
  return hash
}

function cleanupOnEnd(trigger: AudioScheduledSourceNode, nodes: readonly AudioNode[]): void {
  if (typeof trigger.addEventListener !== 'function') return
  trigger.addEventListener(
    'ended',
    () => {
      for (const node of nodes) {
        if (typeof node.disconnect === 'function') {
          try {
            node.disconnect()
          } catch {
            /* Ignore already-disconnected nodes. */
          }
        }
      }
    },
    { once: true },
  )
}

/**
 * Web Audio voice wrapper for `voice/rings@1`.
 * Renders PCM via `renderRingsVoice` into an `AudioBuffer` so live playback and offline conformance share one kernel.
 */
export const ringsVoice: Voice = (ctx, out, time, note, kit) => {
  if (typeof ctx.createBuffer !== 'function' || typeof ctx.createBufferSource !== 'function') return
  const start = Math.max(0, finite(time, 0))
  const sampleRate = clamp(finite(ctx.sampleRate, RINGS_DEFAULT_SAMPLE_RATE), 8_000, 192_000)
  const structure = clamp01(note.parameters.structure ?? DEFAULT_STRUCTURE, DEFAULT_STRUCTURE)
  const toneOffset = (clamp01(note.tone, 0.5) - 0.5) * 0.4
  const decayOffset = (clamp01(note.decay, 0.5) - 0.5) * 0.4
  const brightness = clamp01((note.parameters.brightness ?? DEFAULT_BRIGHTNESS) + toneOffset, DEFAULT_BRIGHTNESS)
  const damping = clamp01((note.parameters.damping ?? DEFAULT_DAMPING) + decayOffset, DEFAULT_DAMPING)
  const position = clamp01(note.parameters.position ?? DEFAULT_POSITION, DEFAULT_POSITION)
  const drive = clamp01(note.drive, 0)
  const velocity = note.accent ? 0.95 : 0.78

  const tauBase = 0.06 * Math.pow(36, damping)
  const durationSeconds = clamp(tauBase * 4.5, 0.15, 4.0)
  const frames = clamp(Math.round(durationSeconds * sampleRate), 1, RINGS_MAX_FRAMES)

  const chord = note.chord.length > 0 ? note.chord : [0]
  const baseMidi = finite(note.midi, 60)
  const baseSeed = deriveNoteSeed(baseMidi, start, kit.name)
  const scale = 1 / Math.sqrt(chord.length)
  const mixed = new Float64Array(frames)

  for (let i = 0; i < chord.length; i++) {
    const offset = finite(chord[i]!, 0)
    const rendered = renderRingsVoice({
      freqHz: midiToHz(baseMidi + offset),
      sampleRate,
      frames,
      velocity,
      seed: (baseSeed + BigInt(i) * SPLITMIX_GAMMA) & MASK64,
      structure,
      brightness,
      damping,
      position,
      drive: chord.length === 1 ? drive : 0,
    })
    for (let n = 0; n < frames; n++) mixed[n] = mixed[n]! + rendered[n]! * scale
  }

  const buffer = ctx.createBuffer(1, frames, sampleRate)
  const channel = buffer.getChannelData(0)
  const postGain = chord.length > 1 ? 1 + 2.5 * drive : 1
  for (let n = 0; n < frames; n++) {
    const sample = chord.length > 1 ? Math.tanh(mixed[n]! * postGain) : mixed[n]!
    channel[n] = Number.isFinite(sample) ? clamp(sample, -1, 1) : 0
  }

  const source = ctx.createBufferSource()
  source.buffer = buffer
  const amp = ctx.createGain()
  amp.gain.value = 1
  source.connect(amp).connect(out)
  source.start(start)
  cleanupOnEnd(source, [source, amp])
}

/** Declarative `VoiceSpec` registered as `voice/rings@1` in `@xpscapes/plugins`. */
export const ringsVoiceSpec: VoiceSpec = {
  capability: 'voice/rings@1',
  fallback: { mode: 'silence' },
  play: ringsVoice,
  base: 60,
  track: 'lyre',
  controls: ['tone', 'decay', 'drive'],
  parameters: [
    { key: 'structure', min: 0, max: 1, fallback: DEFAULT_STRUCTURE },
    { key: 'brightness', min: 0, max: 1, fallback: DEFAULT_BRIGHTNESS },
    { key: 'damping', min: 0, max: 1, fallback: DEFAULT_DAMPING },
    { key: 'position', min: 0, max: 1, fallback: DEFAULT_POSITION },
  ],
}
