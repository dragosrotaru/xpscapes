import type { LogState } from '@xpscapes/protocol/keylog'
import { decodeRecord } from '@xpscapes/protocol/record'
import { verifyRelease, type OwnerPolicy, type Release, type ReleaseSignature } from '@xpscapes/protocol/release'
import { unpack } from '@xpscapes/scape-core/package'
import { normalizeNodeOrigin } from '../../../lib/config.ts'
import { PERSON_ID_RE } from '../../identities/_domain/identity.ts'
import { ALLOWED_NODE_ROLES, NODE_KEY_RE } from '../../operator/_domain/node-identity.ts'

const ISO_TIME_RE = /T.*(?:Z|[+-][0-9]{2}:[0-9]{2})$/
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

export type VerifiedNodeRegistryRelease = RegistryCheckResult & {
  readonly releaseId: string
  readonly releaseSequence: number
  readonly manifest: string
}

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
 * Validates the inner `statements/nodes.json` document of a Node Registry release.
 * Callers MUST verify the enclosing `.scape` release via `verifySignedNodeRegistryRelease()` FIRST
 * and never accept unsigned JSON over the network.
 * Enforces:
 * - `issued <= now + 15 min` (blocks future-dated validity stretching past 180 days)
 * - `expires - issued <= 180 days` and `expires - now <= 180 days`
 * - `entry.expires <= registry.expires`, unique `nodeKey`, unified role vocabulary
 * - Strict expiry: past `registry.expires` (or zero active entries) returns `status: 'expired'`.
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
  const nowMs = now.getTime()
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
    const originHint = normalizeNodeOrigin(e.originHint)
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
      ...(operatorStatement ? { operatorStatement } : {}),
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

/**
 * Cryptographically verifies a signed Node Registry `.scape` release end-to-end:
 * 1. `verifyRelease()` over raw release bytes against pinned `policy` + owner `logs` + `checkpoint` (strict verify-before-parse).
 * 2. Refuses rollback (`rollback`) and equivocation (`conflict`) against stored checkpoint.
 * 3. `unpack(packageBytes, manifest)` verifying exact SHA-256 package manifest digest.
 * 4. Parses `statements/nodes.json`, verifies `registry.sequence === release.sequence`, and checks strict expiry.
 */
export async function verifySignedNodeRegistryRelease(input: {
  readonly packageBytes: Uint8Array<ArrayBuffer>
  readonly releaseRecordBytes: Uint8Array
  readonly signatures: readonly ReleaseSignature[]
  readonly policy: OwnerPolicy
  readonly logs: ReadonlyMap<string, LogState>
  readonly expectedProject?: string
  readonly expectedBranch?: string
  readonly checkpoint?: { readonly id: string; readonly sequence: number }
  readonly now?: Date
}): Promise<VerifiedNodeRegistryRelease> {
  const check = await verifyRelease(input.releaseRecordBytes, input.signatures, {
    logs: input.logs,
    policy: input.policy,
    checkpoint: input.checkpoint,
  })
  if (check.status !== 'verified' || !check.id || !check.manifest) {
    throw new Error(`Signed node registry verification failed (${check.status}): ${check.reason ?? 'invalid proof'}`)
  }
  if (
    input.checkpoint &&
    check.freshness !== 'same' &&
    check.freshness !== 'next' &&
    (check.freshness as string) !== 'resolved'
  ) {
    throw new Error(`Signed node registry rejected (${check.freshness}) against stored checkpoint.`)
  }
  const claim = decodeRecord(input.releaseRecordBytes) as unknown as Release
  if (input.expectedProject && claim.project !== input.expectedProject) {
    throw new Error(`Signed node registry project mismatch: expected ${input.expectedProject}, got ${claim.project}.`)
  }
  if (input.expectedBranch && claim.branch !== input.expectedBranch) {
    throw new Error(`Signed node registry branch mismatch: expected ${input.expectedBranch}, got ${claim.branch}.`)
  }

  const unpacked = await unpack(input.packageBytes, check.manifest)
  const nodesJsonBytes = unpacked.files.get('statements/nodes.json')
  if (!nodesJsonBytes) {
    throw new Error('Signed node registry package is missing statements/nodes.json.')
  }
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(new TextDecoder().decode(nodesJsonBytes)) as unknown
  } catch {
    throw new Error('Malformed JSON in statements/nodes.json.')
  }
  const result = parseAndCheckNodeRegistry(parsedJson, input.now ?? new Date())
  if (result.registry.sequence !== claim.sequence) {
    throw new Error(
      `Node registry inner sequence (${result.registry.sequence}) does not match signed release sequence (${claim.sequence}).`,
    )
  }
  return {
    ...result,
    releaseId: check.id,
    releaseSequence: claim.sequence,
    manifest: check.manifest,
  }
}
