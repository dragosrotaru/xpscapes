import { describe, expect, it } from 'vitest'
import {
  KEYLOG_NAMESPACE,
  commitment,
  encodeEntry,
  verifyLog,
  type Entry,
  type LogState,
} from '../../identity/_domain/keylog.ts'
import { recordId } from '../../release/_domain/record.ts'
import { hybridKey, inception, rotation, testKey, type TestKey } from '../../identity/_domain/testing.ts'
import {
  encode,
  delegatedInput,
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
} from './records.ts'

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
      met({ issued: '2026-12-19T00:00:00Z' }),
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
    const wrong = encode({
      v: 1,
      kind: 'withdraw',
      issuer: alice.person,
      sequence: 1,
      previous: null,
      withdrawn: [hidden],
    })
    expect((await verifyWithdraw(wrong, sign(alice, aliceKey, wrong, NAMESPACES.withdraw), alice)).status).toBe(
      'invalid',
    )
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
    async function statement(kind: string, number: number, key = agent, body = draft) {
      const namespace = 'xpscapes-' + kind + '@1'
      const fields = { bytes: body, kind, number }
      return { ...fields, namespace, agentSignature: key.sign(await delegatedInput(bytes, fields), namespace) }
    }
    const accepted = new Map<string, string>()
    const options = { person: alice, now, accepted }
    const original = await statement('draft', 1)
    const valid = await verifyDelegated(original, delegation, options)
    expect(valid.status).toBe('valid')
    expect(await verifyDelegated(original, delegation, options)).toEqual(valid)
    expect(accepted.size).toBe(1)
    for (const wrong of [
      { ...original, number: 2 },
      { ...original, number: 0.25 },
      { ...original, namespace: NAMESPACES.met },
      { ...original, bytes: new Uint8Array([0]) },
      await statement('draft', 4),
      await statement('idea', 1),
      await statement('draft', 2, testKey()),
      await statement('draft', 1, agent, new TextEncoder().encode('(draft 2)')),
    ]) {
      expect((await verifyDelegated(wrong, delegation, options)).status).toBe('invalid')
    }
    expect(accepted.size).toBe(1)
    const sameKey = encode({ ...delegate, agent: aliceKey.publicKey })
    const accidental = { bytes: sameKey, signer: sign(alice, aliceKey, sameKey, NAMESPACES.delegate) }
    const signature = aliceKey.sign(await delegatedInput(sameKey, original), original.namespace)
    expect((await verifyDelegated({ ...original, agentSignature: signature }, accidental, options)).status).toBe(
      'invalid',
    )
    const otherBody = new TextEncoder().encode('(draft 3)')
    const concurrent = await Promise.all([statement('draft', 3), statement('draft', 3, agent, otherBody)])
    const result = await Promise.all(concurrent.map((s) => verifyDelegated(s, delegation, options)))
    expect(result.map((r) => r.status).toSorted()).toEqual(['invalid', 'valid'])
    const second = await statement('draft', 2)
    expect((await verifyDelegated(second, delegation, options)).status).toBe('valid')
    for (const change of [{ expires: 'invalid' }, { count: 4 }, { kinds: ['draft', 'idea'] }]) {
      const b = encode({ ...delegate, ...change })
      const other = { bytes: b, signer: sign(alice, aliceKey, b, NAMESPACES.delegate) }
      expect((await verifyDelegated(original, other, options)).status).toBe('invalid')
    }
    for (const kind of ['met', 'release', 'pass-on', 'discovery'])
      expect((await verifyDelegated(await statement(kind, 1), delegation, options)).status).toBe('invalid')
    // A change of the owners of a project is a key act of a person, never of an agent.
    for (const kind of ['policy-rotate', 'policy-resolve']) {
      expect(await verifyDelegated(await statement(kind, 1), delegation, options)).toEqual({
        status: 'invalid',
        reason: `An agent can never sign a ${kind} statement.`,
      })
      const granted = encode({ ...delegate, kinds: ['draft', kind] })
      const signedGrant = { bytes: granted, signer: sign(alice, aliceKey, granted, NAMESPACES.delegate) }
      expect(await verifyDelegated(original, signedGrant, options)).toEqual({
        status: 'invalid',
        reason: 'The delegation gives a right that an agent can never have.',
      })
    }
    const greedy = encode({ ...delegate, kinds: ['draft', 'met'] })
    const signedGreedy = { bytes: greedy, signer: sign(alice, aliceKey, greedy, NAMESPACES.delegate) }
    expect((await verifyDelegated(original, signedGreedy, options)).status).toBe('invalid')
    expect(
      (
        await verifyDelegated(original, delegation, {
          person: alice,
          accepted,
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
    for (const change of [{ expires: 'invalid' }, { salt: 'x' }, { exclude: ['someone'] }, { peer: alice.person }]) {
      const entry = encode({ ...ab, ...change })
      expect(
        (await verifyDiscovery(entry, sign(alice, aliceKey, entry, NAMESPACES.discovery), { person: alice, now }))
          .status,
      ).toBe('invalid')
    }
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

  it('takes a human act only from a hardware key when the person has one, and from a key file when not', async () => {
    const hardware = testKey('sk-ed25519')
    const plain = testKey()
    const pq = await hybridKey()
    const files = [plain, ...(pq ? [pq] : [])]
    const mixed = await logOf([hardware, ...files])
    const only = await logOf([plain])
    const agent = testKey()
    const records = (who: LogState) => {
      const discovery: Discovery = {
        v: 1,
        kind: 'discovery',
        person: who.person,
        peer: bob.person,
        exclude: [],
        salt,
        expires: '2027-01-01T00:00:00Z',
      }
      return {
        met: encode(met({ issuer: who.person })),
        withdraw: encode({ v: 1, kind: 'withdraw', issuer: who.person, sequence: 0, previous: null, withdrawn: [] }),
        delegate: encode({
          v: 1,
          kind: 'delegate',
          person: who.person,
          agent: agent.publicKey,
          kinds: ['draft'],
          count: 3,
          expires: '2027-01-01T00:00:00Z',
        }),
        discovery: encode(discovery),
      }
    }
    const work = { bytes: new TextEncoder().encode('(draft 1)'), kind: 'draft', number: 1 }
    /** The status of each of the four human acts of `who`, signed with `key`. */
    async function check(who: LogState, key: Signer) {
      const bytes = records(who)
      const signer = async (record: Uint8Array, namespace: string) => ({
        key: key.publicKey,
        keylog: who.head,
        signature: await key.sign(record, namespace),
      })
      const namespace = 'xpscapes-draft@1'
      const statement = {
        ...work,
        namespace,
        agentSignature: agent.sign(await delegatedInput(bytes.delegate, work), namespace),
      }
      return [
        await verifyMet(bytes.met, await signer(bytes.met, NAMESPACES.met), { issuer: who, now }),
        await verifyWithdraw(bytes.withdraw, await signer(bytes.withdraw, NAMESPACES.withdraw), who),
        await verifyDelegated(
          statement,
          { bytes: bytes.delegate, signer: await signer(bytes.delegate, NAMESPACES.delegate) },
          { person: who, now, accepted: new Map() },
        ),
        await verifyDiscovery(bytes.discovery, await signer(bytes.discovery, NAMESPACES.discovery), {
          person: who,
          now,
        }),
      ].map(({ status, reason }) => ({ status, reason }))
    }
    const refused = { status: 'invalid', reason: 'A human act needs a hardware key.' }
    for (const key of files) expect(await check(mixed, key)).toEqual(Array.from({ length: 4 }, () => refused))
    expect((await check(mixed, hardware)).map(({ status }) => status)).toEqual(Array(4).fill('valid'))
    expect((await check(only, plain)).map(({ status }) => status)).toEqual(Array(4).fill('valid'))
  })

  it('refuses a human act of a key file that names an older head, when a later head has a hardware key', async () => {
    const file = testKey()
    const hardware = testKey('sk-ed25519')
    const [first, second, third] = [testKey('sk-ed25519'), testKey('sk-ed25519'), testKey('sk-ed25519')]
    // The person starts with a key file. Later they add a hardware key and keep the key file.
    const start = await inception([file], [first], ['ssh-ed25519'])
    const added = await rotation(start, 1, first, [hardware, file], [second], {
      suites: ['sk-ssh-ed25519@openssh.com', 'ssh-ed25519'],
    })
    const result = await verifyLog([start, added])
    if (result.status !== 'valid') throw new Error(result.reason)
    const who = result.state
    const bytes = encode(met({ issuer: who.person }))
    const signed = (key: TestKey, head: string) => ({
      key: key.publicKey,
      keylog: head,
      signature: key.sign(bytes, NAMESPACES.met),
    })
    const old = who.entries[0]!.id
    expect(await verifyMet(bytes, signed(file, old), { issuer: who, now })).toMatchObject({
      status: 'invalid',
      reason: 'A human act needs a hardware key.',
    })
    expect((await verifyMet(bytes, signed(file, who.head), { issuer: who, now })).status).toBe('invalid')
    expect((await verifyMet(bytes, signed(hardware, who.head), { issuer: who, now })).status).toBe('valid')

    // When the person removes the hardware key again, the key file signs at the new head.
    const removed = await rotation(added, 2, second, [file], [third])
    const later = await verifyLog([start, added, removed])
    if (later.status !== 'valid') throw new Error(later.reason)
    expect((await verifyMet(bytes, signed(file, later.state.head), { issuer: later.state, now })).status).toBe('valid')
    expect((await verifyMet(bytes, signed(file, old), { issuer: later.state, now })).status).toBe('invalid')
  })
})

type Signer = { publicKey: string; sign: (message: Uint8Array, namespace: string) => string | Promise<string> }

/** A key log with one first entry: each device signs it, and the log lists the suite of each device. */
async function logOf(devices: Signer[]): Promise<LogState> {
  const entry: Entry = {
    v: 2,
    kind: 'inception',
    seq: 0,
    previous: null,
    devices: devices.map((d) => d.publicKey).toSorted(),
    next: [await commitment(testKey('sk-ed25519').publicKey)],
    retain: [],
    suites: [...new Set(devices.map((d) => d.publicKey.split(' ')[0]!))].toSorted(),
  }
  const bytes = encodeEntry(entry)
  const signatures = await Promise.all(devices.map((d) => d.sign(bytes, KEYLOG_NAMESPACE)))
  const result = await verifyLog([{ bytes, signatures }])
  if (result.status !== 'valid') throw new Error(result.reason)
  return result.state
}
