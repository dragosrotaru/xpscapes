import { deepEqual, equal, ok } from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse, splitArguments } from '../../../packages/scape-core/src/modules/lisp/_domain/parse.ts'
import { playback, unpack } from '../../../packages/scape-core/src/modules/package/_domain/package.ts'
import { palette, readScore } from '../src/modules/author/_domain/score.ts'
import { mirage } from './assets.mjs'

const silent = () => {}

// Vite loads the clock worklet as text. The test entry exposes the same Engine the player uses.
async function runtime() {
  const { build, normalizePath } = createRequire(new URL('../../player/package.json', import.meta.url))('vite')
  const entry = normalizePath(fileURLToPath(new URL('score-entry.js', import.meta.url)))
  const source = [
    "export { performanceOf } from '../src/modules/mirage/_services/performance.ts'",
    "export { Engine } from '../../player/src/modules/audio/engine.ts'",
  ].join('\n')
  const result = await build({
    configFile: false,
    publicDir: false,
    logLevel: 'error',
    plugins: [
      {
        name: 'score-entry',
        resolveId: (id) => (id === entry ? id : null),
        load: (id) => (id === entry ? source : null),
      },
    ],
    build: { write: false, lib: { entry, formats: ['es'] } },
  })
  const { output } = Array.isArray(result) ? result[0] : result
  const code = output.find((part) => part.type === 'chunk').code
  return import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
}

test('an authored opening scene travels as playable Pal and keeps the exact story', async (t) => {
  const [{ performanceOf, Engine }, { data }] = await Promise.all([runtime(), mirage()])
  const live = await performanceOf(data)
  t.after(() => live.close())
  equal(live.hasIntro, true)
  equal(live.original.story.scenes[0].title, 'Escape Reality')
  equal(live.patrol.length, 12)
  equal(new Set(live.patrol).size, 12)
  deepEqual(live.passengers, ['Freedom', 'Expression', 'Humanity', 'Creativity', 'Security', 'Sovereignty'])
  deepEqual(
    live.original.story.scenes.map((scene) => scene.world),
    ['stone', 'flood', 'ark', 'bloom'],
  )
  const guided = await unpack(await live.save(live.original.story, 0, true))
  const clipPath = 'content/assets/intro.mp3'
  deepEqual(guided.files.get(clipPath), (await unpack(data)).files.get(clipPath))
  const scene = {
    title: 'The "answer" (again)',
    line: 'A bell says "yes" (twice); rain \\ light — 聴く.',
    world: 'bloom',
    tempo: 117,
    light: 0.32,
    pulse: 0.91,
    space: 0.21,
    melody: [0, -1, -1, 3, -1, -1, -1, -1, 7, -1, -1, -1, -1, -1, -1, 14],
  }
  const story = { title: 'The "Echo"', scenes: [live.original.story.scenes[0], scene] }
  live.direct(scene)
  live.set('level/band/drops', 0.43)
  live.set('sound/volume', 0.69)
  const saved = await live.save(story, 1)
  const view = playback(await unpack(saved))
  t.after(view.close)
  const { title, language, texts } = view.snapshot
  equal(title, 'The ”Echo”')
  deepEqual(readScore(texts.story), { story, index: 1, guided: false })
  const form = (name) => parse(texts[name], { language })
  equal(form('tempo'), scene.tempo)
  for (const key of ['light', 'pulse', 'space']) equal(form('control/' + key), scene[key])
  equal(form('level/band/drops'), 0.43)
  equal(form('sound/volume'), 0.69)
  deepEqual(
    form('palette/dusk').map((color) => color.text),
    palette.bloom,
  )
  const [patch, ...options] = form('band/drops')
  equal(patch, 'synth/dew')
  deepEqual(
    splitArguments(options).named.get('notes'),
    scene.melody.map((n) => (n === -1 ? '.' : n)),
  )

  const replay = await performanceOf(saved)
  t.after(() => replay.close())
  deepEqual(replay.original, { story, index: 1, guided: false })
  equal(replay.world, scene.world)
  equal(replay.hasIntro, false)
  equal(view.snapshot.requires.includes('media/sound@1'), false)
  equal(view.snapshot.requires.includes('voice/sample@1'), false)
  equal(texts['synth/veil'], undefined)
  deepEqual(replay.mesh, live.mesh)
  deepEqual(replay.controls, live.controls)
  deepEqual(replay.frame(2, 0), live.frame(2, 0))

  // Keep the actual pattern, note and synth readers. Substitute the Web Audio output only.
  const hits = []
  let tick
  t.mock.method(Engine, 'create', async (sound, onTick) => {
    equal(sound.bpm, scene.tempo)
    equal(sound.volume, 0.69)
    tick = onTick
    return {
      ctx: { close: silent },
      start: silent,
      stop: silent,
      setSound: silent,
      setTrim: silent,
      setStrip: silent,
      playVoice: silent,
      toWall: Date.now,
      playSynth(name, time, note, voice) {
        if (name === 'band/drops') {
          ok(voice.sources.length)
          hits.push([time, note.midi])
        }
      },
    }
  })
  await replay.play()
  for (let step = 0; step < 16; step++) tick({ step, time: step, stepSeconds: 15 / scene.tempo })
  deepEqual(
    hits.map(([step]) => step),
    [0, 3, 8, 15],
  )
  equal(hits.at(-1)[1] - hits[0][1], 24)
})
