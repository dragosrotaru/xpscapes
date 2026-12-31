import type { CapabilityContract } from '../../scape-core/src/modules/scape/_domain/capability-abi.ts'
import {
  toCapabilityContract,
  type MidiChannelState,
  type SignalCell,
  type SignalContext,
  type SignalOperatorDef,
} from './types.ts'

const TAU = Math.PI * 2

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value
}

function fract(value: number): number {
  return value - Math.floor(value)
}

function safeDt(ctx: SignalContext): number {
  return Number.isFinite(ctx.dt) && ctx.dt > 0 ? ctx.dt : 0
}

function toBool(value: boolean | number | undefined, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value > 0.5
  return fallback
}

/**
 * Tracks a continuous beat counter synced to `ctx.beatPhase` / `ctx.barPhase` / `ctx.bpm` + `ctx.dt`.
 * Handles both explicit phase-stepping tests and real-time `dt` advancement with zero allocations.
 */
class BeatClockTracker {
  private initialized = false
  private beatPos = 0
  private lastBeatPhase = 0
  private lastBarPhase = 0

  step(ctx: SignalContext): number {
    const bp = Number.isFinite(ctx.beatPhase) ? fract(ctx.beatPhase) : 0
    const barP = Number.isFinite(ctx.barPhase) ? fract(ctx.barPhase) : 0
    const bpm = Number.isFinite(ctx.bpm) && ctx.bpm > 0 ? ctx.bpm : 120
    const dt = safeDt(ctx)

    if (!this.initialized) {
      const barMatchesBeat = Math.abs(fract(barP * 4) - bp) < 1e-3 || (barP > 0 && bp === 0)
      this.beatPos = barMatchesBeat ? barP * 4 : bp
      this.lastBeatPhase = bp
      this.lastBarPhase = barP
      this.initialized = true
      return this.beatPos
    }

    if (!ctx.playing) {
      this.lastBeatPhase = bp
      this.lastBarPhase = barP
      return this.beatPos
    }

    const dBeatRaw = bp - this.lastBeatPhase
    const dBarRaw = barP - this.lastBarPhase

    if (Math.abs(dBarRaw) > 1e-9 && Math.abs(fract(barP * 4) - bp) < 1e-3) {
      const dBar = dBarRaw < -0.5 ? dBarRaw + 1 : dBarRaw
      this.beatPos += dBar * 4
    } else if (Math.abs(dBeatRaw) > 1e-9) {
      const dBeat = dBeatRaw < -0.5 ? dBeatRaw + 1 : dBeatRaw
      this.beatPos += dBeat
    } else if (dt > 0) {
      this.beatPos += (bpm / 60) * dt
    }

    this.lastBeatPhase = bp
    this.lastBarPhase = barP
    return this.beatPos
  }

  reset(): void {
    this.initialized = false
    this.beatPos = 0
    this.lastBeatPhase = 0
    this.lastBarPhase = 0
  }
}

// ---------------------------------------------------------------- 1. sig/smooth

export type SmoothParams = {
  attack?: number
  release?: number
  initial?: number
}

export const smoothOp: SignalOperatorDef<SmoothParams> = {
  meta: {
    id: 'sig/smooth',
    capabilityId: 'sig/smooth@1',
    domain: 'sig',
    name: 'smooth',
    major: 1,
    inputs: [
      { key: 'attack', kind: 'number', default: 0.02, min: 0, max: 30, step: 0.001, unit: 's' },
      { key: 'release', kind: 'number', default: 0.15, min: 0, max: 30, step: 0.001, unit: 's' },
    ],
    units: 'scalar',
    rate: 'frame',
    bounds: [-1e6, 1e6],
    description: 'Exponential attack/release smoother (1-pole low-pass with independent rise and fall time constants).',
  },
  create(params = {}): SignalCell {
    const attack = Math.max(0, params.attack ?? 0.02)
    const release = Math.max(0, params.release ?? 0.15)
    const initial = Number.isFinite(params.initial) ? params.initial! : 0
    let state = initial

    return {
      id: 'sig/smooth',
      step(input: number, ctx: SignalContext): number {
        const target = Number.isFinite(input) ? input : state
        const dt = safeDt(ctx)
        const tau = target > state ? attack : release
        if (tau <= 0) {
          state = target
        } else if (dt > 0) {
          const alpha = 1 - Math.exp(-dt / tau)
          state += (target - state) * alpha
        }
        return state
      },
      reset(): void {
        state = initial
      },
    }
  },
}

// ---------------------------------------------------------------- 2. sig/slew

export type SlewParams = {
  rise?: number
  fall?: number
  initial?: number
}

export const slewOp: SignalOperatorDef<SlewParams> = {
  meta: {
    id: 'sig/slew',
    capabilityId: 'sig/slew@1',
    domain: 'sig',
    name: 'slew',
    major: 1,
    inputs: [
      { key: 'rise', kind: 'number', default: 4, min: 0, max: 10000, step: 0.01, unit: 'scalar' },
      { key: 'fall', kind: 'number', default: 4, min: 0, max: 10000, step: 0.01, unit: 'scalar' },
    ],
    units: 'scalar',
    rate: 'frame',
    bounds: [-1e6, 1e6],
    description: 'Linear rise/fall rate limiter constraining maximum signal slope in units per second.',
  },
  create(params = {}): SignalCell {
    const rise = Math.max(0, params.rise ?? 4)
    const fall = Math.max(0, params.fall ?? 4)
    const initial = Number.isFinite(params.initial) ? params.initial! : 0
    let state = initial

    return {
      id: 'sig/slew',
      step(input: number, ctx: SignalContext): number {
        const target = Number.isFinite(input) ? input : state
        const dt = safeDt(ctx)
        const delta = target - state
        if (delta > 0) {
          state += Math.min(delta, rise * dt)
        } else if (delta < 0) {
          state -= Math.min(-delta, fall * dt)
        }
        return state
      },
      reset(): void {
        state = initial
      },
    }
  },
}

// ---------------------------------------------------------------- 3. sig/env-follow

export type EnvFollowParams = {
  attack?: number
  release?: number
  gain?: number
}

export const envFollowOp: SignalOperatorDef<EnvFollowParams> = {
  meta: {
    id: 'sig/env-follow',
    capabilityId: 'sig/env-follow@1',
    domain: 'sig',
    name: 'env-follow',
    major: 1,
    inputs: [
      { key: 'attack', kind: 'number', default: 0.005, min: 0, max: 10, step: 0.001, unit: 's' },
      { key: 'release', kind: 'number', default: 0.12, min: 0, max: 10, step: 0.001, unit: 's' },
      { key: 'gain', kind: 'number', default: 1, min: 0, max: 32, step: 0.01, unit: 'scalar' },
    ],
    units: '0..1',
    rate: 'frame',
    bounds: [0, 32],
    description: 'Full-wave rectified envelope follower with attack, release, and gain.',
  },
  create(params = {}): SignalCell {
    const attack = Math.max(0, params.attack ?? 0.005)
    const release = Math.max(0, params.release ?? 0.12)
    const gain = Math.max(0, params.gain ?? 1)
    let env = 0

    return {
      id: 'sig/env-follow',
      step(input: number, ctx: SignalContext): number {
        const rect = (Number.isFinite(input) ? Math.abs(input) : 0) * gain
        const dt = safeDt(ctx)
        const tau = rect > env ? attack : release
        if (tau <= 0) {
          env = rect
        } else if (dt > 0) {
          env += (rect - env) * (1 - Math.exp(-dt / tau))
        }
        return env
      },
      reset(): void {
        env = 0
      },
    }
  },
}

// ---------------------------------------------------------------- 4. sig/onset

export type OnsetParams = {
  threshold?: number
  hold?: number
  cooldown?: number
  decay?: number
}

export const onsetOp: SignalOperatorDef<OnsetParams> = {
  meta: {
    id: 'sig/onset',
    capabilityId: 'sig/onset@1',
    domain: 'sig',
    name: 'onset',
    major: 1,
    inputs: [
      { key: 'threshold', kind: 'number', default: 0.35, min: 0, max: 10, step: 0.01, unit: '0..1' },
      { key: 'hold', kind: 'number', default: 0.04, min: 0, max: 5, step: 0.005, unit: 's' },
      { key: 'cooldown', kind: 'number', default: 0.18, min: 0, max: 5, step: 0.005, unit: 's' },
      { key: 'decay', kind: 'number', default: 0.25, min: 0.001, max: 10, step: 0.01, unit: 's' },
    ],
    units: '0..1',
    rate: 'frame',
    bounds: [0, 1],
    description: 'Adaptive peak/kick transient trigger with threshold, hold duration, and refractory cooldown.',
  },
  create(params = {}): SignalCell {
    const threshold = Math.max(0, params.threshold ?? 0.35)
    const hold = Math.max(0, params.hold ?? 0.04)
    const cooldown = Math.max(0, params.cooldown ?? 0.18)
    const decay = Math.max(1e-3, params.decay ?? 0.25)

    let baseline = 0
    let holdRemaining = 0
    let cooldownRemaining = 0

    return {
      id: 'sig/onset',
      step(input: number, ctx: SignalContext): number {
        const energy = Number.isFinite(input) ? Math.abs(input) : 0
        const dt = safeDt(ctx)

        holdRemaining = Math.max(0, holdRemaining - dt)
        cooldownRemaining = Math.max(0, cooldownRemaining - dt)

        let triggered = false
        const flux = energy - baseline
        if (cooldownRemaining <= 0 && energy >= threshold && flux >= threshold) {
          triggered = true
          holdRemaining = hold
          cooldownRemaining = Math.max(cooldown, hold)
        }

        // Adapt baseline toward energy so sustained tones settle and drops decay cleanly.
        if (dt > 0) {
          const tau = energy > baseline ? decay * 0.5 : decay
          baseline += (energy - baseline) * (1 - Math.exp(-dt / Math.max(tau, 1e-4)))
        } else if (triggered) {
          baseline = energy
        }

        return triggered || holdRemaining > 0 ? 1 : 0
      },
      reset(): void {
        baseline = 0
        holdRemaining = 0
        cooldownRemaining = 0
      },
    }
  },
}

// ---------------------------------------------------------------- 5. sig/range

export type RangeParams = {
  inMin?: number
  inMax?: number
  outMin?: number
  outMax?: number
  clamp?: boolean | number
}

export const rangeOp: SignalOperatorDef<RangeParams> = {
  meta: {
    id: 'sig/range',
    capabilityId: 'sig/range@1',
    domain: 'sig',
    name: 'range',
    major: 1,
    inputs: [
      { key: 'in-min', kind: 'number', default: 0, unit: 'scalar' },
      { key: 'in-max', kind: 'number', default: 1, unit: 'scalar' },
      { key: 'out-min', kind: 'number', default: 0, unit: 'scalar' },
      { key: 'out-max', kind: 'number', default: 1, unit: 'scalar' },
      { key: 'clamp', kind: 'number', default: 1, min: 0, max: 1, step: 1, unit: '0..1' },
    ],
    units: 'scalar',
    rate: 'frame',
    bounds: [-1e6, 1e6],
    description: 'Linearly remaps input from [inMin, inMax] to [outMin, outMax] with optional clamping.',
  },
  create(params = {}): SignalCell {
    const inMin = params.inMin ?? 0
    const inMax = params.inMax ?? 1
    const outMin = params.outMin ?? 0
    const outMax = params.outMax ?? 1
    const shouldClamp = toBool(params.clamp, true)
    const span = inMax - inMin
    const outSpan = outMax - outMin

    return {
      id: 'sig/range',
      step(input: number): number {
        const x = Number.isFinite(input) ? input : inMin
        let t = span === 0 ? (x >= inMin ? 1 : 0) : (x - inMin) / span
        if (shouldClamp) t = clamp(t, 0, 1)
        return outMin + outSpan * t
      },
      reset(): void {},
    }
  },
}

// ---------------------------------------------------------------- 6. sig/curve

export type CurveParams = {
  exp?: number
  bias?: number
  invert?: boolean | number
  smoothstep?: boolean | number
}

export const curveOp: SignalOperatorDef<CurveParams> = {
  meta: {
    id: 'sig/curve',
    capabilityId: 'sig/curve@1',
    domain: 'sig',
    name: 'curve',
    major: 1,
    inputs: [
      { key: 'exp', kind: 'number', default: 1, min: 0.01, max: 16, step: 0.01, unit: 'scalar' },
      { key: 'bias', kind: 'number', default: 0.5, min: 0.001, max: 0.999, step: 0.005, unit: '0..1' },
      { key: 'invert', kind: 'number', default: 0, min: 0, max: 1, step: 1, unit: '0..1' },
      { key: 'smoothstep', kind: 'number', default: 0, min: 0, max: 1, step: 1, unit: '0..1' },
    ],
    units: '0..1',
    rate: 'frame',
    bounds: [0, 1],
    description: 'Shapes a 0..1 signal with exponential power, Schlick bias, optional inversion, and smoothstep.',
  },
  create(params = {}): SignalCell {
    const exp = clamp(params.exp ?? 1, 0.01, 16)
    const bias = clamp(params.bias ?? 0.5, 0.001, 0.999)
    const invert = toBool(params.invert, false)
    const useSmoothstep = toBool(params.smoothstep, false)
    const biasK = 1 / bias - 2

    return {
      id: 'sig/curve',
      step(input: number): number {
        let x = Number.isFinite(input) ? clamp(input, 0, 1) : 0
        if (invert) x = 1 - x
        if (useSmoothstep) x = x * x * (3 - 2 * x)
        if (exp !== 1) x = Math.pow(x, exp)
        if (biasK !== 0) {
          x = x / (biasK * (1 - x) + 1)
        }
        return clamp(x, 0, 1)
      },
      reset(): void {},
    }
  },
}

// ---------------------------------------------------------------- 7. sig/gate

export type GateParams = {
  open?: number
  close?: number
  high?: number
  low?: number
}

export const gateOp: SignalOperatorDef<GateParams> = {
  meta: {
    id: 'sig/gate',
    capabilityId: 'sig/gate@1',
    domain: 'sig',
    name: 'gate',
    major: 1,
    inputs: [
      { key: 'open', kind: 'number', default: 0.5, unit: 'scalar' },
      { key: 'close', kind: 'number', default: 0.3, unit: 'scalar' },
      { key: 'high', kind: 'number', default: 1, unit: 'scalar' },
      { key: 'low', kind: 'number', default: 0, unit: 'scalar' },
    ],
    units: 'scalar',
    rate: 'frame',
    bounds: [-1e6, 1e6],
    description: 'Schmitt-trigger threshold gate with independent open and close hysteresis thresholds.',
  },
  create(params = {}): SignalCell {
    const rawOpen = params.open ?? 0.5
    const rawClose = params.close ?? Math.min(rawOpen, 0.3)
    const openThreshold = Math.max(rawOpen, rawClose)
    const closeThreshold = Math.min(rawOpen, rawClose)
    const high = params.high ?? 1
    const low = params.low ?? 0
    let isOpen = false

    return {
      id: 'sig/gate',
      step(input: number): number {
        const x = Number.isFinite(input) ? input : 0
        if (!isOpen && x >= openThreshold) {
          isOpen = true
        } else if (isOpen && x <= closeThreshold) {
          isOpen = false
        }
        return isOpen ? high : low
      },
      reset(): void {
        isOpen = false
      },
    }
  },
}

// ---------------------------------------------------------------- 8. sig/clamp

export type ClampParams = {
  min?: number
  max?: number
  soft?: number
}

export const clampOp: SignalOperatorDef<ClampParams> = {
  meta: {
    id: 'sig/clamp',
    capabilityId: 'sig/clamp@1',
    domain: 'sig',
    name: 'clamp',
    major: 1,
    inputs: [
      { key: 'min', kind: 'number', default: 0, unit: 'scalar' },
      { key: 'max', kind: 'number', default: 1, unit: 'scalar' },
      { key: 'soft', kind: 'number', default: 0, min: 0, max: 1, step: 0.01, unit: '0..1' },
    ],
    units: 'scalar',
    rate: 'frame',
    bounds: [-1e6, 1e6],
    description: 'Hard or soft-knee (tanh) range limiter confining output within [min, max].',
  },
  create(params = {}): SignalCell {
    const rawMin = params.min ?? 0
    const rawMax = params.max ?? 1
    const lo = Math.min(rawMin, rawMax)
    const hi = Math.max(rawMin, rawMax)
    const soft = clamp(params.soft ?? 0, 0, 1)
    const mid = (lo + hi) * 0.5
    const half = (hi - lo) * 0.5
    const knee = 1 - soft

    return {
      id: 'sig/clamp',
      step(input: number): number {
        const x = Number.isFinite(input) ? input : mid
        if (soft <= 0 || half <= 0) return clamp(x, lo, hi)
        const u = (x - mid) / half
        const absU = Math.abs(u)
        if (absU <= knee) return x
        const headroom = Math.max(1 - knee, 1e-6)
        const shaped = Math.sign(u) * (knee + headroom * Math.tanh((absU - knee) / headroom))
        return mid + shaped * half
      },
      reset(): void {},
    }
  },
}

// ---------------------------------------------------------------- 9. sig/lfo

export type LfoShape = 'sine' | 'tri' | 'saw' | 'square' | 'step'

export type LfoParams = {
  shape?: LfoShape
  rate?: number
  sync?: boolean | number
  phase?: number
  depth?: number
  offset?: number
}

function evalLfoShape(shape: LfoShape, cyclePos: number): number {
  const p = fract(cyclePos)
  switch (shape) {
    case 'sine':
      return Math.sin(p * TAU)
    case 'tri':
      if (p < 0.25) return p * 4
      if (p < 0.75) return 2 - p * 4
      return p * 4 - 4
    case 'saw':
      return p * 2 - 1
    case 'square':
      return p < 0.5 ? 1 : -1
    case 'step': {
      const idx = Math.floor(cyclePos)
      const h = fract(Math.sin(idx * 12.9898 + 78.233) * 43758.5453123)
      return h * 2 - 1
    }
  }
}

export const lfoOp: SignalOperatorDef<LfoParams> = {
  meta: {
    id: 'sig/lfo',
    capabilityId: 'sig/lfo@1',
    domain: 'sig',
    name: 'lfo',
    major: 1,
    inputs: [
      {
        key: 'shape',
        kind: 'symbol',
        default: 'sine',
        enum: ['sine', 'tri', 'saw', 'square', 'step'],
      },
      { key: 'rate', kind: 'number', default: 1, min: 0, max: 64, step: 0.01, unit: 'Hz' },
      { key: 'sync', kind: 'number', default: 1, min: 0, max: 1, step: 1, unit: '0..1' },
      { key: 'phase', kind: 'number', default: 0, min: -1, max: 1, step: 0.01, unit: '0..1' },
      { key: 'depth', kind: 'number', default: 0.5, min: 0, max: 10, step: 0.01, unit: 'scalar' },
      { key: 'offset', kind: 'number', default: 0.5, min: -10, max: 10, step: 0.01, unit: 'scalar' },
    ],
    units: 'scalar',
    rate: 'frame',
    bounds: [-20, 20],
    description: 'Tempo-synced or free-running low-frequency oscillator (sine, tri, saw, square, step).',
  },
  create(params = {}): SignalCell {
    const shape: LfoShape = params.shape ?? 'sine'
    const rate = Math.max(0, params.rate ?? 1)
    const sync = toBool(params.sync, true)
    const phaseOffset = params.phase ?? 0
    const depth = params.depth ?? 0.5
    const offset = params.offset ?? 0.5

    const clock = new BeatClockTracker()
    let freePhase = 0

    return {
      id: 'sig/lfo',
      step(_input: number, ctx: SignalContext): number {
        let cyclePos: number
        if (sync) {
          const beats = clock.step(ctx)
          cyclePos = beats * rate + phaseOffset
        } else {
          freePhase += safeDt(ctx) * rate
          cyclePos = freePhase + phaseOffset
        }
        return offset + depth * evalLfoShape(shape, cyclePos)
      },
      reset(): void {
        clock.reset()
        freePhase = 0
      },
    }
  },
}

// ---------------------------------------------------------------- 10. sig/clock-div

export type ClockDivParams = {
  div?: number
  width?: number
  swing?: number
}

export const clockDivOp: SignalOperatorDef<ClockDivParams> = {
  meta: {
    id: 'sig/clock-div',
    capabilityId: 'sig/clock-div@1',
    domain: 'sig',
    name: 'clock-div',
    major: 1,
    inputs: [
      { key: 'div', kind: 'number', default: 1, min: 0.0625, max: 64, step: 0.0625, unit: 'scalar' },
      { key: 'width', kind: 'number', default: 0.25, min: 0.01, max: 0.99, step: 0.01, unit: '0..1' },
      { key: 'swing', kind: 'number', default: 0, min: 0, max: 0.5, step: 0.01, unit: '0..1' },
    ],
    units: '0..1',
    rate: 'control',
    bounds: [0, 1],
    description: 'Deterministic beat/bar clock divider and pulse generator with pulse width and swing.',
  },
  create(params = {}): SignalCell {
    const div = Math.max(0.0625, params.div ?? 1)
    const width = clamp(params.width ?? 0.25, 0.01, 0.99)
    const swing = clamp(params.swing ?? 0, 0, 0.5)
    const clock = new BeatClockTracker()

    return {
      id: 'sig/clock-div',
      step(_input: number, ctx: SignalContext): number {
        const beats = clock.step(ctx)
        if (!ctx.playing) return 0
        const divided = beats / div
        const stepIdx = Math.floor(divided)
        const local = divided - stepIdx
        const start = ((stepIdx % 2) + 2) % 2 === 1 ? swing : 0
        const end = start + width
        if (end <= 1) {
          return local >= start && local < end ? 1 : 0
        }
        return local >= start || local < end - 1 ? 1 : 0
      },
      reset(): void {
        clock.reset()
      },
    }
  },
}

// ---------------------------------------------------------------- 11. sig/sample-hold

export type SampleHoldParams = {
  threshold?: number
  trigger?: string
  initial?: number
}

export const sampleHoldOp: SignalOperatorDef<SampleHoldParams> = {
  meta: {
    id: 'sig/sample-hold',
    capabilityId: 'sig/sample-hold@1',
    domain: 'sig',
    name: 'sample-hold',
    major: 1,
    inputs: [
      { key: 'threshold', kind: 'number', default: 0.5, unit: 'scalar' },
      { key: 'trigger', kind: 'symbol', default: '' },
    ],
    units: 'scalar',
    rate: 'frame',
    bounds: [-1e6, 1e6],
    description: 'Latches and holds the current input value on each rising trigger edge crossing threshold.',
  },
  create(params = {}): SignalCell {
    const threshold = params.threshold ?? 0.5
    const triggerKey = params.trigger && params.trigger.length > 0 ? params.trigger : undefined
    const initial = Number.isFinite(params.initial) ? params.initial! : 0
    let held = initial
    let wasHigh = false

    return {
      id: 'sig/sample-hold',
      step(input: number, ctx: SignalContext): number {
        const trigRaw = ctx.trigger ?? (triggerKey !== undefined ? ctx.channels?.[triggerKey] : undefined) ?? 0
        const trig = Number.isFinite(trigRaw) ? trigRaw : 0
        const isHigh = trig >= threshold
        if (isHigh && !wasHigh && Number.isFinite(input)) {
          held = input
        }
        wasHigh = isHigh
        return held
      },
      reset(): void {
        held = initial
        wasHigh = false
      },
    }
  },
}

// ---------------------------------------------------------------- 12. sig/mix

export type MixParams = {
  channels?: readonly string[]
  weights?: readonly number[]
  mix?: number
  secondary?: string
  normalize?: boolean | number
}

export const mixOp: SignalOperatorDef<MixParams> = {
  meta: {
    id: 'sig/mix',
    capabilityId: 'sig/mix@1',
    domain: 'sig',
    name: 'mix',
    major: 1,
    inputs: [
      { key: 'mix', kind: 'number', default: 0.5, min: 0, max: 1, step: 0.01, unit: '0..1' },
      { key: 'normalize', kind: 'number', default: 0, min: 0, max: 1, step: 1, unit: '0..1' },
    ],
    units: 'scalar',
    rate: 'frame',
    bounds: [-1e6, 1e6],
    description: 'Weighted sum or crossfade across multiple signal channels.',
  },
  create(params = {}): SignalCell {
    const channelNames = params.channels ? [...params.channels] : []
    const secondary = params.secondary && params.secondary.length > 0 ? params.secondary : undefined
    const mixAmount = clamp(params.mix ?? 0.5, 0, 1)
    const normalize = toBool(params.normalize, false)

    // Precompute channel weights once at construction so step() allocates nothing.
    const count = channelNames.length
    const resolvedWeights = new Float64Array(count)
    let weightSum = 0
    for (let i = 0; i < count; i++) {
      let w: number
      if (params.weights && params.weights[i] !== undefined) {
        w = params.weights[i]!
      } else if (count === 2) {
        w = i === 0 ? 1 - mixAmount : mixAmount
      } else {
        w = 1 / count
      }
      resolvedWeights[i] = w
      weightSum += Math.abs(w)
    }
    const invWeightSum = normalize && weightSum > 0 ? 1 / weightSum : 1
    const singleWeight = params.weights?.[0] ?? 1

    return {
      id: 'sig/mix',
      step(input: number, ctx: SignalContext): number {
        const primary = Number.isFinite(input) ? input : 0
        if (count > 0) {
          let sum = 0
          const ch = ctx.channels
          for (let i = 0; i < count; i++) {
            const name = channelNames[i]!
            const raw = ch !== undefined && Object.hasOwn(ch, name) ? ch[name]! : i === 0 ? primary : 0
            if (Number.isFinite(raw)) sum += raw * resolvedWeights[i]!
          }
          return sum * invWeightSum
        }
        if (secondary !== undefined) {
          const rawB = ctx.channels?.[secondary] ?? 0
          const b = Number.isFinite(rawB) ? rawB : 0
          return primary * (1 - mixAmount) + b * mixAmount
        }
        return primary * singleWeight
      },
      reset(): void {},
    }
  },
}

// ---------------------------------------------------------------- 13. sig/band

export type BandParams = {
  minHz?: number
  maxHz?: number
  gain?: number
}

export const bandOp: SignalOperatorDef<BandParams> = {
  meta: {
    id: 'sig/band',
    capabilityId: 'sig/band@1',
    domain: 'sig',
    name: 'band',
    major: 1,
    inputs: [
      { key: 'min-hz', kind: 'number', default: 20, min: 0, max: 24000, step: 1, unit: 'Hz' },
      { key: 'max-hz', kind: 'number', default: 250, min: 1, max: 24000, step: 1, unit: 'Hz' },
      { key: 'gain', kind: 'number', default: 1, min: 0, max: 64, step: 0.05, unit: 'scalar' },
    ],
    units: '0..1',
    rate: 'frame',
    bounds: [0, 64],
    description: 'Extracts RMS spectral energy across an arbitrary Hz band [minHz, maxHz] from FFT bins.',
  },
  create(params = {}): SignalCell {
    const rawMin = Math.max(0, params.minHz ?? 20)
    const rawMax = Math.max(1, params.maxHz ?? 250)
    const loHz = Math.min(rawMin, rawMax)
    const hiHz = Math.max(rawMin, rawMax)
    const gain = Math.max(0, params.gain ?? 1)

    return {
      id: 'sig/band',
      step(_input: number, ctx: SignalContext): number {
        const audio = ctx.audio
        const spectrum = audio?.spectrum
        if (!spectrum || spectrum.length === 0) return 0
        const sampleRate = audio.sampleRate && audio.sampleRate > 0 ? audio.sampleRate : 48000
        const binCount = spectrum.length
        const fftSize = audio.fftSize && audio.fftSize > 0 ? audio.fftSize : binCount * 2
        const hzPerBin = sampleRate / fftSize
        if (hzPerBin <= 0) return 0

        const startBin = clamp(Math.floor(loHz / hzPerBin), 0, binCount - 1)
        const endBin = clamp(Math.max(startBin, Math.ceil(hiHz / hzPerBin) - 1), startBin, binCount - 1)
        const isByte = spectrum instanceof Uint8Array
        const scale = isByte ? 1 / 255 : 1

        let sumSq = 0
        const bins = endBin - startBin + 1
        for (let i = startBin; i <= endBin; i++) {
          const v = (spectrum[i] ?? 0) * scale
          if (Number.isFinite(v)) sumSq += v * v
        }
        return Math.sqrt(sumSq / bins) * gain
      },
      reset(): void {},
    }
  },
}

// ---------------------------------------------------------------- 14. sig/midi

export type MidiKind = 'note' | 'vel' | 'cc' | 'bend' | 'gate'

export type MidiParams = {
  kind?: MidiKind
  channel?: number
  cc?: number
  min?: number
  max?: number
}

function resolveMidiChannel(ctx: SignalContext, channel: number): MidiChannelState | undefined {
  const midi = ctx.midi
  if (!midi) return undefined
  if (channel >= 1) {
    return midi.channels?.[channel]
  }
  if (
    midi.note !== undefined ||
    midi.velocity !== undefined ||
    midi.gate !== undefined ||
    midi.bend !== undefined ||
    midi.cc !== undefined
  ) {
    return midi
  }
  if (midi.channels) {
    for (let ch = 1; ch <= 16; ch++) {
      const state = midi.channels[ch]
      if (state) return state
    }
  }
  return undefined
}

export const midiOp: SignalOperatorDef<MidiParams> = {
  meta: {
    id: 'sig/midi',
    capabilityId: 'sig/midi@1',
    domain: 'sig',
    name: 'midi',
    major: 1,
    inputs: [
      { key: 'kind', kind: 'symbol', default: 'cc', enum: ['note', 'vel', 'cc', 'bend', 'gate'] },
      { key: 'channel', kind: 'number', default: 0, min: 0, max: 16, step: 1, unit: 'int' },
      { key: 'cc', kind: 'number', default: 1, min: 0, max: 127, step: 1, unit: 'int' },
      { key: 'min', kind: 'number', default: 0, unit: 'scalar' },
      { key: 'max', kind: 'number', default: 1, unit: 'scalar' },
    ],
    units: 'scalar',
    rate: 'control',
    bounds: [-1e6, 1e6],
    description: 'Extracts and normalizes note, velocity, CC, pitch bend, or gate from live MIDI frame state.',
  },
  create(params = {}): SignalCell {
    const kind: MidiKind = params.kind ?? 'cc'
    const channel = clamp(Math.floor(params.channel ?? 0), 0, 16)
    const ccNum = clamp(Math.floor(params.cc ?? 1), 0, 127)
    const outMin = params.min ?? 0
    const outMax = params.max ?? 1
    const outSpan = outMax - outMin

    return {
      id: 'sig/midi',
      step(_input: number, ctx: SignalContext): number {
        const state = resolveMidiChannel(ctx, channel)
        let norm = 0
        if (state) {
          switch (kind) {
            case 'note': {
              const raw = state.note ?? 0
              norm = clamp(raw / 127, 0, 1)
              break
            }
            case 'vel': {
              const raw = state.velocity ?? 0
              norm = raw > 1 ? clamp(raw / 127, 0, 1) : clamp(raw, 0, 1)
              break
            }
            case 'cc': {
              const raw = state.cc?.[ccNum] ?? 0
              norm = raw > 1 ? clamp(raw / 127, 0, 1) : clamp(raw, 0, 1)
              break
            }
            case 'bend': {
              const raw = state.bend ?? 0
              norm = raw >= -1 && raw <= 1 ? (raw + 1) * 0.5 : clamp(raw / 16383, 0, 1)
              break
            }
            case 'gate': {
              norm = (state.gate ?? 0) > 0 ? 1 : 0
              break
            }
          }
        }
        return outMin + outSpan * norm
      },
      reset(): void {},
    }
  },
}

// ---------------------------------------------------------------- Registry

export const SIGNAL_OPS = {
  'sig/smooth': smoothOp,
  'sig/slew': slewOp,
  'sig/env-follow': envFollowOp,
  'sig/onset': onsetOp,
  'sig/range': rangeOp,
  'sig/curve': curveOp,
  'sig/gate': gateOp,
  'sig/clamp': clampOp,
  'sig/lfo': lfoOp,
  'sig/clock-div': clockDivOp,
  'sig/sample-hold': sampleHoldOp,
  'sig/mix': mixOp,
  'sig/band': bandOp,
  'sig/midi': midiOp,
} as const satisfies Record<string, SignalOperatorDef<never>>

export type SignalOpId = keyof typeof SIGNAL_OPS

export const SIGNAL_OP_IDS: readonly SignalOpId[] = Object.keys(SIGNAL_OPS) as SignalOpId[]

/** Instantiates a stateful signal operator cell by its `sig/*` identifier. */
export function createSignalCell(id: string, params?: Readonly<Record<string, unknown>>): SignalCell {
  if (!Object.hasOwn(SIGNAL_OPS, id)) {
    throw new Error(`Unknown signal operator "${id}". Available: ${SIGNAL_OP_IDS.join(', ')}.`)
  }
  const def = SIGNAL_OPS[id as SignalOpId] as unknown as SignalOperatorDef
  return def.create(params)
}

/** Returns `xpscapes-capability@1` contracts for all built-in `sig/*` operators. */
export function signalCapabilityContracts(): readonly CapabilityContract[] {
  return SIGNAL_OP_IDS.map((id) => toCapabilityContract(SIGNAL_OPS[id].meta))
}
