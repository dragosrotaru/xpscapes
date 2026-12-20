/**
 * Seeded random-world invariant search for scoped delegation (`followScope`, `verifyScoped`, `holdHeads`,
 * `takeOfferedHeads`). Runs a fast default sweep in normal test runs; pass `SCOPE_RANDOM_WORLDS=<n>` for a larger
 * sweep.
 */
import { describe, expect, it } from 'vitest'
import { runRandomScopeSweep, runRandomScopeWorld } from './scope.random.testing.ts'

const DEFAULT_WORLDS = 12
const WORLDS = Math.max(1, Number(process.env.SCOPE_RANDOM_WORLDS ?? DEFAULT_WORLDS))

describe('seeded random-world invariants for scoped delegation', { timeout: 300_000 }, () => {
  it('generates the exact same world for the same seed across repeated runs', async () => {
    for (const seed of [1, 2, 3]) {
      const first = await runRandomScopeWorld(seed)
      const second = await runRandomScopeWorld(seed)
      expect(second.digest).toBe(first.digest)
      expect(first.faults).toEqual([])
    }
  })

  it(`holds all seven delegation invariants across ${WORLDS} seeded random worlds`, async () => {
    const stats = await runRandomScopeSweep(WORLDS, 1)
    expect(stats.faults).toEqual([])
    expect(stats.worlds).toBe(WORLDS)
    expect(stats.checks).toBeGreaterThan(WORLDS * 3)
    expect(stats.verified).toBeGreaterThan(0)
    expect(stats.refused).toBeGreaterThan(0)
    expect(stats.progressLoops).toBeGreaterThan(0)
    expect(stats.permutations).toBeGreaterThan(0)
    expect(stats.junkChecks).toBeGreaterThan(0)
    expect(stats.headPermutations).toBeGreaterThan(0)
  })
})
