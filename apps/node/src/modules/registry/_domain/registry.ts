import { normalizeNodeOrigin } from '../../../lib/config.ts'
import { PERSON_ID_RE } from '../../identities/_domain/identity.ts'
import { NODE_KEY_RE } from '../../operator/_domain/node-identity.ts'

const ISO_TIME_RE = /T.*(?:Z|[+-][0-9]{2}:[0-9]{2})$/
const MAX_REGISTRY_SPAN_MS = 180 * 86_400_000
const ALLOWED_ROLES = new Set(['seed', 'git', 'releases', 'expressions', 'vault', 'mirror'])

export type NodeRegistryEntry = {
  readonly nodeKey: string
  readonly originHint: string
  readonly operator: string
  readonly roles: readonly string[]
  readonly region: string
  readonly since: string
  readonly expires: string
}

export type NodeRegistryDocument = {
  readonly v: 1
  readonly kind: 'node-registry'
  readonly sequence: number
  readonly issued: string
  readonly expires: string
  readonly nodes: readonly NodeRegistryEntry[]
}

export type RegistryCheckResult =
  | {
      readonly status: 'active'
      readonly registry: NodeRegistryDocument
      readonly activeNodes: readonly NodeRegistryEntry[]
    }
  | { readonly status: 'expired'; readonly registry: NodeRegistryDocument; readonly reason: string }

function parseIsoMs(raw: unknown, field: string): { iso: string; ms: number } {
  if (typeof raw !== 'string' || !ISO_TIME_RE.test(raw)) {
    throw new Error(`Invalid ISO-8601 timestamp for ${field}.`)
  }
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) {
    throw new Error(`Unparseable timestamp for ${field}.`)
  }
  return { iso: raw, ms }
}

/**
 * Parses and strictly validates a signed Node Registry (`statements/nodes.json`) document.
 * Enforces strict expiry: past `registry.expires` (or when zero entries remain unexpired), returns
 * `status: 'expired'` so clients MUST stop and prompt the user rather than silently using a frozen list.
 */
export function parseAndCheckNodeRegistry(raw: unknown, now = new Date()): RegistryCheckResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Node registry document must be a JSON object.')
  }
  const obj = raw as Record<string, unknown>
  if (obj.v !== 1 || obj.kind !== 'node-registry') {
    throw new Error('Expected v:1 and kind:"node-registry".')
  }
  if (typeof obj.sequence !== 'number' || !Number.isSafeInteger(obj.sequence) || obj.sequence < 0) {
    throw new Error('Node registry sequence must be a non-negative integer.')
  }
  const issued = parseIsoMs(obj.issued, 'issued')
  const expires = parseIsoMs(obj.expires, 'expires')
  if (expires.ms <= issued.ms) {
    throw new Error('Node registry expires must be strictly after issued.')
  }
  if (expires.ms - issued.ms > MAX_REGISTRY_SPAN_MS) {
    throw new Error('Node registry validity window exceeds 180 days.')
  }
  if (!Array.isArray(obj.nodes) || obj.nodes.length === 0 || obj.nodes.length > 256) {
    throw new Error('Node registry must contain 1 to 256 node entries.')
  }

  const seenKeys = new Set<string>()
  const nodes: NodeRegistryEntry[] = []
  const activeNodes: NodeRegistryEntry[] = []
  const nowMs = now.getTime()

  for (const item of obj.nodes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Each node registry entry must be an object.')
    }
    const e = item as Record<string, unknown>
    if (typeof e.nodeKey !== 'string' || !NODE_KEY_RE.test(e.nodeKey)) {
      throw new Error('Invalid nodeKey in node registry entry.')
    }
    if (seenKeys.has(e.nodeKey)) {
      throw new Error(`Duplicate nodeKey in node registry: ${e.nodeKey}`)
    }
    seenKeys.add(e.nodeKey)
    if (typeof e.originHint !== 'string') {
      throw new Error('Missing originHint in node registry entry.')
    }
    const originHint = normalizeNodeOrigin(e.originHint)
    if (typeof e.operator !== 'string' || !PERSON_ID_RE.test(e.operator)) {
      throw new Error('Invalid operator person ID in node registry entry.')
    }
    if (!Array.isArray(e.roles) || e.roles.length === 0 || e.roles.length > 8) {
      throw new Error('Invalid roles array in node registry entry.')
    }
    const roles: string[] = []
    for (const r of e.roles) {
      if (typeof r !== 'string' || !ALLOWED_ROLES.has(r)) {
        throw new Error(`Unknown role in node registry entry: ${String(r)}`)
      }
      roles.push(r)
    }
    if (typeof e.region !== 'string' || !e.region.trim() || e.region.length > 64) {
      throw new Error('Invalid region in node registry entry.')
    }
    const since = parseIsoMs(e.since, 'entry.since')
    const entryExpires = parseIsoMs(e.expires, 'entry.expires')
    if (entryExpires.ms <= since.ms) {
      throw new Error('Entry expires must be strictly after since.')
    }
    if (entryExpires.ms > expires.ms) {
      throw new Error('Entry expires must not exceed registry expires.')
    }

    const entry: NodeRegistryEntry = {
      nodeKey: e.nodeKey,
      originHint,
      operator: e.operator,
      roles,
      region: e.region.trim(),
      since: since.iso,
      expires: entryExpires.iso,
    }
    nodes.push(entry)
    if (entryExpires.ms > nowMs) {
      activeNodes.push(entry)
    }
  }

  const registry: NodeRegistryDocument = {
    v: 1,
    kind: 'node-registry',
    sequence: obj.sequence,
    issued: issued.iso,
    expires: expires.iso,
    nodes,
  }

  if (nowMs >= expires.ms) {
    return {
      status: 'expired',
      registry,
      reason: `Node registry expired at ${expires.iso}; stop and fetch a fresh signed registry release.`,
    }
  }
  if (activeNodes.length === 0) {
    return {
      status: 'expired',
      registry,
      reason: 'All entries in the node registry have expired; stop and fetch a fresh signed registry release.',
    }
  }
  return { status: 'active', registry, activeNodes }
}
