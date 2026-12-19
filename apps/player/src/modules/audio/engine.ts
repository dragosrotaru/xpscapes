import { Synth, stopLines, type Patch } from '@xpscapes/plugins/synthesis'
import { VOICES } from '@xpscapes/plugins'
import { wallNow } from '../../lib/bus.ts'
import { SCALES, type Sound, type Track } from '@xpscapes/scape-core/scape/state'
import { clampStep } from './_domain/transport.ts'
import clockCode from './clock.worklet.js?raw'
import type { Kit, Note } from '@xpscapes/scape-core/scape/plugins'

export type Tick = { step: number; time: number; stepSeconds: number }
export type Levels = { rms: number; low: number; mid: number; high: number }

/** How much of each track goes to the reverb and to the echo, before the two main controls. */
const REVERB_SEND: Record<Track | 'pad', number> = {
  kick: 0.03,
  clap: 0.5,
  hat: 0.15,
  openHat: 0.25,
  cymbala: 0.7,
  bass: 0,
  lyre: 0.6,
  pad: 0.5,
}
const ECHO_SEND: Record<Track | 'pad', number> = {
  kick: 0,
  clap: 0.15,
  hat: 0,
  openHat: 0,
  cymbala: 0.4,
  bass: 0,
  lyre: 0.6,
  pad: 0,
}
/** These tracks get quieter on each kick (the pump). The drums do not. */
const PUMPED: ReadonlySet<Track | 'pad'> = new Set(['bass', 'lyre', 'pad'])

/** The seconds that a rise takes to get to its top. */
export const RISE_SECONDS = 8

const LOOK_AHEAD_SECONDS = 0.1
const CLOCK_INTERVAL_MS = 25
const WORKLET_WATCHDOG_MS = 250
const RESUME_WAIT_MS = 300

export type Clock = {
  setTempo(bpm: number, swing: number): void
  start(fromStep?: number): void
  pause(): void
  stop(): void
  seek(step: number): void
}

type WorkletTick = Tick & { epoch?: number }

function createAudioContext(): AudioContext {
  const Ctor =
    globalThis.AudioContext ??
    (globalThis as typeof globalThis & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) throw Error('Web Audio is unavailable in this browser.')
  try {
    return new Ctor({ latencyHint: 'interactive' })
  } catch {
    return new Ctor()
  }
}

function primeContext(ctx: AudioContext): Promise<void> {
  // Dispatch both a silent 1-sample pulse and resume() synchronously inside the user gesture before any await.
  try {
    const pulse = ctx.createBufferSource()
    pulse.buffer = ctx.createBuffer(1, 1, ctx.sampleRate || 44100)
    pulse.connect(ctx.destination)
    pulse.start(0)
  } catch {
    // Ignore if a constrained or mocked context refuses the unlock pulse.
  }
  try {
    return Promise.resolve(ctx.resume()).catch(() => undefined)
  } catch {
    return Promise.resolve()
  }
}

async function settleWithin(pending: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      pending,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export const CLOCK_WORKLET_STATIC_URL = '/clock.worklet.js'

export type LocationLike = { protocol?: string; origin?: string }
export type ClockWorkletCandidate = 'static' | 'blob' | 'data'
export type ClockWorkletHost = { addModule(moduleURL: string): Promise<void> }
export type LoadClockWorkletOptions = {
  location?: LocationLike | null
  staticUrl?: string | null
  createObjectURL?: (blob: Blob) => string
  revokeObjectURL?: (url: string) => void
}

function defaultLocation(): LocationLike | null {
  return typeof globalThis.location === 'object' && globalThis.location !== null ? globalThis.location : null
}

function isSameOriginHttp(locationLike: LocationLike | null | undefined): boolean {
  if (!locationLike) return false
  const { protocol, origin } = locationLike
  if (protocol !== undefined && protocol !== 'http:' && protocol !== 'https:') return false
  if (typeof origin !== 'string' || origin === 'null') return false
  return /^https?:\/\/.+/.test(origin)
}

/**
 * Decides the ordered AudioWorklet module loading strategy for the active document origin.
 * Non-opaque http(s) origins try the same-origin static script first (most reliable on iOS WKWebView / in-app browsers),
 * then fall back to blob: (preferred on Safari/WebKit) and data: URLs.
 */
export function resolveClockWorkletCandidates(
  locationLike: LocationLike | null | undefined = defaultLocation(),
  options?: { staticUrl?: string | null },
): ClockWorkletCandidate[] {
  const staticUrl = options?.staticUrl === undefined ? CLOCK_WORKLET_STATIC_URL : options.staticUrl
  const candidates: ClockWorkletCandidate[] = []
  if (staticUrl !== null && staticUrl.length > 0 && isSameOriginHttp(locationLike)) {
    candidates.push('static')
  }
  candidates.push('blob', 'data')
  return candidates
}

/** Loads the step-clock AudioWorklet via static -> blob: -> data: fallback, returning false so Engine can use timerClock. */
export async function loadClockWorklet(
  worklet: ClockWorkletHost | null | undefined,
  source: string = clockCode,
  options?: LoadClockWorkletOptions,
): Promise<boolean> {
  if (!worklet || typeof worklet.addModule !== 'function') return false
  const staticUrl = options?.staticUrl === undefined ? CLOCK_WORKLET_STATIC_URL : options.staticUrl
  const locationLike = options && 'location' in options ? options.location : defaultLocation()
  const candidates = resolveClockWorkletCandidates(locationLike, { staticUrl })

  for (const candidate of candidates) {
    if (candidate === 'static') {
      try {
        await worklet.addModule(staticUrl!)
        return true
      } catch {
        // Fall through when the static worklet file is absent or blocked.
      }
      continue
    }

    if (candidate === 'blob') {
      const createObjectURL =
        options?.createObjectURL ??
        (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
          ? (blob: Blob) => URL.createObjectURL(blob)
          : undefined)
      const revokeObjectURL =
        options?.revokeObjectURL ??
        (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function'
          ? (url: string) => URL.revokeObjectURL(url)
          : undefined)
      if (typeof Blob === 'undefined' || !createObjectURL) continue
      let blobUrl: string | undefined
      try {
        blobUrl = createObjectURL(new Blob([source], { type: 'text/javascript' }))
        await worklet.addModule(blobUrl)
        return true
      } catch {
        // Fall through to data: URL.
      } finally {
        if (blobUrl !== undefined && revokeObjectURL) {
          try {
            revokeObjectURL(blobUrl)
          } catch {
            // Ignore revoke failures on constrained or mocked URL implementations.
          }
        }
      }
      continue
    }

    try {
      const dataUrl = 'data:text/javascript;charset=utf-8,' + encodeURIComponent(source)
      await worklet.addModule(dataUrl)
      return true
    } catch {
      // Fall through so Engine uses timerClock.
    }
  }

  return false
}

export function timerClock(ctx: AudioContext, onTick: (tick: Tick) => void): Clock {
  let playing = false
  let bpm = 122
  let swing = 0
  let step = 0
  let gridTime = 0
  let timer: ReturnType<typeof setInterval> | undefined

  function halt() {
    playing = false
    if (timer !== undefined) {
      clearInterval(timer)
      timer = undefined
    }
  }

  function pump() {
    if (!playing) return
    if (ctx.state === 'closed') {
      halt()
      return
    }
    if (ctx.state && ctx.state !== 'running') return
    const now = ctx.currentTime
    const horizon = now + LOOK_AHEAD_SECONDS
    if (gridTime < now - 0.5) gridTime = now + 0.02
    for (;;) {
      const stepSeconds = 60 / bpm / 4
      const time = gridTime + (step % 2 === 1 ? swing * stepSeconds * 0.5 : 0)
      if (time >= horizon) break
      onTick({ step, time, stepSeconds })
      step += 1
      gridTime += stepSeconds
    }
  }

  return {
    setTempo(nextBpm, nextSwing) {
      bpm = nextBpm
      swing = nextSwing
    },
    start(fromStep?: number) {
      halt()
      playing = true
      if (fromStep !== undefined) step = clampStep(fromStep)
      gridTime = ctx.currentTime + 0.08
      pump()
      timer = setInterval(pump, CLOCK_INTERVAL_MS)
    },
    pause() {
      halt()
    },
    stop() {
      halt()
      step = 0
    },
    seek(targetStep: number) {
      step = clampStep(targetStep)
      if (playing) {
        gridTime = ctx.currentTime + 0.02
        pump()
      }
    },
  }
}

function workletClock(ctx: AudioContext, onTick: (tick: Tick) => void): Clock {
  const node = new AudioWorkletNode(ctx, 'rave-clock', { numberOfInputs: 0, numberOfOutputs: 1 })
  // The clock makes no sound. Retain the zero-gain sink so WebKit keeps pulling the worklet node.
  const sink = ctx.createGain()
  sink.gain.value = 0
  node.connect(sink).connect(ctx.destination)

  let bpm = 122
  let swing = 0
  let playing = false
  let ticked = false
  let heldStep = 0
  let epoch = 0
  let watchdog: ReturnType<typeof setTimeout> | undefined
  let waitingState = false
  let fallback: Clock | undefined

  const clearWatch = () => {
    if (watchdog !== undefined) {
      clearTimeout(watchdog)
      watchdog = undefined
    }
    if (waitingState) {
      waitingState = false
      ctx.removeEventListener?.('statechange', onStateChange)
    }
  }

  const failover = () => {
    if (!playing || ticked || fallback || ctx.state === 'closed') return
    node.port.postMessage({ type: 'stop' })
    node.port.removeEventListener('message', onMessage)
    try {
      node.disconnect()
      sink.disconnect()
    } catch {
      // Ignore disconnect errors on already-released nodes.
    }
    fallback = timerClock(ctx, onTick)
    fallback.setTempo(bpm, swing)
    fallback.start(heldStep)
  }

  const armWatchdog = () => {
    clearWatch()
    watchdog = setTimeout(() => {
      watchdog = undefined
      if (!playing || ticked || fallback || ctx.state === 'closed') return
      if (ctx.state && ctx.state !== 'running') {
        if (typeof ctx.addEventListener === 'function') {
          waitingState = true
          ctx.addEventListener('statechange', onStateChange)
        }
        return
      }
      failover()
    }, WORKLET_WATCHDOG_MS)
  }

  const onStateChange = () => {
    if (!playing || ticked || fallback) {
      clearWatch()
      return
    }
    if (ctx.state === 'running') armWatchdog()
    else if (ctx.state === 'closed') clearWatch()
  }

  const onMessage = (event: MessageEvent<WorkletTick>) => {
    if (event.data.epoch !== undefined && event.data.epoch !== epoch) return
    ticked = true
    clearWatch()
    heldStep = event.data.step
    if (!fallback && playing) {
      onTick({ step: event.data.step, time: event.data.time, stepSeconds: event.data.stepSeconds })
    }
  }
  node.port.addEventListener('message', onMessage)
  node.port.start()

  return {
    setTempo(nextBpm, nextSwing) {
      bpm = nextBpm
      swing = nextSwing
      if (fallback) fallback.setTempo(bpm, swing)
      else node.port.postMessage({ type: 'tempo', bpm, swing })
    },
    start(fromStep?: number) {
      playing = true
      ticked = false
      if (fromStep !== undefined) heldStep = clampStep(fromStep)
      epoch += 1
      clearWatch()
      if (fallback) {
        fallback.setTempo(bpm, swing)
        fallback.start(heldStep)
        return
      }
      node.port.postMessage({ type: 'tempo', bpm, swing })
      node.port.postMessage({ type: 'start', step: heldStep, epoch })
      armWatchdog()
    },
    pause() {
      playing = false
      epoch += 1
      clearWatch()
      if (fallback) fallback.pause()
      else node.port.postMessage({ type: 'pause' })
    },
    stop() {
      playing = false
      heldStep = 0
      epoch += 1
      clearWatch()
      if (fallback) fallback.stop()
      else node.port.postMessage({ type: 'stop' })
    },
    seek(targetStep: number) {
      const next = clampStep(targetStep)
      heldStep = next
      epoch += 1
      if (fallback) {
        fallback.seek(next)
        return
      }
      node.port.postMessage({ type: 'seek', step: next, epoch })
    },
  }
}

const BASS_OCTAVE_MIDI = 24
const PAD_OCTAVE_MIDI = 48
const LYRE_OCTAVE_MIDI = 60
/** Scale degrees of the pad chord: root, fifth, and the third one octave up. */
const PAD_DEGREES = [0, 4, 9]

function midiToHz(midi: number): number {
  return 440 * 2 ** ((midi - 69) / 12)
}

/** The semitones above the root for a scale degree. Degrees above 7 continue in the next octave. */
export function degreeSemitones(sound: Sound, degree: number): number {
  const scale = SCALES[sound.scale].semitones
  const octave = Math.floor(degree / 7)
  return (scale[degree % 7] ?? 0) + 12 * octave
}

function driveCurve(amount: number): Float32Array<ArrayBuffer> {
  const k = 1 + amount * 6
  const curve = new Float32Array(1024)
  for (let i = 0; i < curve.length; i++) {
    const x = (i / (curve.length - 1)) * 2 - 1
    curve[i] = Math.tanh(k * x) / Math.tanh(k)
  }
  return curve
}

const DEFAULT_OFFLINE_SEED = 0x58505343

/** Deterministic 32-bit PRNG (Mulberry32) used only by offline clip rendering for repeatable noise and reverb. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const OFFLINE_CLOCK: Clock = {
  setTempo() {},
  start() {},
  pause() {},
  stop() {},
  seek() {},
}

/** A long, dark room sound: stone walls, a high ceiling and water. */
function bathHouseImpulse(ctx: BaseAudioContext, rng: () => number = Math.random): AudioBuffer {
  const seconds = 4.5
  const length = Math.floor(seconds * ctx.sampleRate)
  const buffer = ctx.createBuffer(2, length, ctx.sampleRate)
  for (let channel = 0; channel < 2; channel++) {
    const data = buffer.getChannelData(channel)
    let smooth = 0
    for (let i = 0; i < length; i++) {
      const t = i / ctx.sampleRate
      // The high frequencies decay first, so the tail gets darker.
      const darkness = Math.min(0.93, 0.35 + t * 0.2)
      smooth = smooth * darkness + (rng() * 2 - 1) * (1 - darkness)
      const onset = Math.min(1, t / 0.02)
      data[i] = smooth * onset * Math.exp(-t * 1.5)
    }
  }
  return buffer
}

function noiseBuffer(ctx: BaseAudioContext, rng: () => number = Math.random): AudioBuffer {
  const buffer = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate)
  const data = buffer.getChannelData(0)
  for (let i = 0; i < data.length; i++) data[i] = rng() * 2 - 1
  return buffer
}

/** How one sample plays. */
export type SampleOptions = {
  /** 0 to 1. */
  level: number
  /** The speed: 1 is the speed of the file, 2 is one octave up. */
  rate: number
  /** How much goes to the reverb and to the echo, 0 to 1. */
  hall: number
  echo: number
  /** Where in the file it starts, 0 to 1. */
  from: number
  /** True: it gets quiet on each kick, like the bass. */
  pump: boolean
  /** A sound with the same word stops the sound before it. A loop uses this, so two copies never play. */
  choke?: string
  /** The seconds after which it fades out. With no value it plays to its end. */
  seconds?: number
}

/** The mixer settings of one instrument of the band. 0 to 1 each, and `pan` from -1 (left) to 1 (right). */
export type StripSettings = { level: number; pan: number; hall: number; echo: number; pump: number }
type Strip = { input: GainNode; pan: StereoPannerNode; dry: GainNode; ducked: GainNode; hall: GainNode; echo: GainNode }

type Riser = { source: AudioBufferSourceNode; gain: GainNode }
type Pad = { oscillators: OscillatorNode[]; degrees: number[]; gain: GainNode; lfo: OscillatorNode }

export type OfflineEngineOptions = {
  /** PRNG seed for deterministic noise and bathhouse reverb impulse. */
  seed?: number
  /** Starts the background pad oscillator at `t = 0` when true (default true). */
  pad?: boolean
}

export class Engine<C extends BaseAudioContext = AudioContext> {
  readonly ctx: C
  private readonly rng: () => number
  private readonly clock: Clock
  private readonly noise: AudioBuffer
  private readonly trackGain = new Map<Track | 'pad', GainNode>()
  private readonly pump: GainNode
  private readonly filter: BiquadFilterNode
  private readonly drive: WaveShaperNode
  private readonly master: GainNode
  private readonly synthGate: GainNode
  private readonly reverbReturn: GainNode
  private readonly echo: DelayNode
  private readonly echoFeedback: GainNode
  private readonly echoReturn: GainNode
  private readonly analyser: AnalyserNode
  private readonly spectrum: Uint8Array<ArrayBuffer>
  private pad: Pad | null = null
  private readonly mix: GainNode
  private readonly riseFilter: BiquadFilterNode
  private riser: Riser | null = null
  private readonly reverb: ConvolverNode
  /** One mixer strip for each instrument of the band, by the name of its entry. */
  private readonly strips = new Map<string, Strip>()
  private readonly synth = new Synth()
  private readonly kit: Kit
  /** The samples that play now. `stop` ends them, so a loop does not go on after the music. */
  private readonly playing = new Set<{ source: AudioBufferSourceNode; amp: GainNode; choke?: string }>()
  private sound: Sound
  private appliedDrive = -1
  private lyreSide = 1
  private synthMuted = false
  private running = false
  private paused = false
  private step = 0

  private constructor(
    ctx: C,
    sound: Sound,
    onTick: (tick: Tick) => void,
    useWorklet: boolean,
    options?: { clock?: Clock; rng?: () => number; immediateSound?: boolean },
  ) {
    this.ctx = ctx
    this.rng = options?.rng ?? Math.random
    this.sound = sound
    this.noise = noiseBuffer(ctx, this.rng)
    this.kit = { noise: this.noise, lines: new Map(), name: '' }

    // Main path: mix -> rise filter -> filter -> drive -> compressor -> volume -> speakers.
    const mix = ctx.createGain()
    this.mix = mix
    // A rise takes the low frequencies away. The drop gives them back.
    this.riseFilter = ctx.createBiquadFilter()
    this.riseFilter.type = 'highpass'
    this.riseFilter.frequency.value = 20
    this.filter = ctx.createBiquadFilter()
    this.filter.type = 'lowpass'
    this.drive = ctx.createWaveShaper()
    this.drive.oversample = '2x'
    const compressor = ctx.createDynamicsCompressor()
    compressor.threshold.value = -10
    compressor.ratio.value = 4
    compressor.attack.value = 0.003
    compressor.release.value = 0.15
    this.master = ctx.createGain()
    this.analyser = ctx.createAnalyser()
    this.analyser.fftSize = 1024
    this.analyser.smoothingTimeConstant = 0.6
    this.spectrum = new Uint8Array(this.analyser.frequencyBinCount)
    // The last guard: it stops a loud moment from going over full level.
    const limiter = ctx.createDynamicsCompressor()
    limiter.threshold.value = -2.5
    limiter.knee.value = 0
    limiter.ratio.value = 20
    limiter.attack.value = 0.001
    limiter.release.value = 0.08
    mix
      .connect(this.riseFilter)
      .connect(this.filter)
      .connect(this.drive)
      .connect(compressor)
      .connect(limiter)
      .connect(this.master)
    this.master.connect(this.analyser)
    this.synthGate = ctx.createGain()
    this.synthGate.gain.value = 1
    this.master.connect(this.synthGate)
    this.synthGate.connect(ctx.destination)

    this.pump = ctx.createGain()
    this.pump.connect(mix)

    const reverb = ctx.createConvolver()
    this.reverb = reverb
    reverb.buffer = bathHouseImpulse(ctx, this.rng)
    this.reverbReturn = ctx.createGain()
    reverb.connect(this.reverbReturn).connect(this.pump)

    this.echo = ctx.createDelay(2)
    this.echoFeedback = ctx.createGain()
    const echoTone = ctx.createBiquadFilter()
    echoTone.type = 'bandpass'
    echoTone.frequency.value = 1200
    echoTone.Q.value = 0.5
    this.echoReturn = ctx.createGain()
    this.echo.connect(echoTone).connect(this.echoFeedback).connect(this.echo)
    echoTone.connect(this.echoReturn).connect(this.pump)
    echoTone.connect(reverb)

    for (const track of Object.keys(REVERB_SEND) as (Track | 'pad')[]) {
      const gain = ctx.createGain()
      gain.connect(PUMPED.has(track) ? this.pump : mix)
      const toReverb = ctx.createGain()
      toReverb.gain.value = REVERB_SEND[track]
      gain.connect(toReverb).connect(reverb)
      const toEcho = ctx.createGain()
      toEcho.gain.value = ECHO_SEND[track]
      gain.connect(toEcho).connect(this.echo)
      this.trackGain.set(track, gain)
    }

    const handleTick = (tick: Tick): void => {
      if (!this.running) return
      this.step = tick.step
      onTick(tick)
    }

    let clock: Clock | undefined = options?.clock
    if (!clock && useWorklet) {
      try {
        clock = workletClock(ctx as unknown as AudioContext, handleTick)
      } catch {
        clock = undefined
      }
    }
    this.clock = clock ?? timerClock(ctx as unknown as AudioContext, handleTick)

    this.setSound(sound, this.ctx.currentTime, options?.immediateSound ?? false)
  }

  /**
   * Creates a deterministic offline engine bound to an `OfflineAudioContext` (or any `BaseAudioContext`).
   * Uses a seeded PRNG for noise/reverb, skips live worklet/timer clocks, and sets initial parameters at `t = 0`.
   */
  static createOffline<T extends BaseAudioContext>(ctx: T, sound: Sound, options?: OfflineEngineOptions): Engine<T> {
    const engine = new Engine(ctx, sound, () => {}, false, {
      clock: OFFLINE_CLOCK,
      rng: seededRandom(options?.seed ?? DEFAULT_OFFLINE_SEED),
      immediateSound: true,
    })
    engine.running = true
    if (options?.pad !== false) engine.startPad(0)
    return engine
  }

  /** Must run from a click or a key press: the browser refuses sound before one. */
  static async create(sound: Sound, onTick: (tick: Tick) => void): Promise<Engine> {
    const ctx = createAudioContext()
    // Unlock inside the synchronous user gesture before awaiting worklet loading.
    const resuming = primeContext(ctx)
    const hasWorklet =
      typeof AudioWorkletNode !== 'undefined' ? await loadClockWorklet(ctx.audioWorklet, clockCode) : false
    await settleWithin(resuming, RESUME_WAIT_MS)
    if (ctx.state !== 'running' && ctx.state !== 'closed') {
      try {
        await settleWithin(
          Promise.resolve(ctx.resume()).catch(() => undefined),
          RESUME_WAIT_MS,
        )
      } catch {
        // Keep the engine constructible so later gestures and fallback timing can recover.
      }
    }
    try {
      return new Engine(ctx, sound, onTick, hasWorklet)
    } catch (error) {
      await Promise.resolve(ctx.close()).catch(() => undefined)
      throw error
    }
  }

  /** Applies each control. Safe to call on each move of a slider. */
  setSound(sound: Sound, time = this.ctx.currentTime, immediate = false): void {
    this.sound = sound
    const now = time
    const glide = 0.03
    const apply = (param: AudioParam, value: number, tau: number): void => {
      if (immediate) {
        if (now === 0) param.value = value
        param.setValueAtTime(value, now)
      } else {
        param.setTargetAtTime(value, now, tau)
      }
    }
    apply(this.filter.frequency, 80 * 250 ** sound.filter, glide)
    apply(this.filter.Q, 0.7 + (1 - sound.filter) * 7, glide)
    if (sound.drive !== this.appliedDrive) {
      this.drive.curve = driveCurve(sound.drive)
      this.appliedDrive = sound.drive
    }
    apply(this.master.gain, sound.volume, glide)
    apply(this.reverbReturn.gain, sound.reverb * 1.3, glide)
    apply(this.echoReturn.gain, sound.echo * 0.9, glide)
    apply(this.echoFeedback.gain, 0.3 + sound.echo * 0.35, glide)
    // A dotted 8th note.
    apply(this.echo.delayTime, (60 / sound.bpm) * 0.75, 0.2)
    for (const [track, gain] of this.trackGain) {
      const level = track === 'pad' ? sound.pad * 0.5 : sound.mutes[track] ? 0 : sound.levels[track]
      apply(gain.gain, level, glide)
    }
    if (this.pad) {
      this.pad.oscillators.forEach((oscillator, i) => {
        const degree = this.pad!.degrees[i] ?? 0
        apply(oscillator.frequency, this.hz(PAD_OCTAVE_MIDI, degree), 0.3)
      })
    }
    this.clock.setTempo(sound.bpm, sound.swing)
  }

  isSynthMuted(): boolean {
    return this.synthMuted
  }

  /**
   * Mutes all internal synth / drum / pad / sample / riser output via a dedicated post-master gate
   * (VJ-Only mode when reacting to an external live DJ audio feed) while keeping visual FX working.
   */
  setSynthMuted(muted: boolean): void {
    if (this.synthMuted === muted) return
    this.synthMuted = muted
    const now = this.ctx.currentTime
    this.synthGate.gain.cancelScheduledValues(now)
    this.synthGate.gain.setTargetAtTime(muted ? 0 : 1, now, 0.015)
    if (muted) {
      this.silenceVoices(now)
      this.stopPad()
    } else if (this.running) {
      this.startPad()
    }
  }

  private silenceVoices(time: number): void {
    this.endRise(time, false)
    for (const voice of this.playing) this.fadeOut(voice, time)
    this.synth.stop(time)
    stopLines(this.kit, time)
  }

  currentStep(): number {
    return this.step
  }

  isPaused(): boolean {
    return this.paused
  }

  start(): void {
    this.running = true
    this.paused = false
    if ('resume' in this.ctx && typeof this.ctx.resume === 'function') {
      try {
        void Promise.resolve(this.ctx.resume()).catch(() => undefined)
      } catch {
        // Ignore resume errors on constrained contexts.
      }
    }
    this.clock.setTempo(this.sound.bpm, this.sound.swing)
    this.clock.start(this.step)
    this.startPad()
  }

  /** Holds the current step and silences active notes/pad cleanly without resetting to 0. */
  pause(): void {
    if (!this.running) return
    this.running = false
    this.paused = true
    this.clock.pause()
    this.silenceVoices(this.ctx.currentTime)
    this.stopPad(0.05)
  }

  /** Stops playback, silences active notes/pad, and resets step back to 0. */
  stop(): void {
    this.running = false
    this.paused = false
    this.step = 0
    this.clock.stop()
    this.silenceVoices(this.ctx.currentTime)
    this.stopPad()
  }

  /** Jumps immediately to `step` (both while playing and while paused/stopped). */
  seek(step: number): number {
    const next = clampStep(step)
    this.step = next
    if (this.running) {
      this.silenceVoices(this.ctx.currentTime)
    }
    this.clock.seek(next)
    return next
  }

  /** Starts a build-up: a noise that climbs, while the low frequencies go away. */
  startRise(): void {
    if (this.riser || this.synthMuted) return
    const { ctx } = this
    const now = ctx.currentTime
    this.riseFilter.frequency.cancelScheduledValues(now)
    this.riseFilter.frequency.setValueAtTime(20, now)
    this.riseFilter.frequency.exponentialRampToValueAtTime(700, now + RISE_SECONDS)
    const source = ctx.createBufferSource()
    source.buffer = this.noise
    source.loop = true
    const tone = ctx.createBiquadFilter()
    tone.type = 'bandpass'
    tone.Q.value = 2.5
    tone.frequency.setValueAtTime(350, now)
    tone.frequency.exponentialRampToValueAtTime(9000, now + RISE_SECONDS)
    const gain = ctx.createGain()
    gain.gain.setValueAtTime(0, now)
    gain.gain.linearRampToValueAtTime(0.3, now + RISE_SECONDS)
    source.connect(tone).connect(gain).connect(this.mix)
    source.start(now)
    this.riser = { source, gain }
  }

  /** Stops the build-up at audio time `time`. With `drop`, a low boom and a crash play there. */
  endRise(time: number, drop: boolean): void {
    this.riseFilter.frequency.cancelScheduledValues(time)
    this.riseFilter.frequency.setTargetAtTime(20, time, 0.01)
    if (this.riser) {
      this.riser.gain.gain.cancelScheduledValues(time)
      this.riser.gain.gain.setTargetAtTime(0, time, 0.01)
      this.riser.source.stop(time + 0.1)
      this.riser = null
    }
    if (!drop || this.synthMuted) return
    const { ctx } = this
    const boom = ctx.createOscillator()
    boom.frequency.setValueAtTime(90, time)
    boom.frequency.exponentialRampToValueAtTime(32, time + 0.5)
    const boomAmp = ctx.createGain()
    boomAmp.gain.setValueAtTime(1, time)
    boomAmp.gain.exponentialRampToValueAtTime(0.001, time + 1.6)
    boom.connect(boomAmp).connect(this.out('kick'))
    boom.start(time)
    boom.stop(time + 1.7)
    const crash = this.noiseSource(time, 2)
    const crashTone = ctx.createBiquadFilter()
    crashTone.type = 'highpass'
    crashTone.frequency.value = 3500
    const crashAmp = ctx.createGain()
    crashAmp.gain.setValueAtTime(0.5, time)
    crashAmp.gain.exponentialRampToValueAtTime(0.001, time + 1.8)
    crash.connect(crashTone).connect(crashAmp).connect(this.out('openHat'))
  }

  /** One hit of the drum roll in a rise. `progress` is 0 to 1: later hits are higher and louder. */
  roll(time: number, progress: number): void {
    if (this.synthMuted) return
    const { ctx } = this
    const source = this.noiseSource(time, 0.12)
    const tone = ctx.createBiquadFilter()
    tone.type = 'bandpass'
    tone.frequency.value = 1500 + progress * 3000
    tone.Q.value = 1.5
    const amp = ctx.createGain()
    amp.gain.setValueAtTime(0.35 + 0.45 * progress, time)
    amp.gain.exponentialRampToValueAtTime(0.001, time + 0.07)
    source.connect(tone).connect(amp).connect(this.out('clap'))
  }

  /** The wall-clock time (see `wallNow`) at which a sound scheduled for audio time `time` leaves the Mac. */
  toWall(time: number): number {
    const latency =
      'outputLatency' in this.ctx && typeof this.ctx.outputLatency === 'number' ? this.ctx.outputLatency : 0
    return wallNow() + (time - this.ctx.currentTime + latency) * 1000
  }

  levels(): Levels {
    this.analyser.getByteFrequencyData(this.spectrum)
    const band = (from: number, to: number): number => {
      let sum = 0
      for (let i = from; i < to; i++) sum += this.spectrum[i] ?? 0
      return sum / (to - from) / 255
    }
    const low = band(1, 5)
    const mid = band(5, 60)
    const high = band(60, 300)
    return { rms: Math.min(1, low * 0.5 + mid * 0.35 + high * 0.15), low, mid, high }
  }

  private fadeOut(voice: { source: AudioBufferSourceNode; amp: GainNode }, time: number): void {
    voice.amp.gain.cancelScheduledValues(time)
    voice.amp.gain.setTargetAtTime(0, time, 0.01)
    try {
      voice.source.stop(time + 0.08)
    } catch {
      // Ignore already-ended sources.
    }
  }

  private strip(name: string): Strip {
    let strip = this.strips.get(name)
    if (!strip) {
      const { ctx } = this
      const make = (): GainNode => ctx.createGain()
      strip = { input: make(), pan: ctx.createStereoPanner(), dry: make(), ducked: make(), hall: make(), echo: make() }
      strip.input.connect(strip.pan)
      strip.pan.connect(strip.dry).connect(this.mix)
      strip.pan.connect(strip.ducked).connect(this.pump)
      strip.pan.connect(strip.hall).connect(this.reverb)
      strip.pan.connect(strip.echo).connect(this.echo)
      for (const node of [strip.dry, strip.ducked, strip.hall, strip.echo]) node.gain.value = 0
      this.strips.set(name, strip)
    }
    return strip
  }

  /** The fader reaches sounding notes independently of the note scheduler. */
  setTrim(name: string, value: number, time = this.ctx.currentTime): void {
    const gain = this.strip(name).input.gain
    gain.setTargetAtTime(Math.min(1, Math.max(0, value)), time, 0.012)
  }

  /** Sets the mixer strip of one instrument of the band. `pump` is how much of it gets quiet on each kick. */
  setStrip(name: string, settings: StripSettings, time: number): void {
    const strip = this.strip(name)
    const glide = 0.02
    strip.pan.pan.setTargetAtTime(Math.min(1, Math.max(-1, settings.pan)), time, glide)
    strip.dry.gain.setTargetAtTime(settings.level * (1 - settings.pump), time, glide)
    strip.ducked.gain.setTargetAtTime(settings.level * settings.pump, time, glide)
    strip.hall.gain.setTargetAtTime(settings.level * settings.hall, time, glide)
    strip.echo.gain.setTargetAtTime(settings.level * settings.echo, time, glide)
  }

  playSynth(name: string, time: number, note: Note, patch: Patch, sample: (name: string) => AudioBuffer | undefined) {
    if (this.synthMuted) return
    this.synth.play(this.ctx, this.strip(name).input, time, note, patch, sample)
  }

  /** Plays one note of an instrument of the band: `kind` is a name in `VOICES`, `name` the entry of the instrument. */
  playVoice(kind: string, name: string, time: number, note: Note): void {
    if (this.synthMuted) return
    const voice = VOICES[kind]
    if (!voice) return
    voice.play(this.ctx, this.strip(name).input, time, note, { ...this.kit, name })
    if (kind === 'kick') this.duck(time)
  }

  /**
   * Plays a sound file at audio time `time`. `into` is the track whose loudness and mute it uses, or the name
   * of an instrument of the band whose mixer strip it uses.
   */
  playSample(
    buffer: AudioBuffer,
    time: number,
    options: SampleOptions,
    into?: string,
  ): AudioBufferSourceNode | undefined {
    if (this.synthMuted) return undefined
    const { ctx } = this
    if (options.choke) {
      for (const voice of this.playing) if (voice.choke === options.choke) this.fadeOut(voice, time)
    }
    const source = ctx.createBufferSource()
    source.buffer = buffer
    source.playbackRate.value = Math.min(16, Math.max(0.05, options.rate))
    const amp = ctx.createGain()
    amp.gain.value = options.level
    source.connect(amp)
    const track = into === undefined ? undefined : this.trackGain.get(into as Track)
    if (track) {
      // The track adds its own loudness, mute, reverb and echo.
      amp.connect(track)
    } else if (into !== undefined) {
      amp.connect(this.strip(into).input)
    } else {
      amp.connect(options.pump ? this.pump : this.mix)
      const toReverb = ctx.createGain()
      toReverb.gain.value = options.hall
      amp.connect(toReverb).connect(this.reverb)
      const toEcho = ctx.createGain()
      toEcho.gain.value = options.echo
      amp.connect(toEcho).connect(this.echo)
    }
    const voice = { source, amp, choke: options.choke }
    this.playing.add(voice)
    source.addEventListener?.('ended', () => {
      this.playing.delete(voice)
      amp.disconnect()
    })
    source.start(time, Math.min(0.999, Math.max(0, options.from)) * buffer.duration)
    if (options.seconds !== undefined) this.fadeOut(voice, time + options.seconds)
    return source
  }

  /**
   * Plays one note of one track at audio time `time`. `degree` is the scale degree for the bass and the lyre.
   * With `sample`, the track plays that sound file in place of its own sound: a drum at the speed of the file,
   * the bass and the lyre higher for a higher note.
   */
  trigger(track: Track, time: number, stepSeconds: number, degree = 0, sample?: AudioBuffer): void {
    if (this.synthMuted || this.sound.mutes[track]) return
    if (sample) {
      const pitched = track === 'bass' || track === 'lyre'
      const rate = pitched ? 2 ** (degreeSemitones(this.sound, degree) / 12) : 1
      // A bass note ends with its step. Each other sound plays to its end. A new hit of a track stops the last one.
      const seconds = track === 'bass' ? stepSeconds * 0.95 : undefined
      this.playSample(
        sample,
        time,
        { level: 1, rate, hall: 0, echo: 0, from: 0, pump: false, choke: `track ${track}`, seconds },
        track,
      )
      if (track === 'kick') this.duck(time)
      return
    }
    switch (track) {
      case 'kick':
        return this.kick(time)
      case 'clap':
        return this.clap(time)
      case 'hat':
        return this.hat(time, 0.035)
      case 'openHat':
        return this.hat(time, 0.28)
      case 'cymbala':
        return this.cymbala(time)
      case 'bass':
        return this.bass(time, stepSeconds, degree)
      case 'lyre':
        return this.lyre(time, degree)
    }
  }

  private hz(octaveMidi: number, degree: number): number {
    return midiToHz(octaveMidi + this.sound.root + degreeSemitones(this.sound, degree))
  }

  private out(track: Track | 'pad'): GainNode {
    return this.trackGain.get(track)!
  }

  private noiseSource(time: number, seconds: number): AudioBufferSourceNode {
    const source = this.ctx.createBufferSource()
    source.buffer = this.noise
    source.start(time, this.rng(), seconds)
    return source
  }

  private kick(time: number): void {
    const { ctx } = this
    const depth = this.sound.kickDepth
    const decay = 0.22 + depth * 0.5
    const body = ctx.createOscillator()
    body.frequency.setValueAtTime(170, time)
    body.frequency.exponentialRampToValueAtTime(52 - depth * 12, time + 0.07)
    const amp = ctx.createGain()
    amp.gain.setValueAtTime(0, time)
    amp.gain.linearRampToValueAtTime(1, time + 0.002)
    amp.gain.exponentialRampToValueAtTime(0.001, time + decay)
    body.connect(amp).connect(this.out('kick'))
    body.start(time)
    body.stop(time + decay + 0.02)

    const click = this.noiseSource(time, 0.02)
    const clickTone = ctx.createBiquadFilter()
    clickTone.type = 'highpass'
    clickTone.frequency.value = 2500
    const clickAmp = ctx.createGain()
    clickAmp.gain.setValueAtTime(0.25, time)
    clickAmp.gain.exponentialRampToValueAtTime(0.001, time + 0.015)
    click.connect(clickTone).connect(clickAmp).connect(this.out('kick'))

    this.duck(time)
  }

  /** The pump: the bass, the lyre, the pad and the room get quiet, then come back before the next beat. */
  private duck(time: number): void {
    const floor = 1 - this.sound.pump * 0.85
    this.pump.gain.cancelScheduledValues(time)
    this.pump.gain.setTargetAtTime(floor, time, 0.004)
    this.pump.gain.setTargetAtTime(1, time + 0.03, 0.11)
  }

  private clap(time: number): void {
    const { ctx } = this
    const source = this.noiseSource(time, 0.3)
    const tone = ctx.createBiquadFilter()
    tone.type = 'bandpass'
    tone.frequency.value = 1400
    tone.Q.value = 1.2
    const amp = ctx.createGain()
    amp.gain.setValueAtTime(0, time)
    // Three fast bursts, then one tail.
    for (const offset of [0, 0.011, 0.023]) {
      amp.gain.setValueAtTime(1, time + offset)
      amp.gain.exponentialRampToValueAtTime(0.15, time + offset + 0.009)
    }
    amp.gain.setValueAtTime(0.8, time + 0.034)
    amp.gain.exponentialRampToValueAtTime(0.001, time + 0.24)
    source.connect(tone).connect(amp).connect(this.out('clap'))
  }

  private hat(time: number, decay: number): void {
    const { ctx } = this
    const source = this.noiseSource(time, decay + 0.05)
    const tone = ctx.createBiquadFilter()
    tone.type = 'highpass'
    tone.frequency.value = 7500
    const amp = ctx.createGain()
    amp.gain.setValueAtTime(0.7, time)
    amp.gain.exponentialRampToValueAtTime(0.001, time + decay)
    source
      .connect(tone)
      .connect(amp)
      .connect(this.out(decay > 0.1 ? 'openHat' : 'hat'))
  }

  /** Roman finger cymbals: three partials that are not in tune with each other, so it rings like metal. */
  private cymbala(time: number): void {
    const { ctx } = this
    const amp = ctx.createGain()
    amp.gain.setValueAtTime(0.35, time)
    amp.gain.exponentialRampToValueAtTime(0.001, time + 0.7)
    amp.connect(this.out('cymbala'))
    for (const ratio of [1, 1.483, 2.61]) {
      const partial = ctx.createOscillator()
      partial.frequency.value = 1975 * ratio
      partial.connect(amp)
      partial.start(time)
      partial.stop(time + 0.75)
    }
  }

  private bass(time: number, stepSeconds: number, degree: number): void {
    const { ctx } = this
    const hz = this.hz(BASS_OCTAVE_MIDI, degree)
    const length = stepSeconds * 0.95
    const cutoff = 90 + this.sound.bassTone ** 2 * 1800
    const sub = ctx.createOscillator()
    sub.frequency.value = hz
    const saw = ctx.createOscillator()
    saw.type = 'sawtooth'
    saw.frequency.value = hz
    const tone = ctx.createBiquadFilter()
    tone.type = 'lowpass'
    tone.Q.value = 5
    tone.frequency.setValueAtTime(cutoff * 3, time)
    tone.frequency.exponentialRampToValueAtTime(cutoff, time + 0.12)
    const sawLevel = ctx.createGain()
    sawLevel.gain.value = 0.5
    const amp = ctx.createGain()
    amp.gain.setValueAtTime(0, time)
    amp.gain.linearRampToValueAtTime(0.9, time + 0.005)
    amp.gain.setValueAtTime(0.9, time + length)
    amp.gain.linearRampToValueAtTime(0, time + length + 0.06)
    sub.connect(amp)
    saw.connect(tone).connect(sawLevel).connect(amp)
    amp.connect(this.out('bass'))
    for (const oscillator of [sub, saw]) {
      oscillator.start(time)
      oscillator.stop(time + length + 0.08)
    }
  }

  private lyre(time: number, degree: number): void {
    const { ctx } = this
    const hz = this.hz(LYRE_OCTAVE_MIDI, degree)
    const string = ctx.createOscillator()
    string.type = 'triangle'
    string.frequency.value = hz
    const shimmer = ctx.createOscillator()
    shimmer.type = 'sawtooth'
    shimmer.frequency.value = hz * 2.003
    const shimmerLevel = ctx.createGain()
    shimmerLevel.gain.value = 0.25
    const tone = ctx.createBiquadFilter()
    tone.type = 'lowpass'
    tone.frequency.setValueAtTime(5000, time)
    tone.frequency.exponentialRampToValueAtTime(700, time + 0.3)
    const amp = ctx.createGain()
    amp.gain.setValueAtTime(0, time)
    amp.gain.linearRampToValueAtTime(0.6, time + 0.003)
    amp.gain.exponentialRampToValueAtTime(0.001, time + 0.55)
    const side = ctx.createStereoPanner()
    // Each note goes to the other side of the room.
    this.lyreSide = -this.lyreSide
    side.pan.value = this.lyreSide * 0.35
    string.connect(tone)
    shimmer.connect(shimmerLevel).connect(tone)
    tone.connect(amp).connect(side).connect(this.out('lyre'))
    for (const oscillator of [string, shimmer]) {
      oscillator.start(time)
      oscillator.stop(time + 0.6)
    }
  }

  /** A slow chord that plays while the transport runs: the air of the room. */
  private startPad(now = this.ctx.currentTime): void {
    if (this.pad || this.synthMuted) return
    const { ctx } = this
    const tone = ctx.createBiquadFilter()
    tone.type = 'lowpass'
    tone.frequency.value = 520
    tone.Q.value = 1.5
    const lfo = ctx.createOscillator()
    lfo.frequency.value = 0.07
    const lfoDepth = ctx.createGain()
    lfoDepth.gain.value = 260
    lfo.connect(lfoDepth).connect(tone.frequency)
    lfo.start(now)
    const gain = ctx.createGain()
    gain.gain.setValueAtTime(0, now)
    gain.gain.linearRampToValueAtTime(0.16, now + 2.5)
    tone.connect(gain).connect(this.out('pad'))
    const oscillators: OscillatorNode[] = []
    const degrees: number[] = []
    for (const degree of PAD_DEGREES) {
      for (const cents of [-7, 7]) {
        const oscillator = ctx.createOscillator()
        oscillator.type = 'sawtooth'
        oscillator.frequency.value = this.hz(PAD_OCTAVE_MIDI, degree)
        oscillator.detune.value = cents
        oscillator.connect(tone)
        oscillator.start(now)
        oscillators.push(oscillator)
        degrees.push(degree)
      }
    }
    this.pad = { oscillators, degrees, gain, lfo }
  }

  private stopPad(release = 0.4): void {
    const pad = this.pad
    if (!pad) return
    this.pad = null
    const now = this.ctx.currentTime
    pad.gain.gain.cancelScheduledValues(now)
    pad.gain.gain.setTargetAtTime(0, now, release)
    const stopAfter = Math.max(0.25, release * 6.25)
    for (const oscillator of [...pad.oscillators, pad.lfo]) oscillator.stop(now + stopAfter)
  }
}
