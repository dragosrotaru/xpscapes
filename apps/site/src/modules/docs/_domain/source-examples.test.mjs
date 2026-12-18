import { test } from 'node:test'
import { equal, notEqual, match } from 'node:assert/strict'
import { sourceExamples } from './source-examples.ts'
import { archive, iris, defaults } from './iris.ts'

test('the Iris guide compares real package and source IDs for notes, paths and music', async () => {
  const { original, notes, rename, tempo } = await sourceExamples()
  equal(original.package, (await archive(iris())).id)
  equal(tempo.package, (await archive(iris({ ...defaults, tempo: 144 }))).id)
  notEqual(original.package, tempo.package)
  equal(notes.package, original.package)
  equal(rename.package, original.package)
  equal(rename.note, original.note)
  notEqual(rename.path, original.path)
  const trees = [original, notes, rename, tempo].map((x) => x.source)
  equal(new Set(trees).size, 4)
  for (const tree of trees) match(tree, /^tree1:[0-9a-f]{64}$/)
})
