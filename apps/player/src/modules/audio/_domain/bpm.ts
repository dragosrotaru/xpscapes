/**
 * Pure BeatClock supporting Tap Tempo, Auto-BPM (8 s low-band flux autocorrelation), and Lock modes.
 * Advances a 16th-note step index cleanly for broadcasting `{ type: 'step', step, at }` and `transport`.
 */

export type BpmMode = 'tap' | 'auto' | 'lock'

export type StepEvent = {
  step: number
  at: number
}

export type BeatClockUpdate = {
  bpm: number
  bpmChanged: boolean
  confidence: number
  steps: StepEvent[]
}

export const MIN_BPM = 60
export const MAX_BPM = 200
export const AUTO_MIN_BPM = 90
export const AUTO_MAX_BPM = 180
export const TAP_RESET_MS = 2000
export const MAX_TAP_HISTORY = 8
export const PLL_MAX_DEVIATION = 0.04

/** Internal fixed-rate low-band flux ring buffer: 8 seconds at 60 Hz = 480 samples. */
const FLUX_SAMPLE_HZ = 60
const FLUX_STEP_MS = 1000 / FLUX_SAMPLE_HZ
const FLUX_BUFFER_SIZE = FLUX_SAMPLE_HZ * 8
/** Minimum filled samples before attempting autocorrelation (~3 s). */
const MIN_AUTO_SAMPLES = FLUX_SAMPLE_HZ * 3
/** Run autocorrelation every 0.5 s of flux data. */
const AUTO_INTERVAL_SAMPLES = FLUX_SAMPLE_HZ / 2

const MIN_LAG = Math.floor((60 * FLUX_SAMPLE_HZ) / AUTO_MAX_BPM) // 20 samples = 180 BPM
const MAX_LAG = Math.ceil((60 * FLUX_SAMPLE_HZ) / AUTO_MIN_BPM) // 40 samples = 90 BPM

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))

function median(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

/**
 * Tempo preference prior centered across club / electronic tempos (118..152 BPM)
 * to resist half-time and double-time octave errors over 90..180 BPM.
 */
export function tempoPrior(bpm: number): number {
  if (bpm >= 118 && bpm <= 152) return 1
  if (bpm < 118) return 0.65 + 0.35 * clamp((bpm - AUTO_MIN_BPM) / (118 - AUTO_MIN_BPM), 0, 1)
  return 0.65 + 0.35 * clamp((AUTO_MAX_BPM - bpm) / (AUTO_MAX_BPM - 152), 0, 1)
}

export class BeatClock {
  private currentMode: BpmMode
  private currentBpm: number
  private currentConfidence = 0
  private isPlaying = false
  private currentStep = 0
  private stepFrac = 0
  private lastMs: number | null = null

  private taps: number[] = []

  /** Fixed-rate 60 Hz ring buffer of low-band spectral flux. */
  private readonly fluxBuffer = new Float32Array(FLUX_BUFFER_SIZE)
  private readonly smoothedFlux = new Float32Array(FLUX_BUFFER_SIZE)
  private readonly corr = new Float32Array(MAX_LAG + 2)
  private fluxCursor = 0
  private fluxCount = 0
  private fluxAccumMs = 0
  private fluxBucketMax = 0
  private samplesSinceAuto = 0

  /** Hysteresis state for large tempo jumps. */
  private candidateBpm: number | null = null
  private candidateHits = 0

  /** Gentle PLL tempo nudge factor clamped within 1 +/- 0.04. */
  private pllFactor = 1

  constructor(options: { bpm?: number; mode?: BpmMode } = {}) {
    this.currentBpm = clamp(options.bpm ?? 120, MIN_BPM, MAX_BPM)
    this.currentMode = options.mode ?? 'tap'
  }

  get mode(): BpmMode {
    return this.currentMode
  }

  get bpm(): number {
    return this.currentBpm
  }

  get confidence(): number {
    return this.currentConfidence
  }

  get playing(): boolean {
    return this.isPlaying
  }

  get step(): number {
    return this.currentStep
  }

  /** Fractional beat phase in `[0, 1)` where `0` is on the beat. */
  get beatPhase(): number {
    return ((this.currentStep % 4) + this.stepFrac) / 4
  }

  /** Fractional bar phase in `[0, 1)` where `0` is bar 1 beat 1. */
  get barPhase(): number {
    return ((this.currentStep % 16) + this.stepFrac) / 16
  }

  /** Current PLL rate multiplier in `[0.96, 1.04]`. */
  get pllRate(): number {
    return this.pllFactor
  }

  setMode(mode: BpmMode): void {
    this.currentMode = mode
    if (mode !== 'auto') {
      this.pllFactor = 1
      this.candidateBpm = null
      this.candidateHits = 0
    }
  }

  setBpm(bpm: number): boolean {
    const next = clamp(Math.round(bpm * 10) / 10, MIN_BPM, MAX_BPM)
    const changed = next !== this.currentBpm
    this.currentBpm = next
    this.pllFactor = 1
    return changed
  }

  start(nowMs: number): StepEvent {
    this.isPlaying = true
    this.currentStep = 0
    this.stepFrac = 0
    this.lastMs = nowMs
    this.pllFactor = 1
    return { step: 0, at: nowMs }
  }

  stop(): void {
    this.isPlaying = false
    this.lastMs = null
    this.pllFactor = 1
  }

  /**
   * Snaps immediately to bar 1, beat 1 (`step = 0`, phase = 0).
   */
  resyncDownbeat(nowMs: number): StepEvent {
    this.currentStep = 0
    this.stepFrac = 0
    this.lastMs = nowMs
    this.pllFactor = 1
    this.isPlaying = true
    return { step: 0, at: nowMs }
  }

  /**
   * Records a manual tap at `nowMs`.
   * Immediately overrides Auto-BPM, aligns beat phase to 0, resets after >2 s pause,
   * uses median over the last 4-8 taps (with smooth 2-3 tap bootstrap), and clamps 60..200 BPM.
   */
  tap(nowMs: number): { bpm: number; bpmChanged: boolean; step: StepEvent } {
    if (this.currentMode === 'auto') {
      this.currentMode = 'tap'
      this.candidateBpm = null
      this.candidateHits = 0
    }
    this.pllFactor = 1

    const previous = this.taps.at(-1)
    if (previous !== undefined && nowMs - previous > TAP_RESET_MS) {
      this.taps = []
    }
    if (previous === undefined || nowMs > previous) {
      this.taps.push(nowMs)
      if (this.taps.length > MAX_TAP_HISTORY) this.taps.shift()
    }

    let bpmChanged = false
    if (this.taps.length >= 2) {
      const intervals: number[] = []
      for (let i = 1; i < this.taps.length; i++) {
        const dt = this.taps[i]! - this.taps[i - 1]!
        if (dt > 0) intervals.push(dt)
      }
      if (intervals.length > 0) {
        // Use median over recent intervals (up to 7 intervals across last 8 taps).
        const medMs = median(intervals)
        const rawBpm = 60000 / medMs
        bpmChanged = this.setBpm(rawBpm)
      }
    }

    // Align beat phase to 0 immediately while keeping step monotonic.
    if (!this.isPlaying) {
      this.isPlaying = true
      this.currentStep = 0
    } else {
      const beatRemainder = this.currentStep % 4
      if (beatRemainder !== 0 || this.stepFrac > 0.25) {
        this.currentStep = this.currentStep - beatRemainder + 4
      }
    }
    this.stepFrac = 0
    this.lastMs = nowMs

    return { bpm: this.currentBpm, bpmChanged, step: { step: this.currentStep, at: nowMs } }
  }

  /**
   * Advances the clock to `nowMs`, feeding low-band spectral flux and kick hits for Auto-BPM & PLL.
   */
  update(nowMs: number, lowFlux = 0, kickHit = false): BeatClockUpdate {
    if (!this.isPlaying) {
      this.isPlaying = true
      this.lastMs = nowMs
      return {
        bpm: this.currentBpm,
        bpmChanged: false,
        confidence: this.currentConfidence,
        steps: [{ step: 0, at: nowMs }],
      }
    }

    const dtMs = this.lastMs === null ? FLUX_STEP_MS : clamp(nowMs - this.lastMs, 0, 250)
    this.lastMs = nowMs

    let bpmChanged = false

    // Always feed the 8-second flux ring buffer so toggling Auto-BPM on locks immediately.
    this.pushFlux(Math.max(0, lowFlux), dtMs)

    if (this.currentMode === 'auto') {
      if (this.samplesSinceAuto >= AUTO_INTERVAL_SAMPLES) {
        this.samplesSinceAuto = 0
        if (this.estimateAutoBpm()) bpmChanged = true
      }
      if (kickHit) this.applyPll()
      // Decay PLL rate gently back toward 1.0 between kicks.
      const decay = Math.exp(-dtMs / 1000 / 2.0)
      this.pllFactor = 1 + (this.pllFactor - 1) * decay
    } else {
      this.pllFactor = 1
    }

    const effectiveBpm = clamp(this.currentBpm * this.pllFactor, MIN_BPM, MAX_BPM)
    const stepMs = 15000 / effectiveBpm
    this.stepFrac += dtMs / stepMs

    const steps: StepEvent[] = []
    while (this.stepFrac >= 1) {
      this.stepFrac -= 1
      this.currentStep += 1
      const at = nowMs - this.stepFrac * stepMs
      steps.push({ step: this.currentStep, at })
    }

    return {
      bpm: this.currentBpm,
      bpmChanged,
      confidence: this.currentConfidence,
      steps,
    }
  }

  resetAutoBuffer(): void {
    this.fluxBuffer.fill(0)
    this.fluxCursor = 0
    this.fluxCount = 0
    this.fluxAccumMs = 0
    this.fluxBucketMax = 0
    this.samplesSinceAuto = 0
    this.currentConfidence = 0
    this.candidateBpm = null
    this.candidateHits = 0
    this.pllFactor = 1
  }

  private pushFlux(lowFlux: number, dtMs: number): void {
    if (lowFlux > this.fluxBucketMax) this.fluxBucketMax = lowFlux
    this.fluxAccumMs += dtMs
    if (this.fluxAccumMs < FLUX_STEP_MS * 0.5) return

    let emitted = 0
    while (this.fluxAccumMs >= FLUX_STEP_MS - 1e-6) {
      this.fluxAccumMs = Math.max(0, this.fluxAccumMs - FLUX_STEP_MS)
      // Place the peak flux in the first slot of this frame and 0 in any skipped catch-up slots.
      this.fluxBuffer[this.fluxCursor] = emitted === 0 ? this.fluxBucketMax : 0
      this.fluxCursor = (this.fluxCursor + 1) % FLUX_BUFFER_SIZE
      if (this.fluxCount < FLUX_BUFFER_SIZE) this.fluxCount += 1
      this.samplesSinceAuto += 1
      emitted += 1
    }
    if (emitted > 0) this.fluxBucketMax = 0
  }

  private applyPll(): void {
    // Signed beat-phase error in [-0.5, 0.5]: > 0 means clock is ahead of kick; < 0 means clock is behind.
    const phase = this.beatPhase
    const error = phase > 0.5 ? phase - 1 : phase
    // Ignore syncopated offbeats far from a quarter-note grid boundary.
    if (Math.abs(error) > 0.35) return

    // Gentle tempo pull clamped strictly within +/- 4%.
    const rateNudge = clamp(-error * 0.12, -PLL_MAX_DEVIATION, PLL_MAX_DEVIATION)
    this.pllFactor = clamp(this.pllFactor + rateNudge, 1 - PLL_MAX_DEVIATION, 1 + PLL_MAX_DEVIATION)

    // Small phase correction without rolling backward below stepFrac = 0.
    const phaseStepDelta = -error * 0.15 * 4
    this.stepFrac = Math.max(0, this.stepFrac + phaseStepDelta)
  }

  private estimateAutoBpm(): boolean {
    const n = this.fluxCount
    if (n < MIN_AUTO_SAMPLES) {
      this.currentConfidence = 0
      return false
    }

    // Unwrap ring buffer chronologically and apply a 5-tap smoothing kernel so parabolic peak finding is sub-sample accurate.
    const oldest = (this.fluxCursor - n + FLUX_BUFFER_SIZE) % FLUX_BUFFER_SIZE
    const at = (i: number): number => this.fluxBuffer[(oldest + i) % FLUX_BUFFER_SIZE]!

    let energy = 0
    for (let i = 0; i < n; i++) {
      const c = at(i)
      const l1 = i > 0 ? at(i - 1) : 0
      const r1 = i + 1 < n ? at(i + 1) : 0
      const l2 = i > 1 ? at(i - 2) : 0
      const r2 = i + 2 < n ? at(i + 2) : 0
      const value = c + 0.5 * (l1 + r1) + 0.25 * (l2 + r2)
      this.smoothedFlux[i] = value
      energy += value * value
    }

    // Silence / flat floor guard.
    if (energy < 0.05) {
      this.currentConfidence = 0
      return false
    }

    // Compute unbiased normalized autocorrelation for lags [MIN_LAG - 1 .. MAX_LAG + 1].
    const lagStart = Math.max(1, MIN_LAG - 1)
    const lagEnd = Math.min(n - 1, MAX_LAG + 1)
    this.corr.fill(0)

    let sumCorr = 0
    let lagCount = 0
    for (let lag = lagStart; lag <= lagEnd; lag++) {
      const overlap = n - lag
      let dot = 0
      let normA = 0
      let normB = 0
      for (let i = 0; i < overlap; i++) {
        const a = this.smoothedFlux[i]!
        const b = this.smoothedFlux[i + lag]!
        dot += a * b
        normA += a * a
        normB += b * b
      }
      const denom = Math.sqrt(normA * normB)
      const r = denom > 1e-9 ? dot / denom : 0
      this.corr[lag] = r
      if (lag >= MIN_LAG && lag <= MAX_LAG) {
        sumCorr += r
        lagCount += 1
      }
    }

    const meanCorr = lagCount > 0 ? sumCorr / lagCount : 0

    let bestLag = MIN_LAG
    let bestScore = -1
    let bestRaw = 0
    for (let lag = MIN_LAG; lag <= MAX_LAG; lag++) {
      const bpmAtLag = (60 * FLUX_SAMPLE_HZ) / lag
      const r = this.corr[lag]!
      const score = r * tempoPrior(bpmAtLag)
      if (score > bestScore) {
        bestScore = score
        bestLag = lag
        bestRaw = r
      }
    }

    // Parabolic sub-sample peak interpolation around bestLag.
    let refinedLag = bestLag
    if (bestLag > lagStart && bestLag < lagEnd) {
      const yPrev = this.corr[bestLag - 1]!
      const yCurr = this.corr[bestLag]!
      const yNext = this.corr[bestLag + 1]!
      const denom = yPrev - 2 * yCurr + yNext
      if (Math.abs(denom) > 1e-9) {
        const offset = clamp((0.5 * (yPrev - yNext)) / denom, -0.5, 0.5)
        refinedLag = bestLag + offset
      }
    }

    const estimatedBpm = clamp(Math.round(((60 * FLUX_SAMPLE_HZ) / refinedLag) * 10) / 10, AUTO_MIN_BPM, AUTO_MAX_BPM)
    const confidence = clamp((bestRaw - meanCorr) / Math.max(0.08, 1 - meanCorr), 0, 1)
    this.currentConfidence = confidence

    // Confidence hysteresis: resist noise, breakdowns, and single-frame glitch jumps.
    if (confidence < 0.35) {
      this.candidateHits = 0
      return false
    }

    if (Math.abs(estimatedBpm - this.currentBpm) <= 2.5) {
      this.candidateBpm = null
      this.candidateHits = 0
      const blended = Math.round((this.currentBpm + (estimatedBpm - this.currentBpm) * 0.3) * 10) / 10
      if (blended !== this.currentBpm) {
        this.currentBpm = clamp(blended, AUTO_MIN_BPM, AUTO_MAX_BPM)
        return true
      }
      return false
    }

    // Larger tempo change: require higher confidence + 2 consecutive consistent estimates.
    if (confidence < 0.45) return false
    if (this.candidateBpm !== null && Math.abs(estimatedBpm - this.candidateBpm) <= 2.5) {
      this.candidateHits += 1
      this.candidateBpm = (this.candidateBpm + estimatedBpm) / 2
    } else {
      this.candidateBpm = estimatedBpm
      this.candidateHits = 1
    }

    if (this.candidateHits >= 2) {
      const target = clamp(Math.round(this.candidateBpm * 10) / 10, AUTO_MIN_BPM, AUTO_MAX_BPM)
      this.candidateBpm = null
      this.candidateHits = 0
      if (target !== this.currentBpm) {
        this.currentBpm = target
        return true
      }
    }

    return false
  }
}
