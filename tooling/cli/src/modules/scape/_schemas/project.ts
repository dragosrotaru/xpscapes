import { randomBytes } from 'node:crypto'
import {
  KEY_TYPES,
  POLICY_ID_PREFIX,
  policyOrder,
  policyProblem,
  policyRecord,
  readerOf,
  roleNameText,
  roleOf,
  type OwnerPolicy,
} from '../../../deps.ts'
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
  /**
   * The FIRST policy of the project: who must approve a release before any change of owners. The first
   * `xpscapes sign` writes it when it is absent, and it never changes. The changes of owners are in releases/.
   */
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
 * The record is the shared rule of the protocol package (`policyRecord`), so the tool, scape-core and a node get
 * the same ID. The async `policyId` of the protocol package gives the same text; this one is synchronous.
 */
export function policyId(policy: Omit<OwnerPolicy, 'id'>): string {
  return POLICY_ID_PREFIX + sha256Hex(policyRecord(policy))
}

/**
 * Makes a policy in its one canonical form: it sorts the owners and the required suites with `policyOrder` of the
 * protocol package, then reads the result with the shared rules. The order of the input does not matter.
 */
export function makePolicy(policy: Omit<OwnerPolicy, 'id'>): OwnerPolicy {
  const content = {
    ...policy,
    owners: policyOrder(policy.owners),
    ...(policy.requiredSuites === undefined ? {} : { requiredSuites: policyOrder(policy.requiredSuites) }),
    ...(policy.headSigners === undefined
      ? {}
      : { headSigners: { ...policy.headSigners, owners: policyOrder(policy.headSigners.owners) } }),
  }
  return readPolicy({ ...content, id: policyId(content) })
}

/** The optional fields of a policy. `PolicyContent` of the protocol package gives the meaning of each one. */
const OPTIONAL = [
  'version',
  'chain',
  'requiredSuites',
  'requireAttested',
  'requireSourceTree',
  'forbidGuardians',
  'headSigners',
]

/**
 * A copy of one value of a policy, read one time: a list gives a new list, and an object (the head signers) gives a
 * new object whose list `owners` is a new list. So a getter cannot give the checks and the ID other values.
 */
function copied(value: unknown): unknown {
  if (Array.isArray(value)) return Array.from(value as unknown[])
  if (typeof value !== 'object' || value === null) return value
  const copy: Record<string, unknown> = { ...value }
  if (Array.isArray(copy.owners)) copy.owners = Array.from(copy.owners as unknown[])
  return copy
}

/**
 * Reads a policy with the shared rules of the protocol package (`policyProblem`). The ID must be the hash of the
 * content: a policy whose owners or threshold were changed by hand keeps an ID that releases name, and would pass
 * for the old policy. The tool reads each field of the shared rules. It writes only `owners`, `threshold` and
 * `requiredSuites`.
 */
export function readPolicy(input: unknown): OwnerPolicy {
  const p = record(input, ['id', 'owners', 'threshold'], OPTIONAL)
  const owners = list(p.owners, 'owners', 16).map((owner) => matching(owner, 'An owner', PERSON))
  if (!owners.length || new Set(owners).size !== owners.length) throw Error('Name each owner once.')
  const threshold = whole(p.threshold, 'threshold', 1, owners.length)
  if (p.requiredSuites !== undefined)
    for (const suite of list(p.requiredSuites, 'requiredSuites', 4))
      if (typeof suite !== 'string' || !(KEY_TYPES as readonly string[]).includes(suite))
        throw Error('A required suite is not a known key type.')
  // The fields go into the file in this order: owners, threshold, then the optional fields in the order of OPTIONAL.
  const content: Omit<OwnerPolicy, 'id'> = { owners, threshold }
  const copy = content as Record<string, unknown>
  for (const key of OPTIONAL) if (p[key] !== undefined) copy[key] = copied(p[key])
  const problem = policyProblem(content)
  if (problem) throw Error(`The ownership policy is not valid: ${problem}`)
  const id = matching(p.id, 'policy id', ID)
  if (id !== policyId(content))
    throw Error('The ownership policy was changed by hand: its ID is not the hash of its content.')
  return { id, ...content }
}

/**
 * The text (policy-change.md, 'What a reader stores, and what it never does') for a policy with a version in
 * `xpscapes.json`.
 */
export const FIRST_POLICY_ONLY =
  'xpscapes.json holds the first policy of the project. The changes of owners are in releases/.'

export function readProject(input: unknown): Project {
  const p = record(input, ['v', 'project', 'branch', 'repo'], ['policy'])
  if (p.v !== 1) throw Error('This tool reads version 1 of the project file.')
  // A program that writes a later policy here must not change the owners: each reader walks from this policy.
  if (p.policy !== null && typeof p.policy === 'object' && Object.hasOwn(p.policy, 'version'))
    throw Error(FIRST_POLICY_ONLY)
  const project = matching(p.project, 'project', ID)
  if (readerOf(project) === 'bad') throw Error(roleNameText(project))
  if (roleOf(project) !== null && p.policy !== undefined)
    throw Error('A role project has no policy in xpscapes.json. Its owners come from its grant.')
  return {
    v: 1,
    project,
    branch: matching(p.branch, 'branch', ID),
    repo: matching(p.repo, 'repo', REPO, 100),
    ...(p.policy === undefined ? {} : { policy: readPolicy(p.policy) }),
  }
}
