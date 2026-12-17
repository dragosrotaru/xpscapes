/**
 * Releases have one format, in [[../trust/release.ts]]: one record, one signing rule and one reader. This module
 * gives the same names to code that starts from Layer 0, and keeps the external pin, which is not a signature.
 */
export {
  encodeRelease,
  RELEASE_NAMESPACE,
  verifyRelease,
  type OwnerPolicy,
  type Release,
  type ReleaseCheck,
  type ReleaseSignature,
} from '../trust/release.ts'

/** A manifest that a person pinned by hand, as from a file copied in person. It is never shown as verified. */
export interface ExternalPin {
  readonly state: 'pinned'
  readonly manifest: string
  readonly how: string
}

export function pinManifest(manifest: string, how: string): ExternalPin {
  if (!/^sha256:[0-9a-f]{64}$/.test(manifest)) throw new Error('External pin requires a sha256:<hex> manifest digest.')
  if (!how.trim()) throw new Error('External pin requires a non-empty provenance description.')
  return { state: 'pinned', manifest, how: how.trim() }
}
