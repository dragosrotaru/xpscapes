import { join, resolve } from 'node:path'
import { nodeOrigin } from '../../../deps.ts'
import { wholeNumber } from '../../shared/args.ts'
import { wrongUse } from '../../shared/_domain/failure.ts'

export const DEFAULT_NODE_HOST = '127.0.0.1'
export const DEFAULT_NODE_PORT = 4192
export const DEFAULT_NODE_URL = `http://${DEFAULT_NODE_HOST}:${DEFAULT_NODE_PORT}`

export const OFFICIAL_NODE_ORIGINS = ['https://ulysses.xpscapes.net', 'https://odysseus.xpscapes.org'] as const

const BAD_HOST_CHAR = /[\s\\/?"'#%@`\p{Cc}\p{Cf}]/u
const CONTROL_CHAR = /[\0\p{Cc}\p{Cf}]/u

export type NodeStartOptions = {
  readonly host: string
  readonly port: number
  readonly dataDir: string
}

export type NodeStatusSummary = {
  readonly url: string
  readonly healthy: boolean
  readonly protocol: string
  readonly origin: string
  readonly nodeKey: string | null
  readonly operator: string | null
  readonly repoCount: number
  readonly releaseCount: number
  readonly venueCount: number
  readonly hasMoreVenues: boolean
  readonly identitiesCount: number | null
  readonly expressionsCount: number | null
  readonly capabilitiesCount: number
  readonly requireHardware: boolean | null
  readonly requireGrants: boolean | null
}

/** Validates `--host` for `xpscapes node start`. Defaults strictly to loopback `127.0.0.1`. */
export function validateNodeHost(raw: string | undefined): string {
  if (raw === undefined) return DEFAULT_NODE_HOST
  const trimmed = raw.trim()
  if (!trimmed.length || trimmed !== raw) {
    throw wrongUse('Give --host a valid hostname or IP address, such as 127.0.0.1.')
  }
  if (trimmed.startsWith('-')) {
    throw wrongUse(`Invalid --host value "${trimmed}". Give a hostname or IP address such as 127.0.0.1.`)
  }
  if (BAD_HOST_CHAR.test(trimmed)) {
    throw wrongUse('The --host value must not contain spaces, slashes, or control characters.')
  }
  const unbracketed = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed
  const hostForUrl = unbracketed.includes(':') ? `[${unbracketed}]` : unbracketed
  try {
    nodeOrigin(`http://${hostForUrl}:4192`, { allowPlainHttp: true })
  } catch (error) {
    throw wrongUse(`Invalid --host "${trimmed}": ${error instanceof Error ? error.message : String(error)}`)
  }
  return unbracketed
}

/** Validates `--port` in range 0..65535. Defaults to 4192. */
export function validateNodePort(raw: string | undefined): number {
  return wholeNumber(raw, 'port', 0, 65535) ?? DEFAULT_NODE_PORT
}

/** Validates `--data` directory path. Defaults to `<home>/node-data`. */
export function validateNodeDataDir(raw: string | undefined, cwd: string, home: string): string {
  if (raw === undefined) return join(home, 'node-data')
  if (!raw.trim().length || CONTROL_CHAR.test(raw)) {
    throw wrongUse('Give --data a valid folder path.')
  }
  return resolve(cwd, raw)
}

/** Validates `--url` for `xpscapes node status` using `@xpscapes/protocol/node/address`. */
export function validateStatusUrl(raw: string | undefined): string {
  if (raw === undefined) return DEFAULT_NODE_URL
  try {
    return nodeOrigin(raw)
  } catch (error) {
    throw wrongUse(error instanceof Error ? error.message : String(error))
  }
}

/** Formats a loopback/bind host and port into a clean HTTP URL. */
export function formatNodeUrl(host: string, port: number): string {
  const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host
  const bracketed = displayHost.includes(':') && !displayHost.startsWith('[') ? `[${displayHost}]` : displayHost
  return `http://${bracketed}:${port}`
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asNonNegativeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

/** Summarizes raw `/api/v1/health`, `/api/v1/catalog`, and `/api/v1/venues` JSON payloads. */
export function summarizeNodeStatus(
  url: string,
  healthRaw: unknown,
  catalogRaw: unknown,
  venuesRaw: unknown,
): NodeStatusSummary {
  const health = asRecord(healthRaw)
  if (!health) {
    throw new Error('The node health response was not a JSON object.')
  }
  const catalog = asRecord(catalogRaw)
  const venues = asRecord(venuesRaw)

  const repos = Array.isArray(catalog?.repos) ? catalog.repos : []
  const releases = Array.isArray(catalog?.releases) ? catalog.releases : []
  const venueList = Array.isArray(venues?.venues) ? venues.venues : []
  const capabilities = Array.isArray(health.capabilities)
    ? health.capabilities.filter((item): item is string => typeof item === 'string')
    : []

  const protocol =
    typeof health.protocol === 'string' && health.protocol.length > 0
      ? health.protocol
      : typeof catalog?.protocol === 'string' && catalog.protocol.length > 0
        ? catalog.protocol
        : 'unknown'

  const origin = typeof health.origin === 'string' && health.origin.length > 0 ? health.origin : url

  return {
    url,
    healthy: health.ok === true,
    protocol,
    origin,
    nodeKey: typeof health.nodeKey === 'string' && health.nodeKey.length > 0 ? health.nodeKey : null,
    operator: typeof health.operator === 'string' && health.operator.length > 0 ? health.operator : null,
    repoCount: repos.length,
    releaseCount: releases.length,
    venueCount: venueList.length,
    hasMoreVenues: typeof venues?.nextCursor === 'string' && venues.nextCursor.length > 0,
    identitiesCount: asNonNegativeInt(catalog?.identities),
    expressionsCount: asNonNegativeInt(catalog?.expressions),
    capabilitiesCount: capabilities.length,
    requireHardware: typeof health.requireHardware === 'boolean' ? health.requireHardware : null,
    requireGrants: typeof health.requireGrants === 'boolean' ? health.requireGrants : null,
  }
}

/** Formats a plain-language terminal summary for `xpscapes node status`. */
export function formatNodeStatusLines(summary: NodeStatusSummary): string[] {
  const venuesText = summary.hasMoreVenues ? `${summary.venueCount}+` : String(summary.venueCount)
  const lines = [
    `Node: ${summary.origin} (${summary.healthy ? 'online' : 'degraded'})`,
    `Protocol: ${summary.protocol}${summary.capabilitiesCount > 0 ? ` (${summary.capabilitiesCount} capabilities)` : ''}`,
    `Scapes: ${summary.repoCount} ${summary.repoCount === 1 ? 'repository' : 'repositories'}, ${summary.releaseCount} ${summary.releaseCount === 1 ? 'release' : 'releases'}`,
    `Curated Venues: ${venuesText} active`,
  ]
  if (summary.identitiesCount !== null || summary.expressionsCount !== null) {
    const parts: string[] = []
    if (summary.identitiesCount !== null) parts.push(`${summary.identitiesCount} identities`)
    if (summary.expressionsCount !== null) parts.push(`${summary.expressionsCount} shared expressions`)
    lines.push(`Directory: ${parts.join(', ')}`)
  }
  if (summary.nodeKey) lines.push(`Node key: ${summary.nodeKey}`)
  if (summary.operator) lines.push(`Operator: ${summary.operator}`)
  return lines
}
