import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { STEPS, type Sound } from '@xpscapes/scape-core/scape/state'
import { memorySource } from '@xpscapes/scape-core/scape/source'
import { LiveEnv } from '../../studio/live/env.ts'
import { VisualDriver } from '../../visual/driver.ts'
import { Engine, timerClock, type Tick } from '../engine.ts'
import {
  BEATS_PER_BAR,
  STEPS_PER_BAR,
  STEPS_PER_BEAT,
  clampStep,
  formatBarBeat,
  initialTransportState,
  scrubberRange,
  stepSignals,
  stepToBarBeat,
  totalStepsForBars,
  transportNudgeBars,
  transportPause,
  transportPlay,
  transportSeek,
  transportStop,
  transportTick,
} from './transport.ts'

const noop = () => {}

const TEST_SOUND: Sound = {
  bpm: 120,
  swing: 0,
  root: 0,
  scale: 'aeolian',
  filter: 0.8,
  reverb: 0.2,
  echo: 0.1,
  drive: 0.1,
  pump: 0.3,
  pad: 0.4,
  bassTone: 0.5,
  kickDepth: 0.5,
  volume: 0.8,
  levels: { kick: 1, clap: 0.8, hat: 0.7, openHat: 0.6, cymbala: 0.5, bass: 0.9, lyre: 0.7 },
  mutes: { kick: false, clap: false, hat: false, openHat: false, cymbala: false, bass: false, lyre: false },
}

function makeParam(initial = 0) {
  return {
    value: initial,
    setValueAtTime: noop,
    setTargetAtTime: noop,
    linearRampToValueAtTime: noop,
    exponentialRampToValueAtTime: noop,
    cancelScheduledValues: noop,
  }
}

type FakeNode = ReturnType<typeof makeNode>

function makeNode(kind: string) {
  const listeners = new Map<string, Array<(event?: unknown) => void>>()
  return {
    kind,
    stopped: false,
    stoppedAt: undefined as number | undefined,
    gain: makeParam(1),
    frequency: makeParam(440),
    Q: makeParam(1),
    detune: makeParam(0),
    delayTime: makeParam(0),
    pan: makeParam(0),
    playbackRate: makeParam(1),
    threshold: makeParam(0),
    knee: makeParam(0),
    ratio: makeParam(1),
    attack: makeParam(0),
    release: makeParam(0),
    frequencyBinCount: 512,
    connect<T>(target: T): T {
      return target
    },
    disconnect: noop,
    start: noop,
    stop(when = 0) {
      this.stopped = true
      this.stoppedAt = when
    },
    addEventListener(type: string, fn: (event?: unknown) => void) {
      const list = listeners.get(type) ?? []
      list.push(fn)
      listeners.set(type, list)
    },
    removeEventListener(type: string, fn: (event?: unknown) => void) {
      const list = listeners.get(type)
      if (!list) return
      const idx = list.indexOf(fn)
      if (idx >= 0) list.splice(idx, 1)
    },
    getByteFrequencyData: noop,
  }
}

function makeAudioBuffer(duration = 2, sampleRate = 1000, channels = 2): AudioBuffer {
  const length = Math.max(1, Math.round(duration * sampleRate))
  const data = Array.from({ length: channels }, () => new Float32Array(length))
  return {
    duration,
    length,
    sampleRate,
    numberOfChannels: channels,
    getChannelData: (c: number) => data[c]!,
    copyFromChannel: noop,
    copyToChannel: noop,
  } as unknown as AudioBuffer
}

function makeFakeContext(options: { withWorklet?: boolean; initialState?: AudioContextState } = {}) {
  const oscillators: FakeNode[] = []
  const bufferSources: FakeNode[] = []
  const ctx = {
    state: (options.initialState ?? 'running') as AudioContextState,
    currentTime: 0,
    sampleRate: 1000,
    outputLatency: 0,
    destination: { kind: 'destination' },
    audioWorklet: options.withWorklet
      ? {
          addModule: async () => undefined,
        }
      : undefined,
    resume() {
      this.state = 'running'
      return Promise.resolve()
    },
    close() {
      this.state = 'closed'
      return Promise.resolve()
    },
    addEventListener: noop,
    removeEventListener: noop,
    createBuffer(channels: number, length: number, sampleRate: number) {
      return makeAudioBuffer(length / sampleRate, sampleRate, channels)
    },
    createBufferSource() {
      const node = makeNode('buffer')
      bufferSources.push(node)
      return node
    },
    createGain: () => makeNode('gain'),
    createBiquadFilter: () => makeNode('filter'),
    createWaveShaper: () => makeNode('shaper'),
    createDynamicsCompressor: () => makeNode('compressor'),
    createAnalyser: () => makeNode('analyser'),
    createConvolver: () => makeNode('convolver'),
    createDelay: () => makeNode('delay'),
    createStereoPanner: () => makeNode('panner'),
    createOscillator() {
      const node = makeNode('osc')
      oscillators.push(node)
      return node
    },
  }
  return { ctx: ctx as unknown as AudioContext, raw: ctx, oscillators, bufferSources }
}

const originalAudioContext = globalThis.AudioContext
const originalAudioWorkletNode = globalThis.AudioWorkletNode

afterEach(() => {
  vi.useRealTimers()
  globalThis.AudioContext = originalAudioContext
  globalThis.AudioWorkletNode = originalAudioWorkletNode
})

describe('transport domain math', () => {
  it('matches the player step constants (4 steps/beat, 16 steps/bar)', () => {
    expect(STEPS_PER_BEAT).toBe(4)
    expect(BEATS_PER_BAR).toBe(4)
    expect(STEPS_PER_BAR).toBe(16)
    expect(STEPS_PER_BAR).toBe(STEPS)
  })

  it('converts steps to 1-based bar/beat and exact fractional bars via stepToBarBeat', () => {
    expect(stepToBarBeat(0)).toEqual({ bar: 1, beat: 1, stepInBeat: 0, bars: 0 })
    expect(stepToBarBeat(1)).toEqual({ bar: 1, beat: 1, stepInBeat: 1, bars: 1 / 16 })
    expect(stepToBarBeat(4)).toEqual({ bar: 1, beat: 2, stepInBeat: 0, bars: 0.25 })
    expect(stepToBarBeat(15)).toEqual({ bar: 1, beat: 4, stepInBeat: 3, bars: 15 / 16 })
    expect(stepToBarBeat(16)).toEqual({ bar: 2, beat: 1, stepInBeat: 0, bars: 1 })
    expect(stepToBarBeat(72)).toEqual({ bar: 5, beat: 3, stepInBeat: 0, bars: 4.5 })
    expect(stepToBarBeat(75)).toEqual({ bar: 5, beat: 3, stepInBeat: 3, bars: 75 / 16 })
    expect(stepToBarBeat(8.5)).toEqual({ bar: 1, beat: 3, stepInBeat: 0, bars: 8.5 / 16 })
    // Negative and non-finite inputs clamp cleanly to bar 1 beat 1.
    expect(stepToBarBeat(-12)).toEqual({ bar: 1, beat: 1, stepInBeat: 0, bars: 0 })
    expect(stepToBarBeat(Number.NaN)).toEqual({ bar: 1, beat: 1, stepInBeat: 0, bars: 0 })
    expect(stepToBarBeat(Number.NEGATIVE_INFINITY)).toEqual({ bar: 1, beat: 1, stepInBeat: 0, bars: 0 })
  })

  it('clamps step values cleanly with and without song totalBars', () => {
    expect(clampStep(0)).toBe(0)
    expect(Object.is(clampStep(-0), 0)).toBe(true)
    expect(clampStep(-5)).toBe(0)
    expect(clampStep(Number.NaN)).toBe(0)
    expect(clampStep(Number.NEGATIVE_INFINITY)).toBe(0)
    expect(clampStep(Number.POSITIVE_INFINITY)).toBe(0)
    expect(clampStep(7.9)).toBe(7)
    expect(clampStep(600)).toBe(600)

    expect(totalStepsForBars(32)).toBe(512)
    expect(totalStepsForBars(0)).toBeUndefined()
    expect(totalStepsForBars(-4)).toBeUndefined()
    expect(totalStepsForBars(Number.NaN)).toBeUndefined()

    expect(clampStep(0, 32)).toBe(0)
    expect(clampStep(-10, 32)).toBe(0)
    expect(clampStep(Number.NaN, 32)).toBe(0)
    expect(clampStep(511, 32)).toBe(511)
    expect(clampStep(512, 32)).toBe(511)
    expect(clampStep(9999, 32)).toBe(511)
    expect(clampStep(Number.POSITIVE_INFINITY, 32)).toBe(511)
    // Non-positive or NaN totalBars behaves as open-ended.
    expect(clampStep(600, 0)).toBe(600)
    expect(clampStep(600, -8)).toBe(600)
  })

  it('formats bar.beat readouts for open-ended and bounded songs', () => {
    expect(formatBarBeat(0)).toBe('001.1')
    expect(formatBarBeat(4)).toBe('001.2')
    expect(formatBarBeat(72)).toBe('005.3')
    expect(formatBarBeat(72, 32)).toBe('005.3 / 032')
    expect(formatBarBeat(0, 32)).toBe('001.1 / 032')
    expect(formatBarBeat(511, 32)).toBe('032.4 / 032')
    expect(formatBarBeat(-8, 32)).toBe('001.1 / 032')
    expect(formatBarBeat(Number.NaN)).toBe('001.1')
    expect(formatBarBeat(72, 0)).toBe('005.3')
    expect(formatBarBeat(72, 1000)).toBe('0005.3 / 1000')
  })

  it('computes Lisp step signals and scrubber ranges for bounded and open-ended timelines', () => {
    expect(stepSignals(0)).toEqual({ step: 0, bars: 0, bar: 0, beat: 0 })
    expect(stepSignals(22)).toEqual({ step: 6, bars: 22 / 16, bar: 6 / 16, beat: 0.5 })

    // Bounded song spans 0 .. totalSteps - 1 and wraps display value smoothly across song loops.
    expect(scrubberRange(72, 32)).toEqual({ min: 0, max: 511, value: 72, bounded: true })
    expect(scrubberRange(520, 32)).toEqual({ min: 0, max: 511, value: 8, bounded: true })

    // Open-ended rolling window starts at 32 bars (0..511) and expands with headroom.
    expect(scrubberRange(0)).toEqual({ min: 0, max: 511, value: 0, bounded: false })
    expect(scrubberRange(256)).toEqual({ min: 0, max: 767, value: 256, bounded: false })
    expect(scrubberRange(512)).toEqual({ min: 0, max: 1023, value: 512, bounded: false })
  })
})

describe('transport state transitions', () => {
  it('supports play, pause/resume step retention, stop-resets-to-0, and seek while playing or paused', () => {
    let state = initialTransportState()
    expect(state).toEqual({ status: 'stopped', step: 0 })

    // Pausing while stopped is a no-op.
    expect(transportPause(state)).toEqual({ status: 'stopped', step: 0 })

    // Play and advance ticks.
    state = transportPlay(state)
    expect(state).toEqual({ status: 'playing', step: 0 })
    state = transportTick(state, 19)
    expect(state).toEqual({ status: 'playing', step: 19 })

    // Pause holds the exact step and ignores stale ticks.
    state = transportPause(state)
    expect(state).toEqual({ status: 'paused', step: 19 })
    expect(transportTick(state, 20)).toEqual({ status: 'paused', step: 19 })

    // Resume continues from held step 19.
    state = transportPlay(state)
    expect(state).toEqual({ status: 'playing', step: 19 })

    // Seek while playing keeps playing at clamped target step.
    state = transportSeek(state, 700, 32)
    expect(state).toEqual({ status: 'playing', step: 511 })

    // Pause, then seek while paused keeps paused state.
    state = transportPause(state)
    state = transportSeek(state, 64, 32)
    expect(state).toEqual({ status: 'paused', step: 64 })

    // Nudge +/- 4 bars clamps cleanly.
    expect(transportNudgeBars(state, -8, 32)).toEqual({ status: 'paused', step: 0 })
    expect(transportNudgeBars(state, 4, 32)).toEqual({ status: 'paused', step: 128 })

    // Stop from paused or playing resets step cleanly to 0.
    expect(transportStop()).toEqual({ status: 'stopped', step: 0 })

    // Seeking from stopped to > 0 enters paused cue state; seeking to 0 stays stopped.
    expect(transportSeek(initialTransportState(), 32)).toEqual({ status: 'paused', step: 32 })
    expect(transportSeek(initialTransportState(), 0)).toEqual({ status: 'stopped', step: 0 })
  })
})

function loadWorkletProcessor() {
  let currentTime = 0
  const posted: Array<{ step: number; time: number; stepSeconds: number; epoch?: number }> = []
  let onMessage: ((event: { data: Record<string, unknown> }) => void) | undefined
  let registered: (new () => { process(): boolean }) | undefined

  class MockAudioWorkletProcessor {
    port = {
      addEventListener: (_type: string, fn: (event: { data: Record<string, unknown> }) => void) => {
        onMessage = fn
      },
      start: noop,
      postMessage: (msg: { step: number; time: number; stepSeconds: number; epoch?: number }) => {
        posted.push(msg)
      },
    }
  }

  const workletPath = resolve(import.meta.dirname, '../clock.worklet.js')
  const source = readFileSync(workletPath, 'utf8')
  const run = new Function(
    'AudioWorkletProcessor',
    'registerProcessor',
    'getCurrentTime',
    source.replace(/\bcurrentTime\b/g, 'getCurrentTime()'),
  )
  run(
    MockAudioWorkletProcessor,
    (_name: string, ctor: new () => { process(): boolean }) => {
      registered = ctor
    },
    () => currentTime,
  )
  const instance = new registered!()
  return {
    posted,
    setTime: (t: number) => {
      currentTime = t
    },
    send: (data: Record<string, unknown>) => onMessage?.({ data }),
    process: () => instance.process(),
  }
}

describe('clock.worklet.js processor', () => {
  it('handles start, pause, stop, and seek messages identically while paused and while playing', () => {
    const worklet = loadWorkletProcessor()
    worklet.send({ type: 'tempo', bpm: 120, swing: 0 })

    // Seek while stopped queues the starting step without emitting until start.
    worklet.send({ type: 'seek', step: 32, epoch: 1 })
    worklet.process()
    expect(worklet.posted).toHaveLength(0)

    worklet.send({ type: 'start', epoch: 2 })
    worklet.process()
    expect(worklet.posted.map((m) => m.step)).toEqual([32])
    expect(worklet.posted[0]?.epoch).toBe(2)

    // Advance time to emit step 33 and 34.
    worklet.setTime(0.25)
    worklet.process()
    expect(worklet.posted.map((m) => m.step)).toEqual([32, 33, 34])

    // Seek while playing jumps immediately with updated epoch.
    worklet.send({ type: 'seek', step: 80, epoch: 3 })
    worklet.process()
    expect(worklet.posted.at(-1)?.step).toBe(80)
    expect(worklet.posted.at(-1)?.epoch).toBe(3)

    // Pause halts emission without resetting step.
    const countBeforePause = worklet.posted.length
    worklet.send({ type: 'pause' })
    worklet.setTime(1.0)
    worklet.process()
    expect(worklet.posted).toHaveLength(countBeforePause)

    // Resume from explicit held step continues cleanly.
    worklet.send({ type: 'start', step: 80, epoch: 4 })
    worklet.process()
    expect(worklet.posted.at(-1)?.step).toBe(80)
    expect(worklet.posted.at(-1)?.epoch).toBe(4)

    // Stop resets step back to 0.
    worklet.send({ type: 'stop' })
    worklet.send({ type: 'start', epoch: 5 })
    worklet.setTime(1.05)
    worklet.process()
    expect(worklet.posted.at(-1)?.step).toBe(0)
  })
})

describe('timerClock & Engine pause/resume/seek behavior', () => {
  it('supports pause/resume step retention, stop-resets-to-0, and seek while paused & playing on timerClock', () => {
    vi.useFakeTimers()
    const { ctx, raw } = makeFakeContext()
    const ticks: Tick[] = []
    const clock = timerClock(ctx, (tick) => ticks.push(tick))
    clock.setTempo(120, 0)

    clock.start()
    expect(ticks.map((t) => t.step)).toEqual([0])

    raw.currentTime = 0.25
    vi.advanceTimersByTime(30)
    expect(ticks.map((t) => t.step)).toEqual([0, 1, 2])

    // Pause retains step and stops firing even when time advances.
    clock.pause()
    raw.currentTime = 1.0
    vi.advanceTimersByTime(100)
    expect(ticks.map((t) => t.step)).toEqual([0, 1, 2])

    // Resume continues from retained step (3).
    clock.start()
    expect(ticks.map((t) => t.step)).toEqual([0, 1, 2, 3])

    // Seek while playing jumps immediately and emits target step.
    clock.seek(64)
    expect(ticks.at(-1)?.step).toBe(64)

    // Pause + seek while paused does not emit until next start().
    clock.pause()
    const pausedCount = ticks.length
    clock.seek(128)
    raw.currentTime = 2.0
    vi.advanceTimersByTime(100)
    expect(ticks).toHaveLength(pausedCount)

    clock.start()
    expect(ticks.at(-1)?.step).toBe(128)

    // Stop resets step back to 0.
    clock.stop()
    clock.start()
    expect(ticks.at(-1)?.step).toBe(0)
    clock.stop()
  })

  it('retains step on Engine.pause(), resumes cleanly, resets on Engine.stop(), and seeks while paused or playing', async () => {
    vi.useFakeTimers()
    const { raw, oscillators, bufferSources } = makeFakeContext({ withWorklet: false })
    globalThis.AudioContext = function FakeAudioContext() {
      return raw
    } as unknown as typeof AudioContext

    const ticks: Tick[] = []
    const engine = await Engine.create(TEST_SOUND, (tick) => ticks.push(tick))
    expect(engine.currentStep()).toBe(0)
    expect(engine.isPaused()).toBe(false)

    // Start from 0 and advance through steps 0, 1, 2.
    engine.start()
    raw.currentTime = 0.25
    vi.advanceTimersByTime(30)
    expect(ticks.map((t) => t.step)).toEqual([0, 1, 2])
    expect(engine.currentStep()).toBe(2)

    // Trigger a sample voice so we can verify pause silences both pad oscillators and playing samples.
    const sampleSource = engine.playSample(makeAudioBuffer(4), raw.currentTime, {
      level: 0.8,
      rate: 1,
      hall: 0,
      echo: 0,
      from: 0,
      pump: false,
    })
    expect(sampleSource).toBeDefined()
    const padCountBeforePause = oscillators.length
    expect(padCountBeforePause).toBeGreaterThan(0)

    // Pause holds step 2, sets isPaused() = true, silences pad & sample, and stops further ticks.
    engine.pause()
    expect(engine.isPaused()).toBe(true)
    expect(engine.currentStep()).toBe(2)
    expect(oscillators.slice(0, padCountBeforePause).every((osc) => osc.stopped)).toBe(true)
    expect(bufferSources.at(-1)?.stopped).toBe(true)

    raw.currentTime = 1.0
    vi.advanceTimersByTime(100)
    expect(ticks.map((t) => t.step)).toEqual([0, 1, 2])

    // Resume via start() continues seamlessly from exact held step 2.
    engine.start()
    expect(engine.isPaused()).toBe(false)
    expect(ticks.at(-1)?.step).toBe(2)
    expect(engine.currentStep()).toBe(2)

    // Seek while playing silences decaying voices cleanly and jumps immediately to step 48.
    engine.playSample(makeAudioBuffer(4), raw.currentTime, {
      level: 0.8,
      rate: 1,
      hall: 0,
      echo: 0,
      from: 0,
      pump: false,
    })
    const activeSampleBeforeSeek = bufferSources.at(-1)
    expect(engine.seek(48)).toBe(48)
    expect(activeSampleBeforeSeek?.stopped).toBe(true)
    expect(ticks.at(-1)?.step).toBe(48)
    expect(engine.currentStep()).toBe(48)

    // Pause and seek while paused: updates currentStep() without emitting ticks until resume.
    engine.pause()
    const countWhilePaused = ticks.length
    expect(engine.seek(96)).toBe(96)
    expect(engine.isPaused()).toBe(true)
    expect(engine.currentStep()).toBe(96)
    raw.currentTime = 2.0
    vi.advanceTimersByTime(100)
    expect(ticks).toHaveLength(countWhilePaused)

    engine.start()
    expect(ticks.at(-1)?.step).toBe(96)
    expect(engine.isPaused()).toBe(false)

    // Stop resets step back to 0 and clears paused flag.
    engine.stop()
    expect(engine.currentStep()).toBe(0)
    expect(engine.isPaused()).toBe(false)

    engine.start()
    expect(ticks.at(-1)?.step).toBe(0)
    engine.stop()
  })

  it('sends worklet seek/pause/start messages, drops stale pre-seek epochs, and preserves seeked step on failover', async () => {
    vi.useFakeTimers()
    const { raw } = makeFakeContext({ withWorklet: true })
    const sent: Array<Record<string, unknown>> = []
    let portListener: ((event: { data: Tick & { epoch?: number } }) => void) | undefined

    globalThis.AudioContext = function FakeAudioContext() {
      return raw
    } as unknown as typeof AudioContext

    globalThis.AudioWorkletNode = class FakeAudioWorkletNode {
      port = {
        addEventListener: (_type: string, fn: (event: { data: Tick & { epoch?: number } }) => void) => {
          portListener = fn
        },
        removeEventListener: noop,
        start: noop,
        postMessage: (msg: Record<string, unknown>) => {
          sent.push(msg)
        },
      }
      connect<T>(target: T): T {
        return target
      }
      disconnect = noop
    } as unknown as typeof AudioWorkletNode

    const ticks: Tick[] = []
    const engine = await Engine.create(TEST_SOUND, (tick) => ticks.push(tick))

    // Seek while stopped then start: worklet receives seek and start(step: 32).
    engine.seek(32)
    engine.start()
    const startMsg = sent.find((m) => m.type === 'start')
    expect(startMsg?.step).toBe(32)
    const startEpoch = startMsg?.epoch as number

    // Matching epoch tick is accepted.
    portListener?.({ data: { step: 32, time: 0.08, stepSeconds: 0.125, epoch: startEpoch } })
    expect(ticks.map((t) => t.step)).toEqual([32])

    // Seek while playing bumps epoch and rejects stale in-flight worklet ticks.
    engine.seek(64)
    const seekMsg = sent.filter((m) => m.type === 'seek').at(-1)
    expect(seekMsg?.step).toBe(64)
    const seekEpoch = seekMsg?.epoch as number
    expect(seekEpoch).toBeGreaterThan(startEpoch)

    // Stale tick from pre-seek epoch is ignored.
    portListener?.({ data: { step: 33, time: 0.2, stepSeconds: 0.125, epoch: startEpoch } })
    expect(ticks.map((t) => t.step)).toEqual([32])
    expect(engine.currentStep()).toBe(64)

    // Fresh post-seek tick is delivered.
    portListener?.({ data: { step: 64, time: 0.22, stepSeconds: 0.125, epoch: seekEpoch } })
    expect(ticks.map((t) => t.step)).toEqual([32, 64])

    // Pause posts pause message and holds step 64.
    engine.pause()
    expect(sent.at(-1)?.type).toBe('pause')
    expect(engine.currentStep()).toBe(64)
    expect(engine.isPaused()).toBe(true)

    // Resume on a silent worklet fails over to timerClock at the exact held step (64).
    engine.start()
    raw.currentTime = 0.5
    vi.advanceTimersByTime(300)
    expect(ticks.at(-1)?.step).toBeGreaterThanOrEqual(64)
    expect(ticks.some((t) => t.step === 64)).toBe(true)
    engine.stop()
  })
})

describe('VisualDriver transport seek & pause timeline sync', () => {
  it('updates bars, bar, beat, and song part signals immediately when paused or seeked', async () => {
    const source = memorySource({
      title: 'Timeline Test',
      language: 2,
      used: [],
      requires: [],
      texts: {
        song: '((dawn 4) (herd 8) (peak 4))',
        'look/palette': 'wine',
        'palette/wine': '("#000000" "#440000" "#884400" "#ffffff")',
      },
      media: {},
    })
    const env = await LiveEnv.connect(source)
    try {
      const driver = new VisualDriver(env)
      expect(driver.signals.bars).toBe(0)
      expect(driver.signals.dawn).toBe(1)
      expect(driver.signals.herd).toBe(0)

      // Seek while paused into bar 5 beat 3, 2 sixteenths in (step 74 = 4.625 bars -> inside 'herd').
      driver.handle({ type: 'transport', playing: false, paused: true, bpm: 120, step: 74, seek: true })
      expect(driver.signals.playing).toBe(0)
      expect(driver.signals.bars).toBeCloseTo(74 / 16, 6)
      expect(driver.signals.bar).toBeCloseTo(10 / 16, 6)
      expect(driver.signals.beat).toBeCloseTo(0.5, 6)
      expect(driver.signals.dawn).toBe(0)
      expect(driver.signals.herd).toBe(1)
      expect(driver.signals.partbar).toBeCloseTo(0.625, 6)

      // Subsequent frames while paused retain the exact seeked timeline position (never snap back to 0).
      driver.frame(1280, 720, 1 / 60)
      expect(driver.signals.bars).toBeCloseTo(74 / 16, 6)
      expect(driver.signals.herd).toBe(1)

      // Seeking while playing clears stale queued pre-seek events and jumps immediately to 'peak' (bar 12 = step 192).
      driver.handle({ type: 'transport', playing: true, paused: false, bpm: 120, step: 74 })
      driver.handle({ type: 'hit', track: 'kick', at: Date.now() + 50, note: 0 })
      driver.handle({ type: 'transport', playing: true, paused: false, bpm: 120, step: 192, seek: true })
      expect(driver.signals.playing).toBe(1)
      expect(driver.signals.peak).toBe(1)
      expect(driver.signals.herd).toBe(0)
      expect(driver.signals.bars).toBeGreaterThanOrEqual(12)

      // Stopping without step (legacy Mirage transport stop) resets timeline cleanly to 0.
      driver.handle({ type: 'transport', playing: false, bpm: 120 })
      expect(driver.signals.playing).toBe(0)
      expect(driver.signals.bars).toBe(0)
      expect(driver.signals.bar).toBe(0)
      expect(driver.signals.beat).toBe(0)
      expect(driver.signals.dawn).toBe(1)
    } finally {
      env.close()
    }
  })
})
