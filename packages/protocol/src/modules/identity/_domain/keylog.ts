import { compareUtf8 } from '../../canonical/_domain/canonical.ts'
import { decodeRecord, encodeRecord, hex, recordId, type Value } from '../../release/_domain/record.ts'
import {
  readPublicKey,
  signatureEnvelope,
  strictBase64,
  verifySignature,
  XPSCAPES_APPLICATION,
  type Policy,
} from './sshsig.ts'
import { isHardwareSuite, isPasskeySuite, suiteInfo, suiteStrength, suiteTypeOf } from './suites.ts'

/**
 * The key log of a person: a chain of signed `v: 2` entries that says which device keys speak for the person.
 *
 * - The first entry names the first device keys. The ID of the person is the hash of that entry, so it never
 *   depends on a host, a name or a key that can be lost.
 * - Device keys sign content only. They can never change the log.
 * - Each entry commits to the next rotation keys by their SHA-384 hash. To change the log, the person reveals
 *   at least `nextThreshold` (default 1) of them covering `nextRequiredSuites` and signs with each revealed key.
 *   A thief of a device cannot rotate: the rotation key was never on the device. A key that any entry had as a
 *   device can never rotate the log, and a key that rotated the log can never be a device. A removed device is
 *   permanently revoked and can never be added again.
 * - Each device key of the first entry signs it. A rotation is signed by each rotation key that it reveals and by
 *   each device key that it adds, so a log can name only a device that the person holds. Each list in a `v: 2`
 *   entry is strictly ascending by UTF-8 bytes (`compareUtf8`), guaranteeing distinctness and one canonical entry ID.
 * - Narrow WebAuthn passkeys are isolated: they never mix with FIDO2 hardware keys, cannot replace hardware keys,
 *   cannot be used in `reveals`, `nextRequiredSuites`, or `anchors`, and fail closed unless `allowedWebAuthnRpIds`
 *   explicitly permits their RP ID.
 * - A rotation entry can anchor records: the person approves each of them with the rotation key(s). The first
 *   anchor of an ID counts. `signerAt` never reads anchors, so a device removal never touches an approval.
 */

export const KEYLOG_VERSION = 2
export const KEYLOG_NAMESPACE = 'xpscapes-keylog@1'
export const GUARDIAN_RECOVERY_NAMESPACE = 'xpscapes-guardian-recover@1'

/** One pinned guardian signer: the guardian's key log ID and the entry ID pinned at signing time. */
export type GuardianSigner = {
  /** Key log ID (`keylog1:<64 lowercase hex>`). */
  person: string
  /** Pinned entry ID (`keylog1:<64 lowercase hex>`) in that guardian's verified key log. */
  keylog: string
}

/** One hardware maker attestation item attached to an added `attestedCapable` device key. */
export type AttestationItem = {
  readonly key: string
  readonly format: 'ssh-sk-attest-v01'
  readonly blobBase64: string
  readonly intermediatesBase64?: readonly string[]
}

/** One approval: the ID of a record and its slot, the place that the record takes (see `rotation.ts`). */
export type Anchor = { id: string; slot: string }

/** Optional social guardian recovery set on a `v: 2` key log entry. */
export type Guardians = {
  /** Safe integer `2 <= threshold <= members.length`. */
  threshold: number
  /** Key log IDs (`keylog1:...`), `2 <= members.length <= MAX_ENTRY_GUARDIANS`, strictly ascending UTF-8. */
  members: string[]
}

/** Plain-English consent notice to display whenever guardians are configured. */
export const GUARDIAN_CONSENT_WARNING =
  'Guardians who agree can replace every key in your identity at once. ' +
  'The only defense is your own recovery key used in time, which freezes the account on a fork.'

export type Entry = {
  v: 2
  kind: 'inception' | 'rotation' | 'guardian-rotation'
  seq: number
  /** The ID of the entry before. None for the first one. */
  previous: string | null
  /** The device keys after this entry, as `.pub` lines with no comment, strictly ascending UTF-8. */
  devices: string[]
  /** `sha384:` and the hash of each next rotation key blob, strictly ascending UTF-8. May be empty only when `guardians` is set. */
  next: string[]
  /** For a rotation that removes devices: the statements of those devices that the person keeps, strictly ascending UTF-8. */
  retain: string[]
  /** The suite IDs that a statement needs, one signature for each, strictly ascending UTF-8. */
  suites: string[]
  /** For a rotation: the revealed rotation keys that the entry before committed to, strictly ascending UTF-8. */
  reveals?: string[]
  /** Optional social guardian set for the next guardian rotation. */
  guardians?: Guardians
  /** For a guardian-rotation: pinned guardian signers `{ person, keylog }`, strictly ascending UTF-8 by `person`. */
  guardianSigners?: GuardianSigner[]
  /** Optional multi-reveal threshold: safe integer `2 <= nextThreshold <= next.length`. Omitted when 1 or `next.length < 2`. */
  nextThreshold?: number
  /** Optional required recovery suites for the next rotation, strictly ascending UTF-8. Omitted when empty. */
  nextRequiredSuites?: string[]
  /** Optional hardware maker attestations for added devices of this entry, strictly ascending by `key`. */
  attestations?: AttestationItem[]
  /**
   * The records that the person approves with the rotation key(s) of this entry, strictly ascending by `id`.
   * Absent on `inception`, on entries anchoring nothing, and on any entry holding a WebAuthn passkey.
   */
  anchors?: Anchor[]
}

/** A key log holds at most this number of entries, for all projects of the person. */
export const MAX_LOG_ENTRIES = 128
/** One entry anchors at most this number of records. */
export const MAX_ANCHORS = 64
/** The bytes of one entry are at most this long. */
export const MAX_ENTRY_BYTES = 65536
/** One entry names at most this number of device keys. */
export const MAX_ENTRY_DEVICES = 16
/** One entry names at most this number of next rotation keys. */
export const MAX_ENTRY_NEXT = 16
/** One entry names at most this number of social guardians. */
export const MAX_ENTRY_GUARDIANS = 16
/** One entry names at most this number of suites. */
export const MAX_ENTRY_SUITES = 6
/** One entry has at most this number of signatures (pre-decode DoS cap). */
export const MAX_ENTRY_SIGNATURES = 112
/** A rotation entry has at most this number of signatures (up to 16 reveals + 16 added devices). */
export const MAX_ROTATION_SIGNATURES = 32
/** One signature of an entry (its armored text) has at most this number of characters. */
export const MAX_SIGNATURE_TEXT = 32768
/** Sum of all signature texts in one entry (1 MiB), enforced before any decode or crypto check. */
export const MAX_ENTRY_SIGNATURE_TEXT_TOTAL = 1_048_576
/** One entry carries at most this number of hardware attestation items. */
export const MAX_ATTESTATIONS = 16
export const MAX_ATTESTATION_BLOB_BYTES = 8192
export const MAX_ATTESTATION_INTERMEDIATE_BYTES = 4096
export const MAX_ATTESTATION_INTERMEDIATES = 2

const KEYLOG_ID = /^keylog1:[0-9a-f]{64}$/
const COMMITMENT = /^sha384:[0-9a-f]{96}$/
const STATEMENT = /^stmt1:[0-9a-f]{64}$/
const SLOT = /^slot1:[0-9a-f]{64}$/

const BASE_KEYS: readonly string[] = ['v', 'kind', 'seq', 'previous', 'devices', 'next', 'retain', 'suites']
const ALLOWED_KEYS = new Set([
  ...BASE_KEYS,
  'reveals',
  'guardians',
  'guardianSigners',
  'nextThreshold',
  'nextRequiredSuites',
  'attestations',
  'anchors',
])

const FORM_ERROR = 'The entry does not have the fields of a key log entry.'

export type Signed = { bytes: Uint8Array; signatures: string[] }

export type VerifyLogOptions = {
  /** Allowed WebAuthn RP IDs. Defaults to `[]` (fail-closed). */
  readonly allowedWebAuthnRpIds?: readonly string[]
  /**
   * Optional offline verified logs for guardian key log IDs.
   * Required when verifying a `guardian-rotation` entry; missing or incomplete entries fail closed with `cannot-verify`.
   */
  readonly guardianLogs?: ReadonlyMap<string, LogState>
  /**
   * Optional offline hardware attestation verifier hook.
   * When omitted, any entry carrying `attestations` returns `cannot-verify` (fail-closed).
   */
  readonly verifyAttestation?: (
    item: AttestationItem,
    context: { readonly previous: string | null; readonly seq: number },
  ) => Promise<'valid' | 'invalid' | 'unrecognized-root' | 'cannot-verify'>
}

export type LogState = {
  person: string
  head: string
  entries: { id: string; entry: Entry }[]
  /** True iff any entry `0..head` had guardian metadata or used guardian recovery. */
  readonly everHadGuardians?: boolean
  /** Canonical `keyLine`s of hardware devices whose attestation verified against a pinned vendor root. */
  readonly attestedDevices?: ReadonlySet<string>
  /** Canonical `keyLine`s whose attestation was well-formed but chained to an unrecognized root CA. */
  readonly unrecognizedAttestations?: ReadonlySet<string>
}

export type LogResult =
  | { status: 'valid'; state: LogState }
  | { status: 'invalid'; at: number; reason: string }
  | {
      status: 'cannot-verify'
      at: number
      reason: string
      /** The guardians whose key log, or whose pinned entry, this reader does not have. */
      missingGuardians?: readonly string[]
    }

/**
 * True iff an entry `0..head` of the log names guardians or is a guardian recovery. It reads the entries, never only
 * the flag `everHadGuardians`, so a state that a caller built without the flag cannot hide its guardians.
 */
export function hasGuardianHistory(state: LogState): boolean {
  return (
    state.everHadGuardians === true ||
    state.entries.some(({ entry }) => entry.guardians !== undefined || entry.kind === 'guardian-rotation')
  )
}

/** The keys with items for two or more persons (one device key, one person). */
function sharedKeysOf(items: readonly { person: string; key: string }[]): Set<string> {
  const persons = new Map<string, Set<string>>()
  for (const { person, key } of items) persons.set(key, (persons.get(key) ?? new Set()).add(person))
  return new Set([...persons].filter(([, who]) => who.size > 1).map(([key]) => key))
}

/** True iff `key` is an `attestedCapable` hardware device with verified attestation in `state` (`custodyTier === 3`). */
export function isDeviceAttested(state: LogState, key: string): boolean {
  return suiteStrength(key, { attested: state.attestedDevices?.has(key) === true })?.custodyTier === 3
}

/** The commitment to a rotation key: its blob hashed with SHA-384. */
export async function commitment(publicKey: string): Promise<string> {
  return 'sha384:' + (await hex('SHA-384', readPublicKey(publicKey).blob))
}

/** A `.pub` line with no comment: the form of a key in a log. */
export function keyLine(publicKey: string): string {
  const { type, blob } = readPublicKey(publicKey)
  return type + ' ' + btoa(String.fromCharCode(...blob))
}

/** The bytes of an entry. Optional fields whose value is `undefined` are omitted. */
export function encodeEntry(entry: Entry): Uint8Array {
  const record: Record<string, unknown> = {
    v: entry.v,
    kind: entry.kind,
    seq: entry.seq,
    previous: entry.previous,
    devices: entry.devices,
    next: entry.next,
    retain: entry.retain,
    suites: entry.suites,
  }
  if (entry.reveals !== undefined) record.reveals = entry.reveals
  if (entry.guardians !== undefined) {
    record.guardians = { threshold: entry.guardians.threshold, members: entry.guardians.members }
  }
  if (entry.guardianSigners !== undefined) {
    record.guardianSigners = entry.guardianSigners.map((signer) => ({
      person: signer.person,
      keylog: signer.keylog,
    }))
  }
  if (entry.nextThreshold !== undefined) record.nextThreshold = entry.nextThreshold
  if (entry.nextRequiredSuites !== undefined) record.nextRequiredSuites = entry.nextRequiredSuites
  if (entry.attestations !== undefined) {
    record.attestations = entry.attestations.map((item) => {
      const out: Record<string, unknown> = {
        key: item.key,
        format: item.format,
        blobBase64: item.blobBase64,
      }
      if (item.intermediatesBase64 !== undefined) out.intermediatesBase64 = item.intermediatesBase64
      return out
    })
  }
  if (entry.anchors !== undefined) record.anchors = entry.anchors
  return encodeRecord(record as unknown as Value)
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const strings = (list: unknown): list is string[] => Array.isArray(list) && list.every((x) => typeof x === 'string')

/** Strictly ascending by UTF-8 bytes (`compareUtf8`), so also distinct. */
const ascending = (list: readonly string[]) => list.every((x, i) => i === 0 || compareUtf8(list[i - 1]!, x) < 0)

function anchorList(value: unknown): boolean {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_ANCHORS) return false
  for (const item of value as unknown[]) {
    if (!isRecord(item) || Object.keys(item).length !== 2) return false
    const { id, slot } = item
    if (typeof id !== 'string' || !STATEMENT.test(id) || typeof slot !== 'string' || !SLOT.test(slot)) return false
  }
  return ascending((value as Anchor[]).map((item) => item.id))
}

function attestationList(value: unknown): boolean {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_ATTESTATIONS) return false
  for (const item of value as unknown[]) {
    if (!isRecord(item)) return false
    const keys = Object.keys(item)
    const hasIntermediates = Object.hasOwn(item, 'intermediatesBase64')
    if (keys.length !== (hasIntermediates ? 4 : 3)) return false
    if (typeof item.key !== 'string' || item.format !== 'ssh-sk-attest-v01' || typeof item.blobBase64 !== 'string')
      return false
    const blob = strictBase64(item.blobBase64)
    if (blob === undefined || blob.length < 1 || blob.length > MAX_ATTESTATION_BLOB_BYTES) return false
    if (hasIntermediates) {
      const intermediates = item.intermediatesBase64
      if (
        !Array.isArray(intermediates) ||
        intermediates.length < 1 ||
        intermediates.length > MAX_ATTESTATION_INTERMEDIATES
      )
        return false
      for (const cert of intermediates as unknown[]) {
        if (typeof cert !== 'string') return false
        const der = strictBase64(cert)
        if (der === undefined || der.length < 1 || der.length > MAX_ATTESTATION_INTERMEDIATE_BYTES) return false
      }
    }
  }
  return ascending((value as AttestationItem[]).map((item) => item.key))
}

function guardianSet(value: unknown): boolean {
  if (!isRecord(value) || Object.keys(value).length !== 2) return false
  if (!Object.hasOwn(value, 'threshold') || !Object.hasOwn(value, 'members')) return false
  const { threshold, members } = value
  if (
    !strings(members) ||
    members.length < 2 ||
    members.length > MAX_ENTRY_GUARDIANS ||
    !members.every((id) => KEYLOG_ID.test(id)) ||
    !ascending(members)
  )
    return false
  return (
    typeof threshold === 'number' && Number.isSafeInteger(threshold) && threshold >= 2 && threshold <= members.length
  )
}

function guardianSignerList(value: unknown): boolean {
  if (!Array.isArray(value) || value.length < 2 || value.length > MAX_ENTRY_GUARDIANS) return false
  const people: string[] = []
  for (const item of value as unknown[]) {
    if (!isRecord(item) || Object.keys(item).length !== 2) return false
    if (!Object.hasOwn(item, 'person') || !Object.hasOwn(item, 'keylog')) return false
    const { person, keylog } = item
    if (typeof person !== 'string' || !KEYLOG_ID.test(person)) return false
    if (typeof keylog !== 'string' || !KEYLOG_ID.test(keylog)) return false
    people.push(person)
  }
  return ascending(people)
}

export function decodeEntry(bytes: Uint8Array): Entry {
  const raw = decodeRecord(bytes)
  if (!isRecord(raw)) throw new Error(FORM_ERROR)
  const keys = Object.keys(raw)
  for (const k of keys) {
    if (!ALLOWED_KEYS.has(k)) throw new Error(FORM_ERROR)
  }
  for (const k of BASE_KEYS) {
    if (!Object.hasOwn(raw, k)) throw new Error(FORM_ERROR)
  }
  const entry = raw as unknown as Entry
  if (
    entry.v !== KEYLOG_VERSION ||
    (entry.kind !== 'inception' && entry.kind !== 'rotation' && entry.kind !== 'guardian-rotation') ||
    !Number.isSafeInteger(entry.seq) ||
    (entry.previous !== null && (typeof entry.previous !== 'string' || !KEYLOG_ID.test(entry.previous))) ||
    !strings(entry.devices) ||
    !ascending(entry.devices) ||
    !strings(entry.next) ||
    !entry.next.every((c) => COMMITMENT.test(c)) ||
    !ascending(entry.next) ||
    !strings(entry.retain) ||
    !entry.retain.every((id) => STATEMENT.test(id)) ||
    !ascending(entry.retain) ||
    !strings(entry.suites) ||
    !ascending(entry.suites)
  )
    throw new Error(FORM_ERROR)
  if (entry.reveals !== undefined) {
    if (
      !strings(entry.reveals) ||
      entry.reveals.length < 1 ||
      entry.reveals.length > MAX_ENTRY_NEXT ||
      !ascending(entry.reveals)
    )
      throw new Error(FORM_ERROR)
  }
  if (entry.guardians !== undefined && !guardianSet(entry.guardians)) throw new Error(FORM_ERROR)
  if (entry.guardianSigners !== undefined && !guardianSignerList(entry.guardianSigners)) throw new Error(FORM_ERROR)
  if (entry.nextThreshold !== undefined) {
    if (
      entry.next.length < 2 ||
      typeof entry.nextThreshold !== 'number' ||
      !Number.isSafeInteger(entry.nextThreshold) ||
      entry.nextThreshold < 2 ||
      entry.nextThreshold > entry.next.length
    )
      throw new Error(FORM_ERROR)
  }
  if (entry.nextRequiredSuites !== undefined) {
    const maxReq = Math.min(entry.next.length, MAX_ENTRY_SUITES)
    if (
      entry.next.length === 0 ||
      !strings(entry.nextRequiredSuites) ||
      entry.nextRequiredSuites.length < 1 ||
      entry.nextRequiredSuites.length > maxReq ||
      !ascending(entry.nextRequiredSuites) ||
      !entry.nextRequiredSuites.every((s) => {
        const info = suiteInfo(s)
        return info?.id === s && info.allowsRecovery === true
      })
    )
      throw new Error(FORM_ERROR)
  }
  if (entry.attestations !== undefined && !attestationList(entry.attestations)) throw new Error(FORM_ERROR)
  if (entry.anchors !== undefined && !anchorList(entry.anchors)) throw new Error(FORM_ERROR)
  return entry
}

/** A signature of a human act: a hardware key must show a touch and a PIN. */
function human(key: Uint8Array, allowedWebAuthnRpIds: readonly string[], namespace = KEYLOG_NAMESPACE): Policy {
  return {
    namespace,
    key,
    application: XPSCAPES_APPLICATION,
    present: true,
    verified: true,
    allowedWebAuthnRpIds,
  }
}

const blobHex = (blob: Uint8Array): string => {
  let out = ''
  for (let i = 0; i < blob.length; i++) out += blob[i]!.toString(16).padStart(2, '0')
  return out
}

/**
 * Checks a `v: 2` key log from its first entry to its head in deterministic order:
 * (0) log length, (1) entry bytes, (2) signature count, per-signature size, and total signature text size,
 * (3) canonical form & exact field allow-list, (4) sequence & kind-scoped field rules, (5) non-empty lists,
 * (6) list length limits, (7) suites membership & device coverage, (8) canonical device lines, next disjointness,
 * revoked-device permanence, passkey isolation, and attestation target binding, (9) reveals commitment, threshold,
 * and required recovery suites, (10) device/recovery lifetime separation, (11) no duplicate anchor across entries,
 * (12) per-kind signature count, (13) O(S) pre-indexed cryptographic signature verification & attestations.
 */
export async function verifyLog(log: readonly Signed[], options?: VerifyLogOptions): Promise<LogResult> {
  // (0) Before any work. `at` names the first entry over the limit.
  if (log.length > MAX_LOG_ENTRIES)
    return { status: 'invalid', at: MAX_LOG_ENTRIES, reason: 'The key log has more than 128 entries.' }
  const allowedWebAuthnRpIds = options?.allowedWebAuthnRpIds ?? []
  const entries: { id: string; entry: Entry }[] = []
  const anchored = new Set<string>()
  const wereDevices = new Set<string>()
  const removedDevices = new Set<string>()
  const rotated = new Set<string>()
  const attestedDevices = new Set<string>()
  const unrecognizedAttestations = new Set<string>()
  let everHadHardware = false
  let everHadGuardians = false
  for (let at = 0; at < log.length; at++) {
    const { bytes, signatures } = log[at]!
    const invalid = (reason: string): LogResult => ({ status: 'invalid', at, reason })
    // (1) and (2): pre-decode bounds before any decode, hash, or crypto call.
    if (bytes.length > MAX_ENTRY_BYTES) return invalid('An entry of the key log is too large.')
    if (signatures.length > MAX_ENTRY_SIGNATURES) return invalid('An entry has more than 112 signatures.')
    let totalSigText = 0
    for (const signature of signatures) {
      if (signature.length > MAX_SIGNATURE_TEXT) return invalid('A signature of the entry is too long.')
      totalSigText += signature.length
    }
    if (totalSigText > MAX_ENTRY_SIGNATURE_TEXT_TOTAL)
      return invalid('The signatures of the entry are too large in total.')
    // (3) Canonical decode and exact-field form.
    let entry: Entry
    try {
      entry = decodeEntry(bytes)
    } catch (error) {
      return invalid(error instanceof Error ? error.message : String(error))
    }
    // (4) Sequence, kind transitions & kind-scoped field bans.
    if (entry.seq !== at) return invalid('The entry has the wrong number.')
    const before = at === 0 ? undefined : entries[at - 1]!
    if (!before) {
      if (entry.anchors !== undefined)
        return invalid('The first entry cannot anchor a record. Only a rotation key can.')
      if (
        entry.kind !== 'inception' ||
        entry.previous !== null ||
        entry.reveals !== undefined ||
        entry.guardianSigners !== undefined ||
        entry.retain.length > 0
      )
        return invalid('The first entry must be an inception with nothing before it.')
    } else if (entry.kind === 'rotation') {
      if (entry.previous !== before.id || entry.reveals === undefined || entry.guardianSigners !== undefined)
        return invalid('A later entry must be a rotation that names the entry before it.')
    } else if (entry.kind === 'guardian-rotation') {
      if (entry.previous !== before.id || entry.reveals !== undefined || entry.guardianSigners === undefined)
        return invalid('A guardian rotation must name the entry before it and list guardianSigners without reveals.')
      if (entry.anchors !== undefined) return invalid('A guardian rotation cannot anchor records.')
    } else {
      return invalid('A later entry must be a rotation that names the entry before it.')
    }
    if (before && entry.guardians !== undefined && entry.guardians.members.includes(entries[0]!.id))
      return invalid('A person cannot name themselves as a guardian.')
    // (5) Required non-empty lists. `next: []` is allowed only when `guardians` is set.
    if (!entry.devices.length || (!entry.next.length && entry.guardians === undefined) || !entry.suites.length)
      return invalid('An entry needs device keys, next rotation keys and suites.')
    // (6) List length limits.
    if (entry.devices.length > MAX_ENTRY_DEVICES) return invalid('An entry names more than 16 device keys.')
    if (entry.next.length > MAX_ENTRY_NEXT) return invalid('An entry names more than 16 next rotation keys.')
    if (entry.suites.length > MAX_ENTRY_SUITES) return invalid('An entry names more than 6 suites.')
    const named = new Set(entry.devices)
    // (7) Suites membership & device coverage.
    for (const suite of entry.suites) {
      if (suiteInfo(suite)?.id !== suite) return invalid(`The suite ${suite} is not known.`)
      if (!entry.devices.some((d) => d.startsWith(suite + ' ')))
        return invalid(`No device can sign the suite ${suite}.`)
    }
    // (8) Canonical device lines, next disjointness, revoked-device permanence, passkey isolation, attestation targets.
    const deviceBlobs = new Map<string, Uint8Array>()
    for (const device of entry.devices) {
      let line: string
      let blob: Uint8Array
      try {
        const parsed = readPublicKey(device)
        blob = parsed.blob
        line = parsed.type + ' ' + btoa(String.fromCharCode(...blob))
      } catch (error) {
        return invalid(error instanceof Error ? error.message : String(error))
      }
      if (line !== device) return invalid('A device key must be a .pub line with no comment.')
      if (suiteInfo(line) === undefined) return invalid(`The suite ${readPublicKey(line).type} is not known.`)
      if (entry.next.includes(await commitment(line))) return invalid('A device key is also a next rotation key.')
      if (removedDevices.has(line)) return invalid('A device key that an earlier entry removed cannot be added again.')
      deviceBlobs.set(line, blob)
    }
    if (entry.devices.some(isPasskeySuite)) {
      if (entry.devices.some(isHardwareSuite))
        return invalid('A key log entry cannot mix WebAuthn passkeys with hardware keys.')
      if (everHadHardware) return invalid('A key log that held a hardware key cannot add a WebAuthn passkey.')
      if (entry.anchors !== undefined) return invalid('A key log with a WebAuthn passkey cannot anchor records.')
    }
    const added = before ? entry.devices.filter((device) => !before.entry.devices.includes(device)) : entry.devices
    if (entry.attestations !== undefined) {
      for (const item of entry.attestations) {
        if (!added.includes(item.key) || suiteInfo(item.key)?.attestedCapable !== true)
          return invalid('An attestation must name an added hardware device of this entry.')
      }
    }
    // (9) & (10) Authority validation and device/recovery lifetime separation.
    const revealBlobs = new Map<string, Uint8Array>()
    let signers: string[] = []
    if (!before) {
      signers = entry.devices
    } else if (entry.kind === 'rotation') {
      const reveals = entry.reveals!
      for (const r of reveals) {
        let line: string
        let blob: Uint8Array
        try {
          const parsed = readPublicKey(r)
          blob = parsed.blob
          line = parsed.type + ' ' + btoa(String.fromCharCode(...blob))
        } catch (error) {
          return invalid(error instanceof Error ? error.message : String(error))
        }
        if (line !== r) return invalid('A rotation key must be a .pub line with no comment.')
        if (suiteInfo(line)?.allowsRecovery !== true)
          return invalid('A rotation key uses a suite that is not allowed for recovery.')
        if (!before.entry.next.includes(await commitment(line)))
          return invalid('The rotation key was not committed in the entry before. A device key cannot change the log.')
        revealBlobs.set(line, blob)
      }
      const reqThreshold = before.entry.nextThreshold ?? 1
      if (reveals.length < reqThreshold)
        return invalid(`The rotation revealed ${reveals.length} of ${reqThreshold} required recovery keys.`)
      for (const reqSuite of before.entry.nextRequiredSuites ?? []) {
        if (!reveals.some((k) => suiteTypeOf(k) === reqSuite))
          return invalid(`The rotation did not reveal a recovery key of suite ${reqSuite}.`)
      }
      for (const r of reveals) {
        if (wereDevices.has(r)) return invalid('A key that is or was a device key cannot rotate the log.')
        if (named.has(r)) return invalid('The rotation key of an entry cannot be one of its device keys.')
      }
      for (const key of named) {
        if (rotated.has(key)) return invalid('A key that rotated the log cannot be a device key.')
      }
      signers = [...reveals, ...added]
    } else {
      const guardianSetBefore = before.entry.guardians
      if (!guardianSetBefore) return invalid('A guardian rotation needs a guardian set in the entry before.')
      const guardianSigners = entry.guardianSigners!
      for (const signer of guardianSigners) {
        if (!guardianSetBefore.members.includes(signer.person))
          return invalid(`The guardian ${signer.person} is not a member of the guardian set.`)
      }
      if (guardianSigners.length < guardianSetBefore.threshold)
        return invalid(
          `The guardian rotation has ${guardianSigners.length} of ${guardianSetBefore.threshold} required guardians.`,
        )
      for (const key of named) {
        if (rotated.has(key)) return invalid('A key that rotated the log cannot be a device key.')
      }
      // The keys of the key-log namespace (13a): each added device. The guardians sign later (13b).
      signers = added
    }
    // (11) No duplicate anchor across entries.
    for (const item of entry.anchors ?? []) {
      if (anchored.has(item.id)) return invalid('The key log anchors one record twice.')
      anchored.add(item.id)
    }
    // (12) Per-kind signature count check (before crypto).
    if (!before) {
      if (signatures.length !== entry.devices.length) return invalid('The entry has the wrong number of signatures.')
    } else if (entry.kind === 'guardian-rotation') {
      // The lower bound: one signature for each guardian and each added device. The exact count comes in 13b, when
      // the pinned heads of the guardians give their suites.
      if (signatures.length < entry.guardianSigners!.length + added.length)
        return invalid('The entry has the wrong number of signatures.')
    } else if (signatures.length > MAX_ROTATION_SIGNATURES || signatures.length !== signers.length) {
      return invalid('The entry has the wrong number of signatures.')
    }
    // Reject duplicate signature texts before any crypto check.
    const seenSigTexts = new Set<string>()
    for (const sigText of signatures) {
      if (seenSigTexts.has(sigText)) return invalid('A signature of the entry is missing or bad.')
      seenSigTexts.add(sigText)
    }
    // (13) O(S) pre-index by (namespace, keyBlobHex) without crypto, then verify each signature at most once.
    const index = new Map<string, number[]>()
    const envelopes: NonNullable<ReturnType<typeof signatureEnvelope>>[] = []
    for (let sigIdx = 0; sigIdx < signatures.length; sigIdx++) {
      const env = signatureEnvelope(signatures[sigIdx]!)
      if (env === undefined) return invalid('A signature of the entry is missing or bad.')
      envelopes.push(env)
      const bucketKey = env.namespace + '\0' + blobHex(env.key)
      const list = index.get(bucketKey)
      if (list) list.push(sigIdx)
      else index.set(bucketKey, [sigIdx])
    }
    const consumed = new Set<number>()
    // (13a) The key-log namespace: each device of an inception, each revealed key and added device of a rotation,
    // each added device of a guardian rotation.
    for (const signer of signers) {
      const blob = deviceBlobs.get(signer) ?? revealBlobs.get(signer)!
      const candidates = index.get(KEYLOG_NAMESPACE + '\0' + blobHex(blob)) ?? []
      let matched = false
      for (const sigIdx of candidates) {
        if (consumed.has(sigIdx)) continue
        const result = await verifySignature(signatures[sigIdx]!, bytes, human(blob, allowedWebAuthnRpIds))
        if (result.status === 'unsupported') return { status: 'cannot-verify', at, reason: result.reason }
        if (result.status === 'valid') {
          consumed.add(sigIdx)
          matched = true
          break
        }
      }
      if (!matched) return invalid('A signature of the entry is missing or bad.')
    }
    // (13b) The guardians, at the heads that they pinned (section 2.2 of the design).
    if (entry.kind === 'guardian-rotation') {
      const guardianLogs = options?.guardianLogs
      const missingGuardians: string[] = []
      const heads: { person: string; head: Entry }[] = []
      for (const signer of entry.guardianSigners!) {
        const gState = guardianLogs?.get(signer.person)
        // A map that files a key log under another person is a fault of the caller, never a fault of this log.
        if (gState !== undefined && gState.person !== signer.person)
          throw new Error(`The guardian logs file the key log of ${gState.person} under ${signer.person}.`)
        const pinned = gState?.entries.find((e) => e.id === signer.keylog)
        if (pinned === undefined) missingGuardians.push(signer.person)
        else heads.push({ person: signer.person, head: pinned.entry })
      }
      if (missingGuardians.length)
        return {
          status: 'cannot-verify',
          at,
          reason: `The reader does not have the required key log head for guardian(s): ${missingGuardians.join(', ')}.`,
          missingGuardians,
        }
      // The eligible keys of each guardian: a key of a suite that allows recovery that never was a device or a
      // rotation key of this log and is not one of its devices now. Another key of the head is not eligible: its
      // signature fills no slot, and it does not make the recovery invalid.
      type Eligible = { line: string; blob: Uint8Array; suite: string }
      type Requirement = { person: string; suites: string[]; hardware: boolean; eligible: Map<string, Eligible> }
      const requirements: Requirement[] = []
      let expected = 0
      for (const { person, head } of heads) {
        for (const suite of head.suites) {
          const info = suiteInfo(suite)
          if (info === undefined)
            return {
              status: 'cannot-verify',
              at,
              reason: `Guardian ${person} requires a suite this reader does not support: ${suite}.`,
            }
          if (info.allowsRecovery === false)
            return invalid(`Guardian ${person} uses a suite that is not allowed for recovery: ${suite}.`)
        }
        const eligible = new Map<string, Eligible>()
        let headHasHardware = false
        for (const device of head.devices) {
          let parsed: { type: string; blob: Uint8Array }
          try {
            parsed = readPublicKey(device)
          } catch {
            continue
          }
          const line = parsed.type + ' ' + btoa(String.fromCharCode(...parsed.blob))
          if (isHardwareSuite(line)) headHasHardware = true
          if (suiteInfo(line)?.allowsRecovery !== true) continue
          if (wereDevices.has(line) || named.has(line) || rotated.has(line)) continue
          eligible.set(blobHex(parsed.blob), { line, blob: parsed.blob, suite: parsed.type })
        }
        // The hardware floor reads each device of the head: a guardian with a hardware key signs with one.
        const extraHardware = headHasHardware && !head.suites.some(isHardwareSuite)
        expected += head.suites.length + (extraHardware ? 1 : 0)
        requirements.push({ person, suites: [...head.suites], hardware: headHasHardware, eligible })
      }
      if (signatures.length !== added.length + expected) return invalid('The entry has the wrong number of signatures.')
      // Each signature that is left is checked once. It counts for each guardian whose eligible keys hold its key.
      const holders = new Map<string, string[]>()
      for (const requirement of requirements)
        for (const keyHex of requirement.eligible.keys())
          holders.set(keyHex, [...(holders.get(keyHex) ?? []), requirement.person])
      const matches: { person: string; key: string; suite: string; hardware: boolean }[] = []
      for (let sigIdx = 0; sigIdx < signatures.length; sigIdx++) {
        if (consumed.has(sigIdx)) continue
        const env = envelopes[sigIdx]!
        const keyHex = blobHex(env.key)
        const persons = holders.get(keyHex)
        if (env.namespace !== GUARDIAN_RECOVERY_NAMESPACE || persons === undefined)
          return invalid('A signature of the entry is missing or bad.')
        const device = requirements.find((r) => r.person === persons[0])!.eligible.get(keyHex)!
        const result = await verifySignature(
          signatures[sigIdx]!,
          bytes,
          human(device.blob, allowedWebAuthnRpIds, GUARDIAN_RECOVERY_NAMESPACE),
        )
        if (result.status === 'unsupported') return { status: 'cannot-verify', at, reason: result.reason }
        if (result.status !== 'valid') return invalid('A signature of the entry is missing or bad.')
        consumed.add(sigIdx)
        for (const person of persons)
          matches.push({ person, key: device.line, suite: device.suite, hardware: isHardwareSuite(device.line) })
      }
      // One device key, one person: a key with signatures for two guardians counts for none of them.
      const shared = sharedKeysOf(matches)
      for (const requirement of requirements) {
        const all = matches.filter((m) => m.person === requirement.person)
        const usable = all.filter((m) => !shared.has(m.key))
        const lost = (test: (m: (typeof all)[number]) => boolean) => all.some(test) && !usable.some(test)
        for (const suite of requirement.suites) {
          if (usable.some((m) => m.suite === suite)) continue
          return invalid(
            lost((m) => m.suite === suite)
              ? `A key is shared between guardians and cannot sign for ${requirement.person}.`
              : `A signature from guardian ${requirement.person} for suite ${suite} is missing or bad.`,
          )
        }
        if (requirement.hardware && !usable.some((m) => m.hardware))
          return invalid(
            lost((m) => m.hardware)
              ? `A key is shared between guardians and cannot sign for ${requirement.person}.`
              : `A hardware signature from guardian ${requirement.person} is missing or bad.`,
          )
      }
    }
    if (consumed.size !== signatures.length) return invalid('A signature of the entry is missing or bad.')
    // (13c) Hardware maker attestations (optional hook; fail-closed when omitted).
    if (entry.attestations !== undefined) {
      if (options?.verifyAttestation === undefined)
        return { status: 'cannot-verify', at, reason: 'This reader cannot check hardware attestations yet.' }
      for (const item of entry.attestations) {
        const verdict = await options.verifyAttestation(item, { previous: entry.previous, seq: entry.seq })
        if (verdict === 'invalid') return invalid('A hardware attestation of the entry is not valid.')
        if (verdict === 'valid') attestedDevices.add(item.key)
        if (verdict === 'unrecognized-root' || verdict === 'cannot-verify') unrecognizedAttestations.add(item.key)
      }
    }
    // (14) State update.
    if (before) {
      for (const r of entry.reveals ?? []) rotated.add(r)
      for (const d of before.entry.devices) {
        if (!named.has(d)) removedDevices.add(d)
      }
    }
    if (entry.guardians !== undefined || entry.kind === 'guardian-rotation') everHadGuardians = true
    for (const key of named) {
      wereDevices.add(key)
      if (isHardwareSuite(key)) everHadHardware = true
    }
    entries.push({ id: await recordId('keylog1', bytes), entry })
  }
  if (!entries.length) return { status: 'invalid', at: 0, reason: 'The log is empty.' }
  return {
    status: 'valid',
    state: {
      person: entries[0]!.id,
      head: entries.at(-1)!.id,
      entries,
      everHadGuardians,
      attestedDevices,
      unrecognizedAttestations,
    },
  }
}

/**
 * Make a reader for one operation on local histories. The caller supplies signed entries only.
 * A lookup never supplies a trusted state, a URL or another reader. Each history is checked from
 * inception through its last required entry, without recursively looking up more guardians.
 * The 32-source limit bounds local work across related copies. It is not a protocol limit.
 */
export function localGuardianReader(
  lookup: (person: string) => readonly Signed[] | undefined,
  options?: Omit<VerifyLogOptions, 'guardianLogs'>,
) {
  const limit = 32
  const sources = new Map<string, readonly Signed[] | undefined>()
  // Explicitly whitelist ONLY non-guardian options so a runtime JS caller can never smuggle `guardianLogs`.
  const allowedWebAuthnRpIds = options?.allowedWebAuthnRpIds ? [...options.allowedWebAuthnRpIds] : undefined
  const verifyAttestation = options?.verifyAttestation
  const baseOptions: VerifyLogOptions | undefined =
    allowedWebAuthnRpIds !== undefined || verifyAttestation !== undefined
      ? {
          ...(allowedWebAuthnRpIds !== undefined ? { allowedWebAuthnRpIds } : {}),
          ...(verifyAttestation !== undefined ? { verifyAttestation } : {}),
        }
      : undefined
  return async (log: readonly Signed[]): Promise<LogResult> => {
    const initial = await verifyLog(log, baseOptions)
    if (initial.status !== 'cannot-verify' || !initial.missingGuardians?.length) return initial

    // These are lookup hints only. Use the same exact-field and ID checks as the verifier.
    const pins = new Map<string, Set<string>>()
    for (const { bytes } of log.slice(initial.at)) {
      if (bytes.length > MAX_ENTRY_BYTES) break
      let entry: Entry
      try {
        entry = decodeEntry(bytes)
      } catch {
        break
      }
      if (entry.kind !== 'guardian-rotation') continue
      for (const signer of entry.guardianSigners ?? []) {
        const heads = pins.get(signer.person) ?? new Set<string>()
        heads.add(signer.keylog)
        pins.set(signer.person, heads)
        if (pins.size > limit) return initial
      }
    }
    const guardianLogs = new Map<string, LogState>()
    for (const [person, heads] of pins) {
      if (!sources.has(person)) {
        if (sources.size >= limit) return initial
        sources.set(person, lookup(person))
      }
      const history = sources.get(person)
      if (!history || history.length > MAX_LOG_ENTRIES) continue
      const ends: number[] = []
      for (const [index, item] of history.entries()) {
        if (item.bytes.length > MAX_ENTRY_BYTES) break
        if (heads.delete(await recordId('keylog1', item.bytes))) ends.push(index + 1)
        if (!heads.size) break
      }
      const end = ends.at(-1)
      if (!end) continue
      // Keep an earlier valid approval if the local history stops or fails before a later pin.
      // A second check needs only the last requested prefix before the failure, never another lookup.
      let result = await verifyLog(history.slice(0, end), baseOptions)
      if (result.status !== 'valid') {
        const at = result.at
        const earlier = ends.findLast((n) => n <= at)
        if (earlier) result = await verifyLog(history.slice(0, earlier), baseOptions)
      }
      if (result.status === 'valid' && result.state.person === person) guardianLogs.set(person, result.state)
    }
    // Partial evidence still lets the verifier identify exactly which guardians are missing.
    return guardianLogs.size ? verifyLog(log, { ...baseOptions, guardianLogs }) : initial
  }
}

/** How two copies of the log of one person relate. Two different entries at one number are a conflict. */
export function compareLogs(a: LogState, b: LogState): 'same' | 'ahead' | 'behind' | 'conflict' | 'other-person' {
  if (a.person !== b.person) return 'other-person'
  const shared = Math.min(a.entries.length, b.entries.length)
  for (let i = 0; i < shared; i++) if (a.entries[i]!.id !== b.entries[i]!.id) return 'conflict'
  return a.entries.length === b.entries.length ? 'same' : a.entries.length > b.entries.length ? 'ahead' : 'behind'
}

export type SignerCheck = { status: 'valid'; at: number } | { status: 'invalid' | 'cannot-verify'; reason: string }

/**
 * May this device key sign for the person a statement that names `head`? The head must be in the log, the key
 * must be a device there, and a later removal of the key must keep the statement. Only the first entry without
 * the key counts. It keeps the statement when its `retain` lists the ID of the statement, or when `covers` is
 * true for an ID of its `retain`. With no `covers` only the ID of the statement itself counts.
 */
export function signerAt(
  state: LogState,
  head: string,
  device: string,
  statement: string,
  /** True when a kept statement with this ID also keeps the statement under check. */
  covers?: (retained: string) => boolean,
): SignerCheck {
  const at = state.entries.findIndex((e) => e.id === head)
  if (at < 0)
    return { status: 'cannot-verify', reason: 'The statement names a head that this copy of the log does not have.' }
  const key = keyLine(device)
  if (!state.entries[at]!.entry.devices.includes(key))
    return { status: 'invalid', reason: 'The key was not a device at that head.' }
  for (let later = at + 1; later < state.entries.length; later++) {
    const entry = state.entries[later]!.entry
    if (!entry.devices.includes(key))
      return entry.retain.includes(statement) ||
        (typeof covers === 'function' && entry.retain.some((retained) => covers(retained)))
        ? { status: 'valid', at }
        : { status: 'invalid', reason: 'A later entry removed the key and did not keep this statement.' }
  }
  return { status: 'valid', at }
}

/** The number of the entry that anchors `id`, or -1. `verifyLog` refuses a log that anchors one ID twice. */
export function anchoredAt(state: LogState, id: string): number {
  return state.entries.findIndex(({ entry }) => (entry.anchors ?? []).some((item) => item.id === id))
}

/** An anchor item with the number of its entry. */
export type AnchorItem = Anchor & { at: number }

/**
 * Each anchor item of the log, in the order of the log, with the number of its entry. A check of an approval
 * reads from it which items are in an earlier entry and which are in the same entry.
 */
export function anchorItems(state: LogState): AnchorItem[] {
  return state.entries.flatMap(({ entry }, at) => (entry.anchors ?? []).map(({ id, slot }) => ({ id, slot, at })))
}

/** A copy of a key log that a program, a file or a node gives, with the name of that file or node. */
export type OfferedLog = { state: LogState; source: string }

/** Copies of the key log of one person that differ. `kept` is true when the reader keeps a log of the person. */
export type Forked = { person: string; at: number; kept: boolean; sources: string[]; reason: string }

/** `mergeLogs` takes at most this number of trusted copies, and at most this number of offered copies. */
export const MAX_TRUSTED_LOGS = 4096
export const MAX_OFFERED_LOGS = 4096

/** The number of the first entry where two copies differ. For a copy that continues the other: its length. */
function firstDifference(a: LogState, b: LogState): number {
  const shared = Math.min(a.entries.length, b.entries.length)
  for (let i = 0; i < shared; i++) if (a.entries[i]!.id !== b.entries[i]!.id) return i
  return shared
}

type Copy = { state: LogState; sources: string[] }

/**
 * Where copies of one log differ: `at` is the lowest entry number where two of them differ, `longest` the
 * longest copy (the lowest head ID of equal lengths), `differ` the copies that have entry `at`. Nothing when
 * the copies lie on one chain.
 */
function divergence(copies: readonly Copy[]): { at: number; longest: Copy; differ: Copy[] } | { longest: Copy } {
  let longest = copies[0]!
  for (const copy of copies) if (copy.state.entries.length > longest.state.entries.length) longest = copy
  let at = Infinity
  for (const copy of copies) {
    const n = firstDifference(copy.state, longest.state)
    if (n < copy.state.entries.length) at = Math.min(at, n)
  }
  if (at === Infinity) return { longest }
  return { at, longest, differ: copies.filter((copy) => copy.state.entries.length > at) }
}

/** The first `length` entries of a verified log. They are also a verified log, with metadata recomputed over the prefix. */
function prefix(state: LogState, length: number): LogState {
  const entries = state.entries.slice(0, length)
  const attestedDevices = new Set<string>()
  const unrecognizedAttestations = new Set<string>()
  if (state.attestedDevices?.size || state.unrecognizedAttestations?.size) {
    const prefixDevices = new Set<string>()
    for (const { entry } of entries) {
      for (const d of entry.devices) prefixDevices.add(d)
    }
    if (state.attestedDevices) {
      for (const k of state.attestedDevices) if (prefixDevices.has(k)) attestedDevices.add(k)
    }
    if (state.unrecognizedAttestations) {
      for (const k of state.unrecognizedAttestations) if (prefixDevices.has(k)) unrecognizedAttestations.add(k)
    }
  }
  return {
    person: state.person,
    head: entries.at(-1)!.id,
    entries,
    everHadGuardians: entries.some(({ entry }) => entry.guardians !== undefined || entry.kind === 'guardian-rotation'),
    attestedDevices,
    unrecognizedAttestations,
  }
}

const sourcesOf = (copies: readonly Copy[]) => [...new Set(copies.flatMap((copy) => copy.sources))].toSorted()

function checkCopy(state: LogState): void {
  if (state.entries.length < 1 || state.entries.length > MAX_LOG_ENTRIES)
    throw new Error(`A copy of a key log must have 1 to ${MAX_LOG_ENTRIES} entries.`)
  if (state.person !== state.entries[0]!.id || state.head !== state.entries.at(-1)!.id)
    throw new Error('A copy of a key log must name its first entry as the person and its last entry as the head.')
}

/**
 * Merges the copies of key logs that this reader trusts with the copies that it gets from others.
 *
 * - The caller checks each copy with `verifyLog` first and gives the state of each valid copy.
 * - `trusted` holds one copy for each person, filed under the ID of the person.
 * - `offered` holds the copies of files, nodes and programs, each with its source.
 * - `names` gives the name of a person for the texts. Without a name the texts use the ID.
 */
export function mergeLogs(
  trusted: ReadonlyMap<string, LogState>,
  offered: readonly OfferedLog[],
  names: ReadonlyMap<string, string> = new Map(),
): { logs: Map<string, LogState>; forked: Forked[] } {
  if (trusted.size > MAX_TRUSTED_LOGS) throw new Error(`The reader holds more than ${MAX_TRUSTED_LOGS} key logs.`)
  if (offered.length > MAX_OFFERED_LOGS)
    throw new Error(`The reader got more than ${MAX_OFFERED_LOGS} copies of key logs. This is the limit.`)
  for (const [person, state] of trusted) {
    checkCopy(state)
    if (state.person !== person) throw new Error(`The trusted copy for ${person} is the key log of another person.`)
  }
  const byPerson = new Map<string, Map<string, Copy>>()
  for (const { state, source } of offered) {
    checkCopy(state)
    const heads = byPerson.get(state.person) ?? new Map<string, Copy>()
    byPerson.set(state.person, heads)
    const copy = heads.get(state.head) ?? { state, sources: [] }
    copy.sources.push(source)
    heads.set(state.head, copy)
  }
  const logs = new Map<string, LogState>()
  const forked: Forked[] = []
  for (const person of [...new Set([...trusted.keys(), ...byPerson.keys()])].toSorted()) {
    const name = names.get(person) ?? person
    const copies = [...(byPerson.get(person)?.values() ?? [])].toSorted((a, b) =>
      a.state.head < b.state.head ? -1 : 1,
    )
    const hasGuardianAt = (states: readonly LogState[], at: number): boolean =>
      states.some(
        (state) =>
          state.entries[at]?.entry.kind === 'guardian-rotation' || state.entries[at]?.entry.guardians !== undefined,
      )
    const distinctIdsAt = (states: readonly LogState[], at: number): string[] =>
      [...new Set(states.map((state) => state.entries[at]?.id).filter((id): id is string => Boolean(id)))].toSorted()
    const mine = trusted.get(person)
    if (mine) {
      const conflicts = copies.filter((copy) => compareLogs(copy.state, mine) === 'conflict')
      const ahead = copies.filter((copy) => compareLogs(copy.state, mine) === 'ahead')
      if (conflicts.length) {
        const at = Math.min(...conflicts.map((copy) => firstDifference(copy.state, mine)))
        const sources = sourcesOf(conflicts)
        const conflictStates = [mine, ...conflicts.map((copy) => copy.state)]
        const reason = hasGuardianAt(conflictStates, at)
          ? `Key log frozen for ${name} (${person}): conflicting entries ` +
            `${distinctIdsAt(conflictStates, at).join(', ')} at entry ${at} from ${sources.join(', ')}. ` +
            `You hold a copy of the key log of ${name} (${mine.entries.length} entries, head ${mine.head}). ` +
            'You keep your copy; you need not do anything. If you own a project with this person, tell its owners: ' +
            'a recovery key leaked, a guardian rotation conflicted with a rotation, or the person made two logs. ' +
            "To recover from a freeze, create a new key log and move the owners' policy to it."
          : `You hold a copy of the key log of ${name} (${mine.entries.length} entries, head ${mine.head}). ` +
            `Another copy from ${sources.join(', ')} differs from entry ${at}. You keep your copy; you need not do ` +
            'anything. If you own a project with this person, tell its owners: a recovery key leaked, or the ' +
            'person made two logs.'
        forked.push({ person, at, kept: true, sources, reason })
      }
      if (!ahead.length) {
        logs.set(person, mine)
        continue
      }
      const split = divergence(ahead)
      if (!('at' in split)) {
        logs.set(person, split.longest.state)
        continue
      }
      const sources = sourcesOf(split.differ)
      const differStates = split.differ.map((copy) => copy.state)
      const reason = hasGuardianAt(differStates, split.at)
        ? `Key log frozen for ${name} (${person}): conflicting entries ` +
          `${distinctIdsAt(differStates, split.at).join(', ')} at entry ${split.at} (${sources.join(', ')}). ` +
          `You keep entries 0 to ${split.at - 1}. ` +
          "To recover from a freeze, create a new key log and move the owners' policy to it."
        : `You got two newer copies of the key log of ${name} that differ from entry ${split.at} ` +
          `(${sources.join(', ')}). You keep entries 0 to ${split.at - 1}.`
      logs.set(person, prefix(split.longest.state, split.at))
      forked.push({ person, at: split.at, kept: true, sources, reason })
      continue
    }
    const split = divergence(copies)
    if (!('at' in split)) {
      logs.set(person, split.longest.state)
      continue
    }
    const differStates = split.differ.map((copy) => copy.state)
    const heads = split.differ
      .flatMap((copy) =>
        [...new Set(copy.sources)].toSorted().map((source) => `head ${copy.state.head} from ${source}`),
      )
      .join(', ')
    const reason = hasGuardianAt(differStates, split.at)
      ? `Key log frozen for ${name} (${person}): conflicting entries ` +
        `${distinctIdsAt(differStates, split.at).join(', ')} at entry ${split.at}: ${heads}. ` +
        "To recover from a freeze, create a new key log and move the owners' policy to it."
      : `You got two copies of the key log of ${name} that differ from entry ${split.at}: ${heads}. Remove the ` +
        'owners file that does not belong (xpscapes doctor lists it), or ask the person for the head of their log ' +
        `on a channel that you trust and add it: xpscapes contact add ${person} --node <address> --name <name>.`
    forked.push({ person, at: split.at, kept: false, sources: sourcesOf(split.differ), reason })
  }
  return { logs, forked }
}
