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

async function fetchNodePromptsSoft(
  origin: string,
  signal: AbortSignal,
): Promise<{ readonly items: SitePromptItem[]; readonly available: boolean }> {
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
      return { items: [], available: false }
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      return { items: [], available: false }
    }
    const json = await readBoundedJson(response, MAX_PROMPTS_JSON_BYTES)
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
      return { items: [], available: true }
    }
    const rawList = Array.isArray((json as Record<string, unknown>).prompts)
      ? ((json as Record<string, unknown>).prompts as unknown[])
      : Array.isArray((json as Record<string, unknown>).items)
        ? ((json as Record<string, unknown>).items as unknown[])
        : []
    const items = rawList
      .map((entry) => sanitizeNodePrompt(entry))
      .filter((item): item is SitePromptItem => item !== null)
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

export async function readPromptsChannel(address: string, signal: AbortSignal): Promise<PromptsChannelResult> {
  const origin = nodeOrigin(address)
  const [venues, nodeRes] = await Promise.all([fetchVenuesSoft(origin, signal), fetchNodePromptsSoft(origin, signal)])
  const venuePrompts = venueItemsToPrompts(venues)
  const seen = new Set<string>()
  const merged: SitePromptItem[] = []
  for (const item of [...venuePrompts, ...nodeRes.items]) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    merged.push(item)
  }
  return {
    origin,
    venues,
    prompts: merged,
    promptsEndpointAvailable: nodeRes.available,
  }
}
