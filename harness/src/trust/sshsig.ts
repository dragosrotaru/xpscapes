/**
 * Checks a signature in the OpenSSH format (SSHSIG) with WebCrypto only, so a browser and a Node tool check it
 * the same way. The format is in OpenSSH's PROTOCOL.sshsig and PROTOCOL.u2f files.
 *
 * Rules that the tests hold:
 * - The reader already holds the key of the person. The key inside a signature is input from a stranger: it is
 *   compared byte for byte and never trusted.
 * - Each purpose has its own namespace, so a signature for one purpose never passes for another.
 * - A hardware key says in a flags byte if a person touched it (UP) and gave a PIN or a finger (UV). The flags
 *   are inside the signed bytes. `ssh-keygen -Y verify` accepts a signature with no touch; this reader does not,
 *   unless the policy allows it. Only this check makes "a person was present" true.
 * - A hybrid key signs with ML-DSA-44 and Ed25519. Both halves must be good.
 */

export const SK_ED25519 = 'sk-ssh-ed25519@openssh.com'
export const SK_P256 = 'sk-ecdsa-sha2-nistp256@openssh.com'
export const ED25519 = 'ssh-ed25519'
/** The hybrid post-quantum key of OpenSSH 10.5 (`@openssh.com`) and 10.6+ (standardized name). */
export const MLDSA44_ED25519 = 'ssh-mldsa44-ed25519@openssh.com'
export const MLDSA44_ED25519_STD = 'ssh-mldsa44-ed25519'
export const KEY_TYPES = [ED25519, SK_ED25519, SK_P256, MLDSA44_ED25519, MLDSA44_ED25519_STD] as const
export type KeyType = (typeof KEY_TYPES)[number]

/** Hardware key applications accepted for XP Scapes human statements (dedicated app preferred, default `ssh:` allowed). */
export const XPSCAPES_APPLICATIONS = ['ssh:xpscapes', 'ssh:'] as const

/** The person touched the key. */
export const PRESENT = 0x01
/** The key checked a PIN or a finger. */
export const VERIFIED = 0x04

export type Policy = {
  /** The purpose, as `xpscapes-release@1`. A signature for another purpose fails. */
  namespace: string
  /** The public key blob that the reader holds for this person: the base64 field of a `.pub` line, decoded. */
  key: Uint8Array
  /** The application(s) of a hardware key. OpenSSH makes `ssh:` unless the person chose another (e.g. `ssh:xpscapes`). */
  application?: string | readonly string[]
  /** Require the touch of a hardware key. True unless set to false. */
  present?: boolean
  /** Require a PIN or a finger on a hardware key. */
  verified?: boolean
  /** The highest counter that the reader saw for this key. A signature must have a higher one. */
  counterAbove?: number
}

export type Result =
  | { status: 'valid'; type: KeyType; flags?: number; counter?: number }
  | { status: 'invalid'; reason: string }
  /** The signature can be good, but this reader cannot check one of its parts, as ML-DSA in an older browser. */
  | { status: 'unsupported'; reason: string }

const text = new TextEncoder()

class Reader {
  // Plain fields: Node runs the tools with type stripping, which cannot read a parameter property.
  private at = 0
  private readonly bytes: Uint8Array
  private readonly view: DataView
  constructor(bytes: Uint8Array) {
    this.bytes = bytes
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }
  take(n: number): Uint8Array {
    if (n < 0 || this.at + n > this.bytes.length) throw new Error('The signature is cut short.')
    const out = this.bytes.subarray(this.at, this.at + n)
    this.at += n
    return out
  }
  u32(): number {
    const at = this.at
    this.take(4)
    return this.view.getUint32(at)
  }
  string(): Uint8Array {
    return this.take(this.u32())
  }
  word(): string {
    return new TextDecoder('utf-8', { fatal: true }).decode(this.string())
  }
  byte(): number {
    return this.take(1)[0]!
  }
  end(): void {
    if (this.at !== this.bytes.length) throw new Error('The signature has bytes after its end.')
  }
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

function u32(n: number): Uint8Array {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, n)
  return out
}

/** An SSH string: its length and its bytes. */
function sshString(bytes: Uint8Array | string): Uint8Array {
  const b = typeof bytes === 'string' ? text.encode(bytes) : bytes
  return concat(u32(b.length), b)
}

function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!
  return diff === 0
}

async function digest(algorithm: 'SHA-256' | 'SHA-512', bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest(algorithm, bytes as Uint8Array<ArrayBuffer>))
}

/** A big-endian SSH `mpint` as a fixed number of bytes, for ECDSA. */
function fixed(mpint: Uint8Array, size: number): Uint8Array {
  let start = 0
  while (mpint.length - start > size && mpint[start] === 0) start++
  const body = mpint.subarray(start)
  if (body.length > size) throw new Error('A number of the signature is too large.')
  const out = new Uint8Array(size)
  out.set(body, size - body.length)
  return out
}

function base64(textValue: string): Uint8Array {
  const clean = textValue.replace(/\s+/g, '')
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) throw new Error('The signature is not base64.')
  const binary = atob(clean)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

/** The key type and the blob of a `.pub` line: `ssh-ed25519 AAAA... comment`. */
export function readPublicKey(line: string): { type: string; blob: Uint8Array } {
  const [type, data] = line.trim().split(/\s+/)
  if (!type || !data) throw new Error('A public key line has a type and a key.')
  const blob = base64(data)
  if (new Reader(blob).word() !== type) throw new Error('The key does not have the type of its line.')
  return { type, blob }
}

/** The fingerprint as `ssh-keygen -l` shows it: `SHA256:` and the base64 of the hash, with no padding. */
export async function fingerprint(blob: Uint8Array): Promise<string> {
  const hash = await digest('SHA-256', blob)
  return 'SHA256:' + btoa(String.fromCharCode(...hash)).replace(/=+$/, '')
}

let mldsa: Promise<boolean> | undefined
/** True when this WebCrypto can check ML-DSA-44. Node 24 can. Most browsers cannot yet. */
export function hasMlDsa(): Promise<boolean> {
  mldsa ??= crypto.subtle
    .generateKey({ name: 'ML-DSA-44' } as unknown as AlgorithmIdentifier, false, ['sign', 'verify'])
    .then(
      () => true,
      () => false,
    )
  return mldsa
}

/** Checks an armored SSHSIG signature of `message` against the policy. */
const invalid = (reason: string): Result => ({ status: 'invalid', reason })

export async function verifySignature(armored: string, message: Uint8Array, policy: Policy): Promise<Result> {
  try {
    const block = /-----BEGIN SSH SIGNATURE-----([\s\S]*?)-----END SSH SIGNATURE-----/.exec(armored)
    if (!block) return invalid('There is no signature block.')
    const r = new Reader(base64(block[1]!))
    if (new TextDecoder().decode(r.take(6)) !== 'SSHSIG') return invalid('The block is not an SSH signature.')
    if (r.u32() !== 1) return invalid('The signature has a version that is not known.')
    const publicKey = r.string()
    const namespace = r.word()
    const reserved = r.string()
    const hashName = r.word()
    const signature = r.string()
    r.end()
    if (!same(publicKey, policy.key)) return invalid('The signature is from another key.')
    if (namespace !== policy.namespace || namespace === '') return invalid('The signature is for another purpose.')
    if (reserved.length !== 0) return invalid('The signature has data in a reserved field.')
    if (hashName !== 'sha256' && hashName !== 'sha512') return invalid('The signature uses a hash that is not allowed.')
    const hashed = await digest(hashName === 'sha256' ? 'SHA-256' : 'SHA-512', message)
    const data = concat(
      text.encode('SSHSIG'),
      sshString(namespace),
      sshString(reserved),
      sshString(hashName),
      sshString(hashed),
    )

    const k = new Reader(publicKey)
    const s = new Reader(signature)
    const type = k.word()
    if (s.word() !== type) return invalid('The signature and the key have different types.')

    if (type === ED25519) {
      const raw = k.string()
      k.end()
      const sig = s.string()
      s.end()
      const key = await crypto.subtle.importKey('raw', raw as Uint8Array<ArrayBuffer>, { name: 'Ed25519' }, false, [
        'verify',
      ])
      const good = await crypto.subtle.verify(
        { name: 'Ed25519' },
        key,
        sig as Uint8Array<ArrayBuffer>,
        data as Uint8Array<ArrayBuffer>,
      )
      return good ? { status: 'valid', type } : invalid('The signature does not match the message.')
    }

    if (type === SK_ED25519 || type === SK_P256) {
      let key: CryptoKey
      let algorithm: AlgorithmIdentifier | EcdsaParams
      if (type === SK_ED25519) {
        key = await crypto.subtle.importKey('raw', k.string() as Uint8Array<ArrayBuffer>, { name: 'Ed25519' }, false, [
          'verify',
        ])
        algorithm = { name: 'Ed25519' }
      } else {
        if (k.word() !== 'nistp256') return invalid('The key uses a curve that is not allowed.')
        key = await crypto.subtle.importKey(
          'raw',
          k.string() as Uint8Array<ArrayBuffer>,
          { name: 'ECDSA', namedCurve: 'P-256' },
          false,
          ['verify'],
        )
        algorithm = { name: 'ECDSA', hash: 'SHA-256' }
      }
      const application = k.word()
      k.end()
      const field = s.string()
      const flags = s.byte()
      const counter = s.u32()
      s.end()
      let sig = field
      if (type === SK_P256) {
        const rs = new Reader(field)
        sig = concat(fixed(rs.string(), 32), fixed(rs.string(), 32))
        rs.end()
      }
      const allowedApps = policy.application ?? 'ssh:'
      const appOk = typeof allowedApps === 'string' ? application === allowedApps : allowedApps.includes(application)
      if (!appOk) return invalid(`The key belongs to another application (${application}).`)
      // A hardware key never sees the message: it signs the hash of the application, the flags, the counter
      // and the hash of the data.
      const signed = concat(
        await digest('SHA-256', text.encode(application)),
        new Uint8Array([flags]),
        u32(counter),
        await digest('SHA-256', data),
      )
      const good = await crypto.subtle.verify(
        algorithm,
        key,
        sig as Uint8Array<ArrayBuffer>,
        signed as Uint8Array<ArrayBuffer>,
      )
      if (!good) return invalid('The signature does not match the message.')
      if (policy.present !== false && !(flags & PRESENT)) return invalid('Nobody touched the key.')
      if (policy.verified && !(flags & VERIFIED)) return invalid('The key did not check a PIN or a finger.')
      if (policy.counterAbove !== undefined && counter <= policy.counterAbove)
        return invalid('The counter of the key did not go up. The signature can be a copy.')
      return { status: 'valid', type, flags, counter }
    }

    if (type === MLDSA44_ED25519 || type === MLDSA44_ED25519_STD) {
      const keys = k.string()
      k.end()
      const sigs = s.string()
      s.end()
      if (keys.length !== 1312 + 32 || sigs.length !== 2420 + 64)
        return invalid('The hybrid key or signature has the wrong size.')
      // Both keys sign the same bytes: a fixed prefix, a label, an empty context and the SHA-512 of the data.
      // This is the construction of the IETF composite signatures that OpenSSH 10.5 uses.
      const label = 'COMPSIG-MLDSA44-Ed25519-SHA512'
      const signed = concat(
        text.encode('CompositeAlgorithmSignatures2025'),
        text.encode(label),
        new Uint8Array([0]),
        await digest('SHA-512', data),
      )
      const ed = await crypto.subtle.importKey(
        'raw',
        keys.subarray(1312) as Uint8Array<ArrayBuffer>,
        { name: 'Ed25519' },
        false,
        ['verify'],
      )
      if (
        !(await crypto.subtle.verify(
          { name: 'Ed25519' },
          ed,
          sigs.subarray(2420) as Uint8Array<ArrayBuffer>,
          signed as Uint8Array<ArrayBuffer>,
        ))
      )
        return invalid('The classical half of the signature does not match the message.')
      if (!(await hasMlDsa()))
        return { status: 'unsupported', reason: 'This reader cannot check the post-quantum half yet.' }
      const ml = await crypto.subtle.importKey(
        'raw-public' as 'raw',
        keys.subarray(0, 1312) as Uint8Array<ArrayBuffer>,
        { name: 'ML-DSA-44' } as unknown as AlgorithmIdentifier,
        false,
        ['verify'],
      )
      const params = { name: 'ML-DSA-44', context: text.encode(label) } as unknown as AlgorithmIdentifier
      if (
        !(await crypto.subtle.verify(
          params,
          ml,
          sigs.subarray(0, 2420) as Uint8Array<ArrayBuffer>,
          signed as Uint8Array<ArrayBuffer>,
        ))
      )
        return invalid('The post-quantum half of the signature does not match the message.')
      return { status: 'valid', type }
    }
    return invalid(`The key type ${type} is not allowed.`)
  } catch (error) {
    return invalid(error instanceof Error ? error.message : String(error))
  }
}
