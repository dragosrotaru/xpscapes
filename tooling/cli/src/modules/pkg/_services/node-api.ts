import {
  BodyTooLarge,
  PKG_ID_RE,
  VENUE_ID_RE,
  derivePackageId,
  nodeOrigin,
  parsePackageRef,
  readBoundedBody,
  readPackageRecord,
  recordId,
  venueItemKind,
  type LockChannel,
  type LockEntry,
  type Lockfile,
  type PackageKind,
  type PackageRecord,
  type SignedPackageStatement,
  type VenueItem,
  type VenueRecord,
} from '../../../deps.ts'
import { fromBase64, text } from '../../shared/_domain/bytes.ts'
import type { Env } from '../../shared/_domain/env.ts'
import { Failure, reason, wrongUse } from '../../shared/_domain/failure.ts'
import { logToJson } from '../../identity/_schemas/keylog.ts'
import { hasIdentity, loadIdentity, type Identity } from '../../identity/_repo/home.ts'
import { manifestDigest, type PackageSearchHit } from '../_domain/scaffold.ts'

const REQUEST_TIMEOUT_MS = 10_000
const MAX_LIST_BYTES = 2 * 1024 * 1024
const MAX_SINGLE_BYTES = 512 * 1024

export type VerifiedNodePackage = {
  readonly id: string
  readonly record: PackageRecord
  readonly statement: SignedPackageStatement
  readonly historyCount: number
  readonly savedAt: string
}

export type ResolvedPackagePin = {
  readonly entry: LockEntry
  readonly channelBinding?: { readonly alias: string; readonly channel: LockChannel }
}

/** Validates `--node` strictly via `nodeOrigin()`, or falls back to the local identity's first node. */
export async function resolveNodeOrigin(raw: string | undefined, env: Env): Promise<string> {
  if (raw !== undefined) {
    try {
      return nodeOrigin(raw)
    } catch (error) {
      throw wrongUse(reason(error))
    }
  }
  if (hasIdentity(env.home)) {
    const id = await loadIdentity(env.home)
    const first = id.config.nodes[0]
    if (first) return nodeOrigin(first)
  }
  throw wrongUse('Give --node <url> (or add a node to your identity).')
}

async function fetchJson(
  origin: string,
  path: string,
  env: Env,
  options: { method?: 'GET' | 'POST'; body?: unknown; maxBytes?: number; allow404?: boolean } = {},
): Promise<{ status: number; data: unknown }> {
  const method = options.method ?? 'GET'
  const target = `${origin}${path}`
  let response: Response
  try {
    response = await env.fetch(target, {
      method,
      headers:
        method === 'POST'
          ? { Accept: 'application/json', 'Content-Type': 'application/json' }
          : { Accept: 'application/json' },
      ...(method === 'POST' ? { body: JSON.stringify(options.body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    throw new Failure(`Could not reach the node at ${origin}: ${reason(error)}`)
  }

  if (options.allow404 && response.status === 404) {
    await response.body?.cancel().catch(() => {})
    return { status: 404, data: null }
  }

  let bodyText: string
  try {
    bodyText = text(await readBoundedBody(response, options.maxBytes ?? MAX_LIST_BYTES))
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      throw new Failure(`The node at ${origin} sent a response exceeding the safety limit on ${path}.`)
    }
    throw new Failure(`Could not read ${path} from ${origin}: ${reason(error)}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(bodyText) as unknown
  } catch {
    throw new Failure(`The node at ${origin} returned invalid JSON for ${path}.`)
  }

  if (!response.ok) {
    const errMsg =
      parsed && typeof parsed === 'object' && typeof (parsed as Record<string, unknown>).error === 'string'
        ? (parsed as Record<string, unknown>).error
        : `HTTP ${response.status}`
    throw new Failure(`The node at ${origin} refused ${method} ${path} (${response.status}): ${errMsg}`)
  }

  return { status: response.status, data: parsed }
}

/** Locally re-verifies a package payload returned by a node against its canonical `csexp1` bytes. */
async function verifyNodePackageView(raw: unknown): Promise<VerifiedNodePackage> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Failure('The node returned a malformed package object.')
  }
  const obj = raw as Record<string, unknown>
  const stmt = obj.statement as Record<string, unknown> | undefined
  if (
    typeof obj.id !== 'string' ||
    !stmt ||
    typeof stmt !== 'object' ||
    typeof stmt.recordBytesBase64 !== 'string' ||
    !stmt.signer ||
    typeof stmt.signer !== 'object'
  ) {
    throw new Failure('The node returned a package without a signed statement.')
  }
  const bytes = fromBase64(stmt.recordBytesBase64)
  const expectedId = await recordId('stmt1', bytes)
  if (expectedId !== obj.id) {
    throw new Failure(`The node returned mismatched statement ID ${obj.id} (expected ${expectedId}).`)
  }
  const body = readPackageRecord(bytes)
  const pkgId = body.package ?? (await derivePackageId(bytes))
  const record: PackageRecord = { ...body, package: pkgId }
  const signer = stmt.signer as Record<string, unknown>
  if (typeof signer.key !== 'string' || typeof signer.keylog !== 'string' || typeof signer.signature !== 'string') {
    throw new Failure('The node returned a malformed package signer.')
  }
  return {
    id: expectedId,
    record,
    statement: {
      recordBytesBase64: stmt.recordBytesBase64,
      signer: { key: signer.key, keylog: signer.keylog, signature: signer.signature },
    },
    historyCount: typeof obj.historyCount === 'number' ? obj.historyCount : record.sequence + 1,
    savedAt: typeof obj.savedAt === 'string' ? obj.savedAt : record.issued,
  }
}

export async function listNodePackages(
  origin: string,
  env: Env,
  filters: { kind?: PackageKind; tag?: string; author?: string; q?: string; limit?: number } = {},
): Promise<VerifiedNodePackage[]> {
  const params = new URLSearchParams()
  if (filters.kind) params.set('kind', filters.kind)
  if (filters.tag) params.set('tag', filters.tag)
  if (filters.author) params.set('author', filters.author)
  if (filters.q) params.set('q', filters.q)
  params.set('limit', String(filters.limit ?? 50))
  const query = params.toString()
  const res = await fetchJson(origin, `/api/v1/packages${query ? '?' + query : ''}`, env, {
    maxBytes: MAX_LIST_BYTES,
    allow404: true,
  })
  if (res.status === 404 || !res.data || typeof res.data !== 'object') return []
  const list = (res.data as Record<string, unknown>).packages
  if (!Array.isArray(list)) return []
  const out: VerifiedNodePackage[] = []
  for (const item of list) {
    out.push(await verifyNodePackageView(item))
  }
  return out
}

export async function getNodePackage(origin: string, pkgId: string, env: Env): Promise<VerifiedNodePackage | null> {
  if (!PKG_ID_RE.test(pkgId)) throw wrongUse(`Invalid package ID: ${pkgId}`)
  const res = await fetchJson(origin, `/api/v1/packages/${encodeURIComponent(pkgId)}`, env, {
    maxBytes: MAX_SINGLE_BYTES,
    allow404: true,
  })
  if (res.status === 404 || !res.data) return null
  return verifyNodePackageView(res.data)
}

type NodeVenueDetail = {
  readonly id: string
  readonly record: VenueRecord
}

async function listNodeVenues(origin: string, env: Env): Promise<NodeVenueDetail[]> {
  const res = await fetchJson(origin, '/api/v1/venues?limit=12', env, {
    maxBytes: MAX_SINGLE_BYTES,
    allow404: true,
  })
  if (res.status === 404 || !res.data || typeof res.data !== 'object') return []
  const hints = (res.data as Record<string, unknown>).venues
  if (!Array.isArray(hints)) return []
  const details: NodeVenueDetail[] = []
  for (const hint of hints) {
    const venueId = hint && typeof hint === 'object' ? (hint as Record<string, unknown>).venue : undefined
    if (typeof venueId !== 'string' || !VENUE_ID_RE.test(venueId)) continue
    const detail = await getNodeVenue(origin, venueId, env)
    if (detail) details.push(detail)
  }
  return details
}

async function getNodeVenue(origin: string, venueId: string, env: Env): Promise<NodeVenueDetail | null> {
  if (!VENUE_ID_RE.test(venueId)) return null
  const res = await fetchJson(origin, `/api/v1/venues/${encodeURIComponent(venueId)}`, env, {
    maxBytes: MAX_SINGLE_BYTES,
    allow404: true,
  })
  if (res.status === 404 || !res.data || typeof res.data !== 'object') return null
  const obj = res.data as Record<string, unknown>
  if (typeof obj.id !== 'string' || !obj.record || typeof obj.record !== 'object') return null
  return { id: obj.id, record: obj.record as VenueRecord }
}

function venueItemMatches(item: VenueItem, needle: string, kind?: PackageKind): boolean {
  const itemKind = venueItemKind(item)
  if (kind && itemKind !== kind) return false
  if (!needle) return true
  if (item.slug?.toLowerCase().includes(needle)) return true
  if (item.title?.toLowerCase().includes(needle)) return true
  if (item.note?.toLowerCase().includes(needle)) return true
  if (item.topic?.toLowerCase().includes(needle)) return true
  if (item.tags?.some((t) => t.toLowerCase().includes(needle))) return true
  return false
}

/** Searches both `/api/v1/packages` and active `/api/v1/venues` on a node. */
export async function searchNodePackages(
  origin: string,
  query: string,
  env: Env,
  kind?: PackageKind,
): Promise<PackageSearchHit[]> {
  const needle = query.trim().toLowerCase()
  const [packages, venues] = await Promise.all([
    listNodePackages(origin, env, { q: query.trim() || undefined, kind, limit: 50 }),
    listNodeVenues(origin, env),
  ])

  const hits: PackageSearchHit[] = []
  const seenReleases = new Set<string>()

  for (const pkg of packages) {
    const m = pkg.record.manifest
    seenReleases.add(pkg.id)
    hits.push({
      source: 'package',
      ref: pkg.record.package,
      packageId: pkg.record.package,
      name: m.name,
      kind: m.kind,
      version: m.version,
      title: m.title,
      license: m.license,
      author: pkg.record.author,
      authorName: m.attribution.author,
      release: pkg.id,
      tags: m.tags ?? [],
    })
  }

  for (const venue of venues) {
    for (const item of venue.record.items) {
      if (seenReleases.has(item.release)) continue
      if (!venueItemMatches(item, needle, kind)) continue
      const itemKind = venueItemKind(item)
      const slug =
        item.slug ??
        item.project
          .replace(/[^a-z0-9-]/gi, '-')
          .toLowerCase()
          .slice(0, 64)
      hits.push({
        source: 'venue',
        ref: item.slug ? `${item.author}/${item.slug}` : item.release,
        venueId: venue.record.venue,
        channelTitle: venue.record.title,
        name: slug,
        kind: itemKind,
        version: item.version ?? '0.0.0',
        title: item.title ?? slug,
        license: item.license ?? 'CC-BY-4.0',
        author: item.author,
        release: item.release,
        tags: item.tags ?? [],
      })
    }
  }

  return hits
}

function lockEntryFromVerifiedPackage(
  ref: string,
  pkg: VerifiedNodePackage,
  extra?: { venue?: string; venueIssue?: string; channel?: string },
): LockEntry {
  const m = pkg.record.manifest
  return {
    ref,
    name: m.name,
    kind: m.kind,
    version: m.version,
    author: pkg.record.author,
    release: pkg.id,
    tree: pkg.record.tree,
    manifest: manifestDigest(m),
    license: m.license,
    attribution: m.attribution,
    ...(extra?.venue ? { venue: extra.venue } : {}),
    ...(extra?.venueIssue ? { venueIssue: extra.venueIssue } : {}),
    ...(extra?.channel ? { channel: extra.channel } : {}),
  }
}

/** Resolves a package ref (`pkg1:...`, `keylog1:.../<slug>`, or `@channel/<slug>`) on a node into a verified LockEntry. */
export async function resolvePackageRefOnNode(
  origin: string,
  ref: string,
  env: Env,
  lock?: Lockfile,
): Promise<ResolvedPackagePin> {
  const parsed = parsePackageRef(ref)

  if (parsed.kind === 'digest') {
    const pkg = await getNodePackage(origin, parsed.id, env)
    if (!pkg) throw new Failure(`Package ${ref} was not found on ${origin}.`)
    return { entry: lockEntryFromVerifiedPackage(ref, pkg) }
  }

  if (parsed.kind === 'canonical') {
    const candidates = await listNodePackages(origin, env, {
      author: parsed.author,
      q: parsed.slug,
      limit: 100,
    })
    const match = candidates.find(
      (pkg) => pkg.record.author === parsed.author && pkg.record.manifest.name === parsed.slug,
    )
    if (!match) {
      throw new Failure(`Package ${ref} was not found on ${origin}.`)
    }
    return { entry: lockEntryFromVerifiedPackage(ref, match) }
  }

  // Channel alias: `@<channel>/<slug>`
  const declaredChannel =
    lock?.channels && Object.hasOwn(lock.channels, parsed.channel) ? lock.channels[parsed.channel] : undefined

  let venueDetail: NodeVenueDetail | null = null
  if (declaredChannel) {
    venueDetail = await getNodeVenue(origin, declaredChannel.venue, env)
    if (!venueDetail) {
      throw new Failure(`Subscribed channel @${parsed.channel} (${declaredChannel.venue}) was not found on ${origin}.`)
    }
  } else {
    const venues = await listNodeVenues(origin, env)
    venueDetail = venues.find((v) => v.record.items.some((item) => item.slug === parsed.slug)) ?? null
  }

  if (!venueDetail) {
    throw new Failure(
      `Channel alias ${ref} could not be resolved on ${origin}. Subscribe a Venue channel or use a canonical keylog1:<hex>/<slug> or pkg1:<hex> reference.`,
    )
  }

  const venueItem = venueDetail.record.items.find((item) => item.slug === parsed.slug)
  if (!venueItem) {
    throw new Failure(
      `Slug "${parsed.slug}" was not found in channel @${parsed.channel} (${venueDetail.record.venue}).`,
    )
  }

  // Look up the signed package record for this venue item so we pin exact tree1 + manifest digest.
  const authorPkgs = await listNodePackages(origin, env, {
    author: venueItem.author,
    q: parsed.slug,
    limit: 100,
  })
  const matchingPkg =
    authorPkgs.find((p) => p.id === venueItem.release) ??
    authorPkgs.find((p) => p.record.manifest.name === parsed.slug && p.record.author === venueItem.author)

  if (!matchingPkg) {
    throw new Failure(
      `Channel @${parsed.channel} lists "${parsed.slug}" (${venueItem.release}), but its signed package record was not found on ${origin}.`,
    )
  }

  const entry = lockEntryFromVerifiedPackage(ref, matchingPkg, {
    venue: venueDetail.record.venue,
    venueIssue: venueDetail.id,
    channel: parsed.channel,
  })

  return {
    entry,
    ...(!declaredChannel
      ? {
          channelBinding: {
            alias: parsed.channel,
            channel: {
              venue: venueDetail.record.venue,
              label: venueDetail.record.title,
            },
          },
        }
      : {}),
  }
}

/** Ensures the author's key log is registered on the node before publishing a signed record. */
export async function ensureIdentityOnNode(origin: string, identity: Identity, env: Env): Promise<void> {
  const person = identity.config.person
  const existing = await fetchJson(origin, `/api/v1/identities/${encodeURIComponent(person)}`, env, {
    maxBytes: MAX_SINGLE_BYTES,
    allow404: true,
  })
  if (
    existing.status === 200 &&
    existing.data &&
    typeof existing.data === 'object' &&
    (existing.data as Record<string, unknown>).head === identity.state.head
  ) {
    return
  }
  await fetchJson(origin, '/api/v1/identities', env, {
    method: 'POST',
    body: { log: logToJson(identity.log) },
    maxBytes: MAX_SINGLE_BYTES,
  })
}

export async function postSignedPackage(
  origin: string,
  statement: SignedPackageStatement,
  env: Env,
): Promise<VerifiedNodePackage> {
  const res = await fetchJson(origin, '/api/v1/packages', env, {
    method: 'POST',
    body: statement,
    maxBytes: MAX_SINGLE_BYTES,
  })
  return verifyNodePackageView(res.data)
}
