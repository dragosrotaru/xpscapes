import type { OwnerPolicy, Release } from '../../../deps.ts'

/** What a new release names. The owners approve exactly these facts. */
export type ReleaseFacts = {
  project: string
  branch: string
  /** Where to find the source. */
  commit: Release['commit']
  /** The manifest digest of the package. */
  manifest: string
  /** The last release that the author accepted for this branch. None for the first release. */
  checkpoint?: { id: string; sequence: number }
  policy: OwnerPolicy
  /** Each owner who will sign, with the head of their key log now. */
  signers: Release['signers']
}

/** The record of the next release: the one after the checkpoint, or the first one. */
export function nextRelease(facts: ReleaseFacts): Release {
  const { checkpoint, policy } = facts
  return {
    v: 1,
    kind: 'release',
    project: facts.project,
    branch: facts.branch,
    commit: facts.commit,
    manifest: facts.manifest,
    previous: checkpoint ? checkpoint.id : null,
    sequence: checkpoint ? checkpoint.sequence + 1 : 0,
    policy: policy.id,
    ...(policy.version === undefined ? {} : { policyVersion: policy.version }),
    signers: facts.signers.map(({ person, keylog }) => ({ person, keylog })),
  }
}

/** The key types that one owner signs a release with: those of the head of the key log and those of the policy. */
export function suitesOf(headSuites: readonly string[], policy: OwnerPolicy): string[] {
  return [...new Set([...headSuites, ...(policy.requiredSuites ?? [])])]
}

/** The lines that tell a person what they are about to approve. */
export function describe(release: Release, id: string, title: string | undefined, policy: OwnerPolicy): string[] {
  return [
    `Release ${release.sequence}${title ? ' of ' + title : ''}`,
    `  ID        ${id}`,
    `  Project   ${release.project}`,
    `  Branch    ${release.branch}`,
    `  Package   ${release.manifest}`,
    `  Source    ${release.commit.algorithm}:${release.commit.id}`,
    `  Previous  ${release.previous ?? 'none: this is the first release'}`,
    `  Policy    ${policy.threshold} of ${policy.owners.length} owners (${policy.id})`,
    ...release.signers.map((s) => `  Signer    ${s.person}`),
  ]
}
