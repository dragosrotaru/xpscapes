import { REST } from '@xpscapes/scape-core/lisp/eval'
import { ROLL_ROWS, STEPS, TRACKS } from '@xpscapes/scape-core/scape/state'
import type { Message } from '../../../lib/bus.ts'
import { stepSignals } from '../../audio/_domain/transport.ts'
import { Engine, type Tick } from '../../audio/engine.ts'
import { surfaceOf } from '../../studio/control/surface.ts'
import { BAND, hitAt, inPart, noteOf, numberOf, readInstrument, TRACK_OF } from '../../studio/live/band.ts'
import type { LiveEnv } from '../../studio/live/env.ts'
import { PLAYERS, playerNumber, playerStarts, readPlayer, voiceOf } from '../../studio/live/players.ts'
import { readSong, sceneOfPart, songNumbers } from '../../studio/live/song.ts'
import { isDrum, readSound, slotOf, stepOf } from '../../studio/live/sound.ts'
import { readPatch } from '../../studio/live/synth.ts'
import { buildClipTimeline, type ClipFps } from '../_domain/timeline.ts'
import { cloneLiveEnv } from './env-clone.ts'

export const DEFAULT_EXPORT_SAMPLE_RATE = 48_000

export type RecordedMessage = {
  /** Virtual clip timestamp in milliseconds (`tick.time * 1000`). */
  readonly at: number
  readonly message: Message
}

export type RecordedWordChange = {
  /** Virtual clip timestamp in milliseconds (`tick.time * 1000`). */
  readonly at: number
  readonly name: 'scene' | 'look/change' | 'look/palette'
  readonly value: string
}

export type OfflineAudioRenderOptions = {
  durationSeconds: number
  fps?: ClipFps
  startStep?: number
  sampleRate?: number
  seed?: number
  signal?: AbortSignal
  onProgress?: (fraction: number) => void
}

export type OfflineAudioRenderResult = {
  readonly left: Float32Array<ArrayBuffer>
  readonly right: Float32Array<ArrayBuffer>
  readonly sampleRate: number
  readonly durationSeconds: number
  readonly bpm: number
  readonly swing: number
  readonly startStep: number
  readonly hasAudio: boolean
  readonly ticks: readonly Tick[]
  readonly messages: readonly RecordedMessage[]
  readonly wordChanges: readonly RecordedWordChange[]
}

export function createAbortError(): Error {
  if (typeof DOMException !== 'undefined') return new DOMException('Clip export cancelled.', 'AbortError')
  const error = new Error('Clip export cancelled.')
  error.name = 'AbortError'
  return error
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createAbortError()
}

function createOfflineAudioContext(sampleRate: number, length: number): OfflineAudioContext {
  const Ctor =
    globalThis.OfflineAudioContext ??
    (globalThis as typeof globalThis & { webkitOfflineAudioContext?: typeof OfflineAudioContext })
      .webkitOfflineAudioContext
  if (!Ctor) throw new Error('OfflineAudioContext is unavailable in this browser.')
  return new Ctor(2, length, sampleRate)
}

function startOfflineRendering(ctx: OfflineAudioContext): Promise<AudioBuffer> {
  return new Promise<AudioBuffer>((resolve, reject) => {
    try {
      const result = ctx.startRendering()
      if (result && typeof (result as Promise<AudioBuffer>).then === 'function') {
        ;(result as Promise<AudioBuffer>).then(resolve, reject)
        return
      }
      ctx.oncomplete = (event) => resolve(event.renderedBuffer)
    } catch (error) {
      reject(error)
    }
  })
}

async function preloadSamples(
  ctx: BaseAudioContext,
  env: LiveEnv,
  signal?: AbortSignal,
): Promise<Map<string, AudioBuffer>> {
  const buffers = new Map<string, AudioBuffer>()
  const names = typeof env.soundNames === 'function' ? env.soundNames() : []
  if (names.length === 0) return buffers

  const decodedByUrl = new Map<string, AudioBuffer | null>()
  for (const name of names) {
    throwIfAborted(signal)
    const url = env.media(name, 'sound')?.url
    if (!url) continue
    if (decodedByUrl.has(url)) {
      const cached = decodedByUrl.get(url)
      if (cached) buffers.set(name, cached)
      continue
    }
    try {
      const response = await fetch(url, signal ? { signal } : undefined)
      if (!response.ok) {
        decodedByUrl.set(url, null)
        continue
      }
      const data = await response.arrayBuffer()
      throwIfAborted(signal)
      const decoded = await ctx.decodeAudioData(data)
      decodedByUrl.set(url, decoded)
      buffers.set(name, decoded)
    } catch (error) {
      if (signal?.aborted) throw createAbortError()
      decodedByUrl.set(url, null)
      void error
    }
  }
  return buffers
}

/**
 * Deterministically renders stereo PCM audio for a Scape snapshot on an `OfflineAudioContext` over
 * `[0, durationSeconds)` starting at `startStep`, scheduling every step through the exact same
 * `Engine` / `Synth` / `VOICES` / track / player / band / song rules as live Studio playback, and
 * recording every visual `Message` and scene/palette journey transition with its exact virtual timestamp.
 */
export async function renderOfflineAudio(
  sourceEnv: LiveEnv,
  options: OfflineAudioRenderOptions,
): Promise<OfflineAudioRenderResult> {
  const {
    durationSeconds,
    fps = 30,
    startStep = 0,
    sampleRate = DEFAULT_EXPORT_SAMPLE_RATE,
    seed,
    signal,
    onProgress,
  } = options

  throwIfAborted(signal)
  if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
    throw new RangeError(`Invalid export sampleRate: ${sampleRate}.`)
  }

  const cloned = await cloneLiveEnv(sourceEnv)
  try {
    const env = cloned.env
    const initialPos = stepSignals(startStep)
    const initialScope: Record<string, number> = { ...initialPos, playing: 1, real: 0, time: 0 }
    const initialSong = readSong(env)
    songNumbers(initialSong, initialPos.bars, initialScope)

    let sound = readSound(env, initialScope)
    // Validate duration/fps/bpm/swing/startStep via the pure timeline domain module.
    const baseTimeline = buildClipTimeline({
      durationSeconds,
      fps,
      bpm: sound.bpm,
      swing: sound.swing,
      startStep,
    })

    const surface = surfaceOf(env, slotOf(env, initialScope))
    const hasAudio = surface.audio
    const scenes = surface.scenes
    const totalFrames = Math.round(durationSeconds * sampleRate)

    throwIfAborted(signal)
    onProgress?.(0.05)

    const ctx = createOfflineAudioContext(sampleRate, totalFrames)
    const samples = await preloadSamples(ctx, env, signal)
    throwIfAborted(signal)
    onProgress?.(0.2)

    const engine = Engine.createOffline(ctx, sound, { seed, pad: hasAudio })
    let soundKey = JSON.stringify(sound)
    let journeyPart: string | undefined

    const ticks: Tick[] = []
    const messages: RecordedMessage[] = []
    const wordChanges: RecordedWordChange[] = []

    const advanceAutoScene = (at: number): void => {
      if (scenes.length === 0) return
      const current = env.word('scene', '')
      const nextScene = scenes[(scenes.indexOf(current) + 1) % scenes.length]!
      env.playWord('scene', nextScene)
      wordChanges.push({ at, name: 'scene', value: nextScene })
    }

    let constantTempo = true
    let gridTime = 0
    for (let offset = 0; ; offset += 1) {
      const step = startStep + offset
      const stepSeconds = 60 / sound.bpm / 4
      const time = gridTime + (step % 2 === 1 ? sound.swing * stepSeconds * 0.5 : 0)
      if (time >= durationSeconds) break

      const tick: Tick = { step, time, stepSeconds }
      ticks.push(tick)

      const pos = stepSignals(step)
      const index = pos.step
      const scope: Record<string, number> = {
        ...pos,
        playing: 1,
        bpm: sound.bpm,
        real: time,
        time,
      }

      const song = readSong(env)
      songNumbers(song, step / STEPS, scope)

      const at = time * 1000
      if (index === 0) {
        const every = Math.round(env.number('look/auto', scope, 0))
        const bar = step / STEPS
        if (every > 0 && bar > 0 && bar % every === 0) advanceAutoScene(at)
      }

      const nextSound = readSound(env, scope)
      const nextKey = JSON.stringify(nextSound)
      if (nextKey !== soundKey) {
        const tempoChanged = nextSound.bpm !== sound.bpm
        if (tempoChanged || nextSound.swing !== sound.swing) constantTempo = false
        sound = nextSound
        soundKey = nextKey
        engine.setSound(sound, time)
        if (tempoChanged) {
          messages.push({
            at,
            message: { type: 'transport', playing: true, paused: false, bpm: sound.bpm, step },
          })
        }
      }

      messages.push({ at, message: { type: 'step', step, at } })

      const currentSlot = slotOf(env, scope)
      for (const track of TRACKS) {
        if (sound.mutes[track]) continue
        const value = stepOf(env, currentSlot, track, index, scope)
        if (value === REST) continue
        const voice = voiceOf(env, track)
        engine.trigger(track, time, stepSeconds, value, voice ? samples.get(voice) : undefined)
        messages.push({
          at,
          message: { type: 'hit', track, at, note: isDrum(track) ? 0 : value / (ROLL_ROWS - 1) },
        })
      }

      const bar = Math.floor(step / STEPS)
      const here = { signals: scope, lookup: env.form }
      for (const name of env.names(PLAYERS)) {
        const player = readPlayer(env, name)
        if (!player || env.number(`mute/${name}`, scope, 0) > 0.5) continue
        try {
          if (!playerStarts(player, index, bar, here)) continue
          const buffer = samples.get(player.sound)
          if (!buffer) continue
          const number = (key: string, fallback: number): number => playerNumber(player, key, fallback, here)
          const unit = (key: string, fallback: number): number => Math.min(1, Math.max(0, number(key, fallback)))
          const loop = number('loop', 0)
          const fit = loop > 0 ? buffer.duration / (loop * STEPS * stepSeconds) : 1
          engine.playSample(buffer, time, {
            level: unit('level', 0.8) * env.number(`level/${name}`, scope, 1),
            rate: fit * 2 ** (number('pitch', 0) / 12),
            hall: unit('hall', 0.2),
            echo: unit('echo', 0),
            from: unit('from', 0),
            pump: number('pump', 0) > 0.5,
            choke: loop > 0 ? name : undefined,
          })
          messages.push({ at, message: { type: 'play', name, at } })
        } catch {
          // A faulty player entry does not abort clip export.
        }
      }

      const part = song.find((item) => (scope[item.name] ?? 0) > 0.5)?.name
      if (part !== undefined && part !== journeyPart) {
        journeyPart = part
        const next = sceneOfPart(env, part)
        if (next) {
          if (env.word('scene', '') !== next.scene) {
            if (next.change) {
              env.playWord('look/change', next.change)
              wordChanges.push({ at, name: 'look/change', value: next.change })
            }
            env.playWord('scene', next.scene)
            wordChanges.push({ at, name: 'scene', value: next.scene })
          }
          if (next.palette && env.word('look/palette', '') !== next.palette) {
            env.playWord('look/palette', next.palette)
            wordChanges.push({ at, name: 'look/palette', value: next.palette })
          }
        }
      }

      const place = song.length > 0 ? Math.round((scope.partbar ?? 0) * STEPS) : step
      for (const name of env.names(BAND)) {
        const instrument = readInstrument(env, name)
        if (!instrument || !inPart(instrument, scope) || env.number(`mute/${name}`, scope, 0) > 0.5) continue
        try {
          const hit = hitAt(instrument, place, here)
          if (!hit) continue
          const number = (key: string, fallback: number): number =>
            Math.min(1, Math.max(0, numberOf(instrument, key, fallback, here)))
          engine.setTrim(name, env.number('level/' + name, scope, 1), time)
          engine.setStrip(
            name,
            {
              level: number('level', 0.8),
              pan: numberOf(instrument, 'pan', 0, here),
              hall: number('hall', 0),
              echo: number('echo', 0),
              pump: number('pump', 0),
            },
            time,
          )
          const note = noteOf(instrument, hit, sound, stepSeconds, here)
          if (instrument.kind.startsWith('synth/')) {
            const patch = readPatch(env, instrument.kind, here)
            if (!patch) continue
            engine.playSynth(name, time, note, patch, (key) => samples.get(key))
          } else if (instrument.kind === 'sample') {
            const buffer = samples.get(instrument.sound ?? '')
            const rate = 2 ** ((note.midi - 60 - sound.root) / 12)
            if (buffer) {
              engine.playSample(
                buffer,
                time,
                { level: 1, rate, hall: 0, echo: 0, from: number('from', 0), pump: false },
                name,
              )
            }
          } else {
            engine.playVoice(instrument.kind, name, time, note)
          }
          messages.push({ at, message: { type: 'play', name, at } })
          const track = TRACK_OF[instrument.kind]
          if (track) {
            messages.push({
              at,
              message: { type: 'hit', track, at, note: Math.min(1, Math.max(0, hit.degree / 7)) },
            })
          }
        } catch {
          // A faulty band entry does not abort clip export.
        }
      }

      const nextStepSeconds = 60 / sound.bpm / 4
      gridTime = constantTempo ? (offset + 1) * nextStepSeconds : gridTime + stepSeconds
    }

    throwIfAborted(signal)
    onProgress?.(0.5)

    const rendered = await startOfflineRendering(ctx)
    throwIfAborted(signal)
    onProgress?.(1)

    const left = rendered.getChannelData(0).slice() as Float32Array<ArrayBuffer>
    const right = (
      rendered.numberOfChannels > 1 ? rendered.getChannelData(1) : rendered.getChannelData(0)
    ).slice() as Float32Array<ArrayBuffer>

    return {
      left,
      right,
      sampleRate: rendered.sampleRate || sampleRate,
      durationSeconds,
      bpm: baseTimeline.bpm,
      swing: baseTimeline.swing,
      startStep,
      hasAudio,
      ticks: constantTempo ? baseTimeline.ticks : ticks,
      messages,
      wordChanges,
    }
  } finally {
    cloned.dispose()
  }
}
