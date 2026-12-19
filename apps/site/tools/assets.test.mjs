import { siteFileLimit } from '../src/lib/site-file.ts'
import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict'
import { test } from 'node:test'
import { Script } from 'node:vm'
import { usage } from '../../../packages/scape-core/src/modules/scape/_domain/capabilities.ts'
import { inspect } from '../../../packages/scape-core/src/modules/scape/_domain/inspect.ts'
import { parse, splitArguments } from '../../../packages/scape-core/src/modules/lisp/_domain/parse.ts'
import { compilePicture } from '../../../packages/scape-core/src/modules/lisp/_domain/compile.ts'
import { evalNumber, patternAt } from '../../../packages/scape-core/src/modules/lisp/_domain/eval.ts'
import { playback, unpack } from '../../../packages/scape-core/src/modules/package/_domain/package.ts'
import { viewerHtml } from '../../player/tools/viewer.ts'
import { patchOf } from '../../../packages/plugins/synthesis/patch.ts'
import { assets, mirage } from './assets.mjs'

const no = () => false

const scripts = (html) => [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])

test('the download is the trusted viewer and the embed preserves its scripts and policy', async () => {
  const files = await assets()
  const viewer = files['viewer.html']
  const player = files['player.html']
  equal(viewer, await viewerHtml())
  const notice = files['noble-license.txt'].trim()
  ok(notice.includes('@noble/post-quantum'))
  for (const file of [viewer, player, files['verify.html']]) ok(file.includes(notice))
  const [original, bridge] = scripts(player)
  deepEqual(scripts(viewer), [original])
  ok(new Script(original))
  ok(new Script(bridge))
  match(bridge, /new MessageChannel/)
  match(bridge, /location\.origin/)
  equal(player.split('<style>')[0], viewer.split('<style>')[0])
  ok(new Script(files['clock.worklet.js']))
  match(files['clock.worklet.js'], /registerProcessor/)
  deepEqual(files['mirage.scape'], (await mirage()).data)
  for (const name of ['mirage.scape', 'story.template']) {
    const size = Buffer.byteLength(files[name])
    ok(size > 0 && size <= siteFileLimit, name)
  }
})

test('Mirage travels alone and its picture, synths and rhythms share working controls', async () => {
  const { data, id } = await mirage()
  ok(data.length < 2500000)
  const item = await unpack(data, id)
  ok(
    [...item.files.keys()].every(
      (name) => name.endsWith('.pal') || name === 'content/assets/apollo.glb' || name === 'content/assets/intro.mp3',
    ),
  )
  const view = playback(item)
  try {
    const { texts, title, requires } = view.snapshot
    equal(title, 'Mirage')
    deepEqual(usage(texts, Object.values(view.snapshot.media)), requires)
    const { entries } = inspect(texts, {}, Object.keys(view.snapshot.media))
    for (const entry of Object.values(entries)) {
      equal(entry.fault, undefined, entry.name)
      deepEqual(entry.missing, [], entry.name)
    }
    const forms = new Map(Object.entries(texts).map(([name, text]) => [name, parse(text)]))
    const lookup = (name) => forms.get(name)
    const picture = compilePicture(
      lookup('picture'),
      { lookup, isImage: no, isModel: (name) => name === 'assets/apollo', isVideo: no, isWord: no },
      [],
      [],
    )
    equal(picture.models[0]?.name, 'assets/apollo')
    deepEqual(picture.slots.toSorted(), ['control/light', 'control/pulse', 'control/space'])
    equal(view.snapshot.media['assets/intro'].kind, 'sound')
    equal(lookup('prelude/voice')[1], 'assets/intro')
    equal(lookup('prelude/veil')[0], 'synth/veil')
    ok(patchOf(lookup('synth/veil'), { lookup, signals: {} }).sources.length)
    const bands = [...forms].filter(([name]) => name.startsWith('band/'))
    equal(bands.length, 12)
    for (const [name, [voice, ...options]] of bands) {
      const { named } = splitArguments(options)
      let audible = 0
      for (let step = 0; step < 256; step++) {
        const scope = { signals: { bars: step / 16, step: step % 16 }, lookup }
        const hit = named.has('notes')
          ? patternAt(named.get('notes'), step, scope) >= 0
          : patternAt(named.get('when'), step, scope) > 0
        if (!hit) continue
        if (voice.startsWith('synth/')) ok(patchOf(lookup(voice), scope).sources.length)
        const level = evalNumber(named.get('level'), scope)
        ok(level >= 0 && level <= 1, name)
        if (level > 0) audible++
      }
      ok(audible > 0, name)
    }
  } finally {
    view.close()
  }
  const altered = data.slice()
  altered[altered.length - 1] ^= 1
  await rejects(unpack(altered, id), /digest mismatch/)
})
