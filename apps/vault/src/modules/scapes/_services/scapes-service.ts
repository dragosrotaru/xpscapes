import { openRelease } from '@xpscapes/scape-core/proof'
import { header } from '@xpscapes/scape-core/scape/header'
import { normalizeVaultNodeOrigin, validateRemoteArtifactUrl } from '../../../lib/node-url.ts'
import { VaultHttpError } from '../../../lib/security.ts'
import type { CheckpointsRepo } from '../_repo/checkpoints-repo.ts'

export class ScapesService {
  private readonly checkpoints: CheckpointsRepo

  constructor(checkpoints: CheckpointsRepo) {
    this.checkpoints = checkpoints
  }

  listCheckpoints() {
    return this.checkpoints.list()
  }

  async browseNodeCatalog(nodeUrl: string): Promise<unknown> {
    const clean = normalizeVaultNodeOrigin(nodeUrl)
    const res = await fetch(`${clean}/api/v1/catalog`)
    if (!res.ok) throw new VaultHttpError(res.status, 'Failed to fetch catalog from node.')
    return res.json()
  }

  async browseNodeExpressions(nodeUrl: string, repo?: string): Promise<unknown> {
    const clean = normalizeVaultNodeOrigin(nodeUrl)
    const qs = repo ? `?summary=1&repo=${encodeURIComponent(repo)}` : '?summary=1'
    const res = await fetch(`${clean}/api/v1/expressions${qs}`)
    if (!res.ok) throw new VaultHttpError(res.status, 'Failed to fetch shared expressions from node.')
    return res.json()
  }

  /** Builds a portable trust.json carrying the reader's pinned checkpoint + verified owner logs. */
  exportPortableTrust(options: {
    project: string
    branch: string
    policy: Record<string, unknown>
    logs: unknown[]
  }): Record<string, unknown> {
    const cp = this.checkpoints.get(options.project, options.branch)
    return {
      project: options.project,
      branch: options.branch,
      policy: options.policy,
      logs: options.logs,
      ...(cp ? { checkpoint: { id: cp.id, sequence: cp.sequence } } : {}),
    }
  }

  /**
   * Downloads a `.scape`, its detached `.proof.json`, and its `.trust.json`, verifies them locally
   * against the pinned ownership policy and newer-of-(stored, trust) checkpoint using `openRelease()`,
   * and only advances the local checkpoint forward when `accept: true` is explicitly passed.
   */
  async verifyRemoteRelease(input: { scapeUrl: string; proofUrl: string; trustUrl: string; accept?: boolean }) {
    const scapeUrl = validateRemoteArtifactUrl(input.scapeUrl)
    const proofUrl = validateRemoteArtifactUrl(input.proofUrl)
    const trustUrl = validateRemoteArtifactUrl(input.trustUrl)
    const [scapeRes, proofRes, trustRes] = await Promise.all([fetch(scapeUrl), fetch(proofUrl), fetch(trustUrl)])
    if (!scapeRes.ok || !proofRes.ok || !trustRes.ok) {
      throw new VaultHttpError(502, 'Could not download release artifacts from node.')
    }
    const scapeBytes = new Uint8Array(await scapeRes.arrayBuffer())
    const proofText = await proofRes.text()
    const trustRaw = JSON.parse(await trustRes.text()) as Record<string, unknown>

    const project = String(trustRaw.project ?? '')
    const branch = String(trustRaw.branch ?? '')
    const trustPolicy = trustRaw.policy as { id?: unknown } | undefined
    const policyId = typeof trustPolicy?.id === 'string' ? trustPolicy.id : ''
    const savedCheckpoint = project && branch ? this.checkpoints.get(project, branch) : null

    // V1: Refuse policy substitution under an already-accepted (project, branch) checkpoint.
    if (savedCheckpoint?.policy && policyId && savedCheckpoint.policy !== policyId) {
      throw new VaultHttpError(
        409,
        `Policy mismatch for ${project} (${branch}): stored checkpoint pins ${savedCheckpoint.policy}, refusing ${policyId}.`,
      )
    }

    // V1: Never let an older checkpoint inside a trust file move a newer local checkpoint backwards.
    const rawCp = trustRaw.checkpoint as { id?: unknown; sequence?: unknown } | undefined
    const trustCp =
      rawCp && typeof rawCp.id === 'string' && typeof rawCp.sequence === 'number'
        ? { id: rawCp.id, sequence: rawCp.sequence }
        : null
    if (savedCheckpoint) {
      if (trustCp && trustCp.sequence === savedCheckpoint.sequence && trustCp.id !== savedCheckpoint.id) {
        throw new VaultHttpError(409, 'Trust file checkpoint conflicts with stored checkpoint at the same sequence.')
      }
      const chosen =
        trustCp && trustCp.sequence > savedCheckpoint.sequence
          ? trustCp
          : { id: savedCheckpoint.id, sequence: savedCheckpoint.sequence }
      trustRaw.checkpoint = chosen
    }

    let opened
    try {
      opened = await openRelease(scapeBytes, proofText, JSON.stringify(trustRaw))
    } catch (error) {
      throw new VaultHttpError(409, error instanceof Error ? error.message : 'Release verification failed.')
    }

    const scapePal = opened.item.files.get('scape.pal')
    const title = scapePal ? header(new TextDecoder().decode(scapePal)).title : opened.project

    if (input.accept) {
      this.checkpoints.save(opened.project, opened.branch, {
        project: opened.project,
        branch: opened.branch,
        policy: policyId,
        id: opened.release.id,
        sequence: opened.release.sequence,
        manifest: opened.item.id,
        updatedAt: new Date().toISOString(),
      })
    }

    return {
      verified: true,
      accepted: Boolean(input.accept),
      title,
      project: opened.project,
      branch: opened.branch,
      policy: policyId,
      releaseId: opened.release.id,
      sequence: opened.release.sequence,
      manifest: opened.item.id,
      freshness: opened.release.freshness,
      fileCount: opened.item.files.size,
      ideaCount: opened.ideas.length,
    }
  }
}
