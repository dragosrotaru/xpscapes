/**
 * Writes the test vectors for [[../../../packages/protocol/src/modules/identity/_domain/sshsig.ts]] to
 * packages/protocol/test-vectors/sshsig-v1.json.
 * Run from the root: node apps/player/tools/sshsig-vectors.ts, then format the file with oxfmt.
 * With `--measure` it also runs `ssh-keygen -Y verify` on each refused text and prints what the program said: the
 * values of the table `MEASURED` below.
 *
 * `ssh-keygen` made the plain and the hybrid signatures. A new run keeps them from the file, so two runs give the
 * same bytes; with no file, `ssh-keygen` makes them again. A hardware key cannot run here, so a software key makes
 * the bytes that a FIDO2 key gives to OpenSSH, and `ssh-keygen -Y verify` checks each one. The software keys come
 * from a fixed seed, and the P-256 signer takes its nonce from the key and the signed bytes, so each run makes the
 * same keys and signatures. Each signature goes through `armorSignature`, and each hardware signature through
 * `canonicalSignature`, so each has the one form and each P-256 signature has a low s
 * (docs/packages/protocol/policy-change.md). The file records the OpenSSH that checked it.
 *
 * The part `forms` holds texts that are made from the valid vectors: each other spelling that a reader refuses with
 * one text, each text that `canonicalSignature` turns into the one form, each text that it refuses, and each text
 * in the one form that a reader refuses after the form.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createECDH, createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  armorSignature,
  canonicalSignature,
  readPublicKey,
  signatureBlob,
  signatureForm,
  SIGNATURE_FORM_TEXT,
  XPSCAPES_APPLICATION,
} from '@xpscapes/protocol/sshsig'

const NAMESPACE = 'xpscapes-test@1'
/** The seed of each software key. These keys sign test vectors only. */
const SEED = 'xpscapes sshsig-v1 test keys'
const measure = process.argv.includes('--measure')
/** The OpenSSH that checked the vectors and gave the answers of the table `MEASURED`. */
const CHECKED_WITH = 'OpenSSH_10.6p2, OpenSSL 4.1.1 1 Dec 2026'
const out = join(import.meta.dirname, '..', '..', '..', 'packages', 'protocol', 'test-vectors', 'sshsig-v1.json')
const work = mkdtempSync(join(tmpdir(), 'sshsig-vectors-'))
const u32 = (n: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n)
  return b
}
const str = (b: Uint8Array | string) => Buffer.concat([u32(Buffer.byteLength(b)), Buffer.from(b)])
const sha = (alg: string, b: Uint8Array | string) => createHash(alg).update(b).digest()
const big = (b: Uint8Array) => (b.length ? BigInt('0x' + Buffer.from(b).toString('hex')) : 0n)
const bytes32 = (n: bigint) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex')
/** A positive number as a minimal SSH integer. */
const mpint = (n: bigint) => {
  let hex = n.toString(16)
  if (hex.length % 2) hex = '0' + hex
  const body = Buffer.from(hex, 'hex')
  return body[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), body]) : body
}
const sshsig = (key: Buffer, signature: Buffer, namespace = NAMESPACE) =>
  Buffer.concat([Buffer.from('SSHSIG'), u32(1), str(key), str(namespace), str(''), str('sha512'), str(signature)])
const data = (message: Buffer, namespace = NAMESPACE) =>
  Buffer.concat([Buffer.from('SSHSIG'), str(namespace), str(''), str('sha512'), str(sha('sha512', message))])

// P-256 with numbers, so that a fixed seed gives a fixed signature. Only for test keys: it is not constant time.
const P = 2n ** 256n - 2n ** 224n + 2n ** 192n + 2n ** 96n - 1n
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n
type Point = readonly [bigint, bigint] | null
const G: Point = [
  0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n,
  0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n,
]
const mod = (a: bigint, m: bigint) => ((a % m) + m) % m
function inverse(a: bigint, m: bigint): bigint {
  let [r0, r1, t0, t1] = [mod(a, m), m, 1n, 0n]
  while (r1 !== 0n) {
    const q = r0 / r1
    ;[r0, r1, t0, t1] = [r1, r0 - q * r1, t1, t0 - q * t1]
  }
  return mod(t0, m)
}
function plus(a: Point, b: Point): Point {
  if (a === null) return b
  if (b === null) return a
  if (a[0] === b[0] && mod(a[1] + b[1], P) === 0n) return null
  const slope =
    a[0] === b[0] && a[1] === b[1]
      ? mod((3n * a[0] * a[0] - 3n) * inverse(2n * a[1], P), P)
      : mod((b[1] - a[1]) * inverse(b[0] - a[0], P), P)
  const x = mod(slope * slope - a[0] - b[0], P)
  return [x, mod(slope * (a[0] - x) - a[1], P)]
}
function times(k: bigint, point: Point): Point {
  let result: Point = null
  for (let bit = BigInt(k.toString(2).length - 1); bit >= 0n; bit--) {
    result = plus(result, result)
    if ((k >> bit) & 1n) result = plus(result, point)
  }
  return result
}
/** A P-256 signature of SHA-256(`signed`). The nonce comes from the key, the hash and `attempt`. */
function p256Sign(d: bigint, signed: Buffer, attempt: number): [bigint, bigint] {
  const e = big(sha('sha256', signed))
  for (let extra = 0; ; extra++) {
    const k = mod(big(sha('sha512', Buffer.concat([bytes32(d), bytes32(e), u32(attempt), u32(extra)]))), N - 1n) + 1n
    const r = mod(times(k, G)![0], N)
    const s = mod(inverse(k, N) * (e + r * d), N)
    if (r !== 0n && s !== 0n) return [r, s]
  }
}

type Vector = {
  name: string
  publicKey: string
  namespace: string
  message: string
  signature: string
  /** What `ssh-keygen -Y verify` said: true for "Good". */
  openssh: boolean
  flags?: number
  counter?: number
}
const vectors: Vector[] = []
const message = Buffer.from('(release 1 :scape "aurora" :manifest "sha256:00")\n')

function openssh(publicKey: string, signature: string, signed: Buffer, namespace = NAMESPACE): boolean {
  writeFileSync(join(work, 'allowed'), `person@example ${publicKey.split(' ').slice(0, 2).join(' ')}\n`)
  writeFileSync(join(work, 'm.sig'), signature)
  const run = spawnSync(
    'ssh-keygen',
    ['-Y', 'verify', '-f', join(work, 'allowed'), '-I', 'person@example', '-n', namespace, '-s', join(work, 'm.sig')],
    { input: signed },
  )
  return run.status === 0
}

function addVector(name: string, publicKey: string, signature: string, extra: Partial<Vector> = {}) {
  if (!signatureForm(signature)) throw new Error(`The vector ${name} is not in the one form.`)
  vectors.push({
    name,
    publicKey,
    namespace: NAMESPACE,
    message: message.toString('base64'),
    signature,
    openssh: openssh(publicKey, signature, message),
    ...extra,
  })
}

// The signatures of ssh-keygen itself: kept from the file, else made again.
const before: Vector[] = existsSync(out) ? (JSON.parse(readFileSync(out, 'utf8')) as { vectors: Vector[] }).vectors : []
for (const [type, file] of [
  ['ed25519', 'ed'],
  ['mldsa44-ed25519', 'pq'],
] as const) {
  const name = `${type}: good`
  const kept = before.find((v) => v.name === name && signatureForm(v.signature))
  if (kept) {
    addVector(name, kept.publicKey, kept.signature)
    continue
  }
  if (spawnSync('ssh-keygen', ['-q', '-t', type, '-N', '', '-C', 'test', '-f', join(work, file)]).status !== 0) continue
  writeFileSync(join(work, 'message'), message)
  execFileSync('ssh-keygen', ['-q', '-Y', 'sign', '-f', join(work, file), '-n', NAMESPACE, join(work, 'message')])
  const publicKey = readFileSync(join(work, file + '.pub'), 'utf8').trim()
  addVector(name, publicKey, readFileSync(join(work, 'message.sig'), 'utf8'))
  rmSync(join(work, 'message.sig'))
}

/** 32 bytes of the seed for the key `label`. */
const seedOf = (label: string) => sha('sha256', `${SEED} ${label}`)

// Hardware keys, made in software. Each signs the 69 bytes that a FIDO2 key signs.
function hardware(kind: 'ed' | 'p256', label: string, application = XPSCAPES_APPLICATION) {
  const type = kind === 'ed' ? 'sk-ssh-ed25519@openssh.com' : 'sk-ecdsa-sha2-nistp256@openssh.com'
  const seed = seedOf(label)
  let blob: Buffer
  let signInner: (pre: Buffer, attempt: number) => Buffer
  if (kind === 'ed') {
    const key = createPrivateKey({
      key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
      format: 'der',
      type: 'pkcs8',
    })
    const raw = Buffer.from(createPublicKey(key).export({ format: 'jwk' }).x!, 'base64url')
    blob = Buffer.concat([str(type), str(raw), str(application)])
    signInner = (pre) => str(sign(null, pre, key))
  } else {
    const d = mod(big(seed), N - 1n) + 1n
    const [x, y] = times(d, G)!
    const point = Buffer.concat([Buffer.from([4]), bytes32(x), bytes32(y)])
    const ecdh = createECDH('prime256v1')
    ecdh.setPrivateKey(bytes32(d))
    if (!ecdh.getPublicKey().equals(point)) throw new Error('The P-256 numbers of the tool are wrong.')
    const publicKey = createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x: bytes32(x).toString('base64url'), y: bytes32(y).toString('base64url') },
      format: 'jwk',
    })
    blob = Buffer.concat([str(type), str('nistp256'), str(point), str(application)])
    signInner = (pre, attempt) => {
      const [r, s] = p256Sign(d, pre, attempt)
      if (
        !verify('sha256', pre, { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.concat([bytes32(r), bytes32(s)]))
      )
        throw new Error('The P-256 signer of the tool is wrong.')
      return str(Buffer.concat([str(mpint(r)), str(mpint(s))]))
    }
  }
  const signWith = (flags: number, counter: number, attempt = 0) => {
    const pre = Buffer.concat([
      sha('sha256', Buffer.from(application)),
      Buffer.from([flags]),
      u32(counter),
      sha('sha256', data(message)),
    ])
    const field = Buffer.concat([str(type), signInner(pre, attempt), Buffer.from([flags]), u32(counter)])
    return canonicalSignature(armorSignature(sshsig(blob, field)))
  }
  return { publicKey: `${type} ${blob.toString('base64')} test`, signWith }
}

/** The five fields of a blob after its magic and version: key, namespace, reserved, hash name, signature. */
function fieldsOf(b: Buffer) {
  const fields: Buffer[] = []
  for (let at = 10; at < b.length;) {
    const n = b.readUInt32BE(at)
    fields.push(b.subarray(at + 4, at + 4 + n))
    at += 4 + n
  }
  return fields as [Buffer, Buffer, Buffer, Buffer, Buffer]
}

/** The fields of a blob, to make the other spellings. `rebuild` writes the blob again with a new signature body. */
function blobParts(blob: Uint8Array) {
  const b = Buffer.from(blob)
  const [key, namespace, reserved, hash, signature] = fieldsOf(b)
  const typeLength = signature.readUInt32BE(0)
  const type = signature.subarray(4, 4 + typeLength)
  const innerLength = signature.readUInt32BE(4 + typeLength)
  const inner = signature.subarray(8 + typeLength, 8 + typeLength + innerLength)
  const rest = signature.subarray(8 + typeLength + innerLength)
  const rebuild = (newInner: Buffer, extra = Buffer.alloc(0)) =>
    Buffer.concat([
      b.subarray(0, 10),
      str(key),
      str(namespace),
      str(reserved),
      str(hash),
      str(Buffer.concat([str(type), str(newInner), rest, extra])),
    ])
  return { b, type: type.toString(), inner, rebuild }
}
function p256Parts(blob: Uint8Array) {
  const { inner } = blobParts(blob)
  const r = inner.subarray(4, 4 + inner.readUInt32BE(0))
  const s = inner.subarray(8 + r.length)
  return { r, s }
}

for (const kind of ['ed', 'p256'] as const) {
  const label = kind === 'ed' ? 'sk-ed25519' : 'sk-p256'
  const key = hardware(kind, label)
  for (const [flags, what] of [
    [0x05, 'touch and PIN'],
    [0x01, 'touch only'],
    [0x00, 'no touch'],
  ] as const) {
    let signature = key.signWith(flags, 7)
    // The P-256 vector that the forms start from has a sign byte before r and before s, so that the cases "without
    // its sign byte" exist: the first attempt of the nonce that gives both.
    const signBytes = () => {
      const { r, s } = p256Parts(signatureBlob(signature)!)
      return r[0] === 0 && s[0] === 0
    }
    if (kind === 'p256' && flags === 0x05)
      for (let attempt = 1; !signBytes(); attempt++) signature = key.signWith(flags, 7, attempt)
    addVector(`${label}: ${what}`, key.publicKey, signature, { flags, counter: 7 })
  }
  const other = hardware(kind, label + ' elsewhere', 'ssh:elsewhere')
  addVector(`${label}: another application`, other.publicKey, other.signWith(0x05, 1), { flags: 0x05, counter: 1 })
}

const BEGIN = '-----BEGIN SSH SIGNATURE-----'
const END = '-----END SSH SIGNATURE-----'
const wrap = (body: string, size: number) =>
  `${BEGIN}\n${body.match(new RegExp(`.{1,${size}}`, 'g'))!.join('\n')}\n${END}\n`
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const base64Of = (text: string) => Buffer.from(signatureBlob(text)!).toString('base64')

type Refused = { name: string; from: string; signature: string; openssh: 'good' | 'refused' | 'not run' }
type Canonical = { name: string; from: string; input: string; output: string }
type NotCanonical = { name: string; input: string }
type Later = { name: string; from: string; signature: string; reason: string }
const refused: Refused[] = []
const canonical: Canonical[] = []
const notCanonical: NotCanonical[] = []
const later: Later[] = []

/**
 * What `ssh-keygen -Y verify` said for each refused text, by the name of the case: the same answer for each of the
 * four vectors. Measured with `--measure` and the version in `checkedWith`. A case that is not in the table gets
 * `not run`.
 */
const MEASURED: Record<string, 'good' | 'refused'> = {
  'CR LF': 'good',
  'one long line': 'good',
  'lines of 76': 'good',
  'no final LF': 'good',
  'two final LF': 'good',
  'an empty line in the middle': 'good',
  'a space at a line end': 'good',
  'a tab': 'good',
  'text after the end': 'good',
  'a second block': 'good',
  'n - s (a high s)': 'good',
  'r with one more zero byte': 'good',
  's with one more zero byte': 'good',
  CR: 'refused',
  'U+FEFF first': 'refused',
  'U+0085 inside': 'refused',
  'text before BEGIN': 'refused',
  'no padding': 'refused',
  'padding bits not zero': 'refused',
  'the URL alphabet': 'refused',
  'a wrong marker': 'refused',
  'a byte after the blob': 'refused',
  'a wrong magic': 'refused',
  'version 2': 'refused',
  'a byte after the signature field': 'refused',
  'S + L': 'refused',
  'a signature of 63 bytes': 'refused',
  'a signature of 65 bytes': 'refused',
  'a body one byte short': 'refused',
  'a body one byte long': 'refused',
  'r without its sign byte': 'refused',
  's without its sign byte': 'refused',
  'r = 0': 'refused',
  's = 0': 'refused',
  'r = n': 'refused',
}

const FROM = ['ed25519: good', 'mldsa44-ed25519: good', 'sk-ed25519: touch and PIN', 'sk-p256: touch and PIN']
const measured: Record<string, 'good' | 'refused'> = {}
const ED25519_L = 2n ** 252n + 27742317777372353535851937790883648493n
/** An Ed25519 signature with S + L in place of S: the same check in a reader with no S < L rule. */
const plusL = (signature: Buffer) =>
  Buffer.concat([signature.subarray(0, 32), bytes32(big(signature.subarray(32).toReversed()) + ED25519_L).toReversed()])

for (const from of FROM) {
  const v = vectors.find((x) => x.name === from)
  if (!v) throw new Error(`The vector ${from} is missing.`)
  const text = v.signature
  const blob = signatureBlob(text)!
  const body = base64Of(text)
  const { b, type, inner, rebuild } = blobParts(blob)
  const cases: [string, string][] = []
  const push = (name: string, signature: string) => cases.push([name, signature])
  const lines = body.match(/.{1,70}/g)!

  push('CR LF', text.replaceAll('\n', '\r\n'))
  push('CR', text.replaceAll('\n', '\r'))
  push('one long line', wrap(body, body.length))
  push('lines of 76', wrap(body, 76))
  push('no final LF', text.slice(0, -1))
  push('two final LF', text + '\n')
  push('an empty line in the middle', text.replace(`\n${lines[1]}\n`, `\n${lines[1]}\n\n`))
  push('a space at a line end', text.replace(`\n${lines[0]}\n`, `\n${lines[0]} \n`))
  push('a tab', text.replace(`\n${lines[1]}\n`, `\n\t${lines[1]}\n`))
  push('U+FEFF first', '﻿' + text)
  push('U+0085 inside', text.replace(lines[0]!, lines[0]!.slice(0, 35) + '\u0085' + lines[0]!.slice(35)))
  push('text before BEGIN', 'The signature:\n' + text)
  push('text after the end', text + 'Thank you.\n')
  push('a second block', text + text)
  if (body.endsWith('=')) {
    const unpadded = body.replace(/=+$/, '')
    push('no padding', wrap(unpadded, 70))
    // The last character before the padding holds unused bits; its lowest bit is one of them.
    const last = ALPHABET.indexOf(unpadded.at(-1)!)
    push('padding bits not zero', wrap(unpadded.slice(0, -1) + ALPHABET[last + 1] + body.slice(unpadded.length), 70))
  }
  if (/[+/]/.test(body)) push('the URL alphabet', wrap(body.replaceAll('+', '-').replaceAll('/', '_'), 70))
  push('a wrong marker', text.replace(BEGIN, '-----BEGIN OPENSSH SIGNATURE-----'))
  push('a byte after the blob', armorSignature(Buffer.concat([b, Buffer.from([0])])))
  const magic = Buffer.from(b)
  magic[5] = 'H'.charCodeAt(0)
  push('a wrong magic', armorSignature(magic))
  const version = Buffer.from(b)
  version[9] = 2
  push('version 2', armorSignature(version))
  push('a byte after the signature field', armorSignature(rebuild(inner, Buffer.from([0]))))

  if (type === 'ssh-ed25519' || type === 'sk-ssh-ed25519@openssh.com') {
    push('S + L', armorSignature(rebuild(plusL(inner))))
    push('a signature of 63 bytes', armorSignature(rebuild(inner.subarray(0, 63))))
    push('a signature of 65 bytes', armorSignature(rebuild(Buffer.concat([inner, Buffer.from([0])]))))
  }
  if (type === 'ssh-mldsa44-ed25519') {
    // The Ed25519 half is the last 64 bytes of the body.
    const ml = inner.subarray(0, 2420)
    const ed = inner.subarray(2420)
    push('S + L', armorSignature(rebuild(Buffer.concat([ml, plusL(ed)]))))
    push('a signature of 63 bytes', armorSignature(rebuild(Buffer.concat([ml, ed.subarray(1)]))))
    push('a signature of 65 bytes', armorSignature(rebuild(Buffer.concat([ml, Buffer.from([0]), ed]))))
    push('a body one byte short', armorSignature(rebuild(inner.subarray(0, inner.length - 1))))
    push('a body one byte long', armorSignature(rebuild(Buffer.concat([inner, Buffer.from([0])]))))
  }
  if (type === 'sk-ecdsa-sha2-nistp256@openssh.com') {
    const { r, s } = p256Parts(blob)
    const integers = (rr: Buffer, ss: Buffer) => armorSignature(rebuild(Buffer.concat([str(rr), str(ss)])))
    const zero = Buffer.from([0])
    push('n - s (a high s)', integers(r, mpint(N - big(s))))
    push('r with one more zero byte', integers(Buffer.concat([zero, r]), s))
    push('s with one more zero byte', integers(r, Buffer.concat([zero, s])))
    push('r without its sign byte', integers(r.subarray(1), s))
    push('s without its sign byte', integers(r, s.subarray(1)))
    // Zero as a minimal SSH integer is the empty string.
    push('r = 0', integers(Buffer.alloc(0), s))
    push('s = 0', integers(r, Buffer.alloc(0)))
    push('r = n', integers(mpint(N), s))

    canonical.push({ name: 'a high s', from, input: integers(r, mpint(N - big(s))), output: text })
    canonical.push({ name: 'an extra zero byte', from, input: integers(Buffer.concat([zero, r]), s), output: text })
    notCanonical.push({ name: 'a negative integer', input: integers(r, s.subarray(1)) })
    // With s at n or above, n - s is no positive integer: the function refuses and does not guess.
    notCanonical.push({ name: 'a P-256 s at or above n', input: integers(r, mpint(N + big(s))) })
  }
  for (const [name, signature] of cases) {
    if (signatureForm(signature)) throw new Error(`The case ${from} / ${name} is in the one form.`)
    if (measure) {
      const said = openssh(v.publicKey, signature, message) ? 'good' : 'refused'
      if ((measured[name] ?? said) !== said) throw new Error(`OpenSSH gave two answers for the case ${name}.`)
      measured[name] = said
    }
    refused.push({ name, from, signature, openssh: MEASURED[name] ?? 'not run' })
  }
  canonical.push(
    { name: 'CR LF', from, input: text.replaceAll('\n', '\r\n'), output: text },
    { name: 'one long line', from, input: wrap(body, body.length), output: text },
    { name: 'no final LF', from, input: text.slice(0, -1), output: text },
  )

  // Texts in the one form with one field of the blob changed and no new signature. The reader refuses each one
  // after the form and before the match, with the text of the comparison of that field.
  const [key, namespace, reserved, hash, field] = fieldsOf(b)
  const blobWith = (change: { namespace?: Buffer; reserved?: Buffer; hash?: Buffer; field?: Buffer }) =>
    armorSignature(
      Buffer.concat([
        b.subarray(0, 10),
        str(key),
        str(change.namespace ?? namespace),
        str(change.reserved ?? reserved),
        str(change.hash ?? hash),
        str(change.field ?? field),
      ]),
    )
  const typeName = (name: Buffer) => Buffer.concat([str(name), field.subarray(4 + field.readUInt32BE(0))])
  const notUtf8 = Buffer.from([0xff, 0xfe])
  // The name of another allowed type, with a body in the form of that type.
  const ed64 = type === 'ssh-ed25519' ? inner : type === 'ssh-mldsa44-ed25519' ? inner.subarray(2420) : undefined
  const otherType =
    type === 'sk-ssh-ed25519@openssh.com'
      ? Buffer.concat([str('ssh-ed25519'), str(inner)])
      : ed64
        ? Buffer.concat([str('sk-ssh-ed25519@openssh.com'), str(ed64), Buffer.from([0x05]), u32(7)])
        : Buffer.concat([str('ssh-ed25519'), str(Buffer.alloc(64))])
  const PURPOSE = 'The signature is for another purpose.'
  const HASH = 'The signature uses a hash that is not allowed.'
  const TYPES = 'The signature and the key have different types.'
  const laterCases: [string, string, string][] = [
    ['a namespace that is not UTF-8', blobWith({ namespace: notUtf8 }), PURPOSE],
    ['another namespace', blobWith({ namespace: Buffer.from('git') }), PURPOSE],
    ['an empty namespace', blobWith({ namespace: Buffer.alloc(0) }), PURPOSE],
    [
      'a reserved field with one byte',
      blobWith({ reserved: Buffer.from([0]) }),
      'The signature has data in a reserved field.',
    ],
    ['the hash name sha256', blobWith({ hash: Buffer.from('sha256') }), HASH],
    ['a hash name that is not UTF-8', blobWith({ hash: notUtf8 }), HASH],
    ['a type name that is not UTF-8', blobWith({ field: typeName(notUtf8) }), TYPES],
    ['the name of another allowed type', blobWith({ field: otherType }), TYPES],
    [
      'the old hybrid name',
      blobWith({ field: typeName(Buffer.from('ssh-mldsa44-ed25519@openssh.com')) }),
      'The key type ssh-mldsa44-ed25519@openssh.com is not allowed. Make the key again with OpenSSH 10.6 or later.',
    ],
  ]
  for (const [name, signature, reason] of laterCases) {
    if (!signatureForm(signature)) throw new Error(`The later case ${from} / ${name} is not in the one form.`)
    later.push({ name, from, signature, reason })
  }
}
const plain = vectors.find((x) => x.name === 'ed25519: good')!.signature
notCanonical.push(
  { name: 'text before the block', input: 'The signature:\n' + plain },
  { name: 'text after the block', input: plain + 'Thank you.\n' },
  { name: 'a text that is no signature', input: 'hello\n' },
)
for (const c of canonical)
  if (canonicalSignature(c.input) !== c.output) throw new Error(`The canonical case ${c.from} / ${c.name} is wrong.`)
for (const c of notCanonical) {
  let threw = false
  try {
    canonicalSignature(c.input)
  } catch {
    threw = true
  }
  if (!threw) throw new Error(`The case ${c.name} has a canonical form.`)
}

const noPadding = FROM.filter((name) => !base64Of(vectors.find((x) => x.name === name)!.signature).endsWith('='))

type RefusedKey = { name: string; from: string; publicKey: string; reason: string }
const refusedKeys: RefusedKey[] = []
const NOT_BASE64 = 'The key is not base64.'
const WRONG_TYPE = 'The key does not have the type of its line.'
const keyPartsOf = (name: string) => {
  const v = vectors.find((x) => x.name === name)
  if (!v) throw new Error(`The vector ${name} is missing.`)
  return v.publicKey.split(' ') as [string, string]
}
for (const from of ['sk-ed25519: touch and PIN', 'sk-ed25519: another application', 'sk-p256: another application']) {
  const [type, encoded] = keyPartsOf(from)
  const body = encoded.replace(/=+$/, '')
  const pad = encoded.slice(body.length)
  if (!pad.length) throw new Error(`Expected padded base64 for ${from}.`)
  const last = ALPHABET.indexOf(body.at(-1)!)
  refusedKeys.push({ name: 'no padding', from, publicKey: `${type} ${body}`, reason: NOT_BASE64 })
  if (pad === '==') {
    refusedKeys.push({
      name: 'single equals on double-padded key',
      from,
      publicKey: `${type} ${body}=`,
      reason: NOT_BASE64,
    })
  }
  refusedKeys.push({
    name: 'padding bits not zero',
    from,
    publicKey: `${type} ${body.slice(0, -1) + ALPHABET[last + 1] + pad}`,
    reason: NOT_BASE64,
  })
}
{
  const [type, encoded] = keyPartsOf('ed25519: good')
  refusedKeys.push(
    { name: 'extra padding', from: 'ed25519: good', publicKey: `${type} ${encoded}=`, reason: NOT_BASE64 },
    { name: 'U+FEFF before base64', from: 'ed25519: good', publicKey: `${type} \uFEFF${encoded}`, reason: NOT_BASE64 },
    { name: 'U+FEFF before type', from: 'ed25519: good', publicKey: `\uFEFF${type} ${encoded}`, reason: WRONG_TYPE },
  )
}
{
  const [type, encoded] = keyPartsOf('sk-p256: touch and PIN')
  refusedKeys.push(
    {
      name: 'the URL alphabet',
      from: 'sk-p256: touch and PIN',
      publicKey: `${type} ${encoded.replaceAll('+', '-').replaceAll('/', '_')}`,
      reason: NOT_BASE64,
    },
    {
      name: 'U+FEFF after base64',
      from: 'sk-p256: touch and PIN',
      publicKey: `${type} ${encoded}\uFEFF`,
      reason: NOT_BASE64,
    },
  )
}
{
  const [type, encoded] = keyPartsOf('mldsa44-ed25519: good')
  refusedKeys.push(
    {
      name: 'truncated base64',
      from: 'mldsa44-ed25519: good',
      publicKey: `${type} ${encoded.slice(0, -1)}`,
      reason: NOT_BASE64,
    },
    {
      name: 'the URL alphabet',
      from: 'mldsa44-ed25519: good',
      publicKey: `${type} ${encoded.replaceAll('+', '-').replaceAll('/', '_')}`,
      reason: NOT_BASE64,
    },
  )
}
for (const c of refusedKeys) {
  let reason: string | undefined
  try {
    readPublicKey(c.publicKey)
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error)
  }
  if (reason !== c.reason) throw new Error(`The refused key ${c.from} / ${c.name} gave ${reason}, not ${c.reason}.`)
}
const about = [
  'Other spellings of the four valid vectors that "from" names, made from their bytes.',
  'For each case of "refused": signatureForm(signature) is false, and verifySignature of signature with the key,',
  'the namespace, the message and the policy of its "from" vector answers invalid with exactly "text".',
  'For each case of "canonical": canonicalSignature(input) equals output, output is signatureForm,',
  'and output verifies as its "from" vector does.',
  'For each case of "notCanonical": canonicalSignature(input) throws',
  '"The signer did not write an SSH signature in a known form."',
  'For each case of "later": signatureForm(signature) is true, and verifySignature of signature with the key,',
  'the namespace, the message and the policy of its "from" vector answers invalid with exactly "reason".',
  'Each later case changes one field of the blob and keeps the signature: the reader compares each name as bytes.',
  '"openssh" is what ssh-keygen -Y verify said for that text (information only; "not run" where it did not run).',
  noPadding.length
    ? `The base64 of ${noPadding.map((name) => `"${name}"`).join(' and ')} has no padding, so these vectors have no ` +
      'cases "no padding" and "padding bits not zero".'
    : '',
  'The P-256 vector has a sign byte before r and before s, so the cases without a sign byte exist.',
]
  .filter(Boolean)
  .join(' ')

// The file records the OpenSSH that checked its vectors and gave the table `MEASURED`: a constant, so the file has
// the same bytes on each computer. With another program here, the tool stops and says how to measure again.
const here = spawnSync('ssh', ['-V'], { encoding: 'utf8' })
const local = (here.stderr + here.stdout).trim()
if (local !== CHECKED_WITH) {
  rmSync(work, { recursive: true, force: true })
  if (measure) process.stdout.write(JSON.stringify(measured, null, 2) + '\n')
  throw new Error(
    `The checks of this file were made with ${CHECKED_WITH}. This computer has ${local}. ` +
      'Run with --measure, put its answers into the table MEASURED, change CHECKED_WITH, and run again.',
  )
}
writeFileSync(
  out,
  JSON.stringify(
    {
      version: 1,
      namespace: NAMESPACE,
      checkedWith: CHECKED_WITH,
      vectors,
      refusedKeys,
      forms: { about, text: SIGNATURE_FORM_TEXT, refused, canonical, notCanonical, later },
    },
    null,
    1,
  ) + '\n',
)
rmSync(work, { recursive: true, force: true })
if (measure) process.stdout.write(JSON.stringify(measured, null, 2) + '\n')
process.stdout.write(
  `${vectors.length} vectors, ${vectors.filter((v) => v.openssh).length} good by OpenSSH, ${refusedKeys.length} refused keys, ${refused.length} refused, ` +
    `${canonical.length} canonical, ${notCanonical.length} not canonical and ${later.length} later texts, written to ${out}\n`,
)
