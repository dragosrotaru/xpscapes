import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { ensurePrivateDir, readJsonIfExists, safeVaultJoin, writePrivateJsonAtomic } from '../../../lib/store.ts'
import type { StoredContact, StoredDiscoveryRecord, StoredMetRecord, StoredWithdrawRecord } from '../_domain/social.ts'

export class ContactsRepo {
  readonly contactsDir: string
  readonly metDir: string
  readonly withdrawDir: string
  readonly discoveryDir: string

  constructor(homeDir: string) {
    this.contactsDir = join(homeDir, 'contacts')
    this.metDir = join(homeDir, 'records', 'met')
    this.withdrawDir = join(homeDir, 'records', 'withdraw')
    this.discoveryDir = join(homeDir, 'records', 'discovery')
    ensurePrivateDir(this.contactsDir)
    ensurePrivateDir(this.metDir)
    ensurePrivateDir(this.withdrawDir)
    ensurePrivateDir(this.discoveryDir)
  }

  private normalizeContact(raw: (StoredContact & { label?: string }) | null): StoredContact | null {
    if (!raw) return null
    const log = Array.isArray(raw.log) ? raw.log : Array.isArray(raw.keylog) ? raw.keylog : []
    const displayName =
      typeof raw.displayName === 'string' && raw.displayName.trim()
        ? raw.displayName
        : typeof raw.label === 'string' && raw.label.trim()
          ? raw.label
          : typeof raw.person === 'string'
            ? raw.person.slice(0, 18)
            : ''
    return { ...raw, displayName, log, keylog: log }
  }

  getContact(personHex: string): StoredContact | null {
    return this.normalizeContact(
      readJsonIfExists<StoredContact & { label?: string }>(safeVaultJoin(this.contactsDir, `${personHex}.json`)),
    )
  }

  saveContact(contact: StoredContact): void {
    const normalized: StoredContact = { ...contact, keylog: contact.log }
    writePrivateJsonAtomic(safeVaultJoin(this.contactsDir, `${contact.personHex}.json`), normalized)
  }

  listContacts(): StoredContact[] {
    if (!existsSync(this.contactsDir)) return []
    const out: StoredContact[] = []
    for (const file of readdirSync(this.contactsDir)) {
      if (!/^[0-9a-f]{64}\.json$/.test(file)) continue
      const item = this.normalizeContact(
        readJsonIfExists<StoredContact & { label?: string }>(safeVaultJoin(this.contactsDir, file)),
      )
      if (item) out.push(item)
    }
    return out.toSorted((a, b) => (a.displayName ?? '').localeCompare(b.displayName ?? ''))
  }

  saveMet(record: StoredMetRecord): void {
    const hex = record.id.slice('stmt1:'.length)
    writePrivateJsonAtomic(safeVaultJoin(this.metDir, `${hex}.json`), record)
  }

  listMets(): StoredMetRecord[] {
    if (!existsSync(this.metDir)) return []
    const out: StoredMetRecord[] = []
    for (const file of readdirSync(this.metDir)) {
      if (!/^[0-9a-f]{64}\.json$/.test(file)) continue
      const item = readJsonIfExists<StoredMetRecord>(safeVaultJoin(this.metDir, file))
      if (item) out.push(item)
    }
    return out
  }

  saveWithdraw(record: StoredWithdrawRecord): void {
    const hex = record.id.slice('stmt1:'.length)
    writePrivateJsonAtomic(safeVaultJoin(this.withdrawDir, `${hex}.json`), record)
  }

  listWithdraws(): StoredWithdrawRecord[] {
    if (!existsSync(this.withdrawDir)) return []
    const out: StoredWithdrawRecord[] = []
    for (const file of readdirSync(this.withdrawDir)) {
      if (!/^[0-9a-f]{64}\.json$/.test(file)) continue
      const item = readJsonIfExists<StoredWithdrawRecord>(safeVaultJoin(this.withdrawDir, file))
      if (item) out.push(item)
    }
    return out.toSorted((a, b) => a.withdraw.sequence - b.withdraw.sequence)
  }

  saveDiscovery(record: StoredDiscoveryRecord): void {
    const hex = record.id.slice('stmt1:'.length)
    writePrivateJsonAtomic(safeVaultJoin(this.discoveryDir, `${hex}.json`), record)
  }

  listDiscoveries(): StoredDiscoveryRecord[] {
    if (!existsSync(this.discoveryDir)) return []
    const out: StoredDiscoveryRecord[] = []
    for (const file of readdirSync(this.discoveryDir)) {
      if (!/^[0-9a-f]{64}\.json$/.test(file)) continue
      const item = readJsonIfExists<StoredDiscoveryRecord>(safeVaultJoin(this.discoveryDir, file))
      if (item) out.push(item)
    }
    return out
  }
}
