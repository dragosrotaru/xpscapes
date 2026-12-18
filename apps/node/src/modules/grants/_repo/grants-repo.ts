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

export class GrantsRepo {
  readonly dir: string
  private readonly vaultUsagePath: string

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'grants')
    ensureDir(this.dir)
    this.vaultUsagePath = join(this.dir, '_vault-usage.json')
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

  recordVaultObject(person: string, id: string, bytes: number): void {
    const ledger = this.readVaultLedger()
    const existing = ledger[person] ?? {}
    if (existing[id] === bytes) return
    ledger[person] = { ...existing, [id]: bytes }
    writeJsonAtomic(this.vaultUsagePath, ledger)
  }
}
