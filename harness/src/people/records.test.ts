import { describe, expect, it } from 'vitest'
import { verifyLog, type LogState } from '../trust/keylog'
import { recordId } from '../trust/record'
import { inception, testKey, type TestKey } from '../trust/testing'
import {
  encode,
  isPath,
  NAMESPACES,
  saltedId,
  verifyDelegated,
  verifyDiscovery,
  verifyMet,
  verifyWithdraw,
  type Delegate,
  type Discovery,
  type Met,
} from './records'

async function person(key: TestKey): Promise<LogState> {
  const r = await verifyLog([await inception([key], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])])
  if (r.status !== 'valid') throw new Error(r.reason)
  return r.state
}
const salt = 'a1'.repeat(16)
const sign = (who: LogState, key: TestKey, bytes: Uint8Array, namespace: string, flags?: number) => ({
  key: key.publicKey,
  keylog: who.head,
  signature: key.sign(bytes, namespace, flags),
})
const inPerson = () => true
const online = () => false
const now = new Date('2026-12-17T12:00:00Z')

describe('the records of the network of people', async () => {
  const aliceKey = testKey('sk-ed25519')
  const bobKey = testKey('sk-ed25519')
  const [alice, bob] = await Promise.all([person(aliceKey), person(bobKey)])
  const met = (extra: Partial<Met> = {}): Met => ({
    v: 1,
    kind: 'met',
    issuer: alice.person,
    subject: bob.person,
    channel: 'in-person',
    issued: '2026-12-01T00:00:00Z',
    expires: '2027-02-28T00:00:00Z',
    salt,
    ...extra,
  })

  it('accepts a met record that a person signed with a touch and a PIN', async () => {
    const bytes = encode(met())
    const result = await verifyMet(bytes, sign(alice, aliceKey, bytes, NAMESPACES.met), { issuer: alice, now })
    expect(result).toMatchObject({ status: 'valid', met: { channel: 'in-person' } })
  })

  it('refuses a record that is too long, about oneself, signed by no device, or with no PIN', async () => {
    for (const bad of [
      met({ expires: '2027-04-30T00:00:00Z' }),
      met({ channel: 'online', expires: '2027-01-20T00:00:00Z' }),
      met({ subject: alice.person }),
    ]) {
      const bytes = encode(bad)
      expect(
        (await verifyMet(bytes, sign(alice, aliceKey, bytes, NAMESPACES.met), { issuer: alice, now })).status,
      ).toBe('invalid')
    }
    const bytes = encode(met())
    const agent = testKey('sk-ed25519')
    expect((await verifyMet(bytes, sign(alice, agent, bytes, NAMESPACES.met), { issuer: alice, now })).status).toBe(
      'invalid',
    )
    expect(
      (await verifyMet(bytes, sign(alice, aliceKey, bytes, NAMESPACES.met, 0x01), { issuer: alice, now })).status,
    ).toBe('invalid')
    expect(
      (await verifyMet(bytes, sign(alice, aliceKey, bytes, NAMESPACES.discovery), { issuer: alice, now })).status,
    ).toBe('invalid')
  })

  it('ends a record at its date, and when the issuer withdraws it, without telling others whose it was', async () => {
    const bytes = encode(met())
    const signer = sign(alice, aliceKey, bytes, NAMESPACES.met)
    expect((await verifyMet(bytes, signer, { issuer: alice, now: new Date('2027-03-01T00:00:00Z') })).status).toBe(
      'expired',
    )
    const id = await recordId('stmt1', bytes)
    const hidden = await saltedId(salt, id)
    expect(hidden).not.toContain(id.slice(6))
    const withdraw = encode({
      v: 1,
      kind: 'withdraw',
      issuer: alice.person,
      sequence: 0,
      previous: null,
      withdrawn: [hidden],
    })
    const log = await verifyWithdraw(withdraw, sign(alice, aliceKey, withdraw, NAMESPACES.withdraw), alice)
    expect(log.status).toBe('valid')
    expect((await verifyMet(bytes, signer, { issuer: alice, now, withdrawn: log.withdrawn })).status).toBe('withdrawn')
  })

  it('lets an agent sign drafts within its count, and never vouch, release or pass on', async () => {
    const agent = testKey()
    const delegate: Delegate = {
      v: 1,
      kind: 'delegate',
      person: alice.person,
      agent: agent.publicKey,
      kinds: ['draft'],
      count: 3,
      expires: '2027-01-01T00:00:00Z',
    }
    const bytes = encode(delegate)
    const delegation = { bytes, signer: sign(alice, aliceKey, bytes, NAMESPACES.delegate) }
    const draft = new TextEncoder().encode('(draft 1)')
    const statement = (kind: string, number: number, key = agent) => ({
      bytes: draft,
      kind,
      number,
      namespace: 'xpscapes-draft@1',
      agentSignature: key.sign(draft, 'xpscapes-draft@1'),
    })
    const options = { person: alice, now }
    expect((await verifyDelegated(statement('draft', 1), delegation, options)).status).toBe('valid')
    expect((await verifyDelegated(statement('draft', 4), delegation, options)).status).toBe('invalid')
    expect((await verifyDelegated(statement('idea', 1), delegation, options)).status).toBe('invalid')
    expect((await verifyDelegated(statement('draft', 1, testKey()), delegation, options)).status).toBe('invalid')
    for (const kind of ['met', 'release', 'pass-on', 'discovery'])
      expect((await verifyDelegated(statement(kind, 1), delegation, options)).status).toBe('invalid')
    const greedy = encode({ ...delegate, kinds: ['draft', 'met'] })
    const signedGreedy = { bytes: greedy, signer: sign(alice, aliceKey, greedy, NAMESPACES.delegate) }
    expect((await verifyDelegated(statement('draft', 1), signedGreedy, options)).status).toBe('invalid')
    expect(
      (
        await verifyDelegated(statement('draft', 1), delegation, {
          person: alice,
          now: new Date('2027-02-01T00:00:00Z'),
        })
      ).status,
    ).toBe('expired')
  })

  it('makes a link a path only when both people agreed, met in person, and the reader is not excluded', async () => {
    const consent = (from: LogState, to: LogState, exclude: string[] = []): Discovery => ({
      v: 1,
      kind: 'discovery',
      person: from.person,
      peer: to.person,
      exclude,
      salt,
      expires: '2027-01-01T00:00:00Z',
    })
    const ab = consent(alice, bob)
    const ba = consent(bob, alice)
    const bytes = encode(ab)
    expect(
      (await verifyDiscovery(bytes, sign(alice, aliceKey, bytes, NAMESPACES.discovery), { person: alice, now })).status,
    ).toBe('valid')
    expect(await isPath(alice.person, bob.person, 'reader', { consents: [ab, ba], metInPerson: inPerson })).toBe(true)
    expect(await isPath(alice.person, bob.person, 'reader', { consents: [ab], metInPerson: inPerson })).toBe(false)
    expect(await isPath(alice.person, bob.person, 'reader', { consents: [ab, ba], metInPerson: online })).toBe(false)
    const excluded = consent(bob, alice, [await saltedId(salt, 'stalker')])
    expect(await isPath(alice.person, bob.person, 'stalker', { consents: [ab, excluded], metInPerson: inPerson })).toBe(
      false,
    )
    expect(await isPath(alice.person, bob.person, 'reader', { consents: [ab, excluded], metInPerson: inPerson })).toBe(
      true,
    )
  })
})
