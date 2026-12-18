import { nodeOrigin } from './address.ts'
export { isSelection, matchesSelection, type Selection as CatalogSelection } from './selection.ts'

export type Release = {
  gitBranch: string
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
  latest?: Release & { expressionCount?: number }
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
    if (typeof repo.owner !== 'string' || !/^keylog1:[0-9a-f]{64}$/.test(repo.owner)) malformed()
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
      owner: repo.owner,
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
      gitBranch: target.branch,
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
  // Only an exact release in this repository can be its advertised latest issue.
  // Ignore duplicate titles, owners and URLs in the summary. No value here proves authorship.
  for (const raw of data.repos) {
    const row = fields(raw)
    const repo = repos.get(label(row.name))!
    if (!repo.latestReleaseId && !repo.latestManifest && row.latest == null) continue
    const latest = repo.releases.find((r) => r.id === repo.latestReleaseId && r.manifest === repo.latestManifest)
    if (!latest) return malformed()
    const summary = row.latest == null ? undefined : fields(row.latest)
    if (
      summary &&
      (summary.id !== latest.id || summary.manifest !== latest.manifest || summary.sequence !== latest.sequence)
    )
      return malformed()
    repo.latest = {
      ...latest,
      expressionCount: summary?.expressionCount === undefined ? undefined : count(summary.expressionCount),
    }
  }
  return {
    origin,
    identities: count(data.identities),
    expressions: count(data.expressions),
    repos: [...repos.values()],
  }
}

// Expression listings use the same limits and text rules as the catalog.
export { fields as catalogFields, label as catalogLabel, count as catalogCount }
