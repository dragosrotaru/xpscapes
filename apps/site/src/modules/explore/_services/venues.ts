import {
  readVenueBody,
  venueStatus,
  MAX_VENUE_HISTORY,
  VENUE_NAMESPACE,
  MAX_VENUE_RECORD_BYTES,
} from '../../../../../../packages/protocol/src/modules/people/_domain/venue.ts'
import { domainSha256 } from '../../../../../../packages/protocol/src/modules/canonical/_domain/canonical.ts'
import {
  keyLine,
  signerAt,
  type LogState,
} from '../../../../../../packages/protocol/src/modules/identity/_domain/keylog.ts'
import {
  readPublicKey,
  verifySignature,
  XPSCAPES_APPLICATION,
} from '../../../../../../packages/protocol/src/modules/identity/_domain/sshsig.ts'
import { recordId } from '../../../../../../packages/protocol/src/modules/release/_domain/record.ts'
import { verifyPerson, base64, fields } from '../_domain/public-record.ts'

type Load = (path: string) => Promise<unknown>
type VenueItem = {
  release: string
  project: string
  branch: string
  manifest: string
  author: string
  title?: string
  topic?: string
  note?: string
  ownershipConfirmed: false
}
export type Venue = {
  id: string
  sequence: number
  curator: string
  title: string
  description: string
  expires: string
  items: VenueItem[]
}

const person = /^keylog1:[0-9a-f]{64}$/
function invalid(): never {
  throw Error('Could not verify this venue.')
}
function text(input: unknown, limit: number, empty = false) {
  if (
    typeof input !== 'string' ||
    (!empty && !input.trim()) ||
    input.length > limit ||
    /[\p{Cc}\p{Bidi_Control}]/u.test(input)
  )
    return invalid()
  return input
}
function id(value: unknown, pattern: RegExp) {
  if (typeof value !== 'string' || !pattern.test(value)) return invalid()
  return value
}

type Issue = { id: string; venue: Venue }
type CuratorLog = (person: string) => Promise<LogState>

async function verifyIssue(
  row: unknown,
  previous: Issue | undefined,
  log: CuratorLog,
  now: number,
  current: boolean,
): Promise<Issue> {
  const listing = fields(row)
  const statement = fields(listing.statement)
  const signer = fields(statement.signer)
  const body = base64(statement.recordBytesBase64, MAX_VENUE_RECORD_BYTES)
  const key = keyLine(text(signer.key, 16384))
  if (!key.startsWith('sk-') || typeof signer.signature !== 'string' || signer.signature.length > 32768)
    return invalid()
  const result = await verifySignature(signer.signature, body, {
    namespace: VENUE_NAMESPACE,
    key: readPublicKey(key).blob,
    application: XPSCAPES_APPLICATION,
    present: true,
    verified: true,
  })
  if (result.status !== 'valid') return invalid()

  const date = new Date(now)
  const record = readVenueBody(body, date)
  const { sequence, curator, title, description } = record
  if (
    sequence !== (previous ? previous.venue.sequence + 1 : 0) ||
    record.previous !== (previous?.id ?? null) ||
    record.venue !== (previous?.venue.id ?? null)
  )
    return invalid()
  const venue = previous?.venue.id ?? 'venue1:' + (await domainSha256('xpscapes:venue1', body))
  const issue = await recordId('stmt1', body)
  if (listing.id !== issue || fields(listing.record).venue !== venue) return invalid()
  if (current && venueStatus(record, date) !== 'active') return invalid()
  const expires = Date.parse(record.expires)
  if (previous && curator !== previous.venue.curator) return invalid()
  // Do not expose routing hints or treat a curator's choice as an ownership statement.
  const items = record.items.map(
    ({ release, manifest, author, project, branch, title: itemTitle, topic, note }): VenueItem => ({
      release,
      manifest,
      author,
      project,
      branch,
      title: itemTitle,
      topic,
      note,
      ownershipConfirmed: false,
    }),
  )
  const head = id(signer.keylog, person)
  if (signerAt(await log(curator), head, key, issue).status !== 'valid') return invalid()
  return {
    id: issue,
    venue: { id: venue, sequence, curator, title, description, expires: new Date(expires).toISOString(), items },
  }
}

function checkTip(listing: Record<string, unknown>, tip: Record<string, unknown>) {
  const top = fields(listing.statement)
  const last = fields(tip.statement)
  const signer = fields(top.signer)
  const expected = fields(last.signer)
  if (
    listing.id !== tip.id ||
    fields(listing.record).venue !== fields(tip.record).venue ||
    top.recordBytesBase64 !== last.recordBytesBase64 ||
    signer.key !== expected.key ||
    signer.keylog !== expected.keylog ||
    signer.signature !== expected.signature
  )
    return invalid()
}

async function verifyVenue(row: unknown, log: CuratorLog, now: number): Promise<Issue> {
  const listing = fields(row)
  const history = listing.history
  if (!Array.isArray(history) || !history.length || history.length > MAX_VENUE_HISTORY) return invalid()
  checkTip(listing, fields(history.at(-1)))
  let tip: Issue | undefined
  // Past issues establish continuity. Only the current shelf must still be active.
  for (const [index, issue] of history.entries())
    tip = await verifyIssue(issue, tip, log, now, index === history.length - 1)
  if (!tip) return invalid()
  return tip
}

/** A venue signature proves the curator selected the works. Each release still needs its own verification. */
export async function readVenues(load: Load, now = Date.now()) {
  const { venues: rows } = fields(await load('/api/v1/venues'))
  if (!Array.isArray(rows) || !Number.isFinite(now)) return invalid()
  const logs = new Map<string, Promise<LogState>>()
  const log = (name: string) => {
    const pending = logs.get(name)
    if (pending) return pending
    const next = load('/api/v1/identities/' + encodeURIComponent(name)).then((data) => verifyPerson(data, name))
    logs.set(name, next)
    return next
  }
  const verified = new Map<string, Issue | null>()
  // Bound both signature checks and the number of same-node identity requests per action.
  for (const row of rows.slice(0, 12)) {
    try {
      const issue = await verifyVenue(row, log, now)
      const venueId = issue.venue.id
      const seen = verified.get(venueId)
      // Conflicting listings cannot settle which issue a reader should see.
      verified.set(venueId, seen === undefined || seen?.id === issue.id ? issue : null)
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error
    }
  }
  const venues = [...verified.values()].flatMap((issue) => (issue ? [issue.venue] : []))
  return { venues, omitted: rows.length - venues.length }
}
