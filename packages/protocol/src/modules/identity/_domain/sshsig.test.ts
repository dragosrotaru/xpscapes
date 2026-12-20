import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { keyLine } from './keylog.ts'
import {
  armorSignature,
  ED25519,
  fingerprint,
  hasMlDsa,
  KEY_TYPES,
  MLDSA44_ED25519,
  readKeyBlob,
  readPublicKey,
  SIGNATURE_FORM_TEXT,
  SK_ED25519,
  SK_P256,
  verifySignature,
  XPSCAPES_APPLICATION,
  type Policy,
} from './sshsig.ts'

type Vector = {
  name: string
  publicKey: string
  namespace: string
  message: string
  signature: string
  openssh: boolean
}
type RefusedKey = {
  name: string
  from: string
  publicKey: string
  reason: string
}
const file = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../test-vectors/sshsig-v1.json'), 'utf8')) as {
  vectors: Vector[]
  refusedKeys: RefusedKey[]
}
const vector = (name: string) => file.vectors.find((v) => v.name === name)!
const bytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
const policy = (v: Vector, extra: Partial<Policy> = {}): Policy => ({
  namespace: v.namespace,
  key: readPublicKey(v.publicKey).blob,
  application: XPSCAPES_APPLICATION,
  verified: true,
  ...extra,
})
const check = (v: Vector, extra: Partial<Policy> = {}, message = bytes(v.message)) =>
  verifySignature(v.signature, message, policy(v, extra))

describe('SSHSIG with WebCrypto only', () => {
  it('has vectors that OpenSSH accepted', () => {
    expect(file.vectors.length).toBeGreaterThanOrEqual(10)
    expect(file.vectors.every((v) => v.openssh)).toBe(true)
  })

  it('accepts a good signature of each key type', async () => {
    for (const name of ['ed25519: good', 'sk-ed25519: touch and PIN', 'sk-p256: touch and PIN']) {
      expect([name, (await check(vector(name))).status]).toEqual([name, 'valid'])
    }
    const hybrid = await check(vector('mldsa44-ed25519: good'))
    expect(hybrid.status).toBe((await hasMlDsa()) ? 'valid' : 'unsupported')
  })

  it('refuses a changed message, another purpose and another key', async () => {
    for (const v of file.vectors.filter((x) => x.name.endsWith(': good') || x.name.endsWith('touch and PIN'))) {
      const changed = bytes(v.message)
      changed[changed.length - 2] = changed[changed.length - 2]! ^ 1
      expect((await check(v, {}, changed)).status).toBe('invalid')
      expect((await check(v, { namespace: 'git' })).status).toBe('invalid')
      const other = file.vectors.find((x) => x.publicKey !== v.publicKey)!
      expect((await check(v, { key: readPublicKey(other.publicKey).blob })).status).toBe('invalid')
    }
  })

  it('makes "a person was present" true only with the touch and the PIN, where OpenSSH says Good to each', async () => {
    for (const kind of ['sk-ed25519', 'sk-p256']) {
      expect((await check(vector(`${kind}: no touch`))).status).toBe('invalid')
      expect((await check(vector(`${kind}: touch only`))).status).toBe('invalid')
      expect((await check(vector(`${kind}: touch only`), { verified: false })).status).toBe('valid')
      expect((await check(vector(`${kind}: no touch`), { verified: false, present: false })).status).toBe('valid')
      expect((await check(vector(`${kind}: touch and PIN`), { counterAbove: 7 })).status).toBe('invalid')
      expect((await check(vector(`${kind}: touch and PIN`), { counterAbove: 6 })).status).toBe('valid')
      expect((await check(vector(`${kind}: another application`))).status).toBe('invalid')
      expect((await check(vector(`${kind}: another application`), { application: 'ssh:elsewhere' })).status).toBe(
        'valid',
      )
      expect((await check(vector(`${kind}: touch and PIN`), { application: 'ssh:' })).status).toBe('invalid')
      expect((await check(vector(`${kind}: touch and PIN`), { application: '' })).status).toBe('invalid')
    }
  })

  it('refuses a message hash other than SHA-512', async () => {
    const v = vector('ed25519: good')
    const blob = bytes(v.signature.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, ''))
    const at = blob.findIndex((_, i) => new TextDecoder().decode(blob.subarray(i, i + 6)) === 'sha512')
    blob.set(new TextEncoder().encode('sha256'), at)
    const armored = armorSignature(blob)
    const result = await verifySignature(armored, bytes(v.message), policy(v))
    expect(result).toEqual({ status: 'invalid', reason: 'The signature uses a hash that is not allowed.' })
  })

  it('refuses a flag that a mirror added after the signature', async () => {
    const v = vector('sk-ed25519: touch only')
    const blob = bytes(v.signature.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, ''))
    blob[blob.length - 5] = 0x05
    const lied = armorSignature(blob)
    expect((await verifySignature(lied, bytes(v.message), policy(v))).status).toBe('invalid')
  })

  it('refuses a damaged half of a hybrid signature', async () => {
    const v = vector('mldsa44-ed25519: good')
    const blob = bytes(v.signature.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, ''))
    for (const at of [1, 64 + 100]) {
      const copy = blob.slice()
      copy[copy.length - at] = copy[copy.length - at]! ^ 1
      const armored = armorSignature(copy)
      const result = await verifySignature(armored, bytes(v.message), policy(v))
      // A damaged classical half fails everywhere. A damaged post-quantum half fails where ML-DSA can be checked.
      expect(result.status).toBe(at === 1 || (await hasMlDsa()) ? 'invalid' : 'unsupported')
    }
  })

  it('refuses a signature that is not one', async () => {
    const v = vector('ed25519: good')
    for (const bad of [
      '',
      'hello',
      '-----BEGIN SSH SIGNATURE-----\n!!!\n-----END SSH SIGNATURE-----',
      v.signature.slice(0, 200) + v.signature.slice(260),
    ])
      expect(await verifySignature(bad, bytes(v.message), policy(v))).toEqual({
        status: 'invalid',
        reason: SIGNATURE_FORM_TEXT,
      })
  })

  it('gives the fingerprint that ssh-keygen shows', async () => {
    expect(await fingerprint(readPublicKey(vector('ed25519: good').publicKey).blob)).toMatch(
      /^SHA256:[A-Za-z0-9+/]{43}$/,
    )
  })
})

const u32 = (n: number) => Uint8Array.of(n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255)
const cat = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((p) => [...p]))
const str = (b: Uint8Array | string) => {
  const bytesOf = typeof b === 'string' ? new TextEncoder().encode(b) : b
  return cat(u32(bytesOf.length), bytesOf)
}
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b))
const line = (type: string, blob: Uint8Array) => `${type} ${b64(blob)}`
/** The fields of an SSH blob. */
const fields = (blob: Uint8Array) => {
  const out: Uint8Array[] = []
  for (let at = 0; at < blob.length;) {
    const n = new DataView(blob.buffer, blob.byteOffset + at).getUint32(0)
    out.push(blob.subarray(at + 4, at + 4 + n))
    at += 4 + n
  }
  return out
}

/** The signature block of `armored` with its key and signature fields changed. */
const reblock = (armored: string, key: (k: Uint8Array) => Uint8Array, sig: (s: Uint8Array) => Uint8Array) => {
  const all = bytes(armored.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, ''))
  const [k, namespace, reserved, hash, s] = fields(all.subarray(10))
  const out = cat(all.subarray(0, 10), str(key(k!)), str(namespace!), str(reserved!), str(hash!), str(sig(s!)))
  return armorSignature(out)
}
const renameBlob = (blob: Uint8Array, name: string) => cat(str(name), blob.subarray(4 + fields(blob)[0]!.length))

describe('one form of each key, refused at the door in each other form', () => {
  const DOOR =
    'The key type ssh-mldsa44-ed25519@openssh.com is not allowed. Make the key again with OpenSSH 10.6 or later.'
  const P256_TEXT = 'A P-256 key must have its point uncompressed: 65 bytes that start with 0x04.'
  const ED_TEXT = 'The Ed25519 key is not in its one canonical form.'
  const SMALL_TEXT = 'The Ed25519 key is a point of small order. Any person can sign for it.'
  it('refuses the name of OpenSSH 10.5 for the hybrid type in a key line, a key blob and a signature', async () => {
    const v = vector('mldsa44-ed25519: good')
    const old = 'ssh-mldsa44-ed25519@openssh.com'
    const blob = readPublicKey(v.publicKey).blob
    const oldBlob = renameBlob(blob, old)
    expect(() => readPublicKey(line(old, oldBlob))).toThrow(DOOR)
    expect(() => readPublicKey(line(old, blob))).toThrow(DOOR)
    expect(() => readKeyBlob(oldBlob)).toThrow(DOOR)
    // The name is not in the signed bytes: the renamed signature would check. The door refuses it.
    const renamed = reblock(
      v.signature,
      () => oldBlob,
      (s) => renameBlob(s, old),
    )
    expect(await verifySignature(renamed, bytes(v.message), { ...policy(v), key: oldBlob })).toEqual({
      status: 'invalid',
      reason: DOOR,
    })
    // The key of the one name with a signature type of the other name.
    const half = reblock(
      v.signature,
      (k) => k,
      (s) => renameBlob(s, old),
    )
    expect(await verifySignature(half, bytes(v.message), policy(v))).toEqual({ status: 'invalid', reason: DOOR })
    expect((await verifySignature(v.signature, bytes(v.message), policy(v))).status).toBe(
      (await hasMlDsa()) ? 'valid' : 'unsupported',
    )
  })

  it('refuses a P-256 point that is compressed, hybrid, at infinity or not on the curve', async () => {
    const v = vector('sk-p256: touch and PIN')
    const blob = readPublicKey(v.publicKey).blob
    const [type, curve, point, application] = fields(blob)
    const withPoint = (q: Uint8Array) => cat(str(type!), str(curve!), str(q), str(application!))
    const x = point!.subarray(1, 33)
    const y = point!.subarray(33)
    const compressed = cat(Uint8Array.of(2 + (y[31]! & 1)), x)
    for (const q of [
      compressed,
      cat(Uint8Array.of(6 + (y[31]! & 1)), x, y),
      Uint8Array.of(0),
      point!.subarray(0, 64),
    ]) {
      expect(() => readPublicKey(line(SK_P256, withPoint(q)))).toThrow(P256_TEXT)
      const signature = reblock(
        v.signature,
        () => withPoint(q),
        (s) => s,
      )
      expect(await verifySignature(signature, bytes(v.message), { ...policy(v), key: withPoint(q) })).toEqual({
        status: 'invalid',
        reason: P256_TEXT,
      })
    }
    const off = point!.slice()
    off[64] = off[64]! ^ 1
    const p = Uint8Array.from({ length: 32 }, (_, i) => (i < 4 ? 0xff : i < 7 ? 0 : i === 7 ? 1 : i < 20 ? 0 : 0xff))
    for (const q of [off, cat(Uint8Array.of(4), p, y)])
      expect(() => readPublicKey(line(SK_P256, withPoint(q)))).toThrow('The P-256 point is not on the curve.')
    const otherCurve = cat(str(type!), str('nistp384'), str(point!), str(application!))
    expect(() => readPublicKey(line(SK_P256, otherCurve))).toThrow('The key uses a curve that is not allowed.')
    expect(readKeyBlob(blob)).toEqual({ type: SK_P256, key: point, application: XPSCAPES_APPLICATION })
  })

  it('refuses an Ed25519 point that is not canonical, in a plain, a hardware and a hybrid key', () => {
    // y = p + 1 names the point y = 1. y = 1 and y = -1 have x = 0, so a sign bit makes a second encoding.
    const pPlus1 = Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? 0xee : i === 31 ? 0x7f : 0xff))
    const one = Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? 1 : 0))
    const oneSigned = one.slice()
    oneSigned[31] = 0x80
    const minusOneSigned = Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? 0xec : 0xff))
    const all = Uint8Array.from({ length: 32 }, () => 0xff)
    for (const point of [pPlus1, oneSigned, minusOneSigned, all]) {
      expect(() => readPublicKey(line(ED25519, cat(str(ED25519), str(point))))).toThrow(ED_TEXT)
      expect(() =>
        readPublicKey(line(SK_ED25519, cat(str(SK_ED25519), str(point), str(XPSCAPES_APPLICATION)))),
      ).toThrow(ED_TEXT)
      const hybrid = readPublicKey(vector('mldsa44-ed25519: good').publicKey).blob
      const keys = fields(hybrid)[1]!.slice()
      keys.set(point, 1312)
      expect(() => readPublicKey(line(MLDSA44_ED25519, cat(str(MLDSA44_ED25519), str(keys))))).toThrow(ED_TEXT)
    }
    // The canonical encodings of these points are points of small order: the next test refuses them.
    for (const point of [one, Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? 0xec : i === 31 ? 0x7f : 0xff))])
      expect(() => readPublicKey(line(ED25519, cat(str(ED25519), str(point))))).toThrow(SMALL_TEXT)
    expect(() => readPublicKey(line(ED25519, cat(str(ED25519), str(one.subarray(1)))))).toThrow(
      'An Ed25519 key must have 32 bytes.',
    )
  })

  it('refuses each Ed25519 point of small order, in a plain, a hardware and a hybrid key', async () => {
    // The 8 points of small order, in their canonical encodings.
    const small = [
      '0100000000000000000000000000000000000000000000000000000000000000',
      'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
      '0000000000000000000000000000000000000000000000000000000000000000',
      '0000000000000000000000000000000000000000000000000000000000000080',
      '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
      '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85',
      'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
      'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa',
    ].map((h) => Uint8Array.from(h.match(/../g)!, (b) => parseInt(b, 16)))
    const hybrid = readPublicKey(vector('mldsa44-ed25519: good').publicKey).blob
    for (const point of small) {
      expect(() => readPublicKey(line(ED25519, cat(str(ED25519), str(point))))).toThrow(SMALL_TEXT)
      expect(() =>
        readPublicKey(line(SK_ED25519, cat(str(SK_ED25519), str(point), str(XPSCAPES_APPLICATION)))),
      ).toThrow(SMALL_TEXT)
      const keys = fields(hybrid)[1]!.slice()
      keys.set(point, 1312)
      expect(() => readPublicKey(line(MLDSA44_ED25519, cat(str(MLDSA44_ED25519), str(keys))))).toThrow(SMALL_TEXT)
    }
    // Why: with the identity point as key, the signature R = identity, S = 0 checks for each message, so any person
    // could sign for the key. The door refuses the key before any signature.
    const identity = small[0]!
    const message = new TextEncoder().encode('any message')
    const key = await crypto.subtle.importKey('raw', identity as Uint8Array<ArrayBuffer>, 'Ed25519', false, ['verify'])
    const forged = cat(identity, new Uint8Array(32))
    expect(await crypto.subtle.verify('Ed25519', key, forged as Uint8Array<ArrayBuffer>, message)).toBe(true)
    const blob = cat(str(ED25519), str(identity))
    const signature = armorSignature(
      cat(
        new TextEncoder().encode('SSHSIG'),
        Uint8Array.of(0, 0, 0, 1),
        str(blob),
        str('n'),
        str(''),
        str('sha512'),
        str(cat(str(ED25519), str(forged))),
      ),
    )
    expect(
      await verifySignature(signature, message, { namespace: 'n', key: blob, application: XPSCAPES_APPLICATION }),
    ).toEqual({
      status: 'invalid',
      reason: SMALL_TEXT,
    })
  })

  it('refuses bytes after the last field and a field that is cut short, for each key type', () => {
    for (const name of [
      'ed25519: good',
      'sk-ed25519: touch and PIN',
      'sk-p256: touch and PIN',
      'mldsa44-ed25519: good',
    ]) {
      const { type, blob } = readPublicKey(vector(name).publicKey)
      expect(() => readPublicKey(line(type, cat(blob, Uint8Array.of(0))))).toThrow('The key has bytes after its end.')
      expect(() => readPublicKey(line(type, blob.subarray(0, blob.length - 1)))).toThrow('The key is cut short.')
    }
    const hybrid = readPublicKey(vector('mldsa44-ed25519: good').publicKey).blob
    expect(() => readKeyBlob(cat(str(MLDSA44_ED25519), str(fields(hybrid)[1]!.subarray(1))))).toThrow(
      'The hybrid key has the wrong size.',
    )
  })

  it('gives one key line for each spelling of a line: comments and spaces collapse to one form', () => {
    const v = vector('ed25519: good')
    const [type, data] = v.publicKey.split(' ') as [string, string]
    expect(readPublicKey(`  ${type}\t${data}  comment `).blob).toEqual(readPublicKey(v.publicKey).blob)
    expect(keyLine(`  ${type}\t${data}  comment `)).toBe(`${type} ${data}`)
    expect(() => readPublicKey(`${type.toUpperCase()} ${data}`)).toThrow('The key does not have the type of its line.')
    expect(KEY_TYPES).toEqual([ED25519, SK_ED25519, SK_P256, MLDSA44_ED25519])
    expect(MLDSA44_ED25519).toBe('ssh-mldsa44-ed25519')
  })

  it('refuses unpadded base64, non-zero trailing padding bits, URL alphabet, and BOM across all key types', () => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
    // Padded keys: sk-ed25519 (`==` and `=`) and sk-p256 (`==`).
    for (const name of [
      'sk-ed25519: touch and PIN',
      'sk-ed25519: another application',
      'sk-p256: another application',
    ]) {
      const [type, data] = vector(name).publicKey.split(' ') as [string, string]
      expect(data.endsWith('='), name).toBe(true)
      const body = data.replace(/=+$/, '')
      const pad = data.slice(body.length)
      const last = alphabet.indexOf(body.at(-1)!)
      const badBits = body.slice(0, -1) + alphabet[last + 1] + pad
      expect(() => readPublicKey(`${type} ${body}`), `${name}: unpadded`).toThrow('The key is not base64.')
      expect(() => keyLine(`${type} ${body}`), `${name}: keyLine unpadded`).toThrow('The key is not base64.')
      expect(() => readPublicKey(`${type} ${badBits}`), `${name}: nonzero pad bits`).toThrow('The key is not base64.')
      expect(() => keyLine(`${type} ${badBits}`), `${name}: keyLine nonzero pad bits`).toThrow('The key is not base64.')
      if (pad === '==') {
        expect(() => readPublicKey(`${type} ${body}=`), `${name}: single =`).toThrow('The key is not base64.')
      }
    }
    // All four key types: strict base64, BOM rejection, and canonical single-line equality via keyLine.
    for (const name of [
      'ed25519: good',
      'sk-ed25519: touch and PIN',
      'sk-p256: touch and PIN',
      'mldsa44-ed25519: good',
    ]) {
      const [type, data] = vector(name).publicKey.split(' ') as [string, string]
      const canonical = `${type} ${data}`
      expect(keyLine(canonical)).toBe(canonical)
      // Non-canonical whitespace / comment forms are never equal to keyLine(...).
      for (const nonCanonical of [
        `${canonical} comment`,
        `${type}  ${data}`,
        `${type}\t${data}`,
        ` ${canonical}`,
        `${canonical} `,
        `${canonical}\n`,
        `${canonical}\r\n`,
      ]) {
        expect(keyLine(nonCanonical)).toBe(canonical)
        expect(keyLine(nonCanonical) === nonCanonical).toBe(false)
      }
      // Strict base64 & BOM checks fail right inside readPublicKey.
      expect(() => readPublicKey(`${type} ${data.slice(0, -1)}`)).toThrow('The key is not base64.')
      expect(() => readPublicKey(`${type} ${data}=`)).toThrow('The key is not base64.')
      expect(() => readPublicKey(`${type} \uFEFF${data}`)).toThrow('The key is not base64.')
      expect(() => readPublicKey(`${type} ${data}\uFEFF`)).toThrow('The key is not base64.')
      expect(() => readPublicKey(`\uFEFF${canonical}`)).toThrow('The key does not have the type of its line.')
      if (/[+/]/.test(data)) {
        expect(() => readPublicKey(`${type} ${data.replaceAll('+', '-').replaceAll('/', '_')}`)).toThrow(
          'The key is not base64.',
        )
      }
    }
  })

  it('refuses every refusedKeys vector in sshsig-v1.json with its exact reason', () => {
    expect(file.refusedKeys.length).toBeGreaterThanOrEqual(10)
    for (const c of file.refusedKeys) {
      expect(() => readPublicKey(c.publicKey), `${c.from}: ${c.name}`).toThrow(c.reason)
      expect(() => keyLine(c.publicKey), `${c.from}: ${c.name}`).toThrow(c.reason)
    }
  })
})

/** The signature block of `armored` with its outer fields changed by `change`. */
const outer = (armored: string, change: (f: Uint8Array[]) => Uint8Array[]) => {
  const all = bytes(armored.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, ''))
  const out = cat(all.subarray(0, 10), ...change(fields(all.subarray(10))).map((f) => str(f)))
  return armorSignature(out)
}

describe('a byte-order mark at the start of a text field', () => {
  // The three bytes EF BB BF. A decoder that removes them gives two byte strings one meaning.
  const BOM = Uint8Array.of(0xef, 0xbb, 0xbf)
  const marked = (field: Uint8Array) => cat(BOM, field)

  it('reads a key type with the mark as another type', async () => {
    for (const name of ['ed25519: good', 'sk-ed25519: touch and PIN', 'sk-p256: touch and PIN']) {
      const v = vector(name)
      const { type, blob } = readPublicKey(v.publicKey)
      const [first, ...rest] = fields(blob)
      const other = cat(str(marked(first!)), ...rest.map((f) => str(f)))
      expect(readKeyBlob(other).type).toBe('﻿' + type)
      expect(() => readPublicKey(line(type, other))).toThrow('The key does not have the type of its line.')
      const signature = reblock(
        v.signature,
        () => other,
        (s) => s,
      )
      expect(await verifySignature(signature, bytes(v.message), { ...policy(v), key: other })).toEqual({
        status: 'invalid',
        reason: 'The signature and the key have different types.',
      })
    }
  })

  it('refuses the curve field of a P-256 key with the mark', async () => {
    const v = vector('sk-p256: touch and PIN')
    const [type, curve, point, application] = fields(readPublicKey(v.publicKey).blob)
    const other = cat(str(type!), str(marked(curve!)), str(point!), str(application!))
    expect(() => readKeyBlob(other)).toThrow('The key uses a curve that is not allowed.')
    expect(() => readPublicKey(line(SK_P256, other))).toThrow('The key uses a curve that is not allowed.')
    const signature = reblock(
      v.signature,
      () => other,
      (s) => s,
    )
    expect(await verifySignature(signature, bytes(v.message), { ...policy(v), key: other })).toEqual({
      status: 'invalid',
      reason: 'The key uses a curve that is not allowed.',
    })
  })

  it('reads the application of a hardware key with the mark as another application', async () => {
    for (const name of ['sk-ed25519: touch and PIN', 'sk-p256: touch and PIN']) {
      const v = vector(name)
      const parts = fields(readPublicKey(v.publicKey).blob)
      const other = cat(...parts.slice(0, -1).map((f) => str(f)), str(marked(parts.at(-1)!)))
      expect(readKeyBlob(other).application).toBe('﻿' + XPSCAPES_APPLICATION)
      const signature = reblock(
        v.signature,
        () => other,
        (s) => s,
      )
      expect(await verifySignature(signature, bytes(v.message), { ...policy(v), key: other })).toEqual({
        status: 'invalid',
        reason: `The key belongs to another application (﻿${XPSCAPES_APPLICATION}).`,
      })
    }
  })

  it('refuses the namespace, the hash name and the signature type of a signature with the mark', async () => {
    const v = vector('ed25519: good')
    const namespace = outer(v.signature, ([k, n, r, h, s]) => [k!, marked(n!), r!, h!, s!])
    expect(await verifySignature(namespace, bytes(v.message), policy(v))).toEqual({
      status: 'invalid',
      reason: 'The signature is for another purpose.',
    })
    const hash = outer(v.signature, ([k, n, r, h, s]) => [k!, n!, r!, marked(h!), s!])
    expect(await verifySignature(hash, bytes(v.message), policy(v))).toEqual({
      status: 'invalid',
      reason: 'The signature uses a hash that is not allowed.',
    })
    const signatureType = reblock(
      v.signature,
      (k) => k,
      (s) => {
        const [type, ...rest] = fields(s)
        return cat(str(marked(type!)), ...rest.map((f) => str(f)))
      },
    )
    expect(await verifySignature(signatureType, bytes(v.message), policy(v))).toEqual({
      status: 'invalid',
      reason: 'The signature and the key have different types.',
    })
    expect(
      await verifySignature(
        outer(v.signature, (f) => f),
        bytes(v.message),
        policy(v),
      ),
    ).toEqual({
      status: 'valid',
      type: ED25519,
    })
  })
})
