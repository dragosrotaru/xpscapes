import { describe, expect, it } from 'vitest'
import { MAX_ENTRY_SIGNATURES } from '../../../deps.ts'
import { Person, change, firstPolicy, firstStep } from '../../../deps.testing.ts'
import { toBase64 } from '../../shared/_domain/bytes.ts'
import { logToJson } from '../../identity/_schemas/keylog.ts'
import { MAX_OWNERS_LOGS, logsFromJson, ownersFileFromJson, ownersFileToJson } from './owners-file.ts'

/** A change of owners with a real record and real key logs: A (1 of 1) adds C. */
async function world() {
  const A = await Person.make('A')
  const C = await Person.make('C')
  const X = await change({ before: firstStep(await firstPolicy([A], 1)), owners: [A, C], threshold: 1, from: 0 })
  await A.anchor(X)
  return { A, C, X }
}

describe('the owners file', () => {
  it('has exactly the keys record and logs, and goes back and forth with no change', async () => {
    const { A, C, X } = await world()
    const json = ownersFileToJson({ record: X.bytes, logs: [A.snap(), C.snap()] })
    expect(Object.keys(json)).toEqual(['record', 'logs'])
    expect(json.record).toBe(toBase64(X.bytes))
    const back = ownersFileFromJson(JSON.parse(JSON.stringify(json)))
    expect(back.record).toEqual(X.bytes)
    expect(ownersFileToJson(back)).toEqual(json)
    expect(() => ownersFileFromJson({ ...json, name: 'A' })).toThrow('The field name is not known.')
    expect(() => ownersFileFromJson({ record: json.record })).toThrow('The field logs is missing.')
    expect(() => ownersFileFromJson({ logs: [] })).toThrow('The field record is missing.')
  })

  it('refuses a record that is too long, empty or not in the usual base64 form', async () => {
    const { X } = await world()
    expect(() => ownersFileFromJson({ record: 'A'.repeat(87_388), logs: [] })).toThrow(
      'The field record is not a base64 text of at most 87384 characters.',
    )
    expect(() => ownersFileFromJson({ record: '', logs: [] })).toThrow('at most 87384 characters')
    expect(() => ownersFileFromJson({ record: 7, logs: [] })).toThrow('at most 87384 characters')
    // The same bytes in another spelling do not round-trip.
    expect(() => ownersFileFromJson({ record: 'QR==', logs: [] })).toThrow('usual form')
    expect(() => ownersFileFromJson({ record: toBase64(X.bytes).replace(/=+$/, ''), logs: [] })).toThrow()
  })

  it('names the list and the limit for each limit of the logs', async () => {
    const { A } = await world()
    const one = logToJson(A.snap())
    expect(logsFromJson(Array(MAX_OWNERS_LOGS).fill(one), MAX_OWNERS_LOGS)).toHaveLength(32)
    expect(() => ownersFileFromJson({ record: 'AAAA', logs: Array(33).fill(one) })).toThrow(
      'The list logs holds more than 32 key logs.',
    )
    expect(() => ownersFileFromJson({ record: 'AAAA', logs: {} })).toThrow('The list logs is not a list.')
    expect(() => ownersFileFromJson({ record: 'AAAA', logs: [[]] })).toThrow(
      'A key log of the list logs is not a list with a first entry.',
    )
    expect(() => ownersFileFromJson({ record: 'AAAA', logs: [Array(129).fill(one[0])] })).toThrow(
      'A key log of the list logs holds more than 128 entries.',
    )
    // An entry holds at most as many signatures as the protocol allows (a guardian recovery has the most).
    const many = { ...one[0]!, signatures: Array(MAX_ENTRY_SIGNATURES + 1).fill(one[0]!.signatures[0]) }
    expect(() => ownersFileFromJson({ record: 'AAAA', logs: [[many]] })).toThrow(`at most ${MAX_ENTRY_SIGNATURES}`)
    expect(() => ownersFileFromJson({ record: 'AAAA', logs: [[{ ...one[0], extra: 1 }]] })).toThrow('not known')
  })
})
