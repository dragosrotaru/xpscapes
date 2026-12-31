import type { LiveEnv } from '../studio/live/env.ts'
import { readSong, songNumbers, type Part } from '../studio/live/song.ts'
import { clampStep, stepSignals } from '../audio/_domain/transport.ts'
import { wallNow, type Message } from '../../lib/bus.ts'
import { STEPS, type Track } from '@xpscapes/scape-core/scape/state'

/** 33 vec4f: the struct U in [[../../../plugins/visuals/lib.wgsl]]. The renderer writes the 12 lines of `img`. */
export const UNIFORM_FLOATS = 132
export const IMAGES_AT = 80
export const CHANGE_AT = 128
export const SLOTS_AT = 48

const BLACKOUT_FADE_SECONDS = 0.25
const PALETTE_FADE_SECONDS = 0.8
const RISE_SMOOTH_SECONDS = 0.15
const DROP_DECAY_SECONDS = 0.7
/** The seconds in which the number of a sample player falls to about one third. */
const PLAY_DECAY_SECONDS = 0.35
/** The seconds that the change from one scene to the next takes. */
export const CHANGE_SECONDS = 2.6
/** The kinds of change, by the word in the entry `look/change`. `fade` has no effect of its own. */
const CHANGE_KINDS = ['fade', 'melt', 'zoom', 'swirl']

type Envelope = 'kick' | 'clap' | 'hat' | 'cymbala' | 'bass' | 'lyre'

/** The seconds in which each envelope falls to about one third. */
const DECAY: Record<Envelope, number> = { kick: 0.18, clap: 0.22, hat: 0.07, cymbala: 0.4, bass: 0.22, lyre: 0.5 }
const ENVELOPE_OF: Record<Track, Envelope> = {
  kick: 'kick',
  clap: 'clap',
  hat: 'hat',
  openHat: 'hat',
  cymbala: 'cymbala',
  bass: 'bass',
  lyre: 'lyre',
}

const FALLBACK_PALETTE = ['#0b0408', '#5a1027', '#c8923a', '#ffe6b0']

type Timed = Extract<Message, { at: number }>

function hexToLinear(hex: string): [number, number, number] {
  const channel = (i: number): number => (parseInt(hex.slice(i, i + 2), 16) / 255 || 0) ** 2.2
  return [channel(1), channel(3), channel(5)]
}

export type VisualDriverOptions = {
  /** Clock source in milliseconds. Defaults to `wallNow`; inject a virtual clock for deterministic frame rendering. */
  now?: () => number
}

/**
 * Turns the messages from the control window and the entries of the Scape into the numbers that the picture reads.
 * The control window (for its preview) and the TV window each have one.
 */
export class VisualDriver {
  /** Called when a step starts, after the sync delay. The control window moves its playhead with it. */
  onStep: (step: number) => void = () => {}
  /** Counters for the hello of the TV window. The owner sets them back to 0. */
  frames = 0
  hits = 0
  /** The entries that the picture reads, by slot. The picture host owns this list. */
  slots: readonly string[] = []
  /**
   * The numbers from the music, by the names of the Scape language. This object changes on each frame.
   * The entries of the Scape are evaluated with it.
   */
  readonly signals: Record<string, number> = {}

  private pending: Timed[] = []
  private readonly envelopes: Record<Envelope, number> = { kick: 0, clap: 0, hat: 0, cymbala: 0, bass: 0, lyre: 0 }
  /** The number of each sample player that played: 1 when its sound starts, then it falls. */
  private readonly plays = new Map<string, number>()
  private bassNote = 0
  private lyreNote = 0
  private readonly levels: {
    rms: number
    low: number
    mid: number
    high: number
    bass: number | undefined
    onset: number
  } = { rms: 0, low: 0, mid: 0, high: 0, bass: undefined, onset: 0 }
  private playing = false
  private bpm = 120
  private beatAt = 0
  private barAt = 0
  private stepAt = 0
  private step = 0
  private strobe = false
  private blackoutOn = false
  private blackout = 0
  private riseTarget = 0
  private rise = 0
  private drop = 0
  /** 1 at a change of scene, then down to 0. */
  private change = 0
  private song: Part[] = []
  private songText: string | undefined = ''
  private readonly colors = new Float32Array(16)
  private paletteKey = ''
  private readonly paletteTarget = new Float32Array(16)
  private sceneTime = 0
  private readonly now: () => number
  private readonly startedAt: number
  private readonly uniforms = new Float32Array(UNIFORM_FLOATS)

  constructor(
    private readonly env: LiveEnv,
    options?: VisualDriverOptions,
  ) {
    this.now = options?.now ?? wallNow
    this.startedAt = this.now()
    this.signals.energy = 0
    this.signals.onset = 0
    this.signals.bpm = 120
    this.readPalette()
    this.colors.set(this.paletteTarget)
    this.writeSignals(this.startedAt)
  }

  /** Read-only snapshot of the 4 smoothed linear-RGB RGBA palette colors (16 floats). */
  palette(): Float32Array {
    return this.colors.slice()
  }

  handle(message: Message): void {
    switch (message.type) {
      case 'fx':
        this.strobe = message.strobe
        this.blackoutOn = message.blackout
        break
      case 'transport': {
        const wasPlaying = this.playing
        this.playing = message.playing
        this.bpm = message.bpm
        const hasStep = message.step !== undefined && Number.isFinite(message.step)
        const now = this.now()
        const stepMs = 60000 / Math.max(1, this.bpm) / 4
        if (!message.playing) {
          this.pending = []
          this.riseTarget = 0
          this.step = hasStep ? clampStep(message.step!) : 0
          this.writeSignals(now)
        } else if (message.seek) {
          this.pending = []
          if (hasStep) {
            this.step = clampStep(message.step!)
            this.stepAt = now
            this.beatAt = now - (this.step % 4) * stepMs
            this.barAt = now - (this.step % STEPS) * stepMs
          }
          this.writeSignals(now)
        } else if (hasStep) {
          const targetStep = clampStep(message.step!)
          const elapsedSteps = wasPlaying ? (now - this.stepAt) / stepMs : 0
          const estimatedStep = wasPlaying ? this.step + Math.max(0, Math.min(STEPS, elapsedSteps)) : targetStep
          const drift = Math.abs(targetStep - estimatedStep)
          if (!wasPlaying || drift > 1) {
            this.step = targetStep
            this.stepAt = now
            this.beatAt = now - (this.step % 4) * stepMs
            this.barAt = now - (this.step % STEPS) * stepMs
            this.writeSignals(now)
          }
        }
        break
      }
      case 'rise':
        this.riseTarget = message.level
        break
      case 'step':
      case 'hit':
      case 'play':
      case 'drop':
        this.pending.push(message)
        break
      case 'levels':
        this.levels.rms = message.rms
        this.levels.low = message.low
        this.levels.mid = message.mid
        this.levels.high = message.high
        this.levels.bass = message.bass
        this.levels.onset = message.onset ?? 0
        if (message.bpm !== undefined && Number.isFinite(message.bpm) && message.bpm > 0) this.bpm = message.bpm
        break
      case 'hello':
      case 'entry':
      case 'session':
      case 'signals':
      case 'identify':
      case 'fullscreen':
      case 'close':
        break
    }
  }

  /** Starts the effect of a change of scene. The picture host calls it when the scene changes. */
  startChange(): void {
    this.change = 1
  }

  /** The colours of the palette that the Scape names, when they changed. */
  private readPalette(): void {
    const name = this.env.word('look/palette', 'wine')
    const colors = this.env.texts4(`palette/${name}`) ?? FALLBACK_PALETTE
    const key = colors.join()
    if (key === this.paletteKey) return
    this.paletteKey = key
    colors.forEach((hex, i) => this.paletteTarget.set([...hexToLinear(hex), 1], i * 4))
  }

  private writeSignals(now: number): void {
    const stepMs = 60000 / Math.max(1, this.bpm) / 4
    const phase = (since: number, length: number): number =>
      this.playing ? Math.min(1, Math.max(0, (now - since) / length)) : 0
    const s = this.signals
    s.kick = this.envelopes.kick
    s.clap = this.envelopes.clap
    s.hat = this.envelopes.hat
    s.cymbala = this.envelopes.cymbala
    s.bass = this.levels.bass !== undefined ? Math.max(this.envelopes.bass, this.levels.bass) : this.envelopes.bass
    s.lyre = this.envelopes.lyre
    s.bassnote = this.bassNote
    s.lyrenote = this.lyreNote
    s.level = this.levels.rms
    s.energy = this.levels.rms
    s.low = this.levels.low
    s.mid = this.levels.mid
    s.high = this.levels.high
    s.onset = this.levels.onset
    s.bpm = this.bpm
    if (this.playing) {
      s.beat = phase(this.beatAt, stepMs * 4)
      s.bar = phase(this.barAt, stepMs * STEPS)
      s.playing = 1
      s.bars = (this.step + phase(this.stepAt, stepMs)) / STEPS
    } else {
      const pos = stepSignals(this.step)
      s.beat = pos.beat
      s.bar = pos.bar
      s.playing = 0
      s.bars = pos.bars
    }
    s.time = this.sceneTime
    s.real = (now - this.startedAt) / 1000
    s.rise = this.rise
    s.drop = this.drop
    if (this.env.text('song') !== this.songText) {
      this.songText = this.env.text('song')
      this.song = readSong(this.env)
    }
    songNumbers(this.song, s.bars, s)
  }

  /** Moves the state forward by `dt` seconds and returns the numbers for one frame. */
  frame(width: number, height: number, dt: number): Float32Array {
    const now = this.now()
    const env = this.env
    const s = this.signals
    this.frames += 1

    const delay = env.number('look/delay', s, 0)
    const due = now - delay
    const waiting: Timed[] = []
    for (const message of this.pending) {
      if (message.at > due) {
        waiting.push(message)
      } else if (message.type === 'step') {
        const stepMs = 60000 / Math.max(1, this.bpm) / 4
        this.step = message.step
        this.stepAt = message.at + delay
        this.beatAt = this.stepAt - (message.step % 4) * stepMs
        this.barAt = this.stepAt - (message.step % STEPS) * stepMs
        this.onStep(message.step)
      } else if (message.type === 'play') {
        this.plays.set(message.name, 1)
      } else if (message.type === 'drop') {
        this.riseTarget = 0
        this.rise = 0
        this.drop = 1
        this.envelopes.kick = 1
      } else {
        this.envelopes[ENVELOPE_OF[message.track]] = 1
        this.hits += 1
        if (message.track === 'bass') this.bassNote = message.note
        if (message.track === 'lyre') this.lyreNote = message.note
      }
    }
    this.pending = waiting

    for (const name of Object.keys(this.envelopes) as Envelope[]) {
      this.envelopes[name] *= Math.exp(-dt / DECAY[name])
    }
    for (const [name, value] of this.plays) {
      const next = value * Math.exp(-dt / PLAY_DECAY_SECONDS)
      this.plays.set(name, next)
      this.signals[name] = next
    }
    this.rise += (this.riseTarget - this.rise) * (1 - Math.exp(-dt / RISE_SMOOTH_SECONDS))
    this.drop *= Math.exp(-dt / DROP_DECAY_SECONDS)
    this.change = Math.max(0, this.change - dt / CHANGE_SECONDS)

    const blackoutStep = dt / BLACKOUT_FADE_SECONDS
    this.blackout = this.blackoutOn
      ? Math.min(1, this.blackout + blackoutStep)
      : Math.max(0, this.blackout - blackoutStep)

    this.readPalette()
    const toward = 1 - Math.exp(-dt / (PALETTE_FADE_SECONDS / 3))
    for (let i = 0; i < 16; i++) this.colors[i]! += (this.paletteTarget[i]! - this.colors[i]!) * toward

    // The picture moves faster on each kick, with the low frequencies, and in a rise.
    const surge = 1 + 1.8 * this.envelopes.kick + 1.2 * this.levels.low + 2.5 * this.rise
    this.sceneTime += dt * (0.15 + env.number('look/speed', s, 0.5) * 1.7) * surge

    this.writeSignals(now)

    const u = this.uniforms
    u.set([width, height, s.time!, s.real!], 0)
    u.set([s.beat!, s.bar!, s.playing!, s.bars!], 4)
    u.set([s.kick!, s.clap!, s.hat!, s.cymbala!], 8)
    u.set([s.bass!, s.lyre!, s.bassnote!, s.lyrenote!], 12)
    u.set([s.level!, s.low!, s.mid!, s.high!], 16)
    u.set(
      [
        env.number('look/intensity', s, 0.75),
        env.number('look/colour', s, 0.5),
        env.number('look/warp', s, 0.4),
        env.number('look/flash', s, 0.5),
      ],
      24,
    )
    u.set([this.strobe ? 1 : 0, this.blackout, this.rise, this.drop], 28)
    u.set(this.colors, 32)
    for (let i = 0; i < this.slots.length; i++) {
      // A slot is an entry of the Scape, a live signal override, or a number that only this driver knows.
      const name = this.slots[i]!
      const liveOverride = typeof env.liveSignal === 'function' ? env.liveSignal(name) : undefined
      u[SLOTS_AT + i] =
        liveOverride !== undefined
          ? liveOverride
          : env.form(name) === undefined
            ? (s[name] ?? 0)
            : env.number(name, s, 0)
    }
    const trail = [env.number('look/trail', s, 0), env.number('look/melt', s, 0)]
    u.set([...trail, env.number('look/trail-zoom', s, 0), env.number('look/trail-turn', s, 0)], 20)
    const kind = Math.max(0, CHANGE_KINDS.indexOf(env.word('look/change', 'fade')))
    // The change is fast at its start and slow at its end.
    u.set([this.change * this.change, kind, 0, 0], CHANGE_AT)
    return u
  }
}
