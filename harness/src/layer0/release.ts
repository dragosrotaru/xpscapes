/**
 * Layer 0 Signed Release Record, Branch Authority Policy & Conflict/Fast-Forward Evaluator.
 *
 * Implements the Q3 release authority invariants from docs/master-plan.md:
 *   - Immutable signed release records travel identically inside Git or an offline `.scape` package.
 *   - Git commit IDs carry explicit hash algorithm tags ('sha1' | 'sha256') as locators only.
 *   - Monotonic `policyVersion` blocks policy rollback (gittuf CVE-2026-44544 class).
 *   - Distinct human `person` approvers required (2nd device of 1 person or agent cannot fulfill 2-of-2).
 *   - Contradictions, split views, and TUF fast-forward resets require a threshold-approved resolution
 *     satisfying the LAST ACCEPTED ownership policy and naming BOTH competing tips.
 *   - External pins (`pinned`) are explicitly distinct from cryptographically verified releases (`verified`).
 */
import {
  cInt,
  cList,
  cNull,
  cRecord,
  cStr,
  decodeCanonical,
  encodeCanonical,
  readCanonicalRecord,
  statementId,
  type CanonicalValue,
} from './canonical.ts'
import type { SignatureCheckOutcome } from './envelope.ts'

export type GitHashAlgorithm = 'sha1' | 'sha256'

export interface GitCommitLocator {
  readonly algorithm: GitHashAlgorithm
  readonly id: string
}

export interface ReleaseSignerRef {
  readonly person: string
  readonly keylogHead: string
}

export interface ReleaseRecord {
  readonly project: string
  readonly branchId: string
  readonly commit: GitCommitLocator
  readonly manifest: string
  readonly previous: string | null
  readonly sequence: bigint
  readonly policyId: string
  readonly policyVersion: bigint
  readonly signers: readonly ReleaseSignerRef[]
  readonly suites: readonly string[]
  readonly resolves?: readonly [string, string]
}

export interface OwnershipPolicy {
  readonly policyId: string
  readonly policyVersion: bigint
  readonly owners: readonly string[]
  readonly threshold: number
  readonly requiredSuites: readonly string[]
}

export interface BranchCheckpoint {
  readonly branchId: string
  readonly releaseId: string
  readonly sequence: bigint
  readonly manifest: string
  readonly policy: OwnershipPolicy
}

export type ReleaseFreshness = 'newer-than-checkpoint' | 'same' | 'unknown' | 'rollback' | 'conflict'

export interface ReleaseEvaluation {
  readonly status: SignatureCheckOutcome
  readonly freshness: ReleaseFreshness
  readonly releaseId: string
  readonly manifest: string
  readonly release?: ReleaseRecord
  readonly competingTips?: readonly [string, string]
  readonly reason?: string
}

export interface ExternalPin {
  readonly state: 'pinned'
  readonly manifest: string
  readonly how: string
}

const SHA1_RE = /^[0-9a-f]{40}$/
const SHA256_RE = /^[0-9a-f]{64}$/
const MANIFEST_RE = /^sha256:[0-9a-f]{64}$/

export function pinManifest(manifest: string, how: string): ExternalPin {
  if (!MANIFEST_RE.test(manifest)) throw new Error('External pin requires a sha256:<hex> manifest digest.')
  if (!how.trim()) throw new Error('External pin requires a non-empty provenance description.')
  return { state: 'pinned', manifest, how: how.trim() }
}

function validateReleaseRecord(record: ReleaseRecord): void {
  if (!record.project) throw new Error('Release record requires project ID.')
  if (!record.branchId) throw new Error('Release record requires stable branchId.')
  if (record.commit.algorithm === 'sha1' && !SHA1_RE.test(record.commit.id))
    throw new Error('Invalid sha1 Git commit locator.')
  if (record.commit.algorithm === 'sha256' && !SHA256_RE.test(record.commit.id))
    throw new Error('Invalid sha256 Git commit locator.')
  if (!MANIFEST_RE.test(record.manifest)) throw new Error('Release manifest must be sha256:<64-hex>.')
  if (record.sequence < 1n) throw new Error('Release sequence must be >= 1.')
  if (record.sequence === 1n && record.previous !== null) throw new Error('Sequence 1 release must have previous=null.')
  if (record.sequence > 1n && !record.previous && !record.resolves)
    throw new Error('Sequence > 1 release must name previous or resolves.')
  if (!record.policyId || record.policyVersion < 1n)
    throw new Error('Release policyId and policyVersion >= 1 required.')
  if (record.signers.length === 0) throw new Error('Release record requires at least one signer.')
  if (record.suites.length === 0) throw new Error('Release record requires at least one suite.')
}

export function releaseToCanonical(record: ReleaseRecord): CanonicalValue {
  validateReleaseRecord(record)
  const sortedSigners = record.signers
    .toSorted((a, b) => (a.person < b.person ? -1 : a.person > b.person ? 1 : 0))
    .map((s) => cRecord('signer', { keylogHead: cStr(s.keylogHead), person: cStr(s.person) }))
  const sortedSuites = record.suites.toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map(cStr)
  const fields: Record<string, CanonicalValue> = {
    branchId: cStr(record.branchId),
    commit: cRecord('commit', { algorithm: cStr(record.commit.algorithm), id: cStr(record.commit.id) }),
    manifest: cStr(record.manifest),
    policyId: cStr(record.policyId),
    policyVersion: cInt(record.policyVersion),
    previous: record.previous === null ? cNull() : cStr(record.previous),
    project: cStr(record.project),
    sequence: cInt(record.sequence),
    signers: cList(sortedSigners),
    suites: cList(sortedSuites),
  }
  if (record.resolves) {
    const [a, b] = record.resolves
    if (!a || !b || a === b) throw new Error('Resolution must name two distinct competing release tips.')
    const ordered = a < b ? [a, b] : [b, a]
    fields.resolves = cList([cStr(ordered[0]!), cStr(ordered[1]!)])
  }
  return cRecord('release@1', fields)
}

export async function encodeReleaseRecord(record: ReleaseRecord): Promise<{ bytes: Uint8Array; releaseId: string }> {
  const bytes = encodeCanonical(releaseToCanonical(record))
  return { bytes, releaseId: await statementId(bytes) }
}

function expectStr(v: CanonicalValue | undefined, name: string): string {
  if (!v || v.kind !== 'str') throw new Error(`Expected string field "${name}".`)
  return v.value
}

function expectInt(v: CanonicalValue | undefined, name: string): bigint {
  if (!v || v.kind !== 'int') throw new Error(`Expected int64 field "${name}".`)
  return v.value
}

export async function decodeReleaseRecord(bytes: Uint8Array): Promise<{ record: ReleaseRecord; releaseId: string }> {
  const root = decodeCanonical(bytes)
  const { fields } = readCanonicalRecord(root, 'release@1')
  const commitVal = fields.get('commit')
  if (!commitVal) throw new Error('Missing commit field.')
  const commitFields = readCanonicalRecord(commitVal, 'commit').fields
  const algorithm = expectStr(commitFields.get('algorithm'), 'commit.algorithm')
  if (algorithm !== 'sha1' && algorithm !== 'sha256') throw new Error(`Unsupported Git hash algorithm "${algorithm}".`)
  const commitId = expectStr(commitFields.get('id'), 'commit.id')

  const prevVal = fields.get('previous')
  const previous = prevVal?.kind === 'null' ? null : expectStr(prevVal, 'previous')

  const signersVal = fields.get('signers')
  if (!signersVal || signersVal.kind !== 'list') throw new Error('Expected signers list.')
  const signers: ReleaseSignerRef[] = signersVal.items.map((item) => {
    const sf = readCanonicalRecord(item, 'signer').fields
    return {
      person: expectStr(sf.get('person'), 'signer.person'),
      keylogHead: expectStr(sf.get('keylogHead'), 'signer.keylogHead'),
    }
  })

  const suitesVal = fields.get('suites')
  if (!suitesVal || suitesVal.kind !== 'list') throw new Error('Expected suites list.')
  const suites = suitesVal.items.map((s) => expectStr(s, 'suite'))

  let resolves: readonly [string, string] | undefined
  const resVal = fields.get('resolves')
  if (resVal) {
    if (resVal.kind !== 'list' || resVal.items.length !== 2) throw new Error('Expected 2-element resolves list.')
    resolves = [expectStr(resVal.items[0], 'resolves[0]'), expectStr(resVal.items[1], 'resolves[1]')]
  }

  const record: ReleaseRecord = {
    project: expectStr(fields.get('project'), 'project'),
    branchId: expectStr(fields.get('branchId'), 'branchId'),
    commit: { algorithm, id: commitId },
    manifest: expectStr(fields.get('manifest'), 'manifest'),
    previous,
    sequence: expectInt(fields.get('sequence'), 'sequence'),
    policyId: expectStr(fields.get('policyId'), 'policyId'),
    policyVersion: expectInt(fields.get('policyVersion'), 'policyVersion'),
    signers,
    suites,
    ...(resolves ? { resolves } : {}),
  }
  validateReleaseRecord(record)
  return { record, releaseId: await statementId(bytes) }
}

/**
 * Evaluate a verified release candidate against the last accepted ownership policy and branch checkpoint.
 * Caller passes the verified human Person IDs resolved from detached signatures (excluding agents & duplicate devices).
 */
export async function evaluateRelease(
  recordBytes: Uint8Array,
  context: {
    readonly verifiedHumanApprovers: readonly string[]
    readonly verifiedSuites: readonly string[]
    readonly acceptedPolicy: OwnershipPolicy
    readonly checkpoint: BranchCheckpoint | null
    readonly expectedManifest?: string
    readonly expectedSourceCommit?: GitCommitLocator
  },
): Promise<ReleaseEvaluation> {
  let decoded: { record: ReleaseRecord; releaseId: string }
  try {
    decoded = await decodeReleaseRecord(recordBytes)
  } catch (err) {
    return {
      status: 'invalid',
      freshness: 'unknown',
      releaseId: await statementId(recordBytes),
      manifest: '',
      reason: err instanceof Error ? err.message : String(err),
    }
  }
  const { record, releaseId } = decoded

  // Package / source consistency checks
  if (context.expectedManifest && record.manifest !== context.expectedManifest) {
    return {
      status: 'invalid',
      freshness: 'unknown',
      releaseId,
      manifest: record.manifest,
      reason: `Manifest digest mismatch: package has ${context.expectedManifest}, release names ${record.manifest}.`,
    }
  }
  if (
    context.expectedSourceCommit &&
    (record.commit.algorithm !== context.expectedSourceCommit.algorithm ||
      record.commit.id !== context.expectedSourceCommit.id)
  ) {
    return {
      status: 'invalid',
      freshness: 'unknown',
      releaseId,
      manifest: record.manifest,
      reason: 'Contradiction between release source commit and claimed package reference.',
    }
  }

  // Required suites check
  const suiteSet = new Set(context.verifiedSuites)
  for (const req of context.acceptedPolicy.requiredSuites) {
    if (!suiteSet.has(req) || !record.suites.includes(req)) {
      return {
        status: 'invalid',
        freshness: 'unknown',
        releaseId,
        manifest: record.manifest,
        reason: `Missing required suite "${req}".`,
      }
    }
  }

  // Policy rollback guard (monotonic policyVersion)
  if (record.policyVersion < context.acceptedPolicy.policyVersion) {
    return {
      status: 'invalid',
      freshness: 'rollback',
      releaseId,
      manifest: record.manifest,
      reason: `Policy rollback rejected: candidate version ${record.policyVersion} < accepted ${context.acceptedPolicy.policyVersion}.`,
    }
  }

  // Policy threshold sanity check (threshold must be >= 1)
  if (
    !Number.isInteger(context.acceptedPolicy.threshold) ||
    context.acceptedPolicy.threshold < 1 ||
    context.acceptedPolicy.threshold > context.acceptedPolicy.owners.length
  ) {
    return {
      status: 'invalid',
      freshness: 'unknown',
      releaseId,
      manifest: record.manifest,
      reason: 'Ownership policy threshold must be between 1 and owners.length.',
    }
  }

  // Distinct authorized human approvers check against LAST ACCEPTED policy threshold
  const ownerSet = new Set(context.acceptedPolicy.owners)
  const declaredSigners = new Set(record.signers.map((s) => s.person))
  const distinctAuthorized = new Set<string>()
  for (const approver of context.verifiedHumanApprovers) {
    if (ownerSet.has(approver) && declaredSigners.has(approver)) distinctAuthorized.add(approver)
  }
  if (distinctAuthorized.size < context.acceptedPolicy.threshold) {
    return {
      status: 'invalid',
      freshness: 'unknown',
      releaseId,
      manifest: record.manifest,
      reason: `Threshold not met: need ${context.acceptedPolicy.threshold} distinct authorized human owner(s), got ${distinctAuthorized.size}.`,
    }
  }

  const cp = context.checkpoint
  if (!cp) {
    return {
      status: 'verified',
      freshness: 'unknown',
      releaseId,
      manifest: record.manifest,
      release: record,
    }
  }

  if (record.branchId !== cp.branchId) {
    return {
      status: 'invalid',
      freshness: 'conflict',
      releaseId,
      manifest: record.manifest,
      reason: `Branch ID mismatch: checkpoint is "${cp.branchId}", candidate is "${record.branchId}".`,
    }
  }

  if (releaseId === cp.releaseId) {
    return { status: 'verified', freshness: 'same', releaseId, manifest: record.manifest, release: record }
  }

  // Explicit conflict / fast-forward resolution naming both competing tips (must satisfy full policy threshold above!)
  if (record.resolves) {
    const namesCheckpoint = record.resolves.includes(cp.releaseId)
    if (!namesCheckpoint) {
      return {
        status: 'invalid',
        freshness: 'conflict',
        releaseId,
        manifest: record.manifest,
        competingTips: [cp.releaseId, releaseId],
        reason: 'Resolution record must name the last accepted checkpoint tip alongside the competing tip.',
      }
    }
    return {
      status: 'verified',
      freshness: 'newer-than-checkpoint',
      releaseId,
      manifest: record.manifest,
      release: record,
    }
  }

  if (record.sequence <= cp.sequence) {
    return {
      status: 'invalid',
      freshness: 'rollback',
      releaseId,
      manifest: record.manifest,
      competingTips: [cp.releaseId, releaseId],
      reason: `Rollback or competing fork detected: sequence ${record.sequence} <= checkpoint ${cp.sequence}.`,
    }
  }

  if (record.previous !== cp.releaseId || record.sequence !== cp.sequence + 1n) {
    return {
      status: 'invalid',
      freshness: 'conflict',
      releaseId,
      manifest: record.manifest,
      competingTips: [cp.releaseId, releaseId],
      reason: `Broken or competing release chain: expected previous=${cp.releaseId} at seq=${cp.sequence + 1n}.`,
    }
  }

  return {
    status: 'verified',
    freshness: 'newer-than-checkpoint',
    releaseId,
    manifest: record.manifest,
    release: record,
  }
}
