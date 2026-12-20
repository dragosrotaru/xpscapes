import { createHash } from 'node:crypto'
import { keyLine, type LogState } from '@xpscapes/protocol/keylog'
import { decodeRecord, encodeRecord } from '@xpscapes/protocol/record'
import { readPublicKey, verifySignature, XPSCAPES_APPLICATION } from '@xpscapes/protocol/sshsig'
import { meetsHumanCustody } from '@xpscapes/protocol/suites'
import { VaultHttpError } from '../../../lib/security.ts'
import { decodeB64 } from '../../../lib/store.ts'
import type { SerializedVaultPublicKey } from '../_repo/vault-repo.ts'

export const VAULT_KEY_BIND_NAMESPACE = 'xpscapes-vault-key@1'

export type VaultKeyBinding = {
  readonly recordBytesBase64: string
  readonly signer: {
    readonly key: string
    readonly keylog: string
    readonly signature: string
  }
}

export function deriveVaultPublicKeyId(pk: SerializedVaultPublicKey): string {
  const x25519Spki = decodeB64(pk.x25519SpkiBase64)
  const mlkemSpki = decodeB64(pk.mlkemSpkiBase64)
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

export function encodeVaultKeyBindingRecord(person: string, pk: SerializedVaultPublicKey): Uint8Array {
  return encodeRecord({
    v: 1,
    kind: 'vault-key',
    person,
    vaultKeyId: pk.id,
    suite: pk.suite,
    x25519SpkiBase64: pk.x25519SpkiBase64,
    mlkemSpkiBase64: pk.mlkemSpkiBase64,
  })
}

/**
 * Cryptographically verifies that `binding` proves `expectedPerson` (via an active device at `state.head`,
 * enforcing hardware-key custody rules when `state.head` includes a hardware device) bound `expectedPublicKey` to their identity.
 */
export async function verifyVaultKeyBinding(options: {
  readonly binding: VaultKeyBinding | undefined
  readonly expectedPerson: string
  readonly expectedPublicKey: SerializedVaultPublicKey
  readonly state: LogState
}): Promise<void> {
  const { binding, expectedPerson, expectedPublicKey, state } = options
  if (!binding || typeof binding !== 'object' || typeof binding.recordBytesBase64 !== 'string' || !binding.signer) {
    throw new VaultHttpError(
      400,
      'Missing cryptographic vaultKeyBinding signature proving this person owns the PQ vault key.',
    )
  }

  if (expectedPublicKey.suite !== 'hybrid-mlkem1024-x25519@1') {
    throw new VaultHttpError(400, 'Unsupported PQ vault public key suite.')
  }
  const derivedId = deriveVaultPublicKeyId(expectedPublicKey)
  if (expectedPublicKey.id !== derivedId) {
    throw new VaultHttpError(400, 'PQ vault public key ID does not match its SPKI bytes.')
  }

  let recordBytes: Uint8Array
  let parsed: unknown
  try {
    recordBytes = decodeB64(binding.recordBytesBase64)
    parsed = decodeRecord(recordBytes)
  } catch {
    throw new VaultHttpError(400, 'Malformed vaultKeyBinding canonical record.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new VaultHttpError(400, 'vaultKeyBinding record must be a canonical map.')
  }
  const r = parsed as Record<string, unknown>
  const expectedKeys = ['v', 'kind', 'person', 'vaultKeyId', 'suite', 'x25519SpkiBase64', 'mlkemSpkiBase64']
  if (Object.keys(r).length !== expectedKeys.length || !expectedKeys.every((k) => Object.hasOwn(r, k))) {
    throw new VaultHttpError(400, 'vaultKeyBinding record must contain exact required fields.')
  }
  if (
    r.v !== 1 ||
    r.kind !== 'vault-key' ||
    r.person !== expectedPerson ||
    r.vaultKeyId !== expectedPublicKey.id ||
    r.suite !== expectedPublicKey.suite ||
    r.x25519SpkiBase64 !== expectedPublicKey.x25519SpkiBase64 ||
    r.mlkemSpkiBase64 !== expectedPublicKey.mlkemSpkiBase64
  ) {
    throw new VaultHttpError(400, 'vaultKeyBinding does not match this person or PQ vault public key.')
  }

  const { key, keylog, signature } = binding.signer
  if (typeof key !== 'string' || typeof keylog !== 'string' || typeof signature !== 'string') {
    throw new VaultHttpError(400, 'Malformed signer in vaultKeyBinding.')
  }
  if (keylog !== state.head) {
    throw new VaultHttpError(400, 'vaultKeyBinding must be signed at the current head of the contact key log.')
  }
  const headEntry = state.entries.at(-1)?.entry
  if (!headEntry) {
    throw new VaultHttpError(400, 'Empty key log state.')
  }
  let normalizedKey: string
  let pub: ReturnType<typeof readPublicKey>
  try {
    normalizedKey = keyLine(key)
    pub = readPublicKey(normalizedKey)
  } catch (error) {
    throw new VaultHttpError(
      400,
      `Invalid signer public key in vaultKeyBinding: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!headEntry.devices.includes(normalizedKey)) {
    throw new VaultHttpError(400, 'vaultKeyBinding signer is not an active device in the contact key log.')
  }
  // If the key-log head holds a FIDO2 hardware key, only a FIDO2 hardware key may bind a PQ vault key.
  if (!meetsHumanCustody(headEntry, normalizedKey)) {
    throw new VaultHttpError(403, 'vaultKeyBinding must be signed by a FIDO2 hardware key.')
  }

  const check = await verifySignature(signature, recordBytes, {
    namespace: VAULT_KEY_BIND_NAMESPACE,
    key: pub.blob,
    application: XPSCAPES_APPLICATION,
    present: true,
    verified: true,
  })
  if (check.status !== 'valid') {
    throw new VaultHttpError(400, `Invalid vaultKeyBinding signature: ${check.reason ?? check.status}`)
  }
}
