import type { OwnerPolicy, Release, ReleaseCheck } from '../../../deps.ts'
import { plain } from '../../shared/_domain/plain.ts'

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

/**
 * The lines that tell a person what they are about to approve. Each text of the record passes through `plain`,
 * so a record from another owner cannot write over a line.
 */
export function describe(release: Release, id: string, title: string | undefined, policy: OwnerPolicy): string[] {
  return [
    `Release ${release.sequence}${title ? ' of ' + plain(title) : ''}`,
    `  ID        ${plain(id)}`,
    `  Project   ${plain(release.project)}`,
    `  Branch    ${plain(release.branch)}`,
    `  Package   ${plain(release.manifest)}`,
    `  Source    ${release.commit.algorithm}:${plain(release.commit.id)}`,
    `  Previous  ${release.previous === null ? 'none: this is the first release' : plain(release.previous)}`,
    `  Policy    ${policy.threshold} of ${policy.owners.length} owners (${plain(policy.id)})`,
    ...(release.policyVersion === undefined ? [] : [`  Policy version  ${release.policyVersion}`]),
    ...(release.policyRotation === undefined ? [] : [`  Policy change   ${plain(release.policyRotation)}`]),
    ...(release.sourceTree === undefined ? [] : [`  Source tree     ${plain(release.sourceTree)}`]),
    ...(release.resolves
      ? [`  Resolves a conflict of  ${release.resolves.map((item) => plain(item)).join(' and ')}`]
      : []),
    ...release.signers.map(
      (s) => `  Signer    ${plain(s.person)}${policy.owners.includes(s.person) ? '' : '  (NOT an owner)'}`,
    ),
  ]
}

/**
 * What a reader checks beyond the signatures. A release that passes the signatures and fails here would be
 * refused by each reader later, so no owner must approve it and no node must get it.
 */
export function claimProblem(
  release: Release,
  expected: { project: string; branch: string; policy: OwnerPolicy },
): string | undefined {
  if (release.project !== expected.project || release.branch !== expected.branch)
    return 'This release belongs to another project or branch.'
  if (release.policy !== expected.policy.id) return 'The release claims another ownership policy.'
  if (release.policyVersion !== expected.policy.version)
    return 'The release names another version of the ownership policy.'
  return undefined
}

/**
 * A plain sentence for each freshness answer of `verifyRelease`. Freshness compares a release with the last
 * release that this person accepted for the branch.
 */
export const FRESHNESS: Record<ReleaseCheck['freshness'], string> = {
  unknown: 'You accepted no release of this branch before, so this check cannot tell if it is the newest.',
  same: 'This is the release that you accepted last.',
  next: 'This is the next release after the one that you accepted.',
  resolved:
    'This is the next release after the one that you accepted. It ends a conflict: it names the release that you ' +
    'accepted and the other release with the same number.',
  jump: 'The release is not the next one after the release that you accepted: it skips releases.',
  fork: 'The release is not the next one after the release that you accepted: it follows another release.',
  rollback: 'The release is older than the release that you accepted.',
  conflict: 'The release is another release with the number of the release that you accepted: a conflict.',
}

/**
 * True when a person with a checkpoint can take the release: `same`, `next` or `resolved`. With no checkpoint
 * the only answer is `unknown`, and the person decides alone.
 */
export function acceptedFreshness(freshness: ReleaseCheck['freshness'], checkpoint: boolean): boolean {
  if (!checkpoint) return freshness === 'unknown'
  return freshness === 'same' || freshness === 'next' || freshness === 'resolved'
}
