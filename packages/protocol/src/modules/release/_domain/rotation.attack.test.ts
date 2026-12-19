/**
 * Attacks on the records of a change of owners: their bytes, their limits, the signatures of the joins, the slot,
 * `policyStep`, `releaseFields` and the cost of a walk. Each test names the rule of
 * docs/packages/protocol/policy-change.md that it attacks.
 */
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { verifyLog, type Entry, type LogState } from '../../identity/_domain/keylog.ts'
import { armorSignature, signatureBlob } from '../../identity/_domain/sshsig.ts'
import { hybridKey, oneFormText, testKey } from '../../identity/_domain/testing.ts'
import { decodeRecord, encodeRecord, recordId, type Value } from './record.ts'
import { policyStep, type PolicyContent } from './policy.ts'
import { encodeRelease, RELEASE_NAMESPACE, type Release } from './release.ts'
import {
  checkRotation,
  decodeResolve,
  decodeRotation,
  encodeRotation,
  followPolicy,
  joinBytes,
  MAX_CHANGES,
  MAX_RECORDS,
  MAX_ROTATION_BYTES,
  releaseFields,
  ROTATION_NAMESPACE,
  slotOf,
  type Join,
  type PolicyResolve,
  type PolicyRotation,
  type Step,
} from './rotation.ts'
import {
  BRANCH,
  change,
  context,
  firstPolicy,
  firstStep,
  logsOf,
  Person,
  PROJECT,
  type Rec,
  recOf,
  relId,
  resolve,
  type Signer,
  stepOf,
  stmt,
  transfer,
} from './rotation.testing.ts'

const ROTATION_FORM = 'The record does not have the fields of a change of owners.'
const RESOLVE_FORM = 'The record does not have the fields of a resolve record.'
const SLOW = { timeout: 300_000 }
const print = (line: string) => process.stdout.write(line + '\n')
const thrown = (work: () => unknown): string => {
  try {
    work()
  } catch (error) {
    return (error as Error).message
  }
  return 'no error'
}
const bytesOf = (value: unknown) => encodeRecord(value as Value)
const without = (value: Record<string, unknown>, key: string) => {
  const { [key]: _, ...rest } = value
  return rest
}
const sha = (algorithm: string, data: Buffer) => createHash(algorithm).update(data).digest()
const u32 = (n: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n)
  return b
}
const str = (b: Buffer | string | Uint8Array) => Buffer.concat([u32(Buffer.from(b).length), Buffer.from(b)])

/** A hardware Ed25519 test key with any application, for the attack 'a key of another application'. */
function appKey(application: string): Signer {
  const { publicKey, privateKey }: { publicKey: KeyObject; privateKey: KeyObject } = generateKeyPairSync('ed25519')
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url')
  const type = 'sk-ssh-ed25519@openssh.com'
  const blob = Buffer.concat([str(type), str(raw), str(application)])
  return {
    publicKey: type + ' ' + blob.toString('base64'),
    sign: (message, namespace) => {
      const data = Buffer.concat([
        Buffer.from('SSHSIG'),
        str(namespace),
        str(''),
        str('sha512'),
        str(sha('sha512', Buffer.from(message))),
      ])
      const flags = 0x05
      const signed = Buffer.concat([
        sha('sha256', Buffer.from(application)),
        Buffer.from([flags]),
        u32(1),
        sha('sha256', data),
      ])
      const signature = Buffer.concat([str(type), str(sign(null, signed, privateKey)), Buffer.from([flags]), u32(1)])
      const all = Buffer.concat([
        Buffer.from('SSHSIG'),
        u32(1),
        str(blob),
        str(namespace),
        str(''),
        str('sha512'),
        str(signature),
      ])
      return armorSignature(all)
    },
  }
}

/** A `.pub` line of exactly `length` characters that `keyLine` keeps as it is (not a real key). */
function longKey(length: number): string {
  // A key type that the protocol does not know: `readPublicKey` reads only its type, so its blob can have any
  // length. Each known type has one form of a fixed size or an application text, and no such line has this length.
  const type = 'ssh-unknown'
  const chars = length - type.length - 1
  if (chars % 4) throw new Error('A base64 text with no padding has a length of a multiple of 4.')
  const blob = Buffer.alloc((chars / 4) * 3, 1)
  str(type).copy(blob)
  return type + ' ' + blob.toString('base64')
}

/** The shortest text in the one form that is longer than a join may be. */
const aboveJoinText = oneFormText(32_768 + 5)

/** `n` joins of persons with four keys each, in the form of a join (the signatures are not good). */
const many = (n: number, signature: string) =>
  Array.from({ length: n }, (_, i) => ({
    person: 'keylog1:' + String(Math.floor(i / 4)).padStart(64, '0'),
    keylog: 'keylog1:' + String(Math.floor(i / 4)).padStart(64, '0'),
    key: testKey().publicKey,
    signature,
  })).toSorted((a, b) => (a.person + ' ' + a.key < b.person + ' ' + b.key ? -1 : 1))

const reasonOf = (p: Person) => `The new owner ${p.id} did not sign the change with a device for each suite.`

/** A (1 of 1) gives the project to C; C joins with `joins`. A anchors the change. */
async function joined(C: Person, joins: (record: PolicyRotation) => Promise<Join[]> | Join[]) {
  const A = await Person.make('A')
  const s1 = firstStep(await firstPolicy([A], 1))
  const proposal = await change({ before: s1, owners: [C], threshold: 1, from: 13, joiners: [] })
  const record: PolicyRotation = { ...proposal.record, joins: await joins(proposal.record) }
  const X = await recOf(record)
  await A.anchor(X)
  return { A, s1, X, check: async () => checkRotation(X.bytes, context(s1, await logsOf(A, C))) }
}

const joinOf = async (p: Person, key: Signer, signature: string, keylog?: string): Promise<Join> => ({
  person: p.id,
  keylog: keylog ?? (await p.head()),
  key: key.publicKey,
  signature,
})

const owner = (n: number) => 'keylog1:' + String(n).padStart(64, '0')

const invalid = (reason: string) => ({ status: 'invalid', reason })

const refuse = (e: string, c: string) =>
  `The change of owners starts after release ${e}, but the last accepted release is ${c}. Make a resolve record ` +
  'that drops the change, then propose it again.'

describe('decodeRotation: each field in each bad form', SLOW, async () => {
  const { X } = await transfer()
  const base = X.record as unknown as Record<string, unknown>
  const join = X.record.joins[0]!

  it('refuses a record with each key missing and with each key of a wrong type', () => {
    for (const key of Object.keys(base)) {
      expect(thrown(() => decodeRotation(bytesOf(without(base, key))))).toBe(ROTATION_FORM)
      // One key missing and one unknown key: still 12 keys.
      expect(thrown(() => decodeRotation(bytesOf({ ...without(base, key), other: base[key] as Value })))).toBe(
        ROTATION_FORM,
      )
    }
    const wrong: Record<string, Value[]> = {
      v: ['1', true, null, 0],
      kind: [1, 'policy', null, 'release'],
      project: [1, null, ['x']],
      branch: [{}, null, ['main'], 1, '', 'a\u0085b'],
      effectiveAfter: [1, '', 'null', [X.record.effectiveAfter], X.record.chain],
      from: ['13', null, -1, true, [13]],
      chain: [1, null, X.record.previousPolicy.replace('policy1:', 'stmt1:')],
      version: ['2', null, true, -2],
      previousRotation: [1, '', 'null', X.record.chain],
      previousPolicy: [null, 1, stmt('p')],
      next: [[], null, 'policy', 1],
      joins: [{}, null, 'joins', [null], [[]]],
    }
    for (const [key, values] of Object.entries(wrong))
      for (const value of values)
        expect(
          thrown(() => decodeRotation(bytesOf({ ...base, [key]: value }))),
          `${key} = ${JSON.stringify(value)}`,
        ).toMatch(/^The (record does not have the fields of a change of owners|next policy is not valid)/)
  })

  it('refuses each bad form of a cut and of a join, and takes each limit at the limit', () => {
    const cuts: Record<string, Value>[] = [
      { effectiveAfter: null, from: 13 },
      { effectiveAfter: X.record.effectiveAfter, from: 0 },
      { effectiveAfter: stmt('r'), from: -5 },
    ]
    for (const cut of cuts) expect(thrown(() => decodeRotation(bytesOf({ ...base, ...cut })))).toBe(ROTATION_FORM)
    const joins: Value[] = [
      without(join, 'signature') as Value,
      without(join, 'person') as Value,
      { ...join, person: 1 },
      { ...join, keylog: null },
      { ...join, key: 1 },
      { ...join, signature: 1 },
      { ...join, key: longKey(32_772) },
      { ...join, signature: aboveJoinText },
    ]
    expect(aboveJoinText.length).toBeGreaterThan(32_768)
    for (const item of joins)
      expect(thrown(() => decodeRotation(bytesOf({ ...base, joins: [item] })))).toBe(ROTATION_FORM)
    // Each limit at the limit is a form that the decoder takes (the checks later refuse the key).
    const at = [
      { ...base, project: 'p'.repeat(512) },
      { ...base, branch: 'b'.repeat(512) },
      { ...base, effectiveAfter: null, from: 0 },
      { ...base, from: Number.MAX_SAFE_INTEGER },
      { ...base, joins: [{ ...join, key: longKey(32_768) }] },
      { ...base, joins: [{ ...join, signature: oneFormText(32_768) }] },
      {
        ...base,
        version: 65_536,
        previousRotation: stmt('v'),
        previousPolicy: 'policy1:' + '1'.repeat(64),
        next: { ...X.record.next, version: 65_536 },
      },
    ]
    for (const value of at) expect(() => decodeRotation(bytesOf(value))).not.toThrow()
  })

  it('takes 64 joins and refuses 65, and takes a record of 65,536 bytes and refuses one of 65,537', () => {
    expect(decodeRotation(bytesOf({ ...base, joins: many(64, join.signature) })).joins).toHaveLength(64)
    expect(thrown(() => decodeRotation(bytesOf({ ...base, joins: many(65, join.signature) })))).toBe(ROTATION_FORM)
    // Two joins with long signatures make a record near the size, and the length of the project gives the last
    // bytes: a signature text in the one form cannot have each length.
    const sized = (size: number) => {
      const two = many(2, join.signature)
      const record = (pad: number, extra: number) =>
        bytesOf({
          ...base,
          project: base.project + 'p'.repeat(extra),
          joins: [
            { ...two[0]!, signature: oneFormText(32_768) },
            { ...two[1]!, signature: oneFormText(pad) },
          ],
        })
      const pad = 32_768 - (record(32_768, 0).byteLength - size) - 50
      let extra = 0
      for (;;) {
        const bytes = record(pad, extra)
        if (bytes.byteLength === size) return bytes
        if (bytes.byteLength > size) throw new Error('No record of this size.')
        extra += size - bytes.byteLength
      }
    }
    expect(decodeRotation(sized(MAX_ROTATION_BYTES)).joins).toHaveLength(2)
    expect(thrown(() => decodeRotation(sized(MAX_ROTATION_BYTES + 1)))).toBe('The change of owners is too large.')
  })

  it('refuses bytes that are not canonical, and the bytes of a release, a key log entry and a resolve', async () => {
    const A = await Person.make('A')
    const release: Release = {
      v: 1,
      kind: 'release',
      project: PROJECT,
      branch: BRANCH,
      commit: { algorithm: 'sha1', id: '5532b94000000000000000000000000000000000' },
      manifest: 'sha256:' + '0'.repeat(64),
      previous: null,
      sequence: 0,
      policy: X.record.chain,
      signers: [{ person: A.id, keylog: A.id }],
    }
    const s1 = firstStep(await firstPolicy([A], 1))
    const R = await resolve({ before: s1, keep: null, drop: [X.id] })
    // The release has 10 fields; a change has 13.
    expect(Object.keys(decodeRecord(encodeRelease(release)) as object)).toHaveLength(10)
    expect(Object.keys(decodeRecord(X.bytes) as object)).toHaveLength(13)
    const others = [encodeRelease(release), A.log[0]!.bytes, R.bytes]
    for (const bytes of others) expect(thrown(() => decodeRotation(bytes))).toBe(ROTATION_FORM)
    for (const bytes of [encodeRelease(release), A.log[0]!.bytes, X.bytes])
      expect(thrown(() => decodeResolve(bytes))).toBe(RESOLVE_FORM)
    // A record with one more byte before it, and the same record with its two last keys in the other order.
    expect(thrown(() => decodeRotation(new Uint8Array([0x20, ...X.bytes])))).toBe(ROTATION_FORM)
    expect(thrown(() => decodeRotation(swapLastTwo(X.bytes)))).toBe(ROTATION_FORM)
  })
})

/**
 * The bytes of a map with its first two fields in the other order: the same value in a form that is not canonical.
 * A map of csexp1 is `(6:smap@1` and then one `(<key>value)` list for each field.
 */
function swapLastTwo(bytes: Uint8Array): Uint8Array {
  const text = Buffer.from(bytes).toString('latin1')
  const start = text.indexOf('(', 1)
  // Find the end of the first two field lists by counting the parentheses outside of the length-prefixed atoms.
  const ends: number[] = []
  let depth = 0
  for (let i = start; i < text.length && ends.length < 2;) {
    const c = text[i]!
    if (c === '(') {
      depth++
      i++
    } else if (c === ')') {
      depth--
      i++
      if (depth === 0) ends.push(i)
    } else if (/[0-9]/.test(c)) {
      const colon = text.indexOf(':', i)
      i = colon + 1 + Number(text.slice(i, colon))
    } else i++
  }
  const first = text.slice(start, ends[0])
  const second = text.slice(ends[0], ends[1])
  return new Uint8Array(Buffer.from(text.slice(0, start) + second + first + text.slice(ends[1]), 'latin1'))
}

describe('decodeResolve: each field in each bad form', SLOW, async () => {
  const { s1, X } = await transfer()
  const R = await resolve({ before: s1, keep: null, drop: [X.id] })
  const base = R.record as unknown as Record<string, unknown>

  it('refuses each key missing, an unknown key in its place and each key of a wrong type', () => {
    for (const key of Object.keys(base)) {
      expect(thrown(() => decodeResolve(bytesOf(without(base, key))))).toBe(RESOLVE_FORM)
      expect(thrown(() => decodeResolve(bytesOf({ ...without(base, key), other: base[key] as Value })))).toBe(
        RESOLVE_FORM,
      )
    }
    const wrong: Record<string, Value[]> = {
      v: ['1', 0],
      kind: ['policy-rotate', null],
      project: [1, ''],
      branch: [['main'], 'x'.repeat(513), 'a\u0085b'],
      chain: [stmt('c'), null],
      version: [1, '2', null, 0],
      previousPolicy: [null, X.id],
      keep: [1, '', [X.id]],
      drop: [X.id, [X.id.toUpperCase()], [null], {}],
    }
    for (const [key, values] of Object.entries(wrong))
      for (const value of values)
        expect(
          thrown(() => decodeResolve(bytesOf({ ...base, [key]: value }))),
          `${key}`,
        ).toBe(RESOLVE_FORM)
  })

  it('takes each limit at the limit: 16 dropped IDs, names of 512 characters, any safe version', () => {
    const drop = Array.from({ length: 16 }, (_, i) => stmt('d' + i)).toSorted()
    const at = [
      { ...base, drop },
      { ...base, project: 'p'.repeat(512), branch: 'b'.repeat(512) },
      { ...base, version: Number.MAX_SAFE_INTEGER },
      { ...base, keep: stmt('k') },
    ]
    for (const value of at) expect(() => decodeResolve(bytesOf(value))).not.toThrow()
    expect(thrown(() => decodeResolve(new Uint8Array(65_536)))).toBe(RESOLVE_FORM)
    expect(thrown(() => decodeResolve(new Uint8Array(65_537)))).toBe('The resolve record is too large.')
  })
})

describe('the signatures of the joins (the change record, check 10 of `checkRotation`)', SLOW, async () => {
  it('takes a good join and refuses one over the record with its joins, in the release namespace or by another key', async () => {
    const device = testKey()
    const C = await Person.make('C', [device])
    const good = await joined(C, async (r) => [await joinOf(C, device, device.sign(joinBytes(r), ROTATION_NAMESPACE))])
    expect((await good.check()).status).toBe('valid')
    // Over the bytes of the record WITH a join (the final record of another signer), not the join bytes.
    const withJoins = await joined(C, async (r) => [
      await joinOf(C, device, device.sign(encodeRotation({ ...r, joins: good.X.record.joins }), ROTATION_NAMESPACE)),
    ])
    const inRelease = await joined(C, async (r) => [
      await joinOf(C, device, device.sign(joinBytes(r), RELEASE_NAMESPACE)),
    ])
    const other = testKey()
    const byOther = await joined(C, async (r) => [
      await joinOf(C, device, other.sign(joinBytes(r), ROTATION_NAMESPACE)),
    ])
    for (const attempt of [withJoins, inRelease, byOther])
      expect(await attempt.check()).toEqual({ status: 'invalid', reason: reasonOf(C) })
  })

  it('checks the device at the named head: a later device does not count, a later removal changes nothing', async () => {
    const old = testKey()
    const C = await Person.make('C', [old])
    const firstHead = await C.head()
    const later = testKey()
    await C.setDevices([later])
    // The join names the first head, but the key became a device only later.
    const early = await joined(C, async (r) => [
      await joinOf(C, later, later.sign(joinBytes(r), ROTATION_NAMESPACE), firstHead),
    ])
    expect(await early.check()).toEqual({ status: 'invalid', reason: reasonOf(C) })
    // The join names the first head and its device; the entry after it removed that device: the join counts
    // (locked rule 3).
    const removed = await joined(C, async (r) => [
      await joinOf(C, old, old.sign(joinBytes(r), ROTATION_NAMESPACE), firstHead),
    ])
    expect((await removed.check()).status).toBe('valid')
    // The same join after the head: the device is gone there.
    const atHead = await joined(C, async (r) => [await joinOf(C, old, old.sign(joinBytes(r), ROTATION_NAMESPACE))])
    expect(await atHead.check()).toEqual({ status: 'invalid', reason: reasonOf(C) })
  })

  it('refuses a hardware key of the application ssh:, and needs a head that the reader does not hold', async () => {
    const C = await Person.make('C')
    const plain = appKey('ssh:')
    await C.setDevices([plain])
    // The key cannot sign the entry that adds it: a key log signature needs the application ssh:xpscapes.
    expect(await verifyLog(C.log)).toEqual({
      status: 'invalid',
      at: 1,
      reason: 'A signature of the entry is missing or bad.',
    })
    // A reader that holds such a log without a check of it still refuses the join.
    const wrongApp = await joined(C, async (r) => [
      await joinOf(C, plain, await plain.sign(joinBytes(r), ROTATION_NAMESPACE)),
    ])
    const entries = await Promise.all(
      C.log.map(async ({ bytes }) => ({
        id: await recordId('keylog1', bytes),
        entry: decodeRecord(bytes) as unknown as Entry,
      })),
    )
    const unchecked: LogState = { person: C.id, head: entries.at(-1)!.id, entries }
    const logs = new Map([...(await logsOf(wrongApp.A)), [C.id, unchecked]])
    expect(await checkRotation(wrongApp.X.bytes, context(wrongApp.s1, logs))).toEqual({
      status: 'invalid',
      reason: reasonOf(C),
    })
    // The same key with the application ssh:xpscapes is good.
    const D = await Person.make('D')
    const right = appKey('ssh:xpscapes')
    await D.setDevices([right])
    const good = await joined(D, async (r) => [
      await joinOf(D, right, await right.sign(joinBytes(r), ROTATION_NAMESPACE)),
    ])
    expect((await good.check()).status).toBe('valid')
    // A head of C that the copy of the reader does not have yet.
    const E = await Person.make('E')
    const held = await E.state()
    const device = testKey()
    await E.setDevices([device])
    const ahead = await joined(E, async (r) => [await joinOf(E, device, device.sign(joinBytes(r), ROTATION_NAMESPACE))])
    expect(
      await checkRotation(ahead.X.bytes, context(ahead.s1, new Map([...(await logsOf(ahead.A)), [E.id, held]]))),
    ).toEqual({
      status: 'cannot-verify',
      reason: `A join names a head of the key log of ${E.id} that this reader does not have.`,
      need: [{ kind: 'keylog', person: E.id, after: held.head }],
    })
  })

  it('refuses a join of a person who is an owner before (no can-sign join of an existing owner)', async () => {
    const A = await Person.make('A')
    const C = await Person.make('C')
    const s1 = firstStep(await firstPolicy([A], 1))
    const X = await change({ before: s1, owners: [A, C], threshold: 1, from: 13, joiners: [A, C] })
    await A.anchor(X)
    expect(await checkRotation(X.bytes, context(s1, await logsOf(A, C)))).toEqual({
      status: 'invalid',
      reason: 'The change has a signature of a person who is not a new owner.',
    })
  })

  it('refuses a hardware join that did not check a PIN or a finger (verified: true)', async () => {
    const device = testKey('sk-ed25519')
    const C = await Person.make('C', [device])
    const touched = await joined(C, async (r) => [
      await joinOf(C, device, device.sign(joinBytes(r), ROTATION_NAMESPACE, 0x01)),
    ])
    expect(await touched.check()).toEqual({ status: 'invalid', reason: reasonOf(C) })
    const good = await joined(C, async (r) => [
      await joinOf(C, device, device.sign(joinBytes(r), ROTATION_NAMESPACE, 0x05)),
    ])
    expect((await good.check()).status).toBe('valid')
  })

  it('takes 64 joins of 16 new owners with 4 devices each', async () => {
    const A = await Person.make('A')
    const s1 = firstStep(await firstPolicy([A], 1))
    const persons = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        Person.make(
          'N' + i,
          Array.from({ length: 4 }, () => testKey()),
        ),
      ),
    )
    const X = await change({ before: s1, owners: persons, threshold: 16, from: 13 })
    expect(X.record.joins).toHaveLength(64)
    await A.anchor(X)
    expect((await checkRotation(X.bytes, context(s1, await logsOf(A, ...persons)))).status).toBe('valid')
  })

  it('answers cannot-verify, never valid, for a hybrid join where the runtime has no ML-DSA', async () => {
    const pq = await hybridKey()
    // This runtime has no ML-DSA at all: the hybrid key cannot even be made, so the case cannot happen here.
    if (!pq) return
    const C = await Person.make('C', [pq])
    const good = await joined(C, async (r) => [await joinOf(C, pq, await pq.sign(joinBytes(r), ROTATION_NAMESPACE))])
    expect((await good.check()).status).toBe('valid')
    // The post-quantum half of this join is bad; the classical half is good.
    const broken = await joined(C, async (r) => {
      const armored = await pq.sign(joinBytes(r), ROTATION_NAMESPACE)
      const body = Buffer.from(signatureBlob(armored)!)
      const at = body.length - 64 - 100
      body[at] = body[at]! ^ 1
      return [await joinOf(C, pq, armorSignature(body))]
    })
    expect((await broken.check()).status).toBe('invalid')
    const goodLogs = await logsOf(good.A, C)
    const brokenLogs = await logsOf(broken.A, C)
    // A fresh copy of the modules, in a runtime whose WebCrypto refuses ML-DSA.
    const generate = crypto.subtle.generateKey.bind(crypto.subtle)
    const spy = vi.spyOn(crypto.subtle, 'generateKey').mockImplementation(((
      algorithm: AlgorithmIdentifier,
      ...rest: unknown[]
    ) => {
      if (typeof algorithm === 'object' && algorithm.name === 'ML-DSA-44') return Promise.reject(new Error('no ML-DSA'))
      return (generate as (...args: unknown[]) => Promise<unknown>)(algorithm, ...rest)
    }) as typeof crypto.subtle.generateKey)
    try {
      vi.resetModules()
      const fresh = await import('./rotation.ts')
      const unsupported = {
        status: 'cannot-verify',
        reason: 'This reader cannot check the post-quantum half yet.',
        need: [],
      }
      expect(await fresh.checkRotation(good.X.bytes, context(good.s1, goodLogs))).toEqual(unsupported)
      expect(await fresh.checkRotation(broken.X.bytes, context(broken.s1, brokenLogs))).toEqual(unsupported)
      const walk = await fresh.followPolicy({
        first: good.s1.policy,
        records: [good.X.bytes],
        logs: goodLogs,
        project: PROJECT,
        branch: BRANCH,
        follow: [],
      })
      expect(walk.status === 'valid' && walk.steps).toHaveLength(1)
      expect(walk.status === 'valid' && walk.candidates.map((c) => c.id)).toEqual([good.X.id])
    } finally {
      spy.mockRestore()
      vi.resetModules()
    }
  })
})

describe('the ID and the slot of a record', SLOW, async () => {
  const { C, s1, X } = await transfer()

  it('gives a new ID when a join is added and keeps the slot', async () => {
    const proposal = decodeRotation(joinBytes(X.record))
    expect(await recordId('stmt1', joinBytes(X.record))).not.toBe(X.id)
    expect(await slotOf(proposal)).toBe(X.slot)
    // The same change again gives the same ID: the ID is the hash of the bytes with the joins.
    expect((await change({ before: s1, owners: [C], threshold: 1, from: 13, joiners: [] })).id).toBe(
      await recordId('stmt1', joinBytes(X.record)),
    )
  })

  it('gives a change and a resolve of one project, branch and version two slots', async () => {
    const asResolve = {
      kind: 'policy-resolve',
      project: PROJECT,
      branch: BRANCH,
      chain: X.record.chain,
      version: 2,
      previousPolicy: null,
    } as unknown as PolicyResolve
    const asChange = { ...X.record, previousRotation: null } as PolicyRotation
    expect(await slotOf(asResolve)).not.toBe(await slotOf(asChange))
  })

  it('gives a change for another branch its own slot, and a rival for the same branch the slot of X', async () => {
    const dev = await change({ before: s1, owners: [C], threshold: 1, from: 13, branch: 'dev' })
    expect(dev.slot).not.toBe(X.slot)
    expect(dev.slot).toBe(await slotOf(decodeRotation(joinBytes(dev.record))))
    const D = await Person.make('D')
    // Another cut and other owners: the same place.
    expect((await change({ before: s1, owners: [D], threshold: 1, from: 40 })).slot).toBe(X.slot)
  })

  it('never lets a later rival of A for the same branch count: each reader of main stays at X (L2)', async () => {
    const t = await transfer()
    const D = await Person.make('D')
    await t.A.anchor(t.X)
    // The rival has another cut and other owners; a change for one branch cannot list a second branch.
    const Y = await change({ before: t.s1, owners: [D], threshold: 1, from: 20 })
    const dev = await change({ before: t.s1, owners: [D], threshold: 1, from: 13, branch: 'dev' })
    await t.A.anchor(Y, dev)
    const logs = await logsOf(t.A, t.C, D)
    const walk = (branch: string) =>
      followPolicy({
        first: t.first,
        records: [t.X.bytes, Y.bytes, dev.bytes],
        logs,
        project: PROJECT,
        branch,
        follow: [],
      })
    expect(await walk(BRANCH)).toMatchObject({ status: 'valid', steps: [{}, { rotation: t.X.id }] })
    expect(await walk('dev')).toMatchObject({ status: 'valid', steps: [{}, { rotation: dev.id }] })
  })

  it('refuses a next policy whose owners are not sorted (a policy is canonical)', async () => {
    const t = await transfer()
    const D = await Person.make('D')
    const owners = [t.C.id, D.id].toSorted().toReversed()
    const record = { ...t.X.record, next: { ...t.X.record.next, owners, threshold: 1 } }
    expect(thrown(() => decodeRotation(encodeRotation(record)))).toMatch(/^The next policy is not valid\. /)
  })

  it('refuses a next policy with an empty or an unsorted list of required suites (a policy is canonical)', async () => {
    const t = await transfer()
    for (const requiredSuites of [[], ['ssh-ed25519', 'sk-ssh-ed25519@openssh.com']]) {
      const record = { ...t.X.record, next: { ...t.X.record.next, requiredSuites } }
      expect(thrown(() => decodeRotation(encodeRotation(record)))).toMatch(/^The next policy is not valid\. /)
    }
  })
})

describe('policyStep: the floors, the no-op and the warnings', () => {
  const base: PolicyContent = { owners: [owner(1), owner(2)], threshold: 2 }
  const NOOP = invalid('The change does not change the policy.')

  it('holds each floor from each side, and reads an absent flag as its default', () => {
    const attested = invalid('The change turns off requireAttested. A change can never turn it off.')
    const tree = invalid('The change turns off requireSourceTree. A change can never turn it off.')
    const guardians = invalid('The change allows guardians. A change can never allow them again.')
    const more = { owners: [owner(1), owner(2), owner(3)], threshold: 2 }
    const cases: [PolicyContent, PolicyContent, unknown][] = [
      [{ ...base, requireAttested: true }, more, attested],
      [{ ...base, requireAttested: true }, { ...more, requireAttested: false }, attested],
      [
        { ...base, requireAttested: true },
        { ...more, requireAttested: true },
        { status: 'valid', warnings: [] },
      ],
      [base, { ...more, requireAttested: true }, { status: 'valid', warnings: [] }],
      [{ ...base, requireSourceTree: true }, more, tree],
      [{ ...base, requireSourceTree: true }, { ...more, requireSourceTree: false }, tree],
      [base, { ...more, requireSourceTree: true }, { status: 'valid', warnings: [] }],
      [base, { ...more, forbidGuardians: false }, guardians],
      [{ ...base, forbidGuardians: false }, more, { status: 'valid', warnings: [] }],
      [
        { ...base, forbidGuardians: false },
        { ...more, forbidGuardians: false },
        { status: 'valid', warnings: [] },
      ],
      // First hit wins: (1) before (2) before (3).
      [{ ...base, requireAttested: true, requireSourceTree: true }, { ...more, forbidGuardians: false }, attested],
      [{ ...base, requireSourceTree: true }, { ...more, forbidGuardians: false }, tree],
      // A floor comes before the no-op check.
      [{ ...base, requireAttested: true }, base, attested],
    ]
    for (const [before, next, answer] of cases) expect(policyStep(before, next)).toEqual(answer)
  })

  it('refuses a change of an absent flag against false and of the same suites', () => {
    const noops: [PolicyContent, PolicyContent][] = [
      [base, { owners: [owner(1), owner(2)], threshold: 2 }],
      [base, { ...base, requireAttested: false }],
      [base, { ...base, requireSourceTree: false }],
      [
        { ...base, forbidGuardians: false },
        { ...base, forbidGuardians: false },
      ],
      [
        { ...base, requiredSuites: ['sk-ssh-ed25519@openssh.com', 'ssh-ed25519'] },
        { ...base, requiredSuites: ['sk-ssh-ed25519@openssh.com', 'ssh-ed25519'] },
      ],
      [
        { ...base, requireAttested: true },
        { ...base, requireAttested: true },
      ],
    ]
    for (const [before, next] of noops) expect(policyStep(before, next)).toEqual(NOOP)
    // Guardians allowed again hit floor (3); forbidden again and one suite more are changes.
    expect(policyStep(base, { ...base, forbidGuardians: false }).status).toBe('invalid')
    expect(policyStep({ ...base, forbidGuardians: false }, base)).toEqual({ status: 'valid', warnings: [] })
    expect(policyStep(base, { ...base, requiredSuites: ['ssh-ed25519'] })).toEqual({ status: 'valid', warnings: [] })
  })

  it('warns when the threshold goes down and for each suite that is removed, not when one is added', () => {
    const before = { ...base, requiredSuites: ['sk-ssh-ed25519@openssh.com', 'ssh-ed25519'] }
    expect(policyStep(before, { owners: base.owners, threshold: 1, requiredSuites: ['ssh-mldsa44-ed25519'] })).toEqual({
      status: 'valid',
      warnings: [
        'The number of owners who must sign a release goes down from 2 to 1.',
        'The policy no longer needs a signature of the type sk-ssh-ed25519@openssh.com.',
        'The policy no longer needs a signature of the type ssh-ed25519.',
      ],
    })
    expect(policyStep(base, { ...base, threshold: 1 }).status).toBe('valid')
    expect(policyStep({ ...base, threshold: 1 }, base)).toEqual({ status: 'valid', warnings: [] })
  })
})

describe('releaseFields: each branch of its rule', () => {
  const first: Step = {
    version: 1,
    policy: { id: 'policy1:' + '1'.repeat(64), owners: ['keylog1:' + '1'.repeat(64)], threshold: 1 },
    rotation: null,
    cut: null,
    warnings: [],
  }
  const R2 = stmt('R2')
  const R3 = stmt('R3')
  const step = (version: number, rotation: string, effectiveAfter: string | null, from: number): Step => ({
    version,
    policy: { ...first.policy, id: 'policy1:' + String(version).repeat(64), version, chain: first.policy.id },
    rotation,
    cut: { effectiveAfter, from },
    warnings: [],
  })

  it('gives the fields of the first policy, of a null first cut, of the first and of a later release', () => {
    const p2 = 'policy1:' + '2'.repeat(64)
    expect(releaseFields([first], null)).toEqual({ policy: first.policy.id })
    expect(releaseFields([first], { id: relId(4)!, sequence: 4, rotation: null })).toEqual({ policy: first.policy.id })
    // A null first cut: no release before the change.
    expect(releaseFields([first, step(2, R2, null, 0)], null)).toEqual({
      policy: p2,
      policyVersion: 2,
      policyRotation: R2,
    })
    const last = { id: relId(4)!, sequence: 4, rotation: null, segment: null }
    expect(releaseFields([first, step(2, R2, relId(4), 5)], last)).toEqual({
      policy: p2,
      policyVersion: 2,
      policyRotation: R2,
    })
    expect(releaseFields([first, step(2, R2, relId(4), 5)], { ...last, rotation: R2 })).toEqual({
      policy: p2,
      policyVersion: 2,
    })
    // Two steps after the last release: the release names the top change.
    expect(releaseFields([first, step(2, R2, relId(4), 5), step(3, R3, relId(4), 5)], last)).toEqual({
      policy: 'policy1:' + '3'.repeat(64),
      policyVersion: 3,
      policyRotation: R3,
    })
  })

  it('refuses a cut that is not right after the last accepted release, and empty steps', () => {
    const last = { id: relId(4)!, sequence: 4, rotation: null, segment: null }
    expect(thrown(() => releaseFields([first, step(2, R2, null, 0)], last))).toBe(refuse('none', relId(4)!))
    expect(thrown(() => releaseFields([first, step(2, R2, relId(4), 6)], last))).toBe(refuse(relId(4)!, relId(4)!))
    expect(thrown(() => releaseFields([first, step(2, R2, relId(3), 5)], last))).toBe(refuse(relId(3)!, relId(4)!))
    expect(thrown(() => releaseFields([first, step(2, R2, relId(4), 5)], null))).toBe(refuse(relId(4)!, 'none'))
    // The last release is under a change that is not on the walk.
    expect(thrown(() => releaseFields([first], { ...last, rotation: R2 }))).toBe(refuse('none', relId(4)!))
    expect(thrown(() => releaseFields([], null))).toBe('The steps of the walk must start at the first policy.')
  })
})

describe('the cost of the checks', { timeout: 600_000 }, () => {
  it('reads the most junk records that a walk takes in a few seconds', async () => {
    // Each record is 65,536 bytes of 21,835 empty texts: the form that costs the decoder the most time.
    const junkRecord = encodeRecord({ kind: 'x', l: Array.from({ length: 21_835 }, () => '') })
    expect(junkRecord.byteLength).toBe(65_536)
    const A = await Person.make('A')
    const first = await firstPolicy([A], 1)
    const started = performance.now()
    const walk = await followPolicy({
      first,
      records: Array.from({ length: MAX_RECORDS }, () => junkRecord),
      logs: await logsOf(A),
      project: PROJECT,
      branch: BRANCH,
      follow: [],
    })
    const took = performance.now() - started
    print(`A walk of ${MAX_RECORDS} junk records of 64 KiB: ${took.toFixed(0)} ms.`)
    expect(walk.status).toBe('valid')
    expect(took).toBeLessThan(10_000)
  })

  it('verifies each join signature once: 64 rivals of 64 joins, logs of 128 entries with 64 anchors', async () => {
    const owners = await Promise.all(Array.from({ length: 16 }, (_, i) => Person.make('O' + i)))
    const pool = await Promise.all(
      Array.from({ length: 48 }, (_, i) =>
        Person.make(
          'N' + i,
          Array.from({ length: 4 }, () => testKey()),
        ),
      ),
    )
    const signerOf = new Map(pool.flatMap((p) => p.devices.map((d) => [d.publicKey, d] as const)))
    const first = await firstPolicy(owners, 1)
    const s1 = firstStep(first)
    const rivals: Rec<PolicyRotation>[] = []
    for (let i = 0; i < MAX_CHANGES; i++) {
      const persons = Array.from({ length: 16 }, (_, j) => pool[(i + j) % pool.length]!)
      // For each person the first three joins (in the order of the record) are bad, so each join is verified.
      const last = new Set(
        persons.map((p) =>
          p.devices
            .map((d) => d.publicKey)
            .toSorted()
            .at(-1)!,
        ),
      )
      rivals.push(
        await change({
          before: s1,
          owners: persons,
          threshold: 1,
          from: 13 + i,
          tamper: (join) =>
            last.has(join.key)
              ? join
              : { ...join, signature: signerOf.get(join.key)!.sign(new Uint8Array([i]), ROTATION_NAMESPACE) as string },
        }),
      )
    }
    expect(rivals.every((r) => r.record.joins.length === 64)).toBe(true)
    // Each owner approves four rivals, each in its own entry: only the first counts (L2). Then junk anchors in the
    // slot of the rivals fill the log to 128 entries of 64 items.
    for (const [k, p] of owners.entries()) {
      for (let j = 0; j < 4; j++) await p.anchor(rivals[k * 4 + j]!)
      for (let e = p.log.length; e < 128; e++)
        await p.append({
          anchors: Array.from({ length: 64 }, (_, j) => ({ id: stmt(`${p.label} ${e} ${j}`), slot: rivals[0]!.slot })),
        })
    }
    for (const p of pool)
      for (let e = p.log.length; e < 128; e++)
        await p.append({
          anchors: Array.from({ length: 64 }, (_, j) => ({
            id: stmt(`${p.label} ${e} ${j}`),
            slot: 'slot1:' + '0'.repeat(64),
          })),
        })
    const logs = new Map<string, LogState>()
    for (const p of [...owners, ...pool]) logs.set(p.id, await p.state())
    expect(logs.size).toBe(64)
    // New owners name their first head; the devices there are the devices now.
    const verify = vi.spyOn(crypto.subtle, 'verify')
    const started = performance.now()
    const walk = await followPolicy({
      first,
      records: rivals.map((r) => r.bytes),
      logs,
      project: PROJECT,
      branch: BRANCH,
      follow: [],
    })
    const took = performance.now() - started
    const checks = verify.mock.calls.length
    verify.mockRestore()
    print(`A walk of 64 rivals with 64 joins each: ${took.toFixed(0)} ms, ${checks} signature checks.`)
    expect(walk.status).toBe('conflict')
    expect(walk.status === 'conflict' && walk.ids).toHaveLength(16)
    expect(checks).toBe(64 * 64)
    expect(took).toBeLessThan(10_000)
  })

  it('walks 63 resolves that drop a thousand earlier approvals of each owner, records that no reader holds', async () => {
    const owners = await Promise.all(Array.from({ length: 16 }, (_, i) => Person.make('O' + i)))
    const C = await Person.make('C')
    const first = await firstPolicy(owners, 16)
    const s1 = firstStep(first)
    const Y = await change({ before: s1, owners: [C], threshold: 1, from: 13 })
    // 63 resolves of version 2, each drops 16 IDs that each owner anchored in the slot of Y before.
    const dropped = Array.from({ length: 63 * 16 }, (_, i) => stmt('old ' + i))
    const resolves: Rec[] = []
    for (let r = 0; r < 63; r++)
      resolves.push(await resolve({ before: s1, keep: null, drop: dropped.slice(r * 16, r * 16 + 16) }))
    for (const p of owners) {
      for (let e = 0; e < 16; e++)
        await p.anchor(...dropped.slice(e * 63, e * 63 + 63).map((id) => ({ id, slot: Y.slot })))
      await p.anchor(...resolves.slice(0, 63))
      await p.anchor(Y)
    }
    const logs = await logsOf(C, ...owners)
    const started = performance.now()
    const walk = await followPolicy({
      first,
      records: [Y.bytes, ...resolves.map((r) => r.bytes)],
      logs,
      project: PROJECT,
      branch: BRANCH,
      follow: [],
    })
    const took = performance.now() - started
    print(`A walk of 63 resolves and one change, 16 owners with 1008 dropped approvals: ${took.toFixed(0)} ms.`)
    expect(took).toBeLessThan(5_000)
    // A resolve excuses only a dropped change that the reader holds (rule L2, rule 3): no reader holds these IDs, so
    // the first anchor of each owner in the slot counts, Y does not, and the reader needs the dropped records.
    expect(walk.status === 'valid' && walk.steps.length).toBe(1)
    const records = walk.status === 'valid' ? walk.pending.filter((need) => need.kind === 'record') : []
    expect(records.length).toBeGreaterThan(0)
    for (const need of records) expect(dropped).toContain(need.kind === 'record' && need.id)
    expect(await stepOf(Y)).toBeTruthy()
  })
})
