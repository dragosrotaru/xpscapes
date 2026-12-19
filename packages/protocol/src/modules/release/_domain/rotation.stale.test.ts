import { describe, expect, it } from 'vitest'
import { staleCheckpoint, type Step } from './rotation.ts'

const id = (n: number) => 'stmt1:' + n.toString(16).padStart(64, '0')
const policy = { id: 'policy1:' + 'a'.repeat(64), owners: ['keylog1:' + 'b'.repeat(64)], threshold: 1 }
/** Three steps: version 2 starts at release 13 (after release 12), version 3 at release 20. */
const steps: Step[] = [
  { version: 1, policy, rotation: null, cut: null, warnings: [] },
  { version: 2, policy, rotation: id(2), cut: { effectiveAfter: id(12), from: 13 }, warnings: [] },
  { version: 3, policy, rotation: id(3), cut: { effectiveAfter: id(19), from: 20 }, warnings: [] },
]
const text = (sequence: number, from: number, last: string) =>
  `This reader accepted release ${sequence} under the policy before, but the owners changed the policy at ` +
  `release ${from}. That release is not valid. Run xpscapes verify --reset to go back to release ${last}.`

describe('staleCheckpoint (row 7 of verifyRelease)', () => {
  it('gives the text of row 7 and the reset for a checkpoint at or past the cut of the next step', () => {
    expect(staleCheckpoint(steps, { id: id(13), sequence: 13, rotation: null, segment: null })).toEqual({
      reason: text(13, 13, id(12)),
      reset: { id: id(12), sequence: 12, rotation: null, segment: null },
    })
    expect(staleCheckpoint(steps, { id: id(25), sequence: 25, rotation: id(2), segment: null })).toEqual({
      reason: text(25, 20, id(19)),
      reset: { id: id(19), sequence: 19, rotation: id(2), segment: null },
    })
  })

  it('gives nothing before the cut, on the top step, off the walk, or with no checkpoint', () => {
    expect(staleCheckpoint(steps, { id: id(12), sequence: 12, rotation: null, segment: null })).toBeUndefined()
    expect(staleCheckpoint(steps, { id: id(19), sequence: 19, rotation: id(2), segment: null })).toBeUndefined()
    expect(staleCheckpoint(steps, { id: id(99), sequence: 99, rotation: id(3), segment: null })).toBeUndefined()
    expect(staleCheckpoint(steps, { id: id(99), sequence: 99, rotation: id(7), segment: null })).toBeUndefined()
    expect(staleCheckpoint(steps, null)).toBeUndefined()
    expect(staleCheckpoint(steps, undefined)).toBeUndefined()
    expect(staleCheckpoint([], { id: id(1), sequence: 1, rotation: null, segment: null })).toBeUndefined()
  })

  it('resets to no checkpoint when the next cut starts at release 0', () => {
    const zero: Step[] = [steps[0]!, { ...steps[1]!, cut: { effectiveAfter: null, from: 0 } }]
    expect(staleCheckpoint(zero, { id: id(0), sequence: 0, rotation: null, segment: null })).toEqual({
      reason: text(0, 0, 'none'),
      reset: null,
    })
  })
})
