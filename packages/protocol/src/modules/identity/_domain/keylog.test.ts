import { describe, expect, it } from 'vitest'
import { compareLogs, signerAt, verifyLog, type Entry } from './keylog.ts'
import { recordId } from '../../release/_domain/record.ts'
import { inception, rotation, testKey } from './testing.ts'

/** Proofs for `signerAt`: one covers only the ID `stmt1:other`, one covers nothing. */
const other = (retained: string) => retained === 'stmt1:other'
const never = () => false

describe('the key log of a person', () => {
  const laptop = testKey()
  const phone = testKey()
  const paper = testKey('sk-ed25519')
  const spare = testKey('sk-ed25519')

  it('keeps one person through a rotation that a committed key signs', async () => {
    const first = await inception([laptop, phone], [paper, spare])
    const second = await rotation(first, 1, paper, [laptop], [spare])
    const result = await verifyLog([first, second])
    expect(result.status).toBe('valid')
    if (result.status !== 'valid') return
    expect(result.state.person).toBe(await recordId('keylog1', first.bytes))
    expect(result.state.person).toMatch(/^keylog1:[0-9a-f]{64}$/)
    expect(result.state.head).toBe(await recordId('keylog1', second.bytes))
  })

  it('refuses a change that a device key signs, as a thief of a laptop would', async () => {
    const first = await inception([laptop, phone], [paper])
    // The thief signs with the device and reveals the real rotation key, which they do not hold.
    expect(
      (await verifyLog([first, await rotation(first, 1, paper, [laptop], [spare], { signer: laptop })])).status,
    ).toBe('invalid')
    // The thief reveals the device key itself.
    const stolen = await verifyLog([first, await rotation(first, 1, laptop, [laptop], [spare])])
    expect(stolen).toMatchObject({ status: 'invalid', reason: expect.stringContaining('not committed') })
  })

  it('refuses a change by a key that an older entry had as a device, also when an entry names it by mistake', async () => {
    const oldPhone = testKey('sk-ed25519')
    const first = await inception([laptop, oldPhone], [paper])
    // The person removes the old phone, and names its key as the next rotation key by mistake.
    const second = await rotation(first, 1, paper, [laptop], [oldPhone])
    expect((await verifyLog([first, second])).status).toBe('valid')
    // The thief of the old phone now tries to add a key of their own.
    const third = await rotation(second, 2, oldPhone, [laptop, testKey()], [spare])
    expect(await verifyLog([first, second, third])).toMatchObject({
      status: 'invalid',
      at: 2,
      reason: expect.stringContaining('was a device key'),
    })
  })

  it('refuses a rotation key that nobody touched, and a device key that is also a rotation key', async () => {
    const first = await inception([laptop], [paper])
    expect((await verifyLog([first, await rotation(first, 1, paper, [laptop], [spare], { flags: 0 })])).status).toBe(
      'invalid',
    )
    expect(await verifyLog([await inception([laptop], [laptop])])).toMatchObject({
      status: 'invalid',
      reason: expect.stringContaining('also a next'),
    })
  })

  it('refuses an entry that is not in its canonical form, or with the wrong number', async () => {
    const first = await inception([laptop], [paper])
    const padded = new Uint8Array(first.bytes.length + 1)
    padded.set(first.bytes)
    padded[first.bytes.length] = 0x20 // trailing space violates canonical csexp1 framing
    expect((await verifyLog([{ ...first, bytes: padded }])).status).toBe('invalid')
    const second = await rotation(first, 2, paper, [laptop], [spare])
    expect((await verifyLog([first, second])).status).toBe('invalid')
  })

  it('keeps the statements of a removed device only when the removal lists them', async () => {
    const first = await inception([laptop, phone], [paper])
    const second = await rotation(first, 1, paper, [laptop], [spare], { retain: ['stmt1:kept'] })
    const result = await verifyLog([first, second])
    if (result.status !== 'valid') throw new Error(result.reason)
    const old = result.state.entries[0]!.id
    expect(signerAt(result.state, old, phone.publicKey, 'stmt1:kept').status).toBe('valid')
    expect(signerAt(result.state, old, phone.publicKey, 'stmt1:backdated').status).toBe('invalid')
    expect(signerAt(result.state, result.state.head, phone.publicKey, 'stmt1:new').status).toBe('invalid')
    expect(signerAt(result.state, result.state.head, laptop.publicKey, 'stmt1:new').status).toBe('valid')
    expect(signerAt(result.state, 'keylog1:unknown', laptop.publicKey, 'stmt1:new').status).toBe('cannot-verify')
  })

  it('keeps a statement that a kept statement covers, only in the entry that removes the key', async () => {
    const first = await inception([laptop, phone], [paper])
    const second = await rotation(first, 1, paper, [laptop], [spare], { retain: ['stmt1:tip'] })
    const third = await rotation(second, 2, spare, [laptop], [testKey('sk-ed25519')], { retain: ['stmt1:other'] })
    const result = await verifyLog([first, second, third])
    if (result.status !== 'valid') throw new Error(result.reason)
    const old = result.state.entries[0]!.id
    const asked: string[] = []
    const tip = (retained: string) => {
      asked.push(retained)
      return retained === 'stmt1:tip'
    }
    expect(signerAt(result.state, old, phone.publicKey, 'stmt1:early', tip)).toEqual({ status: 'valid', at: 0 })
    // `covers` gets only the IDs of the removing entry, never the ID of an entry after it.
    expect(asked).toEqual(['stmt1:tip'])
    expect(signerAt(result.state, old, phone.publicKey, 'stmt1:early', other).status).toBe('invalid')
    expect(signerAt(result.state, old, phone.publicKey, 'stmt1:early', never).status).toBe('invalid')
    expect(signerAt(result.state, old, phone.publicKey, 'stmt1:tip', never).status).toBe('valid')
    // A key that no entry removed needs no proof, and the head must still be known and hold the key.
    expect(signerAt(result.state, old, laptop.publicKey, 'stmt1:early', never).status).toBe('valid')
    expect(signerAt(result.state, 'keylog1:unknown', phone.publicKey, 'stmt1:early', tip).status).toBe('cannot-verify')
    expect(signerAt(result.state, result.state.head, phone.publicKey, 'stmt1:early', tip).status).toBe('invalid')
  })

  it('gives the answer of no proof when the proof covers nothing, in random logs', async () => {
    const keys = [laptop, phone, testKey(), testKey()]
    const ids = ['stmt1:a', 'stmt1:b', 'stmt1:c', 'stmt1:d']
    let seed = 7
    const random = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
      return (seed >>> 16) % n
    }
    const pick = <T>(list: readonly T[]) => list.filter(() => random(2) === 1)
    for (let n = 0; n < 500; n++) {
      // `signerAt` reads only the entries of the state, so the state needs no signatures here.
      const entries = Array.from({ length: 1 + random(4) }, (_, i) => ({
        id: 'keylog1:' + i,
        entry: { devices: pick(keys).map((k) => k.publicKey), retain: pick(ids) } as Entry,
      }))
      const state = { person: 'keylog1:0', head: entries.at(-1)!.id, entries }
      const head = 'keylog1:' + random(5)
      const key = keys[random(keys.length)]!.publicKey
      const statement = ids[random(ids.length)]!
      const plain = signerAt(state, head, key, statement)
      expect(
        signerAt(state, head, key, statement, () => false),
        String(n),
      ).toEqual(plain)
      expect(
        signerAt(state, head, key, statement, (r) => r === statement),
        String(n),
      ).toEqual(plain)
      // A proof can only turn `invalid` into `valid`.
      const all = signerAt(state, head, key, statement, () => true)
      if (plain.status !== 'invalid') expect(all, String(n)).toEqual(plain)
    }
  })

  it('shows two different entries at one number as a conflict', async () => {
    const first = await inception([laptop], [paper, spare])
    const a = await verifyLog([first, await rotation(first, 1, paper, [laptop], [spare])])
    const b = await verifyLog([first, await rotation(first, 1, spare, [phone], [paper])])
    const short = await verifyLog([first])
    if (a.status !== 'valid' || b.status !== 'valid' || short.status !== 'valid') throw new Error('setup')
    expect(compareLogs(a.state, b.state)).toBe('conflict')
    expect(compareLogs(a.state, short.state)).toBe('ahead')
    expect(compareLogs(short.state, a.state)).toBe('behind')
  })
})
