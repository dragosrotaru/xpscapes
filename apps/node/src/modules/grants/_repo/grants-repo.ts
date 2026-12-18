import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { ensureDir, readJsonOrNull, safeJoin, writeJsonAtomic } from '../../../lib/atomic-fs.ts'
import { HttpError } from '../../../lib/http.ts'
import { PERSON_ID_RE } from '../../identities/_domain/identity.ts'
import type { HostGrantRecord, SignedHostGrant } from '../_domain/grant.ts'

export type StoredHostGrant = {
  readonly id: string
  readonly record: HostGrantRecord
  readonly statement: SignedHostGrant
  readonly savedAt: string
}

type VaultUsageLedger = Record<string, Record<string, number>>
type VaultOwnerRefcountIndex = Record<string, { readonly bytes: number; readonly owners: readonly string[] }>

export class GrantsRepo {
  readonly dir: string
  private readonly vaultUsagePath: string
  private readonly vaultOwnersPath: string

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'grants')
    ensureDir(this.dir)
    this.vaultUsagePath = join(this.dir, '_vault-usage.json')
    this.vaultOwnersPath = join(this.dir, '_vault-owners.json')
  }

  private personHex(person: string): string {
    if (!PERSON_ID_RE.test(person)) {
      throw new HttpError(400, 'Invalid guest person ID (expected keylog1:<64 hex>).')
    }
    return person.slice('keylog1:'.length)
  }

  private grantPath(person: string): string {
    return safeJoin(this.dir, `${this.personHex(person)}.json`)
  }

  get(person: string): StoredHostGrant | null {
    return readJsonOrNull<StoredHostGrant>(this.grantPath(person))
  }

  save(grant: StoredHostGrant): void {
    writeJsonAtomic(this.grantPath(grant.record.guestPerson), grant)
  }

  list(): StoredHostGrant[] {
    const out: StoredHostGrant[] = []
    for (const file of readdirSync(this.dir)) {
      if (!file.endsWith('.json') || file.startsWith('_')) continue
      const item = readJsonOrNull<StoredHostGrant>(join(this.dir, file))
      if (item) out.push(item)
    }
    return out.toSorted((a, b) => a.record.guestPerson.localeCompare(b.record.guestPerson))
  }

  private readVaultLedger(): VaultUsageLedger {
    return readJsonOrNull<VaultUsageLedger>(this.vaultUsagePath) ?? {}
  }

  getVaultBytes(person: string): number {
    const ledger = this.readVaultLedger()
    const entries = ledger[person]
    if (!entries) return 0
    let total = 0
    for (const size of Object.values(entries)) {
      if (typeof size === 'number' && Number.isFinite(size) && size > 0) {
        total += size
      }
    }
    return total
  }

  hasVaultObject(person: string, id: string): boolean {
    const ledger = this.readVaultLedger()
    return Object.hasOwn(ledger[person] ?? {}, id)
  }

  private readVaultOwners(): VaultOwnerRefcountIndex {
    return readJsonOrNull<VaultOwnerRefcountIndex>(this.vaultOwnersPath) ?? {}
  }

  getVaultObjectOwners(id: string): readonly string[] {
    return this.readVaultOwners()[id]?.owners ?? []
  }

  recordVaultObject(person: string, id: string, bytes: number): void {
    const ledger = this.readVaultLedger()
    const existing = ledger[person] ?? {}
    if (existing[id] !== bytes) {
      ledger[person] = { ...existing, [id]: bytes }
      writeJsonAtomic(this.vaultUsagePath, ledger)
    }
    // HG-8: Track multi-owner refcounts per vault object ID so deleting one guest never orphans/deletes another guest's shared blob.
    const index = this.readVaultOwners()
    const current = index[id]
    if (!current || !current.owners.includes(person)) {
      const owners = current ? [...current.owners, person].toSorted() : [person]
      index[id] = { bytes, owners }
      writeJsonAtomic(this.vaultOwnersPath, index)
    }
  }

  removeVaultObjectOwner(person: string, id: string): number {
    const ledger = this.readVaultLedger()
    if (ledger[person] && Object.hasOwn(ledger[person], id)) {
      const next = { ...ledger[person] }
      delete next[id]
      ledger[person] = next
      writeJsonAtomic(this.vaultUsagePath, ledger)
    }
    const index = this.readVaultOwners()
    const current = index[id]
    if (!current) return 0
    const remaining = current.owners.filter((o) => o !== person)
    if (remaining.length === 0) {
      delete index[id]
    } else {
      index[id] = { bytes: current.bytes, owners: remaining }
    }
    writeJsonAtomic(this.vaultOwnersPath, index)
    return remaining.length
  }

  removeVaultObjectEverywhere(id: string): void {
    const ledger = this.readVaultLedger()
    let changed = false
    for (const person of Object.keys(ledger)) {
      if (ledger[person] && Object.hasOwn(ledger[person], id)) {
        const next = { ...ledger[person] }
        delete next[id]
        ledger[person] = next
        changed = true
      }
    }
    if (changed) writeJsonAtomic(this.vaultUsagePath, ledger)
    const index = this.readVaultOwners()
    if (Object.hasOwn(index, id)) {
      delete index[id]
      writeJsonAtomic(this.vaultOwnersPath, index)
    }
  }
}
