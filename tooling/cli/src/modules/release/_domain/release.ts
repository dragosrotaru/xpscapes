import { needKey, type OwnerPolicy, type Release, type ReleaseCheck, type ScopeNeed, type Step } from '../../../deps.ts'
import { plain } from '../../shared/_domain/plain.ts'

/** What a new release names. The owners approve exactly these facts. */
export type ReleaseFacts = {
  project: string
  branch: string
  /** Where to find the source. */
  commit: Release['commit']
  /** The `tree1` digest of the tree of exactly that commit. Each new release names it (docs/tooling/cli.md). */
  sourceTree: string
  /** The manifest digest of the package. */
  manifest: string
  /** The last release that the author accepted for this branch. None for the first release. */
  checkpoint?: { id: string; sequence: number }
  /**
   * The policy fields of the release: `releaseFields` of the walk gives them (docs/packages/protocol/policy-change.md).
   */
  fields: { policy: string; policyVersion?: number; policyRotation?: string }
  /** Each owner who will sign, with the head of their key log now. */
  signers: Release['signers']
}

/**
 * The last paragraph of the refusal of a folder that does not hold its commit as it is (S6 in the guide
 * docs/tooling/cli.md, 'What `sign` refuses'): why a clean checkout can differ from the raw bytes of Git.
 */
export const RAW_BYTES =
  'The tool compares the raw bytes of Git. Line-ending conversion (core.autocrlf), a filter such as LFS, or a ' +
  'sparse checkout also makes files differ. Then sign from a full clone with core.autocrlf=false and no filter.'

/** The record of the next release: the one after the checkpoint, or the first one. */
export function nextRelease(facts: ReleaseFacts): Release {
  const { checkpoint, fields } = facts
  return {
    v: 1,
    kind: 'release',
    project: facts.project,
    branch: facts.branch,
    commit: facts.commit,
    sourceTree: facts.sourceTree,
    manifest: facts.manifest,
    previous: checkpoint ? checkpoint.id : null,
    sequence: checkpoint ? checkpoint.sequence + 1 : 0,
    policy: fields.policy,
    ...(fields.policyVersion === undefined ? {} : { policyVersion: fields.policyVersion }),
    ...(fields.policyRotation === undefined ? {} : { policyRotation: fields.policyRotation }),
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

/** The command after a need: where the reader gets what is missing. */
const GET_LOG = 'Run git pull in the Scape folder, or xpscapes contact add <file>.'
const GET_RECORD = 'Run git pull in the Scape folder.'

/**
 * One line for each need of an answer (`verifyRelease` or `verifyScoped`; docs/tooling/cli.md): what is missing, the
 * name of a contact beside each key log ID, and a command at the end. `name` gives the name of a contact, or nothing.
 * Each text of a need passes through `plain`: a need can come from a node.
 */
export function needLines(needs: readonly ScopeNeed[], name: (person: string) => string | undefined): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const need of needs) {
    const key = needKey(need)
    if (seen.has(key)) continue
    seen.add(key)
    let line: string
    if (need.kind === 'keylog') {
      const known = name(need.person)
      const who = known ? `${plain(need.person)} (${plain(known, 120)})` : plain(need.person)
      const after = need.after === undefined ? '' : `, newer than entry ${plain(need.after)}`
      line = `Need the key log of ${who}${after}. ${GET_LOG}`
    } else if (need.kind === 'change') {
      line = `Need the change of owners to version ${need.version}, with the key logs that approve it. ${GET_RECORD}`
    } else if (need.kind === 'head') {
      line =
        `Need a fresh head of the root ${plain(need.root.project)} ${plain(need.root.branch)} ` +
        `(${plain(need.root.chain)}). Run xpscapes verify --fetch.`
    } else if (need.kind === 'grant') {
      const after = need.after === null ? '' : ` after ${plain(need.after)}`
      line =
        `Need a grant for ${plain(need.project)} ${plain(need.branch)} under ` +
        `${plain(need.root.project)} ${plain(need.root.branch)}${after}. Run xpscapes verify --fetch.`
    } else {
      line = `Need the record ${plain(need.id)}. ${GET_RECORD}`
    }
    out.push(line)
  }
  return out
}

/** One line for each change of owners on a path of steps: 'Owners changed: version 1 → 2 at release 13.' */
export function changedLines(steps: readonly Step[]): string[] {
  return steps
    .slice(1)
    .map(
      (step, i) => `Owners changed: version ${steps[i]!.version} → ${step.version} at release ${step.cut?.from ?? 0}.`,
    )
}

/** Each person who is an owner of a step of the path, each one once, in the order of the steps. */
export function pathPersons(steps: readonly Step[]): string[] {
  return [...new Set(steps.flatMap((step) => step.policy.owners))]
}
