import { MAX_VENUE_HISTORY, VENUE_ID_RE } from '../_domain/venue.ts'

export const VENUE_LIST_LIMIT = 12
export const VENUE_PAGE_LIMIT = 16
export type VenueHint = { id: string; venue: string; historyCount: number }
export type VenueIssue = { id: string; statement: unknown }
export type LoadVenueData = (path: string) => Promise<unknown>
const ID = /^stmt1:[0-9a-f]{64}$/

function invalid(): never {
  throw Error('The node returned an inconsistent venue page. Refresh the list and try again.')
}

function fields(input: unknown, keys: string[]) {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).length !== keys.length ||
    !keys.every((k) => Object.hasOwn(input, k))
  )
    return invalid()
  return input as Record<string, unknown>
}

// A bounded slice of the directory. The cursor is a venue ID, never a URL or a mutable release ID.
export async function readVenueList(load: LoadVenueData, after?: string) {
  if (after !== undefined && (typeof after !== 'string' || !VENUE_ID_RE.test(after))) return invalid()
  const path = '/api/v1/venues' + (after === undefined ? '' : '?cursor=' + encodeURIComponent(after))
  const { venues, nextCursor } = fields(await load(path), ['venues', 'nextCursor'])
  if (!Array.isArray(venues) || venues.length > VENUE_LIST_LIMIT) return invalid()
  let last = after ?? ''
  const hints: VenueHint[] = []
  for (const row of venues) {
    const { id, venue, historyCount } = fields(row, ['id', 'venue', 'historyCount'])
    if (
      typeof id !== 'string' ||
      !ID.test(id) ||
      typeof venue !== 'string' ||
      !VENUE_ID_RE.test(venue) ||
      venue <= last ||
      typeof historyCount !== 'number' ||
      !Number.isSafeInteger(historyCount) ||
      historyCount < 1 ||
      historyCount > MAX_VENUE_HISTORY
    )
      return invalid()
    last = venue
    hints.push({ id, venue, historyCount })
  }
  if (nextCursor !== null && (!hints.length || nextCursor !== last)) return invalid()
  // Limit signature work to one full chain per click, or an equivalent number of shorter histories.
  let count = 0
  for (const [index, hint] of hints.entries()) {
    count += hint.historyCount
    if (count > MAX_VENUE_HISTORY) return { hints: hints.slice(0, index), nextCursor: hints[index - 1]!.venue }
  }
  return { hints, nextCursor }
}

// Nothing in a page is trusted. The caller verifies every issue, including the signed predecessor links,
// and compares the signed genesis ID and final statement ID with the selected hint before use.
export async function readVenueHistory(load: LoadVenueData, hint: VenueHint) {
  const { venue, id, historyCount } = hint
  if (
    !VENUE_ID_RE.test(venue) ||
    !ID.test(id) ||
    !Number.isSafeInteger(historyCount) ||
    historyCount < 1 ||
    historyCount > MAX_VENUE_HISTORY
  )
    return invalid()
  const path = '/api/v1/venues/' + encodeURIComponent(venue) + '/history'
  const issues: VenueIssue[] = []
  const seen = new Set<string>()
  while (issues.length < historyCount) {
    const cursor = issues.length
    const page = fields(await load(path + '?cursor=' + cursor + '&limit=' + VENUE_PAGE_LIMIT), [
      'venue',
      'tip',
      'historyCount',
      'history',
      'nextCursor',
    ])
    const end = Math.min(historyCount, cursor + VENUE_PAGE_LIMIT)
    if (
      page.venue !== venue ||
      page.tip !== id ||
      page.historyCount !== historyCount ||
      !Array.isArray(page.history) ||
      page.history.length !== end - cursor ||
      page.nextCursor !== (end === historyCount ? null : end)
    )
      return invalid()
    for (const row of page.history) {
      const issue = fields(row, ['id', 'statement'])
      if (typeof issue.id !== 'string' || !ID.test(issue.id) || seen.has(issue.id)) return invalid()
      seen.add(issue.id)
      issues.push({ id: issue.id, statement: issue.statement })
    }
  }
  if (issues.at(-1)?.id !== id) return invalid()
  return issues
}
