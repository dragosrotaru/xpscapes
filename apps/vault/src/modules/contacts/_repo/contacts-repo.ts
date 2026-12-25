import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { ensurePrivateDir, readJsonIfExists, safeVaultJoin, writePrivateJsonAtomic } from '../../../lib/store.ts'
import type { StoredContact, StoredDiscoveryRecord, StoredMetRecord, StoredWithdrawRecord } from '../_domain/social.ts'

export class ContactsRepo {
  readonly homeDir: string
  readonly contactsDir: string
  readonly metDir: string
  readonly withdrawDir: string
  readonly discoveryDir: string

  constructor(homeDir: string) {
    this.homeDir = homeDir
    this.contactsDir = join(homeDir, 'contacts')
    this.metDir = join(homeDir, 'records', 'met')
    this.withdrawDir = join(homeDir, 'records', 'withdraw')
    this.discoveryDir = join(homeDir, 'records', 'discovery')
    ensurePrivateDir(this.contactsDir)
    ensurePrivateDir(this.metDir)
    ensurePrivateDir(this.withdrawDir)
    ensurePrivateDir(this.discoveryDir)
  }

  private normalizeContact(raw: unknown): StoredContact | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const rec = raw as Record<string, unknown>
    if (
      typeof rec.person !== 'string' ||
      typeof rec.personHex !== 'string' ||
      typeof rec.displayName !== 'string' ||
      !rec.displayName.trim() ||
      !Array.isArray(rec.log) ||
      rec.log.length === 0 ||
      typeof rec.head !== 'string' ||
      typeof rec.seq !== 'number' ||
      !Array.isArray(rec.devices) ||
      !Array.isArray(rec.suites) ||
      typeof rec.addedAt !== 'string'
    ) {
      return null
    }
    return {
      person: rec.person,
      personHex: rec.personHex,
      displayName: rec.displayName,
      ...(typeof rec.trustNote === 'string' ? { trustNote: rec.trustNote } : {}),
      head: rec.head,
      seq: rec.seq,
      devices: rec.devices as readonly string[],
      suites: rec.suites as readonly string[],
      log: rec.log as readonly StoredContact['log'][number][],
      ...(rec.vaultPublicKey && typeof rec.vaultPublicKey === 'object'
        ? { vaultPublicKey: rec.vaultPublicKey as NonNullable<StoredContact['vaultPublicKey']> }
        : {}),
      addedAt: rec.addedAt,
    }
  }

  getContact(personHex: string): StoredContact | null {
    return this.normalizeContact(readJsonIfExists<unknown>(safeVaultJoin(this.contactsDir, `${personHex}.json`)))
  }

  /** A damaged saved copy is not an invitation to substitute an untrusted one. */
  hasContactFile(personHex: string): boolean {
    return existsSync(safeVaultJoin(this.contactsDir, `${personHex}.json`))
  }

  saveContact(contact: StoredContact): void {
    const canonical: StoredContact = {
      person: contact.person,
      personHex: contact.personHex,
      displayName: contact.displayName,
      ...(contact.trustNote !== undefined ? { trustNote: contact.trustNote } : {}),
      head: contact.head,
      seq: contact.seq,
      devices: [...contact.devices],
      suites: [...contact.suites],
      log: [...contact.log],
      ...(contact.vaultPublicKey !== undefined ? { vaultPublicKey: contact.vaultPublicKey } : {}),
      addedAt: contact.addedAt,
    }
    writePrivateJsonAtomic(safeVaultJoin(this.contactsDir, `${contact.personHex}.json`), canonical)
  }

  listContacts(): StoredContact[] {
    if (!existsSync(this.contactsDir)) return []
    const out: StoredContact[] = []
    for (const file of readdirSync(this.contactsDir)) {
      if (!/^[0-9a-f]{64}\.json$/.test(file)) continue
      const item = this.normalizeContact(readJsonIfExists<unknown>(safeVaultJoin(this.contactsDir, file)))
      if (item) out.push(item)
    }
    return out.toSorted((a, b) => a.displayName.localeCompare(b.displayName))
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
