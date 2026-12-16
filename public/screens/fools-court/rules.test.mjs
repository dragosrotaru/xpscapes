import assert from 'node:assert/strict'
import test from 'node:test'
import { acts, compose, answer } from './rules.js'

test('The mirror changes the outside keys. Reverse changes the order.', () => {
  const notes = [2, 0, 1, 1]
  assert.deepEqual(answer(notes, acts[4]), [0, 2, 1, 1])
  assert.deepEqual(answer(notes, acts[5]), [1, 1, 0, 2])
  assert.deepEqual(answer(notes, acts[6]), [1, 1, 0, 2])
  assert.deepEqual(notes, [2, 0, 1, 1])
})
test('Each act has a playable phrase, including when the random source repeats.', () => {
  for (const act of acts) {
    for (const n of [0, 0.4, 0.99]) {
      const phrase = compose(act.size, () => n)
      assert.equal(phrase.length, act.size)
      assert.ok(phrase.every((k) => k >= 0 && k < 3))
      assert.notDeepEqual(phrase, [...phrase].reverse())
    }
  }
})
