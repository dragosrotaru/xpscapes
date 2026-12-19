import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_CHECKPOINT_TEXT, verifyCheckpoint, type CheckpointSignature } from '../../release/_domain/checkpoint.ts'
import { encodeRecord, type Value } from '../../release/_domain/record.ts'
import { decodeRotation, MAX_JOIN_TEXT } from '../../release/_domain/rotation.ts'
import { keyLine, MAX_SIGNATURE_TEXT, verifyLog } from './keylog.ts'
import {
  armorSignature,
  canonicalSignature,
  readPublicKey,
  SIGNATURE_FORM_TEXT,
  signatureBlob,
  signatureForm,
  SIGNER_FORM_TEXT,
  verifySignature,
  XPSCAPES_APPLICATION,
  type Mldsa44Check,
  type Policy,
} from './sshsig.ts'

// Attacks on the one form of a signature text: other spellings of a valid signature that a person can make without
// the private key, the order of the checks, and the records that hold signature texts. The rules are in
// docs/packages/protocol/policy-change.md.

type Vector = { name: string; publicKey: string; namespace: string; message: string; signature: string }
type Case = { name: string; from: string; signature: string }
const file = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../test-vectors/sshsig-v1.json'), 'utf8')) as {
  vectors: Vector[]
  forms: { refused: Case[]; later: (Case & { reason: string })[] }
}
const vector = (name: string) => file.vectors.find((v) => v.name === name)!
const bytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
const policy = (v: Vector): Policy => ({
  namespace: v.namespace,
  key: readPublicKey(v.publicKey).blob,
  application: XPSCAPES_APPLICATION,
})
const check = (v: Vector, text: string) => verifySignature(text, bytes(v.message), policy(v))
const ONE = { status: 'invalid', reason: SIGNATURE_FORM_TEXT }
const FROM = ['ed25519: good', 'mldsa44-ed25519: good', 'sk-ed25519: touch and PIN', 'sk-p256: touch and PIN']

const u32 = (n: number) => Uint8Array.of(n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255)
const cat = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((p) => [...p]))
const str = (b: Uint8Array | string) => {
  const raw = typeof b === 'string' ? new TextEncoder().encode(b) : b
  return cat(u32(raw.length), raw)
}
const at32 = (b: Uint8Array, at: number) => new DataView(b.buffer, b.byteOffset + at).getUint32(0)
const hexOf = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
const toBig = (b: Uint8Array) => (b.length ? BigInt('0x' + hexOf(b)) : 0n)
const fromBig = (n: bigint, size: number) =>
  Uint8Array.from(
    n
      .toString(16)
      .padStart(size * 2, '0')
      .match(/../g)!,
    (h) => parseInt(h, 16),
  )
/** A number as a minimal positive SSH integer. */
const mpint = (n: bigint) => {
  const raw = fromBig(n, Math.max(1, Math.ceil(n.toString(16).length / 2)))
  return raw[0]! & 0x80 ? cat(Uint8Array.of(0), raw) : raw
}

const L = 2n ** 252n + 27742317777372353535851937790883648493n
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n
const P = 2n ** 255n - 19n

type Parts = {
  head: Uint8Array
  key: Uint8Array
  namespace: Uint8Array
  reserved: Uint8Array
  hash: Uint8Array
  type: Uint8Array
  body: Uint8Array
  rest: Uint8Array
}
/** The fields of the blob of `v`: the signature field as its type, its first string (the body) and the rest. */
const parts = (v: Vector): Parts => {
  const blob = signatureBlob(v.signature)!
  const out: Uint8Array[] = []
  let at = 10
  for (let i = 0; i < 5; i++) {
    const n = at32(blob, at)
    out.push(blob.subarray(at + 4, at + 4 + n))
    at += 4 + n
  }
  const signature = out[4]!
  const typeLength = at32(signature, 0)
  const bodyLength = at32(signature, 4 + typeLength)
  return {
    head: blob.subarray(0, 10),
    key: out[0]!,
    namespace: out[1]!,
    reserved: out[2]!,
    hash: out[3]!,
    type: signature.subarray(4, 4 + typeLength),
    body: signature.subarray(8 + typeLength, 8 + typeLength + bodyLength),
    rest: signature.subarray(8 + typeLength + bodyLength),
  }
}
const build = (p: Parts) =>
  armorSignature(
    cat(p.head, str(p.key), str(p.namespace), str(p.reserved), str(p.hash), str(cat(str(p.type), str(p.body), p.rest))),
  )
/** An Ed25519 point of y (little-endian), with the sign bit `sign`. */
const point = (y: bigint, sign = 0) => {
  const b = fromBig(y, 32).toReversed()
  b[31] = b[31]! | (sign << 7)
  return b
}
/** The y values of the 8 points of small order, as the reader names them. */
const Y8 = 0x5fc536d880238b13933c6d305acdfd5f098eff289f4c345b027b2c28f95e826n
const SMALL = [0n, 1n, P - 1n, Y8, P - Y8]

const yes: Mldsa44Check = () => true

afterEach(() => {
  vi.restoreAllMocks()
})

describe('another spelling of a valid signature, made without the private key', () => {
  it('is never valid with one bit of the blob changed, at each byte of each vector', async () => {
    for (const v of file.vectors) {
      const blob = signatureBlob(v.signature)!
      for (let i = 0; i < blob.length; i++)
        for (const bit of [0x01, 0x80]) {
          const copy = blob.slice()
          copy[i] = copy[i]! ^ bit
          const result = await check(v, armorSignature(copy))
          if (result.status === 'valid') expect.fail(`${v.name}: byte ${i} ^ ${bit} is valid`)
        }
    }
  }, 120_000)

  it('is never valid with another R of an Ed25519 signature: small order, y >= p, the other sign', async () => {
    for (const name of ['ed25519: good', 'sk-ed25519: touch and PIN', 'mldsa44-ed25519: good']) {
      const v = vector(name)
      const p = parts(v)
      // The Ed25519 signature: the body, or the last 64 bytes of the hybrid body.
      const at = p.body.length - 64
      const sig = p.body.subarray(at)
      const rs: Uint8Array[] = []
      for (const y of SMALL) for (const sign of [0, 1]) rs.push(point(y, sign))
      for (let k = 0n; k < 19n; k++) for (const sign of [0, 1]) rs.push(point(P + k, sign))
      const flipped = sig.slice(0, 32)
      flipped[31] = flipped[31]! ^ 0x80
      rs.push(flipped)
      for (const r of rs)
        for (const s of [sig.subarray(32), new Uint8Array(32)]) {
          const body = cat(p.body.subarray(0, at), r, s)
          const result = await check(v, build({ ...p, body }))
          expect([name, hexOf(r), result.status]).not.toEqual([name, hexOf(r), 'valid'])
        }
    }
  })

  it('refuses S + L and S + 2L of each Ed25519 place with the one text', async () => {
    for (const name of ['ed25519: good', 'sk-ed25519: touch and PIN', 'mldsa44-ed25519: good']) {
      const v = vector(name)
      const p = parts(v)
      const at = p.body.length - 32
      const s = toBig(p.body.subarray(at).toReversed())
      for (const k of [1n, 2n, 3n]) {
        if (s + k * L >= 2n ** 256n) continue
        const body = cat(p.body.subarray(0, at), fromBig(s + k * L, 32).toReversed())
        expect(await check(v, build({ ...p, body }))).toEqual(ONE)
      }
    }
  })

  it('is never valid with the halves of the hybrid signature swapped', async () => {
    const v = vector('mldsa44-ed25519: good')
    const p = parts(v)
    const body = cat(p.body.subarray(2420), p.body.subarray(0, 2420))
    expect((await check(v, build({ ...p, body }))).status).not.toBe('valid')
  })

  it('refuses each other P-256 integer of the same signature with the one text, and n - r is not valid', async () => {
    const v = vector('sk-p256: touch and PIN')
    const p = parts(v)
    const r = toBig(p.body.subarray(4, 4 + at32(p.body, 0)))
    const s = toBig(p.body.subarray(8 + at32(p.body, 0)))
    const withRS = (rb: Uint8Array, sb: Uint8Array) => build({ ...p, body: cat(str(rb), str(sb)) })
    expect(await check(v, withRS(mpint(r), mpint(s)))).toMatchObject({ status: 'valid' })
    for (const [rb, sb] of [
      [mpint(r), mpint(N - s)],
      [mpint(r), mpint(N + s)],
      [mpint(N + r), mpint(s)],
      [mpint(r), mpint(s + 2n * N)],
      [cat(Uint8Array.of(0), mpint(r)), mpint(s)],
      [mpint(r), cat(Uint8Array.of(0, 0), mpint(s))],
      [mpint(r), cat(Uint8Array.of(0), mpint(s))],
      [mpint(r), mpint(s).subarray(1)],
      [fromBig(r, 34), mpint(s)],
      [mpint(r).subarray(1), mpint(s)],
    ] as const)
      expect([hexOf(rb), hexOf(sb), await check(v, withRS(rb, sb))]).toEqual([hexOf(rb), hexOf(sb), ONE])
    expect((await check(v, withRS(mpint(N - r), mpint(s)))).status).not.toBe('valid')
  })

  it('refuses the SSHSIG fields with other bytes of a valid length, each with its own text', async () => {
    for (const name of FROM) {
      const v = vector(name)
      const p = parts(v)
      const nul = Uint8Array.of(0)
      for (const [change, reason] of [
        [{ namespace: cat(p.namespace, nul) }, 'The signature is for another purpose.'],
        [{ namespace: cat(nul, p.namespace) }, 'The signature is for another purpose.'],
        [{ namespace: cat(Uint8Array.of(0xef, 0xbb, 0xbf), p.namespace) }, 'The signature is for another purpose.'],
        [{ hash: cat(p.hash, nul) }, 'The signature uses a hash that is not allowed.'],
        [{ hash: new TextEncoder().encode('SHA512') }, 'The signature uses a hash that is not allowed.'],
        [{ reserved: nul }, 'The signature has data in a reserved field.'],
        [{ key: cat(p.key, nul) }, 'The signature is from another key.'],
        [{ type: cat(p.type, nul) }, 'The signature and the key have different types.'],
      ] as const)
        expect([name, await check(v, build({ ...p, ...change }))]).toEqual([name, { status: 'invalid', reason }])
    }
  })

  it('is not valid with the type of the software P-256 key and the body of the hardware one', async () => {
    const v = vector('sk-p256: touch and PIN')
    const p = parts(v)
    const type = new TextEncoder().encode('ecdsa-sha2-nistp256')
    expect(await check(v, build({ ...p, type, rest: new Uint8Array(0) }))).toEqual({
      status: 'invalid',
      reason: 'The signature and the key have different types.',
    })
  })
})

describe('the form check does not lean on WebCrypto', () => {
  it('refuses each form fault with the one text when every WebCrypto check says yes', async () => {
    vi.spyOn(crypto.subtle, 'verify').mockResolvedValue(true)
    // The stand-in is in force: a changed message passes.
    const ed = vector('ed25519: good')
    expect(await verifySignature(ed.signature, new Uint8Array(3), policy(ed))).toMatchObject({ status: 'valid' })
    for (const c of file.forms.refused)
      expect([c.name, await check(vector(c.from), c.signature)]).toEqual([c.name, ONE])
    for (const name of ['ed25519: good', 'sk-ed25519: touch and PIN', 'mldsa44-ed25519: good']) {
      const v = vector(name)
      const p = parts(v)
      const at = p.body.length - 32
      for (const s of [L, L + 1n, 2n ** 256n - 1n]) {
        const body = cat(p.body.subarray(0, at), fromBig(s, 32).toReversed())
        expect([name, s, await check(v, build({ ...p, body }))]).toEqual([name, s, ONE])
      }
    }
    const v = vector('sk-p256: touch and PIN')
    const p = parts(v)
    const r = toBig(p.body.subarray(4, 4 + at32(p.body, 0)))
    const s = toBig(p.body.subarray(8 + at32(p.body, 0)))
    for (const [rv, sv] of [
      [r, N - s],
      [r, (N - 1n) / 2n + 1n],
      [N, s],
      [0n, s],
      [r, 0n],
      [r, N],
    ] as const) {
      const body = cat(str(rv === 0n ? new Uint8Array(0) : mpint(rv)), str(sv === 0n ? new Uint8Array(0) : mpint(sv)))
      expect([rv, sv, await check(v, build({ ...p, body }))]).toEqual([rv, sv, ONE])
    }
  })
})

describe('the order of the checks', () => {
  it('has a synchronous form check that answers before any hash', async () => {
    const ed = vector('ed25519: good')
    expect(typeof signatureForm(ed.signature)).toBe('boolean')
    const digest = vi.spyOn(crypto.subtle, 'digest')
    expect(await check(ed, ed.signature.replaceAll('\n', '\r\n'))).toEqual(ONE)
    expect(digest).not.toHaveBeenCalled()
    expect(await check(ed, ed.signature)).toMatchObject({ status: 'valid' })
    expect(digest).toHaveBeenCalled()
  })

  it('keeps the lock of a provided ML-DSA-44 check before the first await, and a text not in the form takes no lock', async () => {
    const v = vector('mldsa44-ed25519: good')
    const fresh = async () => {
      vi.resetModules()
      const generateKey = crypto.subtle.generateKey.bind(crypto.subtle)
      vi.spyOn(crypto.subtle, 'generateKey').mockImplementation(((
        algorithm: AlgorithmIdentifier,
        ...rest: unknown[]
      ) =>
        (algorithm as { name?: string }).name === 'ML-DSA-44'
          ? Promise.reject(new DOMException('Unrecognized name.', 'NotSupportedError'))
          : (generateKey as (...a: unknown[]) => Promise<unknown>)(algorithm, ...rest)) as typeof generateKey)
      const r = await import('./sshsig.ts')
      return {
        ...r,
        verify: (text: string) =>
          r.verifySignature(text, bytes(v.message), { ...policy(v), key: r.readPublicKey(v.publicKey).blob }),
      }
    }
    // A text in the form takes the lock in the first synchronous part of the check.
    let r = await fresh()
    let started = r.verify(v.signature)
    expect(() => r.provideMldsa44(yes)).toThrow('A check of ML-DSA-44 must be provided before the first check.')
    expect(await started).toMatchObject({ status: 'unsupported' })
    // A text not in the form gets the one text, and its answer depends on no check of ML-DSA-44.
    vi.restoreAllMocks()
    r = await fresh()
    started = r.verify(v.signature.replace('\n', '\r\n'))
    r.provideMldsa44(yes)
    expect(await started).toEqual(ONE)
    expect(await r.verify(v.signature)).toEqual({ status: 'valid', type: 'ssh-mldsa44-ed25519' })
  })

  it('checks the limit of a record before the form', async () => {
    // A text in the one form that is longer than the limit: a namespace of 30,000 bytes.
    const ed = vector('ed25519: good')
    const long = build({ ...parts(ed), namespace: new Uint8Array(30_000).fill(0x61) })
    expect(signatureForm(long)).toBe(true)
    expect(long.length).toBeGreaterThan(MAX_JOIN_TEXT)
    expect(long.length).toBeGreaterThan(MAX_CHECKPOINT_TEXT)
    const person = 'keylog1:' + 'a'.repeat(64)
    expect(() => decodeRotation(rotation(person, keyLine(ed.publicKey), long))).toThrow(
      'The record does not have the fields of a change of owners.',
    )
    expect(
      await verifyCheckpoint(
        new Uint8Array(8),
        [{ person, keylog: person, key: keyLine(ed.publicKey), signature: long }],
        {
          logs: new Map(),
          author: person,
        },
      ),
    ).toMatchObject({ status: 'invalid', reason: CHECKPOINT_FORM })
    // A key log entry: the limit of a signature text comes before the decode of the entry and before any signature.
    expect(long.length).toBeGreaterThan(MAX_SIGNATURE_TEXT)
    expect(await verifyLog([{ bytes: new Uint8Array(1), signatures: [long] }])).toEqual({
      status: 'invalid',
      at: 0,
      reason: 'A signature of the entry is too long.',
    })
  })
})

const CHECKPOINT_FORM = 'A signature of the checkpoint does not have the fields person, keylog, key and signature.'
const chain = 'policy1:' + 'b'.repeat(64)
const rotation = (person: string, key: string, signature: string) =>
  encodeRecord({
    v: 1,
    kind: 'policy-rotate',
    project: 'project1:aurora',
    branch: 'main',
    effectiveAfter: null,
    from: 0,
    chain,
    version: 2,
    previousRotation: null,
    previousPolicy: chain,
    next: { owners: [person], threshold: 1, version: 2, chain },
    joins: [{ person, keylog: person, key, signature }],
    carryDelegations: [],
  } as unknown as Value)

describe('records that hold a signature text in another spelling', () => {
  const person = 'keylog1:' + 'a'.repeat(64)

  it('do not decode a change of owners with a join in any refused spelling of each vector', () => {
    for (const name of FROM) {
      const v = vector(name)
      const key = keyLine(v.publicKey)
      expect(decodeRotation(rotation(person, key, v.signature)).joins[0]!.signature).toBe(v.signature)
      for (const c of file.forms.refused.filter((x) => x.from === name))
        expect(() => decodeRotation(rotation(person, key, c.signature)), c.name).toThrow(
          'The record does not have the fields of a change of owners.',
        )
    }
  })

  it('refuse a checkpoint item in any refused spelling of each vector, with the text of today', async () => {
    const options = { logs: new Map(), author: person }
    for (const name of FROM) {
      const v = vector(name)
      const item = (signature: string): CheckpointSignature => ({
        person,
        keylog: person,
        key: keyLine(v.publicKey),
        signature,
      })
      expect(await verifyCheckpoint(new Uint8Array(8), [item(v.signature)], options)).not.toMatchObject({
        reason: CHECKPOINT_FORM,
      })
      for (const c of file.forms.refused.filter((x) => x.from === name))
        expect(await verifyCheckpoint(new Uint8Array(8), [item(c.signature)], options), c.name).toMatchObject({
          status: 'invalid',
          reason: CHECKPOINT_FORM,
        })
    }
  })
})

describe('the fresh signature of this computer', () => {
  it('refuses a P-256 s at or above n: n - s is no positive integer, and the result is not a guess', () => {
    const v = vector('sk-p256: touch and PIN')
    const p = parts(v)
    const r = toBig(p.body.subarray(4, 4 + at32(p.body, 0)))
    const s = toBig(p.body.subarray(8 + at32(p.body, 0)))
    for (const sv of [N, N + 1n, N + 5n, N + 0x123n, N + s])
      expect(() => canonicalSignature(build({ ...p, body: cat(str(mpint(r)), str(mpint(sv))) })), String(sv)).toThrow(
        SIGNER_FORM_TEXT,
      )
  })
})
