/**
 * Writes the test vectors for [[../src/trust/sshsig.ts]] to harness/test-vectors/sshsig-v1.json.
 * Run: node harness/tools/sshsig-vectors.ts, then pnpm --dir harness format.
 *
 * `ssh-keygen` makes the plain and the hybrid signatures. A hardware key cannot run here, so a software key
 * makes the bytes that a FIDO2 key gives to OpenSSH, and `ssh-keygen -Y verify` checks each one. All keys
 * are temporary and are deleted. The file records the OpenSSH that checked it.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const NAMESPACE = 'xpscapes-test@1'
const work = mkdtempSync(join(tmpdir(), 'sshsig-vectors-'))
const u32 = (n: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n)
  return b
}
const str = (b: Buffer | string) => Buffer.concat([u32(Buffer.byteLength(b)), Buffer.from(b)])
const sha = (alg: string, b: Buffer) => createHash(alg).update(b).digest()
const mpint = (b: Buffer) => {
  let i = 0
  while (i < b.length - 1 && b[i] === 0) i++
  const body = b.subarray(i)
  return str(body[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), body]) : body)
}
const armor = (key: Buffer, signature: Buffer, hash = 'sha512', namespace = NAMESPACE) => {
  const blob = Buffer.concat([
    Buffer.from('SSHSIG'),
    u32(1),
    str(key),
    str(namespace),
    str(''),
    str(hash),
    str(signature),
  ])
  return `-----BEGIN SSH SIGNATURE-----\n${blob
    .toString('base64')
    .match(/.{1,70}/g)!
    .join('\n')}\n-----END SSH SIGNATURE-----\n`
}
const data = (message: Buffer, hash = 'sha512', namespace = NAMESPACE) =>
  Buffer.concat([Buffer.from('SSHSIG'), str(namespace), str(''), str(hash), str(sha(hash, message))])

type Vector = {
  name: string
  publicKey: string
  namespace: string
  message: string
  signature: string
  flags?: number
  counter?: number
  /** What `ssh-keygen -Y verify` said: true for "Good". */
  openssh: boolean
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

function add(name: string, publicKey: string, signature: string, extra: Partial<Vector> = {}, signed = message) {
  vectors.push({
    name,
    publicKey,
    namespace: NAMESPACE,
    message: signed.toString('base64'),
    signature,
    openssh: openssh(publicKey, signature, signed),
    ...extra,
  })
}

// Keys from ssh-keygen itself.
for (const [type, file] of [
  ['ed25519', 'ed'],
  ['mldsa44-ed25519', 'pq'],
] as const) {
  if (spawnSync('ssh-keygen', ['-q', '-t', type, '-N', '', '-C', 'test', '-f', join(work, file)]).status !== 0) continue
  writeFileSync(join(work, 'message'), message)
  execFileSync('ssh-keygen', ['-q', '-Y', 'sign', '-f', join(work, file), '-n', NAMESPACE, join(work, 'message')])
  const publicKey = readFileSync(join(work, file + '.pub'), 'utf8').trim()
  add(`${type}: good`, publicKey, readFileSync(join(work, 'message.sig'), 'utf8'))
  rmSync(join(work, 'message.sig'))
}

// Hardware keys, made in software. Each signs the 69 bytes that a FIDO2 key signs.
function hardware(kind: 'ed' | 'p256', application = 'ssh:') {
  const pair = kind === 'ed' ? generateKeyPairSync('ed25519') : generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const jwk = pair.publicKey.export({ format: 'jwk' })
  const type = kind === 'ed' ? 'sk-ssh-ed25519@openssh.com' : 'sk-ecdsa-sha2-nistp256@openssh.com'
  const raw = Buffer.from(jwk.x!, 'base64url')
  const blob =
    kind === 'ed'
      ? Buffer.concat([str(type), str(raw), str(application)])
      : Buffer.concat([
          str(type),
          str('nistp256'),
          str(Buffer.concat([Buffer.from([4]), raw, Buffer.from(jwk.y!, 'base64url')])),
          str(application),
        ])
  const signWith = (key: KeyObject, flags: number, counter: number, signed: Buffer, hash = 'sha512') => {
    const pre = Buffer.concat([
      sha('sha256', Buffer.from(application)),
      Buffer.from([flags]),
      u32(counter),
      sha('sha256', data(signed, hash)),
    ])
    const inner =
      kind === 'ed'
        ? str(sign(null, pre, key))
        : (() => {
            const rs = sign('sha256', pre, { key, dsaEncoding: 'ieee-p1363' })
            return str(Buffer.concat([mpint(rs.subarray(0, 32)), mpint(rs.subarray(32))]))
          })()
    return armor(blob, Buffer.concat([str(type), inner, Buffer.from([flags]), u32(counter)]), hash)
  }
  return {
    publicKey: `${type} ${blob.toString('base64')} test`,
    signWith: (flags: number, counter: number, signed = message, hash = 'sha512') =>
      signWith(pair.privateKey, flags, counter, signed, hash),
  }
}
for (const kind of ['ed', 'p256'] as const) {
  const key = hardware(kind)
  const label = kind === 'ed' ? 'sk-ed25519' : 'sk-p256'
  for (const [flags, what] of [
    [0x05, 'touch and PIN'],
    [0x01, 'touch only'],
    [0x00, 'no touch'],
  ] as const)
    add(`${label}: ${what}`, key.publicKey, key.signWith(flags, 7), { flags, counter: 7 })
  add(`${label}: sha256 hash`, key.publicKey, key.signWith(0x05, 8, message, 'sha256'), { flags: 0x05, counter: 8 })
  const other = hardware(kind, 'ssh:elsewhere')
  add(`${label}: another application`, other.publicKey, other.signWith(0x05, 1), { flags: 0x05, counter: 1 })
}

const version = spawnSync('ssh', ['-V'], { encoding: 'utf8' })
const out = join(import.meta.dirname, '..', '..', '..', 'packages', 'protocol', 'test-vectors', 'sshsig-v1.json')
writeFileSync(
  out,
  JSON.stringify(
    { version: 1, namespace: NAMESPACE, checkedWith: (version.stderr + version.stdout).trim(), vectors },
    null,
    1,
  ) + '\n',
)
rmSync(work, { recursive: true, force: true })
process.stdout.write(
  `${vectors.length} vectors, ${vectors.filter((v) => v.openssh).length} good by OpenSSH, written to ${out}\n`,
)
