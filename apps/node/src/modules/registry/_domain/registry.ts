import type { LogState } from '@xpscapes/protocol/keylog'
import { decodeRecord } from '@xpscapes/protocol/record'
import {
  decodeRelease,
  firstSteps,
  verifyRelease,
  type OwnerPolicy,
  type Release,
  type ReleaseSignature,
} from '@xpscapes/protocol/release'
import {
  effectiveRegistryDeadline,
  followScope,
  mayKeep,
  roleOf,
  verifyScoped,
  type HeadFile,
  type ScopeCheck,
  type ScopeCheckpoint,
} from '@xpscapes/protocol/scope'
import {
  parseAndCheckNodeRegistry as checkRegistry,
  readRegistryFile,
  type NodeRegistryDocument,
  type NodeRegistryEntry,
  type RegistryCheckResult,
} from '@xpscapes/protocol/node/registry'
import { unpack } from '@xpscapes/scape-core/package'

export type { NodeRegistryDocument, NodeRegistryEntry, RegistryCheckResult } from '@xpscapes/protocol/node/registry'

export type VerifiedNodeRegistryRelease = RegistryCheckResult & {
  readonly releaseId: string
  readonly releaseSequence: number
  readonly manifest: string
}

export type VerifiedScopedNodeRegistryRelease = (
  | {
      readonly status: 'active'
      readonly registry: NodeRegistryDocument
      readonly activeNodes: readonly NodeRegistryEntry[]
    }
  | {
      readonly status: 'expired'
      readonly registry: NodeRegistryDocument
      readonly reason: string
    }
) & {
  readonly releaseId: string
  readonly releaseSequence: number
  readonly manifest: string
  readonly checkpoint: ScopeCheckpoint
  readonly usableUntil: string | null
  readonly deadlineMs: number
}

export class ScopedRegistryError extends Error {
  readonly check: ScopeCheck

  constructor(check: ScopeCheck) {
    super(
      `Scoped node registry verification failed (${check.status}${check.status !== 'verified' ? ` ${check.code}` : ''}): ${check.status !== 'verified' ? check.reason : 'expired'}`,
    )
    this.name = 'ScopedRegistryError'
    this.check = check
  }
}

// Only the node process can opt in to plain HTTP for a private network.
const serverOrigins = { allowPlainHttp: true }
export function parseAndCheckNodeRegistry(raw: unknown, now = new Date()): RegistryCheckResult {
  return checkRegistry(raw, now, serverOrigins)
}

/**
 * Re-evaluates a verified scoped Node Registry against `effectiveRegistryDeadline` at a given instant `now`.
 * Callers must check this at each use of a cached registry.
 */
export function checkScopedRegistryAtUse(
  verified: VerifiedScopedNodeRegistryRelease,
  now: Date,
): VerifiedScopedNodeRegistryRelease {
  const nowMs = now.getTime()
  if (!Number.isFinite(nowMs)) {
    throw new Error('Invalid time for checking the scoped node registry.')
  }
  const deadlineMs = effectiveRegistryDeadline(verified.usableUntil, verified.registry)
  if (nowMs >= deadlineMs) {
    return {
      status: 'expired',
      registry: verified.registry,
      reason: `Node registry deadline passed at ${new Date(deadlineMs).toISOString()}. Verify again.`,
      releaseId: verified.releaseId,
      releaseSequence: verified.releaseSequence,
      manifest: verified.manifest,
      checkpoint: verified.checkpoint,
      usableUntil: verified.usableUntil,
      deadlineMs,
    }
  }
  const activeNodes: NodeRegistryEntry[] = []
  for (const entry of verified.registry.nodes) {
    const sinceMs = Date.parse(entry.since)
    const entryDeadlineMs = effectiveRegistryDeadline(verified.usableUntil, verified.registry, entry)
    if (sinceMs <= nowMs && nowMs < entryDeadlineMs) {
      activeNodes.push(entry)
    }
  }
  if (activeNodes.length === 0) {
    return {
      status: 'expired',
      registry: verified.registry,
      reason: 'No entry in this registry is active at the selected time.',
      releaseId: verified.releaseId,
      releaseSequence: verified.releaseSequence,
      manifest: verified.manifest,
      checkpoint: verified.checkpoint,
      usableUntil: verified.usableUntil,
      deadlineMs,
    }
  }
  return {
    status: 'active',
    registry: verified.registry,
    activeNodes,
    releaseId: verified.releaseId,
    releaseSequence: verified.releaseSequence,
    manifest: verified.manifest,
    checkpoint: verified.checkpoint,
    usableUntil: verified.usableUntil,
    deadlineMs,
  }
}

/**
 * Cryptographically verifies a scoped Node Registry `.scape` release (`registry:<name>` / `main`)
 * under a pinned root:
 * 1. Enforces `expectedProject` (`registry:<name>`) and `expectedBranch` (`main`).
 * 2. Runs `followScope` + `verifyScoped` with `now` and checks `mayKeep(check, now)`.
 * 3. `unpack(packageBytes, manifest)` verifying exact SHA-256 package manifest digest.
 * 4. Reads `statements/nodes.json` (180-day window, 15-minute future `issued` skew, sequence match),
 *    requires `operatorStatement` on every node entry, and computes deadlines via `effectiveRegistryDeadline`.
 */
export async function verifyScopedNodeRegistryRelease(input: {
  readonly packageBytes: Uint8Array<ArrayBuffer>
  readonly releaseRecordBytes: Uint8Array
  readonly signatures: readonly ReleaseSignature[]
  readonly pin: { readonly project: string; readonly branch: string; readonly first: OwnerPolicy }
  readonly records: readonly Uint8Array[]
  readonly heads: readonly HeadFile[]
  readonly logs: ReadonlyMap<string, LogState>
  readonly expectedProject: string
  readonly expectedBranch: string
  readonly checkpoint?: ScopeCheckpoint | null
  readonly held?: readonly Uint8Array[]
  readonly later?: readonly Uint8Array[]
  readonly follow?: readonly string[]
  readonly now: Date
}): Promise<VerifiedScopedNodeRegistryRelease> {
  if (typeof input.expectedProject !== 'string' || roleOf(input.expectedProject) !== 'registry') {
    throw new Error('Scoped node registry requires expectedProject with role registry:<name>.')
  }
  if (input.expectedBranch !== 'main') {
    throw new Error('Scoped node registry requires expectedBranch to be main.')
  }
  const nowMs = input.now.getTime()
  if (!Number.isFinite(nowMs)) {
    throw new Error('Invalid time for checking the scoped node registry.')
  }

  const walk = await followScope({
    pin: input.pin,
    records: input.records,
    heads: input.heads,
    logs: input.logs,
    project: input.expectedProject,
    branch: input.expectedBranch,
    follow: input.follow ?? [],
  })
  const check = await verifyScoped(input.releaseRecordBytes, input.signatures, walk, {
    checkpoint: input.checkpoint ?? null,
    now: input.now,
    held: input.held ?? [],
    later: input.later ?? [],
    expected: { project: input.expectedProject, branch: input.expectedBranch },
  })
  if (check.status !== 'verified') {
    throw new ScopedRegistryError(check)
  }
  if (!mayKeep(check, input.now)) {
    throw new Error(`Scoped node registry verification window ended at ${check.usableUntil ?? 'now'}. Verify again.`)
  }

  const claim = decodeRelease(input.releaseRecordBytes)
  if (claim.project !== input.expectedProject) {
    throw new Error(`Signed node registry project mismatch: expected ${input.expectedProject}, got ${claim.project}.`)
  }
  if (claim.branch !== input.expectedBranch) {
    throw new Error(`Signed node registry branch mismatch: expected ${input.expectedBranch}, got ${claim.branch}.`)
  }

  const unpacked = await unpack(input.packageBytes, claim.manifest)
  const result = readRegistryFile(unpacked.files.get('statements/nodes.json'), claim.sequence, input.now, serverOrigins)
  for (const entry of result.registry.nodes) {
    if (!entry.operatorStatement) {
      throw new Error(`Node registry entry ${entry.nodeKey} is missing required operatorStatement.`)
    }
  }

  const base: VerifiedScopedNodeRegistryRelease =
    result.status === 'active'
      ? {
          status: 'active',
          registry: result.registry,
          activeNodes: result.activeNodes,
          releaseId: check.checkpoint.id,
          releaseSequence: claim.sequence,
          manifest: claim.manifest,
          checkpoint: check.checkpoint,
          usableUntil: check.usableUntil,
          deadlineMs: effectiveRegistryDeadline(check.usableUntil, result.registry),
        }
      : {
          status: 'expired',
          registry: result.registry,
          reason: result.reason,
          releaseId: check.checkpoint.id,
          releaseSequence: claim.sequence,
          manifest: claim.manifest,
          checkpoint: check.checkpoint,
          usableUntil: check.usableUntil,
          deadlineMs: effectiveRegistryDeadline(check.usableUntil, result.registry),
        }

  return checkScopedRegistryAtUse(base, input.now)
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
    // The node registry has no changes of owners: the walk is the first policy alone.
    steps: firstSteps(input.policy),
    checkpoint: input.checkpoint && { ...input.checkpoint, rotation: null, segment: null },
  })
  if (check.status !== 'verified' || !check.id || !check.manifest) {
    throw new Error(`Signed node registry verification failed (${check.status}): ${check.reason ?? 'invalid proof'}`)
  }
  if (input.checkpoint && check.freshness !== 'same' && check.freshness !== 'next' && check.freshness !== 'resolved') {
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
  const result = readRegistryFile(
    unpacked.files.get('statements/nodes.json'),
    claim.sequence,
    input.now ?? new Date(),
    serverOrigins,
  )
  return {
    ...result,
    releaseId: check.id,
    releaseSequence: claim.sequence,
    manifest: check.manifest,
  }
}
