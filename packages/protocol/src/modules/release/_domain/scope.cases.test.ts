import { describe, expect, it } from 'vitest'
import { answersOf, SCOPE_CASES } from './scope.cases.ts'

const SLOW = { timeout: 300_000 }

describe('the shared cases of the walk and the check', SLOW, () => {
  it('names each case one time, with a sentence and the rule that it checks', () => {
    const names = SCOPE_CASES.map((c) => c.name)
    expect(new Set(names).size).toBe(names.length)
    for (const c of SCOPE_CASES) {
      // One line that starts with a capital letter and has no full stop at its end.
      expect(c.name).toMatch(/^[A-Z][^\n]*[^.\s]$/)
      expect(c.about.length).toBeGreaterThan(0)
    }
  })

  // Each case: build the world, run the real functions on what the reader gets, then assert the rule.
  for (const c of SCOPE_CASES)
    it(c.name, async () => {
      const world = await c.build()
      await c.expect(await answersOf(world), world)
    })
})
