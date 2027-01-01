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

type NodePackagesFetchResult = {
  readonly items: LibraryPackageItem[]
  readonly available: boolean
  readonly reachable: boolean
  readonly error?: string
}

type VenuesFetchResult = {
  readonly venues: Venue[]
  readonly reachable: boolean
  readonly error?: string
}

function isAbortError(cause: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (cause instanceof Error && (cause.name === 'AbortError' || cause.name === 'TimeoutError'))
}

async function fetchNodePackagesSoft(origin: string, signal: AbortSignal): Promise<NodePackagesFetchResult> {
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
      return { items: [], available: false, reachable: false }
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      return {
        items: [],
        available: false,
        reachable: false,
        error: `Channel node returned HTTP ${response.status}.`,
      }
    }
    const json = await readBoundedJson(response, MAX_PACKAGES_JSON_BYTES)
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
      return { items: [], available: true, reachable: true }
    }
    const rawList = Array.isArray((json as Record<string, unknown>).packages)
      ? ((json as Record<string, unknown>).packages as unknown[])
      : Array.isArray((json as Record<string, unknown>).items)
        ? ((json as Record<string, unknown>).items as unknown[])
        : []
    const items = rawList
      .map((entry) => sanitizeNodePackageRecord(entry))
      .filter((item): item is LibraryPackageItem => item !== null)
    return { items, available: true, reachable: true }
  } catch (cause) {
    if (isAbortError(cause, signal)) throw cause
    return {
      items: [],
      available: false,
      reachable: false,
      error: cause instanceof Error ? cause.message : 'Could not reach channel node.',
    }
  }
}

async function fetchVenuesSoft(origin: string, signal: AbortSignal): Promise<VenuesFetchResult> {
  try {
    const res = await readVenues(nodeApi(origin, signal, 'venues').read, Date.now())
    return { venues: res.venues, reachable: true }
  } catch (cause) {
    if (isAbortError(cause, signal)) throw cause
    return {
      venues: [],
      reachable: false,
      error: cause instanceof Error ? cause.message : 'Could not reach channel node.',
    }
  }
}

/**
 * Loads Library artifacts strictly from a validated Venue channel node (`nodeOrigin`).
 * Treats 404/501 on `/api/v1/packages` as soft-unavailable when `/api/v1/venues` is reachable,
 * and throws when the node is unreachable (network error, 5xx, or blocked redirect) so
 * OFFICIAL_NODES failover triggers and dead/redirecting nodes never appear healthy.
 */
export async function readLibraryChannel(address: string, signal: AbortSignal): Promise<LibraryChannelResult> {
  const origin = nodeOrigin(address)
  const [venuesRes, nodeRes] = await Promise.all([
    fetchVenuesSoft(origin, signal),
    fetchNodePackagesSoft(origin, signal),
  ])
  if (!venuesRes.reachable && !nodeRes.reachable) {
    throw new Error(venuesRes.error ?? nodeRes.error ?? 'Could not reach this Venue channel node.')
  }
  const venuePackages = venueItemsToLibraryPackages(venuesRes.venues)
  const packages = mergeLibraryPackages(venuePackages, nodeRes.items)
  return {
    origin,
    venues: venuesRes.venues,
    packages,
    packagesEndpointAvailable: nodeRes.available,
  }
}
