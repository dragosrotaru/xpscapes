import { describe, expect, it } from 'vitest'
import { compareUtf8 } from '../../canonical/_domain/canonical.ts'
import {
  commitment,
  encodeEntry,
  KEYLOG_NAMESPACE,
  KEYLOG_VERSION,
  MAX_ENTRY_SIGNATURES,
  MAX_LOG_ENTRIES,
  MAX_SIGNATURE_TEXT,
  verifyLog,
  type Entry,
  type Signed,
} from './keylog.ts'
import { encodeRecord, recordId } from '../../release/_domain/record.ts'
import { inception, rotation, testKey } from './testing.ts'

/**
 * The deterministic order of the checks of a `v: 2` key log entry.
 * Each reader gives the reason of the EARLIEST step that fails.
 */

const TEXT: Record<number, string> = {
  1: 'An entry of the key log is too large.',
  2: `An entry has more than ${MAX_ENTRY_SIGNATURES} signatures.`,
  3: 'The entry does not have the fields of a key log entry.',
  4: 'The entry has the wrong number.',
  5: 'An entry needs device keys, next rotation keys and suites.',
  6: 'An entry names more than 16 device keys.',
  8: 'The suite ssh-rsa is not known.',
  9: 'A device key must be a .pub line with no comment.',
  10: 'The rotation key was not committed in the entry before. A device key cannot change the log.',
  11: 'A key that is or was a device key cannot rotate the log.',
  12: 'The rotation key of an entry cannot be one of its device keys.',
  13: 'A key that rotated the log cannot be a device key.',
  14: 'The key log anchors one record twice.',
  15: 'The entry has the wrong number of signatures.',
  16: 'A signature of the entry is missing or bad.',
}

const stmt = (c: string) => 'stmt1:' + c.repeat(64)
const slot = (c: string) => 'slot1:' + c.repeat(64)

describe('the one order of the checks of a key log entry', async () => {
  const laptop = testKey()
  const tablet = testKey()
  const phone = testKey()
  const stranger = testKey()
  const paper = testKey('sk-ed25519')
  const spare = testKey('sk-ed25519')
  const later = testKey('sk-ed25519')
  const many = Array.from({ length: 17 }, () => testKey())
  const e0 = await inception([laptop, tablet], [paper])
  const e1 = await rotation(e0, 1, paper, [phone], [spare, laptop], { anchors: [{ id: stmt('a'), slot: slot('a') }] })

  type Draft = {
    entry: Entry & Record<string, unknown>
    signers: (typeof laptop)[]
    extra: string[]
    bytes?: Uint8Array
    total?: number
  }
  const base = async (): Promise<Draft> => ({
    entry: {
      v: KEYLOG_VERSION,
      kind: 'rotation',
      seq: 2,
      previous: await recordId('keylog1', e1.bytes),
      devices: [phone.publicKey],
      next: [await commitment(later.publicKey)],
      retain: [],
      suites: ['ssh-ed25519'],
      reveals: [spare.publicKey],
      anchors: [{ id: stmt('b'), slot: slot('b') }],
    },
    signers: [spare],
    extra: [],
  })
  const fault: Record<number, (d: Draft) => void> = {
    1: (d) => (d.bytes = new Uint8Array(65_537)),
    2: (d) => (d.total = MAX_ENTRY_SIGNATURES + 1),
    3: (d) => (d.entry.extra = 1),
    4: (d) => (d.entry.seq = 5),
    5: (d) => (d.entry.next = []),
    6: (d) => (d.entry.devices = many.map((k) => k.publicKey).toSorted(compareUtf8)),
    8: (d) => (d.entry.suites = [...d.entry.suites, 'ssh-rsa'].toSorted(compareUtf8)),
    9: (d) => (d.entry.devices = [...d.entry.devices, stranger.publicKey + ' comment'].toSorted(compareUtf8)),
    10: (d) => (d.entry.reveals = [stranger.publicKey]),
    11: (d) => (d.entry.reveals = [laptop.publicKey]),
    12: (d) => (d.entry.devices = [...d.entry.devices, ...d.entry.reveals!].toSorted(compareUtf8)),
    13: (d) => (d.entry.devices = [...d.entry.devices, paper.publicKey].toSorted(compareUtf8)),
    14: (d) => (d.entry.anchors = [{ id: stmt('a'), slot: slot('a') }]),
    15: (d) => d.extra.push('junk'),
    16: (d) => (d.signers = [stranger]),
  }
  const STEPS = [1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 12, 13, 14, 15, 16]
  const build = (d: Draft): Signed => {
    const bytes = d.bytes ?? (d.entry.extra !== undefined ? encodeRecord(d.entry as never) : encodeEntry(d.entry))
    const signatures = [...d.signers.map((k) => k.sign(bytes, KEYLOG_NAMESPACE)), ...d.extra]
    while (d.total !== undefined && signatures.length < d.total) signatures.push('junk')
    return { bytes, signatures }
  }
  const reasonOf = async (...steps: number[]) => {
    const d = await base()
    for (const step of steps) fault[step]!(d)
    const result = await verifyLog([e0, e1, build(d)])
    return result.status === 'invalid' ? `${result.at}: ${result.reason}` : result.status
  }

  it('accepts the entry with no fault', async () => {
    expect(await reasonOf()).toBe('valid')
  })

  it('gives the text of each step for its fault alone', async () => {
    for (const step of STEPS) expect([step, await reasonOf(step)]).toEqual([step, `2: ${TEXT[step]}`])
  })

  it('gives the text of the earlier step for each pair of steps', async () => {
    const wrong: string[] = []
    for (let i = 0; i < STEPS.length; i++)
      for (let j = i + 1; j < STEPS.length; j++) {
        const a = STEPS[i]!
        const b = STEPS[j]!
        if (a === 10 && b === 11) continue
        if (a === 10 && b === 12) continue
        if (a === 11 && b === 12) continue
        const got = await reasonOf(a, b)
        if (got !== `2: ${TEXT[a]}`) wrong.push(`(${a}, ${b}) ${got}`)
      }
    expect(wrong).toEqual([])
  })

  it('checks the size of each signature in step 2, after their number', async () => {
    const long = 'x'.repeat(MAX_SIGNATURE_TEXT + 1)
    const d = await base()
    d.extra.push(long)
    expect(await verifyLog([e0, e1, build(d)])).toEqual({
      status: 'invalid',
      at: 2,
      reason: 'A signature of the entry is too long.',
    })
    const at = await base()
    at.extra.push('x'.repeat(MAX_SIGNATURE_TEXT))
    expect(await verifyLog([e0, e1, build(at)])).toMatchObject({ reason: TEXT[15] })
    fault[2]!(d)
    expect(await verifyLog([e0, e1, build(d)])).toMatchObject({ reason: TEXT[2] })
    fault[3]!(d)
    d.total = undefined
    expect(await verifyLog([e0, e1, build(d)])).toMatchObject({ reason: 'A signature of the entry is too long.' })
  })

  it('checks the length of the log before entry 0', async () => {
    const log = Array.from({ length: MAX_LOG_ENTRIES + 1 }, () => ({
      bytes: new Uint8Array(65_537),
      signatures: [],
    }))
    expect(await verifyLog(log)).toEqual({
      status: 'invalid',
      at: MAX_LOG_ENTRIES,
      reason: `The key log has more than ${MAX_LOG_ENTRIES} entries.`,
    })
  })
})
