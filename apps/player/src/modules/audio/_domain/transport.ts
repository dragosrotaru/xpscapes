/**
 * Pure transport timeline math and state transitions shared by the audio clock,
 * studio transport bar, and visual driver.
 *
 * One bar holds 4 beats of 4 sixteenth-note steps (16 steps per bar), matching
 * `clock.worklet.js`, `timerClock`, and `@xpscapes/scape-core` (`STEPS = 16`).
 */

export const STEPS_PER_BEAT = 4
export const BEATS_PER_BAR = 4
export const STEPS_PER_BAR = STEPS_PER_BEAT * BEATS_PER_BAR
export const OPEN_WINDOW_MIN_BARS = 32
export const OPEN_WINDOW_HEADROOM_BARS = 16

export type BarBeat = {
  /** 1-based bar number for display (`1, 2, 3, ...`). */
  readonly bar: number
  /** 1-based beat within the bar (`1..4`). */
  readonly beat: number
  /** 0-based sixteenth-note step within the current beat (`0..3`). */
  readonly stepInBeat: number
  /** Exact fractional bars elapsed from step 0 (`step / 16`), for Lisp `bars`. */
  readonly bars: number
}

export type StepSignals = {
  /** 0-based step within the current bar (`0..15`). */
  readonly step: number
  /** Exact fractional bars elapsed (`step / 16`). */
  readonly bars: number
  /** Fractional progress through the current bar (`0..15/16`). */
  readonly bar: number
  /** Fractional progress through the current beat (`0, 0.25, 0.5, 0.75`). */
  readonly beat: number
}

export type TransportStatus = 'stopped' | 'playing' | 'paused'

export type TransportState = {
  readonly status: TransportStatus
  readonly step: number
}

export type ScrubberRange = {
  readonly min: number
  readonly max: number
  readonly value: number
  readonly bounded: boolean
}

/** Total 16th-note steps for a song length in bars, or `undefined` when open-ended. */
export function totalStepsForBars(totalBars?: number): number | undefined {
  if (totalBars === undefined || !Number.isFinite(totalBars) || totalBars <= 0) return undefined
  const steps = Math.floor(totalBars * STEPS_PER_BAR)
  return steps > 0 ? steps : undefined
}

/**
 * Clamps a target step into a valid non-negative integer step index.
 * When `totalBars` is a positive finite song length, clamps to `0 .. totalSteps - 1`.
 * Never returns `NaN`, `Infinity`, `-0`, or a negative number.
 */
export function clampStep(step: number, totalBars?: number): number {
  const totalSteps = totalStepsForBars(totalBars)
  if (!Number.isFinite(step)) {
    return step === Infinity && totalSteps !== undefined ? totalSteps - 1 : 0
  }
  const whole = Math.floor(step)
  if (whole <= 0) return 0
  if (totalSteps !== undefined) return Math.min(whole, totalSteps - 1)
  return whole
}

/** Converts a 16th-note step position into 1-based bar/beat readout plus exact fractional `bars`. */
export function stepToBarBeat(step: number): BarBeat {
  const safe = Number.isFinite(step) && step > 0 ? step : 0
  const whole = Math.floor(safe)
  const bar = Math.floor(whole / STEPS_PER_BAR) + 1
  const stepInBar = whole % STEPS_PER_BAR
  const beat = Math.floor(stepInBar / STEPS_PER_BEAT) + 1
  const stepInBeat = stepInBar % STEPS_PER_BEAT
  return {
    bar,
    beat,
    stepInBeat,
    bars: safe / STEPS_PER_BAR,
  }
}

/** Computes the exact Lisp clock signals (`step`, `bars`, `bar`, `beat`) at a given step position. */
export function stepSignals(step: number): StepSignals {
  const safe = clampStep(step)
  const index = safe % STEPS_PER_BAR
  return {
    step: index,
    bars: safe / STEPS_PER_BAR,
    bar: index / STEPS_PER_BAR,
    beat: (index % STEPS_PER_BEAT) / STEPS_PER_BEAT,
  }
}

/** Formats a step position as `001.1` (open-ended) or `005.3 / 032` (with song length in bars). */
export function formatBarBeat(step: number, totalBars?: number): string {
  const { bar, beat } = stepToBarBeat(step)
  const total =
    totalBars !== undefined && Number.isFinite(totalBars) && totalBars > 0 ? Math.ceil(totalBars) : undefined
  const width = Math.max(3, total !== undefined ? String(total).length : 3)
  const base = `${String(bar).padStart(width, '0')}.${beat}`
  return total !== undefined ? `${base} / ${String(total).padStart(width, '0')}` : base
}

/**
 * Computes `<input type="range">` bounds and thumb value for the transport scrubber.
 * - Bounded song: `0 .. totalSteps - 1` (wrapping playback display modulo `totalSteps` to match `songNumbers`).
 * - Open-ended timeline: rolling window starting at `32` bars and expanding in `16`-bar increments with headroom.
 */
export function scrubberRange(step: number, totalBars?: number): ScrubberRange {
  const safe = clampStep(step)
  const totalSteps = totalStepsForBars(totalBars)
  if (totalSteps !== undefined) {
    return {
      min: 0,
      max: totalSteps - 1,
      value: safe % totalSteps,
      bounded: true,
    }
  }
  const currentBar = Math.floor(safe / STEPS_PER_BAR)
  const windowBars = Math.max(OPEN_WINDOW_MIN_BARS, Math.ceil((currentBar + OPEN_WINDOW_HEADROOM_BARS + 1) / 16) * 16)
  return {
    min: 0,
    max: windowBars * STEPS_PER_BAR - 1,
    value: safe,
    bounded: false,
  }
}

export function initialTransportState(): TransportState {
  return { status: 'stopped', step: 0 }
}

export function transportPlay(state: TransportState): TransportState {
  return { status: 'playing', step: clampStep(state.step) }
}

export function transportPause(state: TransportState): TransportState {
  if (state.status !== 'playing') return state
  return { status: 'paused', step: clampStep(state.step) }
}

export function transportStop(): TransportState {
  return { status: 'stopped', step: 0 }
}

export function transportSeek(state: TransportState, targetStep: number, totalBars?: number): TransportState {
  const step = clampStep(targetStep, totalBars)
  if (state.status === 'playing') return { status: 'playing', step }
  if (state.status === 'paused') return { status: 'paused', step }
  return { status: step > 0 ? 'paused' : 'stopped', step }
}

export function transportTick(state: TransportState, step: number): TransportState {
  if (state.status !== 'playing') return state
  return { status: 'playing', step: clampStep(step) }
}

export function transportNudgeBars(state: TransportState, deltaBars: number, totalBars?: number): TransportState {
  const safeDelta = Number.isFinite(deltaBars) ? deltaBars : 0
  const totalSteps = totalStepsForBars(totalBars)
  const baseStep =
    totalSteps !== undefined && state.step >= totalSteps ? state.step % totalSteps : clampStep(state.step)
  return transportSeek(state, baseStep + safeDelta * STEPS_PER_BAR, totalBars)
}
