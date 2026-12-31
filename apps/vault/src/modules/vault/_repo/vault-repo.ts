import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { VaultKemSuite, VaultKeyPair, VaultPublicKey } from '@xpscapes/protocol/vault'
import {
  decodeB64,
  encodeB64,
  ensurePrivateDir,
  readJsonIfExists,
  safeVaultJoin,
  writePrivateBytesAtomic,
  writePrivateJsonAtomic,
} from '../../../lib/store.ts'
import type { VaultKeyBinding } from '../_domain/key-binding.ts'
import type { EncryptedVaultKeystore, KeystoreKeyPair } from '../_domain/keystore.ts'

export type SerializedVaultPublicKey = {
  readonly suite: VaultKemSuite
  readonly id: string
  readonly x25519SpkiBase64: string
  readonly mlkemSpkiBase64: string
}

export type VaultItemKind = 'note' | 'scape'
export type VaultItemVisibility = 'private' | 'shared'

export type StoredVaultItem = {
  readonly id: string
  readonly label: string
  readonly scope: string
  readonly ciphertextId: string
  readonly envelopeId: string
  readonly cipherBytes: number
  readonly recipients: readonly string[]
  readonly syncedNodes: readonly string[]
  readonly createdAt: string
  readonly rekeyedFrom?: string
  readonly kind?: VaultItemKind
  readonly visibility?: VaultItemVisibility
  readonly scapeTitle?: string
  readonly manifest?: string
  readonly recipientPersons?: readonly string[]
}

export type VaultSessionFile = {
  readonly sessionToken: string
  readonly port: number | null
  readonly homeDir: string
  readonly updatedAt: string
}

export function serializePublicKey(pk: VaultPublicKey): SerializedVaultPublicKey {
  return {
    suite: pk.suite,
    id: pk.id,
    x25519SpkiBase64: encodeB64(pk.x25519Spki),
    mlkemSpkiBase64: encodeB64(pk.mlkemSpki),
  }
}

export function deserializePublicKey(raw: SerializedVaultPublicKey): VaultPublicKey {
  return {
    suite: raw.suite,
    id: raw.id,
    x25519Spki: decodeB64(raw.x25519SpkiBase64),
    mlkemSpki: decodeB64(raw.mlkemSpkiBase64),
  }
}

export function serializeKeyPair(pair: VaultKeyPair): KeystoreKeyPair {
  return {
    ...serializePublicKey(pair.publicKey),
    x25519Pkcs8Base64: encodeB64(pair.x25519Pkcs8),
    mlkemPkcs8Base64: encodeB64(pair.mlkemPkcs8),
  }
}

export function deserializeKeyPair(raw: KeystoreKeyPair): VaultKeyPair {
  return {
    publicKey: deserializePublicKey(raw),
    x25519Pkcs8: decodeB64(raw.x25519Pkcs8Base64),
    mlkemPkcs8: decodeB64(raw.mlkemPkcs8Base64),
  }
}

export class LocalVaultRepo {
  readonly homeDir: string
  readonly dir: string
  readonly blobsDir: string

  constructor(homeDir: string) {
    this.homeDir = homeDir
    this.dir = join(homeDir, 'vault')
    this.blobsDir = join(this.dir, 'blobs')
    ensurePrivateDir(this.dir)
    ensurePrivateDir(join(this.blobsDir, 'cipher1'))
    ensurePrivateDir(join(this.blobsDir, 'env1'))
  }

  private sessionPath(): string {
    return join(this.homeDir, 'vault-session.json')
  }

  writeSessionFile(session: VaultSessionFile): void {
    writePrivateJsonAtomic(this.sessionPath(), session)
  }

  clearSessionFile(): void {
    rmSync(this.sessionPath(), { force: true })
  }

  private keystorePath(): string {
    return join(this.dir, 'keystore.v1.json')
  }

  private publicKeyPath(): string {
    return join(this.dir, 'public-key.json')
  }

  readKeystore(): EncryptedVaultKeystore | null {
    return readJsonIfExists<EncryptedVaultKeystore>(this.keystorePath())
  }

  saveKeystore(store: EncryptedVaultKeystore): void {
    writePrivateJsonAtomic(this.keystorePath(), store)
    writePrivateJsonAtomic(this.publicKeyPath(), store.publicKey)
  }

  readPublicKey(): SerializedVaultPublicKey | null {
    const pub = readJsonIfExists<SerializedVaultPublicKey>(this.publicKeyPath())
    if (pub) return pub
    const ks = this.readKeystore()
    return ks ? ks.publicKey : null
  }

  private blobPath(id: string): string {
    const match = /^(cipher1|env1):([0-9a-f]{64})$/.exec(id)
    if (!match) throw new Error('Invalid vault blob ID.')
    return safeVaultJoin(this.blobsDir, match[1]!, `${match[2]!}.bin`)
  }

  saveBlob(id: string, bytes: Uint8Array): void {
    writePrivateBytesAtomic(this.blobPath(id), bytes)
  }

  readBlob(id: string): Uint8Array | null {
    const file = this.blobPath(id)
    if (!existsSync(file)) return null
    return new Uint8Array(readFileSync(file))
  }

  readKeyBinding(): VaultKeyBinding | null {
    return readJsonIfExists<VaultKeyBinding>(join(this.dir, 'key-binding.json'))
  }

  saveKeyBinding(binding: VaultKeyBinding): void {
    writePrivateJsonAtomic(join(this.dir, 'key-binding.json'), binding)
  }

  clearKeyBinding(): void {
    const file = join(this.dir, 'key-binding.json')
    if (existsSync(file)) rmSync(file, { force: true })
  }

  listItems(): StoredVaultItem[] {
    return readJsonIfExists<StoredVaultItem[]>(join(this.dir, 'items.json')) ?? []
  }

  saveItems(items: readonly StoredVaultItem[]): void {
    writePrivateJsonAtomic(join(this.dir, 'items.json'), items)
  }
}
