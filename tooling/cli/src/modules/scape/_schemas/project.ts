import { randomBytes } from 'node:crypto'
import { KEY_TYPES, encodeRecord, type OwnerPolicy } from '../../../deps.ts'
import { sha256Hex } from '../../shared/_domain/bytes.ts'
import { PERSON, list, matching, record, whole } from '../../shared/_domain/shape.ts'

/**
 * `xpscapes.json` in a Scape folder: which project and branch the folder is, where it is published, and who
 * must approve a release. It holds public facts only, and it is not part of a package.
 */
export type Project = {
  v: 1
  /** The lasting ID of the project. A new Scape gets a random one, so two projects never share a name. */
  project: string
  /** The lasting ID of this line of releases. It is not a Git ref. */
  branch: string
  /** The name of the Git repository on a node. */
  repo: string
  /** Who must approve a release. The first `xpscapes sign` writes it when it is absent. */
  policy?: OwnerPolicy
}

export const PROJECT_FILE = 'xpscapes.json'
const ID = /^[a-z0-9][a-z0-9:._-]*$/
export const REPO = /^[a-z0-9][a-z0-9._-]*\.git$/

export function newProjectId(): string {
  return 'project1:' + randomBytes(16).toString('hex')
}

/** A repository name from a title: lower case letters, digits and hyphens. */
export function slug(title: string): string {
  const base = title
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
  return base || 'scape'
}

/**
 * The ID of an ownership policy: `policy1:` and the SHA-256 of its record. A release names this ID inside its
 * signed bytes, so each approval of a release is also an approval of the owners and the threshold.
 *
 * The record is `{ v: 1, kind: 'policy', owners, threshold }`. It holds `version` and `requiredSuites` only when
 * the policy has them. A node computes the ID with the same rule, so both sides get the same ID.
 */
export function policyId(policy: Omit<OwnerPolicy, 'id'>): string {
  const bytes = encodeRecord({
    v: 1,
    kind: 'policy',
    owners: [...policy.owners],
    threshold: policy.threshold,
    ...(policy.version === undefined ? {} : { version: policy.version }),
    ...(policy.requiredSuites === undefined ? {} : { requiredSuites: [...policy.requiredSuites] }),
  })
  return 'policy1:' + sha256Hex(bytes)
}

export function makePolicy(policy: Omit<OwnerPolicy, 'id'>): OwnerPolicy {
  return readPolicy({ ...policy, id: policyId(policy) })
}

/**
 * Reads a policy with the limits of the proof reader. The ID must be the hash of the content: a policy whose
 * owners or threshold were changed by hand keeps an ID that releases name, and would pass for the old policy.
 */
export function readPolicy(input: unknown): OwnerPolicy {
  const p = record(input, ['id', 'owners', 'threshold'], ['version', 'requiredSuites'])
  const owners = list(p.owners, 'owners', 16).map((owner) => matching(owner, 'An owner', PERSON))
  if (!owners.length || new Set(owners).size !== owners.length) throw Error('Name each owner once.')
  const threshold = whole(p.threshold, 'threshold', 1, owners.length)
  const version = p.version === undefined ? undefined : whole(p.version, 'version', 1)
  const requiredSuites =
    p.requiredSuites === undefined
      ? undefined
      : list(p.requiredSuites, 'requiredSuites', 4).map((suite) => {
          if (typeof suite !== 'string' || !(KEY_TYPES as readonly string[]).includes(suite))
            throw Error('A required suite is not a known key type.')
          return suite
        })
  const content = {
    owners,
    threshold,
    ...(version === undefined ? {} : { version }),
    ...(requiredSuites === undefined ? {} : { requiredSuites }),
  }
  const id = matching(p.id, 'policy id', ID)
  if (id !== policyId(content))
    throw Error('The ownership policy was changed by hand: its ID is not the hash of its content.')
  return { id, ...content }
}

export function readProject(input: unknown): Project {
  const p = record(input, ['v', 'project', 'branch', 'repo'], ['policy'])
  if (p.v !== 1) throw Error('This tool reads version 1 of the project file.')
  return {
    v: 1,
    project: matching(p.project, 'project', ID),
    branch: matching(p.branch, 'branch', ID),
    repo: matching(p.repo, 'repo', REPO, 100),
    ...(p.policy === undefined ? {} : { policy: readPolicy(p.policy) }),
  }
}
