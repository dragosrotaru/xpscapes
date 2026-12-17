import { encodeRecord, type OwnerPolicy } from '../../../deps.ts'

/** The protocol of a node. The client talks only to a node that names it on `/health`. */
export const PROTOCOL = 'xpscapes-node@1'

/** The purpose of the signature that asks a node for a new repository. */
export const REPO_CREATE_NAMESPACE = 'xpscapes-repo-create@1'

/**
 * The largest package that travels inside one release request. The node reads at most 16 MiB of JSON, and
 * base64 makes the package one third larger.
 */
export const MAX_UPLOAD = 11 * 1024 * 1024

/** A Git branch name that a node accepts in a request for a repository. */
export const GIT_BRANCH = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/

/** What a person asks of a node to make a repository. The person signs the record of it. */
export type RepoCreate = {
  /** The name of the repository, as `name.git`. */
  name: string
  /** The person ID of the owner. */
  owner: string
  /** The Git branch that the owner pushes to. */
  branch: string
  /** The ID of the project. */
  project: string
  /** The ID of the line of releases. It is not a Git ref. */
  releaseBranch: string
  /** The ownership policy that the node keeps for each later release. */
  policy: OwnerPolicy
}

/**
 * The exact bytes of a request for a repository. A record holds no undefined value, so an absent version is
 * null and absent suites are an empty list.
 */
export function repoCreateBytes(request: RepoCreate): Uint8Array {
  const { policy } = request
  return encodeRecord({
    v: 1,
    kind: 'repo-create',
    name: request.name,
    owner: request.owner,
    branch: request.branch,
    project: request.project,
    releaseBranch: request.releaseBranch,
    policy: {
      id: policy.id,
      owners: [...policy.owners],
      threshold: policy.threshold,
      version: policy.version ?? null,
      requiredSuites: [...(policy.requiredSuites ?? [])],
    },
  })
}
