import { decodeRecord } from '@xpscapes/protocol/record'
import { keyLine } from '@xpscapes/protocol/keylog'
import { readPublicKey, verifySignature, XPSCAPES_APPLICATION } from '@xpscapes/protocol/sshsig'
import { allRepoBranches, type StoredRepoMeta } from '../../repos/_domain/policy.ts'
import {
  RELEASE_NAMESPACE,
  MAX_RELEASE_BYTES,
  MAX_RELEASE_SIGNATURES,
  type OwnerPolicy,
  type Release,
  type ReleaseSignature,
} from '@xpscapes/protocol/release'
import { decodeBase64Strict, HttpError } from '../../../lib/http.ts'
import type { WireSignedEntry } from '../../identities/_domain/identity.ts'

export const HEX64_RE = /^[0-9a-f]{64}$/
export const MAX_WIRE_LATER = 4096

export type WireProof = {
  readonly bytes: string
  readonly signatures: readonly ReleaseSignature[]
}

export type ParsedProof = {
  readonly wire: WireProof
  readonly recordBytes: Uint8Array<ArrayBuffer>
  readonly signatures: readonly ReleaseSignature[]
}

export type StoredReleaseEntry = {
  readonly id: string
  readonly releaseHex: string
  readonly policy: string
  readonly rotation: string | null
  readonly segment?: string | null
  readonly sequence: number
  readonly previous: string | null
  readonly branch: string
  readonly releaseBranch: string
  readonly project: string
  readonly manifest: string
  readonly manifestHex: string
  readonly commit: { readonly algorithm: 'sha1' | 'sha256'; readonly id: string }
  readonly sourceTree?: string
  readonly title: string
  readonly scapeBytes: number
  readonly scapeUrl: string
  readonly proofUrl: string
  readonly trustUrl: string
  readonly expressions: readonly string[]
  readonly publishedAt: string
}

export type StoredRepoReleases = {
  readonly repo: string
  readonly latest: StoredReleaseEntry | null
  readonly releases: readonly StoredReleaseEntry[]
  /** Inactive index rows preserved by the local operator. Never serve these as releases. */
  readonly rewound?: readonly StoredReleaseEntry[]
}

export function validateHex64(value: string, label: string): string {
  if (!HEX64_RE.test(value)) {
    throw new HttpError(400, `${label} must be 64 lowercase hex characters.`)
  }
  return value
}

export function parseWireProof(input: unknown): ParsedProof {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'Proof must be a JSON object with bytes and signatures.')
  }
  const obj = input as Record<string, unknown>
  if (
    typeof obj.bytes !== 'string' ||
    !Array.isArray(obj.signatures) ||
    obj.signatures.length === 0 ||
    obj.signatures.length > MAX_RELEASE_SIGNATURES
  ) {
    throw new HttpError(400, 'Proof must include base64 bytes and 1..64 signatures.')
  }
  const recordBytes = decodeBase64Strict(obj.bytes, MAX_RELEASE_BYTES)
  const signatures: ReleaseSignature[] = []
  for (const item of obj.signatures) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new HttpError(400, 'Invalid signature item in proof.')
    }
    const s = item as Record<string, unknown>
    if (
      typeof s.person !== 'string' ||
      !s.person.length ||
      s.person.length > 160 ||
      typeof s.key !== 'string' ||
      !s.key.length ||
      s.key.length > 32768 ||
      typeof s.signature !== 'string' ||
      !s.signature.length ||
      s.signature.length > 32768
    ) {
      throw new HttpError(400, 'Invalid release signature fields.')
    }
    signatures.push({ person: s.person, key: s.key, signature: s.signature })
  }
  // Leave the signed bytes intact. The verifier authenticates them before reading the claim.
  return {
    wire: { bytes: obj.bytes, signatures },
    recordBytes,
    signatures,
  }
}

/**
 * Strictly validates an optional wire `later` proof list (`WireProof[]`) and extracts canonical release bytes
 * in order for `verifyRelease(..., { later })`. Bounded to `MAX_WIRE_LATER` items of at most `MAX_RELEASE_BYTES` each.
 */
export function parseWireLater(input: unknown): Uint8Array[] {
  if (!Array.isArray(input)) {
    throw new HttpError(400, 'Field later must be an array of release proofs.')
  }
  if (input.length > MAX_WIRE_LATER) {
    throw new HttpError(400, `Field later exceeds maximum of ${MAX_WIRE_LATER} proofs.`)
  }
  const bytes: Uint8Array[] = []
  for (const item of input) {
    bytes.push(parseWireProof(item).recordBytes)
  }
  return bytes
}

export function decodeVerifiedRelease(recordBytes: Uint8Array): Release {
  let claim: Release
  try {
    claim = decodeRecord(recordBytes) as unknown as Release
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : 'Invalid canonical release record.')
  }
  if (!claim || typeof claim !== 'object' || claim.v !== 1 || claim.kind !== 'release') {
    throw new HttpError(400, 'Proof bytes do not contain a v1 release record.')
  }
  return claim
}

// The branch is inside the signed bytes. For a multi-branch repo, check a signature before reading a
// routing hint. A signed hint grants no rights. verifyRelease makes the decision using only the branch's
// stored policies, logs, checkpoint and expected project/branch, even if the caller supplied their own key.
export async function releaseTarget(meta: StoredRepoMeta, parsed: ParsedProof) {
  const branches = allRepoBranches(meta)
  if (branches.length === 1) return branches[0]!
  for (const item of parsed.signatures) {
    let key
    try {
      key = readPublicKey(keyLine(item.key)).blob
    } catch {
      continue
    }
    const result = await verifySignature(item.signature, parsed.recordBytes, {
      namespace: RELEASE_NAMESPACE,
      key,
      application: XPSCAPES_APPLICATION,
      present: true,
      verified: true,
    })
    if (result.status !== 'valid') continue
    const { project, branch } = decodeVerifiedRelease(parsed.recordBytes)
    const [target, duplicate] = branches.filter((b) => b.project === project && b.releaseBranch === branch)
    if (!target || duplicate)
      throw new HttpError(403, 'The signed project and branch do not identify one branch in this repository.')
    return target
  }
  throw new HttpError(403, 'Release verification failed. No valid signature on the release record.')
}

export function buildPreviewTrustObject(options: {
  project: string
  branch: string
  policy: OwnerPolicy
  changes: readonly string[]
  ownerLogs: readonly (readonly WireSignedEntry[])[]
}): Record<string, unknown> {
  return {
    project: options.project,
    branch: options.branch,
    policy: options.policy,
    logs: options.ownerLogs,
    changes: options.changes,
    follow: [],
    root: null,
    heads: [],
  }
}
