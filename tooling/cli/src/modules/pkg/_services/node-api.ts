import {
  BodyTooLarge,
  MAX_PKG_RECORD_BYTES,
  MAX_VENUE_RECORD_BYTES,
  PKG_ID_RE,
  PKG_NAMESPACE,
  VENUE_ID_RE,
  VENUE_LIST_LIMIT,
  VENUE_NAMESPACE,
  XPSCAPES_APPLICATION,
  derivePackageId,
  domainSha256,
  keyLine,
  meetsHumanCustody,
  nodeOrigin,
  parsePackageRef,
  readBoundedBody,
  readPackageRecord,
  readPublicKey,
  readVenueBody,
  readVenueHistory,
  readVenueList,
  recordId,
  signerAt,
  venueItemKind,
  verifySignature,
  type LockChannel,
  type LockEntry,
  type Lockfile,
  type LogState,
  type PackageKind,
  type PackageRecord,
  type SignedPackageStatement,
  type VenueHint,
  type VenueItem,
  type VenueRecord,
} from '../../../deps.ts'
import { fromBase64, text } from '../../shared/_domain/bytes.ts'
import type { Env } from '../../shared/_domain/env.ts'
import { Failure, reason, wrongUse } from '../../shared/_domain/failure.ts'
import { localLogReader } from '../../identity/_repo/contacts.ts'
import { hasIdentity, loadIdentity, type Identity } from '../../identity/_repo/home.ts'
import { logFromJson, logToJson } from '../../identity/_schemas/keylog.ts'
import { manifestDigest, type PackageSearchHit } from '../_domain/scaffold.ts'

const REQUEST_TIMEOUT_MS = 10_000
const MAX_LIST_BYTES = 2 * 1024 * 1024
const MAX_SINGLE_BYTES = 512 * 1024
const MAX_IDENTITY_BYTES = 1024 * 1024
const MAX_PACKAGE_HISTORY = 256
const PACKAGE_HISTORY_PAGE_LIMIT = 32
const MAX_SIGNATURE_LEN = 32_768
const MAX_KEY_LEN = 16_384
const STMT_ID_RE = /^stmt1:[0-9a-f]{64}$/
const PERSON_ID_RE = /^keylog1:[0-9a-f]{64}$/

export type VerifiedNodePackage = {
  readonly id: string
  readonly package: string
  readonly record: PackageRecord
  readonly statement: SignedPackageStatement
  readonly historyCount: number
  readonly savedAt: string
}

export type ResolvedPackagePin = {
  readonly entry: LockEntry
  readonly channelBinding?: { readonly alias: string; readonly channel: LockChannel }
}

export type KeyLogCache = Map<string, LogState>

/** Strictly decodes bounded base64 into bytes, throwing a clean Failure on malformed or oversized input. */
export function decodeBase64Bounded(input: string, maxDecodedBytes: number, label: string): Uint8Array {
  if (typeof input !== 'string' || !input.length) {
    throw new Failure(`The node returned an empty base64 ${label}.`)
  }
  const normalized = input.replace(/\s+/g, '')
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized) || normalized.length % 4 !== 0) {
    throw new Failure(`The node returned malformed base64 for ${label}.`)
  }
  const estimated = Math.floor((normalized.length * 3) / 4)
  if (estimated > maxDecodedBytes + 3) {
    throw new Failure(`The node returned a ${label} exceeding the ${maxDecodedBytes}-byte limit.`)
  }
  let bytes: Uint8Array
  try {
    bytes = fromBase64(normalized)
  } catch {
    throw new Failure(`The node returned invalid base64 for ${label}.`)
  }
  if (bytes.byteLength > maxDecodedBytes) {
    throw new Failure(`The node returned a ${label} exceeding the ${maxDecodedBytes}-byte limit.`)
  }
  return bytes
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

export async function fetchNodeJson(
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

/**
 * Fetches and cryptographically verifies an author or curator's KeyLog from the node
 * (`GET /api/v1/identities/<person>`), caching verified `LogState` per `(origin, person)`.
 */
export async function verifyAuthorKeyLog(
  origin: string,
  person: string,
  env: Env,
  cache: KeyLogCache,
): Promise<LogState> {
  if (!PERSON_ID_RE.test(person)) {
    throw new Failure(`Invalid person identity ID: ${person}`)
  }
  const cacheKey = `${origin}\0${person}`
  const hit = cache.get(cacheKey)
  if (hit) return hit

  const res = await fetchNodeJson(origin, `/api/v1/identities/${encodeURIComponent(person)}`, env, {
    maxBytes: MAX_IDENTITY_BYTES,
    allow404: true,
  })
  if (res.status === 404 || !res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
    throw new Failure(`Author identity key log ${person} was not found on ${origin}; refusing unverified record.`)
  }
  const rawLog = (res.data as Record<string, unknown>).log
  let signed
  try {
    signed = logFromJson(rawLog)
  } catch (error) {
    throw new Failure(`The node returned a malformed key log for ${person}: ${reason(error)}`)
  }

  const checked = await localLogReader(env.home)(signed)
  if (checked.status !== 'valid') {
    throw new Failure(`Author key log ${person} from ${origin} failed verification: ${checked.reason}`)
  }
  if (checked.state.person !== person) {
    throw new Failure(`Author key log mismatch on ${origin}: expected ${person}, got ${checked.state.person}.`)
  }
  cache.set(cacheKey, checked.state)
  return checked.state
}

/** Asserts that `normalizedKey` is an authorized human-custody device at `keylogHead` for `stmtId`. */
export function assertVerifiedHumanSigner(
  state: LogState,
  keylogHead: string,
  normalizedKey: string,
  stmtId: string,
  roleLabel: string,
): void {
  const dev = signerAt(state, keylogHead, normalizedKey, stmtId)
  if (dev.status !== 'valid') {
    throw new Failure(`${roleLabel} signer device rejected: ${dev.reason}`)
  }
  const entry = state.entries.find((e) => e.id === keylogHead)?.entry
  if (!entry || !meetsHumanCustody(entry, normalizedKey)) {
    throw new Failure(`${roleLabel} key does not meet human hardware custody rules for keylog head ${keylogHead}.`)
  }
}

/**
 * STRICT VERIFY-BEFORE-PARSE for a single signed `xpscapes-pkg@1` statement:
 * 1. Bounded base64 decode & signer shape/size validation
 * 2. SSHSIG signature verification BEFORE decoding `csexp1`
 * 3. Canonical `readPackageRecord` decode & `stmt1:` / `pkg1:` derivation
 * 4. Author KeyLog verification + `signerAt` + `meetsHumanCustody`
 */
async function verifyPackageStatement(
  origin: string,
  rawStatement: unknown,
  expectedId: string,
  env: Env,
  logCache: KeyLogCache,
): Promise<{ id: string; package: string; record: PackageRecord; statement: SignedPackageStatement }> {
  if (!STMT_ID_RE.test(expectedId)) {
    throw new Failure(`The node returned an invalid package statement ID: ${expectedId}`)
  }
  if (!rawStatement || typeof rawStatement !== 'object' || Array.isArray(rawStatement)) {
    throw new Failure('The node returned a malformed package statement.')
  }
  const stmt = rawStatement as Record<string, unknown>
  if (typeof stmt.recordBytesBase64 !== 'string' || !stmt.signer || typeof stmt.signer !== 'object') {
    throw new Failure('The node returned a package without a signed statement.')
  }
  const signer = stmt.signer as Record<string, unknown>
  if (typeof signer.key !== 'string' || typeof signer.keylog !== 'string' || typeof signer.signature !== 'string') {
    throw new Failure('The node returned a malformed package signer.')
  }
  if (signer.signature.length > MAX_SIGNATURE_LEN || signer.key.length > MAX_KEY_LEN) {
    throw new Failure('The node returned an oversized package signer.')
  }

  const bytes = decodeBase64Bounded(stmt.recordBytesBase64, MAX_PKG_RECORD_BYTES, 'package record')
  let normalizedKey: string
  let keyBlob: Uint8Array
  try {
    normalizedKey = keyLine(signer.key)
    keyBlob = readPublicKey(normalizedKey).blob
  } catch {
    throw new Failure('The node returned an invalid signer public key in package statement.')
  }

  // STRICT VERIFY-BEFORE-PARSE: verify hardware SSHSIG BEFORE decoding csexp1!
  const sigCheck = await verifySignature(signer.signature, bytes, {
    namespace: PKG_NAMESPACE,
    key: keyBlob,
    application: XPSCAPES_APPLICATION,
    present: true,
    verified: true,
  })
  if (sigCheck.status !== 'valid') {
    throw new Failure(`Package signature failed verification: ${sigCheck.reason ?? sigCheck.status}`)
  }

  const stmtId = await recordId('stmt1', bytes)
  if (stmtId !== expectedId) {
    throw new Failure(`The node returned mismatched package statement ID ${expectedId} (expected ${stmtId}).`)
  }

  let body
  try {
    body = readPackageRecord(bytes)
  } catch (error) {
    throw new Failure(`The node returned an invalid package record: ${reason(error)}`)
  }
  const pkgId = body.package ?? (await derivePackageId(bytes))
  const record: PackageRecord = { ...body, package: pkgId }

  const authorState = await verifyAuthorKeyLog(origin, record.author, env, logCache)
  assertVerifiedHumanSigner(authorState, signer.keylog, normalizedKey, stmtId, 'Package author')

  return {
    id: stmtId,
    package: pkgId,
    record,
    statement: {
      recordBytesBase64: stmt.recordBytesBase64,
      signer: { key: normalizedKey, keylog: signer.keylog, signature: signer.signature },
    },
  }
}

async function verifyNodePackageView(
  origin: string,
  raw: unknown,
  env: Env,
  logCache: KeyLogCache,
): Promise<VerifiedNodePackage> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Failure('The node returned a malformed package object.')
  }
  const obj = raw as Record<string, unknown>
  if (typeof obj.id !== 'string') {
    throw new Failure('The node returned a package without a statement ID.')
  }
  const verified = await verifyPackageStatement(origin, obj.statement, obj.id, env, logCache)
  if (obj.package !== undefined && obj.package !== verified.package) {
    throw new Failure(`The node returned mismatched package ID ${String(obj.package)} (verified ${verified.package}).`)
  }
  return {
    id: verified.id,
    package: verified.package,
    record: verified.record,
    statement: verified.statement,
    historyCount:
      typeof obj.historyCount === 'number' && Number.isSafeInteger(obj.historyCount) && obj.historyCount >= 1
        ? obj.historyCount
        : verified.record.sequence + 1,
    savedAt: typeof obj.savedAt === 'string' ? obj.savedAt : verified.record.issued,
  }
}

/**
 * Fetches and cryptographically verifies the full genesis-to-tip package history chain for `pkgId`,
 * proving `seq 0` derives `pkgId` and every release maintains author, slug, kind, and predecessor continuity.
 */
async function verifyPackageHistoryChain(
  origin: string,
  pkgId: string,
  expectedTipId: string,
  expectedHistoryCount: number,
  env: Env,
  logCache: KeyLogCache,
): Promise<VerifiedNodePackage> {
  if (expectedHistoryCount < 1 || expectedHistoryCount > MAX_PACKAGE_HISTORY) {
    throw new Failure(`Invalid package history count ${expectedHistoryCount} for ${pkgId}.`)
  }
  const issues: Array<{ id: string; statement: unknown }> = []
  const seen = new Set<string>()
  while (issues.length < expectedHistoryCount) {
    const cursor = issues.length
    const res = await fetchNodeJson(
      origin,
      `/api/v1/packages/${encodeURIComponent(pkgId)}/history?cursor=${cursor}&limit=${PACKAGE_HISTORY_PAGE_LIMIT}`,
      env,
      { maxBytes: MAX_LIST_BYTES },
    )
    if (!res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
      throw new Failure(`The node returned a malformed history page for ${pkgId}.`)
    }
    const page = res.data as Record<string, unknown>
    const end = Math.min(expectedHistoryCount, cursor + PACKAGE_HISTORY_PAGE_LIMIT)
    if (
      page.package !== pkgId ||
      page.tip !== expectedTipId ||
      page.historyCount !== expectedHistoryCount ||
      !Array.isArray(page.history) ||
      page.history.length !== end - cursor ||
      page.nextCursor !== (end === expectedHistoryCount ? null : end)
    ) {
      throw new Failure(`The node returned an inconsistent package history page for ${pkgId}.`)
    }
    for (const row of page.history) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        throw new Failure(`The node returned a malformed package history entry for ${pkgId}.`)
      }
      const entry = row as Record<string, unknown>
      if (typeof entry.id !== 'string' || !STMT_ID_RE.test(entry.id) || seen.has(entry.id)) {
        throw new Failure(`The node returned an invalid or duplicate history ID for ${pkgId}.`)
      }
      seen.add(entry.id)
      issues.push({ id: entry.id, statement: entry.statement })
    }
  }

  let prev: { id: string; record: PackageRecord; statement: SignedPackageStatement } | null = null
  for (let i = 0; i < issues.length; i++) {
    const issue = issues[i]!
    const verified = await verifyPackageStatement(origin, issue.statement, issue.id, env, logCache)
    if (verified.package !== pkgId) {
      throw new Failure(`Package history issue ${i} does not derive or match ${pkgId}.`)
    }
    if (i === 0) {
      if (verified.record.sequence !== 0 || verified.record.previous !== null) {
        throw new Failure(`Package genesis issue for ${pkgId} must have sequence 0 and previous: null.`)
      }
    } else {
      if (
        verified.record.sequence !== i ||
        verified.record.previous !== prev!.id ||
        verified.record.author !== prev!.record.author ||
        verified.record.manifest.name !== prev!.record.manifest.name ||
        verified.record.manifest.kind !== prev!.record.manifest.kind
      ) {
        throw new Failure(`Package history continuity failed at sequence ${i} for ${pkgId}.`)
      }
    }
    prev = verified
  }

  if (!prev || prev.id !== expectedTipId) {
    throw new Failure(`Package history tip does not match expected tip ${expectedTipId} for ${pkgId}.`)
  }
  return {
    id: prev.id,
    package: pkgId,
    record: prev.record,
    statement: prev.statement,
    historyCount: issues.length,
    savedAt: prev.record.issued,
  }
}

export async function listNodePackages(
  origin: string,
  env: Env,
  filters: { kind?: PackageKind; tag?: string; author?: string; q?: string; limit?: number } = {},
  logCache: KeyLogCache = new Map(),
): Promise<VerifiedNodePackage[]> {
  const params = new URLSearchParams()
  if (filters.kind) params.set('kind', filters.kind)
  if (filters.tag) params.set('tag', filters.tag)
  if (filters.author) params.set('author', filters.author)
  if (filters.q) params.set('q', filters.q)
  params.set('limit', String(filters.limit ?? 50))
  const query = params.toString()
  const res = await fetchNodeJson(origin, `/api/v1/packages${query ? '?' + query : ''}`, env, {
    maxBytes: MAX_LIST_BYTES,
    allow404: true,
  })
  if (res.status === 404 || !res.data || typeof res.data !== 'object') return []
  const list = (res.data as Record<string, unknown>).packages
  if (!Array.isArray(list)) return []
  const out: VerifiedNodePackage[] = []
  for (const item of list) {
    out.push(await verifyNodePackageView(origin, item, env, logCache))
  }
  return out
}

export async function getNodePackage(
  origin: string,
  pkgId: string,
  env: Env,
  logCache: KeyLogCache = new Map(),
): Promise<VerifiedNodePackage | null> {
  if (!PKG_ID_RE.test(pkgId)) throw wrongUse(`Invalid package ID: ${pkgId}`)
  const res = await fetchNodeJson(origin, `/api/v1/packages/${encodeURIComponent(pkgId)}`, env, {
    maxBytes: MAX_SINGLE_BYTES,
    allow404: true,
  })
  if (res.status === 404 || !res.data) return null
  const tip = await verifyNodePackageView(origin, res.data, env, logCache)
  if (tip.package !== pkgId || tip.record.package !== pkgId) {
    throw new Failure(`The node returned package ${tip.package} when ${pkgId} was requested.`)
  }
  if (tip.record.sequence === 0) {
    return tip
  }
  // For sequence > 0, verify the entire signed genesis-to-tip chain proving pkgId was derived from seq 0!
  return verifyPackageHistoryChain(origin, pkgId, tip.id, tip.historyCount, env, logCache)
}

type VerifiedNodeVenue = {
  readonly id: string
  readonly record: VenueRecord
}

async function verifyVenueStatement(
  origin: string,
  rawStatement: unknown,
  expectedId: string,
  env: Env,
  logCache: KeyLogCache,
): Promise<{ id: string; record: VenueRecord }> {
  if (!STMT_ID_RE.test(expectedId)) {
    throw new Failure(`The node returned an invalid venue statement ID: ${expectedId}`)
  }
  if (!rawStatement || typeof rawStatement !== 'object' || Array.isArray(rawStatement)) {
    throw new Failure('The node returned a malformed venue statement.')
  }
  const stmt = rawStatement as Record<string, unknown>
  if (typeof stmt.recordBytesBase64 !== 'string' || !stmt.signer || typeof stmt.signer !== 'object') {
    throw new Failure('The node returned a venue without a signed statement.')
  }
  const signer = stmt.signer as Record<string, unknown>
  if (typeof signer.key !== 'string' || typeof signer.keylog !== 'string' || typeof signer.signature !== 'string') {
    throw new Failure('The node returned a malformed venue signer.')
  }
  if (signer.signature.length > MAX_SIGNATURE_LEN || signer.key.length > MAX_KEY_LEN) {
    throw new Failure('The node returned an oversized venue signer.')
  }

  const bytes = decodeBase64Bounded(stmt.recordBytesBase64, MAX_VENUE_RECORD_BYTES, 'venue record')
  let normalizedKey: string
  let keyBlob: Uint8Array
  try {
    normalizedKey = keyLine(signer.key)
    keyBlob = readPublicKey(normalizedKey).blob
  } catch {
    throw new Failure('The node returned an invalid signer public key in venue statement.')
  }

  // STRICT VERIFY-BEFORE-PARSE: verify curator's hardware SSHSIG BEFORE decoding csexp1!
  const sigCheck = await verifySignature(signer.signature, bytes, {
    namespace: VENUE_NAMESPACE,
    key: keyBlob,
    application: XPSCAPES_APPLICATION,
    present: true,
    verified: true,
  })
  if (sigCheck.status !== 'valid') {
    throw new Failure(`Venue signature failed verification: ${sigCheck.reason ?? sigCheck.status}`)
  }

  const stmtId = await recordId('stmt1', bytes)
  if (stmtId !== expectedId) {
    throw new Failure(`The node returned mismatched venue statement ID ${expectedId} (expected ${stmtId}).`)
  }

  let body
  try {
    body = readVenueBody(bytes, env.now())
  } catch (error) {
    throw new Failure(`The node returned an invalid venue record: ${reason(error)}`)
  }
  const venueId = body.venue ?? 'venue1:' + (await domainSha256('xpscapes:venue1', bytes))
  const record: VenueRecord = { ...body, venue: venueId }

  const curatorState = await verifyAuthorKeyLog(origin, record.curator, env, logCache)
  assertVerifiedHumanSigner(curatorState, signer.keylog, normalizedKey, stmtId, 'Venue curator')

  return { id: stmtId, record }
}

/**
 * Verifies a curated venue's entire signed genesis-to-tip history via `readVenueHistory()`,
 * proving the genesis issue derives `hint.venue` and every subsequent issue maintains curator & sequence continuity.
 */
async function verifyVenueByHint(
  origin: string,
  hint: VenueHint,
  env: Env,
  logCache: KeyLogCache,
): Promise<VerifiedNodeVenue> {
  const load = async (path: string) => {
    const res = await fetchNodeJson(origin, path, env, { maxBytes: MAX_LIST_BYTES })
    return res.data
  }
  let issues
  try {
    issues = await readVenueHistory(load, hint)
  } catch (error) {
    throw new Failure(`Could not read venue history for ${hint.venue}: ${reason(error)}`)
  }

  let prev: { id: string; record: VenueRecord } | null = null
  for (let i = 0; i < issues.length; i++) {
    const issue = issues[i]!
    const verified = await verifyVenueStatement(origin, issue.statement, issue.id, env, logCache)
    if (verified.record.venue !== hint.venue) {
      throw new Failure(`Venue history issue ${i} does not derive or match ${hint.venue}.`)
    }
    if (i === 0) {
      if (verified.record.sequence !== 0 || verified.record.previous !== null) {
        throw new Failure(`Venue genesis issue for ${hint.venue} must have sequence 0 and previous: null.`)
      }
    } else if (
      verified.record.sequence !== i ||
      verified.record.previous !== prev!.id ||
      verified.record.curator !== prev!.record.curator
    ) {
      throw new Failure(`Venue history continuity failed at sequence ${i} for ${hint.venue}.`)
    }
    prev = verified
  }

  if (!prev || prev.id !== hint.id) {
    throw new Failure(`Venue history tip does not match ${hint.id} for ${hint.venue}.`)
  }
  return prev
}

async function getVerifiedNodeVenue(
  origin: string,
  venueId: string,
  env: Env,
  logCache: KeyLogCache,
): Promise<VerifiedNodeVenue | null> {
  if (!VENUE_ID_RE.test(venueId)) {
    throw wrongUse(`Invalid venue ID: ${venueId}`)
  }
  const res = await fetchNodeJson(origin, `/api/v1/venues/${encodeURIComponent(venueId)}`, env, {
    maxBytes: MAX_SINGLE_BYTES,
    allow404: true,
  })
  if (res.status === 404 || !res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
    return null
  }
  const obj = res.data as Record<string, unknown>
  if (
    typeof obj.id !== 'string' ||
    !STMT_ID_RE.test(obj.id) ||
    typeof obj.historyCount !== 'number' ||
    !Number.isSafeInteger(obj.historyCount) ||
    obj.historyCount < 1
  ) {
    throw new Failure(`The node returned a malformed venue tip for ${venueId}.`)
  }
  return verifyVenueByHint(origin, { id: obj.id, venue: venueId, historyCount: obj.historyCount }, env, logCache)
}

async function listVerifiedNodeVenues(origin: string, env: Env, logCache: KeyLogCache): Promise<VerifiedNodeVenue[]> {
  let listed
  try {
    listed = await readVenueList(async (path) => {
      const res = await fetchNodeJson(origin, path, env, { maxBytes: MAX_SINGLE_BYTES, allow404: true })
      if (res.status === 404) return { venues: [], nextCursor: null }
      return res.data
    })
  } catch (error) {
    throw new Failure(`Could not read venue directory from ${origin}: ${reason(error)}`)
  }
  // P1-6: Hard client fan-out cap at VENUE_LIST_LIMIT (12)
  const boundedHints = listed.hints.slice(0, VENUE_LIST_LIMIT)
  const details: VerifiedNodeVenue[] = []
  for (const hint of boundedHints) {
    details.push(await verifyVenueByHint(origin, hint, env, logCache))
  }
  return details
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

/** Searches both `/api/v1/packages` and active `/api/v1/venues` on a node with full signature verification. */
export async function searchNodePackages(
  origin: string,
  query: string,
  env: Env,
  kind?: PackageKind,
): Promise<PackageSearchHit[]> {
  const needle = query.trim().toLowerCase()
  const logCache: KeyLogCache = new Map()
  const [packages, venues] = await Promise.all([
    listNodePackages(origin, env, { q: query.trim() || undefined, kind, limit: 50 }, logCache),
    listVerifiedNodeVenues(origin, env, logCache),
  ])

  const hits: PackageSearchHit[] = []
  const seenReleases = new Set<string>()

  for (const pkg of packages) {
    const m = pkg.record.manifest
    seenReleases.add(pkg.id)
    hits.push({
      source: 'package',
      ref: pkg.package,
      packageId: pkg.package,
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

/**
 * Resolves a package ref (`pkg1:...`, `keylog1:.../<slug>`, or `@channel/<slug>`) on a node into a
 * cryptographically verified LockEntry.
 *
 * For `@<channel>/<slug>`, the channel MUST already be declared in `lock.channels` OR passed explicitly
 * via `options.venueId` (`--venue <venue1:...>`). Never silently binds a channel alias to an arbitrary venue!
 */
export async function resolvePackageRefOnNode(
  origin: string,
  ref: string,
  env: Env,
  options: { readonly lock?: Lockfile; readonly venueId?: string; readonly logCache?: KeyLogCache } = {},
): Promise<ResolvedPackagePin> {
  const logCache = options.logCache ?? new Map<string, LogState>()
  const parsed = parsePackageRef(ref)

  if (parsed.kind === 'digest') {
    const pkg = await getNodePackage(origin, parsed.id, env, logCache)
    if (!pkg) throw new Failure(`Package ${ref} was not found on ${origin}.`)
    return { entry: lockEntryFromVerifiedPackage(ref, pkg) }
  }

  if (parsed.kind === 'canonical') {
    const candidates = await listNodePackages(
      origin,
      env,
      { author: parsed.author, q: parsed.slug, limit: 100 },
      logCache,
    )
    const match = candidates.find(
      (pkg) => pkg.record.author === parsed.author && pkg.record.manifest.name === parsed.slug,
    )
    if (!match) {
      throw new Failure(`Package ${ref} was not found on ${origin}.`)
    }
    // Verify full genesis-to-tip chain for the matched package before pinning!
    const verified =
      match.record.sequence === 0
        ? match
        : await verifyPackageHistoryChain(origin, match.package, match.id, match.historyCount, env, logCache)
    return { entry: lockEntryFromVerifiedPackage(ref, verified) }
  }

  // Channel alias: `@<channel>/<slug>` — MUST be explicitly bound via lock.channels or --venue!
  const declaredChannel =
    options.lock?.channels && Object.hasOwn(options.lock.channels, parsed.channel)
      ? options.lock.channels[parsed.channel]
      : undefined

  let targetVenueId: string
  if (declaredChannel) {
    if (options.venueId !== undefined && options.venueId !== declaredChannel.venue) {
      throw new Failure(
        `Channel @${parsed.channel} is already bound to ${declaredChannel.venue} in xpscapes.lock.json (refusing --venue ${options.venueId}).`,
      )
    }
    targetVenueId = declaredChannel.venue
  } else if (options.venueId !== undefined) {
    if (!VENUE_ID_RE.test(options.venueId)) {
      throw wrongUse(`Invalid --venue ID "${options.venueId}". Expected venue1:<64 hex>.`)
    }
    targetVenueId = options.venueId
  } else {
    throw new Failure(
      `Channel alias @${parsed.channel} is not bound in xpscapes.lock.json. Pass --venue venue1:<64-hex> to explicitly bind @${parsed.channel}, or use a canonical keylog1:<hex>/<slug> or pkg1:<hex> reference.`,
    )
  }

  const venueDetail = await getVerifiedNodeVenue(origin, targetVenueId, env, logCache)
  if (!venueDetail) {
    throw new Failure(`Channel @${parsed.channel} venue (${targetVenueId}) was not found on ${origin}.`)
  }

  const venueItem = venueDetail.record.items.find((item) => item.slug === parsed.slug)
  if (!venueItem) {
    throw new Failure(`Slug "${parsed.slug}" was not found in channel @${parsed.channel} (${targetVenueId}).`)
  }

  // Require EXACT pinned release match (`matchingPkg.id === venueItem.release`) — never fall back to unpinned name/author!
  const authorPkgs = await listNodePackages(
    origin,
    env,
    { author: venueItem.author, q: parsed.slug, limit: 100 },
    logCache,
  )
  const exactMatch = authorPkgs.find(
    (p) => p.id === venueItem.release && p.record.author === venueItem.author && p.record.manifest.name === parsed.slug,
  )
  if (!exactMatch) {
    throw new Failure(
      `Channel @${parsed.channel} pins "${parsed.slug}" to release ${venueItem.release}, but that exact signed package release was not found on ${origin}.`,
    )
  }

  const verifiedPkg =
    exactMatch.record.sequence === 0
      ? exactMatch
      : await verifyPackageHistoryChain(
          origin,
          exactMatch.package,
          exactMatch.id,
          exactMatch.historyCount,
          env,
          logCache,
        )

  const entry = lockEntryFromVerifiedPackage(ref, verifiedPkg, {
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
  const existing = await fetchNodeJson(origin, `/api/v1/identities/${encodeURIComponent(person)}`, env, {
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
  await fetchNodeJson(origin, '/api/v1/identities', env, {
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
  const res = await fetchNodeJson(origin, '/api/v1/packages', env, {
    method: 'POST',
    body: statement,
    maxBytes: MAX_SINGLE_BYTES,
  })
  return verifyNodePackageView(origin, res.data, env, new Map())
}
