import { nodeOrigin, type NodeOriginOptions } from './address.ts'

const NODE_KEY_RE = /^nodekey1:[0-9a-f]{64}$/
const PERSON_ID_RE = /^keylog1:[0-9a-f]{64}$/
const ALLOWED_NODE_ROLES = new Set(['seed', 'git', 'releases', 'expressions', 'vault', 'mirror'])
const ISO_TIME_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/
const STMT_ID_RE = /^stmt1:[0-9a-f]{64}$/
const MAX_REGISTRY_SPAN_MS = 180 * 86_400_000
const MAX_REGISTRY_CLOCK_SKEW_MS = 15 * 60 * 1000

export type NodeRegistryEntry = {
  readonly nodeKey: string
  readonly originHint: string
  readonly operator: string
  readonly operatorStatement?: string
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
  // Date.parse can silently move an invalid day into the following month.
  const day = raw.slice(0, 10)
  const date = new Date(day + 'T00:00:00Z')
  if (!Number.isFinite(ms) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) {
    throw new Error(`Unparseable timestamp for ${field}.`)
  }
  return { iso: raw, ms }
}

/**
 * Read an authenticated registry. The caller supplies the time so all entries use the same instant.
 * A node is eligible from its start time up to, but excluding, its expiry time.
 */
export function parseAndCheckNodeRegistry(raw: unknown, now: Date, options?: NodeOriginOptions): RegistryCheckResult {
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
  const nowMs = now.getTime()
  if (!Number.isFinite(nowMs)) throw new Error('Invalid time for checking the node registry.')
  const issued = parseIsoMs(obj.issued, 'issued')
  const expires = parseIsoMs(obj.expires, 'expires')
  if (issued.ms > nowMs + MAX_REGISTRY_CLOCK_SKEW_MS) {
    throw new Error('Node registry issued timestamp is in the future.')
  }
  if (expires.ms <= issued.ms) {
    throw new Error('Node registry expires must be strictly after issued.')
  }
  if (expires.ms - issued.ms > MAX_REGISTRY_SPAN_MS || expires.ms - nowMs > MAX_REGISTRY_SPAN_MS) {
    throw new Error('Node registry validity window exceeds 180 days.')
  }
  if (!Array.isArray(obj.nodes) || obj.nodes.length === 0 || obj.nodes.length > 256) {
    throw new Error('Node registry must contain 1 to 256 node entries.')
  }

  const seenKeys = new Set<string>()
  const nodes: NodeRegistryEntry[] = []
  const activeNodes: NodeRegistryEntry[] = []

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
    const originHint = nodeOrigin(e.originHint, options)
    if (typeof e.operator !== 'string' || !PERSON_ID_RE.test(e.operator)) {
      throw new Error('Invalid operator person ID in node registry entry.')
    }
    let operatorStatement: string | undefined
    if (e.operatorStatement !== undefined) {
      if (typeof e.operatorStatement !== 'string' || !STMT_ID_RE.test(e.operatorStatement)) {
        throw new Error('Invalid operatorStatement stmt1 ID in node registry entry.')
      }
      operatorStatement = e.operatorStatement
    }
    if (!Array.isArray(e.roles) || e.roles.length === 0 || e.roles.length > 8) {
      throw new Error('Invalid roles array in node registry entry.')
    }
    const roles: string[] = []
    for (const r of e.roles) {
      if (typeof r !== 'string' || !ALLOWED_NODE_ROLES.has(r)) {
        throw new Error(`Unknown role in node registry entry: ${String(r)}`)
      }
      roles.push(r)
    }
    if (
      typeof e.region !== 'string' ||
      !e.region.trim() ||
      e.region.length > 64 ||
      /[\p{Cc}\p{Bidi_Control}]/u.test(e.region)
    ) {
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
      ...(operatorStatement ? { operatorStatement } : {}),
      roles,
      region: e.region.trim(),
      since: since.iso,
      expires: entryExpires.iso,
    }
    nodes.push(entry)
    if (since.ms <= nowMs && nowMs < entryExpires.ms) {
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
      reason: `Node registry expired at ${expires.iso}. Get a new signed registry.`,
    }
  }
  if (activeNodes.length === 0) {
    return {
      status: 'expired',
      registry,
      reason: 'No entry in this registry is active at the selected time.',
    }
  }
  return { status: 'active', registry, activeNodes }
}

/** The release signature and package manifest must be checked before reading the directory inside it. */
export function readRegistryFile(
  file: Uint8Array | undefined,
  sequence: number,
  now: Date,
  options?: NodeOriginOptions,
): RegistryCheckResult {
  if (!file) throw new Error('Signed node registry package is missing statements/nodes.json.')
  let document: unknown
  try {
    document = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(file))
  } catch {
    throw new Error('Malformed JSON in statements/nodes.json.')
  }
  const result = parseAndCheckNodeRegistry(document, now, options)
  if (result.registry.sequence !== sequence) {
    throw new Error(
      `Node registry inner sequence (${result.registry.sequence}) does not match signed release sequence (${sequence}).`,
    )
  }
  return result
}
