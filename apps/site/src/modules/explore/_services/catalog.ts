import { NAME } from '../../../../../../packages/scape-core/src/modules/scape/_domain/media.ts'

// Keep the node as a single origin. Never follow a catalog to another host.
export function nodeOrigin(address: string) {
  const raw = address.trim()
  const invalid = new Error('Enter an HTTPS node address without a path. Local nodes can use HTTP.')
  if (!/^https?:\/\/[^/?#@\\\s%]+\/?$/i.test(raw)) throw invalid
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw invalid
  }
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw invalid
  return url.origin
}

export type Release = {
  title?: string
  publishedAt?: string
  policy?: string
  project: string
  branch: string
  sequence: number
  id: string
  manifest: string
  commit?: string
  packageUrl: string
  proofUrl: string
  previewUrl?: string
}

type Branch = {
  branch: string
  project: string
  releaseBranch: string
  policyId: string
  isPrimary: boolean
  releases: Release[]
}
type Repo = {
  branches: Branch[]
  name: string
  title?: string
  branch: string
  head?: string
  gitUrl: string
  mirrorUrl: string
  owner: string
  updatedAt?: string
  latestReleaseId?: string
  latestManifest?: string
  releases: Release[]
}
export type Catalog = { origin: string; identities: number; expressions: number; repos: Repo[] }

function malformed(): never {
  throw Error('This node returned an invalid XP SCAPES catalog.')
}

function fields(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) malformed()
  return value as Record<string, unknown>
}

function label(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 512 || /[\p{Cc}\p{Bidi_Control}]/u.test(value))
    malformed()
  return value
}

function optional(value: unknown) {
  return value == null || value === '' ? undefined : label(value)
}
function identifier(value: unknown) {
  return optional(value && typeof value === 'object' ? fields(value).id : value)
}
function count(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) malformed()
  return value
}

function endpoint(value: unknown, origin: string, path: string) {
  if (value !== path && value !== origin + path) malformed()
  return origin + path
}

const keyOf = (repo: string, project: string, branch: string) => JSON.stringify([repo, project, branch])

export function parseCatalog(address: string, input: unknown): Catalog {
  const origin = nodeOrigin(address)
  const data = fields(input)
  if (data.protocol !== 'xpscapes-node@1') malformed()
  if (!Array.isArray(data.repos) || !Array.isArray(data.releases) || data.repos.length + data.releases.length > 4096)
    malformed()
  const repos = new Map<string, Repo>()
  // A Git ref can differ from the branch ID in a signed release.
  const targets = new Map<string, Branch>()
  for (const repository of data.repos) {
    const repo = fields(repository)
    const name = label(repo.name)
    if (!/^[a-z0-9][a-z0-9._-]*\.git$/.test(name) || repos.has(name)) malformed()
    if (!Array.isArray(repo.branches) || !repo.branches.length || targets.size + repo.branches.length > 4096)
      malformed()
    const refs = new Set<string>()
    const branches = repo.branches.map((entry): Branch => {
      const row = fields(entry)
      const branch = label(row.branch)
      const project = label(row.project)
      const releaseBranch = label(row.releaseBranch)
      const key = keyOf(name, project, releaseBranch)
      if (refs.has(branch) || targets.has(key) || typeof row.isPrimary !== 'boolean') malformed()
      const result: Branch = {
        branch,
        project,
        releaseBranch,
        policyId: label(row.policyId),
        isPrimary: row.isPrimary,
        releases: [],
      }
      refs.add(branch)
      targets.set(key, result)
      return result
    })
    const [primary, extra] = branches.filter((b) => b.isPrimary)
    if (
      !primary ||
      extra ||
      primary.branch !== repo.branch ||
      primary.project !== repo.project ||
      primary.releaseBranch !== repo.releaseBranch ||
      primary.policyId !== repo.policyId
    )
      malformed()
    repos.set(name, {
      branches,
      name,
      title: optional(repo.title),
      owner: label(repo.owner),
      branch: label(repo.branch),
      head: identifier(repo.head),
      latestReleaseId: optional(repo.latestReleaseId),
      latestManifest: optional(repo.latestManifest),
      updatedAt: optional(repo.updatedAt),
      gitUrl: endpoint(repo.gitUrl, origin, '/git/' + name),
      mirrorUrl: endpoint(repo.mirrorUrl, origin, '/mirrors/' + name),
      releases: [],
    })
  }
  const seen = new Set<string>()
  for (const row of data.releases) {
    const item = fields(row)
    const name = label(item.repo)
    const repo = repos.get(name)
    const manifest = label(item.manifest)
    const id = label(item.id)
    const key = name + '/' + id
    if (!repo || !/^sha256:[0-9a-f]{64}$/.test(manifest) || !/^stmt1:[0-9a-f]{64}$/.test(id) || seen.has(key))
      malformed()
    seen.add(key)
    const base = '/api/v1/repos/' + name
    const preview = base + '/trust/' + id.slice(6) + '.trust.json'
    const project = label(item.project)
    const branch = label(item.branch)
    const target = targets.get(keyOf(name, project, branch))
    if (!target) malformed()
    const release: Release = {
      project,
      branch,
      sequence: count(item.sequence),
      id,
      manifest,
      commit: identifier(item.commit),
      title: optional(item.title),
      publishedAt: optional(item.publishedAt),
      policy: identifier(item.policy),
      previewUrl: item.trustUrl === preview || item.trustUrl === origin + preview ? origin + preview : undefined,
      packageUrl: endpoint(item.packageUrl, origin, base + '/packages/' + manifest.slice(7) + '.scape'),
      proofUrl: endpoint(item.proofUrl, origin, base + '/proofs/' + id.slice(6) + '.proof.json'),
    }
    target.releases.push(release)
    repo.releases.push(release)
  }
  return {
    origin,
    identities: count(data.identities),
    expressions: count(data.expressions),
    repos: [...repos.values()],
  }
}

// Cap the decoded body even when Content-Length is missing or reflects compressed bytes.
async function download(url: string, limitMiB: number, signal: AbortSignal) {
  const response = await fetch(url, {
    signal,
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    redirect: 'error',
    cache: 'no-store',
  })
  if (!response.ok || !response.body) throw Error('The node returned HTTP ' + response.status + '.')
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

export async function readCatalog(address: string, signal: AbortSignal) {
  const origin = nodeOrigin(address)
  const file = await download(origin + '/api/v1/catalog', 2, signal)
  try {
    return parseCatalog(origin, JSON.parse(await file.text()))
  } catch {
    return malformed()
  }
}

export async function readRelease(release: Release, signal: AbortSignal) {
  const proof = await download(release.proofUrl, 2, signal)
  const file = await download(release.packageUrl, 256, signal)
  return { file, proof }
}

export type ListedPart = { id: string; entry: string; language: number }
export type Match = ListedPart & { repo: string; release: Release }

const CLOSURE_ID = /^closure[12]:[0-9a-f]{64}$/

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
    if (!CLOSURE_ID.test(id) || seen.has(id) || !(language === 1 || language === 2)) return invalidList()
    seen.add(id)
    // The legacy fields name the first release. A newer node can repeat it in sources.
    const extra = row.sources === undefined ? [] : row.sources
    if (!Array.isArray(extra)) return invalidList()
    sourcesRead += extra.length
    if (sourcesRead > 8192) return invalidList()
    const listed = new Set<string>()
    for (const candidate of [row, ...extra]) {
      const source = fields(candidate)
      const entry = label(source.entry)
      const repo = label(source.repo)
      const releaseId = label(source.release)
      if (!NAME.test(entry)) return invalidList()
      // Only the catalog can supply a download address, even for a second publisher.
      const release = releases.get(repo + '.git/' + releaseId) ?? releases.get(repo + '/' + releaseId)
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
  // Older nodes respond with the whole list and no cursor. Bound both the number and size of requests.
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
    if (!Array.isArray(expressions)) return invalidList()
    if (entries.length + expressions.length > 8192)
      throw Error('This node lists over 8,192 expressions. Inspect a release instead.')
    entries.push(...expressions)
    if (next === null || next === undefined) return parseExpressions(catalog, { expressions: entries })
    // The cursor is an ID and cannot choose an address or add query parameters.
    if (
      typeof next !== 'string' ||
      !CLOSURE_ID.test(next) ||
      next <= cursor ||
      !expressions.length ||
      expressions.length > 200 ||
      fields(expressions.at(-1)).id !== next
    )
      return invalidList()
    cursor = next
  }
  throw Error('The node sent too many pages. Inspect a release instead.')
}
