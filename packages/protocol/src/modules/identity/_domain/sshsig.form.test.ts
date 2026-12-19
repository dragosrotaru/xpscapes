import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { verifyCheckpoint, type CheckpointSignature } from '../../release/_domain/checkpoint.ts'
import { encodeRecord, type Value } from '../../release/_domain/record.ts'
import { decodeRotation } from '../../release/_domain/rotation.ts'
import { keyLine } from './keylog.ts'
import {
  armorSignature,
  canonicalSignature,
  hasMlDsa,
  readPublicKey,
  SIGNATURE_FORM_TEXT,
  signatureBlob,
  signatureForm,
  SIGNER_FORM_TEXT,
  verifySignature,
  XPSCAPES_APPLICATION,
  type Policy,
  type Result,
} from './sshsig.ts'

// Each signature text has one form: the armor that `ssh-keygen -Y sign` writes, and signature bytes in their one
// form. The rules are in docs/packages/protocol/policy-change.md.

type Vector = { name: string; publicKey: string; namespace: string; message: string; signature: string }
type Forms = {
  about: string
  text: string
  refused: { name: string; from: string; signature: string; openssh: string }[]
  canonical: { name: string; from: string; input: string; output: string }[]
  notCanonical: { name: string; input: string }[]
  later: { name: string; from: string; signature: string; reason: string }[]
}
const file = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../test-vectors/sshsig-v1.json'), 'utf8')) as {
  vectors: Vector[]
  forms: Forms
}
const forms = file.forms
const vector = (name: string) => file.vectors.find((v) => v.name === name)!
const bytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
const policy = (v: Vector): Policy => ({
  namespace: v.namespace,
  key: readPublicKey(v.publicKey).blob,
  application: XPSCAPES_APPLICATION,
  verified: true,
})
const check = (v: Vector, text = v.signature) => verifySignature(text, bytes(v.message), policy(v))
const ONE = { status: 'invalid', reason: SIGNATURE_FORM_TEXT }

const FROM = ['ed25519: good', 'mldsa44-ed25519: good', 'sk-ed25519: touch and PIN', 'sk-p256: touch and PIN']
/** The answer of the check of a vector today: a hybrid signature where this runtime has no ML-DSA-44 is unsupported. */
const today = async (name: string): Promise<Result['status']> =>
  name.startsWith('mldsa44') && !(await hasMlDsa()) ? 'unsupported' : 'valid'

// Bytes of the SSH wire format.
const u32 = (n: number) => Uint8Array.of(n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255)
const cat = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((p) => [...p]))
const str = (b: Uint8Array | string) => {
  const raw = typeof b === 'string' ? new TextEncoder().encode(b) : b
  return cat(u32(raw.length), raw)
}
const toHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
const fromBig = (n: bigint, size: number) =>
  Uint8Array.from(
    n
      .toString(16)
      .padStart(size * 2, '0')
      .match(/../g)!,
    (h) => parseInt(h, 16),
  )
const toBig = (b: Uint8Array) => (b.length ? BigInt('0x' + toHex(b)) : 0n)
/** The fields of an SSH blob from `at`. */
const fields = (blob: Uint8Array, at = 0) => {
  const out: Uint8Array[] = []
  while (at < blob.length) {
    const n = new DataView(blob.buffer, blob.byteOffset + at).getUint32(0)
    out.push(blob.subarray(at + 4, at + 4 + n))
    at += 4 + n
  }
  return out
}

const L = 2n ** 252n + 27742317777372353535851937790883648493n
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n
const HALF = (N - 1n) / 2n

/** The blob of `v` with its signature field made by `change` from the signature body (and the bytes after it). */
const withBody = (v: Vector, change: (body: Uint8Array, rest: Uint8Array) => [Uint8Array, Uint8Array]) => {
  const blob = signatureBlob(v.signature)!
  const [key, namespace, reserved, hash, signature] = fields(blob, 10) as [
    Uint8Array,
    Uint8Array,
    Uint8Array,
    Uint8Array,
    Uint8Array,
  ]
  const typeLength = new DataView(signature.buffer, signature.byteOffset).getUint32(0)
  const type = signature.subarray(4, 4 + typeLength)
  const [body] = fields(signature.subarray(4 + typeLength)) as [Uint8Array]
  const rest = signature.subarray(8 + typeLength + body.length)
  const [newBody, newRest] = change(body, rest)
  return armorSignature(
    cat(
      blob.subarray(0, 10),
      str(key),
      str(namespace),
      str(reserved),
      str(hash),
      str(cat(str(type), str(newBody), newRest)),
    ),
  )
}
/** An Ed25519 signature (64 bytes) with S set to `s`. */
const withS = (signature: Uint8Array, s: bigint) => cat(signature.subarray(0, 32), fromBig(s, 32).toReversed())
/** The P-256 vector with r and s as these SSH integers. */
const p256 = (r: Uint8Array, s: Uint8Array) =>
  withBody(vector('sk-p256: touch and PIN'), (_, rest) => [cat(str(r), str(s)), rest])
/** A number as a minimal positive SSH integer. */
const mpint = (n: bigint) => {
  const raw = fromBig(n, Math.max(1, Math.ceil(n.toString(16).length / 2)))
  return raw[0]! & 0x80 ? cat(Uint8Array.of(0), raw) : raw
}
/** The body of the signature field of `v` (after the type name), without the bytes after it. */
const bodyOf = (v: Vector) => {
  const signature = fields(signatureBlob(v.signature)!, 10)[4]!
  const typeLength = new DataView(signature.buffer, signature.byteOffset).getUint32(0)
  const at = 4 + typeLength
  const n = new DataView(signature.buffer, signature.byteOffset + at).getUint32(0)
  return signature.subarray(at + 4, at + 4 + n)
}
const integers = (v: Vector) => {
  const [r, s] = fields(bodyOf(v)) as [Uint8Array, Uint8Array]
  return { r, s }
}
const p256Parts = () => integers(vector('sk-p256: touch and PIN'))

describe('the vectors of the one form', () => {
  it('has every valid vector in the one form, and each P-256 vector with a low s', () => {
    for (const v of file.vectors) expect([v.name, signatureForm(v.signature)]).toEqual([v.name, true])
    for (const v of file.vectors.filter((x) => x.name.startsWith('sk-p256'))) {
      const s = toBig(integers(v).s)
      expect(s <= HALF).toBe(true)
    }
  })

  it('has the part forms with the one text and each case of each vector', () => {
    expect(Object.keys(forms)).toEqual(['about', 'text', 'refused', 'canonical', 'notCanonical', 'later'])
    expect(forms.text).toBe(SIGNATURE_FORM_TEXT)
    expect(SIGNATURE_FORM_TEXT).toBe('The signature is not in the form that ssh-keygen writes.')
    expect(SIGNER_FORM_TEXT).toBe('The signer did not write an SSH signature in a known form.')
    const every = [
      'CR LF',
      'CR',
      'one long line',
      'lines of 76',
      'no final LF',
      'two final LF',
      'an empty line in the middle',
      'a space at a line end',
      'a tab',
      'U+FEFF first',
      'U+0085 inside',
      'text before BEGIN',
      'text after the end',
      'a second block',
      'the URL alphabet',
      'a wrong marker',
      'a byte after the blob',
      'a wrong magic',
      'version 2',
      'a byte after the signature field',
    ]
    const ed = ['S + L', 'a signature of 63 bytes', 'a signature of 65 bytes']
    const need: Record<string, string[]> = {
      'ed25519: good': [...every, 'no padding', 'padding bits not zero', ...ed],
      'sk-ed25519: touch and PIN': [...every, 'no padding', 'padding bits not zero', ...ed],
      'mldsa44-ed25519: good': [...every, ...ed, 'a body one byte short', 'a body one byte long'],
      'sk-p256: touch and PIN': [
        ...every,
        'n - s (a high s)',
        'r with one more zero byte',
        's with one more zero byte',
        'r without its sign byte',
        's without its sign byte',
        'r = 0',
        's = 0',
        'r = n',
      ],
    }
    for (const from of FROM)
      expect(forms.refused.filter((c) => c.from === from).map((c) => c.name)).toEqual(
        expect.arrayContaining(need[from]!),
      )
    // The hybrid and the P-256 vector have base64 with no padding: the text "about" says why their cases are missing.
    expect(forms.about).toContain('has no padding')
    for (const c of forms.refused) expect(['good', 'refused', 'not run']).toContain(c.openssh)
    expect(forms.canonical.map((c) => c.name)).toEqual(
      expect.arrayContaining(['CR LF', 'one long line', 'no final LF', 'a high s', 'an extra zero byte']),
    )
    expect(forms.notCanonical.map((c) => c.name)).toEqual(
      expect.arrayContaining(['a negative integer', 'text before the block', 'a text that is no signature']),
    )
  })

  it('checks each "from" vector as today', async () => {
    for (const name of FROM) {
      expect(signatureForm(vector(name).signature)).toBe(true)
      expect([name, (await check(vector(name))).status]).toEqual([name, await today(name)])
    }
  })

  it('refuses each other spelling with the one text', async () => {
    expect(forms.refused.length).toBeGreaterThan(90)
    for (const c of forms.refused) {
      expect([c.from, c.name, signatureForm(c.signature)]).toEqual([c.from, c.name, false])
      expect([c.from, c.name, await check(vector(c.from), c.signature)]).toEqual([c.from, c.name, ONE])
    }
  })

  it('turns each fresh text of a known form into the one form', async () => {
    for (const c of forms.canonical) {
      expect([c.from, c.name, canonicalSignature(c.input)]).toEqual([c.from, c.name, c.output])
      expect(signatureForm(c.output)).toBe(true)
      expect((await check(vector(c.from), c.output)).status).toBe(await today(c.from))
    }
  })

  it('refuses each text that is not a fresh signature of a known form', () => {
    for (const c of forms.notCanonical) expect(() => canonicalSignature(c.input), c.name).toThrow(SIGNER_FORM_TEXT)
  })

  it('has each later case of each vector', () => {
    const need = [
      'a namespace that is not UTF-8',
      'another namespace',
      'an empty namespace',
      'a reserved field with one byte',
      'the hash name sha256',
      'a hash name that is not UTF-8',
      'a type name that is not UTF-8',
      'the name of another allowed type',
      'the old hybrid name',
    ]
    for (const from of FROM) expect(forms.later.filter((c) => c.from === from).map((c) => c.name)).toEqual(need)
  })

  it('refuses each later case after the form, with its own text', async () => {
    for (const c of forms.later) {
      expect([c.from, c.name, signatureForm(c.signature)]).toEqual([c.from, c.name, true])
      expect([c.from, c.name, await check(vector(c.from), c.signature)]).toEqual([
        c.from,
        c.name,
        { status: 'invalid', reason: c.reason },
      ])
    }
  })
})

/** The blob of `v` with the fields that `change` gives in place of its own. */
const withFields = (
  v: Vector,
  change: { namespace?: Uint8Array; reserved?: Uint8Array; hash?: Uint8Array; type?: Uint8Array },
) => {
  const blob = signatureBlob(v.signature)!
  const [key, namespace, reserved, hash, signature] = fields(blob, 10) as Uint8Array[]
  const typeLength = new DataView(signature!.buffer, signature!.byteOffset).getUint32(0)
  const type = change.type ?? signature!.subarray(4, 4 + typeLength)
  return armorSignature(
    cat(
      blob.subarray(0, 10),
      str(key!),
      str(change.namespace ?? namespace!),
      str(change.reserved ?? reserved!),
      str(change.hash ?? hash!),
      str(cat(str(type), signature!.subarray(4 + typeLength))),
    ),
  )
}
const notUtf8 = Uint8Array.of(0xff, 0xfe)
const said = (reason: string) => ({ status: 'invalid', reason })

describe('names are bytes', () => {
  it('compares a namespace that is not UTF-8 as bytes', async () => {
    for (const name of FROM) {
      const text = withFields(vector(name), { namespace: notUtf8 })
      expect(signatureForm(text)).toBe(true)
      expect(await check(vector(name), text)).toEqual(said('The signature is for another purpose.'))
    }
  })

  it('compares a hash name that is not UTF-8 as bytes', async () => {
    for (const name of FROM)
      expect(await check(vector(name), withFields(vector(name), { hash: notUtf8 }))).toEqual(
        said('The signature uses a hash that is not allowed.'),
      )
  })

  it('compares a type name of the signature that is not UTF-8 as bytes', async () => {
    for (const name of FROM) {
      const text = withFields(vector(name), { type: notUtf8 })
      expect(signatureForm(text)).toBe(true)
      expect(await check(vector(name), text)).toEqual(said('The signature and the key have different types.'))
    }
  })

  it('takes a namespace with a byte-order mark as another namespace', async () => {
    const ed = vector('ed25519: good')
    const mark = cat(Uint8Array.of(0xef, 0xbb, 0xbf), new TextEncoder().encode(ed.namespace))
    expect(await check(ed, withFields(ed, { namespace: mark }))).toEqual(said('The signature is for another purpose.'))
  })
})

describe('the armor', () => {
  const v = vector('ed25519: good')
  const blob = signatureBlob(v.signature)!

  it('writes lines of 70 characters, the last line 1 to 70, LF after each line, as ssh-keygen does', () => {
    expect(armorSignature(blob)).toBe(v.signature)
    const text = armorSignature(blob)
    const lines = text.split('\n')
    expect(lines.at(-1)).toBe('')
    expect(lines[0]).toBe('-----BEGIN SSH SIGNATURE-----')
    expect(lines.at(-2)).toBe('-----END SSH SIGNATURE-----')
    const body = lines.slice(1, -2)
    expect(body.slice(0, -1).every((line) => line.length === 70)).toBe(true)
    expect(body.at(-1)!.length).toBeGreaterThan(0)
    expect(body.at(-1)!.length).toBeLessThanOrEqual(70)
  })

  it('writes no empty line when the base64 length is a multiple of 70', () => {
    // 210 bytes are 280 base64 characters: exactly 4 lines.
    const text = armorSignature(new Uint8Array(210).fill(7))
    expect(text.split('\n').map((line) => line.length)).toEqual([29, 70, 70, 70, 70, 27, 0])
    expect(signatureBlob(text)).toEqual(new Uint8Array(210).fill(7))
  })

  it('gives the blob of a text in the armor form, and does not look inside it', () => {
    expect(signatureBlob(v.signature)).toEqual(blob)
    const junk = Uint8Array.of(1, 2, 3)
    expect(signatureBlob(armorSignature(junk))).toEqual(junk)
    expect(signatureForm(armorSignature(junk))).toBe(false)
  })

  it('gives nothing for each other spelling of the same blob', () => {
    const body = btoa(String.fromCharCode(...blob))
    const wrap = (size: number, end = '\n') =>
      `-----BEGIN SSH SIGNATURE-----\n${body.match(new RegExp(`.{1,${size}}`, 'g'))!.join('\n')}\n-----END SSH SIGNATURE-----${end}`
    expect(wrap(70)).toBe(v.signature)
    for (const other of [
      wrap(64),
      wrap(71),
      wrap(70, ''),
      wrap(70, '\n\n'),
      wrap(70, '\r\n'),
      v.signature.replaceAll('\n', '\r\n'),
      ' ' + v.signature,
      v.signature.replace('-----BEGIN SSH SIGNATURE-----', '-----BEGIN SSH SIGNATURE----- '),
      v.signature.replace('-----END', '\n-----END'),
      v.signature + v.signature,
      '-----BEGIN SSH SIGNATURE-----\n-----END SSH SIGNATURE-----\n',
      '',
    ])
      expect(signatureBlob(other)).toBeUndefined()
    expect(signatureBlob(undefined as unknown as string)).toBeUndefined()
  })
})

describe('the blob and the signature bytes', () => {
  const ed = vector('ed25519: good')
  const sk = vector('sk-ed25519: touch and PIN')
  const hybrid = vector('mldsa44-ed25519: good')

  it('needs the magic, version 1, the six fields and no byte after them', () => {
    const blob = signatureBlob(ed.signature)!
    expect(signatureForm(armorSignature(blob))).toBe(true)
    expect(signatureForm(armorSignature(blob.subarray(0, blob.length - 1)))).toBe(false)
    expect(signatureForm(armorSignature(cat(blob, Uint8Array.of(0))))).toBe(false)
    const version = blob.slice()
    version[9] = 2
    expect(signatureForm(armorSignature(version))).toBe(false)
    const magic = blob.slice()
    magic[0] = 's'.charCodeAt(0)
    expect(signatureForm(armorSignature(magic))).toBe(false)
  })

  it('needs an Ed25519 signature of exactly 64 bytes with S below L, in a plain and a hardware signature', () => {
    for (const v of [ed, sk]) {
      expect(signatureForm(withBody(v, (body, rest) => [withS(body, L - 1n), rest]))).toBe(true)
      expect(signatureForm(withBody(v, (body, rest) => [withS(body, L), rest]))).toBe(false)
      expect(signatureForm(withBody(v, (body, rest) => [body.subarray(1), rest]))).toBe(false)
      expect(signatureForm(withBody(v, (body, rest) => [cat(body, Uint8Array.of(0)), rest]))).toBe(false)
    }
    // A hardware signature has the flags byte and the counter, and no byte after them.
    expect(signatureForm(withBody(sk, (body, rest) => [body, rest.subarray(1)]))).toBe(false)
    expect(signatureForm(withBody(sk, (body, rest) => [body, cat(rest, Uint8Array.of(0))]))).toBe(false)
    expect(signatureForm(withBody(ed, (body, rest) => [body, cat(rest, Uint8Array.of(0))]))).toBe(false)
  })

  it('needs a hybrid body of exactly 2420 + 64 bytes, with S of the Ed25519 half below L', () => {
    expect(
      signatureForm(
        withBody(hybrid, (body, rest) => [cat(body.subarray(0, 2420), withS(body.subarray(2420), L - 1n)), rest]),
      ),
    ).toBe(true)
    expect(
      signatureForm(
        withBody(hybrid, (body, rest) => [cat(body.subarray(0, 2420), withS(body.subarray(2420), L)), rest]),
      ),
    ).toBe(false)
    expect(signatureForm(withBody(hybrid, (body, rest) => [body.subarray(1), rest]))).toBe(false)
    expect(signatureForm(withBody(hybrid, (body, rest) => [cat(body, Uint8Array.of(0)), rest]))).toBe(false)
  })

  it('takes a high S of an Ed25519 half only as a form fault, with the one text', async () => {
    const text = withBody(hybrid, (body, rest) => [cat(body.subarray(0, 2420), withS(body.subarray(2420), L)), rest])
    expect(await check(hybrid, text)).toEqual(ONE)
  })

  it('needs P-256 integers that are minimal and positive, 1 <= r <= n - 1 and 1 <= s <= (n - 1) / 2', () => {
    const { r, s } = p256Parts()
    expect(signatureForm(p256(r, s))).toBe(true)
    // The edges of r and s.
    expect(signatureForm(p256(mpint(1n), s))).toBe(true)
    expect(signatureForm(p256(mpint(N - 1n), s))).toBe(true)
    expect(signatureForm(p256(mpint(N), s))).toBe(false)
    expect(signatureForm(p256(r, mpint(1n)))).toBe(true)
    expect(signatureForm(p256(r, mpint(HALF)))).toBe(true)
    expect(signatureForm(p256(r, mpint(HALF + 1n)))).toBe(false)
    expect(signatureForm(p256(new Uint8Array(0), s))).toBe(false)
    expect(signatureForm(p256(r, new Uint8Array(0)))).toBe(false)
    expect(signatureForm(p256(r, Uint8Array.of(0)))).toBe(false)
    // A zero byte only before a byte with its top bit set; no first byte with its top bit set.
    expect(signatureForm(p256(mpint(0x80n), s))).toBe(true)
    expect(signatureForm(p256(Uint8Array.of(0, 0x7f), s))).toBe(false)
    expect(signatureForm(p256(Uint8Array.of(0x80), s))).toBe(false)
    expect(signatureForm(p256(r, Uint8Array.of(0, 0x01)))).toBe(false)
    expect(signatureForm(p256(r, Uint8Array.of(0x81)))).toBe(false)
    // No byte after the two integers.
    expect(
      signatureForm(
        withBody(vector('sk-p256: touch and PIN'), (_, rest) => [cat(str(r), str(s), Uint8Array.of(0)), rest]),
      ),
    ).toBe(false)
  })

  it('gives the integer rule to the software P-256 type too, and does not look at another type', async () => {
    const { r, s } = p256Parts()
    const blob = signatureBlob(ed.signature)!
    const [key, namespace, reserved, hash] = fields(blob, 10) as Uint8Array[]
    const withType = (type: string, body: Uint8Array) =>
      armorSignature(
        cat(blob.subarray(0, 10), str(key!), str(namespace!), str(reserved!), str(hash!), str(cat(str(type), body))),
      )
    const software = (sValue: Uint8Array) => withType('ecdsa-sha2-nistp256', str(cat(str(r), str(sValue))))
    expect(signatureForm(software(s))).toBe(true)
    expect(signatureForm(software(mpint(N - toBig(s))))).toBe(false)
    expect(signatureForm(software(cat(Uint8Array.of(0), s)))).toBe(false)
    // Another type: its bytes are not looked at. The reader refuses it later with its own text.
    const other = withType('ssh-rsa', Uint8Array.of(1, 2, 3))
    expect(signatureForm(other)).toBe(true)
    expect(await check(ed, other)).toEqual({
      status: 'invalid',
      reason: 'The signature and the key have different types.',
    })
  })
})

describe('the fresh signature of this computer', () => {
  const ed = vector('ed25519: good')
  const p = vector('sk-p256: touch and PIN')

  it('takes LF or CR LF, lines of any length and a missing final line end, and gives the one text', () => {
    const body = btoa(String.fromCharCode(...signatureBlob(ed.signature)!))
    const mixed = `-----BEGIN SSH SIGNATURE-----\r\n${body.slice(0, 10)}\n${body.slice(10)}\r\n-----END SSH SIGNATURE-----`
    expect(canonicalSignature(mixed)).toBe(ed.signature)
    expect(canonicalSignature(ed.signature)).toBe(ed.signature)
    expect(canonicalSignature(ed.signature.replaceAll('\n', '\r\n').slice(0, -2))).toBe(ed.signature)
  })

  it('refuses anything else around or inside the armor, and base64 that is not strict', () => {
    const body = btoa(String.fromCharCode(...signatureBlob(ed.signature)!))
    const begin = '-----BEGIN SSH SIGNATURE-----\n'
    const end = '\n-----END SSH SIGNATURE-----\n'
    for (const other of [
      ed.signature.replaceAll('\n', '\r'),
      ed.signature + '\n',
      ed.signature.replace(`\n${body.slice(70, 140)}\n`, `\n${body.slice(70, 140)}\n\n`),
      ed.signature.replace(`\n${body.slice(70, 140)}\n`, `\n${body.slice(70, 140)} \n`),
      ed.signature.replace(`\n${body.slice(70, 140)}\n`, `\n\t${body.slice(70, 140)}\n`),
      '﻿' + ed.signature,
      begin + body.replace(/=+$/, '') + end,
      begin + body.replaceAll('+', '-').replaceAll('/', '_') + end,
      begin + body.slice(0, 4) + '=' + body.slice(5) + end,
      '',
      undefined as unknown as string,
    ])
      expect(() => canonicalSignature(other)).toThrow(SIGNER_FORM_TEXT)
  })

  it('writes P-256 integers again as minimal positive integers with a low s', () => {
    const { r, s } = p256Parts()
    expect(canonicalSignature(p256(r, mpint(N - toBig(s))))).toBe(p.signature)
    expect(canonicalSignature(p256(cat(Uint8Array.of(0, 0), r), cat(Uint8Array.of(0), s)))).toBe(p.signature)
    expect(canonicalSignature(p256(cat(Uint8Array.of(0), r), mpint(N - toBig(s))).replaceAll('\n', '\r\n'))).toBe(
      p.signature,
    )
  })

  it('refuses a negative integer and a result that is not in the one form', () => {
    const { r, s } = p256Parts()
    // r and s of the vector have a sign byte; without it the integer is negative.
    expect(r[0]).toBe(0)
    expect(s[0]).toBe(0)
    expect(() => canonicalSignature(p256(r.subarray(1), s))).toThrow(SIGNER_FORM_TEXT)
    expect(() => canonicalSignature(p256(r, s.subarray(1)))).toThrow(SIGNER_FORM_TEXT)
    expect(() => canonicalSignature(p256(new Uint8Array(0), s))).toThrow(SIGNER_FORM_TEXT)
    expect(() => canonicalSignature(p256(mpint(N), s))).toThrow(SIGNER_FORM_TEXT)
    expect(() => canonicalSignature(withBody(ed, (body, rest) => [withS(body, L), rest]))).toThrow(SIGNER_FORM_TEXT)
    const blob = signatureBlob(ed.signature)!
    expect(() => canonicalSignature(armorSignature(cat(blob, Uint8Array.of(0))))).toThrow(SIGNER_FORM_TEXT)
  })
})

describe('the reader checks the form first', () => {
  const ed = vector('ed25519: good')
  const REMOVED = [
    'There is no signature block.',
    'The signature is not base64.',
    'The block is not an SSH signature.',
    'The signature has a version that is not known.',
    'A number of the signature is too large.',
    'The hybrid signature has the wrong size.',
    'The signature is cut short.',
    'The signature has bytes after its end.',
  ]

  it('gives the one text before each other check, also before another key and another purpose', async () => {
    const other = vector('sk-ed25519: touch and PIN')
    const bad = ed.signature.replaceAll('\n', '\r\n')
    expect(
      await verifySignature(bad, bytes(ed.message), { ...policy(ed), key: readPublicKey(other.publicKey).blob }),
    ).toEqual(ONE)
    expect(await verifySignature(bad, bytes(ed.message), { ...policy(ed), namespace: 'git' })).toEqual(ONE)
    expect(await verifySignature(ed.signature, bytes(ed.message), { ...policy(ed), namespace: 'git' })).toEqual({
      status: 'invalid',
      reason: 'The signature is for another purpose.',
    })
  })

  it('never gives a text that the one text replaced', async () => {
    const blob = signatureBlob(ed.signature)!
    const texts = [
      '',
      'hello',
      '-----BEGIN SSH SIGNATURE-----\n!!!\n-----END SSH SIGNATURE-----\n',
      armorSignature(Uint8Array.of(1, 2, 3)),
      armorSignature(blob.subarray(0, 20)),
      armorSignature(cat(blob, Uint8Array.of(0))),
      ...forms.refused.map((c) => c.signature),
    ]
    for (const text of texts) {
      const result = await check(ed, text)
      expect(result).toEqual(ONE)
      expect(REMOVED).not.toContain((result as { reason: string }).reason)
    }
  })

  it('takes a text in the one form to the checks of today', async () => {
    expect(await check(ed)).toEqual({ status: 'valid', type: 'ssh-ed25519' })
  })
})

describe('records that hold signature texts', () => {
  const ed = vector('ed25519: good')
  const person = 'keylog1:' + 'a'.repeat(64)
  const chain = 'policy1:' + 'b'.repeat(64)
  const key = keyLine(ed.publicKey)
  const change = (signature: string) =>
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

  it('decodes a change of owners only when each join is in the one form', () => {
    expect(decodeRotation(change(ed.signature)).joins[0]!.signature).toBe(ed.signature)
    for (const c of forms.refused.filter((x) => x.from === 'ed25519: good'))
      expect(() => decodeRotation(change(c.signature)), c.name).toThrow(
        'The record does not have the fields of a change of owners.',
      )
  })

  it('reads a checkpoint item only when its signature is in the one form', async () => {
    const FORM = 'A signature of the checkpoint does not have the fields person, keylog, key and signature.'
    const item = (signature: string): CheckpointSignature => ({ person, keylog: person, key, signature })
    const options = { logs: new Map(), author: person }
    const good = await verifyCheckpoint(new Uint8Array(8), [item(ed.signature)], options)
    expect(good).not.toMatchObject({ reason: FORM })
    for (const c of forms.refused.filter((x) => x.from === 'ed25519: good'))
      expect(await verifyCheckpoint(new Uint8Array(8), [item(c.signature)], options), c.name).toMatchObject({
        status: 'invalid',
        reason: FORM,
      })
  })
})

describe('a key line', () => {
  it('gives its own text when its base64 does not decode', () => {
    expect(() => readPublicKey('ssh-ed25519 !!!!')).toThrow('The key is not base64.')
    expect(() => readPublicKey('ssh-ed25519 AAAA-_')).toThrow('The key is not base64.')
    expect(() => readPublicKey('ssh-ed25519 AAAAA')).toThrow('The key is not base64.')
  })
})
