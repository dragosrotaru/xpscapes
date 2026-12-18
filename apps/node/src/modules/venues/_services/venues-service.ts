import { VENUE_LIST_LIMIT, VENUE_PAGE_LIMIT, type VenueHint } from '@xpscapes/protocol/people/venue-pages'
import { MAX_VENUE_HISTORY, VENUE_ID_RE, venueStatus } from '@xpscapes/protocol/people/venue'
import { HttpError } from '../../../lib/http.ts'
import type { GrantsService } from '../../grants/_services/grants-service.ts'
import type { IdentitiesService } from '../../identities/_services/identities-service.ts'
import type { OperatorService } from '../../operator/_services/operator-service.ts'
import { decodeVenueRecord, verifySignedVenueStatement } from '../_domain/venue.ts'
import type { StoredVenue, StoredVenueIssue, VenuesRepo } from '../_repo/venues-repo.ts'

export type VenueView = StoredVenue & {
  readonly status: ReturnType<typeof venueStatus>
}

function pageNumber(params: URLSearchParams, key: string, fallback: number, min: number, max: number) {
  const value = params.get(key)
  if (value === null) return fallback
  if (
    params.getAll(key).length !== 1 ||
    !/^(?:0|[1-9][0-9]{0,2})$/.test(value) ||
    Number(value) < min ||
    Number(value) > max
  )
    throw new HttpError(400, 'Invalid venue ' + key + '.')
  return Number(value)
}

function storedHistory(stored: StoredVenue): readonly StoredVenueIssue[] {
  const chain = stored.history
  if (
    !Array.isArray(chain) ||
    chain.length !== stored.record.sequence + 1 ||
    chain.length > MAX_VENUE_HISTORY ||
    chain.at(-1)?.id !== stored.id
  )
    throw new HttpError(409, 'The venue history is incomplete.')
  return chain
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

  directory(params: URLSearchParams, now = new Date()) {
    const limit = pageNumber(params, 'limit', VENUE_LIST_LIMIT, 1, VENUE_LIST_LIMIT)
    const after = params.get('cursor')
    if (params.getAll('cursor').length > 1 || (after !== null && !VENUE_ID_RE.test(after)))
      throw new HttpError(400, 'Invalid venue cursor.')
    const includeExpired = params.get('includeExpired') === '1'
    const venues: VenueHint[] = []
    for (const stored of this.repo.scan(after)) {
      if (this.operator?.isTombstoned('venue', stored.record.venue)) continue
      const status = venueStatus(stored.record, now)
      if (status !== 'active' && !(includeExpired && status === 'expired')) continue
      if (venues.length === limit) return { venues, nextCursor: venues.at(-1)!.venue }
      venues.push({ id: stored.id, venue: stored.record.venue, historyCount: stored.record.sequence + 1 })
    }
    return { venues, nextCursor: null }
  }

  history(venue: string, params: URLSearchParams, now = new Date()) {
    const limit = pageNumber(params, 'limit', VENUE_PAGE_LIMIT, 1, VENUE_PAGE_LIMIT)
    const cursor = pageNumber(params, 'cursor', 0, 0, MAX_VENUE_HISTORY - 1)
    const view = this.get(venue, now)
    if (!view || view.status === 'scheduled') throw new HttpError(404, 'Venue history is not available.')
    const chain = view.history
    if (cursor >= chain.length) throw new HttpError(400, 'The cursor is past the last issue.')
    const history = chain.slice(cursor, cursor + limit).map(({ id, statement }) => ({ id, statement }))
    const end = cursor + history.length
    const page = {
      venue,
      tip: view.id,
      historyCount: chain.length,
      history,
      nextCursor: end < chain.length ? end : null,
    }
    // sendJson writes indented UTF-8 with a trailing newline. Keep even oversized proofs below the client cap.
    if (Buffer.byteLength(JSON.stringify(page, null, 2) + '\n') > 2 * 1024 * 1024)
      throw new HttpError(413, 'Request fewer venue issues.')
    return page
  }

  get(venueId: string, now = new Date()): VenueView | null {
    this.operator?.assertNotTombstoned('venue', venueId)
    const stored = this.repo.get(venueId)
    if (!stored) return null
    storedHistory(stored)
    return this.toView(stored, now)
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
      const prevHistory = existing ? storedHistory(existing) : []
      const stored: StoredVenue = {
        ...issue,
        history: [...prevHistory, issue],
      }
      this.repo.save(stored)
      return this.toView(stored, now)
    })
  }
}
