import { nodeApi } from '@xpscapes/protocol/node/public-api'
import { policyId, readOwnerPolicy } from '@xpscapes/protocol/policy'
import type { OwnerPolicy } from '@xpscapes/protocol/release'
import { releaseFields, type Checkpoint } from '@xpscapes/protocol/rotation'
import { requiredSuitesForSigner } from '@xpscapes/protocol/statement'
import { hasHardwareSuite, isHardwareSuite, suiteInfo } from '@xpscapes/protocol/suites'
import { trustFromJson } from '@xpscapes/scape-core/proof'
import { VaultHttpError } from '../../../lib/security.ts'
import type { CheckpointsRepo } from '../_repo/checkpoints-repo.ts'
import type { PublishedProjectRecord } from '../_repo/published-projects-repo.ts'
import { branchTrust } from './branch-trust.ts'
import type { OwnerRecords } from './owner-records.ts'

type Target = {
  repo: string
  project: string
  branch: string
  releaseBranch: string
  policy: OwnerPolicy
  isPrimary: boolean
  nodeUrl: string
}
type Publisher = { person: string; head: string }

// The server can supply history. Its choice of a first policy is never enough to authorize a signature.
export async function publicationRecords(
  checkpoints: CheckpointsRepo,
  target: Target,
  local: PublishedProjectRecord | null,
  person: string,
) {
  const { project, branch, releaseBranch, policy, repo, isPrimary, nodeUrl } = target
  if (policy.version !== undefined)
    throw new VaultHttpError(409, 'The repository must start with the first ownership policy.')
  if (local && local.branch === branch) {
    const pinned = await readOwnerPolicy(local.policy)
    if (local.project !== project || local.releaseBranch !== releaseBranch || pinned.id !== policy.id)
      throw new VaultHttpError(409, 'This project, branch or first policy differs from the one you published.')
  } else {
    const cp = checkpoints.get(project, releaseBranch)
    // For an accepted rotation, branchTrust checks the exact applied policy against the signed
    // path back to this first policy. A fresh device can also reconstruct its own one-owner policy.
    if (
      !cp &&
      policy.id !== (await policyId({ owners: [person], threshold: 1 })) &&
      policy.id !== (await policyId({ owners: [person], threshold: 1, requireSourceTree: true }))
    )
      throw new VaultHttpError(
        409,
        'Verify the first ownership policy and accept a release from this branch in Vault before publishing.',
      )
  }
  try {
    const response = await nodeApi(nodeUrl, AbortSignal.timeout(15000), fetch).ownership(repo + '.git', {
      project,
      branch,
      releaseBranch,
      policyId: policy.id,
      isPrimary,
    })
    return { ...response, first: policy.id }
  } catch {
    throw new VaultHttpError(
      502,
      'Could not confirm the branch and its ownership records. Refresh the node and try again.',
    )
  }
}

/**
 * Enforces Vault's signing capability policy: at least one FIDO2 hardware suite is mandatory, and any
 * additional required suites must be hardware keys or registered post-quantum co-signing suites.
 */
export function assertVaultPublishSuites(requiredSuites: readonly string[]): void {
  if (!requiredSuites.length || !hasHardwareSuite(requiredSuites)) {
    throw new VaultHttpError(
      403,
      'Vault requires a FIDO2 hardware key suite to publish. Use the creator CLI for other key types.',
    )
  }
  if (!requiredSuites.every((suite) => isHardwareSuite(suite) || suiteInfo(suite)?.isCoSignPq === true)) {
    throw new VaultHttpError(
      403,
      'Vault signs with a hardware key and optional post-quantum co-signing keys. Use the creator CLI for the required key types.',
    )
  }
}

export async function publishTrust(
  checkpoints: CheckpointsRepo,
  target: Target,
  publisher: Publisher,
  node?: OwnerRecords,
  raw?: Record<string, unknown>,
) {
  const { project, releaseBranch: branch, policy } = target
  if (raw && (raw.project !== project || raw.branch !== branch))
    throw new VaultHttpError(409, 'The trust file is for another project or branch.')
  const state = await branchTrust(
    checkpoints,
    raw ?? { project, branch, policy, logs: [], changes: [], root: null, heads: [] },
    node,
    policy.id,
  )
  state.validate()
  const { walk } = state.reading
  if (walk.status !== 'valid') throw new VaultHttpError(409, 'Check the ownership history before publishing.')
  if (state.reading.forked.length || node?.forked.length)
    throw new VaultHttpError(409, 'Conflicting owner key logs. Confirm the correct history before publishing.')
  if (walk.pending.length || walk.candidates.length)
    throw new VaultHttpError(409, 'An ownership change still needs approvals or records. Resolve it before publishing.')
  const top = walk.steps.at(-1)!
  // Compare the server's advertised state only after calculating our own path from local choices.
  if (
    node &&
    (node.report.status !== 'current' ||
      node.report.policy !== top.policy.id ||
      node.report.version !== top.version ||
      node.report.rotation !== top.rotation)
  )
    throw new VaultHttpError(
      409,
      'The node and Vault disagree about the current owners. Check this branch before publishing.',
    )
  if (!top.policy.owners.includes(publisher.person))
    throw new VaultHttpError(403, 'Your identity is not a current owner of this branch.')
  if (top.policy.threshold !== 1)
    throw new VaultHttpError(
      403,
      'This release needs several owners to sign. Collect their signatures with the creator CLI.',
    )
  if (top.policy.requireAttested)
    throw new VaultHttpError(
      403,
      'This policy requires attestation evidence that Vault cannot supply. Use a publisher that supports the required attestation.',
    )
  const trust = await trustFromJson(state.reading.trust)
  const own = trust.keylogs.get(publisher.person)
  if (!own || own.head !== publisher.head)
    throw new VaultHttpError(409, 'Your signing key history changed. Check your current identity in Vault.')
  const requiredSuites = requiredSuitesForSigner(own.entries.at(-1)!.entry.suites, top.policy.requiredSuites)
  assertVaultPublishSuites(requiredSuites)
  const verify = {
    steps: walk.steps,
    logs: trust.keylogs,
    records: trust.changes,
    candidates: walk.candidates,
    pending: walk.pending,
  }
  function fields(last: Checkpoint | null) {
    try {
      return releaseFields(verify.steps, last)
    } catch {
      throw new VaultHttpError(
        409,
        'The last verified release does not match the change of owners. Check the branch history before publishing.',
      )
    }
  }
  return { state, top, verify, fields, checkpoint: trust.checkpoint, requiredSuites }
}
