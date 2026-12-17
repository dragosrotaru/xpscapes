import { randomUUID } from 'node:crypto'
import { encodeRecord } from '@xpscapes/protocol/record'
import {
  generateVaultKeyPair,
  openVaultObject,
  rewrapVaultEnvelope,
  sealVaultObject,
  type VaultKeyPair,
} from '@xpscapes/protocol/vault'
import { VaultHttpError } from '../../../lib/security.ts'
import { decodeB64, encodeB64 } from '../../../lib/store.ts'
import type { ContactsRepo } from '../../contacts/_repo/contacts-repo.ts'
import type { IdentityService } from '../../identity/_services/identity-service.ts'
import {
  encodeVaultKeyBindingRecord,
  VAULT_KEY_BIND_NAMESPACE,
  verifyVaultKeyBinding,
  type VaultKeyBinding,
} from '../_domain/key-binding.ts'
import {
  deserializePublicKey,
  serializePublicKey,
  type LocalVaultRepo,
  type SerializedVaultPublicKey,
  type StoredVaultItem,
} from '../_repo/vault-repo.ts'

const VAULT_PUT_NAMESPACE = 'xpscapes-vault-put@1'

export class LocalVaultService {
  private readonly repo: LocalVaultRepo
  private readonly identity: IdentityService
  private readonly contacts?: ContactsRepo

  constructor(options: { repo: LocalVaultRepo; identity: IdentityService; contacts?: ContactsRepo }) {
    this.repo = options.repo
    this.identity = options.identity
    this.contacts = options.contacts
  }

  private resolvePersonPublicKeys(recipientPersons?: readonly string[]): SerializedVaultPublicKey[] {
    if (!recipientPersons?.length) return []
    if (!this.contacts) throw new VaultHttpError(500, 'Contacts store unavailable for recipient lookup.')
    const out: SerializedVaultPublicKey[] = []
    for (const person of recipientPersons) {
      if (!/^keylog1:[0-9a-f]{64}$/.test(person)) {
        throw new VaultHttpError(400, `Invalid recipient person ID: ${person}`)
      }
      const contact = this.contacts.getContact(person.slice('keylog1:'.length))
      if (!contact) throw new VaultHttpError(404, `Contact ${person} is not in your trusted contacts.`)
      if (!contact.vaultPublicKey) {
        throw new VaultHttpError(
          400,
          `Contact ${contact.displayName} has no PQ vault public key saved yet. Import their Identity & Vault Card first.`,
        )
      }
      out.push(contact.vaultPublicKey)
    }
    return out
  }

  ensureKeyPair(): VaultKeyPair {
    const existing = this.repo.readKeyPair()
    if (existing) return existing
    const fresh = generateVaultKeyPair('hybrid-mlkem1024-x25519@1')
    this.repo.saveKeyPair(fresh)
    return fresh
  }

  status() {
    const pair = this.ensureKeyPair()
    return {
      publicKey: serializePublicKey(pair.publicKey),
      items: this.repo.listItems(),
    }
  }

  /** Returns the locally cached hardware-signed vault-key binding if it still matches current person, head, and key. */
  async readValidKeyBinding(): Promise<VaultKeyBinding | null> {
    const loaded = await this.identity.loadVerified()
    if (!loaded) return null
    const existing = this.repo.readKeyBinding()
    if (!existing) return null
    const pk = serializePublicKey(this.ensureKeyPair().publicKey)
    try {
      await verifyVaultKeyBinding({
        binding: existing,
        expectedPerson: loaded.state.person,
        expectedPublicKey: pk,
        state: loaded.state,
      })
      return existing
    } catch {
      return null
    }
  }

  /** Signs a canonical `xpscapes-vault-key@1` binding committing this person's identity to their PQ vault public key. */
  async ensureSignedKeyBinding(): Promise<VaultKeyBinding> {
    const existing = await this.readValidKeyBinding()
    if (existing) return existing
    const loaded = await this.identity.loadVerified()
    if (!loaded) {
      throw new VaultHttpError(400, 'Initialize or import your identity before signing your vault key card.')
    }
    const pk = serializePublicKey(this.ensureKeyPair().publicKey)
    const recordBytes = encodeVaultKeyBindingRecord(loaded.state.person, pk)
    const signed = await this.identity.signAsSelf(recordBytes, VAULT_KEY_BIND_NAMESPACE)
    const binding: VaultKeyBinding = {
      recordBytesBase64: encodeB64(recordBytes),
      signer: { key: signed.key, keylog: signed.keylog, signature: signed.signature },
    }
    this.repo.saveKeyBinding(binding)
    return binding
  }

  /** Seals plaintext locally with ML-KEM-1024 + X25519 + ChaCha20-Poly1305 STREAM + key commitment. */
  seal(input: {
    label: string
    scope?: string
    plaintextText?: string
    plaintextBase64?: string
    extraRecipients?: readonly SerializedVaultPublicKey[]
    recipientPersons?: readonly string[]
  }): StoredVaultItem {
    if (!input.label?.trim()) throw new VaultHttpError(400, 'Provide a label for the private item.')
    const pair = this.ensureKeyPair()
    const bytes =
      input.plaintextBase64 !== undefined
        ? decodeB64(input.plaintextBase64)
        : new TextEncoder().encode(input.plaintextText ?? '')
    const contactKeys = this.resolvePersonPublicKeys(input.recipientPersons)
    const recipients = [pair.publicKey, ...[...(input.extraRecipients ?? []), ...contactKeys].map(deserializePublicKey)]
    const sealed = sealVaultObject(bytes, recipients)
    this.repo.saveBlob(sealed.ciphertextId, sealed.ciphertextBlob)
    this.repo.saveBlob(sealed.envelopeId, sealed.keyEnvelope)
    const item: StoredVaultItem = {
      id: randomUUID(),
      label: input.label.trim(),
      scope: input.scope?.trim() || 'private',
      ciphertextId: sealed.ciphertextId,
      envelopeId: sealed.envelopeId,
      cipherBytes: sealed.ciphertextBlob.byteLength,
      recipients: recipients.map((r) => r.id),
      syncedNodes: [],
      createdAt: new Date().toISOString(),
    }
    this.repo.saveItems([item, ...this.repo.listItems()])
    return item
  }

  /** Opens a local or remote private item, verifying ciphertext hash, AEAD tags, and key commitment. */
  async open(input: {
    itemId?: string
    ciphertextId?: string
    envelopeId?: string
    nodeUrl?: string
  }): Promise<{ plaintextBase64: string; plaintextText: string; ciphertextId: string; envelopeId: string }> {
    const pair = this.ensureKeyPair()
    let ciphertextId = input.ciphertextId
    let envelopeId = input.envelopeId
    if (input.itemId) {
      const found = this.repo.listItems().find((i) => i.id === input.itemId)
      if (!found) throw new VaultHttpError(404, 'Vault item not found.')
      ciphertextId = found.ciphertextId
      envelopeId = found.envelopeId
    }
    if (!ciphertextId || !envelopeId) {
      throw new VaultHttpError(400, 'Provide itemId or both ciphertextId and envelopeId.')
    }

    let cipherBlob = this.repo.readBlob(ciphertextId)
    let envBlob = this.repo.readBlob(envelopeId)
    if ((!cipherBlob || !envBlob) && input.nodeUrl) {
      const clean = input.nodeUrl.replace(/\/+$/, '')
      if (!cipherBlob) {
        const res = await fetch(`${clean}/api/v1/vault/${encodeURIComponent(ciphertextId)}`)
        if (!res.ok) throw new VaultHttpError(res.status, 'Could not fetch ciphertext blob from node.')
        cipherBlob = new Uint8Array(await res.arrayBuffer())
        this.repo.saveBlob(ciphertextId, cipherBlob)
      }
      if (!envBlob) {
        const res = await fetch(`${clean}/api/v1/vault/${encodeURIComponent(envelopeId)}`)
        if (!res.ok) throw new VaultHttpError(res.status, 'Could not fetch key envelope from node.')
        envBlob = new Uint8Array(await res.arrayBuffer())
        this.repo.saveBlob(envelopeId, envBlob)
      }
    }
    if (!cipherBlob || !envBlob) {
      throw new VaultHttpError(404, 'Missing ciphertext or key envelope locally; supply nodeUrl to fetch.')
    }

    const plaintext = openVaultObject(cipherBlob, envBlob, pair)
    return {
      ciphertextId,
      envelopeId,
      plaintextBase64: encodeB64(plaintext),
      plaintextText: new TextDecoder().decode(plaintext),
    }
  }

  /** Re-wraps an existing item's key envelope to new recipients without altering `cipher1:`. */
  rewrap(input: {
    itemId: string
    recipients?: readonly SerializedVaultPublicKey[]
    recipientPersons?: readonly string[]
  }): StoredVaultItem {
    const pair = this.ensureKeyPair()
    const items = this.repo.listItems()
    const idx = items.findIndex((i) => i.id === input.itemId)
    if (idx < 0) throw new VaultHttpError(404, 'Vault item not found.')
    const item = items[idx]!
    const oldEnv = this.repo.readBlob(item.envelopeId)
    if (!oldEnv) throw new VaultHttpError(404, 'Key envelope not found locally.')
    const contactKeys = this.resolvePersonPublicKeys(input.recipientPersons)
    const targetRecipients = [
      pair.publicKey,
      ...[...(input.recipients ?? []), ...contactKeys].map(deserializePublicKey),
    ]
    const rewrapped = rewrapVaultEnvelope(oldEnv, pair, targetRecipients)
    this.repo.saveBlob(rewrapped.envelopeId, rewrapped.keyEnvelope)
    const updated: StoredVaultItem = {
      ...item,
      envelopeId: rewrapped.envelopeId,
      recipients: targetRecipients.map((r) => r.id),
    }
    const next = [...items]
    next[idx] = updated
    this.repo.saveItems(next)
    return updated
  }

  /**
   * Syncs an item's opaque `cipher1:` + `env1:` blobs to any `xpscapes-node@1` server under
   * ONE single hardware-signed `xpscapes-vault-put@1` batch record bound to that node's origin.
   */
  async syncToNode(input: { itemId: string; nodeUrl: string }): Promise<{
    item: StoredVaultItem
    uploaded: readonly string[]
  }> {
    const items = this.repo.listItems()
    const idx = items.findIndex((i) => i.id === input.itemId)
    if (idx < 0) throw new VaultHttpError(404, 'Vault item not found.')
    const item = items[idx]!
    const cipherBlob = this.repo.readBlob(item.ciphertextId)
    const envBlob = this.repo.readBlob(item.envelopeId)
    if (!cipherBlob || !envBlob) throw new VaultHttpError(404, 'Encrypted blobs missing locally.')

    const clean = input.nodeUrl.replace(/\/+$/, '')
    const healthRes = await fetch(`${clean}/api/v1/health`)
    if (!healthRes.ok) throw new VaultHttpError(502, 'Could not reach node /api/v1/health.')
    const health = (await healthRes.json()) as { origin?: string }
    const origin = health.origin ?? clean

    const status = await this.identity.status()
    if (!status.person) throw new VaultHttpError(400, 'Initialize your identity before syncing to a node.')

    const issued = new Date().toISOString()
    const expires = new Date(Date.now() + 15 * 60 * 1000).toISOString()
    const ids = [item.ciphertextId, item.envelopeId]
    const recordBytes = encodeRecord({
      v: 1,
      kind: 'vault-put',
      node: origin,
      owner: status.person,
      ids,
      issued,
      expires,
    })
    const signed = await this.identity.signAsSelf(recordBytes, VAULT_PUT_NAMESPACE)
    const authHeader = encodeB64(
      new TextEncoder().encode(
        JSON.stringify({
          recordBytesBase64: encodeB64(recordBytes),
          signer: { key: signed.key, keylog: signed.keylog, signature: signed.signature },
        }),
      ),
    )

    for (const [id, blob] of [
      [item.ciphertextId, cipherBlob],
      [item.envelopeId, envBlob],
    ] as const) {
      const putRes = await fetch(`${clean}/api/v1/vault/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'X-XP-Auth': authHeader },
        body: Buffer.from(blob),
      })
      if (!putRes.ok) {
        const errText = await putRes.text()
        throw new VaultHttpError(putRes.status, `Node rejected vault blob ${id}: ${errText}`)
      }
    }

    const syncedNodes = [...new Set([...item.syncedNodes, clean])]
    const updated: StoredVaultItem = { ...item, syncedNodes }
    const next = [...items]
    next[idx] = updated
    this.repo.saveItems(next)
    return { item: updated, uploaded: ids }
  }
}
