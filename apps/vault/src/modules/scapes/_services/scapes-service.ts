import { openRelease } from '@xpscapes/scape-core/proof'
import { header } from '@xpscapes/scape-core/scape/header'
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
    const clean = nodeUrl.replace(/\/+$/, '')
    const res = await fetch(`${clean}/api/v1/catalog`)
    if (!res.ok) throw new VaultHttpError(res.status, 'Failed to fetch catalog from node.')
    return res.json()
  }

  /**
   * Downloads a `.scape`, its detached `.proof.json`, and its `.trust.json`, verifies them locally
   * against any previously accepted branch checkpoint using `openRelease()`, and only advances
   * the local checkpoint when `accept: true` is explicitly passed.
   */
  async verifyRemoteRelease(input: { scapeUrl: string; proofUrl: string; trustUrl: string; accept?: boolean }) {
    const [scapeRes, proofRes, trustRes] = await Promise.all([
      fetch(input.scapeUrl),
      fetch(input.proofUrl),
      fetch(input.trustUrl),
    ])
    if (!scapeRes.ok || !proofRes.ok || !trustRes.ok) {
      throw new VaultHttpError(502, 'Could not download release artifacts from node.')
    }
    const scapeBytes = new Uint8Array(await scapeRes.arrayBuffer())
    const proofText = await proofRes.text()
    const trustRaw = JSON.parse(await trustRes.text()) as Record<string, unknown>

    const project = String(trustRaw.project ?? '')
    const branch = String(trustRaw.branch ?? '')
    const savedCheckpoint = project && branch ? this.checkpoints.get(project, branch) : null
    if (savedCheckpoint) {
      trustRaw.checkpoint = { id: savedCheckpoint.id, sequence: savedCheckpoint.sequence }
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
      releaseId: opened.release.id,
      sequence: opened.release.sequence,
      manifest: opened.item.id,
      freshness: opened.release.freshness,
      fileCount: opened.item.files.size,
      ideaCount: opened.ideas.length,
    }
  }
}
