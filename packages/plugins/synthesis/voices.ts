/**
 * The sounds of the band: each function makes one note of one kind of instrument at an audio time.
 * A Scape plays them through entries under `band/` ([[../../../apps/player/src/modules/studio/live/band.ts]]).
 */

import type { Voice, VoiceSpec, Kit } from '../../scape-core/src/modules/scape/_domain/plugins.ts'
import { ringsVoiceSpec } from './rings-voice.ts'

const hz = (midi: number): number => 440 * 2 ** ((midi - 69) / 12)
const finite = (value: number, fallback: number): number => (Number.isFinite(value) ? value : fallback)
const clamp01 = (value: number): number => Math.min(1, Math.max(0, finite(value, 0)))
const safeHz = (midi: number): number => Math.min(18000, Math.max(20, hz(finite(midi, 60))))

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

/**
 * The growl: the bass of bass music. Two saws out of tune and a square under them go through a sharp filter.
 * The filter opens and closes `wobble` times in each beat, from the start of the note, so it keeps time.
 */
const growl: Voice = (ctx, out, time, note) => {
  const f = hz(note.midi)
  const length = note.stepSeconds * note.gate
  const release = 0.03 + note.decay * 0.3
  const end = time + length + release
  const base = 90 + note.tone ** 2 * 900
  const top = Math.min(12000, base * (note.accent ? 14 : 8))
  const lowpass = filter(ctx, 'lowpass', base, 1 + note.res * 14)
  if (note.parameters.wobble! > 0) {
    // The wobble: a sine on the frequency of the filter, from the bottom of its swing at the start of the note.
    const lfo = ctx.createOscillator()
    lfo.frequency.value = note.parameters.wobble! / (4 * note.stepSeconds)
    lfo.setPeriodicWave(ctx.createPeriodicWave(new Float32Array([0, -1]), new Float32Array([0, 0])))
    const depth = ctx.createGain()
    depth.gain.value = (top - base) / 2
    lowpass.frequency.value = (top + base) / 2
    lfo.connect(depth).connect(lowpass.frequency)
    lfo.start(time)
    lfo.stop(end + 0.02)
  } else {
    lowpass.frequency.setValueAtTime(top, time)
    lowpass.frequency.exponentialRampToValueAtTime(base * 1.5, time + 0.06 + note.decay * 0.4)
  }
  const amp = ctx.createGain()
  amp.gain.setValueAtTime(0, time)
  amp.gain.linearRampToValueAtTime(note.accent ? 0.9 : 0.75, time + 0.004)
  amp.gain.setValueAtTime(note.accent ? 0.9 : 0.75, time + length)
  amp.gain.exponentialRampToValueAtTime(0.001, end)
  const push = ctx.createGain()
  push.gain.value = 1 + note.drive * 4
  lowpass
    .connect(push)
    .connect(shaper(ctx, 0.3 + note.drive * 0.7))
    .connect(amp)
    .connect(out)
  for (const [type, ratio, cents, level] of [
    ['sawtooth', 1, -14, 0.4],
    ['sawtooth', 1, 14, 0.4],
    ['square', 0.5, 0, 0.45],
  ] as const) {
    const osc = ctx.createOscillator()
    osc.type = type
    osc.frequency.value = f * ratio
    osc.detune.value = cents
    const part = ctx.createGain()
    part.gain.value = level
    osc.connect(part).connect(lowpass)
    osc.start(time)
    osc.stop(end + 0.02)
  }
}

/**
 * The pad: a soft wide chord. Each note of the chord is three saws out of tune and a triangle, under a
 * dark filter that opens a little as the note comes in. `attack` makes it come in slowly.
 */
const pad: Voice = (ctx, out, time, note) => {
  const length = note.stepSeconds * note.gate
  const rise = 0.02 + note.parameters.attack! ** 2 * 4
  const release = 0.2 + note.decay * 3
  const cutoff = 300 + note.tone ** 2 * 5000
  const lowpass = filter(ctx, 'lowpass', cutoff * 0.5, 0.7 + note.res * 4)
  lowpass.frequency.setValueAtTime(cutoff * 0.5, time)
  lowpass.frequency.linearRampToValueAtTime(cutoff, time + rise + 0.3)
  const amp = ctx.createGain()
  amp.gain.setValueAtTime(0, time)
  amp.gain.linearRampToValueAtTime(0.8, time + rise)
  amp.gain.setValueAtTime(0.8, time + Math.max(length, rise))
  amp.gain.exponentialRampToValueAtTime(0.001, time + Math.max(length, rise) + release)
  lowpass.connect(amp).connect(out)
  const sides = [-0.8, 0.8].map((pan) => {
    const node = ctx.createStereoPanner()
    node.pan.value = pan
    node.connect(lowpass)
    return node
  })
  const notes = note.chord.length > 0 ? note.chord : [0]
  const each = 0.4 / Math.sqrt(notes.length)
  const stop = time + Math.max(length, rise) + release + 0.05
  notes.forEach((offset, n) => {
    ;[
      ['sawtooth', -9],
      ['sawtooth', 8],
      ['sawtooth', 0],
      ['triangle', -1200],
    ].forEach(([type, cents], i) => {
      const osc = ctx.createOscillator()
      osc.type = type as OscillatorType
      osc.frequency.value = hz(note.midi + offset)
      osc.detune.value = (cents as number) + (n % 2 === 0 ? 3 : -3)
      const part = ctx.createGain()
      part.gain.value = type === 'triangle' ? each * 0.8 : each * 0.45
      osc.connect(part).connect(sides[(i + n) % 2]!)
      osc.start(time)
      osc.stop(stop)
    })
  })
}

/**
 * The bell: two sines, where one bends the other at a ratio that is not whole, which rings like glass or
 * metal. `tone` gives more ring at the start. The game show's chime and a soft lead.
 */
const bell: Voice = (ctx, out, time, note) => {
  const f = hz(note.midi)
  const length = 0.4 + note.decay * 3.5
  const carrier = ctx.createOscillator()
  carrier.frequency.value = f
  const bender = ctx.createOscillator()
  bender.frequency.value = f * 3.5
  const depth = ctx.createGain()
  depth.gain.setValueAtTime(f * (0.5 + note.tone * 4) * (note.accent ? 1.5 : 1), time)
  depth.gain.exponentialRampToValueAtTime(f * 0.05, time + length * 0.6)
  bender.connect(depth).connect(carrier.frequency)
  const amp = ctx.createGain()
  amp.gain.setValueAtTime(0, time)
  amp.gain.linearRampToValueAtTime(note.accent ? 0.75 : 0.55, time + 0.003)
  amp.gain.exponentialRampToValueAtTime(0.001, time + length)
  carrier.connect(amp).connect(out)
  // A quiet octave over it, for the shine.
  const shine = ctx.createOscillator()
  shine.frequency.value = f * 2.0
  const shineAmp = ctx.createGain()
  shineAmp.gain.setValueAtTime(0.12, time)
  shineAmp.gain.exponentialRampToValueAtTime(0.001, time + length * 0.4)
  shine.connect(shineAmp).connect(out)
  for (const osc of [carrier, bender, shine]) {
    osc.start(time)
    osc.stop(time + length + 0.02)
  }
}

/**
 * The blip: a short square tone. With `tone` 0 it holds its pitch, like the beep of a truck that backs up.
 * More `tone` makes the pitch fall fast, which gives a zap or a click for glitches.
 */
const blip: Voice = (ctx, out, time, note) => {
  const f = hz(note.midi)
  const length = Math.max(0.008, note.stepSeconds * note.gate * (0.15 + note.decay * 0.85))
  const osc = ctx.createOscillator()
  osc.type = 'square'
  osc.frequency.setValueAtTime(f * (1 + note.tone * 7), time)
  osc.frequency.exponentialRampToValueAtTime(f * (1 - note.tone * 0.8), time + Math.max(0.01, length))
  const band = filter(ctx, 'bandpass', f * (1 + note.tone), 0.6 + note.res * 8)
  const amp = ctx.createGain()
  amp.gain.setValueAtTime(0, time)
  amp.gain.linearRampToValueAtTime(note.accent ? 0.8 : 0.55, time + 0.002)
  amp.gain.setValueAtTime(note.accent ? 0.8 : 0.55, time + length * 0.8)
  amp.gain.linearRampToValueAtTime(0, time + length)
  osc.connect(band).connect(shaper(ctx, note.drive)).connect(amp).connect(out)
  osc.start(time)
  osc.stop(time + length + 0.02)
}

/** Three vowels as the centres of their first three formants, in Hz: "oo", "ah", "ee". */
const VOWELS = [
  [300, 870, 2240],
  [730, 1090, 2440],
  [270, 2290, 3010],
] as const

/**
 * The vox: a voice with no words. A saw and a little noise go through the three formants of a vowel.
 * `tone` moves the vowel from "oo" (0) to "ah" (0.5) to "ee" (1). The pitch shakes a little, as a singer's does.
 */
const vox: Voice = (ctx, out, time, note, kit) => {
  const f = hz(note.midi)
  const length = note.stepSeconds * note.gate
  const rise = 0.01 + note.parameters.attack! ** 2 * 1.5
  const release = 0.08 + note.decay * 1.2
  const end = time + Math.max(length, rise) + release
  const place = Math.min(1, Math.max(0, note.tone)) * 2
  const low = Math.min(1, Math.floor(place))
  const mixAt = place - low
  const formants = VOWELS[low]!.map((centre, i) => centre + (VOWELS[low + 1]![i]! - centre) * mixAt)
  const amp = ctx.createGain()
  amp.gain.setValueAtTime(0, time)
  amp.gain.linearRampToValueAtTime(note.accent ? 0.9 : 0.7, time + rise)
  amp.gain.setValueAtTime(note.accent ? 0.9 : 0.7, time + Math.max(length, rise))
  amp.gain.exponentialRampToValueAtTime(0.001, end)
  amp.connect(out)
  const source = ctx.createGain()
  const osc = ctx.createOscillator()
  osc.type = 'sawtooth'
  osc.frequency.value = f
  const shake = ctx.createOscillator()
  shake.frequency.value = 5.2
  const shakeDepth = ctx.createGain()
  shakeDepth.gain.setValueAtTime(0, time)
  shakeDepth.gain.linearRampToValueAtTime(f * 0.012, time + 0.35)
  shake.connect(shakeDepth).connect(osc.frequency)
  osc.connect(source)
  const breath = noise(ctx, kit, time, end - time + 0.05)
  const breathAmp = ctx.createGain()
  breathAmp.gain.value = 0.08 + note.res * 0.3
  breath.connect(breathAmp).connect(source)
  formants.forEach((centre, i) => {
    const band = filter(ctx, 'bandpass', centre, 9 + i * 3)
    const gain = ctx.createGain()
    gain.gain.value = [1.6, 1.1, 0.6][i]!
    source.connect(band).connect(gain).connect(amp)
  })
  for (const node of [osc, shake]) {
    node.start(time)
    node.stop(end + 0.02)
  }
}

/**
 * Electric piano: warm sine fundamental with a fast-decaying FM bell tine, subtle tremolo, and soft preamp saturation.
 */
const rhodes: Voice = (ctx, out, time, note) => {
  const hold = Math.max(0.015, note.stepSeconds * note.gate)
  const release = 0.14 + note.decay * 1.6
  const end = time + hold + release
  const peak = note.accent ? 0.92 : 0.74
  const sum = ctx.createGain()
  const lowpass = filter(ctx, 'lowpass', 1600 + note.tone ** 2 * 6400, 0.7)
  const push = ctx.createGain()
  push.gain.value = 1 + note.drive * 2.2
  const tremolo = ctx.createGain()
  tremolo.gain.value = 0.92
  const lfo = ctx.createOscillator()
  lfo.frequency.value = 4.6
  const lfoDepth = ctx.createGain()
  lfoDepth.gain.value = 0.08
  lfo.connect(lfoDepth).connect(tremolo.gain)
  lfo.start(time)
  lfo.stop(end + 0.02)
  const amp = ctx.createGain()
  amp.gain.setValueAtTime(0, time)
  amp.gain.linearRampToValueAtTime(peak, time + 0.004)
  amp.gain.exponentialRampToValueAtTime(Math.max(0.08, peak * 0.45), time + hold)
  amp.gain.exponentialRampToValueAtTime(0.001, end)
  sum
    .connect(lowpass)
    .connect(push)
    .connect(shaper(ctx, 0.15 + note.drive * 0.75))
    .connect(tremolo)
    .connect(amp)
    .connect(out)
  const notes = note.chord.length > 0 ? note.chord : [0]
  const each = 0.62 / Math.sqrt(notes.length)
  const tineDecay = 0.045 + note.decay * 0.14
  for (const offset of notes) {
    const f = hz(note.midi + offset)
    const carrier = ctx.createOscillator()
    carrier.frequency.value = f
    const tine = ctx.createOscillator()
    tine.frequency.value = Math.min(16000, f * 7)
    const tineDepth = ctx.createGain()
    tineDepth.gain.setValueAtTime(f * (0.35 + note.tone * 2.4) * (note.accent ? 1.35 : 1), time)
    tineDepth.gain.exponentialRampToValueAtTime(Math.max(0.01, f * 0.02), time + tineDecay)
    tine.connect(tineDepth).connect(carrier.frequency)
    const part = ctx.createGain()
    part.gain.value = each
    carrier.connect(part).connect(sum)
    // Gentle second harmonic for woody electric-piano midrange warmth.
    const warmth = ctx.createOscillator()
    warmth.frequency.value = Math.min(18000, f * 2)
    const warmthAmp = ctx.createGain()
    warmthAmp.gain.setValueAtTime(each * (0.12 + note.tone * 0.2), time)
    warmthAmp.gain.exponentialRampToValueAtTime(0.001, time + Math.min(hold + release, 0.18 + note.decay * 0.55))
    warmth.connect(warmthAmp).connect(sum)
    for (const osc of [carrier, tine, warmth]) {
      osc.start(time)
      osc.stop(end + 0.02)
    }
  }
}

/**
 * Drawbar harmonic organ: additive 1x/2x/3x/4x sine harmonics with tone-controlled brightness and stereo detune chorus.
 */
const organ: Voice = (ctx, out, time, note) => {
  const hold = Math.max(0.015, note.stepSeconds * note.gate)
  const release = 0.03 + note.decay * 0.45
  const end = time + hold + release
  const cutoff = 650 + note.tone ** 2 * 9500
  const lowpass = filter(ctx, 'lowpass', cutoff, 0.7 + note.res * 7)
  const peak = note.accent ? 0.88 : 0.72
  const amp = ctx.createGain()
  amp.gain.setValueAtTime(0, time)
  amp.gain.linearRampToValueAtTime(peak, time + 0.008)
  amp.gain.setValueAtTime(peak, time + hold)
  amp.gain.exponentialRampToValueAtTime(0.001, end)
  lowpass.connect(amp).connect(out)
  const sides = [-0.55, 0.55].map((pan) => {
    const node = ctx.createStereoPanner()
    node.pan.value = pan
    node.connect(lowpass)
    return node
  })
  const notes = note.chord.length > 0 ? note.chord : [0]
  const each = 0.42 / Math.sqrt(notes.length)
  const partials = [
    [1, 0.52, 0.0, -6, 0],
    [1, 0.52, 0.0, 6, 1],
    [2, 0.2, 0.2, 5, 0],
    [2, 0.2, 0.2, -5, 1],
    [3, 0.08, 0.26, -4, 0],
    [4, 0.04, 0.24, 4, 1],
  ] as const
  notes.forEach((offset, n) => {
    const f = hz(note.midi + offset)
    for (const [ratio, baseLevel, brightLevel, cents, side] of partials) {
      const osc = ctx.createOscillator()
      osc.frequency.value = Math.min(18000, f * ratio)
      osc.detune.value = cents + (n % 2 === 0 ? 1.5 : -1.5)
      const part = ctx.createGain()
      part.gain.value = each * (baseLevel + note.tone * brightLevel)
      osc.connect(part).connect(sides[(side + n) % 2]!)
      osc.start(time)
      osc.stop(end + 0.02)
    }
  })
}

/**
 * Rimshot / woodblock: high-Q resonant bandpass click paired with a short woody pitched knock.
 */
const rim: Voice = (ctx, out, time, note, kit) => {
  const length = 0.03 + note.decay * 0.14
  const level = note.accent ? 0.95 : 0.78
  const bus = ctx.createGain()
  const push = ctx.createGain()
  push.gain.value = 1 + note.drive * 2.5
  bus
    .connect(push)
    .connect(shaper(ctx, 0.15 + note.drive * 0.85))
    .connect(out)
  const clickLength = Math.min(0.035, 0.012 + note.decay * 0.02)
  const click = noise(ctx, kit, time, clickLength + 0.015)
  const clickAmp = ctx.createGain()
  clickAmp.gain.setValueAtTime(level * 0.9, time)
  clickAmp.gain.exponentialRampToValueAtTime(0.001, time + clickLength)
  click
    .connect(filter(ctx, 'bandpass', 1650 + note.tone * 2800, 7 + note.tone * 5))
    .connect(clickAmp)
    .connect(bus)
  const bodyFreq = 380 + note.tone * 540
  const body = ctx.createOscillator()
  body.type = 'triangle'
  body.frequency.setValueAtTime(bodyFreq * 1.35, time)
  body.frequency.exponentialRampToValueAtTime(bodyFreq, time + 0.012)
  const bodyAmp = ctx.createGain()
  bodyAmp.gain.setValueAtTime(level * 0.85, time)
  bodyAmp.gain.exponentialRampToValueAtTime(0.001, time + length)
  body
    .connect(filter(ctx, 'bandpass', bodyFreq * 1.15, 4.5))
    .connect(bodyAmp)
    .connect(bus)
  const knock = ctx.createOscillator()
  knock.frequency.setValueAtTime(bodyFreq * 2.42, time)
  knock.frequency.exponentialRampToValueAtTime(bodyFreq * 2.15, time + 0.015)
  const knockAmp = ctx.createGain()
  knockAmp.gain.setValueAtTime(level * 0.45, time)
  knockAmp.gain.exponentialRampToValueAtTime(0.001, time + length * 0.65)
  knock.connect(knockAmp).connect(bus)
  for (const osc of [body, knock]) {
    osc.start(time)
    osc.stop(time + length + 0.02)
  }
}

/**
 * Pitched tom: sine body with an exponential pitch drop, punchy stick/skin transient, and drive saturation.
 */
const tom: Voice = (ctx, out, time, note, kit) => {
  const f = Math.max(36, hz(note.midi))
  const length = 0.14 + note.decay * 0.65
  const level = note.accent ? 0.98 : 0.82
  const bus = ctx.createGain()
  const push = ctx.createGain()
  push.gain.value = 1 + note.drive * 2.8
  bus
    .connect(push)
    .connect(shaper(ctx, 0.1 + note.drive * 0.9))
    .connect(out)
  const body = ctx.createOscillator()
  body.frequency.setValueAtTime(Math.min(18000, f * (1.8 + note.tone * 2.2)), time)
  body.frequency.exponentialRampToValueAtTime(Math.min(18000, f * 1.15), time + 0.028)
  body.frequency.exponentialRampToValueAtTime(f, time + 0.09 + note.decay * 0.06)
  const bodyAmp = ctx.createGain()
  bodyAmp.gain.setValueAtTime(0, time)
  bodyAmp.gain.linearRampToValueAtTime(level, time + 0.002)
  bodyAmp.gain.exponentialRampToValueAtTime(0.001, time + length)
  body.connect(bodyAmp).connect(bus)
  const skin = ctx.createOscillator()
  skin.type = 'triangle'
  skin.frequency.setValueAtTime(Math.min(18000, f * 2.1), time)
  skin.frequency.exponentialRampToValueAtTime(Math.min(18000, f * 1.5), time + 0.025)
  const skinAmp = ctx.createGain()
  skinAmp.gain.setValueAtTime(level * (0.25 + note.tone * 0.35), time)
  skinAmp.gain.exponentialRampToValueAtTime(0.001, time + 0.045)
  skin.connect(skinAmp).connect(bus)
  const slap = noise(ctx, kit, time, 0.025)
  const slapAmp = ctx.createGain()
  slapAmp.gain.setValueAtTime(level * (0.2 + note.tone * 0.3), time)
  slapAmp.gain.exponentialRampToValueAtTime(0.001, time + 0.018)
  slap
    .connect(filter(ctx, 'bandpass', 900 + note.tone * 2600, 1.4))
    .connect(slapAmp)
    .connect(bus)
  for (const osc of [body, skin]) {
    osc.start(time)
    osc.stop(time + length + 0.02)
  }
}

/**
 * Brass stab: detuned dual-saw voice with lip-attack filter swell and subtle pitch settling. Supports `:chord`.
 */
const brass: Voice = (ctx, out, time, note) => {
  const start = Math.max(0, finite(time, 0))
  const tone = clamp01(note.tone)
  const decay = clamp01(note.decay)
  const res = clamp01(note.res)
  const hold = Math.max(0.015, Math.max(0.01, finite(note.stepSeconds, 0.125)) * Math.max(0.05, finite(note.gate, 1)))
  const attackTime = 0.022 + (1 - tone) * 0.038
  const sustainEnd = Math.max(hold, attackTime)
  const release = 0.07 + decay * 0.55
  const end = start + sustainEnd + release
  const peak = note.accent ? 0.92 : 0.76
  const baseCutoff = 260 + tone ** 2 * 1800
  const peakCutoff = Math.min(16000, baseCutoff * (note.accent ? 5.2 : 3.6))
  const sustainCutoff = Math.max(220, Math.min(peakCutoff, baseCutoff * 2.1))
  const lowpass = filter(ctx, 'lowpass', baseCutoff, 0.85 + res * 6.5)
  lowpass.frequency.setValueAtTime(baseCutoff, start)
  lowpass.frequency.exponentialRampToValueAtTime(peakCutoff, start + attackTime + 0.025)
  lowpass.frequency.exponentialRampToValueAtTime(sustainCutoff, start + Math.max(hold, attackTime + 0.08))
  const amp = ctx.createGain()
  amp.gain.setValueAtTime(0, start)
  amp.gain.linearRampToValueAtTime(peak, start + attackTime)
  if (sustainEnd > attackTime + 0.001) {
    amp.gain.linearRampToValueAtTime(peak * 0.88, start + sustainEnd)
  }
  amp.gain.exponentialRampToValueAtTime(0.001, end)
  lowpass.connect(amp).connect(out)
  const sides = [-0.45, 0.45].map((pan) => {
    const node = ctx.createStereoPanner()
    node.pan.value = pan
    node.connect(lowpass)
    return node
  })
  const nodes: AudioNode[] = [lowpass, amp, ...sides]
  const notes = note.chord.length > 0 ? note.chord : [0]
  const each = 0.55 / Math.sqrt(notes.length)
  const baseMidi = finite(note.midi, 48)
  let lastOsc: OscillatorNode | undefined
  for (const offset of notes) {
    const f = safeHz(baseMidi + finite(offset, 0))
    for (const [cents, side] of [
      [-10, 0],
      [10, 1],
    ] as const) {
      const osc = ctx.createOscillator()
      osc.type = 'sawtooth'
      osc.frequency.setValueAtTime(Math.max(20, f * 0.985), start)
      osc.frequency.exponentialRampToValueAtTime(f, start + 0.028)
      osc.detune.value = cents
      const part = ctx.createGain()
      part.gain.value = each * 0.5
      osc.connect(part).connect(sides[side]!)
      osc.start(start)
      osc.stop(end + 0.02)
      nodes.push(osc, part)
      lastOsc = osc
    }
  }
  if (lastOsc) cleanupOnEnd(lastOsc, nodes)
}

/**
 * Marimba: tuned wooden bar with sine fundamental, 4th harmonic overtone, and crisp mallet click. Supports `:chord`.
 */
const marimba: Voice = (ctx, out, time, note, kit) => {
  const start = Math.max(0, finite(time, 0))
  const tone = clamp01(note.tone)
  const decay = clamp01(note.decay)
  const drive = clamp01(note.drive)
  const length = 0.14 + decay * 0.72
  const end = start + length
  const peak = note.accent ? 0.94 : 0.78
  const bus = ctx.createGain()
  const push = ctx.createGain()
  push.gain.value = 1 + drive * 2.2
  const sat = shaper(ctx, 0.08 + drive * 0.75)
  bus.connect(push).connect(sat).connect(out)
  const clickLen = 0.014
  const mallet = noise(ctx, kit, start, clickLen + 0.01)
  const malletFilter = filter(ctx, 'bandpass', 2200 + tone * 3400, 2.4)
  const malletAmp = ctx.createGain()
  malletAmp.gain.setValueAtTime(peak * (0.16 + tone * 0.28), start)
  malletAmp.gain.exponentialRampToValueAtTime(0.001, start + clickLen)
  mallet.connect(malletFilter).connect(malletAmp).connect(bus)
  const nodes: AudioNode[] = [bus, push, sat, mallet, malletFilter, malletAmp]
  const notes = note.chord.length > 0 ? note.chord : [0]
  const each = peak * (0.72 / Math.sqrt(notes.length))
  const baseMidi = finite(note.midi, 60)
  const overtoneEnd = start + Math.max(0.025, length * (0.18 + tone * 0.22))
  let lastOsc: OscillatorNode | undefined
  for (const offset of notes) {
    const f = safeHz(baseMidi + finite(offset, 0))
    const fund = ctx.createOscillator()
    fund.type = 'sine'
    fund.frequency.value = f
    const fundAmp = ctx.createGain()
    fundAmp.gain.setValueAtTime(0, start)
    fundAmp.gain.linearRampToValueAtTime(each, start + 0.002)
    fundAmp.gain.exponentialRampToValueAtTime(0.001, end)
    fund.connect(fundAmp).connect(bus)
    const overtone = ctx.createOscillator()
    overtone.type = 'sine'
    overtone.frequency.value = Math.min(18000, f * 4)
    const overtoneAmp = ctx.createGain()
    overtoneAmp.gain.setValueAtTime(0, start)
    overtoneAmp.gain.linearRampToValueAtTime(each * (0.14 + tone * 0.36), start + 0.0015)
    overtoneAmp.gain.exponentialRampToValueAtTime(0.001, overtoneEnd)
    overtone.connect(overtoneAmp).connect(bus)
    for (const osc of [fund, overtone]) {
      osc.start(start)
      osc.stop(end + 0.02)
    }
    nodes.push(fund, fundAmp, overtone, overtoneAmp)
    lastOsc = fund
  }
  if (lastOsc) cleanupOnEnd(lastOsc, nodes)
}

/**
 * Groove shaker: bandpass-filtered noise burst with a soft attack/decay envelope.
 */
const shaker: Voice = (ctx, out, time, note, kit) => {
  const start = Math.max(0, finite(time, 0))
  const tone = clamp01(note.tone)
  const decay = clamp01(note.decay)
  const attackTime = 0.012 + decay * 0.018
  const tail = 0.035 + decay * 0.14
  const length = attackTime + tail
  const peak = note.accent ? 0.85 : 0.58
  const source = noise(ctx, kit, start, length + 0.03)
  const high = filter(ctx, 'highpass', 2800, 0.7)
  const band = filter(ctx, 'bandpass', 5200 + tone * 4800, 2.2 + tone * 1.4)
  const amp = ctx.createGain()
  amp.gain.setValueAtTime(0.001, start)
  amp.gain.linearRampToValueAtTime(peak, start + attackTime)
  amp.gain.exponentialRampToValueAtTime(0.001, start + length)
  source.connect(high).connect(band).connect(amp).connect(out)
  cleanupOnEnd(source, [source, high, band, amp])
}

/**
 * Arp lead: crystalline triangle carrier with decaying FM shimmer and octave sparkle. Supports `:chord`.
 */
const arp: Voice = (ctx, out, time, note) => {
  const start = Math.max(0, finite(time, 0))
  const tone = clamp01(note.tone)
  const decay = clamp01(note.decay)
  const drive = clamp01(note.drive)
  const hold = Math.max(0.015, Math.max(0.01, finite(note.stepSeconds, 0.125)) * Math.max(0.05, finite(note.gate, 1)))
  const release = 0.06 + decay * 0.48
  const end = start + hold + release
  const peak = note.accent ? 0.9 : 0.72
  const sum = ctx.createGain()
  const brightness = filter(ctx, 'lowpass', 1800 + tone ** 2 * 11000, 0.85)
  const push = ctx.createGain()
  push.gain.value = 1 + drive * 2
  const sat = shaper(ctx, 0.08 + drive * 0.7)
  const amp = ctx.createGain()
  amp.gain.setValueAtTime(0, start)
  amp.gain.linearRampToValueAtTime(peak, start + 0.003)
  amp.gain.exponentialRampToValueAtTime(Math.max(0.06, peak * 0.42), start + hold)
  amp.gain.exponentialRampToValueAtTime(0.001, end)
  sum.connect(brightness).connect(push).connect(sat).connect(amp).connect(out)
  const nodes: AudioNode[] = [sum, brightness, push, sat, amp]
  const notes = note.chord.length > 0 ? note.chord : [0]
  const each = 0.56 / Math.sqrt(notes.length)
  const baseMidi = finite(note.midi, 72)
  const fmDecay = Math.min(hold + release, 0.04 + decay * 0.16)
  const shimmerDecay = Math.min(hold + release, 0.09 + decay * 0.35)
  let lastOsc: OscillatorNode | undefined
  for (const offset of notes) {
    const f = safeHz(baseMidi + finite(offset, 0))
    const carrier = ctx.createOscillator()
    carrier.type = 'triangle'
    carrier.frequency.value = f
    const mod = ctx.createOscillator()
    mod.type = 'sine'
    mod.frequency.value = Math.min(18000, f * 3)
    const modDepth = ctx.createGain()
    modDepth.gain.setValueAtTime(f * (0.2 + tone * 2.2) * (note.accent ? 1.35 : 1), start)
    modDepth.gain.exponentialRampToValueAtTime(Math.max(0.01, f * 0.04), start + fmDecay)
    mod.connect(modDepth).connect(carrier.frequency)
    const part = ctx.createGain()
    part.gain.value = each
    carrier.connect(part).connect(sum)
    const shimmer = ctx.createOscillator()
    shimmer.type = 'sine'
    shimmer.frequency.value = Math.min(18000, f * 2)
    shimmer.detune.value = 5
    const shimmerAmp = ctx.createGain()
    shimmerAmp.gain.setValueAtTime(each * (0.12 + tone * 0.24), start)
    shimmerAmp.gain.exponentialRampToValueAtTime(0.001, start + shimmerDecay)
    shimmer.connect(shimmerAmp).connect(sum)
    for (const osc of [carrier, mod, shimmer]) {
      osc.start(start)
      osc.stop(end + 0.02)
    }
    nodes.push(carrier, mod, modDepth, part, shimmer, shimmerAmp)
    lastOsc = carrier
  }
  if (lastOsc) cleanupOnEnd(lastOsc, nodes)
}

const attack = { key: 'attack', min: 0, max: 1, fallback: 0.3 }
export const voices: Record<string, VoiceSpec> = {
  growl: {
    play: growl,
    base: 36,
    track: 'bass',
    controls: ['gate', 'tone', 'decay', 'drive', 'res'],
    parameters: [{ key: 'wobble', min: 0, max: 16, fallback: 0 }],
  },
  pad: { play: pad, base: 48, track: 'lyre', controls: ['gate', 'tone', 'decay', 'res'], parameters: [attack] },
  bell: { play: bell, base: 72, track: 'lyre', controls: ['tone', 'decay'] },
  blip: { play: blip, base: 84, track: 'hat', controls: ['gate', 'tone', 'decay', 'drive', 'res'] },
  vox: { play: vox, base: 60, track: 'lyre', controls: ['gate', 'tone', 'decay', 'res'], parameters: [attack] },
  rhodes: { play: rhodes, base: 60, track: 'lyre', controls: ['gate', 'tone', 'decay', 'drive'] },
  organ: { play: organ, base: 48, track: 'lyre', controls: ['gate', 'tone', 'decay', 'res'] },
  rim: { play: rim, controls: ['tone', 'decay', 'drive'] },
  tom: { play: tom, base: 48, controls: ['tone', 'decay', 'drive'] },
  brass: { play: brass, base: 48, track: 'lyre', controls: ['gate', 'tone', 'decay', 'res'] },
  marimba: { play: marimba, base: 60, track: 'lyre', controls: ['tone', 'decay', 'drive'] },
  shaker: { play: shaker, controls: ['tone', 'decay'] },
  arp: { play: arp, base: 72, track: 'lyre', controls: ['gate', 'tone', 'decay', 'drive'] },
  kick: { play: kick, controls: ['tone', 'decay', 'drive'] },
  donk: { play: donk, base: 36, controls: ['tone', 'decay', 'drive'] },
  sub: { play: sub, base: 24, controls: ['gate', 'drive'] },
  saw: { play: saw, base: 60, controls: ['gate', 'tone', 'decay', 'res'] },
  acid: { play: acid, base: 36, controls: ['gate', 'tone', 'decay', 'res'] },
  pluck: { play: pluck, base: 72, controls: ['tone', 'decay', 'res'] },
  hat: { play: hat, controls: ['tone', 'decay'] },
  ride: { play: ride, controls: ['tone', 'decay'] },
  clap: { play: clap, controls: ['tone', 'decay'] },
  snare: { play: snare, controls: ['tone', 'decay'] },
  sweep: { play: sweep, controls: ['tone', 'res', 'bars', 'down'] },
  impact: { play: impact, controls: ['decay'] },
  rings: ringsVoiceSpec,
}

/** Stops each acid line. The engine calls it when the music stops. */
export function stopLines(kit: Kit, time: number): void {
  for (const line of kit.lines.values()) {
    line.amp.gain.cancelScheduledValues(time)
    line.amp.gain.setTargetAtTime(0, time, 0.02)
  }
}
