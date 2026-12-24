import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { armorSignature, fingerprint, readPublicKey, XPSCAPES_APPLICATION } from '../../identity/_domain/sshsig.ts'
import { p256Body, testKey } from '../../identity/_domain/testing.ts'
import { checkRotation, joinAnswers } from './rotation.ts'
import { change, context, firstPolicy, firstStep, ids, logsOf, Person, type Signer } from './rotation.testing.ts'

/**
 * Attacks on the rule "one device key, one person" in the joins of a change of owners
 * (docs/packages/protocol/policy-change.md, check 10): one device key in two spellings (the second spelling is
 * refused at the door, so its log never reaches a check), and the cost at the limit of the joins.
 */

const P256_TEXT = 'A P-256 key must have its point uncompressed: 65 bytes that start with 0x04.'

const u32 = (n: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n)
  return b
}
const str = (b: Buffer | string | Uint8Array) => Buffer.concat([u32(Buffer.from(b).length), Buffer.from(b)])
const sha = (alg: string, b: Buffer) => createHash(alg).update(b).digest()
const armor = (blob: Buffer, namespace: string, signature: Buffer) =>
  armorSignature(
    Buffer.concat([Buffer.from('SSHSIG'), u32(1), str(blob), str(namespace), str(''), str('sha512'), str(signature)]),
  )

const P256 = 'sk-ecdsa-sha2-nistp256@openssh.com'

/**
 * One hardware P-256 key in its two spellings: the point uncompressed (65 bytes) and compressed (33 bytes). Both
 * lines verify the same signatures. `touch` gives ONE signature of the key, wrapped for each spelling.
 */
function p256Spellings(): { long: Signer; short: Signer; touch: (m: Uint8Array, ns: string) => string[] } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const jwk = publicKey.export({ format: 'jwk' })
  const x = Buffer.from(jwk.x!, 'base64url')
  const y = Buffer.from(jwk.y!, 'base64url')
  const points = [Buffer.concat([Buffer.from([4]), x, y]), Buffer.concat([Buffer.from([2 + (y[31]! & 1)]), x])]
  const blobs = points.map((q) => Buffer.concat([str(P256), str('nistp256'), str(q), str(XPSCAPES_APPLICATION)]))
  const touch = (message: Uint8Array, namespace: string) => {
    const data = Buffer.concat([
      Buffer.from('SSHSIG'),
      str(namespace),
      str(''),
      str('sha512'),
      str(sha('sha512', Buffer.from(message))),
    ])
    const flags = 0x05
    const signed = Buffer.concat([
      sha('sha256', Buffer.from(XPSCAPES_APPLICATION)),
      Buffer.from([flags]),
      u32(1),
      sha('sha256', data),
    ])
    const rs = sign('sha256', signed, { key: privateKey, dsaEncoding: 'ieee-p1363' })
    const inner = Buffer.concat([str(P256), str(p256Body(rs))])
    const signature = Buffer.concat([inner, Buffer.from([flags]), u32(1)])
    return blobs.map((blob) => armor(blob, namespace, signature))
  }
  const signer = (i: number): Signer => ({
    publicKey: P256 + ' ' + blobs[i]!.toString('base64'),
    sign: (message, namespace) => touch(message, namespace)[i]!,
  })
  return { long: signer(0), short: signer(1), touch }
}

const HYBRID = 'ssh-mldsa44-ed25519'
const HYBRID_OLD = 'ssh-mldsa44-ed25519@openssh.com'
const LABEL = 'COMPSIG-MLDSA44-Ed25519-SHA512'

/** One hybrid key under its two type names. The bytes that it signs do not hold the name. */
async function hybridSpellings(): Promise<{ one: Signer; old: Signer }> {
  const ml = (await crypto.subtle.generateKey({ name: 'ML-DSA-44' } as unknown as AlgorithmIdentifier, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair
  const mlPublic = Buffer.from(await crypto.subtle.exportKey('raw-public' as 'raw', ml.publicKey))
  const ed = generateKeyPairSync('ed25519')
  const edPublic = Buffer.from(ed.publicKey.export({ format: 'jwk' }).x!, 'base64url')
  const make = (type: string): Signer => {
    const blob = Buffer.concat([str(type), str(Buffer.concat([mlPublic, edPublic]))])
    return {
      publicKey: type + ' ' + blob.toString('base64'),
      sign: async (message, namespace) => {
        const data = Buffer.concat([
          Buffer.from('SSHSIG'),
          str(namespace),
          str(''),
          str('sha512'),
          str(sha('sha512', Buffer.from(message))),
        ])
        const signed = Buffer.concat([
          Buffer.from('CompositeAlgorithmSignatures2025'),
          Buffer.from(LABEL),
          Buffer.from([0]),
          sha('sha512', data),
        ])
        const params = { name: 'ML-DSA-44', context: Buffer.from(LABEL) } as unknown as AlgorithmIdentifier
        const mlSignature = Buffer.from(await crypto.subtle.sign(params, ml.privateKey, signed))
        const signature = Buffer.concat([
          str(type),
          str(Buffer.concat([mlSignature, sign(null, signed, ed.privateKey)])),
        ])
        return armor(blob, namespace, signature)
      },
    }
  }
  return { one: make(HYBRID), old: make(HYBRID_OLD) }
}

const hw = () => testKey('sk-ed25519')

async function holder(label: string, devices: Signer[]): Promise<Person> {
  const p = await Person.make(label, [hw()])
  await p.setDevices(devices)
  return p
}

const sentence = async (key: string, persons: string[]) =>
  `The device key ${await fingerprint(readPublicKey(key).blob)} has signatures for ${
    persons.length
  } new owners (${persons.toSorted().join(', ')}). It counts for none.`

describe('one device key in two spellings, in the joins', { timeout: 120_000 }, () => {
  for (const [name, make, reason] of [
    ['a P-256 key, compressed for one new owner', async () => p256Spellings(), P256_TEXT],
    [
      'a hybrid key under its two type names',
      async () => {
        const k = await hybridSpellings()
        return { long: k.one, short: k.old }
      },
      // The helper lists the type of each device as a suite: step 8 of the order (the suites) comes first.
      'The suite ssh-mldsa44-ed25519@openssh.com is not known.',
    ],
  ] as const)
    it(`${name}: the log of the second spelling is refused at the door, so the key counts once`, async () => {
      const key = await make()
      const O = await Person.make('O', [hw()])
      const C = await holder('C', [key.long])
      const D = await holder('D', [key.short])
      await expect(logsOf(D)).rejects.toThrow(`invalid at 1: ${reason}`)
      const s1 = firstStep(await firstPolicy([O], 1))
      const X = await change({ before: s1, owners: [C, D], threshold: 1, from: 0 })
      await O.anchor(X)
      // A join that names the second spelling is not in the form of a key line: the change is refused at the door.
      const result = await checkRotation(X.bytes, context(s1, await logsOf(O, C), [X]))
      expect(result).toEqual({
        status: 'invalid',
        reason: 'The record does not have the fields of a change of owners.',
      })
    })
})

/** Join items as `person key` texts, sorted. */
const items = (...pairs: [Person, Signer][]) => pairs.map(([p, key]) => `${p.id} ${key.publicKey}`).toSorted()

describe('the answer of each new owner (joinAnswers)', { timeout: 120_000 }, () => {
  it('gives each new owner the answer of check 10, and the items of the rule', async () => {
    const k = hw()
    const dKey = hw()
    const A = await Person.make('A')
    const [B, C, D] = [await holder('B', [k]), await holder('C', [k]), await holder('D', [dKey])]
    const E = await Person.make('E')
    const step = firstStep(await firstPolicy([A], 1))
    // B and C join with k, D with its own key, and E does not join.
    const X = await change({ before: step, owners: [A, B, C, D, E], threshold: 1, from: 0, joiners: [B, C, D] })
    const text = await sentence(k.publicKey, [B.id, C.id])
    const all = await joinAnswers(X.bytes, context(step, await logsOf(A, B, C, D, E)))
    expect([...all.owners.keys()]).toEqual([B.id, C.id, D.id, E.id].toSorted())
    expect(all.owners.get(B.id)).toEqual({
      status: 'invalid',
      reason: `${text} The new owner ${B.id} did not sign the change with a device for each suite.`,
    })
    expect(all.owners.get(C.id)).toEqual({
      status: 'invalid',
      reason: `${text} The new owner ${C.id} did not sign the change with a device for each suite.`,
    })
    expect(all.owners.get(D.id)).toBe(true)
    expect(all.owners.get(E.id)).toEqual({
      status: 'invalid',
      reason: `The new owner ${E.id} did not join the change.`,
    })
    expect(all.keys.map((item) => `${item.person} ${item.key}`).toSorted()).toEqual(items([B, k], [C, k], [D, dKey]))
    // A reader with no log of C: C waits and takes no part, so k counts for B.
    const noC = await joinAnswers(X.bytes, context(step, await logsOf(A, B, D, E)))
    expect(noC.owners.get(B.id)).toBe(true)
    expect(noC.owners.get(C.id)).toEqual({
      status: 'cannot-verify',
      reason: `The reader does not have the key log of the new owner ${C.id}.`,
    })
    expect(noC.keys.map((item) => `${item.person} ${item.key}`).toSorted()).toEqual(items([B, k], [D, dKey]))
    // When each new owner joined, checkRotation gives the answer of the lowest owner ID that fails.
    const Y = await change({ before: step, owners: [A, B, C, D], threshold: 1, from: 0 })
    const answers = await joinAnswers(Y.bytes, context(step, await logsOf(A, B, C, D)))
    const lowest = [B.id, C.id].toSorted()[0]!
    expect(await checkRotation(Y.bytes, context(step, await logsOf(A, B, C, D)))).toEqual(answers.owners.get(lowest))
    // A record that does not decode gives no answer.
    expect(await joinAnswers(new Uint8Array([1, 2, 3]), context(step, await logsOf(A)))).toEqual({
      owners: new Map(),
      keys: [],
    })
  })
})

describe('the cost of the joins at their limit', { timeout: 600_000 }, () => {
  // 64 joins with a hybrid key each do not fit in MAX_ROTATION_BYTES (a hybrid join is above 5 KiB), so the 4 devices
  // of each new owner are of the 3 small suites.
  it('checks 64 joins of 16 new owners with 4 devices each', async () => {
    const O = await Person.make('O', [hw()])
    const owners: Person[] = []
    let firstHard: Signer | undefined
    for (let i = 0; i < 16; i++) {
      const hard = i === 1 ? firstHard! : hw()
      firstHard ??= hard
      owners.push(await holder(`N${i}`, [testKey(), hard, p256Spellings().long, testKey()]))
    }
    const s1 = firstStep(await firstPolicy([O], 1))
    const X = await change({ before: s1, owners, threshold: 1, from: 0 })
    expect(X.record.joins).toHaveLength(64)
    await O.anchor(X)
    const ctx = context(s1, await logsOf(O, ...owners), [X])
    const start = performance.now()
    const result = await checkRotation(X.bytes, ctx)
    const ms = performance.now() - start
    // New owners 0 and 1 share their hardware key: the first of them in the order of the IDs is named.
    const shared = ids(owners.slice(0, 2))
    expect(result).toEqual({
      status: 'invalid',
      reason: `${await sentence(firstHard!.publicKey, shared)} The new owner ${shared[0]} did not sign the change with a device for each suite.`,
    })
    expect(ms).toBeLessThan(10_000)
  })
})
