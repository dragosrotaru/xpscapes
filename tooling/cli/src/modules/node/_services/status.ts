import { BodyTooLarge, readBoundedBody } from '../../../deps.ts'
import { text } from '../../shared/_domain/bytes.ts'
import type { Env } from '../../shared/_domain/env.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'
import { summarizeNodeStatus, type NodeStatusSummary } from '../_domain/options.ts'

const MAX_STATUS_BODY = 4 * 1024 * 1024
const REQUEST_TIMEOUT_MS = 10_000

async function fetchJsonEndpoint(url: string, path: string, env: Env, optional = false): Promise<unknown> {
  const target = `${url}${path}`
  let response: Response
  try {
    response = await env.fetch(target, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    throw new Failure(`Could not reach the node at ${url}: ${reason(error)}`)
  }

  if (optional && response.status === 404) {
    await response.body?.cancel().catch(() => {})
    return null
  }

  let bodyText: string
  try {
    bodyText = text(await readBoundedBody(response, MAX_STATUS_BODY))
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      throw new Failure(`The node at ${url} sent an unexpectedly large response on ${path}.`)
    }
    throw new Failure(`Could not read ${path} from ${url}: ${reason(error)}`)
  }

  if (!response.ok) {
    throw new Failure(`The node at ${url} returned HTTP ${response.status} for ${path}.`)
  }

  try {
    return JSON.parse(bodyText) as unknown
  } catch {
    throw new Failure(`The node at ${url} returned invalid JSON for ${path}.`)
  }
}

/** Queries `/api/v1/health`, `/api/v1/catalog`, and `/api/v1/venues` on a local or remote XP Scapes node. */
export async function queryNodeStatus(url: string, env: Env): Promise<NodeStatusSummary> {
  const health = await fetchJsonEndpoint(url, '/api/v1/health', env, false)
  const [catalog, venues] = await Promise.all([
    fetchJsonEndpoint(url, '/api/v1/catalog', env, true),
    fetchJsonEndpoint(url, '/api/v1/venues', env, true),
  ])
  try {
    return summarizeNodeStatus(url, health, catalog, venues)
  } catch (error) {
    throw new Failure(`Unexpected node status payload from ${url}: ${reason(error)}`)
  }
}
