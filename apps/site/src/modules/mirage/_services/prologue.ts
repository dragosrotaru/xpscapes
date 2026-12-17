import type { Engine } from '../../../../../player/src/modules/audio/engine.ts'
import { hitAt, noteOf, numberOf, readInstrument } from '../../../../../player/src/modules/studio/live/band.ts'
import type { LiveEnv } from '../../../../../player/src/modules/studio/live/env.ts'
import { readPatch } from '../../../../../player/src/modules/studio/live/synth.ts'
import type { Sound } from '../../../../../../packages/scape-core/src/modules/scape/_domain/state.ts'

// All cues share the audio clock. A slow frame or a suspended tab must not cut the recording short.
export function prologue(
  audio: Engine,
  env: LiveEnv,
  sound: Sound,
  clip: AudioBuffer,
  caption: (line: number) => void,
  end: () => void,
) {
  const ctx = audio.ctx
  const at = ctx.currentTime + 0.08
  const scope = { signals: { step: 0, bars: 0 }, lookup: env.form }
  function cue(offset: number, run: () => void) {
    const clock = ctx.createConstantSource()
    clock.addEventListener('ended', run, { once: true })
    clock.start(at)
    clock.stop(at + offset)
  }
  const voice = readInstrument(env, 'prelude/voice')
  const bed = readInstrument(env, 'prelude/veil')
  if (!voice || !bed) throw Error('Missing opening instruments.')
  const patch = readPatch(env, bed.kind, scope)
  const hit = hitAt(bed, 0, scope)
  if (!patch || !hit) throw Error('Missing opening chord.')
  const value = (key: string) => numberOf(bed, key, 0, scope)
  audio.setStrip(bed.name, { level: value('level'), pan: value('pan'), hall: value('hall'), echo: 0, pump: 0 }, at)
  audio.playSynth(bed.name, at, noteOf(bed, hit, sound, 15 / sound.bpm, scope), patch, () => undefined)
  const sample = {
    level: numberOf(voice, 'level', 1, scope),
    rate: 1,
    from: 0,
    hall: numberOf(voice, 'hall', 0, scope),
    echo: 0,
    pump: false,
  }
  audio.playSample(clip, at, sample)

  // Only the last words feed the delay. Fade in the send just before the phrase.
  const start = Math.max(0, clip.duration - 2.18)
  const first = Math.floor(start * clip.sampleRate)
  const tail = ctx.createBuffer(clip.numberOfChannels, clip.length - first, clip.sampleRate)
  for (let channel = 0; channel < clip.numberOfChannels; channel++) {
    const data = tail.getChannelData(channel)
    data.set(clip.getChannelData(channel).subarray(first))
    for (let i = 0; i < Math.min(data.length, clip.sampleRate * 0.075); i++)
      data[i] = (data[i]! * i) / (clip.sampleRate * 0.075)
  }
  const echo = numberOf(voice, 'echo', 0, scope)
  for (let i = 1; i <= 4; i++) {
    const time = at + start + (i * 60) / sound.bpm
    const strip = 'tail/' + i
    audio.setStrip(strip, { level: echo ** i, pan: (i % 2 ? 1 : -1) * 0.42, hall: 0.55, echo: 0, pump: 0 }, time)
    audio.playSample(tail, time, sample, strip)
  }
  for (const [line, offset] of [1.08, 4.04, 5.21, 6.6].entries()) cue(offset, () => caption(line))
  cue(clip.duration, end)
}
