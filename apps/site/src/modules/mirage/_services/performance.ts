import { prologue } from './prologue.ts'
import { Engine, type Tick } from '../../../../../player/src/modules/audio/engine.ts'
import { evalNumber } from '../../../../../../packages/scape-core/src/modules/lisp/_domain/eval.ts'
import {
  isList,
  isText,
  parse,
  print,
  splitArguments,
  type Ast,
} from '../../../../../../packages/scape-core/src/modules/lisp/_domain/parse.ts'
import {
  BAND,
  hitAt,
  noteOf,
  numberOf,
  readInstrument,
  TRACK_OF,
} from '../../../../../player/src/modules/studio/live/band.ts'
import { LiveEnv } from '../../../../../player/src/modules/studio/live/env.ts'
import { readSound } from '../../../../../player/src/modules/studio/live/sound.ts'
import { memorySource } from '../../../../../../packages/scape-core/src/modules/scape/_domain/source.ts'
import { readPatch } from '../../../../../player/src/modules/studio/live/synth.ts'
import { STEPS } from '../../../../../../packages/scape-core/src/modules/scape/_domain/state.ts'
import { pack, playback, unpack } from '../../../../../../packages/scape-core/src/modules/package/_domain/package.ts'
import { VisualDriver } from '../../../../../player/src/modules/visual/driver.ts'

import { lead, palette, readScore, writeScore } from '../../author/_domain/score.ts'
import type { Scene, Story } from '../../author/_domain/tools.ts'

type Bytes = Uint8Array<ArrayBuffer>
const unit = (n: number) => Math.min(1, Math.max(0, n))
const volume = 'sound/volume'
const tide: Ast = ['tide']

// Mirage has one model. Its four expressions share the scope of the music.
function model(form?: Ast): Map<string, Ast> | undefined {
  if (form === undefined || !isList(form)) return
  if (form[0] === 'model' && form[1] === 'assets/apollo') return splitArguments(form.slice(1)).named
  for (const child of form) {
    const found = model(child)
    if (found) return found
  }
  return undefined
}

function namesOf(form?: Ast) {
  return form !== undefined && isList(form) ? form.filter(isText).map((word) => word.text) : []
}

function decodeClip(ctx: AudioContext, data: ArrayBuffer): Promise<AudioBuffer> {
  return new Promise<AudioBuffer>((resolve, reject) => {
    let settled = false
    const done = (buffer: AudioBuffer) => {
      if (settled) return
      settled = true
      resolve(buffer)
    }
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      reject(error)
    }
    try {
      const pending = ctx.decodeAudioData(data, done, fail)
      if (pending && typeof pending.then === 'function') pending.then(done, fail)
    } catch (error) {
      fail(error)
    }
  })
}

function resumeIfNeeded(audio: Engine | undefined) {
  const ctx = audio?.ctx
  if (!ctx || typeof ctx.resume !== 'function') return
  const state = ctx.state as string | undefined
  if (!state || state === 'running' || state === 'closed') return
  try {
    void Promise.resolve(ctx.resume()).catch(() => undefined)
  } catch {
    // Ignore resume errors outside a user gesture.
  }
}

export async function performanceOf(data: Bytes) {
  const item = await unpack(data)
  const mesh = item.files.get('content/assets/apollo.glb')
  if (!mesh) throw Error('Mirage needs the Apollo model.')
  const source = playback(item)
  let env: LiveEnv | undefined
  const title = typeof document === 'undefined' ? undefined : document.title
  try {
    env = await LiveEnv.connect(memorySource(source.snapshot))
    return performanceHost(env, item.files, mesh.slice(), source.close)
  } catch (error) {
    env?.close()
    source.close()
    throw error
  } finally {
    if (title !== undefined) document.title = title
  }
}

function performanceHost(env: LiveEnv, originals: ReadonlyMap<string, Bytes>, mesh: Bytes, release: () => void) {
  const decoder = new TextDecoder()
  const original = readScore(env.text('story')!)
  let world = original.story.scenes[original.index]!.world
  const notes = env.form('band/drops')!
  const pose = model(env.form('picture'))
  if (!pose) throw Error('The picture needs a model named assets/apollo.')
  const driver = new VisualDriver(env)
  const { signals } = driver
  const scope = { signals, lookup: env.form }
  const band = env.names(BAND).map((name) => {
    const instrument = readInstrument(env, name)
    if (!instrument || instrument.kind === 'sample') throw Error('Unsupported Mirage instrument ' + name)
    return instrument
  })
  // Only the authored band should sound. The general player has an additional pad.
  const mix = () => ({ ...readSound(env, signals), pad: 0 })
  let sound = mix()
  const names = [
    ...env.names('control').filter((name) => env.isPlain(name)),
    volume,
    ...band.map(({ name }) => 'level/' + name),
  ]
  const controls = names.map((name) => ({
    name,
    value: unit(env.number(name, signals, name === volume ? sound.volume : 1)),
  }))
  const initial = new Map(controls.map(({ name, value }) => [name, value]))
  let engine: Engine | undefined
  let starting: Promise<void> | undefined
  let cancelPrologue: (() => void) | undefined
  let generation = 0
  let closed = false

  let lastVisual = 0
  function tick({ step, time, stepSeconds }: Tick) {
    if (!engine) return
    // Drain queued beat events even when motion is paused or the tab is hidden.
    if (performance.now() - lastVisual > 250) {
      driver.frame(1, 1, 0.1)
      lastVisual = performance.now()
    }
    const index = step % STEPS
    const here = {
      lookup: env.form,
      signals: { ...signals, step: index, bars: step / STEPS, bar: index / STEPS, beat: (index % 4) / 4 },
    }
    const at = engine.toWall(time)
    driver.handle({ type: 'step', step, at })
    for (const instrument of band) {
      const { name, kind } = instrument
      const hit = hitAt(instrument, step, here)
      if (!hit) continue
      const knob = (key: string, fallback = 0) => numberOf(instrument, key, fallback, here)
      engine.setStrip(
        name,
        {
          level: unit(knob('level', 0.8)),
          pan: knob('pan'),
          hall: unit(knob('hall')),
          echo: unit(knob('echo')),
          pump: unit(knob('pump')),
        },
        time,
      )
      const note = noteOf(instrument, hit, sound, stepSeconds, here)
      if (kind.startsWith('synth/')) {
        const patch = readPatch(env, kind, here)
        if (!patch) continue
        engine.playSynth(name, time, note, patch, () => undefined)
      } else {
        engine.playVoice(kind, name, time, note)
      }
      driver.handle({ type: 'play', name, at })
      const track = TRACK_OF[kind]
      if (track) driver.handle({ type: 'hit', track, at, note: unit(hit.degree / 7) })
    }
  }

  const clip = originals.get('content/assets/intro.mp3')
  type Opening = { caption: (line: number) => void; finish: () => boolean }
  async function start(id: number, opening?: Opening) {
    try {
      const audio = await Engine.create(sound, (event) => {
        if (generation === id) tick(event)
      })
      if (generation !== id) {
        await Promise.resolve(audio.ctx.close()).catch(() => undefined)
        return
      }
      engine = audio
      audio.setSound(sound)
      for (const { name } of band) audio.setTrim(name, env.number('level/' + name, signals, 1))
      function drop() {
        audio.start()
        driver.handle({ type: 'transport', playing: true, bpm: sound.bpm })
      }
      if (opening && clip) {
        let recording: AudioBuffer | undefined
        try {
          recording = await decodeClip(audio.ctx, clip.slice().buffer)
        } catch {
          recording = undefined
        }
        if (id !== generation) return
        if (recording && recording.duration > 0) {
          try {
            cancelPrologue = prologue(
              audio,
              env,
              sound,
              recording,
              (line) => {
                if (generation === id) opening.caption(line)
              },
              () => {
                cancelPrologue = undefined
                if (generation !== id) return
                if (opening.finish()) drop()
                else stop()
              },
            )
            return
          } catch {
            cancelPrologue?.()
            cancelPrologue = undefined
          }
        }
        if (opening.finish()) drop()
        else stop()
      } else drop()
    } catch (error) {
      if (generation === id) stop()
      throw error
    } finally {
      if (generation === id) starting = undefined
    }
  }

  function stop() {
    generation++
    starting = undefined
    cancelPrologue?.()
    cancelPrologue = undefined
    engine?.stop()
    void Promise.resolve(engine?.ctx.close()).catch(() => undefined)
    engine = undefined
    driver.handle({ type: 'transport', playing: false, bpm: sound.bpm })
    driver.handle({ type: 'levels', rms: 0, low: 0, mid: 0, high: 0 })
  }

  return {
    title: env.title,
    patrol: namesOf(env.form('ark/patrol')),
    passengers: namesOf(env.form('ark/passengers')),
    original,
    get world() {
      return world
    },
    direct(scene: Scene) {
      world = scene.world
      env.set('tempo', String(scene.tempo))
      for (const k of ['light', 'pulse', 'space'] as const) {
        this.set('control/' + k, scene[k])
      }
      env.set('band/drops', lead(notes, scene))
      const at = band.findIndex((i) => i.name === 'band/drops')
      band[at] = readInstrument(env, 'band/drops')!
      if (engine) {
        resumeIfNeeded(engine)
        driver.handle({ type: 'transport', playing: true, bpm: sound.bpm })
      }
    },
    controls,
    onStep(callback: (step: number) => void) {
      driver.onStep = callback
    },
    mesh,
    hasIntro: !!clip,
    async play(opening?: Opening) {
      if (closed) throw Error('This performance has ended.')
      if (!engine) await (starting ??= start(generation, opening))
    },
    stop,
    set(name: string, value: number) {
      const control = controls.find((item) => item.name === name)
      if (!control || !Number.isFinite(value)) throw Error('Invalid Mirage control.')
      control.value = unit(value)
      env.set(name, print(control.value))
      if (name.startsWith('level/')) engine?.setTrim(name.slice('level/'.length), control.value)
      else {
        sound = mix()
        engine?.setSound(sound)
      }
      resumeIfNeeded(engine)
    },
    frame(seconds: number, dt: number) {
      lastVisual = performance.now()
      if (engine) driver.handle({ type: 'levels', ...engine.levels() })
      driver.frame(1, 1, dt)
      signals.time = seconds
      signals.real = seconds
      if (!engine) signals.bars = (seconds * sound.bpm) / 240
      const read = (key: string, fallback = 0) => evalNumber(pose.get(key) ?? fallback, scope)
      return {
        turn: read('turn'),
        tilt: read('tilt'),
        light: read('light', 0.6),
        tint: read('tint'),
        kick: signals.kick ?? 0,
        rms: signals.level ?? 0,
        tide: evalNumber(tide, scope),
      }
    },
    async save(story?: Story, index = 0, guided = false) {
      const files = new Map(originals)
      const encoder = new TextEncoder()
      for (const [name, baseline] of initial) {
        const text = env.text(name)
        if (text !== undefined && env.number(name, signals) !== baseline)
          files.set('content/' + name + '.pal', encoder.encode(text + '\n'))
      }
      if (story) {
        const scene = story.scenes[index]!
        const entry = (name: string, form: string) => files.set('content/' + name + '.pal', encoder.encode(form + '\n'))
        entry('story', writeScore(story, index, guided))
        entry('tempo', String(scene.tempo))
        entry('band/drops', lead(notes, scene))
        entry('palette/dusk', print(palette[scene.world].map((text) => ({ text }))))
        let title = decoder.decode(originals.get('scape.pal'))
        if (!guided) {
          for (const name of ['assets/intro.mp3', 'prelude/voice.pal', 'prelude/veil.pal', 'synth/veil.pal'])
            files.delete('content/' + name)
          title = title.replace('media/sound@1 ', '').replace('voice/sample@1 ', '')
        }
        const header = parse(title)
        // The header always uses reader 1. Keep the exact reader 2 title in story.pal.
        if (isList(header))
          files.set(
            'scape.pal',
            encoder.encode(print(['scape', { text: story.title.replaceAll('"', '”') }, ...header.slice(2)]) + '\n'),
          )
      }
      return (await pack(files)).data
    },
    close() {
      if (closed) return
      closed = true
      stop()
      env.close()
      release()
    },
  }
}
