import { createHash } from 'node:crypto'
import {
  keyLine,
  MAX_ENTRY_SIGNATURE_TEXT_TOTAL,
  MAX_ENTRY_SIGNATURES,
  MAX_SIGNATURE_TEXT,
  type LogState,
  type Signed,
} from '@xpscapes/protocol/keylog'
import { decodeRecord } from '@xpscapes/protocol/record'
import { readPublicKey, verifySignature, XPSCAPES_APPLICATION } from '@xpscapes/protocol/sshsig'
import { hasHardwareSuite as hasHardwareSuiteId, meetsHumanCustody } from '@xpscapes/protocol/suites'
import { decodeBase64Strict, HttpError } from '../../../lib/http.ts'

export const PERSON_ID_RE = /^keylog1:[0-9a-f]{64}$/
export const MAX_KEYLOG_ENTRIES = 128
export const MAX_KEYLOG_ENTRY_BYTES = 64 * 1024
export const VAULT_KEY_BIND_NAMESPACE = 'xpscapes-vault-key@1'

export type WireSignedEntry = {
  readonly bytes: string
  readonly signatures: readonly string[]
}

export type StoredVaultPublicKey = {
  readonly suite: 'hybrid-mlkem1024-x25519@1'
  readonly id: string
  readonly x25519SpkiBase64: string
  readonly mlkemSpkiBase64: string
}

export type StoredVaultKeyBinding = {
  readonly recordBytesBase64: string
  readonly signer: {
    readonly key: string
    readonly keylog: string
    readonly signature: string
  }
}

export type StoredIdentity = {
  readonly person: string
  readonly head: string
  readonly seq: number
  readonly updatedAt: string
  readonly devices: readonly string[]
  readonly suites: readonly string[]
  readonly log: readonly WireSignedEntry[]
  readonly vaultPublicKey?: StoredVaultPublicKey
  readonly vaultKeyBinding?: StoredVaultKeyBinding
}

export function personHexOf(person: string): string {
  if (!PERSON_ID_RE.test(person)) {
    throw new HttpError(400, 'Expected person ID formatted as keylog1:<64 lowercase hex>.')
  }
  return person.slice('keylog1:'.length)
}

export function parseWireLog(input: unknown): { wire: WireSignedEntry[]; signed: Signed[] } {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_KEYLOG_ENTRIES) {
    throw new HttpError(400, `Key log must be a non-empty array of at most ${MAX_KEYLOG_ENTRIES} entries.`)
  }
  const wire: WireSignedEntry[] = []
  const signed: Signed[] = []
  for (const item of input) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new HttpError(400, 'Each key log entry must be an object with bytes and signatures.')
    }
    const obj = item as Record<string, unknown>
    if (
      typeof obj.bytes !== 'string' ||
      !Array.isArray(obj.signatures) ||
      obj.signatures.length > MAX_ENTRY_SIGNATURES
    ) {
      throw new HttpError(400, 'Invalid key log entry fields.')
    }
    const signatures: string[] = []
    let totalSigText = 0
    for (const sig of obj.signatures) {
      if (typeof sig !== 'string' || !sig.length || sig.length > MAX_SIGNATURE_TEXT) {
        throw new HttpError(400, 'Invalid signature string inside key log entry.')
      }
      totalSigText += sig.length
      signatures.push(sig)
    }
    if (totalSigText > MAX_ENTRY_SIGNATURE_TEXT_TOTAL) {
      throw new HttpError(400, 'Key log entry signatures are too large in total.')
    }
    const bytes = decodeBase64Strict(obj.bytes, MAX_KEYLOG_ENTRY_BYTES)
    wire.push({ bytes: obj.bytes, signatures })
    signed.push({ bytes, signatures })
  }
  return { wire, signed }
}

export function hasHardwareSuite(state: LogState): boolean {
  const head = state.entries.at(-1)
  if (!head) return false
  return hasHardwareSuiteId(head.entry.suites)
}

/** When the named key-log head contains a FIDO2 hardware device, only a FIDO2 hardware device may sign a human act. */
export function assertHumanHardwareDevice(state: LogState, keylogHeadId: string, normalizedKey: string): void {
  const entry = state.entries.find((e) => e.id === keylogHeadId)?.entry
  if (!entry) return
  if (!meetsHumanCustody(entry, normalizedKey)) {
    throw new HttpError(
      403,
      'This key-log head includes a FIDO2 hardware key; a non-hardware or unrecognized key cannot authorize a human act.',
    )
  }
}

export function formatAllowedSigners(identities: readonly StoredIdentity[]): string {
  const lines: string[] = []
  for (const identity of identities) {
    for (const device of identity.devices) {
      lines.push(`${identity.person} ${device}`)
    }
  }
  return lines.join('\n') + (lines.length ? '\n' : '')
}

function deriveVaultPublicKeyId(pk: StoredVaultPublicKey): string {
  const x25519Spki = decodeBase64Strict(pk.x25519SpkiBase64, 4096)
  const mlkemSpki = decodeBase64Strict(pk.mlkemSpkiBase64, 8192)
  return (
    'vaultkey1:' +
    createHash('sha384')
      .update(pk.suite, 'utf8')
      .update('\0')
      .update(x25519Spki)
      .update(mlkemSpki)
      .digest('hex')
      .slice(0, 32)
  )
}

/**
 * Cryptographically verifies a signed `xpscapes-vault-key@1` binding card submitted beside a key log,
 * checking canonical record fields, SPKI-derived `vaultkey1:` ID, active head device, P1 hardware rule,
 * and UP+UV SSHSIG signature.
 */
export async function verifyAndExtractVaultKeyBinding(
  rawBinding: unknown,
  state: LogState,
): Promise<{ vaultPublicKey: StoredVaultPublicKey; vaultKeyBinding: StoredVaultKeyBinding }> {
  if (!rawBinding || typeof rawBinding !== 'object' || Array.isArray(rawBinding)) {
    throw new HttpError(400, 'vaultKeyBinding must be an object with recordBytesBase64 and signer.')
  }
  const obj = rawBinding as Record<string, unknown>
  if (typeof obj.recordBytesBase64 !== 'string' || !obj.signer || typeof obj.signer !== 'object') {
    throw new HttpError(400, 'Malformed vaultKeyBinding payload.')
  }
  const signer = obj.signer as Record<string, unknown>
  if (typeof signer.key !== 'string' || typeof signer.keylog !== 'string' || typeof signer.signature !== 'string') {
    throw new HttpError(400, 'Malformed signer in vaultKeyBinding.')
  }

  const recordBytes = decodeBase64Strict(obj.recordBytesBase64, 32 * 1024)
  let parsed: unknown
  try {
    parsed = decodeRecord(recordBytes)
  } catch {
    throw new HttpError(400, 'Malformed vaultKeyBinding canonical record.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'vaultKeyBinding record must be a canonical map.')
  }
  const r = parsed as Record<string, unknown>
  const expectedKeys = ['v', 'kind', 'person', 'vaultKeyId', 'suite', 'x25519SpkiBase64', 'mlkemSpkiBase64']
  if (Object.keys(r).length !== expectedKeys.length || !expectedKeys.every((k) => Object.hasOwn(r, k))) {
    throw new HttpError(400, 'vaultKeyBinding record must contain exact required fields.')
  }
  if (
    r.v !== 1 ||
    r.kind !== 'vault-key' ||
    r.person !== state.person ||
    r.suite !== 'hybrid-mlkem1024-x25519@1' ||
    typeof r.vaultKeyId !== 'string' ||
    typeof r.x25519SpkiBase64 !== 'string' ||
    typeof r.mlkemSpkiBase64 !== 'string'
  ) {
    throw new HttpError(400, 'Invalid vaultKeyBinding fields or person mismatch.')
  }

  const vaultPublicKey: StoredVaultPublicKey = {
    suite: r.suite,
    id: r.vaultKeyId,
    x25519SpkiBase64: r.x25519SpkiBase64,
    mlkemSpkiBase64: r.mlkemSpkiBase64,
  }
  if (deriveVaultPublicKeyId(vaultPublicKey) !== vaultPublicKey.id) {
    throw new HttpError(400, 'vaultKeyBinding vaultKeyId does not match SPKI bytes.')
  }

  if (signer.keylog !== state.head) {
    throw new HttpError(400, 'vaultKeyBinding must be signed at the current head of the identity key log.')
  }
  const headEntry = state.entries.at(-1)?.entry
  if (!headEntry) throw new HttpError(400, 'Empty key log state.')

  let normalizedKey: string
  try {
    normalizedKey = keyLine(signer.key)
  } catch {
    throw new HttpError(400, 'Invalid signer public key in vaultKeyBinding.')
  }
  if (!headEntry.devices.includes(normalizedKey)) {
    throw new HttpError(403, 'vaultKeyBinding signer is not an active device in the identity key log.')
  }
  assertHumanHardwareDevice(state, signer.keylog, normalizedKey)

  const sigCheck = await verifySignature(signer.signature, recordBytes, {
    namespace: VAULT_KEY_BIND_NAMESPACE,
    key: readPublicKey(normalizedKey).blob,
    application: XPSCAPES_APPLICATION,
    present: true,
    verified: true,
  })
  if (sigCheck.status !== 'valid') {
    throw new HttpError(403, `Invalid vaultKeyBinding signature: ${sigCheck.reason ?? sigCheck.status}`)
  }

  return {
    vaultPublicKey,
    vaultKeyBinding: {
      recordBytesBase64: obj.recordBytesBase64,
      signer: {
        key: normalizedKey,
        keylog: signer.keylog,
        signature: signer.signature,
      },
    },
  }
}
