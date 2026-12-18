import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto'
import type { LogState } from '@xpscapes/protocol/keylog'
import { decodeRecord } from '@xpscapes/protocol/record'
import { verifyRelease, type OwnerPolicy, type Release, type ReleaseSignature } from '@xpscapes/protocol/release'
import { unpack } from '@xpscapes/scape-core/package'
import { normalizeVaultNodeOrigin } from '../../../lib/node-url.ts'
import { VaultHttpError } from '../../../lib/security.ts'

export const NODE_KEY_PREFIX = 'nodekey1:'
export const NODE_KEY_RE = /^nodekey1:[0-9a-f]{64}$/
export const NODE_CHALLENGE_DOMAIN = 'xpscapes-node-challenge@1\0'
export const ALLOWED_NODE_ROLES = new Set(['seed', 'git', 'releases', 'expressions', 'vault', 'mirror'])

const PERSON_ID_RE = /^keylog1:[0-9a-f]{64}$/
const STMT_ID_RE = /^stmt1:[0-9a-f]{64}$/
const ISO_TIME_RE = /T.*(?:Z|[+-][0-9]{2}:[0-9]{2})$/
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

export type NodeChallengeResponse = {
  readonly nodeKey: string
  readonly publicKeySpkiBase64: string
  readonly recordBytesBase64: string
  readonly signatureBase64: string
}

export type CandidateNode = {
  readonly origin: string
  readonly expectedNodeKey?: string
  readonly operator?: string
  readonly source: 'explicit' | 'personal' | 'registry'
}

export type RepoReleaseObservation = {
  readonly origin: string
  readonly nodeKeyVerified: boolean
  readonly releases: readonly {
    readonly id: string
    readonly sequence: number
    readonly previous: string | null
  }[]
}

export type EquivocationCheckResult =
  | {
      readonly status: 'consistent'
      readonly highestSequence: number | null
      readonly latestId: string | null
      readonly agreeingOrigins: readonly string[]
    }
  | {
      readonly status: 'equivocation'
      readonly conflicts: readonly {
        readonly sequence: number
        readonly idsByOrigin: Readonly<Record<string, string>>
      }[]
    }

function decodeBase64Bounded(raw: string, maxBytes: number): Uint8Array<ArrayBuffer> {
  if (!raw || raw.length > Math.ceil((maxBytes * 4) / 3) + 8) {
    throw new VaultHttpError(400, 'Invalid or oversized base64 field.')
  }
  const buf = Buffer.from(raw, 'base64')
  if (buf.byteLength > maxBytes) {
    throw new VaultHttpError(400, 'Decoded base64 exceeds limit.')
  }
  const ab = new ArrayBuffer(buf.byteLength)
  const out = new Uint8Array(ab)
  out.set(buf)
  return out
}

export function deriveNodeKeyId(publicKeySpki: Uint8Array): string {
  const hash = createHash('sha256').update('xpscapes:nodekey1\0', 'utf8').update(publicKeySpki).digest('hex')
  return `${NODE_KEY_PREFIX}${hash}`
}

export function verifyNodeChallengeResponse(
  response: NodeChallengeResponse,
  options: {
    expectedNodeKey: string
    expectedNonce: string
    expectedOrigin?: string
    now?: Date
    maxSkewMs?: number
  },
): { nodeKey: string; origin: string; issued: string } {
  const spki = decodeBase64Bounded(response.publicKeySpkiBase64, 256)
  const derived = deriveNodeKeyId(spki)
  if (derived !== response.nodeKey || derived !== options.expectedNodeKey) {
    throw new Error('Node challenge public key does not match expected nodeKey.')
  }
  const recordBytes = decodeBase64Bounded(response.recordBytesBase64, 16 * 1024)
  const sigBytes = decodeBase64Bounded(response.signatureBase64, 256)
  const pubKey = createPublicKey({ key: Buffer.from(spki), format: 'der', type: 'spki' })
  if (pubKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Node challenge key must be Ed25519.')
  }
  const payload = Buffer.concat([Buffer.from(NODE_CHALLENGE_DOMAIN, 'utf8'), Buffer.from(recordBytes)])
  if (!verify(null, payload, pubKey, Buffer.from(sigBytes))) {
    throw new Error('Node challenge Ed25519 signature verification failed.')
  }
  const parsed = decodeRecord(recordBytes)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Malformed node challenge record.')
  }
  const r = parsed as Record<string, unknown>
  const keys = ['v', 'kind', 'nodeKey', 'origin', 'nonce', 'issued']
  if (Object.keys(r).length !== keys.length || !keys.every((k) => Object.hasOwn(r, k))) {
    throw new Error('Node challenge record must contain exact required fields.')
  }
  if (r.v !== 1 || r.kind !== 'node-challenge') {
    throw new Error('Unexpected node challenge version or kind.')
  }
  if (r.nodeKey !== options.expectedNodeKey) {
    throw new Error('Node challenge nodeKey mismatch.')
  }
  if (r.nonce !== options.expectedNonce) {
    throw new Error('Node challenge nonce mismatch (possible replay).')
  }
  if (typeof r.origin !== 'string' || !r.origin.length) {
    throw new Error('Missing origin in node challenge record.')
  }
  if (options.expectedOrigin && r.origin !== options.expectedOrigin) {
    throw new Error(`Node challenge origin mismatch: expected ${options.expectedOrigin}, got ${r.origin}.`)
  }
  if (typeof r.issued !== 'string' || !ISO_TIME_RE.test(r.issued) || !Number.isFinite(Date.parse(r.issued))) {
    throw new Error('Invalid issued timestamp in node challenge record.')
  }
  const skew = options.maxSkewMs ?? 5 * 60 * 1000
  const now = options.now ?? new Date()
  if (Math.abs(now.getTime() - Date.parse(r.issued)) > skew) {
    throw new Error('Node challenge timestamp is outside accepted clock skew.')
  }
  return { nodeKey: r.nodeKey as string, origin: r.origin, issued: r.issued }
}

function parseIsoMs(raw: unknown, field: string): { iso: string; ms: number } {
  if (typeof raw !== 'string' || !ISO_TIME_RE.test(raw)) {
    throw new VaultHttpError(400, `Invalid ISO-8601 timestamp for ${field}.`)
  }
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) {
    throw new VaultHttpError(400, `Unparseable timestamp for ${field}.`)
  }
  return { iso: raw, ms }
}

export function parseAndCheckNodeRegistry(raw: unknown, now = new Date()): RegistryCheckResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new VaultHttpError(400, 'Node registry document must be a JSON object.')
  }
  const obj = raw as Record<string, unknown>
  if (obj.v !== 1 || obj.kind !== 'node-registry') {
    throw new VaultHttpError(400, 'Expected v:1 and kind:"node-registry".')
  }
  if (typeof obj.sequence !== 'number' || !Number.isSafeInteger(obj.sequence) || obj.sequence < 0) {
    throw new VaultHttpError(400, 'Node registry sequence must be a non-negative integer.')
  }
  const nowMs = now.getTime()
  const issued = parseIsoMs(obj.issued, 'issued')
  const expires = parseIsoMs(obj.expires, 'expires')
  if (issued.ms > nowMs + MAX_REGISTRY_CLOCK_SKEW_MS) {
    throw new VaultHttpError(400, 'Node registry issued timestamp is in the future.')
  }
  if (expires.ms <= issued.ms) {
    throw new VaultHttpError(400, 'Node registry expires must be strictly after issued.')
  }
  if (expires.ms - issued.ms > MAX_REGISTRY_SPAN_MS || expires.ms - nowMs > MAX_REGISTRY_SPAN_MS) {
    throw new VaultHttpError(400, 'Node registry validity window exceeds 180 days.')
  }
  if (!Array.isArray(obj.nodes) || obj.nodes.length === 0 || obj.nodes.length > 256) {
    throw new VaultHttpError(400, 'Node registry must contain 1 to 256 node entries.')
  }

  const seenKeys = new Set<string>()
  const nodes: NodeRegistryEntry[] = []
  const activeNodes: NodeRegistryEntry[] = []

  for (const item of obj.nodes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new VaultHttpError(400, 'Each node registry entry must be an object.')
    }
    const e = item as Record<string, unknown>
    if (typeof e.nodeKey !== 'string' || !NODE_KEY_RE.test(e.nodeKey)) {
      throw new VaultHttpError(400, 'Invalid nodeKey in node registry entry.')
    }
    if (seenKeys.has(e.nodeKey)) {
      throw new VaultHttpError(400, `Duplicate nodeKey in node registry: ${e.nodeKey}`)
    }
    seenKeys.add(e.nodeKey)
    if (typeof e.originHint !== 'string') {
      throw new VaultHttpError(400, 'Missing originHint in node registry entry.')
    }
    const originHint = normalizeVaultNodeOrigin(e.originHint)
    if (typeof e.operator !== 'string' || !PERSON_ID_RE.test(e.operator)) {
      throw new VaultHttpError(400, 'Invalid operator person ID in node registry entry.')
    }
    let operatorStatement: string | undefined
    if (e.operatorStatement !== undefined) {
      if (typeof e.operatorStatement !== 'string' || !STMT_ID_RE.test(e.operatorStatement)) {
        throw new VaultHttpError(400, 'Invalid operatorStatement ID in node registry entry.')
      }
      operatorStatement = e.operatorStatement
    }
    if (!Array.isArray(e.roles) || e.roles.length === 0 || e.roles.length > 8) {
      throw new VaultHttpError(400, 'Invalid roles array in node registry entry.')
    }
    const roles: string[] = []
    for (const r of e.roles) {
      if (typeof r !== 'string' || !ALLOWED_NODE_ROLES.has(r)) {
        throw new VaultHttpError(400, `Unknown role in node registry entry: ${String(r)}`)
      }
      roles.push(r)
    }
    if (typeof e.region !== 'string' || !e.region.trim() || e.region.length > 64) {
      throw new VaultHttpError(400, 'Invalid region in node registry entry.')
    }
    const since = parseIsoMs(e.since, 'entry.since')
    const entryExpires = parseIsoMs(e.expires, 'entry.expires')
    if (entryExpires.ms <= since.ms) {
      throw new VaultHttpError(400, 'Entry expires must be strictly after since.')
    }
    if (entryExpires.ms > expires.ms) {
      throw new VaultHttpError(400, 'Entry expires must not exceed registry expires.')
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
      reason: `Node registry expired at ${expires.iso}; fetch a fresh signed registry release under the pinned root.`,
    }
  }
  if (activeNodes.length === 0) {
    return {
      status: 'expired',
      registry,
      reason: 'All entries in the node registry have expired; fetch a fresh signed registry release.',
    }
  }
  return { status: 'active', registry, activeNodes }
}

export async function verifySignedNodeRegistryRelease(input: {
  readonly packageBytes: Uint8Array<ArrayBuffer>
  readonly releaseRecordBytes: Uint8Array
  readonly signatures: readonly ReleaseSignature[]
  readonly policy: OwnerPolicy
  readonly logs: ReadonlyMap<string, LogState>
  readonly checkpoint?: { readonly id: string; readonly sequence: number }
  readonly now?: Date
}): Promise<VerifiedNodeRegistryRelease> {
  const check = await verifyRelease(input.releaseRecordBytes, input.signatures, {
    logs: input.logs,
    policy: input.policy,
    checkpoint: input.checkpoint,
  })
  if (check.status !== 'verified' || !check.id || !check.manifest) {
    throw new VaultHttpError(
      403,
      `Signed node registry verification failed (${check.status}): ${check.reason ?? 'invalid proof'}`,
    )
  }
  if (
    input.checkpoint &&
    check.freshness !== 'same' &&
    check.freshness !== 'next' &&
    (check.freshness as string) !== 'resolved'
  ) {
    throw new VaultHttpError(409, `Signed node registry rejected (${check.freshness}) against stored checkpoint.`)
  }
  const claim = decodeRecord(input.releaseRecordBytes) as unknown as Release
  const unpacked = await unpack(input.packageBytes, check.manifest)
  const nodesJsonBytes = unpacked.files.get('statements/nodes.json')
  if (!nodesJsonBytes) {
    throw new VaultHttpError(400, 'Signed node registry package is missing statements/nodes.json.')
  }
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(new TextDecoder().decode(nodesJsonBytes)) as unknown
  } catch {
    throw new VaultHttpError(400, 'Malformed JSON in statements/nodes.json.')
  }
  const result = parseAndCheckNodeRegistry(parsedJson, input.now ?? new Date())
  if (result.registry.sequence !== claim.sequence) {
    throw new VaultHttpError(
      400,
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

function secureShuffle<T>(items: T[]): T[] {
  const arr = [...items]
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = randomBytes(4).readUInt32BE(0) % (i + 1)
    const tmp = arr[i]!
    arr[i] = arr[j]!
    arr[j] = tmp
  }
  return arr
}

/** Interleaves candidates randomly across distinct operators so K=3 queries avoid single-operator clustering. */
export function orderDistinctOperatorCandidates(candidates: readonly CandidateNode[]): CandidateNode[] {
  const buckets = new Map<string, CandidateNode[]>()
  for (const c of candidates) {
    const key = c.operator ?? c.origin
    const list = buckets.get(key)
    if (list) list.push(c)
    else buckets.set(key, [c])
  }
  const shuffledBuckets = secureShuffle([...buckets.values()].map((b) => secureShuffle(b)))
  const ordered: CandidateNode[] = []
  let added = true
  while (added) {
    added = false
    for (const bucket of shuffledBuckets) {
      const next = bucket.shift()
      if (next) {
        ordered.push(next)
        added = true
      }
    }
  }
  return ordered
}

/**
 * Aggregates release observations across queried nodes and raises an explicit `equivocation` alarm
 * whenever two nodes report different `stmt1:` release IDs at the same sequence number.
 */
export function detectRepoEquivocation(observations: readonly RepoReleaseObservation[]): EquivocationCheckResult {
  const bySeq = new Map<number, Map<string, string>>()
  for (const obs of observations) {
    for (const rel of obs.releases) {
      let map = bySeq.get(rel.sequence)
      if (!map) {
        map = new Map<string, string>()
        bySeq.set(rel.sequence, map)
      }
      map.set(obs.origin, rel.id)
    }
  }

  const conflicts: { sequence: number; idsByOrigin: Record<string, string> }[] = []
  for (const [sequence, map] of [...bySeq.entries()].toSorted((a, b) => a[0] - b[0])) {
    const distinctIds = new Set(map.values())
    if (distinctIds.size > 1) {
      conflicts.push({ sequence, idsByOrigin: Object.fromEntries(map.entries()) })
    }
  }
  if (conflicts.length > 0) {
    return { status: 'equivocation', conflicts }
  }

  let highestSequence: number | null = null
  let latestId: string | null = null
  for (const [sequence, map] of bySeq.entries()) {
    if (highestSequence === null || sequence > highestSequence) {
      highestSequence = sequence
      latestId = [...map.values()][0] ?? null
    }
  }
  const agreeingOrigins =
    highestSequence === null ? observations.map((o) => o.origin) : [...(bySeq.get(highestSequence)?.keys() ?? [])]
  return {
    status: 'consistent',
    highestSequence,
    latestId,
    agreeingOrigins,
  }
}
