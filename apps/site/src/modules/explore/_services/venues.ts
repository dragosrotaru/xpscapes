import { domainSha256 } from '../../../../../../packages/protocol/src/modules/canonical/_domain/canonical.ts'
import {
  keyLine,
  signerAt,
  type LogState,
} from '../../../../../../packages/protocol/src/modules/identity/_domain/keylog.ts'
import {
  readPublicKey,
  verifySignature,
  XPSCAPES_APPLICATIONS,
} from '../../../../../../packages/protocol/src/modules/identity/_domain/sshsig.ts'
import { decodeRecord, recordId } from '../../../../../../packages/protocol/src/modules/release/_domain/record.ts'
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
const span = 30 * 86_400_000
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

const itemFields = new Set(['release', 'project', 'branch', 'manifest', 'author', 'title', 'topic', 'note', 'hints'])
function itemsOf(input: unknown, limit: unknown) {
  if (
    !Array.isArray(input) ||
    input.length > 64 ||
    typeof limit !== 'number' ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 3
  )
    return invalid()
  const counts = new Map<string, number>()
  const seen = new Set<string>()
  return input.map((item): VenueItem => {
    const r = fields(item)
    if (Object.keys(r).some((k) => !itemFields.has(k))) return invalid()
    const release = id(r.release, /^stmt1:[0-9a-f]{64}$/)
    const manifest = id(r.manifest, /^sha256:[0-9a-f]{64}$/)
    const author = id(r.author, person)
    const count = (counts.get(author) ?? 0) + 1
    if (count > limit || seen.has(release) || seen.has(manifest)) return invalid()
    counts.set(author, count)
    seen.add(release)
    seen.add(manifest)
    // Hints are node IDs. They never become URLs or trigger requests.
    if (r.hints !== undefined) {
      if (!Array.isArray(r.hints) || r.hints.length > 4) return invalid()
      for (const hint of r.hints) id(hint, /^nodekey1:[0-9a-f]{64}$/)
    }
    return {
      release,
      manifest,
      author,
      project: text(r.project, 256),
      branch: text(r.branch, 256),
      title: r.title === undefined ? undefined : text(r.title, 120).trim(),
      topic: r.topic === undefined ? undefined : text(r.topic, 64).trim(),
      note: r.note === undefined ? undefined : text(r.note, 280, true),
      ownershipConfirmed: false,
    }
  })
}

function time(value: unknown) {
  const stamp = id(value, /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/)
  const ms = Date.parse(stamp)
  if (!Number.isFinite(ms)) return invalid()
  return ms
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
  const body = base64(statement.recordBytesBase64, 65536)
  const key = keyLine(text(signer.key, 16384))
  if (!key.startsWith('sk-') || typeof signer.signature !== 'string' || signer.signature.length > 32768)
    return invalid()
  const result = await verifySignature(signer.signature, body, {
    namespace: 'xpscapes-venue@1',
    key: readPublicKey(key).blob,
    application: XPSCAPES_APPLICATIONS,
    present: true,
    verified: true,
  })
  if (result.status !== 'valid') return invalid()

  const record = fields(decodeRecord(body))
  const sequence = previous ? previous.venue.sequence + 1 : 0
  if (
    Object.keys(record).length !== 12 ||
    record.v !== 1 ||
    record.kind !== 'venue' ||
    record.sequence !== sequence ||
    record.previous !== (previous?.id ?? null) ||
    record.venue !== (previous?.venue.id ?? null)
  )
    return invalid()
  const venue = previous?.venue.id ?? 'venue1:' + (await domainSha256('xpscapes:venue1', body))
  const issue = await recordId('stmt1', body)
  if (listing.id !== issue || fields(listing.record).venue !== venue) return invalid()
  const issued = time(record.issued)
  const expires = time(record.expires)
  if (issued > now || expires <= issued || expires - issued > span || (current && expires <= now)) return invalid()
  const curator = id(record.curator, person)
  if (previous && curator !== previous.venue.curator) return invalid()
  const title = text(record.title, 96).trim()
  const description = text(record.description, 512, true)
  const items = itemsOf(record.items, record.maxPerAuthor)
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
  if (!Array.isArray(history) || !history.length || history.length > 128) return invalid()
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
