import { nodeOrigin } from '../../../../../../packages/protocol/src/modules/node/_domain/address.ts'
import { readBoundedJson } from '../../../../../../packages/protocol/src/modules/node/_services/public-api.ts'
import { nodeApi } from '../../explore/_services/node-api.ts'
import { readVenues, type Venue } from '../../explore/_services/venues.ts'
import {
  mergeLibraryPackages,
  sanitizeNodePackageRecord,
  venueItemsToLibraryPackages,
  type LibraryPackageItem,
} from '../_domain/library.ts'

const MAX_PACKAGES_JSON_BYTES = 2 * 1024 * 1024

export type LibraryChannelResult = {
  readonly origin: string
  readonly venues: readonly Venue[]
  readonly packages: readonly LibraryPackageItem[]
  readonly packagesEndpointAvailable: boolean
}

async function fetchNodePackagesSoft(
  origin: string,
  signal: AbortSignal,
): Promise<{ readonly items: LibraryPackageItem[]; readonly available: boolean }> {
  try {
    const response = await fetch(`${origin}/api/v1/packages`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    })
    if (response.status === 404 || response.status === 501) {
      void response.body?.cancel().catch(() => {})
      return { items: [], available: false }
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      return { items: [], available: false }
    }
    const json = await readBoundedJson(response, MAX_PACKAGES_JSON_BYTES)
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
      return { items: [], available: true }
    }
    const rawList = Array.isArray((json as Record<string, unknown>).packages)
      ? ((json as Record<string, unknown>).packages as unknown[])
      : Array.isArray((json as Record<string, unknown>).items)
        ? ((json as Record<string, unknown>).items as unknown[])
        : []
    const items = rawList
      .map((entry) => sanitizeNodePackageRecord(entry))
      .filter((item): item is LibraryPackageItem => item !== null)
    return { items, available: true }
  } catch (cause) {
    if (signal.aborted || (cause instanceof Error && (cause.name === 'AbortError' || cause.name === 'TimeoutError'))) {
      throw cause
    }
    return { items: [], available: false }
  }
}

async function fetchVenuesSoft(origin: string, signal: AbortSignal): Promise<Venue[]> {
  try {
    const res = await readVenues(nodeApi(origin, signal, 'venues').read, Date.now())
    return res.venues
  } catch (cause) {
    if (signal.aborted || (cause instanceof Error && (cause.name === 'AbortError' || cause.name === 'TimeoutError'))) {
      throw cause
    }
    return []
  }
}

/**
 * Loads Library artifacts strictly from a validated Venue channel node (`nodeOrigin`).
 * Combines signed Curated Venue multi-artifact items with optional `/api/v1/packages` manifests
 * (gracefully handling 404 on nodes that have not yet deployed `/api/v1/packages`).
 */
export async function readLibraryChannel(address: string, signal: AbortSignal): Promise<LibraryChannelResult> {
  const origin = nodeOrigin(address)
  const [venues, nodeRes] = await Promise.all([fetchVenuesSoft(origin, signal), fetchNodePackagesSoft(origin, signal)])
  const venuePackages = venueItemsToLibraryPackages(venues)
  const packages = mergeLibraryPackages(venuePackages, nodeRes.items)
  return {
    origin,
    venues,
    packages,
    packagesEndpointAvailable: nodeRes.available,
  }
}
