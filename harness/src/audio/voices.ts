/**
 * The sounds of the band: each function makes one note of one kind of instrument at an audio time.
 * A show plays them through entries under `band/` ([[../live/band.ts]]).
 */

/** What a note needs to know. Each number that a kind does not use is ignored. */
export type Note = {
  /** The pitch as a MIDI note number. 69 is the A over middle C. */
  midi: number
  /** The length of one 16th note, in seconds, and how many of them the note holds. */
  stepSeconds: number
  gate: number
  /** True for a louder and brighter note. */
  accent: boolean
  /** True when the pitch glides to this note from the note before. Only the acid line uses it. */
  slide: boolean
  /** 0 to 1 each: the colour of the sound, its length, how rough it is, how sharp its filter is. */
  tone: number
  decay: number
  drive: number
  res: number
  /** The notes of a chord, in semitones over `midi`. Only the saw stab uses it. */
  chord: readonly number[]
  /** For a sweep: how many seconds it takes, and true when it falls. */
  seconds: number
  down: boolean
}

export type Voice = (ctx: BaseAudioContext, out: AudioNode, time: number, note: Note, kit: Kit) => void

/** What the voices share. */
export type Kit = {
  /** Two seconds of white noise. */
  noise: AudioBuffer
  /** The acid line of each instrument: one oscillator that lives on, so its pitch can glide. */
  lines: Map<string, AcidLine>
  /** The name of the instrument that plays, to find its acid line. */
  name: string
}

type AcidLine = { osc: OscillatorNode; filter: BiquadFilterNode; amp: GainNode }

const hz = (midi: number): number => 440 * 2 ** ((midi - 69) / 12)

const curves = new Map<number, Float32Array<ArrayBuffer>>()
/** A curve that makes a sound rougher: more `amount` gives more new overtones. */
function rough(amount: number): Float32Array<ArrayBuffer> {
  const key = Math.round(amount * 20)
  let curve = curves.get(key)
  if (!curve) {
    const k = 1 + (key / 20) * 9
    curve = new Float32Array(1024)
    for (let i = 0; i < curve.length; i++) {
      const x = (i / (curve.length - 1)) * 2 - 1
      curve[i] = Math.tanh(k * x) / Math.tanh(k)
    }
    curves.set(key, curve)
  }
  return curve
}

function shaper(ctx: BaseAudioContext, amount: number): WaveShaperNode {
  const node = ctx.createWaveShaper()
  node.curve = rough(amount)
  node.oversample = '2x'
  return node
}

function noise(ctx: BaseAudioContext, kit: Kit, time: number, seconds: number): AudioBufferSourceNode {
  const source = ctx.createBufferSource()
  source.buffer = kit.noise
  source.loop = seconds > 1.5
  source.start(time, Math.random(), source.loop ? undefined : seconds)
  if (source.loop) source.stop(time + seconds)
  return source
}

function filter(ctx: BaseAudioContext, type: BiquadFilterType, frequency: number, q = 0.7): BiquadFilterNode {
  const node = ctx.createBiquadFilter()
  node.type = type
  node.frequency.value = frequency
  node.Q.value = q
  return node
}

/** A hard kick: a sine that falls fast in pitch, pushed into a curve so it has an edge. */
const kick: Voice = (ctx, out, time, note, kit) => {
  const low = 42 + note.tone * 22
  const length = 0.16 + note.decay * 0.42
  const body = ctx.createOscillator()
  body.frequency.setValueAtTime(low * 6.5, time)
  body.frequency.exponentialRampToValueAtTime(low * 1.7, time + 0.022)
  body.frequency.exponentialRampToValueAtTime(low, time + 0.14)
  const push = ctx.createGain()
  push.gain.value = 1 + note.drive * 3
  const amp = ctx.createGain()
  amp.gain.setValueAtTime(1, time)
  amp.gain.setValueAtTime(1, time + 0.05)
  amp.gain.exponentialRampToValueAtTime(0.001, time + length)
  body.connect(push).connect(shaper(ctx, note.drive)).connect(amp).connect(out)
  body.start(time)
  body.stop(time + length + 0.02)
  const click = noise(ctx, kit, time, 0.02)
  const clickAmp = ctx.createGain()
  clickAmp.gain.setValueAtTime(0.5, time)
  clickAmp.gain.exponentialRampToValueAtTime(0.001, time + 0.012)
  click
    .connect(filter(ctx, 'highpass', 3000))
    .connect(clickAmp)
    .connect(out)
}

/** The donk: one sine that bends another for a moment, which gives a short hollow knock with a pitch. */
const donk: Voice = (ctx, out, time, note) => {
  const f = hz(note.midi)
  const length = 0.1 + note.decay * 0.3
  const carrier = ctx.createOscillator()
  carrier.frequency.setValueAtTime(f * 1.5, time)
  carrier.frequency.exponentialRampToValueAtTime(f, time + 0.018)
  const bender = ctx.createOscillator()
  bender.frequency.value = f * (note.accent ? 2 : 1)
  const depth = ctx.createGain()
  depth.gain.setValueAtTime(f * (2.5 + note.tone * 7), time)
  depth.gain.exponentialRampToValueAtTime(f * 0.15, time + 0.07 + note.decay * 0.08)
  bender.connect(depth).connect(carrier.frequency)
  const amp = ctx.createGain()
  amp.gain.setValueAtTime(0, time)
  amp.gain.linearRampToValueAtTime(note.accent ? 1 : 0.85, time + 0.002)
  amp.gain.exponentialRampToValueAtTime(0.001, time + length)
  carrier
    .connect(shaper(ctx, note.drive * 0.6))
    .connect(amp)
    .connect(out)
  for (const osc of [carrier, bender]) {
    osc.start(time)
    osc.stop(time + length + 0.02)
  }
}

/** A sub bass: a clean low sine for the length of its gate. */
const sub: Voice = (ctx, out, time, note) => {
  const length = note.stepSeconds * note.gate
  const osc = ctx.createOscillator()
  osc.frequency.value = hz(note.midi)
  const amp = ctx.createGain()
  amp.gain.setValueAtTime(0, time)
  amp.gain.linearRampToValueAtTime(0.9, time + 0.006)
  amp.gain.setValueAtTime(0.9, time + length)
  amp.gain.linearRampToValueAtTime(0, time + length + 0.04)
  osc
    .connect(shaper(ctx, note.drive * 0.5))
    .connect(amp)
    .connect(out)
  osc.start(time)
  osc.stop(time + length + 0.06)
}

/** The saw stab: each note of the chord is five saws a little out of tune, half to the left and half to the right. */
const saw: Voice = (ctx, out, time, note) => {
  const length = note.stepSeconds * note.gate
  const release = 0.06 + note.decay * 0.5
  const cutoff = 500 + note.tone ** 2 * 9000
  const lowpass = filter(ctx, 'lowpass', cutoff, 0.8 + note.res * 6)
  lowpass.frequency.setValueAtTime(Math.min(18000, cutoff * (note.accent ? 5 : 3)), time)
  lowpass.frequency.exponentialRampToValueAtTime(cutoff, time + 0.16)
  const amp = ctx.createGain()
  amp.gain.setValueAtTime(0, time)
  amp.gain.linearRampToValueAtTime(1, time + 0.004)
  amp.gain.setValueAtTime(1, time + length)
  amp.gain.exponentialRampToValueAtTime(0.001, time + length + release)
  lowpass.connect(amp).connect(out)
  const sides = [-0.7, 0.7].map((pan) => {
    const node = ctx.createStereoPanner()
    node.pan.value = pan
    node.connect(lowpass)
    return node
  })
  const notes = note.chord.length > 0 ? note.chord : [0]
  const each = 0.5 / Math.sqrt(notes.length)
  for (const offset of notes) {
    ;[-23, -11, 0, 12, 24].forEach((cents, i) => {
      const osc = ctx.createOscillator()
      osc.type = 'sawtooth'
      osc.frequency.value = hz(note.midi + offset)
      osc.detune.value = cents
      const part = ctx.createGain()
      part.gain.value = each
      osc.connect(part).connect(sides[i % 2]!)
      osc.start(time)
      osc.stop(time + length + release + 0.02)
    })
  }
}

/** The acid line: one saw into a sharp filter. A slide bends the pitch from the note before. */
const acid: Voice = (ctx, out, time, note, kit) => {
  let line = kit.lines.get(kit.name)
  if (!line) {
    const osc = ctx.createOscillator()
    osc.type = 'sawtooth'
    const lowpass = filter(ctx, 'lowpass', 300, 12)
    const amp = ctx.createGain()
    amp.gain.value = 0
    osc.connect(lowpass).connect(shaper(ctx, 0.5)).connect(amp).connect(out)
    osc.start()
    line = { osc, filter: lowpass, amp }
    kit.lines.set(kit.name, line)
  }
  const f = hz(note.midi)
  const { osc, amp } = line
  if (note.slide) osc.frequency.setTargetAtTime(f, time, 0.03)
  else osc.frequency.setValueAtTime(f, time)
  const base = 160 + note.tone ** 2 * 2600
  const peak = Math.min(14000, base * (note.accent ? 9 : 4.5))
  line.filter.Q.setValueAtTime(4 + note.res * 20, time)
  line.filter.frequency.cancelScheduledValues(time)
  line.filter.frequency.setValueAtTime(peak, time)
  line.filter.frequency.exponentialRampToValueAtTime(base, time + 0.08 + note.decay * 0.35)
  const length = note.stepSeconds * note.gate
  // A note that comes before this one ends takes the end away, so the two notes are one line.
  amp.gain.cancelScheduledValues(time)
  amp.gain.setTargetAtTime(note.accent ? 0.95 : 0.7, time, 0.003)
  amp.gain.setTargetAtTime(0, time + length, 0.012)
}

/** A pluck: bright at its start, then dark and gone. */
const pluck: Voice = (ctx, out, time, note) => {
  const f = hz(note.midi)
  const length = 0.12 + note.decay * 0.6
  const lowpass = filter(ctx, 'lowpass', 600, 1 + note.res * 5)
  lowpass.frequency.setValueAtTime(1500 + note.tone * 9000, time)
  lowpass.frequency.exponentialRampToValueAtTime(350 + note.tone * 500, time + 0.05 + note.decay * 0.2)
  const amp = ctx.createGain()
  amp.gain.setValueAtTime(0, time)
  amp.gain.linearRampToValueAtTime(note.accent ? 0.9 : 0.7, time + 0.003)
  amp.gain.exponentialRampToValueAtTime(0.001, time + length)
  lowpass.connect(amp).connect(out)
  for (const [type, ratio, level] of [
    ['sawtooth', 1, 0.5],
    ['square', 1.005, 0.3],
    ['sawtooth', 2.003, 0.2],
  ] as const) {
    const osc = ctx.createOscillator()
    osc.type = type
    osc.frequency.value = f * ratio
    const part = ctx.createGain()
    part.gain.value = level
    osc.connect(part).connect(lowpass)
    osc.start(time)
    osc.stop(time + length + 0.02)
  }
}

/** A hat: a short hiss. `decay` makes it an open hat. */
const hat: Voice = (ctx, out, time, note, kit) => {
  const length = 0.025 + note.decay ** 2 * 0.5
  const source = noise(ctx, kit, time, length + 0.03)
  const amp = ctx.createGain()
  amp.gain.setValueAtTime(note.accent ? 0.9 : 0.6, time)
  amp.gain.exponentialRampToValueAtTime(0.001, time + length)
  source
    .connect(filter(ctx, 'highpass', 6500 + note.tone * 4000))
    .connect(filter(ctx, 'peaking', 10000, 1.5))
    .connect(amp)
    .connect(out)
}

/** A ride: six square waves that are not in tune with each other, which rings like metal. */
const ride: Voice = (ctx, out, time, note) => {
  const length = 0.3 + note.decay * 1.2
  const amp = ctx.createGain()
  amp.gain.setValueAtTime(0.35, time)
  amp.gain.exponentialRampToValueAtTime(0.001, time + length)
  const band = filter(ctx, 'bandpass', 7000 + note.tone * 3000, 0.9)
  band
    .connect(filter(ctx, 'highpass', 5000))
    .connect(amp)
    .connect(out)
  for (const ratio of [2, 3, 4.16, 5.43, 6.79, 8.21]) {
    const osc = ctx.createOscillator()
    osc.type = 'square'
    osc.frequency.value = 62 * ratio * (1 + note.tone * 0.3)
    osc.connect(band)
    osc.start(time)
    osc.stop(time + length + 0.02)
  }
}

/** A clap: three fast bursts of noise, then a tail. */
const clap: Voice = (ctx, out, time, note, kit) => {
  const tail = 0.12 + note.decay * 0.4
  const source = noise(ctx, kit, time, tail + 0.1)
  const amp = ctx.createGain()
  amp.gain.setValueAtTime(0, time)
  for (const offset of [0, 0.01, 0.021]) {
    amp.gain.setValueAtTime(1, time + offset)
    amp.gain.exponentialRampToValueAtTime(0.15, time + offset + 0.008)
  }
  amp.gain.setValueAtTime(0.8, time + 0.031)
  amp.gain.exponentialRampToValueAtTime(0.001, time + 0.031 + tail)
  source
    .connect(filter(ctx, 'bandpass', 1100 + note.tone * 1400, 1.1))
    .connect(amp)
    .connect(out)
}

/** A snare: noise for the wires and a short tone for the skin. */
const snare: Voice = (ctx, out, time, note, kit) => {
  const length = 0.08 + note.decay * 0.25
  const wires = noise(ctx, kit, time, length + 0.05)
  const wiresAmp = ctx.createGain()
  wiresAmp.gain.setValueAtTime(note.accent ? 0.9 : 0.65, time)
  wiresAmp.gain.exponentialRampToValueAtTime(0.001, time + length)
  wires
    .connect(filter(ctx, 'highpass', 1800))
    .connect(wiresAmp)
    .connect(out)
  const skin = ctx.createOscillator()
  skin.type = 'triangle'
  skin.frequency.setValueAtTime(330 + note.tone * 150, time)
  skin.frequency.exponentialRampToValueAtTime(170 + note.tone * 80, time + 0.05)
  const skinAmp = ctx.createGain()
  skinAmp.gain.setValueAtTime(0.6, time)
  skinAmp.gain.exponentialRampToValueAtTime(0.001, time + 0.09)
  skin.connect(skinAmp).connect(out)
  skin.start(time)
  skin.stop(time + 0.12)
}

/** A sweep: noise through a filter that climbs (or falls) for some bars. It leads into a new part. */
const sweep: Voice = (ctx, out, time, note, kit) => {
  const seconds = Math.max(0.2, note.seconds)
  const source = noise(ctx, kit, time, seconds + 0.1)
  const band = filter(ctx, 'bandpass', 300, 1.5 + note.res * 6)
  const [from, to] = note.down ? [9000, 250] : [250, 9000 + note.tone * 4000]
  band.frequency.setValueAtTime(from, time)
  band.frequency.exponentialRampToValueAtTime(to, time + seconds)
  const amp = ctx.createGain()
  const [quiet, loud] = [0.02, 0.6]
  amp.gain.setValueAtTime(note.down ? loud : quiet, time)
  amp.gain.exponentialRampToValueAtTime(note.down ? quiet : loud, time + seconds)
  amp.gain.linearRampToValueAtTime(0, time + seconds + 0.05)
  source.connect(band).connect(amp).connect(out)
}

/** An impact: a low boom and a long crash, for the first beat of a new part. */
const impact: Voice = (ctx, out, time, note, kit) => {
  const boom = ctx.createOscillator()
  boom.frequency.setValueAtTime(95, time)
  boom.frequency.exponentialRampToValueAtTime(30, time + 0.5)
  const boomAmp = ctx.createGain()
  boomAmp.gain.setValueAtTime(1, time)
  boomAmp.gain.exponentialRampToValueAtTime(0.001, time + 1.2 + note.decay)
  boom.connect(boomAmp).connect(out)
  boom.start(time)
  boom.stop(time + 2.4)
  const crash = noise(ctx, kit, time, 2.4)
  const crashAmp = ctx.createGain()
  crashAmp.gain.setValueAtTime(0.45, time)
  crashAmp.gain.exponentialRampToValueAtTime(0.001, time + 1.4 + note.decay)
  crash
    .connect(filter(ctx, 'highpass', 3200))
    .connect(crashAmp)
    .connect(out)
}

/** The kinds of instrument, by the first word of a band entry. */
export const VOICES: Record<string, Voice> = {
  kick,
  donk,
  sub,
  saw,
  acid,
  pluck,
  hat,
  ride,
  clap,
  snare,
  sweep,
  impact,
}

/** The octave that the scale degree 0 of each kind plays in, as the MIDI note of its C. */
export const OCTAVES: Record<string, number> = { donk: 36, sub: 24, saw: 60, acid: 36, pluck: 72, sample: 60 }

/** Stops each acid line. The engine calls it when the music stops. */
export function stopLines(kit: Kit, time: number): void {
  for (const line of kit.lines.values()) {
    line.amp.gain.cancelScheduledValues(time)
    line.amp.gain.setTargetAtTime(0, time, 0.02)
  }
}
