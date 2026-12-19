import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto'
import type { LogState } from '@xpscapes/protocol/keylog'
import { decodeRecord } from '@xpscapes/protocol/record'
import {
  firstSteps,
  verifyRelease,
  type OwnerPolicy,
  type Release,
  type ReleaseSignature,
} from '@xpscapes/protocol/release'
import {
  parseAndCheckNodeRegistry as checkRegistry,
  readRegistryFile,
  type RegistryCheckResult,
} from '@xpscapes/protocol/node/registry'
import { unpack } from '@xpscapes/scape-core/package'
import { VaultHttpError } from '../../../lib/security.ts'

export type { NodeRegistryDocument, NodeRegistryEntry, RegistryCheckResult } from '@xpscapes/protocol/node/registry'

export const NODE_KEY_PREFIX = 'nodekey1:'
export const NODE_KEY_RE = /^nodekey1:[0-9a-f]{64}$/
export const NODE_CHALLENGE_DOMAIN = 'xpscapes-node-challenge@1\0'
const ISO_TIME_RE = /T.*(?:Z|[+-][0-9]{2}:[0-9]{2})$/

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

function checkedRegistry(read: () => RegistryCheckResult) {
  try {
    return read()
  } catch (error) {
    throw new VaultHttpError(400, error instanceof Error ? error.message : 'Invalid node registry.')
  }
}

export function parseAndCheckNodeRegistry(raw: unknown, now = new Date()): RegistryCheckResult {
  return checkedRegistry(() => checkRegistry(raw, now))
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
    // The node registry has no changes of owners: the walk is the first policy alone.
    steps: firstSteps(input.policy),
    checkpoint: input.checkpoint && { ...input.checkpoint, rotation: null, segment: null },
  })
  if (check.status !== 'verified' || !check.id || !check.manifest) {
    throw new VaultHttpError(
      403,
      `Signed node registry verification failed (${check.status}): ${check.reason ?? 'invalid proof'}`,
    )
  }
  if (input.checkpoint && check.freshness !== 'same' && check.freshness !== 'next' && check.freshness !== 'resolved') {
    throw new VaultHttpError(409, `Signed node registry rejected (${check.freshness}) against stored checkpoint.`)
  }
  const claim = decodeRecord(input.releaseRecordBytes) as unknown as Release
  const unpacked = await unpack(input.packageBytes, check.manifest)
  const result = checkedRegistry(() =>
    readRegistryFile(unpacked.files.get('statements/nodes.json'), claim.sequence, input.now ?? new Date()),
  )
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
