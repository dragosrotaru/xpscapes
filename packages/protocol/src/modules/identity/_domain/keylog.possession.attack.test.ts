import { describe, expect, it } from 'vitest'
import { compareUtf8 } from '../../canonical/_domain/canonical.ts'
import {
  commitment,
  compareLogs,
  keyLine,
  encodeEntry,
  KEYLOG_NAMESPACE,
  KEYLOG_VERSION,
  MAX_ENTRY_BYTES,
  MAX_ENTRY_DEVICES,
  MAX_ENTRY_NEXT,
  MAX_ENTRY_SIGNATURES,
  MAX_ROTATION_SIGNATURES,
  mergeLogs,
  verifyLog,
  type Anchor,
  type Entry,
  type LogState,
  type Signed,
} from './keylog.ts'
import { createHash } from 'node:crypto'
import {
  armorSignature,
  hasMlDsa,
  readPublicKey,
  signatureBlob,
  verifySignature,
  XPSCAPES_APPLICATION,
} from './sshsig.ts'
import { decodeRecord, recordId } from '../../release/_domain/record.ts'
import { hybridKey, inception, rotation, testKey, type TestKey } from './testing.ts'

/**
 * Attacks on the proof of possession of a key log (docs/packages/protocol/policy-change.md, the key log entry):
 * a log must never name a device key that its holder did not sign for in THIS entry of THIS log, a rotation key
 * and a device key of one log never meet, one entry names a device key once, and an entry has limits that the
 * reader checks before it checks a signature.
 */

const MISSING = 'A signature of the entry is missing or bad.'
const COUNT = 'The entry has the wrong number of signatures.'
const TWICE = 'The entry does not have the fields of a key log entry.'
const TOO_LARGE = 'An entry of the key log is too large.'
const TOO_MANY_DEVICES = 'An entry names more than 16 device keys.'
const TOO_MANY_NEXT = 'An entry names more than 16 next rotation keys.'
const TOO_MANY_SIGNATURES = 'An entry has more than 112 signatures.'
const NOT_A_LINE = 'A device key must be a .pub line with no comment.'

type Fields = { devices: string[]; next: string[]; retain?: string[]; suites?: string[]; anchors?: Anchor[] }

/** The bytes of a rotation entry after `before`, with keys given as lines. */
async function rotationBytes(before: Signed, seq: number, reveal: string, fields: Fields): Promise<Uint8Array> {
  const entry: Entry = {
    v: KEYLOG_VERSION,
    kind: 'rotation',
    seq,
    previous: await recordId('keylog1', before.bytes),
    devices: [...fields.devices].toSorted(compareUtf8),
    next: [...fields.next].toSorted(compareUtf8),
    retain: [...(fields.retain ?? [])].toSorted(compareUtf8),
    suites: [...(fields.suites ?? ['ssh-ed25519'])].toSorted(compareUtf8),
    reveals: [reveal],
    ...(fields.anchors === undefined
      ? {}
      : { anchors: [...fields.anchors].toSorted((a, b) => compareUtf8(a.id, b.id)) }),
  }
  return encodeEntry(entry)
}

/** The bytes of a first entry with keys given as lines. */
function inceptionBytes(devices: string[], next: string[], suites = ['ssh-ed25519']): Uint8Array {
  return encodeEntry({
    v: KEYLOG_VERSION,
    kind: 'inception',
    seq: 0,
    previous: null,
    devices: [...devices].toSorted(compareUtf8),
    next: [...next].toSorted(compareUtf8),
    retain: [],
    suites: [...suites].toSorted(compareUtf8),
  })
}

const sign = (bytes: Uint8Array, ...keys: TestKey[]) => keys.map((key) => key.sign(bytes, KEYLOG_NAMESPACE))
const lines = (...keys: TestKey[]) => keys.map((key) => key.publicKey)
const stmt = (n: string) => 'stmt1:' + n.repeat(64)
const slot = (n: string) => 'slot1:' + n.repeat(64)
const commit = (...keys: { publicKey: string }[]) => Promise.all(keys.map((key) => commitment(key.publicKey)))

async function stateOf(...log: Signed[]): Promise<LogState> {
  const result = await verifyLog(log)
  if (result.status !== 'valid') throw new Error(result.reason)
  return result.state
}

describe('a device signature that is not for this entry of this log', () => {
  const laptop = testKey()
  const phone = testKey()
  const paper = testKey('sk-ed25519')
  const spare = testKey('sk-ed25519')
  const later = testKey('sk-ed25519')

  it('refuses a signature of the device over another entry of the same log', async () => {
    const first = await inception([laptop, phone], [paper])
    const second = await rotation(first, 1, paper, [laptop], [spare])
    const bytes = await rotationBytes(second, 2, spare.publicKey, {
      devices: lines(laptop, phone),
      next: await commit(later),
    })
    // The phone signed the first entry. That signature is not for entry 2.
    const replay = first.signatures[1]!
    expect(await verifyLog([first, second, { bytes, signatures: [...sign(bytes, spare), replay] }])).toEqual({
      status: 'invalid',
      at: 2,
      reason: 'A device key that an earlier entry removed cannot be added again.',
    })
  })

  it('refuses a signature of the device over the same fields in another log', async () => {
    // Another log with the same devices and the same rotation keys: only `previous` differs.
    const mine = await inception([laptop], [paper])
    const otherFirst = { bytes: inceptionBytes(lines(laptop), await commit(paper, spare)), signatures: [] as string[] }
    otherFirst.signatures = sign(otherFirst.bytes, laptop)
    const fields = { devices: lines(laptop, phone), next: await commit(later) }
    const bytes = await rotationBytes(mine, 1, paper.publicKey, fields)
    const elsewhere = await rotationBytes(otherFirst, 1, paper.publicKey, fields)
    expect(
      (await verifyLog([otherFirst, { bytes: elsewhere, signatures: sign(elsewhere, paper, phone) }])).status,
    ).toBe('valid')
    const signatures = [...sign(bytes, paper), ...sign(elsewhere, phone)]
    expect(await verifyLog([mine, { bytes, signatures }])).toMatchObject({ status: 'invalid', at: 1, reason: MISSING })
  })

  it('refuses a device that one entry removes and the next tries to add again', async () => {
    const first = await inception([laptop, phone], [paper])
    const removed = await rotation(first, 1, paper, [laptop], [spare])
    const bytes = await rotationBytes(removed, 2, spare.publicKey, {
      devices: lines(laptop, phone),
      next: await commit(later),
    })
    for (const old of [first.signatures[1]!, ...sign(removed.bytes, phone)])
      expect(await verifyLog([first, removed, { bytes, signatures: [...sign(bytes, spare), old] }])).toEqual({
        status: 'invalid',
        at: 2,
        reason: 'A device key that an earlier entry removed cannot be added again.',
      })
    expect(await verifyLog([first, removed, { bytes, signatures: sign(bytes, spare, phone) }])).toEqual({
      status: 'invalid',
      at: 2,
      reason: 'A device key that an earlier entry removed cannot be added again.',
    })
  })

  it('refuses the signature of the rotation key in the place of the device, in each order', async () => {
    const first = await inception([laptop], [paper])
    const bytes = await rotationBytes(first, 1, paper.publicKey, {
      devices: lines(laptop, phone),
      next: await commit(spare),
    })
    for (const signatures of [
      sign(bytes, paper, paper),
      [paper.sign(bytes, KEYLOG_NAMESPACE, 0x05, 2), ...sign(bytes, paper)],
    ])
      expect(await verifyLog([first, { bytes, signatures }])).toMatchObject({ status: 'invalid', reason: MISSING })
  })

  it('refuses one signature of the added device given twice', async () => {
    const first = await inception([laptop], [paper])
    const bytes = await rotationBytes(first, 1, paper.publicKey, {
      devices: lines(laptop, phone),
      next: await commit(spare),
    })
    const [a, b] = sign(bytes, paper, phone)
    expect(await verifyLog([first, { bytes, signatures: [a!, b!, b!] }])).toMatchObject({ reason: COUNT })
    expect(await verifyLog([first, { bytes, signatures: [b!, b!] }])).toMatchObject({ reason: MISSING })
  })

  it('accepts the signatures in each order', async () => {
    const tablet = testKey()
    const first = await inception([laptop], [paper])
    const bytes = await rotationBytes(first, 1, paper.publicKey, {
      devices: lines(tablet, laptop, phone),
      next: await commit(spare),
    })
    const [p, t, h] = sign(bytes, paper, tablet, phone)
    for (const signatures of [
      [p!, t!, h!],
      [p!, h!, t!],
      [t!, p!, h!],
      [t!, h!, p!],
      [h!, p!, t!],
      [h!, t!, p!],
    ])
      expect((await verifyLog([first, { bytes, signatures }])).status).toBe('valid')
  })

  it('still needs each device of a first entry, and refuses a signature given for two of them', async () => {
    const bytes = inceptionBytes(lines(laptop, phone), await commit(paper))
    expect(await verifyLog([{ bytes, signatures: sign(bytes, laptop) }])).toMatchObject({ reason: COUNT })
    expect(await verifyLog([{ bytes, signatures: sign(bytes, laptop, laptop) }])).toMatchObject({ reason: MISSING })
    expect((await verifyLog([{ bytes, signatures: sign(bytes, phone, laptop) }])).status).toBe('valid')
  })
})

describe('a key in another spelling', () => {
  const laptop = testKey()
  const paper = testKey('sk-ed25519')
  const spare = testKey('sk-ed25519')

  it('refuses a device line with a comment, other spaces, or another base64 of the same blob', async () => {
    const token = testKey('sk-ed25519')
    const [type, data] = token.publicKey.split(' ') as [string, string]
    // The blob of an sk-ed25519 key has 82 bytes: its base64 ends with '==' and 4 bits that a decoder ignores.
    const last = data.at(-3)!
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
    const other = alphabet[alphabet.indexOf(last) + 1]!
    const variants = [token.publicKey + ' laptop', type + '  ' + data, ' ' + token.publicKey]
    const first = await inception([laptop], [paper])
    for (const spelled of variants) {
      const bytes = await rotationBytes(first, 1, paper.publicKey, {
        devices: [laptop.publicKey, spelled],
        next: await commit(spare),
      })
      expect([spelled, await verifyLog([first, { bytes, signatures: sign(bytes, paper, token) }])]).toEqual([
        spelled,
        { status: 'invalid', at: 1, reason: NOT_A_LINE },
      ])
    }
    for (const badBase64 of [type + ' ' + data.slice(0, -3) + other + '==', type + ' ' + data.replace(/=+$/, '')]) {
      expect(() => readPublicKey(badBase64)).toThrow('The key is not base64.')
      expect(() => keyLine(badBase64)).toThrow('The key is not base64.')
      const bytes = await rotationBytes(first, 1, paper.publicKey, {
        devices: [laptop.publicKey, badBase64],
        next: await commit(spare),
      })
      expect([badBase64, await verifyLog([first, { bytes, signatures: sign(bytes, paper, token) }])]).toEqual([
        badBase64,
        { status: 'invalid', at: 1, reason: 'The key is not base64.' },
      ])
    }
  })

  it('refuses a kept device in another spelling: it is never judged the same key', async () => {
    const first = await inception([laptop], [paper])
    const bytes = await rotationBytes(first, 1, paper.publicKey, {
      devices: [laptop.publicKey + ' comment'],
      next: await commit(spare),
    })
    expect(await verifyLog([first, { bytes, signatures: sign(bytes, paper) }])).toMatchObject({ reason: NOT_A_LINE })
  })

  it('refuses a plain key with the public bytes of a hardware key of another person', async () => {
    const alice = testKey('sk-ed25519')
    // The plain key line with the same 32 public bytes: Alice's hardware signature does not check for it.
    const raw = Buffer.from(alice.publicKey.split(' ')[1]!, 'base64').subarray(30, 66)
    const head = Buffer.from([0, 0, 0, 11, ...Buffer.from('ssh-ed25519')])
    const plain = 'ssh-ed25519 ' + Buffer.concat([head, raw]).toString('base64')
    const first = await inception([laptop], [paper])
    const bytes = await rotationBytes(first, 1, paper.publicKey, {
      devices: [laptop.publicKey, plain],
      next: await commit(spare),
    })
    expect(await verifyLog([first, { bytes, signatures: sign(bytes, paper, alice) }])).toMatchObject({
      status: 'invalid',
      reason: MISSING,
    })
  })

  it('refuses a certificate as a device: no signature can prove it', async () => {
    const type = 'ssh-ed25519-cert-v01@openssh.com'
    const blob = Buffer.concat([Buffer.from([0, 0, 0, type.length]), Buffer.from(type), Buffer.alloc(40, 1)])
    const cert = type + ' ' + blob.toString('base64')
    const first = await inception([laptop], [paper])
    const bytes = await rotationBytes(first, 1, paper.publicKey, {
      devices: [laptop.publicKey, cert],
      next: await commit(spare),
    })
    expect(await verifyLog([first, { bytes, signatures: sign(bytes, paper, laptop) }])).toMatchObject({
      status: 'invalid',
      reason: 'The suite ssh-ed25519-cert-v01@openssh.com is not known.',
    })
  })
})

/** An SSH string: 4 bytes of length, then the bytes. */
function sshString(b: Buffer): Buffer {
  const head = Buffer.alloc(4)
  head.writeUInt32BE(b.length)
  return Buffer.concat([head, b])
}

/** The name that OpenSSH 10.5 gave the hybrid type. The protocol refuses it where it reads a key. */
const OLD_HYBRID = 'ssh-mldsa44-ed25519@openssh.com'
const DOOR = `The key type ${OLD_HYBRID} is not allowed. Make the key again with OpenSSH 10.6 or later.`

/**
 * The hybrid key type had two names (OpenSSH 10.5 and OpenSSH 10.6). The bytes that both halves sign do not hold
 * the name, so a signature for one name becomes a signature for the other name by a change of the name alone. The
 * protocol keeps one name, so the line of the other name is refused at the door and never is a second key.
 */
function otherName(line: string): string {
  const blob = Buffer.from(line.split(' ')[1]!, 'base64')
  const rest = blob.subarray(4 + blob.readUInt32BE(0))
  return OLD_HYBRID + ' ' + Buffer.concat([sshString(Buffer.from(OLD_HYBRID)), rest]).toString('base64')
}

/** The commitment to the key of `line` with no check of its type: a hash cannot show a type. */
const rawCommitment = (line: string) =>
  'sha384:' +
  createHash('sha384')
    .update(Buffer.from(line.split(' ')[1]!, 'base64'))
    .digest('hex')

/** The signature of `armored` with its key and its signature type under the other name. */
function renamed(armored: string): string {
  const all = Buffer.from(signatureBlob(armored)!)
  let at = 10
  const take = () => {
    const n = all.readUInt32BE(at)
    const field = all.subarray(at, at + 4 + n)
    at += 4 + n
    return field
  }
  const key = take()
  const namespace = take()
  const reserved = take()
  const hash = take()
  const signature = take().subarray(4)
  const sigRest = signature.subarray(4 + signature.readUInt32BE(0))
  const line = otherName('x ' + key.subarray(4).toString('base64'))
  const newKey = Buffer.from(line.split(' ')[1]!, 'base64')
  const newSig = Buffer.concat([sshString(Buffer.from(OLD_HYBRID)), sigRest])
  const out = Buffer.concat([all.subarray(0, 10), sshString(newKey), namespace, reserved, hash, sshString(newSig)])
  return armorSignature(out)
}

describe('one hybrid key under its other name is refused at the door', async () => {
  const hybrid = await hybridKey()
  const laptop = testKey()
  const spare = testKey('sk-ed25519')
  const hybridSigns = async (bytes: Uint8Array) => hybrid!.sign(bytes, KEYLOG_NAMESPACE)

  it.skipIf(!hybrid)('refuses the other name as a device, as a suite and in a signature', async () => {
    // The renamed signature still checks for the same bytes: the name is not signed. The door refuses it.
    const bytes = inceptionBytes([laptop.publicKey, otherName(hybrid!.publicKey)], await commit(spare))
    const signatures = [...sign(bytes, laptop), renamed(await hybridSigns(bytes))]
    expect(await verifyLog([{ bytes, signatures }])).toEqual({ status: 'invalid', at: 0, reason: DOOR })
    const suite = inceptionBytes([laptop.publicKey, otherName(hybrid!.publicKey)], await commit(spare), [
      'ssh-ed25519',
      OLD_HYBRID,
    ])
    expect(await verifyLog([{ bytes: suite, signatures }])).toEqual({
      status: 'invalid',
      at: 0,
      reason: `The suite ${OLD_HYBRID} is not known.`,
    })
    expect(() => readPublicKey(otherName(hybrid!.publicKey))).toThrow(DOOR)
    expect(() => keyLine(otherName(hybrid!.publicKey))).toThrow(DOOR)
    // The key of the one name with a signature of the other name, and the key of the other name.
    const good = await hybridSigns(bytes)
    const policy = {
      namespace: KEYLOG_NAMESPACE,
      key: readPublicKey(hybrid!.publicKey).blob,
      application: XPSCAPES_APPLICATION,
    }
    expect((await verifySignature(good, bytes, policy)).status).toMatch(/valid|unsupported/)
    expect(await verifySignature(renamed(good), bytes, policy)).toEqual({
      status: 'invalid',
      reason: 'The signature is from another key.',
    })
    const oldBlob = Buffer.from(otherName(hybrid!.publicKey).split(' ')[1]!, 'base64')
    expect(await verifySignature(renamed(good), bytes, { ...policy, key: oldBlob })).toEqual({
      status: 'invalid',
      reason: DOOR,
    })
  })

  it.skipIf(!hybrid)('refuses the rotation key of the entry as a device under its other name', async () => {
    const start = { bytes: inceptionBytes(lines(laptop), await commit(hybrid!)), signatures: [] as string[] }
    start.signatures = sign(start.bytes, laptop)
    const bytes = await rotationBytes(start, 1, hybrid!.publicKey, {
      devices: [laptop.publicKey, otherName(hybrid!.publicKey)],
      next: await commit(spare),
    })
    const once = await hybridSigns(bytes)
    expect(await verifyLog([start, { bytes, signatures: [once, renamed(once)] }])).toEqual({
      status: 'invalid',
      at: 1,
      reason: DOOR,
    })
  })

  it.skipIf(!hybrid)('refuses an earlier rotation key as a device under its other name', async () => {
    const start = { bytes: inceptionBytes(lines(laptop), await commit(hybrid!)), signatures: [] as string[] }
    start.signatures = sign(start.bytes, laptop)
    const second = await rotationBytes(start, 1, hybrid!.publicKey, {
      devices: lines(laptop),
      next: await commit(spare),
    })
    const secondSigned = { bytes: second, signatures: [await hybridSigns(second)] }
    const later = testKey('sk-ed25519')
    const third = await rotationBytes(secondSigned, 2, spare.publicKey, {
      devices: [laptop.publicKey, otherName(hybrid!.publicKey)],
      next: await commit(later),
    })
    const signatures = [...sign(third, spare), renamed(await hybridSigns(third))]
    expect(await verifyLog([start, secondSigned, { bytes: third, signatures }])).toEqual({
      status: 'invalid',
      at: 2,
      reason: DOOR,
    })
  })

  it.skipIf(!hybrid)('refuses a former device as a rotation key under its other name', async () => {
    const paper = testKey('sk-ed25519')
    const suites = ['ssh-ed25519']
    const start = {
      bytes: inceptionBytes([laptop.publicKey, hybrid!.publicKey], await commit(paper), suites),
      signatures: [] as string[],
    }
    start.signatures = [...sign(start.bytes, laptop), await hybridSigns(start.bytes)]
    // The person removes the hybrid device and commits to the other name of its key: a hash shows no name.
    const second = await rotationBytes(start, 1, paper.publicKey, {
      devices: lines(laptop),
      next: [rawCommitment(otherName(hybrid!.publicKey))],
    })
    const secondSigned = { bytes: second, signatures: sign(second, paper) }
    expect((await verifyLog([start, secondSigned])).status).toBe('valid')
    // A thief of the hybrid device tries to change the log: the reveal never passes the door.
    const third = await rotationBytes(secondSigned, 2, otherName(hybrid!.publicKey), {
      devices: lines(laptop),
      next: await commit(spare),
    })
    const signatures = [renamed(await hybridSigns(third))]
    expect(await verifyLog([start, secondSigned, { bytes: third, signatures }])).toEqual({
      status: 'invalid',
      at: 2,
      reason: DOOR,
    })
  })

  it.skipIf(!hybrid)(
    'keeps a device and a commitment to its other name apart: the other name can never rotate',
    async () => {
      const bytes = inceptionBytes([laptop.publicKey, hybrid!.publicKey], [rawCommitment(otherName(hybrid!.publicKey))])
      const signatures = [...sign(bytes, laptop), await hybridSigns(bytes)]
      const result = await verifyLog([{ bytes, signatures }])
      expect(result.status).toBe((await hasMlDsa()) ? 'valid' : 'cannot-verify')
    },
  )

  it.skipIf(!hybrid)('refuses one hybrid key under its two names in one entry', async () => {
    const bytes = inceptionBytes(
      [laptop.publicKey, hybrid!.publicKey, otherName(hybrid!.publicKey)],
      await commit(spare),
    )
    const once = await hybridSigns(bytes)
    expect(await verifyLog([{ bytes, signatures: [...sign(bytes, laptop), once, renamed(once)] }])).toEqual({
      status: 'invalid',
      at: 0,
      reason: DOOR,
    })
  })
})

describe('one device key one time in an entry', () => {
  const laptop = testKey()
  const phone = testKey()
  const paper = testKey('sk-ed25519')
  const spare = testKey('sk-ed25519')

  it('refuses a first entry that names a device twice, also when the extra signature is junk', async () => {
    const bytes = inceptionBytes(lines(laptop, phone, laptop), await commit(paper))
    for (const signatures of [sign(bytes, laptop, phone, laptop), [...sign(bytes, laptop, phone), 'junk']])
      expect(await verifyLog([{ bytes, signatures }])).toEqual({ status: 'invalid', at: 0, reason: TWICE })
  })

  it('refuses a rotation that adds one device twice, also when the extra signature is junk', async () => {
    const first = await inception([laptop], [paper])
    const bytes = await rotationBytes(first, 1, paper.publicKey, {
      devices: lines(laptop, phone, phone),
      next: await commit(spare),
    })
    for (const signatures of [sign(bytes, paper, phone, phone), [...sign(bytes, paper, phone), 'junk']])
      expect(await verifyLog([first, { bytes, signatures }])).toEqual({ status: 'invalid', at: 1, reason: TWICE })
  })

  it('refuses a rotation that keeps one device twice', async () => {
    const first = await inception([laptop], [paper])
    const bytes = await rotationBytes(first, 1, paper.publicKey, {
      devices: lines(laptop, laptop),
      next: await commit(spare),
    })
    expect(await verifyLog([first, { bytes, signatures: sign(bytes, paper) }])).toEqual({
      status: 'invalid',
      at: 1,
      reason: TWICE,
    })
  })
})

describe('the limits of an entry come before any hash or signature', () => {
  const paper = testKey('sk-ed25519')
  const spare = testKey('sk-ed25519')

  it('names the limits', () => {
    expect([MAX_ENTRY_BYTES, MAX_ENTRY_DEVICES, MAX_ENTRY_SIGNATURES, MAX_ROTATION_SIGNATURES, MAX_ENTRY_NEXT]).toEqual(
      [65536, 16, 112, 32, 16],
    )
  })

  it('accepts a first entry of 16 devices and refuses one of 17', async () => {
    const keys = Array.from({ length: 17 }, () => testKey())
    const at16 = inceptionBytes(lines(...keys.slice(0, 16)), await commit(paper))
    expect((await verifyLog([{ bytes: at16, signatures: sign(at16, ...keys.slice(0, 16)) }])).status).toBe('valid')
    const at17 = inceptionBytes(lines(...keys), await commit(paper))
    expect(await verifyLog([{ bytes: at17, signatures: sign(at17, ...keys.slice(0, 16)) }])).toEqual({
      status: 'invalid',
      at: 0,
      reason: TOO_MANY_DEVICES,
    })
    // With 17 signatures (below MAX_ENTRY_SIGNATURES=112), step 6 (MAX_ENTRY_DEVICES=16) catches it.
    expect(await verifyLog([{ bytes: at17, signatures: sign(at17, ...keys) }])).toEqual({
      status: 'invalid',
      at: 0,
      reason: TOO_MANY_DEVICES,
    })
  })

  it('accepts a rotation that adds 15 or 16 devices (within MAX_ROTATION_SIGNATURES=32)', async () => {
    const laptop = testKey()
    const keys = Array.from({ length: 16 }, () => testKey())
    const first = await inception([laptop], [paper])
    const add15 = await rotationBytes(first, 1, paper.publicKey, {
      devices: lines(laptop, ...keys.slice(0, 15)),
      next: await commit(spare),
    })
    expect(
      (await verifyLog([first, { bytes: add15, signatures: sign(add15, paper, ...keys.slice(0, 15)) }])).status,
    ).toBe('valid')
    // Fifteen signatures for 16 signers: the count.
    expect(
      await verifyLog([first, { bytes: add15, signatures: sign(add15, paper, ...keys.slice(0, 14)) }]),
    ).toMatchObject({ reason: COUNT })
    const add16 = await rotationBytes(first, 1, paper.publicKey, { devices: lines(...keys), next: await commit(spare) })
    expect((await verifyLog([first, { bytes: add16, signatures: sign(add16, paper, ...keys) }])).status).toBe('valid')
  })

  it('refuses 113 signatures before it checks one, also junk ones', async () => {
    const laptop = testKey()
    const bytes = inceptionBytes(lines(laptop), await commit(paper))
    const signatures = [...sign(bytes, laptop), ...Array.from({ length: 112 }, () => 'junk')]
    expect(await verifyLog([{ bytes, signatures }])).toEqual({ status: 'invalid', at: 0, reason: TOO_MANY_SIGNATURES })
  })

  it('accepts 16 next rotation keys and refuses 17', async () => {
    const laptop = testKey()
    const next = Array.from({ length: 17 }, () => testKey('sk-ed25519'))
    const at16 = inceptionBytes(lines(laptop), await commit(...next.slice(0, 16)))
    expect((await verifyLog([{ bytes: at16, signatures: sign(at16, laptop) }])).status).toBe('valid')
    const at17 = inceptionBytes(lines(laptop), await commit(...next))
    expect(await verifyLog([{ bytes: at17, signatures: sign(at17, laptop) }])).toEqual({
      status: 'invalid',
      at: 0,
      reason: TOO_MANY_NEXT,
    })
  })

  it('refuses an entry over 65536 bytes before it decodes it, and accepts one at the limit', async () => {
    const laptop = testKey()
    const next = await commit(paper)
    // One long suite name that is not known pads the entry to an exact size.
    const make = (size: number) => {
      let pad = 1
      let bytes = inceptionBytes(lines(laptop), next, ['ssh-ed25519', 'x'])
      while (bytes.length !== size) {
        pad += size - bytes.length
        bytes = inceptionBytes(lines(laptop), next, ['ssh-ed25519', 'x'.repeat(pad)])
      }
      return bytes
    }
    for (const size of [65535, 65536]) {
      const bytes = make(size)
      expect(bytes.length).toBe(size)
      expect(await verifyLog([{ bytes, signatures: sign(bytes, laptop) }])).toMatchObject({
        reason: expect.stringMatching(/^The suite x+ is not known\.$/),
      })
    }
    const over = make(65537)
    expect(await verifyLog([{ bytes: over, signatures: sign(over, laptop) }])).toEqual({
      status: 'invalid',
      at: 0,
      reason: TOO_LARGE,
    })
    // Bytes that do not decode: the size comes first.
    expect(await verifyLog([{ bytes: new Uint8Array(65537), signatures: [] }])).toEqual({
      status: 'invalid',
      at: 0,
      reason: TOO_LARGE,
    })
  })

  it(
    'checks a log of 128 entries with the most devices and signatures in limited time',
    { timeout: 300_000 },
    async () => {
      const rotations = Array.from({ length: 128 }, () => testKey())
      let devices = Array.from({ length: 16 }, () => testKey())
      const log: Signed[] = []
      const bytes0 = inceptionBytes(lines(...devices), await commit(rotations[0]!))
      log.push({ bytes: bytes0, signatures: sign(bytes0, ...devices) })
      for (let seq = 1; seq < 128; seq++) {
        // One device stays, 15 are new: 16 signers, the most.
        const fresh = Array.from({ length: 15 }, () => testKey())
        devices = [devices[0]!, ...fresh]
        const bytes = await rotationBytes(log.at(-1)!, seq, rotations[seq - 1]!.publicKey, {
          devices: lines(...devices),
          next: await commit(rotations[seq]!),
        })
        // The rotation key signs last: the loop meets it after each other signature.
        log.push({ bytes, signatures: [...sign(bytes, ...fresh).toReversed(), ...sign(bytes, rotations[seq - 1]!)] })
      }
      const started = performance.now()
      const result = await verifyLog(log)
      const ms = performance.now() - started
      expect(result.status).toBe('valid')
      expect(ms).toBeLessThan(120_000)
    },
  )
})

describe('the reverse: correct entries that the rules must keep', () => {
  const laptop = testKey()
  const phone = testKey()
  const paper = testKey('sk-ed25519')
  const spare = testKey('sk-ed25519')
  const later = testKey('sk-ed25519')

  it('accepts a removal only, a change of the next rotation keys only, an anchor entry and a retain entry', async () => {
    const first = await inception([laptop, phone], [paper])
    const removal = await rotation(first, 1, paper, [laptop], [spare], { retain: [stmt('a')] })
    const nextOnly = await rotation(removal, 2, spare, [laptop], [later, testKey('sk-ed25519')])
    const anchors = [{ id: stmt('b'), slot: slot('c') }]
    const anchor = await rotation(nextOnly, 3, later, [laptop], [testKey('sk-ed25519')], { anchors })
    for (const entry of [removal, nextOnly, anchor]) expect(entry.signatures).toHaveLength(1)
    expect((await verifyLog([first, removal, nextOnly, anchor])).status).toBe('valid')
  })

  it('accepts a change of suites with an added device of the new suite that signs', async () => {
    const token = testKey('sk-ed25519')
    const first = await inception([laptop], [paper])
    const second = await rotation(first, 1, paper, [laptop, token], [spare], {
      suites: ['ssh-ed25519', 'sk-ssh-ed25519@openssh.com'],
    })
    expect(second.signatures).toHaveLength(2)
    expect((await verifyLog([first, second])).status).toBe('valid')
  })
})

describe('signerAt, compareLogs and mergeLogs on logs with added devices', () => {
  const laptop = testKey()
  const phone = testKey()
  const paper = testKey('sk-ed25519')
  const spare = testKey('sk-ed25519')
  const later = testKey('sk-ed25519')

  it('refuses re-adding a device that an earlier entry removed', async () => {
    const first = await inception([laptop, phone], [paper])
    const removed = await rotation(first, 1, paper, [laptop], [spare], { retain: [stmt('a')] })
    const again = await rotation(removed, 2, spare, [laptop, phone], [later])
    expect(again.signatures).toHaveLength(2)
    expect(await verifyLog([first, removed, again])).toEqual({
      status: 'invalid',
      at: 2,
      reason: 'A device key that an earlier entry removed cannot be added again.',
    })
  })

  it('compares and merges two forks that add different devices', async () => {
    const first = await inception([laptop], [paper])
    const a = await rotation(first, 1, paper, [laptop, phone], [spare])
    const b = await rotation(first, 1, paper, [laptop, testKey()], [spare])
    const sa = await stateOf(first, a)
    const sb = await stateOf(first, b)
    const s0 = await stateOf(first)
    expect(compareLogs(sa, sb)).toBe('conflict')
    expect(compareLogs(sa, s0)).toBe('ahead')
    const merged = mergeLogs(new Map([[s0.person, s0]]), [
      { state: sa, source: 'a' },
      { state: sb, source: 'b' },
    ])
    expect(merged.logs.get(s0.person)!.entries).toHaveLength(1)
    expect(merged.forked).toMatchObject([{ at: 1, kept: true, sources: ['a', 'b'] }])
    // A copy whose added device did not sign never becomes a state: verifyLog refuses it first.
    const unsigned = { bytes: a.bytes, signatures: a.signatures.slice(0, 1) }
    expect(await verifyLog([first, unsigned])).toMatchObject({ status: 'invalid', reason: COUNT })
  })

  it('makes the helper sort devices by UTF-8 and keep [reveal, added devices]', async () => {
    const first = await inception([laptop], [paper])
    const tablet = testKey()
    const second = await rotation(first, 1, paper, [tablet, laptop, phone], [spare])
    const entry = decodeRecord(second.bytes) as unknown as Entry
    expect(entry.devices).toEqual(lines(tablet, laptop, phone).toSorted(compareUtf8))
    expect(second.signatures).toEqual(sign(second.bytes, paper, tablet, phone))
  })
})

const u32 = (n: number) => Uint8Array.of(n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255)
const field = (b: Uint8Array | string) => {
  const x = typeof b === 'string' ? new TextEncoder().encode(b) : b
  return Uint8Array.from([...u32(x.length), ...x])
}

/** Entry 1 of a log with the text `reveal` in place of the line of the rotation key, signed by that key. */
const withReveal = async (first: Signed, rotationKey: TestKey, device: TestKey, reveal: string) => {
  const entry: Entry = {
    v: KEYLOG_VERSION,
    kind: 'rotation',
    seq: 1,
    previous: await recordId('keylog1', first.bytes),
    devices: [device.publicKey],
    next: [await commitment(testKey('ed25519', 'reveal spelling next').publicKey)],
    retain: [],
    suites: ['ssh-ed25519'],
    reveals: [reveal],
  }
  const bytes = encodeEntry(entry)
  return verifyLog([first, { bytes, signatures: [rotationKey.sign(bytes, KEYLOG_NAMESPACE)] }])
}

describe('one spelling of the rotation key, and no key that any person can sign for', () => {
  const REVEAL = 'A rotation key must be a .pub line with no comment.'
  const SMALL = 'The Ed25519 key is a point of small order. Any person can sign for it.'

  it('refuses each other spelling of the revealed key, so one rotation has one entry ID', async () => {
    const laptop = testKey('ed25519', 'reveal spelling laptop')
    const paper = testKey('sk-ed25519', 'reveal spelling paper')
    const first = await inception([laptop], [paper])
    expect((await withReveal(first, paper, laptop, paper.publicKey)).status).toBe('valid')
    const [type, data] = paper.publicKey.split(' ') as [string, string]
    // The blob of a hardware key has 82 bytes, so its base64 ends with two `=` and 4 unused bits.
    const body = data.replace(/=+$/, '')
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
    const bits = body.slice(0, -1) + alphabet[alphabet.indexOf(body.at(-1)!) + 1] + '=='
    for (const spelling of [
      `${paper.publicKey} comment`,
      `${type}\t${data}`,
      `${type}  ${data}`,
      ` ${paper.publicKey}`,
      `${paper.publicKey}\n`,
    ])
      expect([spelling, await withReveal(first, paper, laptop, spelling)]).toEqual([
        spelling,
        { status: 'invalid', at: 1, reason: REVEAL },
      ])
    for (const badBase64 of [`${type} ${body}`, `${type} ${bits}`]) {
      expect(() => readPublicKey(badBase64)).toThrow('The key is not base64.')
      expect(() => keyLine(badBase64)).toThrow('The key is not base64.')
      expect([badBase64, await withReveal(first, paper, laptop, badBase64)]).toEqual([
        badBase64,
        { status: 'invalid', at: 1, reason: 'The key is not base64.' },
      ])
    }
  })

  it('refuses a device of small order, for which any person makes a signature that checks', async () => {
    const identity = Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? 1 : 0))
    const blob = Uint8Array.from([...field('ssh-ed25519'), ...field(identity)])
    const device = 'ssh-ed25519 ' + btoa(String.fromCharCode(...blob))
    const paper = testKey('sk-ed25519', 'small order paper')
    const bytes = encodeEntry({
      v: KEYLOG_VERSION,
      kind: 'inception',
      seq: 0,
      previous: null,
      devices: [device],
      next: [await commitment(paper.publicKey)],
      retain: [],
      suites: ['ssh-ed25519'],
    })
    // R = the identity point, S = 0: no private key was used.
    const all = Uint8Array.from([
      ...new TextEncoder().encode('SSHSIG'),
      ...u32(1),
      ...field(blob),
      ...field(KEYLOG_NAMESPACE),
      ...field(''),
      ...field('sha512'),
      ...field(
        Uint8Array.from([...field('ssh-ed25519'), ...field(Uint8Array.from([...identity, ...new Uint8Array(32)]))]),
      ),
    ])
    const forged = armorSignature(all)
    expect(await verifyLog([{ bytes, signatures: [forged] }])).toEqual({ status: 'invalid', at: 0, reason: SMALL })
  })
})
