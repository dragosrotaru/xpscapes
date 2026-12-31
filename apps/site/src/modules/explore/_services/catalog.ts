import { NAME } from '../../../../../../packages/scape-core/src/modules/scape/_domain/media.ts'
import { LANGUAGE } from '../../../../../../packages/scape-core/src/modules/lisp/_domain/parse.ts'
import { CLOSURE_ID } from '../../../../../../packages/scape-core/src/modules/package/_domain/closure.ts'
import { nodeOrigin } from '../../../../../../packages/protocol/src/modules/node/_domain/address.ts'
import {
  type Catalog,
  type Release as CatalogRelease,
  catalogFields as fields,
  catalogLabel as label,
  catalogCount as count,
} from '../../../../../../packages/protocol/src/modules/node/_domain/catalog.ts'
import { readNodeCatalog } from '../../../../../../packages/protocol/src/modules/node/_services/public-api.ts'
export { parseCatalog, type Catalog } from '../../../../../../packages/protocol/src/modules/node/_domain/catalog.ts'
import type { BranchListing } from '../../../../../../packages/protocol/src/modules/node/_domain/ownership.ts'

export type ReportSource = { origin: string; repo: string; target: BranchListing }
export type Release = CatalogRelease & { reportSource?: ReportSource }

// The release may come from a search or expression listing. Take the route only from its exact catalog entry.
export function withReportSource(catalog: Catalog, release: Release): Release {
  for (const repo of catalog.repos) {
    const entry = repo.releases.find((item) => item.proofUrl === release.proofUrl)
    if (!entry) continue
    if (
      entry.id !== release.id ||
      entry.project !== release.project ||
      entry.branch !== release.branch ||
      entry.sequence !== release.sequence ||
      entry.manifest !== release.manifest ||
      entry.gitBranch !== release.gitBranch
    )
      break
    const row = repo.branches.find((item) => item.branch === entry.gitBranch)
    if (!row) break
    const { branch, project, releaseBranch, policyId, isPrimary } = row
    return {
      ...entry,
      reportSource: {
        origin: catalog.origin,
        repo: repo.name,
        target: { branch, project, releaseBranch, policyId, isPrimary },
      },
    }
  }
  throw Error('This release is missing from the current catalog.')
}

// Cap the decoded body even when Content-Length is missing or reflects compressed bytes.
async function download(url: string, limitMiB: number, signal: AbortSignal, request: typeof fetch = fetch) {
  const response = await request(url, {
    signal,
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    redirect: 'error',
    cache: 'no-store',
  })
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {})
    throw Error('The node returned HTTP ' + response.status + '.')
  }
  const limit = limitMiB * 1024 * 1024
  const reader = response.body.getReader()
  const parts: BlobPart[] = []
  let total = 0
  const tooLarge = () => {
    void reader.cancel().catch(() => {})
    throw Error('This response is too large. The limit is ' + limitMiB + ' MiB.')
  }
  if (Number(response.headers.get('Content-Length')) > limit) tooLarge()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) tooLarge()
    parts.push(value)
  }
  if (!total) throw Error('The node returned an empty file.')
  return new File(parts, url.slice(url.lastIndexOf('/') + 1))
}

export async function readCatalog(address: string, signal: AbortSignal, request: typeof fetch = fetch) {
  return readNodeCatalog(address, signal, request)
}

export async function readRelease(release: Release, signal: AbortSignal, request: typeof fetch = fetch) {
  const proof = await download(release.proofUrl, 2, signal, request)
  const file = await download(release.packageUrl, 256, signal, request)
  return { file, proof }
}

/**
 * Fetch the node's advertised preview trust file (`trustUrl`) for automatic background signature verification.
 * Returns `undefined` ONLY when the release advertises no `previewUrl`. When `previewUrl` IS advertised,
 * any HTTP error, empty body, size violation, or network failure propagates so callers fail closed instead of
 * silently downgrading to manifest-only verification.
 */
export async function readReleaseTrustPreview(
  release: Release,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<File | undefined> {
  if (!release.previewUrl) return undefined
  return download(release.previewUrl, 2, signal, request)
}

export type ListedPart = { id: string; entry: string; language: number }
export type Match = ListedPart & { repo: string; release: Release }

function invalidList(): never {
  throw Error('The node returned an invalid expression list.')
}
export function parseExpressions(catalog: Catalog, input: unknown) {
  const rows = fields(input).expressions
  if (!Array.isArray(rows) || rows.length > 8192) return invalidList()
  const releases = new Map<string, Release>()
  for (const repo of catalog.repos)
    for (const release of repo.releases) releases.set(repo.name + '/' + release.id, release)
  const seen = new Set<string>()
  const matches: Match[] = []
  let omitted = 0
  let sourcesRead = 0
  for (const item of rows) {
    const row = fields(item)
    const id = label(row.id)
    const language = count(row.language)
    if (!CLOSURE_ID.test(id) || seen.has(id) || language !== LANGUAGE) return invalidList()
    seen.add(id)
    const sources = row.sources
    if (!Array.isArray(sources) || !sources.length) return invalidList()
    sourcesRead += sources.length
    if (sourcesRead > 8192) return invalidList()
    const listed = new Set<string>()
    for (const candidate of sources) {
      const source = fields(candidate)
      const entry = label(source.entry)
      const repo = label(source.repo)
      const releaseId = label(source.release)
      if (!NAME.test(entry)) return invalidList()
      // Only the catalog can supply a download address, even for a second publisher.
      const release = releases.get(repo + '.git/' + releaseId)
      if (
        !release ||
        source.manifest !== release.manifest ||
        source.sequence !== release.sequence ||
        source.project !== release.project ||
        source.branch !== release.branch
      ) {
        omitted++
        continue
      }
      const key = release.proofUrl + '/' + entry
      if (listed.has(key)) continue
      listed.add(key)
      matches.push({ id, entry, repo, language, release })
    }
  }
  return { matches: matches.toSorted((a, b) => a.entry.localeCompare(b.entry)), omitted }
}

export async function readExpressions(catalog: Catalog, signal: AbortSignal) {
  const base = nodeOrigin(catalog.origin) + '/api/v1/expressions?summary=1&limit=200'
  let cursor = '',
    bytes = 0
  const entries: unknown[] = []
  // At 200 records per page, 41 pages cover the 8,192 record limit.
  for (let page = 0; page < 41; page++) {
    const file = await download(base + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''), 2, signal)
    bytes += file.size
    if (bytes > 8 * 1024 * 1024) throw Error('The expression list is larger than 8 MiB. Inspect a release instead.')
    let body
    try {
      body = fields(JSON.parse(await file.text()))
    } catch {
      return invalidList()
    }
    const { expressions, nextCursor: next } = body
    if (!Array.isArray(expressions) || expressions.length > 200) return invalidList()
    if (entries.length + expressions.length > 8192)
      throw Error('This node lists over 8,192 expressions. Inspect a release instead.')
    // A node lists IDs in increasing order, including across page boundaries.
    let last = cursor
    for (const entry of expressions) {
      const id = fields(entry).id
      if (typeof id !== 'string' || !CLOSURE_ID.test(id) || id <= last) return invalidList()
      last = id
    }
    entries.push(...expressions)
    if (next === null) return parseExpressions(catalog, { expressions: entries })
    // Only the last checked ID can select the next page.
    if (!expressions.length || next !== last) return invalidList()
    cursor = next
  }
  throw Error('The node sent too many pages. Inspect a release instead.')
}
