import { nodeOrigin } from '../../../../../../packages/protocol/src/modules/node/_domain/address.ts'
import { OFFICIAL_NODES, findOfficialNode } from './official-nodes.ts'
import { isSystemRepo } from './venues-view.ts'
import type { Catalog, Release } from '../_services/catalog.ts'

export function safeDecodeSlug(raw: string): string {
  const trimmed = raw.trim()
  try {
    return decodeURIComponent(trimmed).trim()
  } catch {
    return trimmed
  }
}

export function repoSlug(repo: { readonly name: string }): string {
  return repo.name.replace(/\.git$/i, '')
}

export function slugifyLabel(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, '').toLowerCase()
}

export function isDefaultOfficialOrigin(origin?: string | null): boolean {
  if (!origin) return true
  const primary = OFFICIAL_NODES[0]?.origin
  return !!primary && normalizeOrigin(origin) === normalizeOrigin(primary)
}

export type SanitizedNodeOrigin =
  | { readonly status: 'default' }
  | { readonly status: 'valid'; readonly origin: string; readonly isOfficial: boolean }
  | { readonly status: 'invalid'; readonly message: string }

/**
 * Strictly validate and canonicalize an untrusted `?node=` query parameter via the protocol's `nodeOrigin()`.
 * Rejects `javascript:`, paths, credentials, non-HTTPS remote hosts, and malformed strings.
 */
export function sanitizeNodeOrigin(raw?: string | null): SanitizedNodeOrigin {
  const trimmed = raw?.trim()
  if (!trimmed) return { status: 'default' }
  try {
    const origin = nodeOrigin(trimmed)
    return { status: 'valid', origin, isOfficial: !!findOfficialNode(origin) }
  } catch (cause) {
    return {
      status: 'invalid',
      message: cause instanceof Error ? cause.message : 'The node address is not valid.',
    }
  }
}

/**
 * Returns the canonical external node origin if explicit 1-click visitor consent is required
 * before firing cross-origin requests; returns `undefined` for official seed nodes or invalid origins.
 */
export function externalNodeConsentTarget(raw?: string | null): string | undefined {
  const parsed = sanitizeNodeOrigin(raw)
  return parsed.status === 'valid' && !parsed.isOfficial ? parsed.origin : undefined
}

export function resolveNodeCandidates(requestedNode?: string | null): readonly string[] {
  const parsed = sanitizeNodeOrigin(requestedNode)
  if (parsed.status === 'valid') return [parsed.origin]
  if (parsed.status === 'invalid') return []
  return OFFICIAL_NODES.map((node) => node.origin)
}

export interface ScapeHrefOptions {
  readonly slug: string
  readonly origin?: string | null
  readonly mode?: 'play' | 'inspect'
  readonly releaseId?: string | null
}

export function scapeHref({ slug, origin, mode = 'play', releaseId }: ScapeHrefOptions): string {
  const cleanSlug = safeDecodeSlug(slug)
  const base = `/s/${encodeURIComponent(cleanSlug)}${mode === 'inspect' ? '/inspect' : ''}`
  const params = new URLSearchParams()
  const sanitized = sanitizeNodeOrigin(origin)
  if (sanitized.status === 'valid' && !isDefaultOfficialOrigin(sanitized.origin)) {
    params.set('node', sanitized.origin)
  }
  if (releaseId) {
    params.set('release', releaseId)
  }
  const query = params.toString()
  return query ? `${base}?${query}` : base
}

export interface ResolvedCatalogScape {
  readonly repo: Catalog['repos'][number]
  readonly release: Release
  readonly slug: string
  readonly isSystem: boolean
}

function selectRepoRelease(repo: Catalog['repos'][number], releaseId?: string | null): Release | undefined {
  if (releaseId) {
    const exact = repo.releases.find((r) => r.id === releaseId)
    if (exact) return exact
  }
  if (repo.latest) return repo.latest
  if (repo.latestReleaseId) {
    const latest = repo.releases.find((r) => r.id === repo.latestReleaseId)
    if (latest) return latest
  }
  return repo.releases.reduce<Release | undefined>(
    (best, current) => (!best || current.sequence >= best.sequence ? current : best),
    undefined,
  )
}

export function findCatalogScape(
  catalog: Catalog,
  rawSlug: string,
  releaseId?: string | null,
): ResolvedCatalogScape | undefined {
  const decoded = safeDecodeSlug(rawSlug)
  if (!decoded) return undefined
  const needle = decoded.toLowerCase()
  const slugNeedle = slugifyLabel(decoded)

  for (const repo of catalog.repos) {
    if (repoSlug(repo).toLowerCase() === needle || repo.name.toLowerCase() === needle) {
      const release = selectRepoRelease(repo, releaseId)
      if (!release) return undefined
      return { repo, release, slug: repoSlug(repo), isSystem: isSystemRepo(repo) }
    }
  }

  for (const repo of catalog.repos) {
    const matchesTitle = repo.title ? slugifyLabel(repo.title) === slugNeedle : false
    const matchesBranchProject = repo.branches.some((branch) => slugifyLabel(branch.project) === slugNeedle)
    if (matchesTitle || matchesBranchProject) {
      const release = selectRepoRelease(repo, releaseId)
      if (!release) return undefined
      return { repo, release, slug: repoSlug(repo), isSystem: isSystemRepo(repo) }
    }
  }

  for (const repo of catalog.repos) {
    const matchedRelease = repo.releases.find((r) => r.id.toLowerCase() === needle)
    if (matchedRelease) {
      return { repo, release: matchedRelease, slug: repoSlug(repo), isSystem: isSystemRepo(repo) }
    }
  }

  return undefined
}

export function findRepoSlugForRelease(catalog: Catalog, release: Release): string | undefined {
  const repo = catalog.repos.find((entry) =>
    entry.releases.some((r) => r.id === release.id && r.manifest === release.manifest),
  )
  return repo ? repoSlug(repo) : undefined
}
