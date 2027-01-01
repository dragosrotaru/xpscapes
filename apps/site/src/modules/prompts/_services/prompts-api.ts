import { nodeOrigin } from '../../../../../../packages/protocol/src/modules/node/_domain/address.ts'
import { readBoundedJson } from '../../../../../../packages/protocol/src/modules/node/_services/public-api.ts'
import { nodeApi } from '../../explore/_services/node-api.ts'
import { readVenues, type Venue } from '../../explore/_services/venues.ts'
import { sanitizeNodePrompt, venueItemsToPrompts, type SitePromptItem } from '../_domain/prompts.ts'

const MAX_PROMPTS_JSON_BYTES = 2 * 1024 * 1024

export type PromptsChannelResult = {
  readonly origin: string
  readonly venues: readonly Venue[]
  readonly prompts: readonly SitePromptItem[]
  readonly promptsEndpointAvailable: boolean
}

type NodePromptsFetchResult = {
  readonly items: SitePromptItem[]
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

async function fetchNodePromptsSoft(origin: string, signal: AbortSignal): Promise<NodePromptsFetchResult> {
  try {
    const response = await fetch(`${origin}/api/v1/prompts`, {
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
    const json = await readBoundedJson(response, MAX_PROMPTS_JSON_BYTES)
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
      return { items: [], available: true, reachable: true }
    }
    const rawList = Array.isArray((json as Record<string, unknown>).prompts)
      ? ((json as Record<string, unknown>).prompts as unknown[])
      : Array.isArray((json as Record<string, unknown>).items)
        ? ((json as Record<string, unknown>).items as unknown[])
        : []
    const items = rawList
      .map((entry) => sanitizeNodePrompt(entry))
      .filter((item): item is SitePromptItem => item !== null)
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
 * Loads signed Prompts strictly from a validated Venue channel node (`nodeOrigin`).
 * Treats 404/501 on `/api/v1/prompts` as soft-unavailable when `/api/v1/venues` is reachable,
 * and throws when neither endpoint reached the node so OFFICIAL_NODES failover triggers cleanly.
 */
export async function readPromptsChannel(address: string, signal: AbortSignal): Promise<PromptsChannelResult> {
  const origin = nodeOrigin(address)
  const [venuesRes, nodeRes] = await Promise.all([
    fetchVenuesSoft(origin, signal),
    fetchNodePromptsSoft(origin, signal),
  ])
  if (!venuesRes.reachable && !nodeRes.reachable) {
    throw new Error(venuesRes.error ?? nodeRes.error ?? 'Could not reach this Venue channel node.')
  }
  const venuePrompts = venueItemsToPrompts(venuesRes.venues)
  const seen = new Set<string>()
  const merged: SitePromptItem[] = []
  for (const item of [...venuePrompts, ...nodeRes.items]) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    merged.push(item)
  }
  return {
    origin,
    venues: venuesRes.venues,
    prompts: merged,
    promptsEndpointAvailable: nodeRes.available,
  }
}
