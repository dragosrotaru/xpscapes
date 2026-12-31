import type { Catalog, Release } from '../_services/catalog.ts'
import type { Venue, VenueItem } from '../_services/venues.ts'

export type TrustSource = 'node-preview' | 'user-trust'

export function isSystemRepo(repo: Catalog['repos'][number]): boolean {
  return (
    repo.name === 'registry-xpscapes' ||
    repo.name === 'software-xpscapes-cli' ||
    repo.branches.some((b) => b.project.startsWith('registry:') || b.project.startsWith('software:')) ||
    repo.releases.some((r) => r.project.startsWith('registry:') || r.project.startsWith('software:'))
  )
}

export function shortCuratorId(curator: string): string {
  if (curator.startsWith('keylog1:') && curator.length > 20) {
    return `${curator.slice(0, 16)}…${curator.slice(-4)}`
  }
  if (curator.length > 22) {
    return `${curator.slice(0, 14)}…${curator.slice(-4)}`
  }
  return curator
}

const expiryFormatter = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  timeZone: 'UTC',
})

export function formatVenueExpiry(iso: string): string {
  const timestamp = Date.parse(iso)
  if (!Number.isFinite(timestamp)) return iso
  return expiryFormatter.format(new Date(timestamp))
}

export interface MatchedVenueRelease {
  readonly release: Release
  readonly isSystem: boolean
}

/**
 * Match a curated venue item to a release in the connected node's catalog.
 * Strictly requires BOTH release ID and SHA-256 manifest digest to match so a curator's
 * recommendation can never bind to a different package or release.
 */
export function matchVenueRelease(catalog: Catalog, item: VenueItem): MatchedVenueRelease | undefined {
  const entries = catalog.repos.flatMap((repo) => {
    const isSystem = isSystemRepo(repo)
    return repo.releases.map((release) => ({ release, isSystem }))
  })

  return (
    entries.find(
      ({ release }) =>
        release.id === item.release &&
        release.manifest === item.manifest &&
        release.project === item.project &&
        release.branch === item.branch,
    ) ?? entries.find(({ release }) => release.id === item.release && release.manifest === item.manifest)
  )
}

export interface VerifiedSignerSummary {
  readonly verifiedOwners: readonly string[]
  readonly primaryOwner?: string
  readonly matchesRepoOwner: boolean
}

/**
 * Derive verified signer attribution directly from the verified approval policy path.
 * Never attributes a signature to `repoOwner` unless `repoOwner` is in the verified policy owners.
 */
export function summarizeVerifiedSigners(
  ownersPath: readonly { readonly policy: { readonly owners: readonly string[] } }[] | undefined,
  repoOwner: string,
): VerifiedSignerSummary {
  const verifiedOwners = ownersPath?.at(-1)?.policy.owners ?? []
  const matchesRepoOwner = verifiedOwners.includes(repoOwner)
  const primaryOwner = matchesRepoOwner ? repoOwner : verifiedOwners[0]
  return { verifiedOwners, primaryOwner, matchesRepoOwner }
}

export function mergeVenues(existing: readonly Venue[], incoming: readonly Venue[]): Venue[] {
  const merged = [...existing]
  const indexById = new Map(merged.map((venue, index) => [venue.id, index]))
  for (const venue of incoming) {
    const existingIndex = indexById.get(venue.id)
    if (existingIndex === undefined) {
      indexById.set(venue.id, merged.length)
      merged.push(venue)
    } else {
      merged[existingIndex] = venue
    }
  }
  return merged
}
