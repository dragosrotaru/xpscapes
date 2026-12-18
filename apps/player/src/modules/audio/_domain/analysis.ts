/**
 * Pure audio spectrum, band energy, and spectral-flux onset analyzer.
 * Computes FFT bin ranges dynamically from `sampleRate` and `fftSize` (zero hardcoded bin indices).
 */

export type BinRange = readonly [start: number, end: number]

export type AudioAnalyzerOptions = {
  sampleRate: number
  fftSize: number
  /** Onset sensitivity in 0..1 (default 0.5). Higher values lower onset thresholds. */
  sensitivity?: number
}

export type AudioAnalysis = {
  /** Normalized, smoothed time-domain RMS energy (0..1). */
  rms: number
  /** Alias for `rms` matching Scape signal terminology. */
  energy: number
  /** Raw time-domain RMS before adaptive gain normalization. */
  rawRms: number
  /** Peak absolute time-domain sample amplitude (0..1+). */
  peak: number
  /** True when `peak >= 0.98`. */
  clip: boolean
  /** Normalized, smoothed low / bass band (30-180 Hz, 0..1). */
  low: number
  /** Alias for `low`. */
  bass: number
  /** Normalized, smoothed mid band (180-2500 Hz, 0..1). */
  mid: number
  /** Normalized, smoothed high band (2500-14000 Hz, 0..1). */
  high: number
  /** Composite onset envelope (0..1), spiking on hits and decaying smoothly. */
  onset: number
  /** Raw low-band half-wave spectral flux (35-150 Hz) for Auto-BPM autocorrelation. */
  lowFlux: number
  kickHit: boolean
  clapHit: boolean
  hatHit: boolean
}

export const CLIP_THRESHOLD = 0.98

/** Refractory locks (ms) per onset band to prevent double-triggering on sustained transients. */
export const KICK_REFRACTORY_MS = 250
export const CLAP_REFRACTORY_MS = 180
export const HAT_REFRACTORY_MS = 90

/** Slow adaptive gain normalization time constant (~8 seconds). */
const ADAPTIVE_CEILING_TAU_S = 8.0
const RMS_QUIET_FLOOR = 0.004
const BAND_QUIET_FLOOR = 0.012
const RMS_MIN_CEILING = 0.08
const RMS_INIT_CEILING = 0.25
const BAND_MIN_CEILING = 0.14
const BAND_INIT_CEILING = 0.35

/** Asymmetric smoothing time constants (seconds): fast punchy attack, musical release. */
const ATTACK_TAU_S = 0.014
const RELEASE_RMS_TAU_S = 0.12
const RELEASE_LOW_TAU_S = 0.14
const RELEASE_MID_TAU_S = 0.11
const RELEASE_HIGH_TAU_S = 0.085
const ONSET_DECAY_TAU_S = 0.12

/** Rolling history length (~0.7 s at 60 Hz) for adaptive onset thresholding. */
const FLUX_HISTORY_SIZE = 43

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))

/**
 * Maps a frequency band `[minHz, maxHz]` to a half-open FFT bin range `[start, end)`.
 * Uses `round` for contiguous band partitions (zero overlap) and `floor`/`ceil` for inclusive onset sub-bands.
 */
export function freqBinRange(
  sampleRate: number,
  fftSize: number,
  minHz: number,
  maxHz: number,
  mode: 'partition' | 'inclusive' = 'partition',
): BinRange {
  const binCount = Math.max(2, Math.floor(fftSize / 2))
  const binHz = sampleRate / fftSize
  if (!Number.isFinite(binHz) || binHz <= 0) return [1, binCount]
  const rawStart = mode === 'inclusive' ? Math.floor(minHz / binHz) : Math.round(minHz / binHz)
  const rawEnd = mode === 'inclusive' ? Math.ceil(maxHz / binHz) : Math.round(maxHz / binHz)
  const start = clamp(rawStart, 1, binCount - 1)
  const end = clamp(Math.max(start + 1, rawEnd), start + 1, binCount)
  return [start, end]
}

/** Soft quiet-floor gate: returns 0 below `floor` and ramps smoothly up to raw level by `2 * floor`. */
function gateQuiet(value: number, floor: number): number {
  if (value <= floor) return 0
  if (value >= floor * 2) return value
  return value * ((value - floor) / floor)
}

function asymmetricSmooth(current: number, target: number, dt: number, attackTau: number, releaseTau: number): number {
  const tau = target > current ? attackTau : releaseTau
  const alpha = 1 - Math.exp(-dt / tau)
  return current + (target - current) * alpha
}

class AdaptiveGain {
  private ceiling: number

  constructor(
    private readonly initial: number,
    private readonly minCeiling: number,
    private readonly quietFloor: number,
  ) {
    this.ceiling = initial
  }

  normalize(raw: number, dt: number): number {
    const gated = gateQuiet(raw, this.quietFloor)
    const alpha = 1 - Math.exp(-dt / ADAPTIVE_CEILING_TAU_S)
    if (gated > 0) {
      const target = Math.max(this.minCeiling, gated)
      this.ceiling += (target - this.ceiling) * alpha
    } else {
      // Relax gently toward initial headroom during extended silence without collapsing to zero.
      this.ceiling += (this.initial - this.ceiling) * (alpha * 0.25)
    }
    this.ceiling = Math.max(this.minCeiling, this.ceiling)
    return gated === 0 ? 0 : clamp(gated / this.ceiling, 0, 1)
  }

  reset(): void {
    this.ceiling = this.initial
  }
}

class OnsetTracker {
  private readonly history = new Float32Array(FLUX_HISTORY_SIZE)
  private cursor = 0
  private lastHitMs = -Infinity

  constructor(readonly refractoryMs: number) {}

  step(flux: number, nowMs: number, sensitivity: number, canTrigger: boolean): boolean {
    let sum = 0
    for (let i = 0; i < FLUX_HISTORY_SIZE; i++) sum += this.history[i]!
    const mean = sum / FLUX_HISTORY_SIZE
    let varSum = 0
    for (let i = 0; i < FLUX_HISTORY_SIZE; i++) {
      const diff = this.history[i]! - mean
      varSum += diff * diff
    }
    const std = Math.sqrt(varSum / FLUX_HISTORY_SIZE)

    const s = clamp(sensitivity, 0, 1)
    const minFlux = 0.065 - s * 0.045
    const meanMult = 2.6 - s * 1.2
    const stdMult = 1.0 - s * 0.6
    const threshold = Math.max(minFlux, mean * meanMult + std * stdMult)

    const hit = canTrigger && flux > threshold && nowMs - this.lastHitMs >= this.refractoryMs
    if (hit) this.lastHitMs = nowMs

    this.history[this.cursor] = flux
    this.cursor = (this.cursor + 1) % FLUX_HISTORY_SIZE

    return hit
  }

  reset(): void {
    this.history.fill(0)
    this.cursor = 0
    this.lastHitMs = -Infinity
  }
}

export class AudioAnalyzer {
  readonly sampleRate: number
  readonly fftSize: number
  readonly binCount: number

  readonly lowBins: BinRange
  readonly midBins: BinRange
  readonly highBins: BinRange
  readonly kickBins: BinRange
  readonly clapBins: BinRange
  readonly hatBins: BinRange

  private sensitivity: number
  private readonly magnitudes: Float32Array
  private readonly prevMagnitudes: Float32Array
  private hasPrev = false
  private prevMs: number | null = null

  private readonly rmsGain = new AdaptiveGain(RMS_INIT_CEILING, RMS_MIN_CEILING, RMS_QUIET_FLOOR)
  private readonly lowGain = new AdaptiveGain(BAND_INIT_CEILING, BAND_MIN_CEILING, BAND_QUIET_FLOOR)
  private readonly midGain = new AdaptiveGain(BAND_INIT_CEILING, BAND_MIN_CEILING, BAND_QUIET_FLOOR)
  private readonly highGain = new AdaptiveGain(BAND_INIT_CEILING, BAND_MIN_CEILING, BAND_QUIET_FLOOR)

  private readonly kickTracker = new OnsetTracker(KICK_REFRACTORY_MS)
  private readonly clapTracker = new OnsetTracker(CLAP_REFRACTORY_MS)
  private readonly hatTracker = new OnsetTracker(HAT_REFRACTORY_MS)

  private smoothRms = 0
  private smoothLow = 0
  private smoothMid = 0
  private smoothHigh = 0
  private onsetEnv = 0

  constructor(options: AudioAnalyzerOptions) {
    this.sampleRate = options.sampleRate
    this.fftSize = options.fftSize
    this.binCount = Math.max(2, Math.floor(options.fftSize / 2))
    this.sensitivity = clamp(options.sensitivity ?? 0.5, 0, 1)

    this.lowBins = freqBinRange(this.sampleRate, this.fftSize, 30, 180, 'partition')
    this.midBins = freqBinRange(this.sampleRate, this.fftSize, 180, 2500, 'partition')
    this.highBins = freqBinRange(this.sampleRate, this.fftSize, 2500, 14000, 'partition')

    this.kickBins = freqBinRange(this.sampleRate, this.fftSize, 35, 150, 'inclusive')
    this.clapBins = freqBinRange(this.sampleRate, this.fftSize, 400, 2500, 'inclusive')
    this.hatBins = freqBinRange(this.sampleRate, this.fftSize, 5000, 14000, 'inclusive')

    this.magnitudes = new Float32Array(this.binCount)
    this.prevMagnitudes = new Float32Array(this.binCount)
  }

  getSensitivity(): number {
    return this.sensitivity
  }

  setSensitivity(value: number): void {
    this.sensitivity = clamp(value, 0, 1)
  }

  reset(): void {
    this.magnitudes.fill(0)
    this.prevMagnitudes.fill(0)
    this.hasPrev = false
    this.prevMs = null
    this.rmsGain.reset()
    this.lowGain.reset()
    this.midGain.reset()
    this.highGain.reset()
    this.kickTracker.reset()
    this.clapTracker.reset()
    this.hatTracker.reset()
    this.smoothRms = 0
    this.smoothLow = 0
    this.smoothMid = 0
    this.smoothHigh = 0
    this.onsetEnv = 0
  }

  /**
   * Analyzes one Web Audio `AnalyserNode` byte spectrum (`0..255`) and float time-domain buffer (`-1..1`).
   * Zero allocations on the hot path.
   */
  analyzeBytes(freqBytes: Uint8Array, timeDomain: ArrayLike<number>, nowMs: number): AudioAnalysis {
    const count = Math.min(this.binCount, freqBytes.length)
    for (let i = 0; i < count; i++) this.magnitudes[i] = freqBytes[i]! / 255
    for (let i = count; i < this.binCount; i++) this.magnitudes[i] = 0
    return this.analyzeMagnitudes(this.magnitudes, timeDomain, nowMs)
  }

  /**
   * Analyzes normalized FFT magnitudes (`0..1`) and time-domain samples (`-1..1`) at timestamp `nowMs`.
   */
  analyzeMagnitudes(magnitudes: ArrayLike<number>, timeDomain: ArrayLike<number>, nowMs: number): AudioAnalysis {
    const dt = this.prevMs === null ? 1 / 60 : clamp((nowMs - this.prevMs) / 1000, 0.001, 0.25)
    this.prevMs = nowMs

    let sumSq = 0
    let peak = 0
    for (let i = 0; i < timeDomain.length; i++) {
      const sample = timeDomain[i] ?? 0
      sumSq += sample * sample
      const abs = Math.abs(sample)
      if (abs > peak) peak = abs
    }
    const rawRms = timeDomain.length > 0 ? Math.sqrt(sumSq / timeDomain.length) : 0
    const clip = peak >= CLIP_THRESHOLD

    const rawLow = this.bandRms(magnitudes, this.lowBins)
    const rawMid = this.bandRms(magnitudes, this.midBins)
    const rawHigh = this.bandRms(magnitudes, this.highBins)

    const normRms = this.rmsGain.normalize(rawRms, dt)
    const normLow = this.lowGain.normalize(rawLow, dt)
    const normMid = this.midGain.normalize(rawMid, dt)
    const normHigh = this.highGain.normalize(rawHigh, dt)

    this.smoothRms = asymmetricSmooth(this.smoothRms, normRms, dt, ATTACK_TAU_S, RELEASE_RMS_TAU_S)
    this.smoothLow = asymmetricSmooth(this.smoothLow, normLow, dt, ATTACK_TAU_S, RELEASE_LOW_TAU_S)
    this.smoothMid = asymmetricSmooth(this.smoothMid, normMid, dt, ATTACK_TAU_S, RELEASE_MID_TAU_S)
    this.smoothHigh = asymmetricSmooth(this.smoothHigh, normHigh, dt, ATTACK_TAU_S, RELEASE_HIGH_TAU_S)

    const kickFlux = this.hasPrev ? this.halfWaveFlux(magnitudes, this.kickBins) : 0
    const clapFlux = this.hasPrev ? this.halfWaveFlux(magnitudes, this.clapBins) : 0
    const hatFlux = this.hasPrev ? this.halfWaveFlux(magnitudes, this.hatBins) : 0

    const kickHit = this.kickTracker.step(kickFlux, nowMs, this.sensitivity, this.hasPrev)
    const clapHit = this.clapTracker.step(clapFlux, nowMs, this.sensitivity, this.hasPrev)
    const hatHit = this.hatTracker.step(hatFlux, nowMs, this.sensitivity, this.hasPrev)

    this.onsetEnv *= Math.exp(-dt / ONSET_DECAY_TAU_S)
    if (kickHit) this.onsetEnv = 1
    else if (clapHit) this.onsetEnv = Math.max(this.onsetEnv, 0.85)
    else if (hatHit) this.onsetEnv = Math.max(this.onsetEnv, 0.5)

    const count = Math.min(this.binCount, magnitudes.length)
    for (let i = 0; i < count; i++) this.prevMagnitudes[i] = magnitudes[i] ?? 0
    for (let i = count; i < this.binCount; i++) this.prevMagnitudes[i] = 0
    this.hasPrev = true

    return {
      rms: this.smoothRms,
      energy: this.smoothRms,
      rawRms,
      peak,
      clip,
      low: this.smoothLow,
      bass: this.smoothLow,
      mid: this.smoothMid,
      high: this.smoothHigh,
      onset: this.onsetEnv,
      lowFlux: kickFlux,
      kickHit,
      clapHit,
      hatHit,
    }
  }

  private bandRms(magnitudes: ArrayLike<number>, [start, end]: BinRange): number {
    const limit = Math.min(end, magnitudes.length)
    if (limit <= start) return 0
    let sumSq = 0
    for (let i = start; i < limit; i++) {
      const value = magnitudes[i] ?? 0
      sumSq += value * value
    }
    return Math.sqrt(sumSq / (limit - start))
  }

  private halfWaveFlux(magnitudes: ArrayLike<number>, [start, end]: BinRange): number {
    const limit = Math.min(end, magnitudes.length)
    if (limit <= start) return 0
    let sumSq = 0
    for (let i = start; i < limit; i++) {
      const diff = (magnitudes[i] ?? 0) - this.prevMagnitudes[i]!
      if (diff > 0) sumSq += diff * diff
    }
    return Math.sqrt(sumSq / (limit - start))
  }
}
