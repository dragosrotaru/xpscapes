import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ensureDir, readJsonOrNull, safeJoin, writeJsonAtomic } from '../../../lib/atomic-fs.ts'
import { HttpError } from '../../../lib/http.ts'
import { VENUE_ID_RE, type SignedVenueStatement, type VenueRecord } from '../_domain/venue.ts'

export type StoredVenueIssue = {
  readonly id: string
  readonly record: VenueRecord
  readonly statement: SignedVenueStatement
  readonly savedAt: string
}

export type StoredVenue = StoredVenueIssue & {
  readonly history: readonly StoredVenueIssue[]
}

export class VenuesRepo {
  readonly dir: string

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'venues')
    ensureDir(this.dir)
  }

  private venuePath(venueId: string): string {
    if (!VENUE_ID_RE.test(venueId)) {
      throw new HttpError(400, 'Venue ID must be formatted as venue1:<64 hex>.')
    }
    const hex = venueId.slice('venue1:'.length)
    return safeJoin(this.dir, `${hex}.json`)
  }

  get(venueId: string): StoredVenue | null {
    return readJsonOrNull<StoredVenue>(this.venuePath(venueId))
  }

  save(stored: StoredVenue): void {
    writeJsonAtomic(this.venuePath(stored.record.venue), stored)
  }

  delete(venueId: string): boolean {
    const file = this.venuePath(venueId)
    if (!existsSync(file)) return false
    rmSync(file, { force: true })
    return true
  }

  *scan(after: string | null = null): Generator<StoredVenue> {
    for (const file of readdirSync(this.dir).toSorted()) {
      if (!/^[a-f0-9]{64}\.json$/.test(file)) continue
      const venue = 'venue1:' + file.slice(0, -5)
      if (after !== null && venue <= after) continue
      const item = readJsonOrNull<StoredVenue>(join(this.dir, file))
      if (item?.record.venue === venue) yield item
    }
  }

  list(): StoredVenue[] {
    return [...this.scan()]
  }
}
