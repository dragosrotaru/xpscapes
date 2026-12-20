import { recordId } from '../../release/_domain/record.ts'
import { keyLine, signerAt, type LogState } from './keylog.ts'
import { readPublicKey, verifySignature, XPSCAPES_APPLICATION } from './sshsig.ts'
import { headHasHardwareDevice, isHardwareSuite } from './suites.ts'

/**
 * Pure multi-suite verifier for human-signed statements.
 *
 * Uses WebCrypto only (no Node built-ins) so browsers, Vault, nodes, and CLIs apply one set of rules:
 * - Bounded signature count, key line size, per-signature armor size, and total armor size before any hash or verify.
 * - Every supplied signature must belong to a distinct canonical device key and distinct suite authorized at the
 *   declared key-log head (`signerAt`).
 * - Every suite required by the key-log head and optional policy must have a verified signature (blocks PQ stripping).
 * - If the signer held a FIDO2 hardware device at the declared head or at any later head that still holds any of the
 *   signing keys, at least one hardware key signature is required (blocks pre-hardware head downgrade while allowing
 *   software post-quantum co-signatures alongside a hardware signature).
 * - Any invalid signature or unmet requirement always overrides `cannot-verify` from an unsupported suite.
 */

export const MAX_STATEMENT_SIGNATURES = 16
export const MAX_STATEMENT_SIGNATURE_TEXT = 32_768
export const MAX_STATEMENT_SIGNATURE_TEXT_TOTAL = 262_144

const MAX_STATEMENT_KEY_TEXT = 16_384

export type StatementSignature = {
  readonly key: string
  readonly signature: string
}

export type VerifyStatementOptions = {
  readonly requireHead?: boolean
  readonly requiredSuites?: readonly string[]
  readonly statementId?: string
  readonly allowedWebAuthnRpIds?: readonly string[]
}

export type StatementCheck =
  | {
      readonly status: 'valid'
      readonly id: string
      readonly suites: readonly string[]
      readonly keys: readonly string[]
    }
  | {
      readonly status: 'invalid' | 'cannot-verify'
      readonly id?: string
      readonly reason: string
    }

function asciiOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Returns the deduplicated union of suites required by a signer's key-log head and an optional policy,
 * in canonical ascending ASCII order.
 */
export function requiredSuitesForSigner(
  entrySuites: readonly string[],
  policyRequiredSuites?: readonly string[],
): string[] {
  return [...new Set([...entrySuites, ...(policyRequiredSuites ?? [])])].toSorted(asciiOrder)
}

/**
 * Verifies one or more human signatures over `bytes` under `namespace` against `log` at `keylogHeadId`.
 */
export async function verifyHumanStatementSignatures(
  bytes: Uint8Array,
  namespace: string,
  keylogHeadId: string,
  signatures: readonly StatementSignature[],
  log: LogState | undefined,
  options?: VerifyStatementOptions,
): Promise<StatementCheck> {
  // Pre-decode DoS bounds BEFORE any hashing or cryptographic verification.
  if (!(bytes instanceof Uint8Array)) {
    return { status: 'invalid', reason: 'The statement bytes are invalid.' }
  }
  if (typeof namespace !== 'string' || namespace.length === 0) {
    return { status: 'invalid', reason: 'The statement namespace is missing.' }
  }
  if (typeof keylogHeadId !== 'string' || keylogHeadId.length === 0) {
    return { status: 'invalid', reason: 'The statement key log head ID is missing.' }
  }
  if (!Array.isArray(signatures) || signatures.length === 0) {
    return { status: 'invalid', reason: 'The statement must include at least one signature.' }
  }
  if (signatures.length > MAX_STATEMENT_SIGNATURES) {
    return {
      status: 'invalid',
      reason: `The statement has more than ${MAX_STATEMENT_SIGNATURES} signatures.`,
    }
  }

  let totalSigChars = 0
  for (const rawItem of signatures as readonly unknown[]) {
    if (!isPlainObject(rawItem) || !Object.hasOwn(rawItem, 'key') || !Object.hasOwn(rawItem, 'signature')) {
      return { status: 'invalid', reason: 'Each statement signature must be an object with key and signature strings.' }
    }
    const { key, signature } = rawItem
    if (typeof key !== 'string' || key.length === 0 || key.length > MAX_STATEMENT_KEY_TEXT) {
      return { status: 'invalid', reason: 'A statement signature has an empty or oversized public key.' }
    }
    if (typeof signature !== 'string' || signature.length === 0 || signature.length > MAX_STATEMENT_SIGNATURE_TEXT) {
      return { status: 'invalid', reason: 'A statement signature is empty or exceeds the maximum length.' }
    }
    totalSigChars += signature.length
    if (totalSigChars > MAX_STATEMENT_SIGNATURE_TEXT_TOTAL) {
      return { status: 'invalid', reason: 'The combined statement signatures exceed the maximum total length.' }
    }
  }

  if (!log) {
    return { status: 'cannot-verify', reason: 'The reader does not have the key log of the signer.' }
  }

  const id = options?.statementId ?? (await recordId('stmt1', bytes))

  if (options?.requireHead && keylogHeadId !== log.head) {
    return {
      status: 'invalid',
      reason: 'The statement must be signed at the current head of the key log.',
      id,
    }
  }

  const entryIndex = log.entries.findIndex((e) => e.id === keylogHeadId)
  if (entryIndex < 0) {
    return { status: 'invalid', reason: 'The key log does not contain the declared head.', id }
  }

  const entry = log.entries[entryIndex]!.entry
  const needed = requiredSuitesForSigner(entry.suites, options?.requiredSuites)
  if (needed.length === 0) {
    return { status: 'invalid', reason: 'The key log head declares no required signing suites.', id }
  }

  const seenKeys = new Set<string>()
  const seenSuites = new Set<string>()
  const verifiedSuites = new Set<string>()
  const verifiedKeys: string[] = []
  let unsupportedReason: string | undefined

  for (const sig of signatures) {
    let normalizedKey: string
    let pub: { type: string; blob: Uint8Array }
    try {
      normalizedKey = keyLine(sig.key)
      pub = readPublicKey(normalizedKey)
    } catch (error) {
      return {
        status: 'invalid',
        reason: error instanceof Error ? error.message : 'The signing public key is not valid.',
        id,
      }
    }

    if (seenKeys.has(normalizedKey)) {
      return { status: 'invalid', reason: 'The statement contains duplicate signatures from the same key.', id }
    }
    if (seenSuites.has(pub.type)) {
      return {
        status: 'invalid',
        reason: `The statement contains duplicate signatures for suite ${pub.type}.`,
        id,
      }
    }
    seenKeys.add(normalizedKey)
    seenSuites.add(pub.type)

    const device = signerAt(log, keylogHeadId, normalizedKey, id)
    if (device.status !== 'valid') {
      return { status: device.status, reason: device.reason, id }
    }

    const result = await verifySignature(sig.signature, bytes, {
      namespace,
      key: pub.blob,
      application: XPSCAPES_APPLICATION,
      present: true,
      verified: true,
      ...(options?.allowedWebAuthnRpIds ? { allowedWebAuthnRpIds: options.allowedWebAuthnRpIds } : {}),
    })

    if (result.status === 'invalid') {
      return { status: 'invalid', reason: result.reason, id }
    }
    if (result.status === 'unsupported') {
      if (unsupportedReason === undefined || result.reason < unsupportedReason) {
        unsupportedReason = result.reason
      }
      continue
    }

    verifiedSuites.add(pub.type)
    verifiedKeys.push(normalizedKey)
  }

  // Deterministic invalid checks before `cannot-verify`: stripping a required suite or omitting a required
  // hardware key must never be downgraded to `cannot-verify` by an accompanying unsupported signature.
  const presentSuites = unsupportedReason === undefined ? verifiedSuites : seenSuites
  for (const suite of needed) {
    if (!presentSuites.has(suite)) {
      return {
        status: 'invalid',
        reason: `The statement is missing a required signature for suite ${suite}.`,
        id,
      }
    }
  }

  const candidateKeys = unsupportedReason === undefined ? verifiedKeys : [...seenKeys]
  const requiresHardware =
    headHasHardwareDevice(entry) ||
    log.entries
      .slice(entryIndex)
      .some(({ entry: later }) => headHasHardwareDevice(later) && candidateKeys.some((k) => later.devices.includes(k)))

  if (requiresHardware && !candidateKeys.some(isHardwareSuite)) {
    return { status: 'invalid', reason: 'A human act needs a hardware key.', id }
  }

  if (unsupportedReason !== undefined) {
    return { status: 'cannot-verify', reason: unsupportedReason, id }
  }

  return {
    status: 'valid',
    id,
    suites: [...verifiedSuites].toSorted(asciiOrder),
    keys: verifiedKeys,
  }
}
