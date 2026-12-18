import { decodeRecord } from '@xpscapes/protocol/record'
import { MAX_RELEASE_BYTES, type OwnerPolicy, type Release, type ReleaseSignature } from '@xpscapes/protocol/release'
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
  readonly sequence: number
  readonly previous: string | null
  readonly branch: string
  readonly releaseBranch: string
  readonly project: string
  readonly manifest: string
  readonly manifestHex: string
  readonly commit: { readonly algorithm: 'sha1' | 'sha256'; readonly id: string }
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
    obj.signatures.length > 64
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
  // Verify-before-parse: do NOT decode recordBytes until verifyRelease() verifies the signatures.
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

export function buildPreviewTrustObject(options: {
  project: string
  branch: string
  policy: OwnerPolicy
  ownerLogs: readonly (readonly WireSignedEntry[])[]
}): Record<string, unknown> {
  return {
    project: options.project,
    branch: options.branch,
    policy: options.policy,
    logs: options.ownerLogs,
    changes: [],
    follow: [],
  }
}
