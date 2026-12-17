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

type Repo = {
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

export function parseCatalog(address: string, input: unknown): Catalog {
  const origin = nodeOrigin(address)
  const data = fields(input)
  if (data.protocol !== 'xpscapes-node@1') malformed()
  if (!Array.isArray(data.repos) || !Array.isArray(data.releases) || data.repos.length + data.releases.length > 4096)
    malformed()
  const repos = new Map<string, Repo>()
  for (const row of data.repos) {
    const repo = fields(row)
    const name = label(repo.name)
    if (!/^[a-z0-9][a-z0-9._-]*\.git$/.test(name) || repos.has(name)) malformed()
    repos.set(name, {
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
    repo.releases.push({
      project: label(item.project),
      branch: label(item.branch),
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
    })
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
