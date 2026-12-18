import type { Engine } from '../../../../../player/src/modules/audio/engine.ts'
import { hitAt, noteOf, numberOf, readInstrument } from '../../../../../player/src/modules/studio/live/band.ts'
import type { LiveEnv } from '../../../../../player/src/modules/studio/live/env.ts'
import { readPatch } from '../../../../../player/src/modules/studio/live/synth.ts'
import type { Sound } from '../../../../../../packages/scape-core/src/modules/scape/_domain/state.ts'

export const PROLOGUE_CAPTIONS = [1.08, 4.04, 5.21, 6.6] as const

const MONITOR_MS = 50
const SUSPENDED_GRACE_MS = 250
const STALLED_GRACE_MS = 1200
const MAX_FALLBACK_STEP_SECONDS = 0.25

export type PrologueOptions = {
  now?: () => number
  monitorMs?: number
  suspendedGraceMs?: number
  stalledGraceMs?: number
}

// All cues share the audio clock when running, and recover via wall time if mobile audio suspends or stalls.
export function prologue(
  audio: Engine,
  env: LiveEnv,
  sound: Sound,
  clip: AudioBuffer,
  caption: (line: number) => void,
  end: () => void,
  options: PrologueOptions = {},
): () => void {
  const ctx = audio.ctx
  const baseTime = Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0
  const at = baseTime + 0.08
  const duration = Math.max(0, Number.isFinite(clip.duration) ? clip.duration : 0)
  const scope = { signals: { step: 0, bars: 0 }, lookup: env.form }
  const clockNow = options.now ?? (() => performance.now())
  const monitorMs = options.monitorMs ?? MONITOR_MS
  const suspendedGraceMs = options.suspendedGraceMs ?? SUSPENDED_GRACE_MS
  const stalledGraceMs = options.stalledGraceMs ?? STALLED_GRACE_MS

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
  const voiceSource = audio.playSample(clip, at, sample)

  // Only the last words feed the delay. Fade in the send just before the phrase.
  const start = Math.max(0, duration - 2.18)
  const first = Math.floor(start * clip.sampleRate)
  if (clip.length > first && clip.numberOfChannels > 0) {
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
  }

  let done = false
  let nextCaption = 0
  let monitor: ReturnType<typeof setInterval> | undefined
  let deferredEnd: ReturnType<typeof setTimeout> | undefined
  const cueSources = new Set<ConstantSourceNode>()

  // WebKit/Safari skips unconnected ConstantSourceNodes; connect all cue clocks to a retained silent sink.
  let sink: GainNode | undefined
  if (typeof ctx.createGain === 'function' && ctx.destination) {
    sink = ctx.createGain()
    sink.gain.value = 0
    sink.connect(ctx.destination)
  }

  let lastWallAt = clockNow()
  let lastProgressAt = lastWallAt
  let lastAudioTime = baseTime
  let elapsed = 0
  let resumeNudged = false

  const onVisibilityChange = () => {
    if (done) return
    const now = clockNow()
    lastWallAt = now
    lastProgressAt = now
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') resumeNudged = false
  }

  function cleanup() {
    if (monitor !== undefined) {
      clearInterval(monitor)
      monitor = undefined
    }
    if (deferredEnd !== undefined) {
      clearTimeout(deferredEnd)
      deferredEnd = undefined
    }
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
    for (const source of cueSources) {
      try {
        source.stop()
      } catch {
        // Ignore already-stopped nodes.
      }
      try {
        source.disconnect()
      } catch {
        // Ignore already-disconnected nodes.
      }
    }
    cueSources.clear()
    if (sink) {
      try {
        sink.disconnect()
      } catch {
        // Ignore already-disconnected sink.
      }
      sink = undefined
    }
  }

  function emitCaption(line: number) {
    if (done) return
    while (nextCaption <= line && nextCaption < PROLOGUE_CAPTIONS.length) {
      const current = nextCaption
      nextCaption += 1
      caption(current)
    }
  }

  function finish() {
    if (done) return
    done = true
    cleanup()
    end()
  }

  function cancel() {
    if (done) return
    done = true
    cleanup()
  }

  function cue(offset: number, run: () => void) {
    if (!sink || typeof ctx.createConstantSource !== 'function') return
    try {
      const clock = ctx.createConstantSource()
      cueSources.add(clock)
      clock.connect(sink)
      clock.addEventListener(
        'ended',
        () => {
          cueSources.delete(clock)
          try {
            clock.disconnect()
          } catch {
            // Ignore disconnect errors after teardown.
          }
          if (!done) run()
        },
        { once: true },
      )
      clock.start(at)
      clock.stop(at + Math.max(0.001, offset))
    } catch {
      // The voice source ended listener and dual-clock monitor still deliver every cue.
    }
  }

  if (voiceSource && typeof voiceSource.addEventListener === 'function') {
    voiceSource.addEventListener(
      'ended',
      () => {
        if (!done) finish()
      },
      { once: true },
    )
  }

  if (duration <= 0) {
    deferredEnd = setTimeout(finish, 0)
    return cancel
  }

  for (const [line, offset] of PROLOGUE_CAPTIONS.entries()) {
    if (offset < duration) cue(offset, () => emitCaption(line))
  }
  cue(duration, finish)

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityChange)
  }

  function poll() {
    if (done) return
    const now = clockNow()
    const rawDt = Math.max(0, (now - lastWallAt) / 1000)
    const dt = Math.min(MAX_FALLBACK_STEP_SECONDS, rawDt)
    lastWallAt = now

    const audioTime = ctx.currentTime
    const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'

    if (Number.isFinite(audioTime) && audioTime > lastAudioTime + 0.0001) {
      lastAudioTime = audioTime
      lastProgressAt = now
      resumeNudged = false
      if (audioTime >= at) elapsed = Math.max(elapsed, audioTime - at)
    } else if (hidden) {
      // Keep the recording intact when the tab is backgrounded and audio pauses.
      lastProgressAt = now
    } else {
      if (Number.isFinite(audioTime) && audioTime >= at) elapsed = Math.max(elapsed, audioTime - at)
      const state = ctx.state as string | undefined
      if (state === 'closed') {
        finish()
        return
      }
      if (rawDt > 2) {
        // Give audio a fresh grace window after a main-thread sleep or tab resume.
        lastProgressAt = now
      } else {
        const suspended = state !== undefined && state !== 'running'
        if (suspended && !resumeNudged && typeof ctx.resume === 'function') {
          resumeNudged = true
          try {
            void Promise.resolve(ctx.resume()).catch(() => undefined)
          } catch {
            // Ignore resume errors outside a user gesture.
          }
        }
        const graceMs = suspended ? suspendedGraceMs : stalledGraceMs
        if (now - lastProgressAt >= graceMs) elapsed += dt
      }
    }

    while (nextCaption < PROLOGUE_CAPTIONS.length && PROLOGUE_CAPTIONS[nextCaption]! <= elapsed) {
      emitCaption(nextCaption)
    }
    if (elapsed >= duration) finish()
  }

  monitor = setInterval(poll, monitorMs)
  return cancel
}
