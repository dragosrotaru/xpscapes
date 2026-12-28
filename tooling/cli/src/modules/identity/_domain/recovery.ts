import {
  MAX_ENTRY_BYTES,
  MAX_ENTRY_SIGNATURES,
  MAX_SIGNATURE_TEXT,
  commitment,
  compareUtf8,
  decodeEntry,
  isHardwareSuite,
  keyLine,
  suiteInfo,
  type Entry,
  type GuardianSigner,
  type Guardians,
  type LogState,
  type Signed,
} from '../../../deps.ts'
import { fromBase64 } from '../../shared/_domain/bytes.ts'
import { Failure } from '../../shared/_domain/failure.ts'
import { PERSON, list, matching, record, string } from '../../shared/_domain/shape.ts'
import { logFromJson, type SignedJson } from '../_schemas/keylog.ts'
import type { KeyFile } from './keys.ts'

export const RECOVERY_REQUEST_KIND = 'xpscapes-guardian-recovery-request'
export const RECOVERY_APPROVAL_KIND = 'xpscapes-guardian-approval'

export type RecoveryRequest = {
  v: 1
  kind: typeof RECOVERY_REQUEST_KIND
  person: string
  entryId: string
  log: SignedJson[]
  entryBytes: string
  deviceSignatures: string[]
}

export type RecoveryApproval = {
  v: 1
  kind: typeof RECOVERY_APPROVAL_KIND
  guardian: string
  keylog: string
  entryId: string
  signatures: string[]
}

/**
 * Builds a canonical `v: 2` `guardian-rotation` entry carrying forward `before.entry.guardians`
 * (or overriding with `options.guardians`). Enforces threshold, membership, distinctness, and canonical UTF-8 order.
 */
export async function guardianRotationEntry(
  before: { id: string; entry: Entry },
  devices: readonly string[],
  recovery: readonly string[],
  guardianSigners: readonly GuardianSigner[],
  options: { guardians?: Guardians; retain?: readonly string[] } = {},
): Promise<Entry> {
  const beforeGuardians = before.entry.guardians
  if (!beforeGuardians) {
    throw new Failure('The last entry of this key log has no guardians configured. Guardian recovery is not possible.')
  }
  if (!devices.length) throw new Failure('A recovered identity needs at least one device key.')
  if (new Set(devices).size !== devices.length) throw new Failure('You gave one device key more than once.')
  if (recovery.some((key) => devices.includes(key))) {
    throw new Failure('A recovery key cannot be a device key. Use a separate key and keep it in a safe place.')
  }
  if (!guardianSigners.length) {
    throw new Failure(`Give at least ${beforeGuardians.threshold} --guardian IDs from the guardian list.`)
  }
  const seenGuardians = new Set<string>()
  for (const signer of guardianSigners) {
    if (!PERSON.test(signer.person) || !PERSON.test(signer.keylog)) {
      throw new Failure('Each guardian signer must name a valid person ID and pinned key log head ID.')
    }
    if (!beforeGuardians.members.includes(signer.person)) {
      throw new Failure(`${signer.person} is not in the guardian list of this identity.`)
    }
    if (seenGuardians.has(signer.person)) {
      throw new Failure(`You named guardian ${signer.person} more than once.`)
    }
    seenGuardians.add(signer.person)
  }
  if (guardianSigners.length < beforeGuardians.threshold) {
    throw new Failure(
      `Guardian recovery needs at least ${beforeGuardians.threshold} guardians, but you gave ${guardianSigners.length}.`,
    )
  }
  const carriedGuardians: Guardians = options.guardians
    ? { threshold: options.guardians.threshold, members: [...options.guardians.members].toSorted(compareUtf8) }
    : { threshold: beforeGuardians.threshold, members: [...beforeGuardians.members].toSorted(compareUtf8) }
  const sortedSigners: GuardianSigner[] = guardianSigners
    .map((s) => ({ person: s.person, keylog: s.keylog }))
    .toSorted((a, b) => compareUtf8(a.person, b.person))
  const next = [...new Set(await Promise.all(recovery.map((key) => commitment(key))))].toSorted(compareUtf8)
  const suites = [...new Set(devices.map((line) => line.slice(0, line.indexOf(' '))))].toSorted(compareUtf8)
  const retain = [...new Set(options.retain ?? [])].toSorted(compareUtf8)

  return {
    v: 2,
    kind: 'guardian-rotation',
    seq: before.entry.seq + 1,
    previous: before.id,
    devices: [...devices].toSorted(compareUtf8),
    next,
    retain,
    suites,
    guardians: carriedGuardians,
    guardianSigners: sortedSigners,
  }
}

/** Strictly parses and validates a portable guardian recovery request JSON object. */
export function decodeRecoveryRequest(input: unknown): {
  request: RecoveryRequest
  log: Signed[]
  entryBytes: Uint8Array
  entry: Entry
} {
  const obj = record(input, ['v', 'kind', 'person', 'entryId', 'log', 'entryBytes', 'deviceSignatures'])
  if (obj.v !== 1) throw new Failure('The recovery request version must be 1.')
  if (obj.kind !== RECOVERY_REQUEST_KIND) throw new Failure(`Expected a recovery request (${RECOVERY_REQUEST_KIND}).`)
  const person = matching(obj.person, 'person', PERSON)
  const entryId = matching(obj.entryId, 'entryId', PERSON)
  const log = logFromJson(obj.log)
  const entryBytesB64 = string(obj.entryBytes, 'entryBytes', 4 * Math.ceil(MAX_ENTRY_BYTES / 3))
  const entryBytes = fromBase64(entryBytesB64)
  if (entryBytes.length === 0 || entryBytes.length > MAX_ENTRY_BYTES) {
    throw new Failure('The recovery request entryBytes has an invalid size.')
  }
  const deviceSignatures = list(obj.deviceSignatures, 'deviceSignatures', MAX_ENTRY_SIGNATURES).map((s) =>
    string(s, 'deviceSignature', MAX_SIGNATURE_TEXT),
  )
  let entry: Entry
  try {
    entry = decodeEntry(entryBytes)
  } catch {
    throw new Failure('The recovery request entryBytes is not a valid canonical key log entry.')
  }
  if (entry.kind !== 'guardian-rotation' || !entry.guardianSigners) {
    throw new Failure('The recovery request does not hold a v: 2 guardian-rotation entry.')
  }
  const request: RecoveryRequest = {
    v: 1,
    kind: RECOVERY_REQUEST_KIND,
    person,
    entryId,
    log: obj.log as SignedJson[],
    entryBytes: entryBytesB64,
    deviceSignatures,
  }
  return { request, log, entryBytes, entry }
}

/** Strictly parses and validates a portable guardian approval JSON object. */
export function decodeRecoveryApproval(input: unknown): RecoveryApproval {
  const obj = record(input, ['v', 'kind', 'guardian', 'keylog', 'entryId', 'signatures'])
  if (obj.v !== 1) throw new Failure('The guardian approval version must be 1.')
  if (obj.kind !== RECOVERY_APPROVAL_KIND)
    throw new Failure(`Expected a guardian approval (${RECOVERY_APPROVAL_KIND}).`)
  const guardian = matching(obj.guardian, 'guardian', PERSON)
  const keylog = matching(obj.keylog, 'keylog', PERSON)
  const entryId = matching(obj.entryId, 'entryId', PERSON)
  const signatures = list(obj.signatures, 'signatures', MAX_ENTRY_SIGNATURES).map((s) =>
    string(s, 'signature', MAX_SIGNATURE_TEXT),
  )
  if (!signatures.length) throw new Failure('The guardian approval holds no signatures.')
  return {
    v: 1,
    kind: RECOVERY_APPROVAL_KIND,
    guardian,
    keylog,
    entryId,
    signatures,
  }
}

/**
 * Selects the exact set of local keys a guardian must sign with for `pinnedHead`, matching
 * `packages/protocol/src/modules/identity/_domain/keylog.ts` step 13b:
 * - one eligible key for every suite in `pinnedHead.suites`;
 * - plus one eligible hardware key if `pinnedHead.devices` includes a hardware key and none of the
 *   selected suite keys is already a hardware key.
 * Keys that were ever devices or reveals of `targetLog` (or are in `newDevices`) are excluded.
 */
export function selectGuardianSigningKeys(
  pinnedHead: Entry,
  localKeys: readonly KeyFile[],
  targetLog: LogState,
  newDevices: readonly string[],
): KeyFile[] {
  const forbidden = new Set<string>()
  for (const item of targetLog.entries) {
    for (const d of item.entry.devices) forbidden.add(d)
    for (const r of item.entry.reveals ?? []) forbidden.add(keyLine(r))
  }
  for (const d of newDevices) forbidden.add(d)

  const pinnedDevices = new Set(pinnedHead.devices)
  const eligible = localKeys.filter((k) => {
    if (!pinnedDevices.has(k.line)) return false
    if (suiteInfo(k.line)?.allowsRecovery !== true) return false
    if (forbidden.has(k.line)) return false
    return true
  })

  const chosen: KeyFile[] = []
  const chosenLines = new Set<string>()
  for (const suite of pinnedHead.suites) {
    if (suiteInfo(suite)?.allowsRecovery !== true) {
      throw new Failure(`Your pinned head requires suite ${suite}, which is not allowed for guardian recovery.`)
    }
    const match = eligible.find((k) => k.type === suite)
    if (!match) {
      throw new Failure(
        `This computer does not hold an eligible device key for your required suite ${suite} at pinned head. Nothing was signed.`,
      )
    }
    if (!chosenLines.has(match.line)) {
      chosenLines.add(match.line)
      chosen.push(match)
    }
  }

  const headHasHardware = pinnedHead.devices.some(isHardwareSuite)
  if (headHasHardware && !chosen.some((k) => isHardwareSuite(k.line))) {
    const hw = eligible.find((k) => isHardwareSuite(k.line))
    if (!hw) {
      throw new Failure(
        'Your pinned head includes a FIDO2 hardware key, so you must approve with an eligible hardware key on this computer. Nothing was signed.',
      )
    }
    chosenLines.add(hw.line)
    chosen.push(hw)
  }

  return chosen
}

/**
 * Merges device signatures and guardian approvals for a guardian recovery entry.
 * Rejects mismatched `entryId`, unpinned/unknown guardians, mismatched `keylog` pins,
 * duplicate guardian approvals, and missing approvals. Deduplicates exact signature strings.
 */
export function mergeRecoverySignatures(
  deviceSignatures: readonly string[],
  approvals: readonly RecoveryApproval[],
  expectedEntryId: string,
  expectedSigners: readonly GuardianSigner[],
): string[] {
  const pinnedByGuardian = new Map(expectedSigners.map((s) => [s.person, s.keylog]))
  const seenGuardians = new Set<string>()
  const merged: string[] = []
  const seenSigs = new Set<string>()

  const addSig = (sig: string) => {
    if (!seenSigs.has(sig)) {
      seenSigs.add(sig)
      merged.push(sig)
    }
  }

  for (const sig of deviceSignatures) addSig(sig)

  for (const approval of approvals) {
    if (approval.entryId !== expectedEntryId) {
      throw new Failure(
        `Guardian approval from ${approval.guardian} is for entry ${approval.entryId}, not ${expectedEntryId}.`,
      )
    }
    const pinnedKeylog = pinnedByGuardian.get(approval.guardian)
    if (pinnedKeylog === undefined) {
      throw new Failure(`Guardian ${approval.guardian} is not pinned in this recovery request.`)
    }
    if (approval.keylog !== pinnedKeylog) {
      throw new Failure(
        `Guardian ${approval.guardian} signed at head ${approval.keylog}, which does not match pinned head ${pinnedKeylog}.`,
      )
    }
    if (seenGuardians.has(approval.guardian)) {
      throw new Failure(`You gave more than one approval from guardian ${approval.guardian}.`)
    }
    seenGuardians.add(approval.guardian)
    for (const sig of approval.signatures) addSig(sig)
  }

  const missing = expectedSigners.filter((s) => !seenGuardians.has(s.person)).map((s) => s.person)
  if (missing.length) {
    throw new Failure(
      `Missing guardian approval(s) for ${missing.join(', ')} (got ${seenGuardians.size} of ${expectedSigners.length}).`,
    )
  }

  return merged
}
