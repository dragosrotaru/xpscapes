import { describe, expect, it } from 'vitest'
import { compareUtf8 } from '../../canonical/_domain/canonical.ts'
import {
  commitment,
  encodeEntry,
  KEYLOG_NAMESPACE,
  KEYLOG_VERSION,
  verifyLog,
  type Entry,
  type Signed,
} from './keylog.ts'
import { recordId } from '../../release/_domain/record.ts'
import { inception, rotation, testKey, type TestKey } from './testing.ts'

/**
 * Proof of possession in a rotation (docs/packages/protocol/policy-change.md, the key log entry). A rotation
 * entry is signed by the rotation key that it reveals and by each device key that it adds. The rotation keys
 * and the device keys of one log never meet. Without these rules a person could list a device key of another
 * person, and one signature of that device would count for two persons.
 */

const MISSING = 'A signature of the entry is missing or bad.'
const COUNT = 'The entry has the wrong number of signatures.'
const REVEAL_IS_DEVICE = 'The rotation key of an entry cannot be one of its device keys.'
const ROTATED_IS_DEVICE = 'A key that rotated the log cannot be a device key.'

/** A rotation entry with these fields, and the bytes that a signer signs. */
async function entryAfter(
  before: Signed,
  seq: number,
  reveal: TestKey,
  devices: TestKey[],
  next: TestKey[],
): Promise<Uint8Array> {
  const entry: Entry = {
    v: KEYLOG_VERSION,
    kind: 'rotation',
    seq,
    previous: await recordId('keylog1', before.bytes),
    devices: devices.map((d) => d.publicKey).toSorted(compareUtf8),
    next: (await Promise.all(next.map((k) => commitment(k.publicKey)))).toSorted(compareUtf8),
    retain: [],
    suites: ['ssh-ed25519'],
    reveals: [reveal.publicKey],
  }
  return encodeEntry(entry)
}

const sign = (bytes: Uint8Array, ...keys: TestKey[]) => keys.map((key) => key.sign(bytes, KEYLOG_NAMESPACE))

describe('the root cause: a rotation lists a device key of another person', () => {
  const alice = testKey()
  const bob = testKey()
  const bobPaper = testKey('sk-ed25519')
  const bobSpare = testKey('sk-ed25519')

  it('refuses a rotation that lists the device key of another person with no signature of that key', async () => {
    const first = await inception([bob], [bobPaper])
    const bytes = await entryAfter(first, 1, bobPaper, [bob, alice], [bobSpare])
    // Only the rotation key of Bob signs. Alice never signed anything for the log of Bob.
    expect(await verifyLog([first, { bytes, signatures: sign(bytes, bobPaper) }])).toEqual({
      status: 'invalid',
      at: 1,
      reason: COUNT,
    })
    // The count is right, but the second signature is of the rotation key again.
    expect(await verifyLog([first, { bytes, signatures: sign(bytes, bobPaper, bobPaper) }])).toEqual({
      status: 'invalid',
      at: 1,
      reason: MISSING,
    })
  })

  it('accepts the same rotation when the added device signs it', async () => {
    const first = await inception([bob], [bobPaper])
    const bytes = await entryAfter(first, 1, bobPaper, [bob, alice], [bobSpare])
    expect((await verifyLog([first, { bytes, signatures: sign(bytes, bobPaper, alice) }])).status).toBe('valid')
  })
})

describe('the proof of possession: each device that a rotation adds signs it', () => {
  const laptop = testKey()
  const phone = testKey()
  const tablet = testKey()
  const stranger = testKey()
  const paper = testKey('sk-ed25519')
  const spare = testKey('sk-ed25519')
  const later = testKey('sk-ed25519')

  it('refuses an added device with no signature', async () => {
    const first = await inception([laptop], [paper])
    const bytes = await entryAfter(first, 1, paper, [laptop, phone], [spare])
    expect(await verifyLog([first, { bytes, signatures: sign(bytes, paper) }])).toMatchObject({ reason: COUNT })
  })

  it('refuses a signature of the added device over other bytes', async () => {
    const first = await inception([laptop], [paper])
    const bytes = await entryAfter(first, 1, paper, [laptop, phone], [spare])
    const other = await entryAfter(first, 1, paper, [laptop, phone], [later])
    const signatures = [...sign(bytes, paper), ...sign(other, phone)]
    expect(await verifyLog([first, { bytes, signatures }])).toMatchObject({ status: 'invalid', reason: MISSING })
  })

  it('refuses a signature of the added device in another namespace', async () => {
    const first = await inception([laptop], [paper])
    const bytes = await entryAfter(first, 1, paper, [laptop, phone], [spare])
    const signatures = [...sign(bytes, paper), phone.sign(bytes, 'xpscapes-release@1')]
    expect(await verifyLog([first, { bytes, signatures }])).toMatchObject({ status: 'invalid', reason: MISSING })
  })

  it('refuses a signature of another key in place of the added device', async () => {
    const first = await inception([laptop], [paper])
    const bytes = await entryAfter(first, 1, paper, [laptop, phone], [spare])
    for (const signer of [stranger, laptop]) {
      expect(await verifyLog([first, { bytes, signatures: sign(bytes, paper, signer) }])).toMatchObject({
        status: 'invalid',
        reason: MISSING,
      })
    }
  })

  it('refuses the signature of the rotation key given twice', async () => {
    const first = await inception([laptop], [paper])
    const bytes = await entryAfter(first, 1, paper, [laptop, phone], [spare])
    expect(await verifyLog([first, { bytes, signatures: sign(bytes, paper, paper) }])).toMatchObject({
      status: 'invalid',
      reason: MISSING,
    })
  })

  it('refuses a device that an older entry held and a later entry removed', async () => {
    const first = await inception([laptop, phone], [paper])
    // The removal adds nothing: the rotation key alone signs it.
    const second = await rotation(first, 1, paper, [laptop], [spare])
    expect(second.signatures).toHaveLength(1)
    expect((await verifyLog([first, second])).status).toBe('valid')
    const bytes = await entryAfter(second, 2, spare, [laptop, phone], [later])
    expect(await verifyLog([first, second, { bytes, signatures: sign(bytes, spare, phone) }])).toMatchObject({
      status: 'invalid',
      at: 2,
      reason: 'A device key that an earlier entry removed cannot be added again.',
    })
  })

  it('needs only the rotation key for a rotation that only removes devices, and refuses one more signature', async () => {
    const first = await inception([laptop, phone, tablet], [paper])
    const bytes = await entryAfter(first, 1, paper, [tablet, laptop], [spare])
    expect((await verifyLog([first, { bytes, signatures: sign(bytes, paper) }])).status).toBe('valid')
    // A device that stays does not sign: one more signature is the wrong count.
    expect(await verifyLog([first, { bytes, signatures: sign(bytes, paper, laptop) }])).toMatchObject({
      status: 'invalid',
      reason: COUNT,
    })
  })

  it('needs no device signature for a device that stays, also when the list changes its order', async () => {
    const first = await inception([laptop, phone], [paper])
    const bytes = await entryAfter(first, 1, paper, [phone, laptop], [spare])
    expect((await verifyLog([first, { bytes, signatures: sign(bytes, paper) }])).status).toBe('valid')
  })

  it('needs a signature of each of two added devices', async () => {
    const first = await inception([laptop], [paper])
    const bytes = await entryAfter(first, 1, paper, [phone, laptop, tablet], [spare])
    const log = (signatures: string[]) => verifyLog([first, { bytes, signatures }])
    expect(await log(sign(bytes, paper, phone))).toMatchObject({ status: 'invalid', reason: COUNT })
    expect(await log(sign(bytes, paper, tablet))).toMatchObject({ status: 'invalid', reason: COUNT })
    expect(await log(sign(bytes, paper, phone, phone))).toMatchObject({ status: 'invalid', reason: MISSING })
    expect(await log(sign(bytes, paper, phone, laptop))).toMatchObject({ status: 'invalid', reason: MISSING })
    expect((await log(sign(bytes, paper, phone, tablet))).status).toBe('valid')
    // The loop finds the signature of each signer in any place of the list.
    expect((await log(sign(bytes, tablet, phone, paper))).status).toBe('valid')
  })

  it('makes each added device of the test helper sign, in the order of the signers', async () => {
    const first = await inception([laptop], [paper])
    const second = await rotation(first, 1, paper, [phone, laptop, tablet], [spare])
    expect(second.signatures).toEqual(sign(second.bytes, paper, phone, tablet))
    expect((await verifyLog([first, second])).status).toBe('valid')
  })

  it('demands a touch and a PIN of an added hardware device', async () => {
    const token = testKey('sk-ed25519')
    const first = await inception([laptop], [paper])
    const bytes = await entryAfter(first, 1, paper, [laptop, token], [spare])
    const signed = (flags: number) => [...sign(bytes, paper), token.sign(bytes, KEYLOG_NAMESPACE, flags)]
    // 0x01 is the presence flag, 0x04 the verification flag.
    for (const flags of [0x00, 0x01, 0x04]) {
      expect(await verifyLog([first, { bytes, signatures: signed(flags) }])).toMatchObject({
        status: 'invalid',
        reason: MISSING,
      })
    }
    expect((await verifyLog([first, { bytes, signatures: signed(0x05) }])).status).toBe('valid')
  })
})

describe('the rotation keys and the device keys of one log never meet', () => {
  const laptop = testKey()
  const paper = testKey('sk-ed25519')
  const spare = testKey('sk-ed25519')
  const later = testKey('sk-ed25519')

  it('refuses an entry that lists its own rotation key as a device, also when it signs twice', async () => {
    const first = await inception([laptop], [paper])
    const bytes = await entryAfter(first, 1, paper, [laptop, paper], [spare])
    for (const signatures of [sign(bytes, paper), sign(bytes, paper, paper)]) {
      expect(await verifyLog([first, { bytes, signatures }])).toEqual({
        status: 'invalid',
        at: 1,
        reason: REVEAL_IS_DEVICE,
      })
    }
  })

  it('refuses an entry that lists the rotation key of an earlier entry as a device', async () => {
    const first = await inception([laptop], [paper])
    const second = await rotation(first, 1, paper, [laptop], [spare])
    const bytes = await entryAfter(second, 2, spare, [laptop, paper], [later])
    // The old rotation key signs as an added device: the signatures are complete, the rule refuses the key.
    expect(await verifyLog([first, second, { bytes, signatures: sign(bytes, spare, paper) }])).toEqual({
      status: 'invalid',
      at: 2,
      reason: ROTATED_IS_DEVICE,
    })
    // Two entries later the old rotation key is still not a device key.
    const third = await rotation(second, 2, spare, [laptop], [later])
    const fourth = await entryAfter(third, 3, later, [laptop, paper], [spare])
    expect(await verifyLog([first, second, third, { bytes: fourth, signatures: sign(fourth, later, paper) }])).toEqual({
      status: 'invalid',
      at: 3,
      reason: ROTATED_IS_DEVICE,
    })
  })

  it('still refuses a former device key as a rotation key', async () => {
    const first = await inception([laptop], [paper])
    const desktop = testKey()
    // The person removes the laptop and names its key as the next rotation key by mistake.
    const second = await rotation(first, 1, paper, [desktop], [laptop])
    expect((await verifyLog([first, second])).status).toBe('valid')
    const third = await rotation(second, 2, laptop, [desktop], [later])
    expect(await verifyLog([first, second, third])).toEqual({
      status: 'invalid',
      at: 2,
      reason: 'A key that is or was a device key cannot rotate the log.',
    })
  })
})
