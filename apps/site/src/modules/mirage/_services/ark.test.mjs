import { test } from 'node:test'
import { deepEqual, equal, ok } from 'node:assert/strict'
import { Mesh } from './solid.ts'
import { animal } from './animals.ts'
import { arrival } from './ark.ts'
import { droneCount, formation } from './drone-tags.ts'

test('all six passengers board once and have a rigged mesh', () => {
  const counts = new Set()
  for (let i = 0; i < 200; i++) counts.add(arrival(i / 10))
  deepEqual([...counts], [0, 1, 2, 3, 4, 5, 6])
  for (let i = 0; i < 6; i++) {
    const mesh = new Mesh()
    animal(mesh, i)
    ok(mesh.data.length > 0)
    equal(mesh.data.length % 21, 0)
    ok(mesh.data.every(Number.isFinite))
    const joints = mesh.data.filter((_, j) => j % 7 === 6)
    ok(joints.includes(-1) && joints.includes(1))
    if (i === 0) ok(joints.includes(2))
  }
})

test('a phone cycles through the entire patrol and the escape removes every tag', () => {
  const flight = formation({ widths: Array(droneCount).fill(150), widest: 150 })
  const observed = new Set()
  for (const time of [1, 5, 9]) {
    flight.update(time, time, -1, 390, 350, 338, 1, true)
    const tags = flight.labels
    for (let i = 0; i < tags.length; i += 4) {
      if (tags[i + 2] === 0) continue
      ok(tags[i] >= 0 && tags[i] + tags[i + 2] <= 390)
      observed.add(tags[i + 3])
    }
  }
  equal(observed.size, 12)
  flight.update(10, 10, 1.8, 390, 350, 338, 1, true)
  ok(flight.labels.every((v) => v === 0))
  for (let i = 0; i < flight.ships.length; i += 4) {
    const y = flight.ships[i + 1] / (1 - 0.44 * flight.ships[i + 2])
    ok(y * 338 > 0.52 * 350)
  }
})
