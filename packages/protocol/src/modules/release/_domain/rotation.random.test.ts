/**
 * Random worlds of changes of owners, with real keys, real key logs and real record bytes: the generators of the
 * executable model of the specification. Free worlds (owners, thresholds, changes with and without joins, some
 * for the branch dev, anchors, resolves, forks of logs, new recovery keys, a random `follow`), dense worlds (more resolves and
 * anchors, other cuts, a checkpoint under a random change) and honest histories with an adversary below the
 * threshold of the top step. Each seed gives the same world at each run. The test checks the invariants of the
 * model on the real code (see `freeRun` and `honestRun`).
 */
import { describe, expect, it } from 'vitest'
import { freeRun, honestRun, type RandomEvent } from './rotation.testing.ts'

/** The fixed seeds of the test. */
const SEEDS = Array.from({ length: 400 }, (_, i) => i + 1)

type Run = (seed: number) => Promise<{ faults: string[]; notes: string[] }>

async function runAll(run: Run) {
  const faults: string[] = []
  const notes = new Map<string, number>()
  for (const seed of SEEDS) {
    const result = await run(seed)
    faults.push(...result.faults.map((fault) => `seed ${seed}: ${fault}`))
    for (const note of result.notes) notes.set(note, (notes.get(note) ?? 0) + 1)
  }
  return { faults, notes }
}

/** The events of one free or dense world, as a text. */
async function events(seed: number, dense: boolean) {
  const list: RandomEvent[] = []
  await freeRun(seed, { event: (event) => void list.push(event) }, dense)
  return JSON.stringify(list)
}

describe('random worlds of changes of owners', { timeout: 600_000 }, () => {
  it('a seed gives the same world at each run', async () => {
    for (const seed of SEEDS.slice(0, 20)) {
      expect(await events(seed, false)).toBe(await events(seed, false))
      expect(await events(seed, true)).toBe(await events(seed, true))
    }
  })

  it('free worlds: each invariant of freeRun holds', async () => {
    const { faults, notes } = await runAll((seed) => freeRun(seed))
    expect(faults).toEqual([])
    // The worlds reach a valid walk, a conflict, a pick and a change for the branch dev.
    expect(notes.get('A valid')).toBeGreaterThan(0)
    expect(notes.get('A conflict')).toBeGreaterThan(0)
    expect(notes.get('I4 tried')).toBeGreaterThan(0)
    expect(notes.get('I5 tried')).toBeGreaterThan(0)
  })

  it('dense worlds with checkpoints: each invariant of freeRun holds', async () => {
    const { faults, notes } = await runAll((seed) => freeRun(seed, {}, true))
    expect(faults).toEqual([])
    expect(notes.get('A conflict')).toBeGreaterThan(0)
    expect(notes.get('I4 tried')).toBeGreaterThan(0)
    expect(notes.get('I5 tried')).toBeGreaterThan(0)
  })

  it('honest histories: an adversary below the threshold of the top step never moves a reader (the invariant of honestRun)', async () => {
    const { faults, notes } = await runAll(honestRun)
    expect(faults).toEqual([])
    expect(notes.get('B valid')).toBeGreaterThan(0)
    expect(notes.get('B conflict')).toBeGreaterThan(0)
  })
})
