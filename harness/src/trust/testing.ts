/**
 * Keys for tests: software stand-ins that make the same SSHSIG bytes as `ssh-keygen` and as a FIDO2 key.
 * Node only. The player never imports this file.
 */
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { commitment, encodeEntry, KEYLOG_NAMESPACE, type Entry, type Signed } from './keylog.ts'
import { recordId } from './record.ts'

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

/** A plain Ed25519 key, or a hardware Ed25519 key with the application `ssh:`. */
export function testKey(kind: 'ed25519' | 'sk-ed25519' = 'ed25519'): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url')
  const type = kind === 'ed25519' ? 'ssh-ed25519' : 'sk-ssh-ed25519@openssh.com'
  const blob =
    kind === 'ed25519' ? Buffer.concat([str(type), str(raw)]) : Buffer.concat([str(type), str(raw), str('ssh:')])
  return {
    publicKey: type + ' ' + blob.toString('base64'),
    sign: (message, namespace, flags = 0x05, counter = 1) =>
      armor(blob, type, privateKey, message, namespace, kind, flags, counter),
  }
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
                sha('sha256', Buffer.from('ssh:')),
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
  return `-----BEGIN SSH SIGNATURE-----\n${all.toString('base64')}\n-----END SSH SIGNATURE-----\n`
}

/** The first entry of a test key log, signed by each device. */
export async function inception(devices: TestKey[], next: TestKey[], suites = ['ssh-ed25519']): Promise<Signed> {
  const entry: Entry = {
    v: 1,
    kind: 'inception',
    seq: 0,
    previous: null,
    devices: devices.map((d) => d.publicKey),
    next: await Promise.all(next.map((k) => commitment(k.publicKey))),
    reveal: null,
    retain: [],
    suites,
  }
  const bytes = encodeEntry(entry)
  return { bytes, signatures: devices.map((d) => d.sign(bytes, KEYLOG_NAMESPACE)) }
}

export async function rotation(
  before: Signed,
  seq: number,
  reveal: TestKey,
  devices: TestKey[],
  next: TestKey[],
  options: { retain?: string[]; signer?: TestKey; flags?: number; suites?: string[] } = {},
): Promise<Signed> {
  const entry: Entry = {
    v: 1,
    kind: 'rotation',
    seq,
    previous: await recordId('keylog1', before.bytes),
    devices: devices.map((d) => d.publicKey),
    next: await Promise.all(next.map((k) => commitment(k.publicKey))),
    reveal: reveal.publicKey,
    retain: options.retain ?? [],
    suites: options.suites ?? ['ssh-ed25519'],
  }
  const bytes = encodeEntry(entry)
  return { bytes, signatures: [(options.signer ?? reveal).sign(bytes, KEYLOG_NAMESPACE, options.flags)] }
}
