import { describe, expect, it } from 'vitest'
import { compareLogs, signerAt, verifyLog } from './keylog.ts'
import { recordId } from '../../release/_domain/record.ts'
import { inception, rotation, testKey } from './testing.ts'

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
