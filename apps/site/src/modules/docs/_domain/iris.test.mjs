import { test } from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import { deepEqual, equal, notEqual, rejects } from 'node:assert/strict'
import { compilePicture } from '../../../../../../packages/scape-core/src/modules/lisp/_domain/compile.ts'
import { playback, unpack } from '../../../../../../packages/scape-core/src/modules/package/_domain/package.ts'
import { iris, archive, defaults, notes } from './iris.ts'

const no = () => false

test('the guide reads one value into the real patch, picture and dependency graph', () => {
  for (const glow of [0, 0.55, 0.8, 1]) {
    const lesson = iris({ ...defaults, glow })
    const { lookup } = lesson.scope
    const picture = compilePicture(
      lookup('picture'),
      { lookup, isImage: no, isModel: no, isVideo: no, isWord: no },
      [],
      [],
    )
    deepEqual(picture.slots, ['control/glow'])
    equal(lesson.hz, 300 + 1800 * glow)
    equal(lesson.patch.effects[0].cutoff, lesson.hz)
    deepEqual(
      notes(lesson).map(({ offset }) => offset),
      [0, 0.5, 1, 1.5],
    )
    deepEqual(lesson.dependencies('control/glow', 'usedBy').toSorted(), ['band/keys', 'picture', 'synth/prism'])
    for (const entry of Object.values(lesson.inventory.entries)) {
      equal(entry.fault, undefined, entry.name)
      deepEqual(entry.missing, [], entry.name)
    }
  }
})

test('a visible glow reading changes the picture and requirements but leaves the synth reusable', async () => {
  const original = await archive(iris())
  const labeled = iris({ ...defaults, showGlow: true })
  const next = await archive(labeled)
  notEqual(original.id, next.id)
  equal(original.part, next.part)
  const a = await unpack(original.data, original.id)
  const b = await unpack(next.data, next.id)
  deepEqual([...a.files.keys()], [...b.files.keys()])
  deepEqual([...b.files.keys()].filter((path) => !isDeepStrictEqual(a.files.get(path), b.files.get(path))).toSorted(), [
    'content/picture.pal',
    'scape.pal',
  ])
  const view = playback(b)
  try {
    equal(view.snapshot.texts.picture.trim(), labeled.entries.picture)
    equal(labeled.entries.scape.includes('layer/text@1'), true)
    deepEqual(labeled.inventory.entries.picture.missing, [])
    const { lookup } = labeled.scope
    const picture = compilePicture(
      lookup('picture'),
      { lookup, isImage: no, isModel: no, isVideo: no, isWord: no },
      [],
      [],
    )
    equal(picture.texts.length, 1)
    equal(picture.texts[0].content, 'Glow {}')
    equal(picture.texts[0].value, 'control/glow')
    equal(picture.texts[0].digits, 2)
  } finally {
    view.close()
  }
})

test('download and pinned selection reflect the controls the reader changed', async () => {
  const a = await archive(iris())
  const b = await archive(iris({ ...defaults, tempo: 144 }))
  const c = await archive(iris({ ...defaults, glow: 0.8 }))
  deepEqual(a.paths.toSorted(), ['content/control/glow.pal', 'content/synth/prism.pal'])
  notEqual(a.id, b.id)
  equal(a.part, b.part)
  notEqual(a.part, c.part)
  await rejects(unpack(b.data, a.id))
  const view = playback(await unpack(c.data, c.id))
  try {
    equal(view.snapshot.title, 'Iris')
    equal(view.snapshot.language, 2)
    equal(view.snapshot.texts['control/glow'].trim(), '0.8')
  } finally {
    view.close()
  }
})
