import { existsSync, readFileSync } from 'node:fs'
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

export type SerializedVaultPublicKey = {
  readonly suite: VaultKemSuite
  readonly id: string
  readonly x25519SpkiBase64: string
  readonly mlkemSpkiBase64: string
}

type SerializedVaultKeyPair = SerializedVaultPublicKey & {
  readonly x25519Pkcs8Base64: string
  readonly mlkemPkcs8Base64: string
}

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

export class LocalVaultRepo {
  readonly dir: string
  readonly blobsDir: string

  constructor(homeDir: string) {
    this.dir = join(homeDir, 'vault')
    this.blobsDir = join(this.dir, 'blobs')
    ensurePrivateDir(this.dir)
    ensurePrivateDir(join(this.blobsDir, 'cipher1'))
    ensurePrivateDir(join(this.blobsDir, 'env1'))
  }

  readKeyPair(): VaultKeyPair | null {
    const raw = readJsonIfExists<SerializedVaultKeyPair>(join(this.dir, 'keypair.json'))
    if (!raw) return null
    return {
      publicKey: deserializePublicKey(raw),
      x25519Pkcs8: decodeB64(raw.x25519Pkcs8Base64),
      mlkemPkcs8: decodeB64(raw.mlkemPkcs8Base64),
    }
  }

  saveKeyPair(pair: VaultKeyPair): void {
    const serialized: SerializedVaultKeyPair = {
      ...serializePublicKey(pair.publicKey),
      x25519Pkcs8Base64: encodeB64(pair.x25519Pkcs8),
      mlkemPkcs8Base64: encodeB64(pair.mlkemPkcs8),
    }
    writePrivateJsonAtomic(join(this.dir, 'keypair.json'), serialized)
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

  listItems(): StoredVaultItem[] {
    return readJsonIfExists<StoredVaultItem[]>(join(this.dir, 'items.json')) ?? []
  }

  saveItems(items: readonly StoredVaultItem[]): void {
    writePrivateJsonAtomic(join(this.dir, 'items.json'), items)
  }
}
