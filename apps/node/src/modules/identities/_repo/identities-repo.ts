import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { ensureDir, readJsonOrNull, safeJoin, writeJsonAtomic } from '../../../lib/atomic-fs.ts'
import type { GuardianNotice } from '../_domain/guardian-hold.ts'
import { personHexOf, type StoredIdentity, type WireSignedEntry } from '../_domain/identity.ts'

export type StoredForkedEvidence = {
  readonly person: string
  readonly head: string
  readonly at: number
  readonly source: string
  readonly recordedAt: string
  readonly log: readonly WireSignedEntry[]
}

export class IdentitiesRepo {
  readonly dir: string
  readonly evidenceDir: string

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'identities')
    this.evidenceDir = join(this.dir, 'evidence')
    ensureDir(this.dir)
    ensureDir(this.evidenceDir)
  }

  private pathFor(person: string): string {
    return safeJoin(this.dir, `${personHexOf(person)}.json`)
  }

  private noticePath(person: string): string {
    return safeJoin(this.dir, 'guardian-holds', `${personHexOf(person)}.json`)
  }

  getNotice(person: string): GuardianNotice | null {
    return readJsonOrNull<GuardianNotice>(this.noticePath(person))
  }

  saveNotice(person: string, notice: GuardianNotice): void {
    writeJsonAtomic(this.noticePath(person), notice, 0o600)
  }

  private evidencePersonDir(person: string): string {
    return safeJoin(this.evidenceDir, personHexOf(person))
  }

  private evidencePathFor(person: string, head: string): string {
    return safeJoin(this.evidencePersonDir(person), `${personHexOf(head)}.json`)
  }

  get(person: string): StoredIdentity | null {
    return readJsonOrNull<StoredIdentity>(this.pathFor(person))
  }

  save(identity: StoredIdentity): void {
    writeJsonAtomic(this.pathFor(identity.person), identity)
  }

  list(): StoredIdentity[] {
    if (!existsSync(this.dir)) return []
    const items: StoredIdentity[] = []
    for (const entry of readdirSync(this.dir)) {
      if (!/^[0-9a-f]{64}\.json$/.test(entry)) continue
      const parsed = readJsonOrNull<StoredIdentity>(safeJoin(this.dir, entry))
      if (parsed) items.push(parsed)
    }
    return items.toSorted((a, b) => (a.person < b.person ? -1 : a.person > b.person ? 1 : 0))
  }

  /** Stores an ignored conflicting key log copy as local operator evidence (NEVER served on public reads). */
  saveEvidence(evidence: StoredForkedEvidence): void {
    const dir = this.evidencePersonDir(evidence.person)
    ensureDir(dir)
    const file = this.evidencePathFor(evidence.person, evidence.head)
    if (existsSync(file)) return
    writeJsonAtomic(file, evidence)
  }

  getEvidence(person: string, head: string): StoredForkedEvidence | null {
    return readJsonOrNull<StoredForkedEvidence>(this.evidencePathFor(person, head))
  }

  listEvidence(person?: string): StoredForkedEvidence[] {
    if (!existsSync(this.evidenceDir)) return []
    const peopleHexes: string[] = person
      ? [personHexOf(person)]
      : readdirSync(this.evidenceDir).filter((e) => /^[0-9a-f]{64}$/.test(e))
    const out: StoredForkedEvidence[] = []
    for (const hex of peopleHexes) {
      const pdir = safeJoin(this.evidenceDir, hex)
      if (!existsSync(pdir)) continue
      for (const file of readdirSync(pdir)) {
        if (!/^[0-9a-f]{64}\.json$/.test(file)) continue
        const parsed = readJsonOrNull<StoredForkedEvidence>(safeJoin(pdir, file))
        if (parsed) out.push(parsed)
      }
    }
    return out.toSorted((a, b) => (a.person < b.person ? -1 : a.person > b.person ? 1 : a.head < b.head ? -1 : 1))
  }
}
