import { describe, expect, it } from 'vitest'
import { KEYLOG_NAMESPACE, anchoredAt, commitment, encodeEntry, verifyLog } from '../../../deps.ts'
import { Person, change, firstPolicy, firstStep, stmt, testKey } from '../../../deps.testing.ts'
import { anchorEntry } from './entry.ts'

/** A (1 of 1) and the change X that adds C. */
async function world() {
  const A = await Person.make('A')
  const C = await Person.make('C')
  const X = await change({ before: firstStep(await firstPolicy([A], 1)), owners: [A, C], threshold: 1, from: 0 })
  const state = await A.state()
  const head = state.entries.at(-1)!
  return { A, X, head, reveal: A.nextKeys[0]! }
}

describe('anchorEntry', () => {
  it('only anchors: the same devices and suites, no kept statement, the same recovery key committed again', async () => {
    const { A, X, head, reveal } = await world()
    const entry = await anchorEntry(head, reveal.publicKey, [{ id: X.id, slot: X.slot }])
    expect(entry).toEqual({
      v: 2,
      kind: 'rotation',
      seq: 1,
      previous: head.id,
      devices: head.entry.devices,
      next: head.entry.next,
      retain: [],
      suites: head.entry.suites,
      reveals: [reveal.publicKey],
      anchors: [{ id: X.id, slot: X.slot }],
    })
    const bytes = encodeEntry(entry)
    const result = await verifyLog([...A.snap(), { bytes, signatures: [reveal.sign(bytes, KEYLOG_NAMESPACE)] }])
    expect(result.status).toBe('valid')
    if (result.status === 'valid') expect(anchoredAt(result.state, X.id)).toBe(1)
  })

  it('commits new recovery keys on request, and sorts the anchors by ID', async () => {
    const { head, reveal } = await world()
    const fresh = testKey('sk-ed25519')
    const items = [stmt('b'), stmt('a'), stmt('c')].map((id) => ({ id, slot: 'slot1:' + 'e'.repeat(64) }))
    const entry = await anchorEntry(head, reveal.publicKey, items, [fresh.publicKey])
    expect(entry.next).toEqual([await commitment(fresh.publicKey)])
    expect(entry.anchors!.map((item) => item.id)).toEqual(items.map((item) => item.id).toSorted())
  })

  it('refuses before any signature: no anchor, too many, a bad form, one ID twice, a key that is no recovery key', async () => {
    const { head, reveal, X } = await world()
    const item = { id: X.id, slot: X.slot }
    await expect(anchorEntry(head, reveal.publicKey, [])).rejects.toThrow('1 to 64 records')
    const many = Array.from({ length: 65 }, (_, i) => ({ id: stmt('r' + i), slot: X.slot }))
    await expect(anchorEntry(head, reveal.publicKey, many)).rejects.toThrow('1 to 64 records')
    await expect(anchorEntry(head, reveal.publicKey, [{ id: 'stmt1:x', slot: X.slot }])).rejects.toThrow(
      'a record ID and a slot',
    )
    await expect(anchorEntry(head, reveal.publicKey, [{ id: X.id, slot: 'slot1:x' }])).rejects.toThrow(
      'a record ID and a slot',
    )
    await expect(anchorEntry(head, reveal.publicKey, [item, item])).rejects.toThrow('more than once')
    await expect(anchorEntry(head, testKey('sk-ed25519').publicKey, [item])).rejects.toThrow('not a recovery key')
    await expect(anchorEntry(head, reveal.publicKey, [item], [])).rejects.toThrow('at least one new recovery key')
    await expect(anchorEntry(head, reveal.publicKey, [item], [head.entry.devices[0]!])).rejects.toThrow(
      'cannot be a device key',
    )
  })
})
