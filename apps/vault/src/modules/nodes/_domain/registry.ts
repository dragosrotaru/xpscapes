import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto'
import {
  parseAndCheckNodeRegistry as checkRegistry,
  type NodeRegistryDocument,
  type NodeRegistryEntry,
} from '@xpscapes/protocol/node/registry'
import { decodeRecord } from '@xpscapes/protocol/record'
import {
  effectiveRegistryDeadline,
  loadBootstrapHex,
  noRootText,
  ROOT_BOOTSTRAP,
  roleOf,
  usableText,
  type Expiry,
  type RootRef,
  type ScopeCheck,
  type ScopeCheckpoint,
  type ScopeCode,
} from '@xpscapes/protocol/scope'
import {
  MAX_PROOF,
  OFFICIAL_REGISTRY_BRANCH,
  OFFICIAL_REGISTRY_PROJECT,
  officialRegistryTrust,
  trustFromJson,
  trustFromRoot,
  type OfficialRegistryTrustResult,
} from '@xpscapes/scape-core/proof'
import { ScopeVerificationError, VaultHttpError } from '../../../lib/security.ts'

export type { NodeRegistryDocument, NodeRegistryEntry, RegistryCheckResult } from '@xpscapes/protocol/node/registry'

/** Built-in root bootstrap pinned directly from `@xpscapes/protocol/scope`. */
export const VAULT_ROOT_BOOTSTRAP: string | null = ROOT_BOOTSTRAP

export const NODE_KEY_PREFIX = 'nodekey1:'
export const NODE_KEY_RE = /^nodekey1:[0-9a-f]{64}$/
export const NODE_CHALLENGE_DOMAIN = 'xpscapes-node-challenge@1\0'
const ISO_TIME_RE = /T.*(?:Z|[+-][0-9]{2}:[0-9]{2})$/
const STMT_ID_RE = /^stmt1:[0-9a-f]{64}$/
const EXACT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export type ScopedRegistryCheckResult =
  | {
      readonly status: 'active'
      readonly registry: NodeRegistryDocument
      readonly activeNodes: readonly NodeRegistryEntry[]
      readonly deadlineMs: number
      readonly effectiveExpires: string
    }
  | {
      readonly status: 'expired'
      readonly code: 'D-EXPIRED' | 'D-USABLE'
      readonly registry: NodeRegistryDocument
      readonly reason: string
      readonly deadlineMs: number
      readonly effectiveExpires: string
      readonly expiredAt: string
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

function formatUtcIso(ms: number): string {
  return new Date(ms).toISOString().replace('.000Z', 'Z')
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

/**
 * Checks a decoded `statements/nodes.json` document: enforces inner 180-day and 15-minute rules,
 * requires a valid `operatorStatement` on every node entry, and computes the single deadline via
 * `effectiveRegistryDeadline(usableUntil, registry, entry)`.
 */
export function parseAndCheckNodeRegistry(
  raw: unknown,
  now = new Date(),
  usableUntil: string | null = null,
): ScopedRegistryCheckResult {
  let result
  try {
    result = checkRegistry(raw, now)
  } catch (error) {
    throw new VaultHttpError(400, error instanceof Error ? error.message : 'Invalid node registry.')
  }

  for (const entry of result.registry.nodes) {
    if (typeof entry.operatorStatement !== 'string' || !STMT_ID_RE.test(entry.operatorStatement)) {
      throw new VaultHttpError(400, 'Every node registry entry must include a valid operatorStatement stmt1 ID.')
    }
  }

  const nowMs = now.getTime()
  const deadlineMs = effectiveRegistryDeadline(usableUntil, result.registry)
  const effectiveExpires = formatUtcIso(deadlineMs)

  if (nowMs >= deadlineMs) {
    const scopeEnded = usableUntil !== null && Date.parse(usableUntil) <= nowMs
    if (scopeEnded) {
      return {
        status: 'expired',
        code: 'D-USABLE',
        registry: result.registry,
        reason: usableText(usableUntil),
        deadlineMs,
        effectiveExpires,
        expiredAt: usableUntil,
      }
    }
    return {
      status: 'expired',
      code: 'D-EXPIRED',
      registry: result.registry,
      reason: `Node registry expired at ${result.registry.expires}. Get a new signed registry.`,
      deadlineMs,
      effectiveExpires,
      expiredAt: formatUtcIso(Date.parse(result.registry.expires)),
    }
  }

  const activeNodes: NodeRegistryEntry[] = []
  for (const entry of result.registry.nodes) {
    const sinceMs = Date.parse(entry.since)
    const entryDeadlineMs = effectiveRegistryDeadline(usableUntil, result.registry, entry)
    if (sinceMs <= nowMs && nowMs < entryDeadlineMs) {
      activeNodes.push(entry)
    }
  }

  if (activeNodes.length === 0) {
    const endedEntries = result.registry.nodes
      .map((entry) => effectiveRegistryDeadline(usableUntil, result.registry, entry))
      .filter((ms) => ms <= nowMs)
    const expiredAtMs = endedEntries.length > 0 ? Math.max(...endedEntries) : deadlineMs
    return {
      status: 'expired',
      code: 'D-EXPIRED',
      registry: result.registry,
      reason: 'No entry in this registry is active at the selected time.',
      deadlineMs,
      effectiveExpires,
      expiredAt: formatUtcIso(expiredAtMs),
    }
  }

  return {
    status: 'active',
    registry: result.registry,
    activeNodes,
    deadlineMs,
    effectiveExpires,
  }
}

/**
 * Decodes and validates `statements/nodes.json` from an already-verified scoped `.scape` package.
 * Enforces the 2 MiB size cap and strict UTF-8 decoding before `JSON.parse`.
 */
export function readScopedNodeRegistryFile(
  file: Uint8Array | undefined,
  sequence: number,
  now: Date,
  usableUntil: string | null,
): ScopedRegistryCheckResult {
  if (!file) {
    throw new VaultHttpError(400, 'Signed node registry package is missing statements/nodes.json.')
  }
  if (file.byteLength > MAX_PROOF) {
    throw new VaultHttpError(400, 'The statements/nodes.json file exceeds 2 MiB.')
  }
  let document: unknown
  try {
    document = JSON.parse(EXACT_UTF8.decode(file)) as unknown
  } catch {
    throw new VaultHttpError(400, 'Malformed JSON in statements/nodes.json.')
  }
  const result = parseAndCheckNodeRegistry(document, now, usableUntil)
  if (result.registry.sequence !== sequence) {
    throw new VaultHttpError(
      400,
      `Node registry inner sequence (${result.registry.sequence}) does not match signed release sequence (${sequence}).`,
    )
  }
  return result
}

/**
 * Builds the starting scoped trust JSON for a registry scope strictly from the pinned root bootstrap.
 * Uses `officialRegistryTrust` directly for `registry:xpscapes` / `main`.
 */
export async function guardRegistryTrust(
  savedTrustJson: string | null | undefined,
  project: string,
  branch: string,
  bootstrapHex: string | null = VAULT_ROOT_BOOTSTRAP,
): Promise<OfficialRegistryTrustResult> {
  if (roleOf(project) !== 'registry' || branch !== OFFICIAL_REGISTRY_BRANCH) {
    throw new ScopeVerificationError(403, {
      code: 'D-ROLE',
      checkStatus: 'invalid',
      reason: `A node registry must use a registry:<name> project on branch ${OFFICIAL_REGISTRY_BRANCH}.`,
    })
  }
  if (bootstrapHex === null) {
    throw new ScopeVerificationError(422, {
      code: 'D-NO-ROOT',
      checkStatus: 'cannot-verify',
      reason: noRootText(project),
      need: [],
    })
  }
  if (project === OFFICIAL_REGISTRY_PROJECT && branch === OFFICIAL_REGISTRY_BRANCH) {
    return officialRegistryTrust(savedTrustJson, bootstrapHex)
  }
  const loaded = await loadBootstrapHex(bootstrapHex)
  const expectedRoot: RootRef = {
    project: loaded.pin.project,
    branch: loaded.pin.branch,
    chain: loaded.pin.first.id,
  }
  const fresh = await trustFromRoot(bootstrapHex, project, branch)
  if (savedTrustJson === null || savedTrustJson === undefined) return { trust: fresh, ignored: null }
  if (typeof savedTrustJson !== 'string' || Buffer.byteLength(savedTrustJson, 'utf8') > MAX_PROOF) {
    return { trust: fresh, ignored: `The saved trust file for ${project} ${branch} was ignored.` }
  }
  try {
    const saved = await trustFromJson(savedTrustJson)
    if (
      saved.project !== project ||
      saved.branch !== branch ||
      saved.root === null ||
      saved.root.project !== expectedRoot.project ||
      saved.root.branch !== expectedRoot.branch ||
      saved.root.chain !== expectedRoot.chain ||
      saved.policy.id !== loaded.pin.first.id
    ) {
      return {
        trust: fresh,
        ignored: `The saved trust file for ${project} ${branch} did not match the pinned root and was ignored.`,
      }
    }
    return { trust: savedTrustJson, ignored: null }
  } catch (error) {
    return {
      trust: fresh,
      ignored: `The saved trust file for ${project} ${branch} was ignored: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

export function isExpiryScopeCode(code: ScopeCode): boolean {
  return code === 'D-EXPIRED' || code === 'D-NO-HEAD' || code === 'D-ENDED' || code === 'D-USABLE'
}

export function httpStatusForScopeCheck(check: Exclude<ScopeCheck, { status: 'verified' }>): number {
  if (check.status === 'conflict') return 409
  if (check.status === 'cannot-verify') return 422
  if (check.code === 'D-FORK' || check.code === 'D-STALE') return 409
  return 403
}

export function expiryForScopeCheck(
  check: Exclude<ScopeCheck, { status: 'verified' }>,
  project: string,
  branch: string,
  root: RootRef,
  fallbackCheckpoint: ScopeCheckpoint | null,
): Expiry | null {
  if (check.status === 'cannot-verify' && check.expiry !== undefined) {
    return check.expiry
  }
  if (isExpiryScopeCode(check.code)) {
    return {
      role: 'registry',
      project,
      branch,
      root,
      expiredAt: null,
      checkpoint: fallbackCheckpoint,
    }
  }
  return null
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
