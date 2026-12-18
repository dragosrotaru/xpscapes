import { describe, expect, it } from 'vitest'
import {
  commitment,
  encodeEntry,
  KEYLOG_NAMESPACE,
  MAX_LOG_ENTRIES,
  MAX_SIGNATURE_TEXT,
  verifyLog,
  type Entry,
  type Signed,
} from './keylog.ts'
import { recordId } from '../../release/_domain/record.ts'
import { inception, rotation, testKey } from './testing.ts'

/**
 * The one order of the checks of a key log entry (docs/packages/protocol/policy-change.md). Each reader gives the
 * reason of the EARLIEST step that fails, so an entry with two faults gets one reason everywhere. For each pair of
 * neighbouring steps, an entry with both faults gives the text of the earlier step.
 */

const TEXT: Record<number, string> = {
  1: 'An entry of the key log is too large.',
  2: 'An entry has more than 16 signatures.',
  3: 'The entry does not have the fields of a key log entry.',
  4: 'The entry has the wrong number.',
  5: 'An entry needs device keys, next rotation keys and suites.',
  6: 'An entry names more than 16 device keys.',
  7: 'An entry names one device key twice.',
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
  // Entry 0 names laptop and tablet. Entry 1 (revealed by paper) removes them, adds phone, anchors one record and
  // commits to spare and to laptop: laptop is a former device, so it can never rotate.
  const e0 = await inception([laptop, tablet], [paper])
  const e1 = await rotation(e0, 1, paper, [phone], [spare, laptop], { anchors: [{ id: stmt('a'), slot: slot('a') }] })

  type Draft = {
    entry: Entry & Record<string, unknown>
    signers: (typeof laptop)[]
    extra: string[]
    bytes?: Uint8Array
    total?: number
  }
  /** Entry 2: a good rotation, revealed by spare, that keeps phone and anchors a new record. */
  const base = async (): Promise<Draft> => ({
    entry: {
      v: 1,
      kind: 'rotation',
      seq: 2,
      previous: await recordId('keylog1', e1.bytes),
      devices: [phone.publicKey],
      next: [await commitment(later.publicKey)],
      reveal: spare.publicKey,
      retain: [],
      suites: ['ssh-ed25519'],
      anchors: [{ id: stmt('b'), slot: slot('b') }],
    },
    signers: [spare],
    extra: [],
  })
  const fault: Record<number, (d: Draft) => void> = {
    1: (d) => (d.bytes = new Uint8Array(65_537)),
    2: (d) => (d.total = 17),
    3: (d) => (d.entry.extra = 1),
    4: (d) => (d.entry.seq = 5),
    5: (d) => (d.entry.next = []),
    6: (d) => (d.entry.devices = many.map((k) => k.publicKey)),
    7: (d) => d.entry.devices.push(d.entry.devices[0]!),
    8: (d) => d.entry.suites.push('ssh-rsa'),
    9: (d) => d.entry.devices.push(stranger.publicKey + ' comment'),
    10: (d) => (d.entry.reveal = stranger.publicKey),
    11: (d) => (d.entry.reveal = laptop.publicKey),
    12: (d) => d.entry.devices.push(d.entry.reveal!),
    13: (d) => d.entry.devices.push(paper.publicKey),
    14: (d) => (d.entry.anchors = [{ id: stmt('a'), slot: slot('a') }]),
    15: (d) => d.extra.push('junk'),
    16: (d) => (d.signers = [stranger]),
  }
  const build = (d: Draft): Signed => {
    const bytes = d.bytes ?? encodeEntry(d.entry)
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
    for (let step = 1; step <= 16; step++) expect([step, await reasonOf(step)]).toEqual([step, `2: ${TEXT[step]}`])
  })

  it('gives the text of the earlier step for each pair of neighbouring steps', async () => {
    for (let step = 1; step < 16; step++) {
      // The reveal of step 10 is not committed and was a device: a pair of its own.
      const both =
        step === 10
          ? await (async () => {
              const d = await base()
              d.entry.reveal = tablet.publicKey
              const result = await verifyLog([e0, e1, build(d)])
              return result.status === 'invalid' ? `${result.at}: ${result.reason}` : result.status
            })()
          : await reasonOf(step, step + 1)
      expect([step, step + 1, both]).toEqual([step, step + 1, `2: ${TEXT[step]}`])
    }
  })

  it('gives the text of the earlier step for each pair of steps', async () => {
    const wrong: string[] = []
    for (let a = 1; a < 16; a++)
      for (let b = a + 1; b <= 16; b++) {
        // Steps 10 and 11 both set the reveal: their pair is the special case of the test above.
        if (a === 10 && b === 11) continue
        const got = await reasonOf(a, b)
        if (got !== `2: ${TEXT[a]}`) wrong.push(`(${a}, ${b}) ${got}`)
      }
    expect(wrong).toEqual([])
  })

  const reasonOfFirst = async (...faults: number[]) => {
    const d: Draft = {
      entry: {
        v: 1,
        kind: 'inception',
        seq: 0,
        previous: null,
        devices: [laptop.publicKey],
        next: [await commitment(paper.publicKey)],
        reveal: null,
        retain: [],
        suites: ['ssh-ed25519'],
      },
      signers: [laptop],
      extra: [],
    }
    for (const step of faults) fault[step]!(d)
    const result = await verifyLog([build(d)])
    return result.status === 'invalid' ? `${result.at}: ${result.reason}` : result.status
  }

  it('gives the text of the earlier step for each pair of steps in a first entry', async () => {
    // A first entry has no steps 10 to 14 (an anchor is a fault of step 4 there).
    const steps = [1, 2, 3, 4, 5, 6, 7, 8, 9, 15, 16]
    const wrong: string[] = []
    expect(await reasonOfFirst()).toBe('valid')
    for (const a of steps) {
      const alone = await reasonOfFirst(a)
      if (alone !== `0: ${TEXT[a]}`) wrong.push(`${a} ${alone}`)
      for (const b of steps)
        if (b > a) {
          const got = await reasonOfFirst(a, b)
          if (got !== `0: ${TEXT[a]}`) wrong.push(`(${a}, ${b}) ${got}`)
        }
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
    // A signature at the limit is a signature that does not check: the count fails first.
    const at = await base()
    at.extra.push('x'.repeat(MAX_SIGNATURE_TEXT))
    expect(await verifyLog([e0, e1, build(at)])).toMatchObject({ reason: TEXT[15] })
    // More than 16 signatures, one of them too long: the number comes first.
    fault[2]!(d)
    expect(await verifyLog([e0, e1, build(d)])).toMatchObject({ reason: TEXT[2] })
    // A long signature and a form fault: step 2 comes before step 3.
    fault[3]!(d)
    d.total = undefined
    expect(await verifyLog([e0, e1, build(d)])).toMatchObject({ reason: 'A signature of the entry is too long.' })
  })

  it('keeps the order in a first entry', async () => {
    const first = (change: (e: Entry & Record<string, unknown>) => void, signers = [laptop], extra: string[] = []) => {
      const entry: Entry & Record<string, unknown> = {
        v: 1,
        kind: 'inception',
        seq: 0,
        previous: null,
        devices: [laptop.publicKey],
        next: [],
        reveal: null,
        retain: [],
        suites: ['ssh-ed25519'],
      }
      change(entry)
      const bytes = encodeEntry(entry)
      return verifyLog([{ bytes, signatures: [...signers.map((k) => k.sign(bytes, KEYLOG_NAMESPACE)), ...extra] }])
    }
    const next = [await commitment(paper.publicKey)]
    const laptopCommit = await commitment(laptop.publicKey)
    const cases: [string, (e: Entry & Record<string, unknown>) => void, (typeof laptop)[], string[], string][] = [
      ['(3, 4)', (e) => Object.assign(e, { next, extra: 1, kind: 'rotation' }), [laptop], [], TEXT[3]!],
      [
        '(4, 5)',
        (e) => (e.anchors = [{ id: stmt('c'), slot: slot('c') }]),
        [laptop],
        [],
        'The first entry cannot anchor a record. Only a rotation key can.',
      ],
      ['(5, 6)', (e) => (e.devices = many.map((k) => k.publicKey)), [laptop], [], TEXT[5]!],
      [
        '(8, 9)',
        (e) => Object.assign(e, { next, suites: ['ssh-ed25519', 'ssh-rsa'], devices: [laptop.publicKey + ' c'] }),
        [laptop],
        [],
        TEXT[8]!,
      ],
      ['(9, 15)', (e) => (e.next = [laptopCommit]), [], [], 'A device key is also a next rotation key.'],
      ['(15, 16)', (e) => (e.next = next), [stranger], ['junk'], TEXT[15]!],
      ['16', (e) => (e.next = next), [stranger], [], TEXT[16]!],
      ['none', (e) => (e.next = next), [laptop], [], 'valid'],
    ]
    for (const [name, change, signers, extra, reason] of cases) {
      const result = await first(change, signers, extra)
      expect([name, result.status === 'invalid' ? result.reason : result.status]).toEqual([name, reason])
    }
  })

  it(`refuses a log of more than ${MAX_LOG_ENTRIES} entries before any work`, async () => {
    const junk = { bytes: new Uint8Array(70_000), signatures: [] }
    const log = Array.from({ length: MAX_LOG_ENTRIES + 1 }, () => junk)
    expect(await verifyLog(log)).toEqual({
      status: 'invalid',
      at: 128,
      reason: 'The key log has more than 128 entries.',
    })
    // At the limit the entries are read: the first one is too large.
    expect(await verifyLog(log.slice(1))).toEqual({ status: 'invalid', at: 0, reason: TEXT[1] })
  })
})
