import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { scene, stations } from './story.js'
test('Every choice leads to a scene and every state can reach an ending', () => {
  const seen = new Map(),
    pending = [['gate', {}]],
    ends = new Set(),
    good = new Set()
  const key = (id, s) => id + JSON.stringify(Object.entries(s).sort())
  while (pending.length) {
    const [id, s] = pending.pop(),
      state = key(id, s)
    if (seen.has(state)) continue
    const page = id === 'hall' ? { options: stations } : scene(id, s)
    if (page.art) assert.ok(existsSync(new URL('./art/' + page.art + '.png', import.meta.url)))
    if (page.ending) {
      ends.add(id)
      good.add(state)
      seen.set(state, [])
      continue
    }
    assert.ok(page.options.length)
    seen.set(
      state,
      page.options.map((o) => {
        const flags = { ...s, ...o.changes }
        pending.push([o.id, flags])
        return key(o.id, flags)
      }),
    )
  }
  let count
  do {
    count = good.size
    for (const [k, next] of seen) if (next.some((n) => good.has(n))) good.add(k)
  } while (count !== good.size)
  assert.equal(good.size, seen.size)
  assert.deepEqual(ends, new Set(['king', 'free', 'loop', 'mask']))
})
