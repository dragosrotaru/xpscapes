import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { XPSCAPES_APPLICATION } from '../../identity/_domain/sshsig.ts'
import { testKey } from '../../identity/_domain/testing.ts'
import { CHECKPOINT_NAMESPACE, encodeCheckpoint, verifyCheckpoint, type CheckpointSignature } from './checkpoint.ts'
import { logsOf, Person, type Signer } from './rotation.testing.ts'

/**
 * Attacks on the rule "one device key, one person" and on the roster of `verifyCheckpoint`
 * (docs/packages/protocol/policy-change.md, "One device key, one person"): one key in two spellings (the second is
 * refused at the door), a copy of a good signature with another head, a person of the roster whose key log the
 * reader lacks, the order of the signatures, and the cost at the limit.
 */

const u32 = (n: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n)
  return b
}
const str = (b: Buffer | string | Uint8Array) => Buffer.concat([u32(Buffer.from(b).length), Buffer.from(b)])
const sha = (alg: string, b: Buffer) => createHash(alg).update(b).digest()
const armor = (blob: Buffer, namespace: string, signature: Buffer) =>
  '-----BEGIN SSH SIGNATURE-----\n' +
  Buffer.concat([
    Buffer.from('SSHSIG'),
    u32(1),
    str(blob),
    str(namespace),
    str(''),
    str('sha512'),
    str(signature),
  ]).toString('base64') +
  '\n-----END SSH SIGNATURE-----\n'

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
    const inner = Buffer.concat([str(P256), str(Buffer.concat([str(rs.subarray(0, 32)), str(rs.subarray(32))]))])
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
const LABEL = 'COMPSIG-MLDSA44-Ed25519-SHA512'

/** A hybrid key of the one type name. */
async function hybridKeyOf(): Promise<{ one: Signer }> {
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
  return { one: make(HYBRID) }
}

const hw = () => testKey('sk-ed25519')

async function holder(label: string, devices: Signer[]): Promise<Person> {
  const p = await Person.make(label, [hw()])
  await p.setDevices(devices)
  return p
}

const bytes = encodeCheckpoint({
  v: 1,
  kind: 'checkpoint',
  subject: 'branch1:aurora',
  sequence: 0,
  previous: null,
  size: 0,
  root: 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  claimed: '2026-12-17T10:00:00Z',
})

async function item(p: Person, key: Signer, keylog?: string): Promise<CheckpointSignature> {
  return {
    person: p.id,
    keylog: keylog ?? (await p.head()),
    key: key.publicKey,
    signature: await key.sign(bytes, CHECKPOINT_NAMESPACE),
  }
}

const P256_TEXT = 'A P-256 key must have its point uncompressed: 65 bytes that start with 0x04.'
const SIGNATURE_FORM = 'A signature of the checkpoint does not have the fields person, keylog, key and signature.'

describe('a checkpoint with one key in two spellings', { timeout: 120_000 }, () => {
  it('the author and a witness with one P-256 key, compressed for the witness: refused at the door', async () => {
    const key = p256Spellings()
    const A = await holder('A', [key.long])
    const W = await holder('W', [key.short])
    // The log of the witness names the compressed point: it is refused, so no reader holds it.
    await expect(logsOf(W)).rejects.toThrow(`invalid at 1: ${P256_TEXT}`)
    const [long, short] = key.touch(bytes, CHECKPOINT_NAMESPACE)
    const items: CheckpointSignature[] = [
      { person: A.id, keylog: await A.head(), key: key.long.publicKey, signature: long! },
      { person: W.id, keylog: await A.head(), key: key.short.publicKey, signature: short! },
    ]
    // A signature item with the compressed point is not in the form of a key line.
    const result = await verifyCheckpoint(bytes, items, { logs: await logsOf(A), author: A.id, witnesses: 1 })
    expect(result).toMatchObject({ status: 'invalid', reason: SIGNATURE_FORM })
  })
})

describe('a copy of a good signature with another head of the same log', { timeout: 120_000 }, () => {
  it('does not remove the witness', async () => {
    const [aKey, wKey] = [hw(), hw()]
    const A = await holder('A', [aKey])
    // W adds a device: its key wKey is a device at both heads.
    const W = await holder('W', [wKey])
    const older = await W.head()
    await W.setDevices([wKey, hw()])
    const logs = await logsOf(A, W)
    const honest = [await item(A, aKey), await item(W, wKey)]
    expect(await verifyCheckpoint(bytes, honest, { logs, author: A.id, witnesses: 1 })).toMatchObject({
      status: 'valid',
      signers: [A.id, W.id],
    })
    // Any party that holds the proof adds the same signature of W with the older head: the head is not signed.
    const copy = { ...honest[1]!, keylog: older }
    expect(await verifyCheckpoint(bytes, [...honest, copy], { logs, author: A.id, witnesses: 1 })).toMatchObject({
      status: 'valid',
      signers: [A.id, W.id],
      signed: [
        { person: A.id, keylog: await A.head() },
        { person: W.id, keylog: await W.head() },
      ],
    })
  })
})

describe('a person of the roster whose key log the reader does not have', { timeout: 120_000 }, () => {
  it('can share the key of the author: the checkpoint is not valid for this reader', async () => {
    // The author A and the witness B share k; F is a second witness. The roster is [B, F].
    const k = hw()
    const fKey = hw()
    const A = await holder('A', [k])
    const B = await holder('B', [k])
    const F = await holder('F', [fKey])
    const items = [await item(A, k), await item(B, k), await item(F, fKey)]
    const options = { author: A.id, witnesses: 1, roster: [B.id, F.id] }
    // A reader with every log: the key counts for none, so the author does not count.
    expect(await verifyCheckpoint(bytes, items, { ...options, logs: await logsOf(A, B, F) })).toMatchObject({
      status: 'invalid',
    })
    // A reader without the log of B cannot know that: it must not say valid.
    expect(await verifyCheckpoint(bytes, items, { ...options, logs: await logsOf(A, F) })).toMatchObject({
      status: 'cannot-verify',
      reason: 'The reader does not have the key log of a signer.',
    })
  })

  it('with no roster, a person with no log here takes no part', async () => {
    const k = hw()
    const fKey = hw()
    const A = await holder('A', [k])
    const B = await holder('B', [k])
    const F = await holder('F', [fKey])
    const items = [await item(A, k), await item(B, k), await item(F, fKey)]
    expect(
      await verifyCheckpoint(bytes, items, { logs: await logsOf(A, F), author: A.id, witnesses: 1 }),
    ).toMatchObject({ status: 'valid', signers: [A.id, F.id] })
  })
})

/** A random order: Fisher-Yates with a fixed seed, so a failure can be run again. */
function shuffler(seed: number) {
  let state = seed >>> 0
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 2 ** 32
  }
  return <T>(list: readonly T[]): T[] => {
    const out = [...list]
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(next() * (i + 1))
      ;[out[i], out[j]] = [out[j]!, out[i]!]
    }
    return out
  }
}

describe('the order of the signatures of a checkpoint', { timeout: 600_000 }, () => {
  it('gives one answer for 2,000 orders', async () => {
    const [k, aOwn, wKey, k2] = [hw(), hw(), hw(), testKey()]
    const A = await holder('A', [k, aOwn])
    const B = await holder('B', [k, k2])
    const C = await holder('C', [k2])
    const W = await holder('W', [wKey])
    const older = (await W.state()).entries[0]!.id
    const logs = await logsOf(A, B, C, W)
    const items = [
      await item(A, k),
      await item(A, aOwn),
      await item(B, k),
      await item(B, k2),
      await item(C, k2),
      await item(W, wKey),
      { ...(await item(W, wKey)), keylog: older },
    ]
    const shuffle = shuffler(99)
    const answers = new Set<string>()
    for (let round = 0; round < 2000; round++)
      answers.add(JSON.stringify(await verifyCheckpoint(bytes, shuffle(items), { logs, author: A.id, witnesses: 2 })))
    expect([...answers]).toHaveLength(1)
    expect(JSON.parse([...answers][0]!)).toMatchObject({ status: 'invalid', signers: [A.id, W.id] })
  })
})

describe('the cost at the limits', { timeout: 600_000 }, () => {
  it('checks 64 signatures of 16 persons with 4 suites each', async () => {
    const persons: [Person, Signer[]][] = []
    let firstHard: Signer | undefined
    for (let i = 0; i < 16; i++) {
      const hard = i === 1 ? firstHard! : hw()
      firstHard ??= hard
      const devices = [testKey(), hard, p256Spellings().long, (await hybridKeyOf()).one]
      persons.push([await holder(`P${i}`, devices), devices])
    }
    const items: CheckpointSignature[] = []
    for (const [p, devices] of persons) for (const d of devices) items.push(await item(p, d))
    expect(items).toHaveLength(64)
    const logs = await logsOf(...persons.map(([p]) => p))
    const start = performance.now()
    const result = await verifyCheckpoint(bytes, items, { logs, author: persons[2]![0].id, witnesses: 13 })
    const ms = performance.now() - start
    expect(result.status).toBe('valid')
    expect(ms).toBeLessThan(10_000)
  })
})
