/**
 * Keys for tests: software stand-ins that make the same SSHSIG bytes as `ssh-keygen` and as a FIDO2 key. Each
 * signature text is in the one form that `ssh-keygen -Y sign` writes (`armorSignature`).
 * Node only. The player never imports this file.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import {
  armorSignature,
  MLDSA44_ED25519,
  WEBAUTHN_SK_P256,
  XPS_MLDSA65_ED25519,
  XPS_SLHDSA_SHAKE_192S,
  XPSCAPES_APPLICATION,
} from './sshsig.ts'
import { compareUtf8 } from '../../canonical/_domain/canonical.ts'
import {
  commitment,
  encodeEntry,
  GUARDIAN_RECOVERY_NAMESPACE,
  KEYLOG_NAMESPACE,
  KEYLOG_VERSION,
  type Anchor,
  type AttestationItem,
  type Entry,
  type Guardians,
  type GuardianSigner,
  type Signed,
} from './keylog.ts'
import { decodeRecord, recordId } from '../../release/_domain/record.ts'

const u32 = (n: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n)
  return b
}
const str = (b: Buffer | string | Uint8Array) => Buffer.concat([u32(Buffer.from(b).length), Buffer.from(b)])
const sha = (alg: string, b: Buffer) => createHash(alg).update(b).digest()

export type TestKey = {
  /** The `.pub` line, with no comment. */
  publicKey: string
  sign: (message: Uint8Array, namespace: string, flags?: number, counter?: number) => string
}

/** The DER prefix of an Ed25519 private key in PKCS #8; the 32 bytes of the seed follow it. */
const ED25519_PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex')

/**
 * A plain Ed25519 key, or a hardware Ed25519 key with the application `ssh:xpscapes`. With a `seed` text the key
 * is fixed: its private seed is the SHA-256 of the text, so a vector tool gives the same bytes on each run (an
 * Ed25519 signature has no random part).
 */
export function testKey(kind: 'ed25519' | 'sk-ed25519' = 'ed25519', seed?: string): TestKey {
  const { publicKey, privateKey } = seed === undefined ? generateKeyPairSync('ed25519') : seeded(seed)
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url')
  const type = kind === 'ed25519' ? 'ssh-ed25519' : 'sk-ssh-ed25519@openssh.com'
  const blob =
    kind === 'ed25519'
      ? Buffer.concat([str(type), str(raw)])
      : Buffer.concat([str(type), str(raw), str(XPSCAPES_APPLICATION)])
  return {
    publicKey: type + ' ' + blob.toString('base64'),
    sign: (message, namespace, flags = 0x05, counter = 1) =>
      armor(blob, type, privateKey, message, namespace, kind, flags, counter),
  }
}

function seeded(seed: string): { publicKey: KeyObject; privateKey: KeyObject } {
  const d = createHash('sha256')
    .update('xpscapes test key ' + seed)
    .digest()
  const privateKey = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8, d]), format: 'der', type: 'pkcs8' })
  return { publicKey: createPublicKey(privateKey), privateKey }
}

function armor(
  blob: Buffer,
  type: string,
  key: KeyObject,
  message: Uint8Array,
  namespace: string,
  kind: string,
  flags: number,
  counter: number,
): string {
  const data = Buffer.concat([
    Buffer.from('SSHSIG'),
    str(namespace),
    str(''),
    str('sha512'),
    str(sha('sha512', Buffer.from(message))),
  ])
  const inner =
    kind === 'ed25519'
      ? str(sign(null, data, key))
      : Buffer.concat([
          str(
            sign(
              null,
              Buffer.concat([
                sha('sha256', Buffer.from(XPSCAPES_APPLICATION)),
                Buffer.from([flags]),
                u32(counter),
                sha('sha256', data),
              ]),
              key,
            ),
          ),
          Buffer.from([flags]),
          u32(counter),
        ])
  const signature = Buffer.concat([str(type), inner])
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
}

/** The first entry of a test `v: 2` key log, signed by each device. */
export async function inception(
  devices: { publicKey: string; sign: (message: Uint8Array, namespace: string) => string | Promise<string> }[],
  next: { publicKey: string; sign?: (message: Uint8Array, namespace: string) => string | Promise<string> }[],
  suites = ['ssh-ed25519'],
  options: {
    nextThreshold?: number
    nextRequiredSuites?: string[]
    attestations?: AttestationItem[]
    guardians?: Guardians
  } = {},
): Promise<Signed> {
  const sortedDevices = devices.map((d) => d.publicKey).toSorted(compareUtf8)
  const sortedNext = (await Promise.all(next.map((k) => commitment(k.publicKey)))).toSorted(compareUtf8)
  const sortedSuites = [...suites].toSorted(compareUtf8)
  const entry: Entry = {
    v: KEYLOG_VERSION,
    kind: 'inception',
    seq: 0,
    previous: null,
    devices: sortedDevices,
    next: sortedNext,
    retain: [],
    suites: sortedSuites,
    ...(options.guardians === undefined
      ? {}
      : {
          guardians: {
            threshold: options.guardians.threshold,
            members: options.guardians.members.toSorted(compareUtf8),
          },
        }),
    ...(options.nextThreshold === undefined ? {} : { nextThreshold: options.nextThreshold }),
    ...(options.nextRequiredSuites === undefined
      ? {}
      : { nextRequiredSuites: [...options.nextRequiredSuites].toSorted(compareUtf8) }),
    ...(options.attestations === undefined
      ? {}
      : { attestations: [...options.attestations].toSorted((a, b) => compareUtf8(a.key, b.key)) }),
  }
  const bytes = encodeEntry(entry)
  const signatures: string[] = []
  for (const d of devices) {
    signatures.push(await d.sign(bytes, KEYLOG_NAMESPACE))
  }
  return { bytes, signatures }
}

/**
 * A rotation of a test `v: 2` key log. Each revealed rotation key signs, then each device that the entry adds
 * to the devices of `before`. `signer` signs in place of the first rotation key; `added` replaces the list of
 * the added devices that sign.
 */
export async function rotation(
  before: Signed,
  seq: number,
  reveal: TestKey | TestKey[],
  devices: TestKey[],
  next: TestKey[],
  options: {
    retain?: string[]
    signer?: TestKey
    flags?: number
    suites?: string[]
    anchors?: Anchor[]
    added?: TestKey[]
    nextThreshold?: number
    nextRequiredSuites?: string[]
    attestations?: AttestationItem[]
    guardians?: Guardians
  } = {},
): Promise<Signed> {
  const held = (decodeRecord(before.bytes) as unknown as Entry).devices
  const revealKeys = Array.isArray(reveal) ? reveal : [reveal]
  const added = options.added ?? devices.filter((d) => !held.includes(d.publicKey))
  const sortedDevices = devices.map((d) => d.publicKey).toSorted(compareUtf8)
  const sortedNext = (await Promise.all(next.map((k) => commitment(k.publicKey)))).toSorted(compareUtf8)
  const sortedReveals = revealKeys.map((k) => k.publicKey).toSorted(compareUtf8)
  const sortedRetain = [...(options.retain ?? [])].toSorted(compareUtf8)
  const sortedSuites = [...(options.suites ?? ['ssh-ed25519'])].toSorted(compareUtf8)
  const sortedAnchors =
    options.anchors === undefined ? undefined : [...options.anchors].toSorted((a, b) => compareUtf8(a.id, b.id))
  const entry: Entry = {
    v: KEYLOG_VERSION,
    kind: 'rotation',
    seq,
    previous: await recordId('keylog1', before.bytes),
    devices: sortedDevices,
    next: sortedNext,
    retain: sortedRetain,
    suites: sortedSuites,
    reveals: sortedReveals,
    ...(options.guardians === undefined
      ? {}
      : {
          guardians: {
            threshold: options.guardians.threshold,
            members: options.guardians.members.toSorted(compareUtf8),
          },
        }),
    ...(options.nextThreshold === undefined ? {} : { nextThreshold: options.nextThreshold }),
    ...(options.nextRequiredSuites === undefined
      ? {}
      : { nextRequiredSuites: [...options.nextRequiredSuites].toSorted(compareUtf8) }),
    ...(options.attestations === undefined
      ? {}
      : { attestations: [...options.attestations].toSorted((a, b) => compareUtf8(a.key, b.key)) }),
    ...(sortedAnchors === undefined ? {} : { anchors: sortedAnchors }),
  }
  const bytes = encodeEntry(entry)
  return {
    bytes,
    signatures: [
      ...revealKeys.map((k, i) =>
        (i === 0 && options.signer ? options.signer : k).sign(bytes, KEYLOG_NAMESPACE, options.flags),
      ),
      ...added.map((d) => d.sign(bytes, KEYLOG_NAMESPACE)),
    ],
  }
}

/** A social guardian rotation entry for tests. */
export type TestGuardianSigner = {
  person: string
  keylog: string
  keys: Array<{ sign: (message: Uint8Array, namespace: string) => string | Promise<string> }>
}

export async function guardianRotation(
  before: Signed,
  seq: number,
  guardianSigners: TestGuardianSigner[],
  devices: { publicKey: string; sign: (message: Uint8Array, namespace: string) => string | Promise<string> }[],
  next: { publicKey: string; sign?: (message: Uint8Array, namespace: string) => string | Promise<string> }[],
  options: {
    retain?: string[]
    suites?: string[]
    anchors?: Anchor[]
    added?: { publicKey: string; sign: (message: Uint8Array, namespace: string) => string | Promise<string> }[]
    guardians?: Guardians
    nextThreshold?: number
    nextRequiredSuites?: string[]
    attestations?: AttestationItem[]
    guardianNamespace?: string
  } = {},
): Promise<Signed> {
  const held = (decodeRecord(before.bytes) as unknown as Entry).devices
  const added = options.added ?? devices.filter((d) => !held.includes(d.publicKey))
  const sortedDevices = devices.map((d) => d.publicKey).toSorted(compareUtf8)
  const sortedNext = (await Promise.all(next.map((k) => commitment(k.publicKey)))).toSorted(compareUtf8)
  const sortedSigners: GuardianSigner[] = guardianSigners
    .map((g) => ({ person: g.person, keylog: g.keylog }))
    .toSorted((a, b) => compareUtf8(a.person, b.person))
  const sortedRetain = [...(options.retain ?? [])].toSorted(compareUtf8)
  const sortedSuites = [...(options.suites ?? ['ssh-ed25519'])].toSorted(compareUtf8)
  const sortedAnchors =
    options.anchors === undefined ? undefined : [...options.anchors].toSorted((a, b) => compareUtf8(a.id, b.id))
  const entry: Entry = {
    v: KEYLOG_VERSION,
    kind: 'guardian-rotation',
    seq,
    previous: await recordId('keylog1', before.bytes),
    devices: sortedDevices,
    next: sortedNext,
    retain: sortedRetain,
    suites: sortedSuites,
    guardianSigners: sortedSigners,
    ...(options.guardians === undefined
      ? {}
      : {
          guardians: {
            threshold: options.guardians.threshold,
            members: options.guardians.members.toSorted(compareUtf8),
          },
        }),
    ...(options.nextThreshold === undefined ? {} : { nextThreshold: options.nextThreshold }),
    ...(options.nextRequiredSuites === undefined
      ? {}
      : { nextRequiredSuites: [...options.nextRequiredSuites].toSorted(compareUtf8) }),
    ...(options.attestations === undefined
      ? {}
      : { attestations: [...options.attestations].toSorted((a, b) => compareUtf8(a.key, b.key)) }),
    ...(sortedAnchors === undefined ? {} : { anchors: sortedAnchors }),
  }
  const bytes = encodeEntry(entry)
  const gNamespace = options.guardianNamespace ?? GUARDIAN_RECOVERY_NAMESPACE
  const guardianSigs: string[] = []
  for (const g of guardianSigners) {
    for (const k of g.keys) {
      guardianSigs.push(await k.sign(bytes, gNamespace))
    }
  }
  const addedSigs: string[] = []
  for (const d of added) {
    addedSigs.push(await d.sign(bytes, KEYLOG_NAMESPACE))
  }
  return {
    bytes,
    signatures: [...guardianSigs, ...addedSigs],
  }
}

/** The order of the P-256 curve. */
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n

/** A positive number as a minimal SSH integer: no needless zero byte, a zero byte before a top bit. */
function mpint(n: bigint): Buffer {
  let hexText = n.toString(16)
  if (hexText.length % 2) hexText = '0' + hexText
  const body = Buffer.from(hexText, 'hex')
  return body[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), body]) : body
}

/**
 * The body of a P-256 signature in its one form, from the 64 bytes r and s that WebCrypto and node:crypto give
 * (`ieee-p1363`): r and s as minimal positive SSH integers, and a low s (n - s for a high s), as
 * docs/packages/protocol/policy-change.md describes.
 */
export function p256Body(rs: Uint8Array): Buffer {
  const r = BigInt('0x' + Buffer.from(rs.subarray(0, 32)).toString('hex'))
  const s = BigInt('0x' + Buffer.from(rs.subarray(32, 64)).toString('hex'))
  return Buffer.concat([str(mpint(r)), str(mpint(s > (P256_N - 1n) / 2n ? P256_N - s : s))])
}

/** A signature text in the one form whose signature field has a type that no reader knows, with `size` bytes. */
const unknownSignature = (size: number) =>
  armorSignature(
    Buffer.concat([
      Buffer.from('SSHSIG'),
      u32(1),
      str('key'),
      str('test'),
      str(''),
      str('sha512'),
      str(Buffer.concat([str('unknown'), Buffer.alloc(size)])),
    ]),
  )

/**
 * The longest signature text in the one form with at most `atMost` characters, for tests of a limit. Its signature
 * field has a type that no reader knows, so it is no good signature. A text in the one form cannot have each length:
 * its base64 has a multiple of 4 characters, and each line of 70 has its LF.
 */
export function oneFormText(atMost: number): string {
  const text = unknownSignature
  // A first guess a little above the answer: about 71 characters of text for each 70 of base64, 4 for each 3 bytes.
  let size = Math.ceil((((atMost * 70) / 71) * 3) / 4)
  while (size > 0 && text(size).length > atMost) size--
  if (size === 0) throw new Error('No text in the one form is this short.')
  return text(size)
}

const HYBRID = MLDSA44_ED25519
const LABEL = 'COMPSIG-MLDSA44-Ed25519-SHA512'

/**
 * A hybrid ML-DSA-44 and Ed25519 key in the form of OpenSSH 10.6, made with WebCrypto. Nothing where this
 * WebCrypto has no ML-DSA.
 */
export async function hybridKey(): Promise<
  { publicKey: string; sign: (message: Uint8Array, namespace: string) => Promise<string> } | undefined
> {
  let ml: CryptoKeyPair
  try {
    ml = (await crypto.subtle.generateKey({ name: 'ML-DSA-44' } as unknown as AlgorithmIdentifier, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair
  } catch {
    return undefined
  }
  const mlPublic = Buffer.from(await crypto.subtle.exportKey('raw-public' as 'raw', ml.publicKey))
  const ed = generateKeyPairSync('ed25519')
  const edPublic = Buffer.from(ed.publicKey.export({ format: 'jwk' }).x!, 'base64url')
  const blob = Buffer.concat([str(HYBRID), str(Buffer.concat([mlPublic, edPublic]))])
  return {
    publicKey: HYBRID + ' ' + blob.toString('base64'),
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
        str(HYBRID),
        str(Buffer.concat([mlSignature, sign(null, signed, ed.privateKey)])),
      ])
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

const LABEL_65 = 'COMPSIG-MLDSA65-Ed25519-SHA512'
const SLHDSA_192S_SPKI_PREFIX = Buffer.from('3040300b060960864801650304031c033100', 'hex')

/**
 * A hybrid ML-DSA-65 and Ed25519 test key (`xps-mldsa65-ed25519`) made with WebCrypto + Node crypto.
 * Returns `undefined` if this runtime lacks WebCrypto `ML-DSA-65`.
 */
export async function hybrid65Key(): Promise<
  { publicKey: string; sign: (message: Uint8Array, namespace: string) => Promise<string> } | undefined
> {
  let ml: CryptoKeyPair
  try {
    ml = (await crypto.subtle.generateKey({ name: 'ML-DSA-65' } as unknown as AlgorithmIdentifier, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair
  } catch {
    return undefined
  }
  const mlPublic = Buffer.from(await crypto.subtle.exportKey('raw-public' as 'raw', ml.publicKey))
  const ed = generateKeyPairSync('ed25519')
  const edPublic = Buffer.from(ed.publicKey.export({ format: 'jwk' }).x!, 'base64url')
  const blob = Buffer.concat([str(XPS_MLDSA65_ED25519), str(Buffer.concat([mlPublic, edPublic]))])
  return {
    publicKey: XPS_MLDSA65_ED25519 + ' ' + blob.toString('base64'),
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
        Buffer.from(LABEL_65),
        Buffer.from([0]),
        sha('sha512', data),
      ])
      const params = { name: 'ML-DSA-65', context: Buffer.from(LABEL_65) } as unknown as AlgorithmIdentifier
      const mlSignature = Buffer.from(await crypto.subtle.sign(params, ml.privateKey, signed))
      const signature = Buffer.concat([
        str(XPS_MLDSA65_ED25519),
        str(Buffer.concat([mlSignature, sign(null, signed, ed.privateKey)])),
      ])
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

/**
 * A stateless hash-based SLH-DSA-SHAKE-192s test key (`xps-slhdsa-shake-192s`) made with Node `node:crypto`.
 * Returns `undefined` if this runtime lacks native `slh-dsa-shake-192s`.
 */
export function slhDsa192Key():
  | { publicKey: string; sign: (message: Uint8Array, namespace: string, context?: string) => string }
  | undefined {
  let kp: { publicKey: KeyObject; privateKey: KeyObject }
  try {
    kp = generateKeyPairSync('slh-dsa-shake-192s' as unknown as 'ed25519')
  } catch {
    return undefined
  }
  const spki = kp.publicKey.export({ type: 'spki', format: 'der' })
  if (spki.length !== 66 || !spki.subarray(0, 18).equals(SLHDSA_192S_SPKI_PREFIX)) {
    throw new Error('Unexpected SLH-DSA-SHAKE-192s SPKI layout.')
  }
  const rawPublic = spki.subarray(18)
  const blob = Buffer.concat([str(XPS_SLHDSA_SHAKE_192S), str(rawPublic)])
  return {
    publicKey: XPS_SLHDSA_SHAKE_192S + ' ' + blob.toString('base64'),
    sign: (message, namespace, context = XPS_SLHDSA_SHAKE_192S) => {
      const data = Buffer.concat([
        Buffer.from('SSHSIG'),
        str(namespace),
        str(''),
        str('sha512'),
        str(sha('sha512', Buffer.from(message))),
      ])
      const sig = sign(null, data, {
        key: kp.privateKey,
        context: Buffer.from(context),
      } as unknown as KeyObject)
      const signature = Buffer.concat([str(XPS_SLHDSA_SHAKE_192S), str(sig)])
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

export type WebAuthnSignOptions = {
  origin?: string | Uint8Array
  flags?: number
  counter?: number
  extensions?: Uint8Array
  clientDataJSON?: string | Uint8Array
  clientDataType?: string
  clientDataOrigin?: string
  challenge?: string
  crossOrigin?: unknown
  highS?: boolean
}

function p256BodyHighS(rs: Uint8Array): Buffer {
  const r = BigInt('0x' + Buffer.from(rs.subarray(0, 32)).toString('hex'))
  const s = BigInt('0x' + Buffer.from(rs.subarray(32, 64)).toString('hex'))
  const high = s <= (P256_N - 1n) / 2n ? P256_N - s : s
  return Buffer.concat([str(mpint(r)), str(mpint(high))])
}

/**
 * A narrow WebAuthn P-256 test key (`webauthn-sk-ecdsa-sha2-nistp256@openssh.com`) bound to `rpId`.
 */
export function webAuthnKey(rpId = 'localhost'): {
  publicKey: string
  rpId: string
  sign: (message: Uint8Array, namespace: string, options?: WebAuthnSignOptions) => string
} {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const jwk = publicKey.export({ format: 'jwk' })
  const x = Buffer.from(jwk.x!, 'base64url')
  const y = Buffer.from(jwk.y!, 'base64url')
  const q = Buffer.concat([Buffer.from([0x04]), x, y])
  const blob = Buffer.concat([str(WEBAUTHN_SK_P256), str('nistp256'), str(q), str(rpId)])
  const defaultOrigin = rpId === 'localhost' ? 'http://localhost:43123' : `https://${rpId}`
  return {
    publicKey: WEBAUTHN_SK_P256 + ' ' + blob.toString('base64'),
    rpId,
    sign: (message, namespace, options = {}) => {
      const data = Buffer.concat([
        Buffer.from('SSHSIG'),
        str(namespace),
        str(''),
        str('sha512'),
        str(sha('sha512', Buffer.from(message))),
      ])
      const originValue = options.origin ?? defaultOrigin
      const originBytes = typeof originValue === 'string' ? Buffer.from(originValue, 'utf8') : Buffer.from(originValue)
      const extensions = Buffer.from(options.extensions ?? new Uint8Array(0))
      const flags = options.flags ?? (extensions.length > 0 ? 0x85 : 0x05)
      const counter = options.counter ?? 1
      let clientDataBytes: Buffer
      if (options.clientDataJSON !== undefined) {
        clientDataBytes =
          typeof options.clientDataJSON === 'string'
            ? Buffer.from(options.clientDataJSON, 'utf8')
            : Buffer.from(options.clientDataJSON)
      } else {
        const obj: Record<string, unknown> = {
          type: options.clientDataType ?? 'webauthn.get',
          challenge: options.challenge ?? data.toString('base64url'),
          origin:
            options.clientDataOrigin ??
            (typeof originValue === 'string' ? originValue : Buffer.from(originValue).toString('utf8')),
        }
        if (options.crossOrigin !== undefined) obj.crossOrigin = options.crossOrigin
        clientDataBytes = Buffer.from(JSON.stringify(obj), 'utf8')
      }
      const signed = Buffer.concat([
        sha('sha256', Buffer.from(rpId, 'utf8')),
        Buffer.from([flags]),
        u32(counter),
        extensions,
        sha('sha256', clientDataBytes),
      ])
      const rs = sign('sha256', signed, { key: privateKey, dsaEncoding: 'ieee-p1363' })
      const ecdsaBody = options.highS ? p256BodyHighS(rs) : p256Body(rs)
      const inner = Buffer.concat([
        str(WEBAUTHN_SK_P256),
        str(ecdsaBody),
        Buffer.from([flags]),
        u32(counter),
        str(originBytes),
        str(clientDataBytes),
        str(extensions),
      ])
      const all = Buffer.concat([
        Buffer.from('SSHSIG'),
        u32(1),
        str(blob),
        str(namespace),
        str(''),
        str('sha512'),
        str(inner),
      ])
      return armorSignature(all)
    },
  }
}
