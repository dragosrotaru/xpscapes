import { describe, expect, it } from 'vitest'
import { MAX_TRUST_LOGS } from '../../../deps.ts'
import { Person, WORLD_BRANCH, WORLD_PROJECT, change, firstPolicy, firstStep } from '../../../deps.testing.ts'
import { trustMaterial, type ScopeWorkspace } from './context.ts'

const id = (n: number) => 'keylog1:' + n.toString(16).padStart(64, '0')

describe('the key logs and records of a scoped trust file', () => {
  it('keeps the persons and records that the walk needs first, also when many other logs sort before them', async () => {
    const A = await Person.make('A')
    const X = await Person.make('X')
    const head = 'keylog1:' + 'e'.repeat(64)
    const owner = 'keylog1:' + 'f'.repeat(64)
    // A change of owners of this place that names X: its owners and the record are needed by the walk.
    const X1 = await change({ before: firstStep(await firstPolicy([A], 1)), owners: [A, X], threshold: 1, from: 0 })
    const other = new Uint8Array([1, 2, 3])
    // 70 logs whose IDs sort before each person that the walk needs.
    const fillers = Array.from({ length: 70 }, (_, i) => id(i))
    const persons = [...fillers, A.id, X.id, head, owner].toSorted()
    const ws = {
      pin: {
        project: 'xpscapes',
        branch: 'root',
        first: {
          id: 'policy1:' + 'a'.repeat(64),
          owners: [owner],
          threshold: 1,
          headSigners: { owners: [head], threshold: 1 },
        },
      },
      rootRef: { project: 'xpscapes', branch: 'root', chain: 'policy1:' + 'a'.repeat(64) },
      records: [other, X1.bytes],
      recordsById: new Map([
        ['stmt1:' + '0'.repeat(64), other],
        [X1.id, X1.bytes],
      ]),
      heads: [],
      logs: new Map(),
      signed: new Map(persons.map((person) => [person, []])),
      trusted: new Map(),
      forked: [],
      names: new Map(),
      follow: [],
      rootFollow: [],
    } as unknown as ScopeWorkspace
    const material = await trustMaterial(ws, WORLD_PROJECT, WORLD_BRANCH)
    expect(material.persons).toHaveLength(MAX_TRUST_LOGS)
    // The owner and the head signer of the root, and the owners of the change, come first, in the order of the IDs.
    expect(material.persons.slice(0, 4)).toEqual([A.id, X.id, head, owner].toSorted())
    // The record of the change comes before the other record.
    expect(material.records).toEqual([X1.bytes, other])
    expect(material.essentialRecords.has(X1.bytes)).toBe(true)
    expect(material.essentialRecords.has(other)).toBe(false)
    // The signers of a release are needed too.
    const signer = id(1000)
    const withSigner = await trustMaterial(
      { ...ws, signed: new Map([...persons, signer].toSorted().map((person) => [person, []])) } as ScopeWorkspace,
      WORLD_PROJECT,
      WORLD_BRANCH,
      [signer],
    )
    expect(withSigner.persons.slice(0, 5)).toEqual([A.id, X.id, head, owner, signer].toSorted())
  })
})
