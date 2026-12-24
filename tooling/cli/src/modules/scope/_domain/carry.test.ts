import { describe, expect, it } from 'vitest'
import type { LogState } from '../../../deps.ts'
import { unheldAlarmId } from './carry.ts'

/** A key log whose first entry anchors `id` in `slot`, with or without guardian history. */
const anchored = (person: string, id: string, slot: string, everHadGuardians = false) =>
  ({
    person,
    head: 'keylog1:' + '0'.repeat(64),
    entries: [{ id: 'keylog1:' + '0'.repeat(64), entry: { anchors: [{ id, slot }] } }],
    everHadGuardians,
  }) as unknown as LogState

describe('the alarm of scope head', () => {
  it('counts as the reader does: an owner with guardian history takes no part when the policy forbids guardians', () => {
    const slot = 'slot1:' + 'a'.repeat(64)
    const X = 'stmt1:' + 'b'.repeat(64)
    const owners = ['keylog1:1', 'keylog1:2', 'keylog1:3']
    const logs = new Map([
      [owners[0]!, anchored(owners[0]!, X, slot)],
      [owners[2]!, anchored(owners[2]!, X, slot, true)],
    ])
    // Two first items for X, one of an owner with guardian history: 1 of 2 when guardians are forbidden.
    expect(unheldAlarmId(owners, 2, logs, slot, new Set(), true)).toBeUndefined()
    expect(unheldAlarmId(owners, 2, logs, slot, new Set(), false)).toBe(X)
    // A record that this computer holds never fires the alarm.
    expect(unheldAlarmId(owners, 2, logs, slot, new Set([X]), false)).toBeUndefined()
    // Without guardian history, both first items count.
    const plain = new Map([...logs, [owners[2]!, anchored(owners[2]!, X, slot)]])
    expect(unheldAlarmId(owners, 2, plain, slot, new Set(), true)).toBe(X)
  })
})
