import { venueStatus } from '@xpscapes/protocol/people/venue'
import { HttpError } from '../../../lib/http.ts'
import type { GrantsService } from '../../grants/_services/grants-service.ts'
import type { IdentitiesService } from '../../identities/_services/identities-service.ts'
import type { OperatorService } from '../../operator/_services/operator-service.ts'
import { decodeVenueRecord, verifySignedVenueStatement } from '../_domain/venue.ts'
import type { StoredVenue, StoredVenueIssue, VenuesRepo } from '../_repo/venues-repo.ts'

export type VenueView = StoredVenue & {
  readonly status: ReturnType<typeof venueStatus>
}

export class VenuesService {
  private readonly repo: VenuesRepo
  private readonly identities: IdentitiesService
  private readonly grants?: GrantsService
  private readonly operator?: OperatorService
  private readonly venueLocks = new Map<string, Promise<unknown>>()

  constructor(options: {
    repo: VenuesRepo
    identities: IdentitiesService
    grants?: GrantsService
    operator?: OperatorService
  }) {
    this.repo = options.repo
    this.identities = options.identities
    this.grants = options.grants
    this.operator = options.operator
  }

  private withVenueLock<T>(venueId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.venueLocks.get(venueId) ?? Promise.resolve()
    const next = prev.then(task, task)
    const settled = next.then(
      () => undefined,
      () => undefined,
    )
    const cleanup = settled.then(() => {
      if (this.venueLocks.get(venueId) === cleanup) {
        this.venueLocks.delete(venueId)
      }
    })
    this.venueLocks.set(venueId, cleanup)
    return next
  }

  private toView(stored: StoredVenue, now: Date): VenueView {
    return {
      ...stored,
      status: venueStatus(stored.record, now),
    }
  }

  list(options: { includeExpired?: boolean; now?: Date } = {}): VenueView[] {
    const now = options.now ?? new Date()
    const views = this.repo
      .list()
      .filter((v) => !this.operator?.isTombstoned('venue', v.record.venue))
      .map((v) => this.toView(v, now))
    return views.filter((view) => view.status === 'active' || (options.includeExpired && view.status === 'expired'))
  }

  get(venueId: string, now = new Date()): VenueView | null {
    this.operator?.assertNotTombstoned('venue', venueId)
    const stored = this.repo.get(venueId)
    return stored ? this.toView(stored, now) : null
  }

  async publish(raw: unknown, now = new Date()): Promise<VenueView> {
    // Preliminary verify-before-parse pass with null previous to reject forged/malformed payloads BEFORE taking a lock
    const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
    if (!obj || typeof obj.recordBytesBase64 !== 'string') {
      throw new HttpError(400, 'Expected venue statement object with recordBytesBase64 and signer.')
    }
    const rawBytes = Buffer.from(obj.recordBytesBase64, 'base64')
    // Run full signature + key-log verification first on stateless call (catching only 409 sequence mismatch for seq > 0)
    let venueId: string
    try {
      const pre = await verifySignedVenueStatement(raw, {
        previousVenue: null,
        verifyCurator: (person) => this.identities.verifyStored(person),
        now,
      })
      venueId = pre.record.venue
    } catch (error) {
      if (error instanceof HttpError && error.status === 409) {
        venueId = decodeVenueRecord(rawBytes, now).venue
      } else {
        throw error
      }
    }

    this.operator?.assertNotTombstoned('venue', venueId)

    return this.withVenueLock(venueId, async () => {
      const existing = this.repo.get(venueId)
      const verified = await verifySignedVenueStatement(raw, {
        previousVenue: existing
          ? { id: existing.id, sequence: existing.record.sequence, curator: existing.record.curator }
          : null,
        verifyCurator: (person) => this.identities.verifyStored(person),
        now,
      })
      this.grants?.assertWriteAllowed({ person: verified.record.curator, surface: 'public', now })
      const issue: StoredVenueIssue = {
        id: verified.id,
        record: verified.record,
        statement: verified.statement,
        savedAt: now.toISOString(),
      }
      const prevHistory: readonly StoredVenueIssue[] = existing
        ? (existing.history ?? [
            {
              id: existing.id,
              record: existing.record,
              statement: existing.statement,
              savedAt: existing.savedAt,
            },
          ])
        : []
      const stored: StoredVenue = {
        ...issue,
        history: [...prevHistory, issue],
      }
      this.repo.save(stored)
      return this.toView(stored, now)
    })
  }
}
