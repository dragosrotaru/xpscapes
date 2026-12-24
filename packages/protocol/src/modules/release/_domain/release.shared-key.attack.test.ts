import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { armorSignature, fingerprint, readPublicKey, XPSCAPES_APPLICATION } from '../../identity/_domain/sshsig.ts'
import { p256Body, testKey, type TestKey } from '../../identity/_domain/testing.ts'
import {
  encodeRelease,
  firstSteps,
  RELEASE_NAMESPACE,
  verifyRelease,
  type OwnerPolicy,
  type Release,
  type ReleaseSignature,
} from './release.ts'
import { decodeRecord } from './record.ts'
import { logsOf, Person, type Signer } from './rotation.testing.ts'

/**
 * Attacks on the rule "one device key, one person" of `verifyRelease` (docs/packages/protocol/policy-change.md,
 * "One device key, one person"):
 * one device key in two spellings, the order of the signatures and of the signers, and the cost at the limits.
 */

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

/** One hybrid key under its two type names. Both lines verify the same way (`verifySignature`). */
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
const POLICY = 'policy1:' + 'c'.repeat(64)
const policyOf = (owners: string[], threshold: number): OwnerPolicy => ({
  id: POLICY,
  owners: owners.toSorted(),
  threshold,
})

/**
 * A person whose key log holds `devices` after one rotation: each added device signed that entry (the proof of
 * possession).
 */
async function holder(label: string, devices: Signer[]): Promise<Person> {
  const p = await Person.make(label, [hw()])
  await p.setDevices(devices)
  return p
}

function release(signers: { person: string; keylog: string }[]): Release {
  return {
    v: 1,
    kind: 'release',
    project: 'project1:test',
    branch: 'branch1:aurora',
    commit: { algorithm: 'sha1', id: '5532b94000000000000000000000000000000000' },
    manifest: 'sha256:' + '0'.repeat(64),
    previous: null,
    sequence: 0,
    policy: POLICY,
    signers,
  }
}

const sentence = async (key: string, persons: string[]) =>
  `The device key ${await fingerprint(readPublicKey(key).blob)} has signatures for ${persons.length} owners (${persons
    .toSorted()
    .join(', ')}). It counts for none.`

const P256_TEXT = 'A P-256 key must have its point uncompressed: 65 bytes that start with 0x04.'

describe('one device key in two spellings: the second spelling is refused at the door', { timeout: 120_000 }, () => {
  for (const [name, make, reason] of [
    ['a P-256 hardware key, compressed in one key log', async () => p256Spellings(), P256_TEXT],
    [
      'a hybrid key under its two type names',
      async () => {
        const key = await hybridSpellings()
        return { long: key.one, short: key.old }
      },
      // The helper lists the type of each device as a suite: step 8 of the order (the suites) comes first.
      'The suite ssh-mldsa44-ed25519@openssh.com is not known.',
    ],
  ] as const)
    it(`${name}: the log is refused, and one touch counts for one owner at most`, async () => {
      const key = await make()
      const A = await holder('A', [key.long])
      const B = await holder('B', [key.short])
      expect(key.long.publicKey).not.toBe(key.short.publicKey)
      await expect(logsOf(B)).rejects.toThrow(`invalid at 1: ${reason}`)
      const bytes = encodeRelease(
        release([
          { person: A.id, keylog: await A.head() },
          { person: B.id, keylog: await B.head() },
        ]),
      )
      const result = await verifyRelease(
        bytes,
        [
          { person: A.id, key: key.long.publicKey, signature: await key.long.sign(bytes, RELEASE_NAMESPACE) },
          { person: B.id, key: key.short.publicKey, signature: await key.short.sign(bytes, RELEASE_NAMESPACE) },
        ],
        { logs: await logsOf(A), steps: firstSteps(policyOf([A.id, B.id], 2)) },
      )
      // No reader holds the log of B, so B never counts: the release waits for a log that never comes.
      expect(result).toMatchObject({ status: 'cannot-verify' })
    })
})

/** A and B share k (B added it last, with its signature). C signs with its own key. Policy 2 of 3. */
async function world() {
  const k = hw()
  const cKey = hw()
  const A = await holder('A', [k])
  const B = await holder('B', [hw()])
  const before = await B.state()
  await B.setDevices([k])
  const C = await holder('C', [cKey])
  const bytes = encodeRelease(
    release([
      { person: A.id, keylog: await A.head() },
      { person: B.id, keylog: await B.head() },
      { person: C.id, keylog: await C.head() },
    ]),
  )
  const signature = k.sign(bytes, RELEASE_NAMESPACE)
  const signatures: ReleaseSignature[] = [
    { person: A.id, key: k.publicKey, signature },
    { person: B.id, key: k.publicKey, signature },
    { person: C.id, key: cKey.publicKey, signature: cKey.sign(bytes, RELEASE_NAMESPACE) },
  ]
  return { k, A, B, C, before, bytes, signatures, steps: firstSteps(policyOf([A.id, B.id, C.id], 2)) }
}

describe('a reader that does not have the key log of an owner who shares a key', { timeout: 120_000 }, () => {
  it('a reader with every log refuses it: 1 of 2', async () => {
    const { A, B, C, bytes, signatures, steps, k } = await world()
    const text = await sentence(k.publicKey, [A.id, B.id])
    expect(await verifyRelease(bytes, signatures, { logs: await logsOf(A, B, C), steps })).toMatchObject({
      status: 'invalid',
      reason: `${text} 1 of 2 owners approved it.`,
    })
  })

  it('a reader with an older copy of the log of B does not verify it', async () => {
    const { A, B, C, before, bytes, signatures, steps } = await world()
    const logs = new Map([...(await logsOf(A, C)), [B.id, before]])
    expect(await verifyRelease(bytes, signatures, { logs, steps })).toMatchObject({
      status: 'cannot-verify',
      reason: 'The reader does not have the head of the key log that the release names.',
    })
  })

  it('a reader with no log of B does not verify it', async () => {
    const { A, C, bytes, signatures, steps } = await world()
    expect(await verifyRelease(bytes, signatures, { logs: await logsOf(A, C), steps })).toMatchObject({
      status: 'cannot-verify',
      reason: 'The reader does not have the key log of an owner.',
    })
  })
})

/** The items of the rule as `person key` texts, sorted, as `counted` gives them below. */
const items = (...pairs: [string, string][]) => pairs.map(([person, key]) => `${person} ${key}`).toSorted()

/**
 * A check with the hook `counted`: the answer, each list of owners that the hook got, and the items of the rule of
 * its last call (as `person key` texts, sorted). The answer does not change.
 */
async function counted(...args: Parameters<typeof verifyRelease>) {
  const got: (readonly string[])[] = []
  let keys: string[] = []
  const answer = await verifyRelease(args[0], args[1], {
    ...args[2],
    counted: (count) => {
      got.push(count.owners)
      keys = count.keys.map((item) => `${item.person} ${item.key}`).toSorted()
    },
  })
  expect(answer).toEqual(await verifyRelease(...args))
  return { answer, got, keys }
}

describe('who takes part in the rule one device key, one person of a release', { timeout: 120_000 }, () => {
  it('a key shared by three owners counts for none of them; a fourth owner counts', async () => {
    const k = hw()
    const dKey = hw()
    const [A, B, C] = [await holder('A', [k]), await holder('B', [k]), await holder('C', [k])]
    const D = await holder('D', [dKey])
    const all = [A, B, C, D]
    const bytes = encodeRelease(
      release(await Promise.all(all.map(async (p) => ({ person: p.id, keylog: await p.head() })))),
    )
    const signature = k.sign(bytes, RELEASE_NAMESPACE)
    const signatures: ReleaseSignature[] = [
      ...[A, B, C].map((p) => ({ person: p.id, key: k.publicKey, signature })),
      { person: D.id, key: dKey.publicKey, signature: dKey.sign(bytes, RELEASE_NAMESPACE) },
    ]
    const text = await sentence(k.publicKey, [A.id, B.id, C.id])
    const logs = await logsOf(...all)
    const owners = all.map((p) => p.id)
    expect(await verifyRelease(bytes, signatures, { logs, steps: firstSteps(policyOf(owners, 1)) })).toMatchObject({
      status: 'verified',
      warnings: [text],
    })
    expect(await verifyRelease(bytes, signatures, { logs, steps: firstSteps(policyOf(owners, 2)) })).toMatchObject({
      status: 'invalid',
      reason: `${text} 1 of 2 owners approved it.`,
    })
  })

  it('gives a tool the owners that the count counted, and the answer does not change', async () => {
    // A and B share k: it counts for none. C counts. The list is the same for each threshold and each answer.
    const { A, B, C, bytes, signatures, steps, k } = await world()
    const all = await logsOf(A, B, C)
    const cKey = signatures.find((s) => s.person === C.id)!.key
    expect(await counted(bytes, signatures, { logs: all, steps })).toMatchObject({
      answer: { status: 'invalid' },
      got: [[C.id]],
      // Each good item of a complete owner takes part: k for A and for B, and the key of C.
      keys: items([A.id, k.publicKey], [B.id, k.publicKey], [C.id, cKey]),
    })
    const one = firstSteps(policyOf([A.id, B.id, C.id], 1))
    expect(await counted(bytes, signatures, { logs: all, steps: one })).toMatchObject({
      answer: { status: 'verified' },
      got: [[C.id]],
    })
    // With no log of B, the good signature of B with k still takes k from A: only C counts.
    expect(await counted(bytes, signatures, { logs: await logsOf(A, C), steps })).toMatchObject({
      answer: { status: 'cannot-verify' },
      got: [[C.id]],
      keys: items([A.id, k.publicKey], [B.id, k.publicKey], [C.id, cKey]),
    })
    // An item with a key that the log of its owner never held takes no part.
    const copied = [...signatures.filter((s) => s.person !== B.id), { ...signatures[0]!, person: C.id }]
    expect((await counted(bytes, copied, { logs: all, steps })).keys).toEqual(items([A.id, k.publicKey], [C.id, cKey]))
    // Without the item of B, k counts for A again: the list is in the order of the policy.
    const noB = signatures.filter((s) => s.person !== B.id)
    expect((await counted(bytes, noB, { logs: all, steps })).got).toEqual([[A.id, C.id].toSorted()])
    // A check that stops before the count (a release under another policy) gives no list.
    const other = encodeRelease({ ...(decodeRecord(bytes) as unknown as Release), policy: 'policy1:' + 'd'.repeat(64) })
    expect(await counted(other, [], { logs: all, steps })).toMatchObject({ answer: { status: 'invalid' }, got: [] })
  })

  it('a holder of the key that the release does not name, or that is no owner, takes no part', async () => {
    // A signs alone (1 of 2). E is an owner that the release does not name; S is no owner. Both hold A's key by
    // their own choice (each signed its key log) and add an item with a copy of A's signature.
    const k = hw()
    const A = await holder('A', [k])
    const B = await holder('B', [hw()])
    const E = await holder('E', [k])
    const S = await holder('S', [k])
    const bytes = encodeRelease(release([{ person: A.id, keylog: await A.head() }]))
    const signature = k.sign(bytes, RELEASE_NAMESPACE)
    const signatures: ReleaseSignature[] = [A, E, S].map((p) => ({ person: p.id, key: k.publicKey, signature }))
    const result = await verifyRelease(bytes, signatures, {
      logs: await logsOf(A, B, E, S),
      steps: firstSteps(policyOf([A.id, B.id, E.id], 1)),
    })
    expect(result).toMatchObject({ status: 'verified', warnings: [] })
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

describe('the order of the signatures and of the signers', { timeout: 600_000 }, () => {
  it('gives one answer for 2,000 orders of a release with shared keys', async () => {
    // A and B share k1, B and C share k2 (another suite), A has an own second device, D signs alone.
    const k1 = hw()
    const k2 = testKey()
    const aOwn = hw()
    const dKey = hw()
    const A = await holder('A', [k1, aOwn])
    const B = await holder('B', [k1, k2])
    const C = await holder('C', [k2])
    const D = await holder('D', [dKey])
    const logs = await logsOf(A, B, C, D)
    const heads = [
      { person: A.id, keylog: await A.head() },
      { person: B.id, keylog: await B.head() },
      { person: C.id, keylog: await C.head() },
      { person: D.id, keylog: await D.head() },
    ]
    const steps = firstSteps(policyOf([A.id, B.id, C.id, D.id], 3))
    const shuffle = shuffler(20261218)
    const answers = new Set<string>()
    for (let round = 0; round < 2000; round++) {
      const bytes = encodeRelease(release(shuffle(heads)))
      const item = (p: Person, key: TestKey): ReleaseSignature => ({
        person: p.id,
        key: key.publicKey,
        signature: key.sign(bytes, RELEASE_NAMESPACE),
      })
      const signatures = shuffle([item(A, k1), item(A, aOwn), item(B, k1), item(B, k2), item(C, k2), item(D, dKey)])
      const { status, reason, warnings } = await verifyRelease(bytes, signatures, { logs, steps })
      answers.add(JSON.stringify({ status, reason, warnings }))
    }
    expect([...answers]).toHaveLength(1)
    const [k1Text, k2Text] = [await sentence(k1.publicKey, [A.id, B.id]), await sentence(k2.publicKey, [B.id, C.id])]
    const texts = [
      [k1Text, await fingerprint(readPublicKey(k1.publicKey).blob)],
      [k2Text, await fingerprint(readPublicKey(k2.publicKey).blob)],
    ]
      .toSorted((a, b) => (a[1]! < b[1]! ? -1 : 1))
      .map(([t]) => t!)
    // A counts through its own device, D counts; B and C count for none: 2 of 3.
    expect(JSON.parse([...answers][0]!)).toEqual({
      status: 'invalid',
      reason: `${texts.join(' ')} 2 of 3 owners approved it.`,
      warnings: texts,
    })
  })

  it('gives one cannot-verify text for each order of the signers', async () => {
    // Under the threshold, with two owners that the reader cannot check for two reasons: X has no key log here,
    // and the reader's copy of the log of Y does not have the head that the release names.
    const [aKey, xKey, yKey] = [hw(), hw(), hw()]
    const A = await holder('A', [aKey])
    const X = await holder('X', [xKey])
    const Y = await holder('Y', [yKey])
    const old = await Y.state()
    await Y.setDevices([yKey, hw()])
    const logs = new Map([...(await logsOf(A)), [Y.id, old]])
    const heads = [
      { person: A.id, keylog: await A.head() },
      { person: X.id, keylog: await X.head() },
      { person: Y.id, keylog: await Y.head() },
    ]
    const steps = firstSteps(policyOf([A.id, X.id, Y.id], 3))
    const shuffle = shuffler(7)
    const answers = new Set<string>()
    for (let round = 0; round < 2000; round++) {
      const bytes = encodeRelease(release(shuffle(heads)))
      const signatures = shuffle([
        { person: A.id, key: aKey.publicKey, signature: aKey.sign(bytes, RELEASE_NAMESPACE) },
        { person: X.id, key: xKey.publicKey, signature: xKey.sign(bytes, RELEASE_NAMESPACE) },
        { person: Y.id, key: yKey.publicKey, signature: yKey.sign(bytes, RELEASE_NAMESPACE) },
      ])
      const { status, reason } = await verifyRelease(bytes, signatures, { logs, steps })
      answers.add(JSON.stringify({ status, reason }))
    }
    expect([...answers]).toHaveLength(1)
  })
})

describe('the cost at the limits', { timeout: 600_000 }, () => {
  it('checks 64 signatures of 16 owners with 4 suites each in a few seconds', async () => {
    const owners: Person[] = []
    const devicesOf = new Map<Person, Signer[]>()
    let firstHard: Signer | undefined
    for (let i = 0; i < 16; i++) {
      const hard = i === 1 ? firstHard! : hw()
      firstHard ??= hard
      // Owners 0 and 1 share their hardware key: the rule one device key, one person runs on each count.
      const devices = [testKey(), hard, p256Spellings().long, (await hybridSpellings()).one]
      const p = await holder(`O${i}`, devices)
      owners.push(p)
      devicesOf.set(p, devices)
    }
    const logs = await logsOf(...owners)
    const bytes = encodeRelease(
      release(await Promise.all(owners.map(async (p) => ({ person: p.id, keylog: await p.head() })))),
    )
    const signatures: ReleaseSignature[] = []
    for (const [p, devices] of devicesOf)
      for (const d of devices)
        signatures.push({ person: p.id, key: d.publicKey, signature: await d.sign(bytes, RELEASE_NAMESPACE) })
    expect(signatures).toHaveLength(64)
    const steps = firstSteps(
      policyOf(
        owners.map((p) => p.id),
        14,
      ),
    )
    const start = performance.now()
    const result = await verifyRelease(bytes, signatures, { logs, steps })
    const ms = performance.now() - start
    expect(result).toMatchObject({ status: 'verified' })
    expect(result.warnings).toHaveLength(1)
    expect(ms).toBeLessThan(10_000)
  })
})
