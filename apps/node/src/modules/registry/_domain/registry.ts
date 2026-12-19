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

export type { NodeRegistryDocument, NodeRegistryEntry, RegistryCheckResult } from '@xpscapes/protocol/node/registry'

export type VerifiedNodeRegistryRelease = RegistryCheckResult & {
  readonly releaseId: string
  readonly releaseSequence: number
  readonly manifest: string
}

// Only the node process can opt in to plain HTTP for a private network.
const serverOrigins = { allowPlainHttp: true }
export function parseAndCheckNodeRegistry(raw: unknown, now = new Date()): RegistryCheckResult {
  return checkRegistry(raw, now, serverOrigins)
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
