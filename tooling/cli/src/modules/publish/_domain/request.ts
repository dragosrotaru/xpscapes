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

/** The Git object format of a repository on a node. */
export type ObjectFormat = 'sha1' | 'sha256'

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
  /** The ownership policy that the node keeps for each later release. Omitted for role projects (`software:`/`registry:`). */
  policy?: OwnerPolicy
  /** The Git object format for a new repository. Omitted in the record for default `sha1`; set when `'sha256'`. */
  objectFormat?: ObjectFormat
}

/**
 * The exact bytes of a request for a repository: the required fields, plus `policy` for plain projects (omitted for
 * scoped role projects whose owners come from their grant) and `objectFormat: 'sha256'` only when a SHA-256
 * repository is requested. A record holds no undefined value and the node refuses null, so absent fields are left out.
 */
export function repoCreateBytes(request: RepoCreate): Uint8Array {
  let pinned: { [key: string]: Value } | undefined
  if (request.policy !== undefined) {
    pinned = {}
    for (const [key, value] of Object.entries(request.policy) as [string, Value | undefined][])
      if (value !== undefined) pinned[key] = Array.isArray(value) ? [...(value as readonly Value[])] : value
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
    ...(pinned === undefined ? {} : { policy: pinned }),
    ...(request.objectFormat === 'sha256' ? { objectFormat: 'sha256' } : {}),
  })
}
