import { Engine } from '/src/audio/engine'
import { parse } from '/src/lisp/parse'
import { evalNumber } from '/src/lisp/eval'
import { readInstrument, inPart, hitAt, noteOf, numberOf } from '/src/live/band'
import { readSong, songNumbers } from '/src/live/song'
import { readSound } from '/src/live/sound'

// Read the score from this branch.
const files = import.meta.glob(
  ['../../../content/*.pal', '../../../content/band/*.pal', '../../../content/sound/*.pal'],
  {
    query: '?raw',
    import: 'default',
    eager: true,
  },
)
const texts = Object.fromEntries(
  Object.entries(files).map(([path, text]) => [path.slice('../../../content/'.length, -4), text.trim()]),
)
const forms = Object.fromEntries(Object.entries(texts).map(([key, text]) => [key, parse(text)]))
const env = {
  form: (name) => forms[name],
  text: (name) => texts[name],
  word: (name, otherwise) => texts[name] ?? otherwise,
  number: (name, signals, otherwise) =>
    forms[name] === undefined ? otherwise : evalNumber(forms[name], { signals, lookup: env.form }),
  clear: () => {},
  fault: (name, error) => {
    throw Error(name + ' ' + error)
  },
}
const song = readSong(env)
export const bars = song.reduce((n, p) => n + p.bars, 0)
const band = Object.keys(forms)
  .filter((k) => k.startsWith('band/'))
  .map((k) => [k, readInstrument(env, k)])
export function cues(bar) {
  const signals = { step: Math.floor(bar * 16) % 16, bars: bar }
  songNumbers(song, bar, signals)
  return signals
}
export function player(emit) {
  let engine,
    offset = 0,
    running = false,
    previous = '',
    generation = 0
  async function start(bar) {
    const token = ++generation
    offset = Math.floor(bar * 16)
    const sound = readSound(env, cues(offset / 16))
    const current = await Engine.create(sound, (tick) => {
      if (token !== generation || !running) return
      const step = (offset + tick.step) % (bars * 16),
        signals = cues(step / 16)
      const settings = readSound(env, signals)
      const key = JSON.stringify(settings)
      if (previous !== key) {
        current.setSound(settings)
        previous = key
      }
      const at = current.toWall(tick.time)
      emit({ type: 'step', at, step, bpm: settings.bpm })
      const scope = { signals, lookup: env.form }
      for (const [name, voice] of band) {
        if (!inPart(voice, signals)) continue
        const hit = hitAt(voice, Math.round(signals.partbar * 16), scope)
        if (!hit) continue
        const mix = {}
        for (const k of ['level', 'echo', 'hall', 'pump', 'pan'])
          mix[k] = numberOf(voice, k, k === 'level' ? 0.8 : 0, scope)
        current.setStrip(name, mix, tick.time)
        current.playVoice(voice.kind, name, tick.time, noteOf(voice, hit, settings, tick.stepSeconds, scope))
        emit({ type: 'play', at, name })
      }
    })
    if (token !== generation) {
      await current.ctx.close()
      return
    }
    engine = current
    running = true
    current.start()
  }
  function stop() {
    generation++
    running = false
    if (!engine) return
    const old = engine
    engine = null
    old.stop()
    old.setSound({ ...readSound(env, cues(0)), volume: 0 })
    setTimeout(() => old.ctx.close(), 180)
  }
  return { start, stop, levels: () => engine?.levels() }
}
