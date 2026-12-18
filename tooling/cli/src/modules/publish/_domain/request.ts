import { encodeRecord, type OwnerPolicy, type Value } from '../../../deps.ts'

/** The protocol of a node. The client talks only to a node that names it on `/api/v1/health`. */
export const PROTOCOL = 'xpscapes-node@1'

/** The purpose of the signature that asks a node for a new repository. */
export const REPO_CREATE_NAMESPACE = 'xpscapes-repo-create@1'

/** A Git branch name that a node accepts in a request for a repository. */
export const GIT_BRANCH = /^(?!.*\.\.)[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/

/** A repository name on a node, without `.git`. */
const NAME = /^(?!.*\.\.)[a-z0-9][a-z0-9._-]{0,62}$/

/**
 * The name of a repository on a node: the `repo` of `xpscapes.json` without `.git`. A name that the node
 * refuses is refused here, before any request.
 */
export function repoName(repo: string): string {
  const name = repo.endsWith('.git') ? repo.slice(0, -'.git'.length) : repo
  if (!NAME.test(name))
    throw Error(
      `A node does not take the repository name ${repo}. Use at most 63 lower case letters, digits, dots, ` +
        'hyphens and underscores, then .git.',
    )
  return name
}

/** What a person asks of a node to make a repository. The person signs the record of it. */
export type RepoCreate = {
  /** The origin of the node. The signature is good on this node only. */
  node: string
  /** The time of the request, in UTC. The node refuses a request that is older than its clock window. */
  issued: string
  /** The name of the repository, without `.git`. */
  name: string
  /** The person ID of the owner who asks. */
  owner: string
  /** The Git branch that the owners push to. */
  branch: string
  /** The ID of the project. */
  project: string
  /** The ID of the line of releases. It is not a Git ref. */
  releaseBranch: string
  /** The ownership policy that the node keeps for each later release. */
  policy: OwnerPolicy
}

/** The fields of a policy that a node takes today. A node refuses a policy with any other field. */
const NODE_POLICY_FIELDS: readonly string[] = ['id', 'owners', 'threshold', 'version', 'requiredSuites']

/**
 * Why a node cannot take this policy, or nothing when it can. The shared rules know more fields (a chain of
 * policies and rules for each release) than a node reads today. A request that drops such a field gives a
 * policy whose ID is not the ID of its content, so the tool refuses the policy before any request.
 */
export function nodePolicyProblem(policy: OwnerPolicy): string | undefined {
  const other = Object.keys(policy).filter(
    (key) => !NODE_POLICY_FIELDS.includes(key) && (policy as Record<string, unknown>)[key] !== undefined,
  )
  if (other.length)
    return `A node does not take an ownership policy with the field ${other.join(', ')} yet. This version of the tool cannot publish under this policy.`
  return undefined
}

/**
 * The exact bytes of a request for a repository: a record with exactly ten fields. A record holds no undefined
 * value and the node refuses null, so an absent field of the policy is left out.
 */
export function repoCreateBytes(request: RepoCreate): Uint8Array {
  const { policy } = request
  const problem = nodePolicyProblem(policy)
  if (problem) throw Error(problem)
  const pinned: { [key: string]: Value } = {
    id: policy.id,
    owners: [...policy.owners],
    threshold: policy.threshold,
    ...(policy.version === undefined ? {} : { version: policy.version }),
    ...(policy.requiredSuites === undefined ? {} : { requiredSuites: [...policy.requiredSuites] }),
  }
  return encodeRecord({
    v: 1,
    kind: 'repo-create',
    node: request.node,
    issued: request.issued,
    name: request.name,
    owner: request.owner,
    branch: request.branch,
    project: request.project,
    releaseBranch: request.releaseBranch,
    policy: pinned,
  })
}
