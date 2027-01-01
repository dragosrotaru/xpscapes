import {
  readVenueHistory,
  readVenueList,
  type VenueHint,
} from '../../../../../../packages/protocol/src/modules/people/_services/venue-pages.ts'
import {
  readVenueBody,
  venueStatus,
  VENUE_NAMESPACE,
  MAX_VENUE_RECORD_BYTES,
} from '../../../../../../packages/protocol/src/modules/people/_domain/venue.ts'
import type { PackageKind } from '../../../../../../packages/protocol/src/modules/ecosystem/_domain/pkg.ts'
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
import { isHardwareSuite } from '../../../../../../packages/protocol/src/modules/identity/_domain/suites.ts'
import { recordId } from '../../../../../../packages/protocol/src/modules/release/_domain/record.ts'
import { verifyPerson, base64, fields } from '../_domain/public-record.ts'

type Load = (path: string) => Promise<unknown>
export type VenueItem = {
  release: string
  project: string
  branch: string
  manifest: string
  author: string
  title?: string
  topic?: string
  note?: string
  kind?: PackageKind
  slug?: string
  version?: string
  license?: string
  tags?: readonly string[]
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
  expectedVenue: string,
): Promise<Issue> {
  const listing = fields(row)
  const statement = fields(listing.statement)
  const signer = fields(statement.signer)
  const body = base64(statement.recordBytesBase64, MAX_VENUE_RECORD_BYTES)
  const key = keyLine(text(signer.key, 16384))
  if (!isHardwareSuite(key) || typeof signer.signature !== 'string' || signer.signature.length > 32768) return invalid()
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
  if (listing.id !== issue || venue !== expectedVenue) return invalid()
  if (current && venueStatus(record, date) !== 'active') return invalid()
  const expires = Date.parse(record.expires)
  if (previous && curator !== previous.venue.curator) return invalid()
  // Do not expose routing hints or treat a curator's choice as an ownership statement.
  const items = record.items.map(
    ({
      release,
      manifest,
      author,
      project,
      branch,
      title: itemTitle,
      topic,
      note,
      kind,
      slug,
      version,
      license,
      tags,
    }): VenueItem => ({
      release,
      manifest,
      author,
      project,
      branch,
      title: itemTitle,
      topic,
      note,
      ...(kind !== undefined ? { kind } : {}),
      ...(slug !== undefined ? { slug } : {}),
      ...(version !== undefined ? { version } : {}),
      ...(license !== undefined ? { license } : {}),
      ...(tags !== undefined ? { tags } : {}),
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

async function verifyVenue(hint: VenueHint, load: Load, log: CuratorLog, now: number): Promise<Issue> {
  const history = await readVenueHistory(load, hint)
  let tip: Issue | undefined
  for (const [index, issue] of history.entries()) {
    tip = await verifyIssue(issue, tip, log, now, index === history.length - 1, hint.venue)
  }
  if (!tip || tip.id !== hint.id || tip.venue.sequence + 1 !== hint.historyCount) return invalid()
  return tip
}

/** A venue signature proves the curator selected the works. Each release still needs its own verification. */
export async function readVenues(load: Load, now = Date.now(), after?: string) {
  if (!Number.isFinite(now)) return invalid()
  const { hints, nextCursor } = await readVenueList(load, after)
  const logs = new Map<string, Promise<LogState>>()
  const log = (name: string) => {
    const pending = logs.get(name)
    if (pending) return pending
    const next = load('/api/v1/identities/' + encodeURIComponent(name)).then((data) => verifyPerson(data, name))
    logs.set(name, next)
    return next
  }
  const venues: Venue[] = []
  for (const hint of hints) {
    try {
      venues.push((await verifyVenue(hint, load, log, now)).venue)
    } catch (error) {
      if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) throw error
    }
  }
  return { venues, omitted: hints.length - venues.length, nextCursor }
}
