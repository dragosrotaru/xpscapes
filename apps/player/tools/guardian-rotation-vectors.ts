/**
 * Builds the shared test vectors of guardian recovery, packages/protocol/test-vectors/guardian-rotation-v1.json, for
 * the rules of a guardian rotation in [[../../../packages/protocol/src/modules/identity/_domain/keylog.ts]].
 * Run from the root: node apps/player/tools/guardian-rotation-vectors.ts prints the file. With --write the tool
 * writes the file; then format it with oxfmt.
 *
 * Each case builds the key log of a person and the key logs of the guardians. The tool runs the reader on them
 * (`verifyLog` with the guardian logs, or `mergeLogs` for a merge case) and records its answer. First it compares
 * each answer with the intent of the case in the table INTENT: the status, the number of the entry and a fragment
 * of the reason that names the rule under test. When a case gets another answer, the tool lists each such case
 * with the answer of the reader and writes nothing. The tool also checks that a valid recovery stays valid with its
 * signatures in the other order, and that a merge gives the same answer with the offered copies in the other order.
 *
 * Two runs give the same file. Each key has a label, and the label is its seed:
 * - Each Ed25519 key, plain or hardware, comes from `testKey` of testing.ts.
 * - The ML-DSA-65 half of an xps-mldsa65-ed25519 key comes from @noble/post-quantum, which signs in the
 *   deterministic form of FIPS 204. The reader checks these signatures with the WebCrypto of Node.
 * - The passkey (P-256) signs with a nonce from HMAC-SHA-256 of its scalar and the signed bytes, because WebCrypto
 *   and node:crypto sign ECDSA only with a random nonce.
 * testing.ts has no seed for the last two kinds of keys (`hybrid65Key`, `webAuthnKey`), so this file makes them in
 * the same form.
 *
 * `unsupportedSuites` (case 21): the reader of the case cannot check signatures of these suites. The tool runs that
 * reader in a worker whose WebCrypto does not have the algorithm, and the worker gives no other check
 * (`providePqVerifiers`), so the reader takes the path of a runtime with no check of the suite. The guardian logs of
 * the case are checked before, in the main thread, by a reader that can check each suite.
 */
import { createECDH, createHash, createHmac, createPrivateKey, createPublicKey, sign as signEd25519 } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js'
import { compareUtf8 } from '@xpscapes/protocol/canonical'
import {
  commitment,
  GUARDIAN_RECOVERY_NAMESPACE,
  hasGuardianHistory,
  KEYLOG_NAMESPACE,
  KEYLOG_VERSION,
  MAX_ENTRY_GUARDIANS,
  mergeLogs,
  verifyLog,
  type Entry,
  type Guardians,
  type LogResult,
  type LogState,
  type Signed,
  type VerifyLogOptions,
} from '@xpscapes/protocol/keylog'
import { decodeRecord, encodeRecord, recordId, type Value } from '@xpscapes/protocol/record'
import { armorSignature, MLDSA44_ED25519, WEBAUTHN_SK_P256, XPS_MLDSA65_ED25519 } from '@xpscapes/protocol/sshsig'
import { hasHardwareSuite, headHasHardwareDevice } from '@xpscapes/protocol/suites'
import {
  guardianRotation,
  inception,
  p256Body,
  rotation,
  testKey,
  type TestGuardianSigner,
  type TestKey,
} from '@xpscapes/protocol/testing'

// ---------------------------------------------------------------- the intent of each case

type Intent =
  | { status: 'valid' }
  | { status: 'invalid' | 'cannot-verify'; at: number; reason: string }
  | { status: 'merge'; at: number; keptEntries: number; reason: string }

/**
 * The answer that the reader must give in each case. For a refusal, `at` is the entry that the reader refuses and
 * `reason` is a fragment of its reason that names the rule under test; a case can also give IDs that the reason must
 * name (`names`). For a merge, `at` is the entry of the fork, `keptEntries` the length of the log that the reader
 * keeps, and `reason` a fragment of the reason of the fork. The fragments follow the texts of keylog.ts.
 */
const INTENT: Readonly<Record<string, Intent>> = {
  '01-valid-2-of-3-pq': { status: 'valid' },
  '02-valid-pinned-head-after-guardian-rotation': { status: 'valid' },
  '02b-valid-pin-of-a-later-guardian-entry': { status: 'valid' },
  '03-valid-hardware-floor': { status: 'valid' },
  '04-invalid-pq-stripping': { status: 'invalid', at: 1, reason: 'wrong number of signatures' },
  '04b-invalid-pq-stripping-with-the-right-count': {
    status: 'invalid',
    at: 1,
    reason: 'for suite xps-mldsa65-ed25519 is missing or bad',
  },
  '05-invalid-hardware-floor-missing': { status: 'invalid', at: 1, reason: 'wrong number of signatures' },
  '05b-invalid-hardware-floor-with-the-right-count': {
    status: 'invalid',
    at: 1,
    reason: 'hardware signature from guardian',
  },
  '06-invalid-wrong-namespace': { status: 'invalid', at: 1, reason: 'missing or bad' },
  '07-invalid-shared-key': { status: 'invalid', at: 1, reason: 'shared between guardians' },
  '07b-invalid-shared-key-with-independent': { status: 'invalid', at: 1, reason: 'shared between guardians' },
  '07c-valid-unused-shared-key': { status: 'valid' },
  '08-invalid-own-device-key': { status: 'invalid', at: 1, reason: 'missing or bad' },
  '08b-invalid-device-key-removed-earlier': { status: 'invalid', at: 2, reason: 'missing or bad' },
  '08c-invalid-device-key-that-the-recovery-adds': { status: 'invalid', at: 1, reason: 'missing or bad' },
  '08d-invalid-device-key-that-the-recovery-keeps': { status: 'invalid', at: 1, reason: 'missing or bad' },
  '08e-valid-held-device-key-not-used': { status: 'valid' },
  '09-invalid-own-rotation-key': { status: 'invalid', at: 2, reason: 'missing or bad' },
  '09b-valid-held-rotation-key-not-used': { status: 'valid' },
  '10-invalid-passkey-guardian': { status: 'invalid', at: 1, reason: 'not allowed for recovery' },
  '11-invalid-duplicate-signature-text': { status: 'invalid', at: 1, reason: 'missing or bad' },
  '12-invalid-junk-extra-slot': { status: 'invalid', at: 1, reason: 'wrong number of signatures' },
  '13-invalid-not-a-member': { status: 'invalid', at: 1, reason: 'not a member of the guardian set' },
  '14-invalid-below-threshold': { status: 'invalid', at: 1, reason: 'does not have the fields of a key log entry' },
  '14b-invalid-threshold-with-the-right-count': { status: 'invalid', at: 1, reason: '2 of 3 required guardians' },
  '15-invalid-no-guardian-set': { status: 'invalid', at: 1, reason: 'needs a guardian set' },
  '16-invalid-form-unsorted-signers': {
    status: 'invalid',
    at: 1,
    reason: 'does not have the fields of a key log entry',
  },
  '16b-invalid-form-duplicate-signer': {
    status: 'invalid',
    at: 1,
    reason: 'does not have the fields of a key log entry',
  },
  '16c-invalid-form-signer-with-a-third-field': {
    status: 'invalid',
    at: 1,
    reason: 'does not have the fields of a key log entry',
  },
  '16d-invalid-form-signer-as-a-bare-string': {
    status: 'invalid',
    at: 1,
    reason: 'does not have the fields of a key log entry',
  },
  '17-invalid-reveals-on-guardian-rotation': { status: 'invalid', at: 1, reason: 'without reveals' },
  '17b-invalid-signers-on-rotation': {
    status: 'invalid',
    at: 1,
    reason: 'must be a rotation that names the entry before it',
  },
  '17c-invalid-signers-on-inception': {
    status: 'invalid',
    at: 0,
    reason: 'must be an inception with nothing before it',
  },
  '18-invalid-anchors-on-guardian-rotation': { status: 'invalid', at: 1, reason: 'cannot anchor records' },
  '19-cannot-verify-missing-guardian-log': { status: 'cannot-verify', at: 1, reason: 'required key log head' },
  '19b-cannot-verify-two-missing-guardian-logs': { status: 'cannot-verify', at: 1, reason: 'required key log head' },
  '20-cannot-verify-guardian-head-behind': { status: 'cannot-verify', at: 1, reason: 'required key log head' },
  '21-cannot-verify-unsupported-suite': { status: 'cannot-verify', at: 1, reason: 'cannot check' },
  '22-merge-trusted-prefix-both-offered': { status: 'merge', at: 1, keptEntries: 1, reason: 'create a new key log' },
  '23-merge-trusted-owner-offered-guardian': {
    status: 'merge',
    at: 1,
    keptEntries: 2,
    reason: 'create a new key log',
  },
  '24-merge-trusted-guardian-offered-owner': {
    status: 'merge',
    at: 1,
    keptEntries: 2,
    reason: 'create a new key log',
  },
  '25a-valid-roster-of-2': { status: 'valid' },
  '25b-valid-roster-of-16-threshold-2': { status: 'valid' },
  '25c-valid-roster-of-16-threshold-16': { status: 'valid' },
  '25d-invalid-roster-of-1': { status: 'invalid', at: 0, reason: 'does not have the fields of a key log entry' },
  '25e-invalid-roster-of-17': { status: 'invalid', at: 0, reason: 'does not have the fields of a key log entry' },
  '25f-invalid-roster-threshold-1': { status: 'invalid', at: 0, reason: 'does not have the fields of a key log entry' },
  '25g-invalid-roster-threshold-above-members': {
    status: 'invalid',
    at: 0,
    reason: 'does not have the fields of a key log entry',
  },
  '25h-invalid-17-guardian-signers': {
    status: 'invalid',
    at: 1,
    reason: 'does not have the fields of a key log entry',
  },
}

// ---------------------------------------------------------------- bytes and keys

const u32 = (n: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n)
  return b
}
const str = (b: Uint8Array | string) => Buffer.concat([u32(Buffer.from(b).length), Buffer.from(b)])
const sha = (algorithm: 'sha256' | 'sha512', b: Uint8Array | string) => createHash(algorithm).update(b).digest()
/** The bytes that an SSHSIG signer signs for `message` in `namespace` (PROTOCOL.sshsig). */
const signedData = (message: Uint8Array, namespace: string) =>
  Buffer.concat([Buffer.from('SSHSIG'), str(namespace), str(''), str('sha512'), str(sha('sha512', message))])
/** The armored SSHSIG with the key `blob` and the signature field `signature`. */
const sshsig = (blob: Buffer, namespace: string, signature: Buffer) =>
  armorSignature(
    Buffer.concat([Buffer.from('SSHSIG'), u32(1), str(blob), str(namespace), str(''), str('sha512'), str(signature)]),
  )

type Signer = { sign: (message: Uint8Array, namespace: string) => string }
type Device = Signer & { publicKey: string }

const labels = new Set<string>()
/** The seed of a key. Each label names one key, so two keys never share a seed by mistake. */
function seed(label: string): string {
  if (labels.has(label)) throw new Error('Two keys have the label ' + label)
  labels.add(label)
  return 'guardian-rotation ' + label
}

/** A plain or hardware Ed25519 key with a fixed seed. */
const key = (label: string, kind: 'ed25519' | 'sk-ed25519' = 'ed25519'): TestKey => testKey(kind, seed(label))

/** The DER prefix of an Ed25519 private key in PKCS #8; the 32 bytes of the seed follow it. */
const ED25519_PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex')
const COMPOSITE_LABEL_65 = 'COMPSIG-MLDSA65-Ed25519-SHA512'

/**
 * An xps-mldsa65-ed25519 key with fixed seeds, in the form of `hybrid65Key` of testing.ts: both halves sign the same
 * composite bytes, and the ML-DSA-65 half signs them with the label as its context.
 */
function hybrid65(label: string): TestKey {
  const text = seed(label)
  const ml = ml_dsa65.keygen(sha('sha256', 'xpscapes test key ml-dsa-65 ' + text))
  const ed = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8, sha('sha256', 'xpscapes test key ed25519 half ' + text)]),
    format: 'der',
    type: 'pkcs8',
  })
  const edPublic = Buffer.from(createPublicKey(ed).export({ format: 'jwk' }).x!, 'base64url')
  const blob = Buffer.concat([str(XPS_MLDSA65_ED25519), str(Buffer.concat([ml.publicKey, edPublic]))])
  return {
    publicKey: XPS_MLDSA65_ED25519 + ' ' + blob.toString('base64'),
    sign: (message, namespace) => {
      const composite = Buffer.concat([
        Buffer.from('CompositeAlgorithmSignatures2025'),
        Buffer.from(COMPOSITE_LABEL_65),
        Buffer.from([0]),
        sha('sha512', signedData(message, namespace)),
      ])
      const mlSignature = ml_dsa65.sign(composite, ml.secretKey, {
        context: Buffer.from(COMPOSITE_LABEL_65),
        extraEntropy: false,
      })
      const halves = Buffer.concat([mlSignature, signEd25519(null, composite, ed)])
      return sshsig(blob, namespace, Buffer.concat([str(XPS_MLDSA65_ED25519), str(halves)]))
    },
  }
}

const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n
const big = (b: Uint8Array) => BigInt('0x' + Buffer.from(b).toString('hex'))
const bytes32 = (n: bigint) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex')
function power(base: bigint, exp: bigint, m: bigint): bigint {
  let out = 1n
  for (let b = base % m, e = exp; e > 0n; e >>= 1n, b = (b * b) % m) if (e & 1n) out = (out * b) % m
  return out
}
/** The P-256 point k·G, uncompressed: node:crypto computes it as the public key of the scalar k. */
function times(k: bigint): Buffer {
  const ecdh = createECDH('prime256v1')
  ecdh.setPrivateKey(bytes32(k))
  return ecdh.getPublicKey()
}

/**
 * A narrow WebAuthn passkey (webauthn-sk-ecdsa-sha2-nistp256@openssh.com) for the RP ID localhost with a fixed
 * scalar, in the form of `webAuthnKey` of testing.ts: a touch and a PIN, counter 1, no extensions. It signs ECDSA
 * with SHA-256 and a nonce from HMAC-SHA-256 of the scalar and the signed bytes, with a low s.
 */
function passkey(label: string): Device {
  const d = (big(sha('sha256', 'xpscapes test key p-256 ' + seed(label))) % (P256_ORDER - 1n)) + 1n
  const rpId = 'localhost'
  const origin = 'http://localhost:43123'
  const blob = Buffer.concat([str(WEBAUTHN_SK_P256), str('nistp256'), str(times(d)), str(rpId)])
  return {
    publicKey: WEBAUTHN_SK_P256 + ' ' + blob.toString('base64'),
    sign: (message, namespace) => {
      const flags = 0x05
      const counter = 1
      const challenge = signedData(message, namespace).toString('base64url')
      const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin }))
      const signed = Buffer.concat([sha('sha256', rpId), Buffer.from([flags]), u32(counter), sha('sha256', clientData)])
      const k = (big(createHmac('sha256', bytes32(d)).update(signed).digest()) % (P256_ORDER - 1n)) + 1n
      const r = big(times(k).subarray(1, 33)) % P256_ORDER
      const s = (power(k, P256_ORDER - 2n, P256_ORDER) * (big(sha('sha256', signed)) + r * d)) % P256_ORDER
      const signature = Buffer.concat([
        str(WEBAUTHN_SK_P256),
        str(p256Body(Buffer.concat([bytes32(r), bytes32(s)]))),
        Buffer.from([flags]),
        u32(counter),
        str(origin),
        str(clientData),
        str(''),
      ])
      return sshsig(blob, namespace, signature)
    },
  }
}

/** A key that signs with its own counter, so that each signature has its own text. */
const atCounter = (k: TestKey, counter: number): Signer => ({
  sign: (message, namespace) => k.sign(message, namespace, 0x05, counter),
})

// ---------------------------------------------------------------- the key logs

/** The suites of a list of devices: each key type once, in the order of UTF-8. */
const suitesOf = (devices: readonly { publicKey: string }[]) =>
  [...new Set(devices.map((d) => d.publicKey.split(' ')[0]!))].toSorted(compareUtf8)

const SK_ED25519 = 'sk-ssh-ed25519@openssh.com'

/** The key log of a guardian, with the ID of each entry and the rotation key that each entry commits to. */
type Guardian = { label: string; log: Signed[]; ids: string[]; person: string; recovery: TestKey[] }
type PlainGuardian = Guardian & { device: TestKey }

/** A guardian whose log has one entry with these devices and suites. */
async function guardian(label: string, devices: Device[], suites = suitesOf(devices)): Promise<Guardian> {
  const recovery = key(`${label} recovery 0`, 'sk-ed25519')
  const first = await inception(devices, [recovery], suites)
  const id = await recordId('keylog1', first.bytes)
  return { label, log: [first], ids: [id], person: id, recovery: [recovery] }
}

/** A guardian with one plain Ed25519 device. */
async function plain(label: string): Promise<PlainGuardian> {
  const device = key(`${label} device`)
  return { ...(await guardian(label, [device])), device }
}

/** The guardian after a rotation to `devices`: the committed rotation key signs, then each new device. */
async function rotated(g: Guardian, devices: TestKey[]): Promise<Guardian> {
  const at = g.log.length
  const next = key(`${g.label} recovery ${at}`, 'sk-ed25519')
  const entry = await rotation(g.log.at(-1)!, at, g.recovery.at(-1)!, devices, [next], { suites: suitesOf(devices) })
  return {
    ...g,
    log: [...g.log, entry],
    ids: [...g.ids, await recordId('keylog1', entry.bytes)],
    recovery: [...g.recovery, next],
  }
}

/** A signer of a recovery: the guardian pins its entry `at` (by default the last one) and signs with `keys`. */
const signer = (g: Guardian, keys: Signer[], at = g.ids.length - 1): TestGuardianSigner => ({
  person: g.person,
  keylog: g.ids[at]!,
  keys,
})
/** A plain guardian that signs with its device at its head. */
const by = (g: PlainGuardian) => signer(g, [g.device])
/** The item of `guardianSigners` for a guardian at its head. */
const pinned = (g: Guardian) => ({ person: g.person, keylog: g.ids.at(-1)! })
const byPerson = (a: Guardian, b: Guardian) => compareUtf8(a.person, b.person)
const guardianSet = (threshold: number, ...gs: Guardian[]): Guardians => ({
  threshold,
  members: gs.map((g) => g.person).toSorted(compareUtf8),
})

/** The first entry of the person who recovers: the devices, one rotation key and the guardian set. */
type Person = { first: Signed; devices: TestKey[]; recovery: TestKey; id: string }
async function person(
  label: string,
  guardians?: Guardians,
  o: { devices?: TestKey[]; recovery?: TestKey } = {},
): Promise<Person> {
  const devices = o.devices ?? [key(`${label} device`)]
  const recovery = o.recovery ?? key(`${label} recovery`, 'sk-ed25519')
  const first = await inception(devices, [recovery], suitesOf(devices), guardians === undefined ? {} : { guardians })
  return { first, devices, recovery, id: await recordId('keylog1', first.bytes) }
}

/**
 * A guardian recovery after `before` to `devices`, with a new rotation key: each guardian signs with its keys in
 * xpscapes-guardian-recover@1, then each added device proves possession in xpscapes-keylog@1.
 */
const recover = (
  label: string,
  before: Signed,
  seq: number,
  signers: TestGuardianSigner[],
  devices: Device[],
  options?: Parameters<typeof guardianRotation>[5],
) => guardianRotation(before, seq, signers, devices, [key(`${label} new recovery`, 'sk-ed25519')], options)

/** The fields of a recovery at entry 1 that keeps the devices of `v`, for a form that `encodeEntry` never writes. */
async function recoveryFields(label: string, v: Person) {
  return {
    v: KEYLOG_VERSION,
    kind: 'guardian-rotation',
    seq: 1,
    previous: await recordId('keylog1', v.first.bytes),
    devices: v.devices.map((d) => d.publicKey).toSorted(compareUtf8),
    next: [await commitment(key(`${label} new recovery`, 'sk-ed25519').publicKey)],
    retain: [],
    suites: suitesOf(v.devices),
  }
}
/** An entry with these fields, signed by each key in its namespace. */
function raw(fields: { readonly [field: string]: Value }, signers: [Signer, string][]): Signed {
  const bytes = encodeRecord(fields)
  return { bytes, signatures: signers.map(([k, namespace]) => k.sign(bytes, namespace)) }
}

const entryOf = (signed: Signed) => decodeRecord(signed.bytes) as unknown as Entry

/**
 * The number of signatures that section 2.2 of the design gives for the last entry of `log`, a guardian rotation:
 * one for each added device, and for each guardian one for each suite of its pinned head, plus one when the head
 * holds a hardware device but names no hardware suite.
 */
async function designCount(log: readonly Signed[], guardians: readonly Signed[][]): Promise<number> {
  const heads = new Map<string, Entry>()
  for (const signed of guardians.flat()) heads.set(await recordId('keylog1', signed.bytes), entryOf(signed))
  const entry = entryOf(log.at(-1)!)
  const before = entryOf(log.at(-2)!)
  let count = entry.devices.filter((device) => !before.devices.includes(device)).length
  for (const { keylog } of entry.guardianSigners ?? []) {
    const head = heads.get(keylog)
    if (head === undefined) throw new Error(`The case does not hold the pinned entry ${keylog}.`)
    count += head.suites.length + (headHasHardwareDevice(head) && !hasHardwareSuite(head.suites) ? 1 : 0)
  }
  return count
}

// ---------------------------------------------------------------- a reader that cannot check a suite

/** The WebCrypto algorithm behind each suite that a case can hide from its reader. */
const HIDDEN_ALGORITHMS: Readonly<Record<string, string>> = {
  [XPS_MLDSA65_ED25519]: 'ML-DSA-65',
  [MLDSA44_ED25519]: 'ML-DSA-44',
}

/**
 * The worker of a reader in a runtime whose WebCrypto lacks some algorithms. It hides them before the reader asks
 * for them, so the probes of sshsig.ts find no native check. It gives no fallback check.
 */
const LIMITED_READER = `
import { parentPort, workerData } from 'node:worker_threads'
const subtle = globalThis.crypto.subtle
const hidden = new Set(workerData.hidden)
const nameOf = (algorithm) => (typeof algorithm === 'string' ? algorithm : algorithm?.name)
for (const [method, at] of [['generateKey', 0], ['importKey', 2], ['sign', 0], ['verify', 0]]) {
  const real = subtle[method].bind(subtle)
  subtle[method] = (...args) =>
    hidden.has(nameOf(args[at]))
      ? Promise.reject(new DOMException('This runtime has no ' + nameOf(args[at]) + '.', 'NotSupportedError'))
      : real(...args)
}
const { verifyLog } = await import(workerData.reader)
parentPort.postMessage(await verifyLog(workerData.log, workerData.options))
`

/** `verifyLog` in a worker that cannot check the signatures of `suites`. */
async function verifyWithout(suites: readonly string[], log: readonly Signed[], options: VerifyLogOptions) {
  const hidden = suites.map((suite) => {
    const algorithm = HIDDEN_ALGORITHMS[suite]
    if (algorithm === undefined) throw new Error(`This tool cannot hide the suite ${suite} from a reader.`)
    return algorithm
  })
  const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(LIMITED_READER)), {
    workerData: { hidden, reader: import.meta.resolve('@xpscapes/protocol/keylog'), log, options },
  })
  try {
    return await new Promise<LogResult>((resolve, reject) => {
      worker.once('message', resolve)
      worker.once('error', reject)
    })
  } finally {
    await worker.terminate()
  }
}

// ---------------------------------------------------------------- one case

type CaseIn = {
  id: string
  number: number
  description: string
  /** The key log of each guardian, as far as the reader holds it. */
  guardians: readonly Signed[][]
  /** The key log of the person (not for a merge). */
  log?: readonly Signed[]
  /** For a merge: the trusted copy, the offered copies and the head of the copy that the reader keeps. */
  merge?: { trusted: Signed[]; offered: { source: string; log: Signed[] }[]; keptHead: string }
  allowedWebAuthnRpIds?: string[]
  unsupportedSuites?: string[]
  /** The IDs that the reason must name, beside the fragment of the intent. */
  names?: string[]
  /** True when the last entry must have the number of signatures that section 2.2 of the design gives. */
  rightCount?: boolean
}

const wire = (log: readonly Signed[]) =>
  log.map((entry) => ({ bytesBase64: Buffer.from(entry.bytes).toString('base64'), signatures: [...entry.signatures] }))

/** Runs the reader on a case, compares its answer with the intent, and gives `expected` from the answer. */
async function answer(c: CaseIn, intent: Intent): Promise<Record<string, unknown>> {
  const allowedWebAuthnRpIds = c.allowedWebAuthnRpIds
  const guardianLogs = new Map<string, LogState>()
  for (const log of c.guardians) {
    const checked = await verifyLog(log, { allowedWebAuthnRpIds })
    if (checked.status !== 'valid') throw new Error(`A guardian log is not valid: ${checked.reason}`)
    guardianLogs.set(checked.state.person, checked.state)
  }
  const options: VerifyLogOptions = { guardianLogs, allowedWebAuthnRpIds }
  const needles = (fragment: string) => [fragment, ...(c.names ?? [])]
  const contains = (reason: string, fragment: string) => {
    const lacking = needles(fragment).filter((needle) => !reason.includes(needle))
    if (lacking.length) throw new Error(`The reason "${reason}" lacks ${lacking.map((n) => `"${n}"`).join(', ')}.`)
  }
  if (intent.status === 'merge') {
    const merge = c.merge!
    const copy = async (log: Signed[]) => {
      const checked = await verifyLog(log, options)
      if (checked.status !== 'valid') throw new Error(`A copy is not valid: ${checked.reason}`)
      return checked.state
    }
    const trusted = await copy(merge.trusted)
    const offered = []
    for (const { source, log } of merge.offered) offered.push({ state: await copy(log), source })
    const mine = new Map([[trusted.person, trusted]])
    const merged = mergeLogs(mine, offered)
    const shown = (m: typeof merged) =>
      JSON.stringify({ logs: [...m.logs].map(([p, s]) => [p, s.head]), forked: m.forked })
    if (shown(mergeLogs(mine, offered.toReversed())) !== shown(merged))
      throw new Error('The order of the offered copies changes the merge.')
    const kept = merged.logs.get(trusted.person)
    const fork = merged.forked[0]
    if (
      kept === undefined ||
      fork === undefined ||
      merged.forked.length !== 1 ||
      !fork.kept ||
      fork.person !== trusted.person ||
      fork.at !== intent.at ||
      kept.entries.length !== intent.keptEntries ||
      kept.head !== merge.keptHead
    )
      throw new Error(
        `The merge gives ${shown(merged)}; the intent is ${JSON.stringify(intent)}, kept head ${merge.keptHead}.`,
      )
    contains(fork.reason, intent.reason)
    return {
      keptEntries: kept.entries.length,
      keptHead: kept.head,
      forkedCount: merged.forked.length,
      at: fork.at,
      person: fork.person,
      reasonContains: needles(intent.reason),
    }
  }
  const log = c.log!
  if (c.rightCount) {
    const count = await designCount(log, c.guardians)
    const has = log.at(-1)!.signatures.length
    if (has !== count) throw new Error(`The last entry has ${has} signatures, and the design gives ${count}.`)
  }
  const result =
    c.unsupportedSuites === undefined
      ? await verifyLog(log, options)
      : await verifyWithout(c.unsupportedSuites, log, options)
  const got = JSON.stringify(result.status === 'valid' ? { status: 'valid', head: result.state.head } : result)
  if (intent.status === 'valid') {
    if (result.status !== 'valid') throw new Error(`The reader gives ${got}; the intent is valid.`)
    const reversed = log.map((entry) => ({ bytes: entry.bytes, signatures: entry.signatures.toReversed() }))
    const again = await verifyLog(reversed, options)
    if (again.status !== 'valid' || again.state.head !== result.state.head)
      throw new Error('With its signatures in the other order, the log is not valid.')
    return { status: 'valid', everHadGuardians: hasGuardianHistory(result.state) }
  }
  if (result.status === 'valid' || result.status !== intent.status || result.at !== intent.at)
    throw new Error(`The reader gives ${got}; the intent is ${JSON.stringify(intent)}.`)
  contains(result.reason, intent.reason)
  if (c.unsupportedSuites !== undefined) {
    // The suites are the only cause: a reader that can check them finds the log valid.
    const able = await verifyLog(log, options)
    if (able.status !== 'valid')
      throw new Error(`A reader that can check ${c.unsupportedSuites.join(', ')} gives ${JSON.stringify(able)}.`)
  }
  return { status: result.status, at: result.at, reasonContains: needles(intent.reason) }
}

const cases: unknown[] = []
const failures: string[] = []
const waiting = new Set(Object.keys(INTENT))

async function run(c: CaseIn): Promise<void> {
  const intent = INTENT[c.id]
  if (intent === undefined) throw new Error(`The case ${c.id} has no row in INTENT.`)
  if (!waiting.delete(c.id)) throw new Error(`Two cases have the ID ${c.id}.`)
  let expected: Record<string, unknown>
  try {
    expected = await answer(c, intent)
  } catch (error) {
    failures.push(`${c.id}: ${error instanceof Error ? error.message : String(error)}`)
    return
  }
  const guardianLogs: Record<string, unknown> = {}
  for (const log of c.guardians) guardianLogs[await recordId('keylog1', log[0]!.bytes)] = wire(log)
  cases.push({
    id: c.id,
    number: c.number,
    category: intent.status,
    description: c.description,
    ...(c.allowedWebAuthnRpIds === undefined ? {} : { allowedWebAuthnRpIds: c.allowedWebAuthnRpIds }),
    ...(c.unsupportedSuites === undefined ? {} : { unsupportedSuites: c.unsupportedSuites }),
    expected,
    guardianLogs,
    ...(c.merge === undefined
      ? { log: wire(c.log!) }
      : {
          trusted: wire(c.merge.trusted),
          offered: c.merge.offered.map(({ source, log }) => ({ source, log: wire(log) })),
        }),
  })
}

// ---------------------------------------------------------------- the guardians that many cases share

const A = await plain('guardian A')
const B = await plain('guardian B')
const C = await plain('guardian C')
const [low, high] = [A, B].toSorted(byPerson) as [PlainGuardian, PlainGuardian]

/** Three guardians whose heads hold an Ed25519 key and an xps-mldsa65-ed25519 key, with both suites. */
const pqKeys = [1, 2, 3].map((n) => ({
  ed: key(`pq guardian ${n} ed25519`),
  ml: hybrid65(`pq guardian ${n} ml-dsa-65`),
}))
const pq: Guardian[] = []
for (const [i, { ed, ml }] of pqKeys.entries()) pq.push(await guardian(`pq guardian ${i + 1}`, [ed, ml]))
const pqSigner = (i: number, keys: ('ed' | 'ml')[], g = pq[i]!, at?: number) =>
  signer(
    g,
    keys.map((k) => pqKeys[i]![k]),
    at,
  )

/** A guardian whose head holds a hardware key and a software key, with the suite ssh-ed25519 only. */
const hwKeys = { hard: key('hardware guardian sk', 'sk-ed25519'), soft: key('hardware guardian ed25519') }
const hw = await guardian('hardware guardian', [hwKeys.hard, hwKeys.soft], ['ssh-ed25519'])

// ---------------------------------------------------------------- valid recoveries

{
  const v = await person('case 01', guardianSet(2, ...pq))
  await run({
    id: '01-valid-2-of-3-pq',
    number: 1,
    description:
      'A 2-of-3 guardian set. Each guardian head has the devices ssh-ed25519 and xps-mldsa65-ed25519 and the same two suites. Two guardians sign, each once for each suite, under xpscapes-guardian-recover@1. The added device proves possession under xpscapes-keylog@1.',
    guardians: pq.map((g) => g.log),
    log: [
      v.first,
      await recover(
        'case 01',
        v.first,
        1,
        [pqSigner(0, ['ed', 'ml']), pqSigner(1, ['ed', 'ml'])],
        [key('case 01 new device')],
      ),
    ],
  })
}

{
  // Guardian 1 rotates to a new device after it signs; the recovery pins its inception.
  const later = await rotated(pq[0]!, [key('pq guardian 1 later device')])
  const v = await person('case 02', guardianSet(2, ...pq))
  await run({
    id: '02-valid-pinned-head-after-guardian-rotation',
    number: 2,
    description:
      'As case 1, but guardian 1 rotated after it signed, and its later head no longer holds the devices that signed. The reader holds the newer log of guardian 1, and the recovery pins the older head (its inception).',
    guardians: [later.log, pq[1]!.log, pq[2]!.log],
    log: [
      v.first,
      await recover(
        'case 02',
        v.first,
        1,
        [pqSigner(0, ['ed', 'ml'], later, 0), pqSigner(1, ['ed', 'ml'])],
        [key('case 02 new device')],
      ),
    ],
  })
}

{
  const one = key('pin guardian device 1')
  const g = await rotated(await rotated(await plain('pin guardian'), [one]), [key('pin guardian device 2')])
  const v = await person('case 02b', guardianSet(2, g, A))
  await run({
    id: '02b-valid-pin-of-a-later-guardian-entry',
    number: 2,
    description:
      'Guardian 1 has a key log of three entries, and the reader holds all of them. The recovery pins entry 1 of that log (not the inception and not the head), and the device of entry 1 signs.',
    guardians: [g.log, A.log],
    log: [v.first, await recover('case 02b', v.first, 1, [signer(g, [one], 1), by(A)], [key('case 02b new device')])],
  })
}

{
  const v = await person('case 03', guardianSet(2, hw, B))
  await run({
    id: '03-valid-hardware-floor',
    number: 3,
    description:
      'Guardian 1 head: devices [sk-ssh-ed25519@openssh.com, ssh-ed25519], suites [ssh-ed25519]. Guardian 1 gives the software signature for its suite and one hardware signature for the hardware floor (two slots).',
    guardians: [hw.log, B.log],
    log: [
      v.first,
      await recover(
        'case 03',
        v.first,
        1,
        [signer(hw, [hwKeys.soft, hwKeys.hard]), by(B)],
        [key('case 03 new device')],
      ),
    ],
  })
}

// ---------------------------------------------------------------- the suites, the hardware floor and the namespace

{
  const v = await person('case 04', guardianSet(2, ...pq))
  await run({
    id: '04-invalid-pq-stripping',
    number: 4,
    description:
      'Guardian 1 head suites [ssh-ed25519, xps-mldsa65-ed25519]; guardian 1 signs with its Ed25519 key only. The heads need 5 signatures and the entry has 4, so the count refuses it. Case 4b has the right count.',
    guardians: pq.map((g) => g.log),
    log: [
      v.first,
      await recover(
        'case 04',
        v.first,
        1,
        [pqSigner(0, ['ed']), pqSigner(1, ['ed', 'ml'])],
        [key('case 04 new device')],
      ),
    ],
  })
}

{
  const a = key('stripping guardian ed25519 a')
  const b = key('stripping guardian ed25519 b')
  const g = await guardian('stripping guardian', [a, b, hybrid65('stripping guardian ml-dsa-65')])
  const v = await person('case 04b', guardianSet(2, g, A))
  await run({
    id: '04b-invalid-pq-stripping-with-the-right-count',
    number: 4,
    description:
      'Guardian 1 head: devices [two ssh-ed25519 keys, one xps-mldsa65-ed25519 key], suites [ssh-ed25519, xps-mldsa65-ed25519]. Guardian 1 signs with both Ed25519 keys: two slots, the right count, and no ML-DSA-65 signature.',
    guardians: [g.log, A.log],
    log: [v.first, await recover('case 04b', v.first, 1, [signer(g, [a, b]), by(A)], [key('case 04b new device')])],
    names: [g.person],
    rightCount: true,
  })
}

{
  const v = await person('case 05', guardianSet(2, hw, B))
  await run({
    id: '05-invalid-hardware-floor-missing',
    number: 5,
    description:
      'As case 3, but guardian 1 gives the software signature only. The heads need 4 signatures and the entry has 3, so the count refuses it. Case 5b has the right count.',
    guardians: [hw.log, B.log],
    log: [
      v.first,
      await recover('case 05', v.first, 1, [signer(hw, [hwKeys.soft]), by(B)], [key('case 05 new device')]),
    ],
  })
}

{
  const soft = [key('floor guardian ed25519 1'), key('floor guardian ed25519 2')]
  const g = await guardian('floor guardian', [key('floor guardian sk', 'sk-ed25519'), ...soft], ['ssh-ed25519'])
  const v = await person('case 05b', guardianSet(2, g, A))
  await run({
    id: '05b-invalid-hardware-floor-with-the-right-count',
    number: 5,
    description:
      'Guardian 1 head: devices [one sk-ssh-ed25519@openssh.com key, two ssh-ed25519 keys], suites [ssh-ed25519], so guardian 1 gives 2 signatures. Both come from the software keys: the right count, and no hardware signature.',
    guardians: [g.log, A.log],
    log: [v.first, await recover('case 05b', v.first, 1, [signer(g, soft), by(A)], [key('case 05b new device')])],
    names: [g.person],
    rightCount: true,
  })
}

{
  const v = await person('case 06', guardianSet(2, A, B))
  await run({
    id: '06-invalid-wrong-namespace',
    number: 6,
    description: 'The guardians sign under xpscapes-keylog@1, not under xpscapes-guardian-recover@1.',
    guardians: [A.log, B.log],
    log: [
      v.first,
      await recover('case 06', v.first, 1, [by(A), by(B)], [key('case 06 new device')], {
        guardianNamespace: KEYLOG_NAMESPACE,
      }),
    ],
  })
}

// ---------------------------------------------------------------- one device key, one guardian

const shared = key('shared hardware key', 'sk-ed25519')
{
  const g1 = await guardian('shared key guardian 1', [shared, key('shared key guardian 1 ed25519')], [SK_ED25519])
  const g2 = await guardian('shared key guardian 2', [shared, key('shared key guardian 2 ed25519')], [SK_ED25519])
  const v = await person('case 07', guardianSet(2, g1, g2))
  await run({
    id: '07-invalid-shared-key',
    number: 7,
    description:
      'Guardian 1 and guardian 2 heads both hold the hardware key K, and the only suite of each is sk-ssh-ed25519@openssh.com. K signs for both, with two counters, and no other key of either signs. A key with signatures for two guardians counts for none of them.',
    guardians: [g1.log, g2.log],
    log: [
      v.first,
      await recover(
        'case 07',
        v.first,
        1,
        [signer(g1, [atCounter(shared, 1)]), signer(g2, [atCounter(shared, 2)])],
        [key('case 07 new device')],
      ),
    ],
  })
}

{
  const own1 = key('shared key guardian 1b own', 'sk-ed25519')
  const own2 = key('shared key guardian 2b own', 'sk-ed25519')
  const g1 = await guardian('shared key guardian 1b', [own1, shared])
  const g2 = await guardian('shared key guardian 2b', [own2, shared])
  const v = await person('case 07b and 07c', guardianSet(2, g1, g2))
  await run({
    id: '07b-invalid-shared-key-with-independent',
    number: 7,
    description:
      'Guardian 1 and guardian 2 heads both hold the shared hardware key K and an own hardware key. Guardian 1 signs with K, and guardian 2 signs with its own key. K counts for none of them, so guardian 1 has no signature.',
    guardians: [g1.log, g2.log],
    log: [
      v.first,
      await recover('case 07b', v.first, 1, [signer(g1, [shared]), signer(g2, [own2])], [key('case 07b new device')]),
    ],
    names: [g1.person],
  })
  await run({
    id: '07c-valid-unused-shared-key',
    number: 7,
    description:
      'As case 7b, but each guardian signs with its own key. The shared key K signs nothing, so it changes nothing.',
    guardians: [g1.log, g2.log],
    log: [
      v.first,
      await recover('case 07c', v.first, 1, [signer(g1, [own1]), signer(g2, [own2])], [key('case 07c new device')]),
    ],
  })
}

// ---------------------------------------------------------------- the keys of the person who recovers

{
  const d = key('case 08 device')
  const g = await guardian('case 08 guardian', [d])
  const v = await person('case 08', guardianSet(2, g, B), { devices: [d] })
  await run({
    id: '08-invalid-own-device-key',
    number: 8,
    description:
      'Guardian 1 head holds only D, the device of the first entry of the person, which the recovery removes. D signs as guardian 1. D is not eligible for guardian 1, so its signature fills no slot.',
    guardians: [g.log, B.log],
    log: [v.first, await recover('case 08', v.first, 1, [signer(g, [d]), by(B)], [key('case 08 new device')])],
  })
}

{
  const d = key('case 08b device')
  const g = await guardian('case 08b guardian', [d])
  const set = guardianSet(2, g, B)
  const v = await person('case 08b', set, { devices: [d] })
  const second = await rotation(
    v.first,
    1,
    v.recovery,
    [key('case 08b second device')],
    [key('case 08b second recovery', 'sk-ed25519')],
    { guardians: set },
  )
  await run({
    id: '08b-invalid-device-key-removed-earlier',
    number: 8,
    description:
      'Guardian 1 head holds only D, a past device of the person: a rotation at entry 1 removed it. D signs as guardian 1 in the recovery at entry 2. D is not eligible for guardian 1, so its signature fills no slot.',
    guardians: [g.log, B.log],
    log: [v.first, second, await recover('case 08b', second, 2, [signer(g, [d]), by(B)], [key('case 08b new device')])],
  })
}

{
  const n = key('case 08c new device')
  const g = await guardian('case 08c guardian', [n])
  const v = await person('case 08c', guardianSet(2, g, B))
  await run({
    id: '08c-invalid-device-key-that-the-recovery-adds',
    number: 8,
    description:
      'Guardian 1 head holds only N, the device that the recovery adds. N proves possession, and it also signs as guardian 1. N is a device of the recovery entry, so it is not eligible for guardian 1, and its guardian signature fills no slot.',
    guardians: [g.log, B.log],
    log: [v.first, await recover('case 08c', v.first, 1, [signer(g, [n]), by(B)], [n])],
  })
}

{
  const d = key('case 08d device')
  const g = await guardian('case 08d guardian', [d])
  const v = await person('case 08d', guardianSet(2, g, B), { devices: [d] })
  await run({
    id: '08d-invalid-device-key-that-the-recovery-keeps',
    number: 8,
    description:
      'Guardian 1 head holds only D, a device of the person before and after the recovery: the recovery keeps D and adds a device. D signs as guardian 1. D is not eligible for guardian 1, so its signature fills no slot.',
    guardians: [g.log, B.log],
    log: [v.first, await recover('case 08d', v.first, 1, [signer(g, [d]), by(B)], [d, key('case 08d new device')])],
  })
}

{
  const d = key('case 08e device')
  const own = key('case 08e guardian own')
  const g = await guardian('case 08e guardian', [d, own])
  const v = await person('case 08e', guardianSet(2, g, B), { devices: [d] })
  await run({
    id: '08e-valid-held-device-key-not-used',
    number: 8,
    description:
      'Guardian 1 head holds D, the device of the person, and its own key, with the suite ssh-ed25519. Guardian 1 signs with its own key only. D is not eligible for guardian 1, but a key that a guardian holds and does not use does not make the recovery invalid.',
    guardians: [g.log, B.log],
    log: [v.first, await recover('case 08e', v.first, 1, [signer(g, [own]), by(B)], [key('case 08e new device')])],
  })
}

{
  const r = key('case 09 recovery', 'sk-ed25519')
  const g = await guardian('case 09 guardian', [r])
  const set = guardianSet(2, g, B)
  const v = await person('case 09', set, { recovery: r })
  const second = await rotation(v.first, 1, r, v.devices, [key('case 09 second recovery', 'sk-ed25519')], {
    guardians: set,
  })
  await run({
    id: '09-invalid-own-rotation-key',
    number: 9,
    description:
      'Guardian 1 head holds only R, the hardware key that the rotation at entry 1 of the person reveals. R signs as guardian 1 in the recovery at entry 2. R is not eligible for guardian 1, so its signature fills no slot.',
    guardians: [g.log, B.log],
    log: [v.first, second, await recover('case 09', second, 2, [signer(g, [r]), by(B)], [key('case 09 new device')])],
  })
}

{
  const r = key('case 09b recovery')
  const own = key('case 09b guardian own')
  const g = await guardian('case 09b guardian', [r, own])
  const set = guardianSet(2, g, B)
  const v = await person('case 09b', set, { recovery: r })
  const second = await rotation(v.first, 1, r, v.devices, [key('case 09b second recovery', 'sk-ed25519')], {
    guardians: set,
  })
  await run({
    id: '09b-valid-held-rotation-key-not-used',
    number: 9,
    description:
      'Guardian 1 head holds R, the software key that the rotation at entry 1 of the person reveals, and its own key, with the suite ssh-ed25519. Guardian 1 signs with its own key only in the recovery at entry 2. R is not eligible for guardian 1, but holding it does not make the recovery invalid.',
    guardians: [g.log, B.log],
    log: [
      v.first,
      second,
      await recover('case 09b', second, 2, [signer(g, [own]), by(B)], [key('case 09b new device')]),
    ],
  })
}

// ---------------------------------------------------------------- passkeys, copies and slots

{
  const p = passkey('passkey guardian passkey')
  const g = await guardian('passkey guardian', [p])
  const v = await person('case 10', guardianSet(2, g, B))
  await run({
    id: '10-invalid-passkey-guardian',
    number: 10,
    description:
      'Guardian 1 head has the device and suite webauthn-sk-ecdsa-sha2-nistp256@openssh.com, which does not allow recovery. Guardian 1 signs with its passkey. The reader allows the RP ID localhost.',
    allowedWebAuthnRpIds: ['localhost'],
    guardians: [g.log, B.log],
    log: [v.first, await recover('case 10', v.first, 1, [signer(g, [p]), by(B)], [key('case 10 new device')])],
    names: [g.person],
  })
}

{
  const v = await person('case 11', guardianSet(2, A, B))
  const entry = await recover('case 11', v.first, 1, [by(A), by(B)], v.devices)
  await run({
    id: '11-invalid-duplicate-signature-text',
    number: 11,
    description:
      'The recovery keeps the devices. The good signature text of guardian A is in both slots, and guardian B gives no signature.',
    guardians: [A.log, B.log],
    log: [v.first, { bytes: entry.bytes, signatures: [entry.signatures[0]!, entry.signatures[0]!] }],
  })
}

{
  const v = await person('case 12', guardianSet(2, A, B))
  const entry = await recover('case 12', v.first, 1, [by(A), by(B)], v.devices)
  const stranger = key('case 12 stranger').sign(entry.bytes, GUARDIAN_RECOVERY_NAMESPACE)
  await run({
    id: '12-invalid-junk-extra-slot',
    number: 12,
    description:
      'The recovery keeps the devices. Each guardian signs, and one more good signature under xpscapes-guardian-recover@1, of a key that no guardian holds, is in an extra slot.',
    guardians: [A.log, B.log],
    log: [v.first, { bytes: entry.bytes, signatures: [...entry.signatures, stranger] }],
  })
}

// ---------------------------------------------------------------- the guardian set and its threshold

{
  const v = await person('case 13', guardianSet(2, A, B))
  await run({
    id: '13-invalid-not-a-member',
    number: 13,
    description:
      'The guardian set has guardians A and B. Guardian C, who is not a member, signs with guardian B. The reader holds the logs of all three.',
    guardians: [A.log, B.log, C.log],
    log: [v.first, await recover('case 13', v.first, 1, [by(C), by(B)], v.devices)],
    names: [C.person],
  })
}

{
  const v = await person('case 14', guardianSet(2, ...pq))
  await run({
    id: '14-invalid-below-threshold',
    number: 14,
    description:
      'One signer for a 2-of-3 guardian set. guardianSigners has at least 2 items, so the form refuses the entry. Case 14b tests the threshold with a list of the right form.',
    guardians: pq.map((g) => g.log),
    log: [v.first, await recover('case 14', v.first, 1, [pqSigner(0, ['ed', 'ml'])], v.devices)],
  })
}

{
  const v = await person('case 14b', guardianSet(3, A, B, C))
  await run({
    id: '14b-invalid-threshold-with-the-right-count',
    number: 14,
    description:
      'A 3-of-3 guardian set. Guardians A and B sign, each with the right signatures, and the added device proves possession: the form and the count are right, and only the threshold is not met.',
    guardians: [A.log, B.log, C.log],
    log: [v.first, await recover('case 14b', v.first, 1, [by(A), by(B)], [key('case 14b new device')])],
    rightCount: true,
  })
}

{
  const v = await person('case 15')
  await run({
    id: '15-invalid-no-guardian-set',
    number: 15,
    description: 'The entry before has no guardian set. Guardians A and B sign the recovery.',
    guardians: [A.log, B.log],
    log: [v.first, await recover('case 15', v.first, 1, [by(A), by(B)], v.devices)],
  })
}

// ---------------------------------------------------------------- the form of guardianSigners

{
  const v = await person('case 16', guardianSet(2, A, B))
  await run({
    id: '16-invalid-form-unsorted-signers',
    number: 16,
    description:
      'guardianSigners is not sorted by person: the higher person ID comes first. Each guardian signs, so only the order is wrong.',
    guardians: [A.log, B.log],
    log: [
      v.first,
      raw({ ...(await recoveryFields('case 16', v)), guardianSigners: [pinned(high), pinned(low)] }, [
        [high.device, GUARDIAN_RECOVERY_NAMESPACE],
        [low.device, GUARDIAN_RECOVERY_NAMESPACE],
      ]),
    ],
  })
}

{
  const hard = key('duplicate signer guardian sk', 'sk-ed25519')
  const g = await guardian('duplicate signer guardian', [hard])
  const v = await person('case 16b', guardianSet(2, g, B))
  await run({
    id: '16b-invalid-form-duplicate-signer',
    number: 16,
    description:
      'guardianSigners names guardian 1 twice. The hardware key of guardian 1 signs twice, with two counters, so each named item has its signature.',
    guardians: [g.log, B.log],
    log: [
      v.first,
      raw({ ...(await recoveryFields('case 16b', v)), guardianSigners: [pinned(g), pinned(g)] }, [
        [atCounter(hard, 1), GUARDIAN_RECOVERY_NAMESPACE],
        [atCounter(hard, 2), GUARDIAN_RECOVERY_NAMESPACE],
      ]),
    ],
  })
}

{
  const v = await person('case 16c', guardianSet(2, A, B))
  await run({
    id: '16c-invalid-form-signer-with-a-third-field',
    number: 16,
    description:
      'The first item of guardianSigners has a third field, role. The items are sorted by person, and each guardian signs.',
    guardians: [A.log, B.log],
    log: [
      v.first,
      raw(
        {
          ...(await recoveryFields('case 16c', v)),
          guardianSigners: [{ ...pinned(low), role: 'friend' }, pinned(high)],
        },
        [
          [low.device, GUARDIAN_RECOVERY_NAMESPACE],
          [high.device, GUARDIAN_RECOVERY_NAMESPACE],
        ],
      ),
    ],
  })
}

{
  const v = await person('case 16d', guardianSet(2, A, B))
  await run({
    id: '16d-invalid-form-signer-as-a-bare-string',
    number: 16,
    description:
      'guardianSigners holds the person IDs as bare strings, sorted. The head of each guardian is its inception, whose ID is the person ID, and each guardian signs.',
    guardians: [A.log, B.log],
    log: [
      v.first,
      raw({ ...(await recoveryFields('case 16d', v)), guardianSigners: [low.person, high.person] }, [
        [low.device, GUARDIAN_RECOVERY_NAMESPACE],
        [high.device, GUARDIAN_RECOVERY_NAMESPACE],
      ]),
    ],
  })
}

// ---------------------------------------------------------------- the fields of each kind of entry

{
  const v = await person('case 17', guardianSet(2, A, B))
  await run({
    id: '17-invalid-reveals-on-guardian-rotation',
    number: 17,
    description:
      'A guardian rotation with a reveals field that names the committed rotation key of the person. Each guardian signs.',
    guardians: [A.log, B.log],
    log: [
      v.first,
      raw(
        {
          ...(await recoveryFields('case 17', v)),
          reveals: [v.recovery.publicKey],
          guardianSigners: [pinned(low), pinned(high)],
        },
        [
          [low.device, GUARDIAN_RECOVERY_NAMESPACE],
          [high.device, GUARDIAN_RECOVERY_NAMESPACE],
        ],
      ),
    ],
  })
}

{
  const v = await person('case 17b', guardianSet(2, A, B))
  await run({
    id: '17b-invalid-signers-on-rotation',
    number: 17,
    description:
      'A rotation (kind rotation) that reveals the committed rotation key and also has guardianSigners. The revealed key signs.',
    guardians: [A.log, B.log],
    log: [
      v.first,
      raw(
        {
          ...(await recoveryFields('case 17b', v)),
          kind: 'rotation',
          reveals: [v.recovery.publicKey],
          guardianSigners: [pinned(low), pinned(high)],
        },
        [[v.recovery, KEYLOG_NAMESPACE]],
      ),
    ],
  })
}

{
  const d = key('case 17c device')
  await run({
    id: '17c-invalid-signers-on-inception',
    number: 17,
    description: 'An inception that has guardianSigners. Its device signs.',
    guardians: [A.log, B.log],
    log: [
      raw(
        {
          v: KEYLOG_VERSION,
          kind: 'inception',
          seq: 0,
          previous: null,
          devices: [d.publicKey],
          next: [await commitment(key('case 17c recovery', 'sk-ed25519').publicKey)],
          retain: [],
          suites: ['ssh-ed25519'],
          guardianSigners: [pinned(low), pinned(high)],
        },
        [[d, KEYLOG_NAMESPACE]],
      ),
    ],
  })
}

{
  const v = await person('case 18', guardianSet(2, A, B))
  const anchor = {
    id: await recordId('stmt1', Buffer.from('a record that a guardian rotation anchors')),
    slot: 'slot1:' + sha('sha256', 'the slot of that record').toString('hex'),
  }
  await run({
    id: '18-invalid-anchors-on-guardian-rotation',
    number: 18,
    description: 'A guardian rotation with an anchors field. Each guardian signs.',
    guardians: [A.log, B.log],
    log: [v.first, await recover('case 18', v.first, 1, [by(A), by(B)], v.devices, { anchors: [anchor] })],
  })
}

// ---------------------------------------------------------------- the reader lacks a guardian log or a suite

{
  const v = await person('case 19', guardianSet(2, A, B))
  await run({
    id: '19-cannot-verify-missing-guardian-log',
    number: 19,
    description: 'Guardians A and B sign. The reader has no key log of guardian A.',
    guardians: [B.log],
    log: [v.first, await recover('case 19', v.first, 1, [by(A), by(B)], v.devices)],
    names: [A.person],
  })
}

{
  const v = await person('case 19b', guardianSet(3, A, B, C))
  const [first, middle, last] = [A, B, C].toSorted(byPerson) as [PlainGuardian, PlainGuardian, PlainGuardian]
  await run({
    id: '19b-cannot-verify-two-missing-guardian-logs',
    number: 19,
    description:
      'A 3-of-3 recovery. The reader holds only the key log of the middle guardian in the order of the person IDs. One answer names both missing guardians.',
    guardians: [middle.log],
    log: [v.first, await recover('case 19b', v.first, 1, [by(A), by(B), by(C)], [key('case 19b new device')])],
    names: [first.person, last.person],
  })
}

{
  const older = await plain('behind guardian')
  const later = key('behind guardian device 1')
  const newer = await rotated(older, [later])
  const v = await person('case 20', guardianSet(2, older, B))
  await run({
    id: '20-cannot-verify-guardian-head-behind',
    number: 20,
    description:
      'Guardian 1 rotated, and the recovery pins its newer head, whose device signs. The reader holds only the inception of guardian 1: it is behind.',
    guardians: [older.log, B.log],
    log: [v.first, await recover('case 20', v.first, 1, [signer(newer, [later]), by(B)], v.devices)],
    names: [older.person],
  })
}

{
  const m = hybrid65('unsupported suite guardian ml-dsa-65')
  const g = await guardian('unsupported suite guardian', [m])
  const v = await person('case 21', guardianSet(2, g, B))
  await run({
    id: '21-cannot-verify-unsupported-suite',
    number: 21,
    description:
      'Guardian 1 head has the device and suite xps-mldsa65-ed25519, and guardian 1 signs with it. The reader of this case cannot check xps-mldsa65-ed25519 (unsupportedSuites), and it holds the guardian logs after a check by a reader that can. A reader that can check the suite finds the recovery valid.',
    unsupportedSuites: [XPS_MLDSA65_ED25519],
    guardians: [g.log, B.log],
    log: [v.first, await recover('case 21', v.first, 1, [signer(g, [m]), by(B)], [key('case 21 new device')])],
  })
}

// ---------------------------------------------------------------- a rotation and a recovery at one entry

{
  const v = await person('merge', guardianSet(2, A, B))
  const owner = await rotation(
    v.first,
    1,
    v.recovery,
    [key('merge owner device')],
    [key('merge owner recovery', 'sk-ed25519')],
  )
  const guardians = await recover('merge guardians', v.first, 1, [by(A), by(B)], [key('merge guardians device')])
  const ownerId = await recordId('keylog1', owner.bytes)
  const guardiansId = await recordId('keylog1', guardians.bytes)
  const names = [v.id, ownerId, guardiansId]
  await run({
    id: '22-merge-trusted-prefix-both-offered',
    number: 22,
    description:
      'The reader trusts entry 0. It is offered the rotation of the person at entry 1 (node-a) and a guardian rotation at entry 1 (node-b). The reader keeps entry 0, freezes the log, and says how to leave the freeze.',
    guardians: [A.log, B.log],
    merge: {
      trusted: [v.first],
      offered: [
        { source: 'node-a', log: [v.first, owner] },
        { source: 'node-b', log: [v.first, guardians] },
      ],
      keptHead: v.id,
    },
    names,
  })
  await run({
    id: '23-merge-trusted-owner-offered-guardian',
    number: 23,
    description:
      'The reader trusts entries 0 and 1, the rotation of the person. It is offered a guardian rotation at entry 1 (node-b). The reader keeps its copy and gives the conflict text.',
    guardians: [A.log, B.log],
    merge: { trusted: [v.first, owner], offered: [{ source: 'node-b', log: [v.first, guardians] }], keptHead: ownerId },
    names,
  })
  await run({
    id: '24-merge-trusted-guardian-offered-owner',
    number: 24,
    description:
      'The reader trusts entries 0 and 1, a guardian rotation. It is offered the rotation of the person at entry 1 (node-a). The reader keeps its copy and gives the conflict text.',
    guardians: [A.log, B.log],
    merge: {
      trusted: [v.first, guardians],
      offered: [{ source: 'node-a', log: [v.first, owner] }],
      keptHead: guardiansId,
    },
    names,
  })
}

// ---------------------------------------------------------------- the bounds of a guardian set

const roster: PlainGuardian[] = []
for (let n = 1; n <= MAX_ENTRY_GUARDIANS + 1; n++) roster.push(await plain(`roster guardian ${n}`))
const sixteen = roster.slice(0, MAX_ENTRY_GUARDIANS).toSorted(byPerson)

{
  const v = await person('roster of 2', guardianSet(2, A, B))
  await run({
    id: '25a-valid-roster-of-2',
    number: 25,
    description: 'A guardian set of 2 members (the minimum) with threshold 2. Both members sign.',
    guardians: [A.log, B.log],
    log: [v.first, await recover('roster of 2', v.first, 1, [by(A), by(B)], [key('roster of 2 new device')])],
  })
}

{
  const v = await person('roster of 16', guardianSet(2, ...sixteen))
  const two = [sixteen[0]!, sixteen.at(-1)!]
  await run({
    id: '25b-valid-roster-of-16-threshold-2',
    number: 25,
    description:
      'A guardian set of 16 members (the maximum) with threshold 2 (the minimum). The first and the last member in the order of the person IDs sign.',
    guardians: two.map((g) => g.log),
    log: [v.first, await recover('roster of 16', v.first, 1, two.map(by), [key('roster of 16 new device')])],
  })
}

{
  const v = await person('roster of 16 all', guardianSet(MAX_ENTRY_GUARDIANS, ...sixteen))
  await run({
    id: '25c-valid-roster-of-16-threshold-16',
    number: 25,
    description:
      'A guardian set of 16 members with threshold 16. All 16 sign, so guardianSigners has 16 items (the maximum).',
    guardians: sixteen.map((g) => g.log),
    log: [
      v.first,
      await recover('roster of 16 all', v.first, 1, sixteen.map(by), [key('roster of 16 all new device')]),
    ],
  })
}

for (const [id, label, set, description] of [
  ['25d-invalid-roster-of-1', 'roster of 1', guardianSet(1, A), 'The first entry names a guardian set of 1 member.'],
  [
    '25e-invalid-roster-of-17',
    'roster of 17',
    guardianSet(2, ...roster),
    'The first entry names a guardian set of 17 members.',
  ],
  [
    '25f-invalid-roster-threshold-1',
    'roster threshold 1',
    guardianSet(1, A, B),
    'The first entry names a guardian set of 2 members with threshold 1.',
  ],
  [
    '25g-invalid-roster-threshold-above-members',
    'roster threshold 3 of 2',
    guardianSet(3, A, B),
    'The first entry names a guardian set of 2 members with threshold 3.',
  ],
] as const) {
  const v = await person(label, set)
  await run({ id, number: 25, description, guardians: [], log: [v.first] })
}

{
  const v = await person('roster 17 signers', guardianSet(2, ...sixteen))
  await run({
    id: '25h-invalid-17-guardian-signers',
    number: 25,
    description:
      'guardianSigners has 17 items, one above the maximum: the 16 members and one guardian that is not a member. Each of them signs.',
    guardians: [],
    log: [v.first, await recover('roster 17 signers', v.first, 1, roster.map(by), v.devices)],
  })
}

// ---------------------------------------------------------------- the file

for (const id of waiting) failures.push(`${id}: INTENT has this row, but no case has this ID.`)
if (failures.length) {
  process.stderr.write(
    `${failures.length} cases do not get the answer of their intent. The tool wrote nothing.\n` +
      failures.map((failure) => `- ${failure}\n`).join(''),
  )
  process.exitCode = 1
} else {
  const file = {
    version: 1,
    about:
      'Guardian recovery of key logs (an entry of kind guardian-rotation). Each case holds the key log of one person (`log`), or for a merge (`category` merge) a trusted copy (`trusted`) and offered copies (`offered`), and the key logs of the guardians that the reader holds (`guardianLogs`, under the ID of each guardian). Each entry is the base64 of its csexp1 bytes with its signature texts. A reader checks each guardian log with verifyLog, then checks `log` with these logs; for a merge it checks each copy, then merges the offered copies into the trusted copy (mergeLogs). `allowedWebAuthnRpIds` is the list of RP IDs for both checks. `unsupportedSuites` names suites whose signatures the reader of `log` cannot check: a signature that the reader cannot check gives cannot-verify. The guardian logs of such a case are checked by a reader that can check each suite. `expected` gives the status, the entry that the reader refuses (`at`) and texts that its reason contains; a valid case gives `everHadGuardians`; a merge gives the length and the head of the log that the reader keeps, the number of forks, and the person, the entry and texts of the reason of the fork. Guardians sign under `namespace`, and each added device proves possession under `keylogNamespace`. A guardian set has 2 to 16 members and a threshold of 2 to the number of members (`rosterBounds`). `number` groups the cases by rule; number 25 holds the bounds of a guardian set.',
    namespace: GUARDIAN_RECOVERY_NAMESPACE,
    keylogNamespace: KEYLOG_NAMESPACE,
    // The lower bounds of a guardian set and of its threshold are 2 (keylog.ts has them as numbers only).
    rosterBounds: { minMembers: 2, maxMembers: MAX_ENTRY_GUARDIANS, minThreshold: 2 },
    cases,
  }
  const text = JSON.stringify(file, null, 2) + '\n'
  if (process.argv.includes('--write')) {
    const out = join(
      import.meta.dirname,
      '..',
      '..',
      '..',
      'packages',
      'protocol',
      'test-vectors',
      'guardian-rotation-v1.json',
    )
    writeFileSync(out, text)
    process.stdout.write(`${cases.length} cases, written to ${out}. Format the file with oxfmt.\n`)
  } else {
    process.stdout.write(text)
  }
}
