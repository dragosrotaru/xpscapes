import { compareUtf8 } from '@xpscapes/protocol/canonical'
import {
  KEYLOG_NAMESPACE,
  KEYLOG_VERSION,
  MAX_ENTRY_BYTES,
  MAX_ENTRY_GUARDIANS,
  MAX_ENTRY_SIGNATURES,
  MAX_LOG_ENTRIES,
  MAX_SIGNATURE_TEXT,
  commitment,
  decodeEntry,
  encodeEntry,
  keyLine,
  type Entry,
  type GuardianSigner,
  type Guardians,
  type Signed,
} from '@xpscapes/protocol/keylog'
import { recordId } from '@xpscapes/protocol/record'
import { WEBAUTHN_SK_P256, readKeyBlob, readPublicKey, strictBase64 } from '@xpscapes/protocol/sshsig'
import { isPasskeySuite, suiteInfo } from '@xpscapes/protocol/suites'
import {
  encodeWebAuthnPublicKey,
  encodeWebAuthnSignature,
  sshsigPreimage,
  toBase64Url,
} from '@xpscapes/protocol/webauthn'
import { VaultHttpError } from '../../../lib/security.ts'
import { encodeB64 } from '../../../lib/store.ts'
import type { WireLogEntry } from './identity.ts'

export const VAULT_RECOVERY_REQUEST_KIND = 'xpscapes-guardian-recovery-request'
export const VAULT_RECOVERY_APPROVAL_KIND = 'xpscapes-guardian-approval'

const PERSON_RE = /^keylog1:[0-9a-f]{64}$/
const CREDENTIAL_ID_RE = /^[A-Za-z0-9_-]{1,1024}$/

export function validateCredentialId(value: string): string {
  if (!CREDENTIAL_ID_RE.test(value)) {
    throw new VaultHttpError(400, 'Invalid credentialIdBase64Url: expected 1 to 1024 base64url characters.')
  }
  return value
}

export function validateWireLog(input: unknown, what = 'key log'): { log: Signed[]; wireLog: WireLogEntry[] } {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_LOG_ENTRIES) {
    throw new VaultHttpError(400, `Invalid ${what}: expected 1 to ${MAX_LOG_ENTRIES} entries.`)
  }
  const log: Signed[] = []
  const wireLog: WireLogEntry[] = []
  for (const item of input) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new VaultHttpError(400, `Malformed entry in ${what}.`)
    }
    const rawBytes = (item as Record<string, unknown>).bytes
    const rawSigs = (item as Record<string, unknown>).signatures
    if (typeof rawBytes !== 'string') throw new VaultHttpError(400, `Malformed entry bytes in ${what}.`)
    const decoded = strictBase64(rawBytes)
    if (!decoded || decoded.length === 0 || decoded.length > MAX_ENTRY_BYTES) {
      throw new VaultHttpError(400, `Invalid base64 entry bytes in ${what}.`)
    }
    if (
      !Array.isArray(rawSigs) ||
      rawSigs.length > MAX_ENTRY_SIGNATURES ||
      !rawSigs.every((s) => typeof s === 'string' && s.length <= MAX_SIGNATURE_TEXT)
    ) {
      throw new VaultHttpError(400, `Malformed signatures in ${what}.`)
    }
    log.push({ bytes: decoded, signatures: [...(rawSigs as string[])] })
    wireLog.push({ bytes: rawBytes, signatures: [...(rawSigs as string[])] })
  }
  return { log, wireLog }
}

export type WebAuthnAssertionInput = {
  readonly publicKeyLine: string
  readonly authenticatorDataBase64: string
  readonly clientDataJsonBase64: string
  readonly signatureDerBase64: string
  readonly origin: string
}

export type VaultRecoveryRequest = {
  readonly v: 1
  readonly kind: typeof VAULT_RECOVERY_REQUEST_KIND
  readonly person: string
  readonly entryId: string
  readonly log: readonly WireLogEntry[]
  readonly entryBytes: string
  readonly deviceSignatures: readonly string[]
}

export type VaultRecoveryApproval = {
  readonly v: 1
  readonly kind: typeof VAULT_RECOVERY_APPROVAL_KIND
  readonly guardian: string
  readonly keylog: string
  readonly entryId: string
  readonly signatures: readonly string[]
}

export function normalizeGuardianSet(
  input: { readonly threshold: number; readonly members: readonly string[] },
  selfPerson?: string,
): Guardians {
  if (!Array.isArray(input.members) || input.members.length < 2 || input.members.length > MAX_ENTRY_GUARDIANS) {
    throw new VaultHttpError(400, `Guardians must contain 2 to ${MAX_ENTRY_GUARDIANS} person IDs.`)
  }
  const seen = new Set<string>()
  for (const member of input.members) {
    if (typeof member !== 'string' || !PERSON_RE.test(member)) {
      throw new VaultHttpError(400, `Invalid guardian person ID: ${String(member)}`)
    }
    if (selfPerson && member === selfPerson) {
      throw new VaultHttpError(400, 'You cannot name yourself as a guardian.')
    }
    if (seen.has(member)) {
      throw new VaultHttpError(400, `Duplicate guardian person ID: ${member}`)
    }
    seen.add(member)
  }
  if (!Number.isSafeInteger(input.threshold) || input.threshold < 2 || input.threshold > input.members.length) {
    throw new VaultHttpError(400, `Guardian threshold must be an integer from 2 to ${input.members.length}.`)
  }
  return {
    threshold: input.threshold,
    members: [...input.members].toSorted(compareUtf8),
  }
}

export function assemblePasskeySignature(assertion: WebAuthnAssertionInput, namespace: string): string {
  if (!assertion || typeof assertion !== 'object') {
    throw new VaultHttpError(400, 'Invalid WebAuthn assertion object.')
  }
  const authData = strictBase64(String(assertion.authenticatorDataBase64 ?? ''))
  const clientData = strictBase64(String(assertion.clientDataJsonBase64 ?? ''))
  const sigDer = strictBase64(String(assertion.signatureDerBase64 ?? ''))
  if (!authData || !clientData || !sigDer) {
    throw new VaultHttpError(
      400,
      'WebAuthn assertion fields authenticatorDataBase64, clientDataJsonBase64, and signatureDerBase64 must be canonical base64.',
    )
  }
  try {
    return encodeWebAuthnSignature({
      publicKeyLine: String(assertion.publicKeyLine ?? ''),
      namespace,
      authenticatorData: authData,
      clientDataJSON: clientData,
      signatureDer: sigDer,
      origin: String(assertion.origin ?? ''),
    })
  } catch (error) {
    throw new VaultHttpError(400, error instanceof Error ? error.message : 'Invalid WebAuthn assertion.')
  }
}

export function resolvePasskeyPublicKeyLine(input: {
  readonly publicKeyLine?: string
  readonly publicKeyRawBase64?: string
  readonly rpId?: string
}): string {
  let canonical: string
  if (typeof input.publicKeyLine === 'string' && input.publicKeyLine.trim()) {
    try {
      canonical = keyLine(input.publicKeyLine.trim())
    } catch (error) {
      throw new VaultHttpError(400, error instanceof Error ? error.message : 'Invalid publicKeyLine.')
    }
  } else if (typeof input.publicKeyRawBase64 === 'string' && input.publicKeyRawBase64.trim()) {
    const raw = strictBase64(input.publicKeyRawBase64.trim())
    if (!raw) throw new VaultHttpError(400, 'publicKeyRawBase64 must be canonical base64.')
    const rpId = typeof input.rpId === 'string' && input.rpId.trim() ? input.rpId.trim() : 'localhost'
    try {
      canonical = encodeWebAuthnPublicKey(raw, rpId)
    } catch (error) {
      throw new VaultHttpError(400, error instanceof Error ? error.message : 'Invalid WebAuthn P-256 public key.')
    }
  } else {
    throw new VaultHttpError(400, 'Provide publicKeyLine or publicKeyRawBase64.')
  }

  let parsed: ReturnType<typeof readPublicKey>
  let parts: ReturnType<typeof readKeyBlob>
  try {
    parsed = readPublicKey(canonical)
    parts = readKeyBlob(parsed.blob)
  } catch (error) {
    throw new VaultHttpError(400, error instanceof Error ? error.message : 'Invalid WebAuthn public key.')
  }
  if (parsed.type !== WEBAUTHN_SK_P256) {
    throw new VaultHttpError(400, `Passkey identity requires a ${WEBAUTHN_SK_P256} public key.`)
  }
  if (parts.application !== 'localhost') {
    throw new VaultHttpError(
      400,
      `Vault passkey identities are restricted to RP ID "localhost", got "${parts.application ?? ''}".`,
    )
  }
  return canonical
}

export async function buildPasskeyInceptionEntry(params: {
  readonly publicKeyLine: string
  readonly guardians?: { readonly threshold: number; readonly members: readonly string[] }
  readonly recoveryPublicKeys?: readonly string[]
}): Promise<{
  readonly entry: Entry
  readonly entryBytes: Uint8Array
  readonly entryBytesBase64: string
  readonly challengeBase64Url: string
  readonly namespace: string
}> {
  const canonicalDevice = resolvePasskeyPublicKeyLine({ publicKeyLine: params.publicKeyLine })
  const guardians = params.guardians ? normalizeGuardianSet(params.guardians) : undefined

  const recoveryLines: string[] = []
  for (const rawKey of params.recoveryPublicKeys ?? []) {
    if (typeof rawKey !== 'string' || !rawKey.trim()) {
      throw new VaultHttpError(400, 'Each recovery public key must be a non-empty .pub line.')
    }
    let clean: string
    try {
      clean = keyLine(rawKey.trim())
    } catch (error) {
      throw new VaultHttpError(400, error instanceof Error ? error.message : 'Invalid recovery public key.')
    }
    if (suiteInfo(clean)?.allowsRecovery !== true) {
      throw new VaultHttpError(400, `Recovery key suite is not allowed for recovery: ${clean.split(' ')[0]}.`)
    }
    if (clean === canonicalDevice) {
      throw new VaultHttpError(400, 'A recovery key cannot be the same as the device key.')
    }
    recoveryLines.push(clean)
  }

  if (!guardians && recoveryLines.length === 0) {
    throw new VaultHttpError(
      400,
      'A passkey identity requires either social guardians (2 or more friends) or at least one recovery public key.',
    )
  }

  const next = [...new Set(await Promise.all(recoveryLines.map((k) => commitment(k))))].toSorted(compareUtf8)
  const entry: Entry = {
    v: KEYLOG_VERSION,
    kind: 'inception',
    seq: 0,
    previous: null,
    devices: [canonicalDevice],
    next,
    retain: [],
    suites: [WEBAUTHN_SK_P256],
    ...(guardians ? { guardians } : {}),
  }
  const entryBytes = encodeEntry(entry)
  const preimage = await sshsigPreimage(entryBytes, KEYLOG_NAMESPACE)
  return {
    entry,
    entryBytes,
    entryBytesBase64: encodeB64(entryBytes),
    challengeBase64Url: toBase64Url(preimage),
    namespace: KEYLOG_NAMESPACE,
  }
}

export async function buildGuardianRecoveryEntry(params: {
  readonly before: { readonly id: string; readonly entry: Entry }
  readonly newDevicePublicKeyLines: readonly string[]
  readonly guardianSigners: readonly GuardianSigner[]
  readonly recoveryPublicKeys?: readonly string[]
}): Promise<{
  readonly entry: Entry
  readonly entryBytes: Uint8Array
  readonly entryBytesBase64: string
  readonly entryId: string
  readonly challengeBase64Url: string
  readonly addedDevices: readonly string[]
  readonly needsPasskeySigning: boolean
}> {
  const beforeGuardians = params.before.entry.guardians
  if (!beforeGuardians) {
    throw new VaultHttpError(400, 'This identity has no guardians configured on its current head.')
  }
  if (!Array.isArray(params.newDevicePublicKeyLines) || params.newDevicePublicKeyLines.length === 0) {
    throw new VaultHttpError(400, 'Provide at least one new device public key line.')
  }
  const cleanDevices: string[] = []
  for (const raw of params.newDevicePublicKeyLines) {
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new VaultHttpError(400, 'Each new device public key must be a non-empty .pub line.')
    }
    let clean: string
    try {
      clean = keyLine(raw.trim())
    } catch (error) {
      throw new VaultHttpError(400, error instanceof Error ? error.message : 'Invalid device public key.')
    }
    if (suiteInfo(clean) === undefined) {
      throw new VaultHttpError(400, `Unsupported device key suite: ${clean.split(' ')[0]}.`)
    }
    cleanDevices.push(clean)
  }
  if (new Set(cleanDevices).size !== cleanDevices.length) {
    throw new VaultHttpError(400, 'Duplicate new device public keys are not allowed.')
  }

  const cleanRecovery: string[] = []
  for (const raw of params.recoveryPublicKeys ?? []) {
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new VaultHttpError(400, 'Each recovery public key must be a non-empty .pub line.')
    }
    let clean: string
    try {
      clean = keyLine(raw.trim())
    } catch (error) {
      throw new VaultHttpError(400, error instanceof Error ? error.message : 'Invalid recovery public key.')
    }
    if (suiteInfo(clean)?.allowsRecovery !== true) {
      throw new VaultHttpError(400, `Suite is not allowed for recovery keys: ${clean.split(' ')[0]}.`)
    }
    if (cleanDevices.includes(clean)) {
      throw new VaultHttpError(400, 'A recovery key cannot also be a device key.')
    }
    cleanRecovery.push(clean)
  }

  const seenSigners = new Set<string>()
  for (const signer of params.guardianSigners) {
    if (!PERSON_RE.test(signer.person) || !PERSON_RE.test(signer.keylog)) {
      throw new VaultHttpError(400, 'Each guardian signer must have a valid person and keylog ID.')
    }
    if (!beforeGuardians.members.includes(signer.person)) {
      throw new VaultHttpError(400, `${signer.person} is not in the identity's guardian list.`)
    }
    if (seenSigners.has(signer.person)) {
      throw new VaultHttpError(400, `Duplicate guardian signer: ${signer.person}`)
    }
    seenSigners.add(signer.person)
  }
  if (params.guardianSigners.length < beforeGuardians.threshold) {
    throw new VaultHttpError(
      400,
      `At least ${beforeGuardians.threshold} guardians are required, got ${params.guardianSigners.length}.`,
    )
  }

  const sortedDevices = [...cleanDevices].toSorted(compareUtf8)
  const sortedNext = [...new Set(await Promise.all(cleanRecovery.map((k) => commitment(k))))].toSorted(compareUtf8)
  const sortedSuites = [...new Set(sortedDevices.map((d) => d.slice(0, d.indexOf(' '))))].toSorted(compareUtf8)
  const sortedSigners = params.guardianSigners
    .map((s) => ({ person: s.person, keylog: s.keylog }))
    .toSorted((a, b) => compareUtf8(a.person, b.person))

  const entry: Entry = {
    v: KEYLOG_VERSION,
    kind: 'guardian-rotation',
    seq: params.before.entry.seq + 1,
    previous: params.before.id,
    devices: sortedDevices,
    next: sortedNext,
    retain: [],
    suites: sortedSuites,
    guardians: {
      threshold: beforeGuardians.threshold,
      members: [...beforeGuardians.members].toSorted(compareUtf8),
    },
    guardianSigners: sortedSigners,
  }
  const entryBytes = encodeEntry(entry)
  if (entryBytes.byteLength > MAX_ENTRY_BYTES) {
    throw new VaultHttpError(400, 'The recovery entry exceeds the maximum protocol size.')
  }
  const entryId = await recordId('keylog1', entryBytes)
  const challengeBase64Url = toBase64Url(await sshsigPreimage(entryBytes, KEYLOG_NAMESPACE))
  const addedDevices = sortedDevices.filter((d) => !params.before.entry.devices.includes(d))

  return {
    entry,
    entryBytes,
    entryBytesBase64: encodeB64(entryBytes),
    entryId,
    challengeBase64Url,
    addedDevices,
    needsPasskeySigning: addedDevices.some(isPasskeySuite),
  }
}

export function parseVaultRecoveryRequest(input: unknown): {
  readonly request: VaultRecoveryRequest
  readonly log: Signed[]
  readonly entryBytes: Uint8Array
  readonly entry: Entry
} {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new VaultHttpError(400, 'Recovery request must be a JSON object.')
  }
  const obj = input as Record<string, unknown>
  if (obj.v !== 1 || obj.kind !== VAULT_RECOVERY_REQUEST_KIND) {
    throw new VaultHttpError(400, `Expected a v: 1 ${VAULT_RECOVERY_REQUEST_KIND} object.`)
  }
  if (typeof obj.person !== 'string' || !PERSON_RE.test(obj.person)) {
    throw new VaultHttpError(400, 'Recovery request has an invalid person ID.')
  }
  if (typeof obj.entryId !== 'string' || !PERSON_RE.test(obj.entryId)) {
    throw new VaultHttpError(400, 'Recovery request has an invalid entryId.')
  }
  const { log, wireLog } = validateWireLog(obj.log, 'recovery request log')

  if (typeof obj.entryBytes !== 'string') {
    throw new VaultHttpError(400, 'Recovery request is missing entryBytes.')
  }
  const entryBytes = strictBase64(obj.entryBytes)
  if (!entryBytes || entryBytes.length === 0 || entryBytes.length > MAX_ENTRY_BYTES) {
    throw new VaultHttpError(400, 'Recovery request entryBytes is invalid.')
  }
  if (
    !Array.isArray(obj.deviceSignatures) ||
    obj.deviceSignatures.length > MAX_ENTRY_SIGNATURES ||
    !obj.deviceSignatures.every((s) => typeof s === 'string' && s.length <= MAX_SIGNATURE_TEXT)
  ) {
    throw new VaultHttpError(400, 'Recovery request deviceSignatures must be an array of signature strings.')
  }

  let entry: Entry
  try {
    entry = decodeEntry(entryBytes)
  } catch {
    throw new VaultHttpError(400, 'Recovery request entryBytes is not a valid canonical key log entry.')
  }
  if (entry.kind !== 'guardian-rotation' || !entry.guardianSigners) {
    throw new VaultHttpError(400, 'Recovery request entry must be a v: 2 guardian-rotation.')
  }

  return {
    request: {
      v: 1,
      kind: VAULT_RECOVERY_REQUEST_KIND,
      person: obj.person,
      entryId: obj.entryId,
      log: wireLog,
      entryBytes: obj.entryBytes,
      deviceSignatures: [...(obj.deviceSignatures as string[])],
    },
    log,
    entryBytes,
    entry,
  }
}

export function parseVaultRecoveryApproval(input: unknown): VaultRecoveryApproval {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new VaultHttpError(400, 'Guardian approval must be a JSON object.')
  }
  const obj = input as Record<string, unknown>
  if (obj.v !== 1 || obj.kind !== VAULT_RECOVERY_APPROVAL_KIND) {
    throw new VaultHttpError(400, `Expected a v: 1 ${VAULT_RECOVERY_APPROVAL_KIND} object.`)
  }
  if (typeof obj.guardian !== 'string' || !PERSON_RE.test(obj.guardian)) {
    throw new VaultHttpError(400, 'Guardian approval has an invalid guardian person ID.')
  }
  if (typeof obj.keylog !== 'string' || !PERSON_RE.test(obj.keylog)) {
    throw new VaultHttpError(400, 'Guardian approval has an invalid keylog head ID.')
  }
  if (typeof obj.entryId !== 'string' || !PERSON_RE.test(obj.entryId)) {
    throw new VaultHttpError(400, 'Guardian approval has an invalid entryId.')
  }
  if (
    !Array.isArray(obj.signatures) ||
    obj.signatures.length === 0 ||
    obj.signatures.length > MAX_ENTRY_SIGNATURES ||
    !obj.signatures.every((s) => typeof s === 'string' && s.length <= MAX_SIGNATURE_TEXT)
  ) {
    throw new VaultHttpError(400, 'Guardian approval must contain at least one valid signature string.')
  }
  return {
    v: 1,
    kind: VAULT_RECOVERY_APPROVAL_KIND,
    guardian: obj.guardian,
    keylog: obj.keylog,
    entryId: obj.entryId,
    signatures: [...(obj.signatures as string[])],
  }
}

export function mergeVaultRecoverySignatures(
  deviceSignatures: readonly string[],
  approvals: readonly VaultRecoveryApproval[],
  expectedEntryId: string,
  expectedSigners: readonly GuardianSigner[],
): string[] {
  const pinned = new Map(expectedSigners.map((s) => [s.person, s.keylog]))
  const seenGuardians = new Set<string>()
  const merged: string[] = []
  const seenSigs = new Set<string>()

  const add = (sig: string) => {
    if (!seenSigs.has(sig)) {
      seenSigs.add(sig)
      merged.push(sig)
    }
  }

  for (const sig of deviceSignatures) add(sig)

  for (const approval of approvals) {
    if (approval.entryId !== expectedEntryId) {
      throw new VaultHttpError(
        400,
        `Approval from ${approval.guardian} is for entry ${approval.entryId}, expected ${expectedEntryId}.`,
      )
    }
    const expectedHead = pinned.get(approval.guardian)
    if (expectedHead === undefined) {
      throw new VaultHttpError(400, `Guardian ${approval.guardian} is not pinned in this recovery request.`)
    }
    if (approval.keylog !== expectedHead) {
      throw new VaultHttpError(
        400,
        `Guardian ${approval.guardian} signed at head ${approval.keylog}, expected pinned head ${expectedHead}.`,
      )
    }
    if (seenGuardians.has(approval.guardian)) {
      throw new VaultHttpError(400, `Duplicate approval from guardian ${approval.guardian}.`)
    }
    seenGuardians.add(approval.guardian)
    for (const sig of approval.signatures) add(sig)
  }

  const missing = expectedSigners.filter((s) => !seenGuardians.has(s.person)).map((s) => s.person)
  if (missing.length) {
    throw new VaultHttpError(
      400,
      `Missing guardian approval(s) for ${missing.join(', ')} (have ${seenGuardians.size} of ${expectedSigners.length}).`,
    )
  }

  return merged
}
