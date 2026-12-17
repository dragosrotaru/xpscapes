import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { ensureDir, readJsonOrNull, safeJoin, writeJsonAtomic } from '../../../lib/atomic-fs.ts'
import { personHexOf, type StoredIdentity } from '../_domain/identity.ts'

export class IdentitiesRepo {
  readonly dir: string

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'identities')
    ensureDir(this.dir)
  }

  private pathFor(person: string): string {
    return safeJoin(this.dir, `${personHexOf(person)}.json`)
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
}
