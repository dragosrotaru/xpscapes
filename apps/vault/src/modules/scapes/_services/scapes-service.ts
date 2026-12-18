import { isSelection, matchesSelection, type CatalogSelection } from '@xpscapes/protocol/node/catalog'
import { downloadArtifacts, MAX_LATER_BYTES } from './artifacts.ts'
import { readVaultCatalog } from '../../../lib/node-catalog.ts'
import { MAX_PROOF, openRelease } from '@xpscapes/scape-core/proof'
import { header } from '@xpscapes/scape-core/scape/header'
import { normalizeVaultNodeOrigin, validateRemoteArtifactUrl } from '../../../lib/node-url.ts'
import { VaultHttpError } from '../../../lib/security.ts'
import type { CheckpointsRepo } from '../_repo/checkpoints-repo.ts'

const MAX_LATER_PROOFS = 1024

export class ScapesService {
  private readonly checkpoints: CheckpointsRepo

  constructor(checkpoints: CheckpointsRepo) {
    this.checkpoints = checkpoints
  }

  listCheckpoints() {
    return this.checkpoints.list()
  }

  async browseNodeCatalog(nodeUrl: string): Promise<unknown> {
    return readVaultCatalog(nodeUrl)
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
      changes: [],
      follow: [],
      ...(cp ? { checkpoint: { id: cp.id, sequence: cp.sequence, rotation: cp.rotation } } : {}),
    }
  }

  /**
   * Downloads a `.scape`, its detached `.proof.json`, and its `.trust.json` (plus optional succeeding
   * `laterProofUrls` or inline `laterProofs` for kept-chain verification after device removal), verifies them
   * locally against the pinned ownership policy and newer-of-(stored, trust) checkpoint using `openRelease()`,
   * and only advances the local checkpoint forward when `accept: true` is explicitly passed.
   */
  async verifyRemoteRelease(input: {
    scapeUrl: string
    proofUrl: string
    trustUrl: string
    accept?: boolean
    expected?: CatalogSelection
    laterProofUrls?: readonly string[]
    laterProofs?: readonly string[]
  }) {
    if (input.expected !== undefined && !isSelection(input.expected))
      throw new VaultHttpError(400, 'Invalid catalog selection.')
    if (input.accept !== undefined && typeof input.accept !== 'boolean')
      throw new VaultHttpError(400, 'Accept must be true or false.')
    const scapeUrl = validateRemoteArtifactUrl(input.scapeUrl)
    const proofUrl = validateRemoteArtifactUrl(input.proofUrl)
    const trustUrl = validateRemoteArtifactUrl(input.trustUrl)

    if (input.laterProofUrls !== undefined && input.laterProofs !== undefined) {
      throw new VaultHttpError(400, 'Provide either laterProofUrls or laterProofs, not both.')
    }

    let validatedLaterUrls: string[] | undefined
    if (input.laterProofUrls !== undefined) {
      if (!Array.isArray(input.laterProofUrls)) {
        throw new VaultHttpError(400, 'laterProofUrls must be an array of URLs.')
      }
      if (input.laterProofUrls.length > MAX_LATER_PROOFS) {
        throw new VaultHttpError(400, `laterProofUrls exceeds maximum of ${MAX_LATER_PROOFS} entries.`)
      }
      validatedLaterUrls = input.laterProofUrls.map((raw) => {
        if (typeof raw !== 'string') {
          throw new VaultHttpError(400, 'Every entry in laterProofUrls must be a URL string.')
        }
        return validateRemoteArtifactUrl(raw)
      })
    }

    let later: string[] | undefined
    if (input.laterProofs !== undefined) {
      if (!Array.isArray(input.laterProofs)) {
        throw new VaultHttpError(400, 'laterProofs must be an array of proof JSON strings.')
      }
      if (input.laterProofs.length > MAX_LATER_PROOFS) {
        throw new VaultHttpError(400, `laterProofs exceeds maximum of ${MAX_LATER_PROOFS} entries.`)
      }
      let remaining = MAX_LATER_BYTES
      later = input.laterProofs.map((raw) => {
        if (typeof raw !== 'string' || !raw.length || Buffer.byteLength(raw) > MAX_PROOF) {
          throw new VaultHttpError(400, 'Every entry in laterProofs must be a non-empty proof JSON string.')
        }
        remaining -= Buffer.byteLength(raw)
        if (remaining < 0) throw new VaultHttpError(400, 'Later release proofs exceed 32 MiB in total.')
        return raw
      })
    }

    const {
      scapeBytes,
      proofText,
      trustRaw,
      later: fetched,
    } = await downloadArtifacts(scapeUrl, proofUrl, trustUrl, validatedLaterUrls)
    if (fetched.length) later = fetched

    const project = String(trustRaw.project ?? '')
    const branch = String(trustRaw.branch ?? '')
    const trustPolicy = trustRaw.policy as { id?: unknown } | undefined
    const policyId = typeof trustPolicy?.id === 'string' ? trustPolicy.id : ''
    const savedCheckpoint = project && branch ? this.checkpoints.get(project, branch) : null

    // V1: Refuse policy substitution under an already-accepted (project, branch) checkpoint.
    if (savedCheckpoint && savedCheckpoint.policy !== policyId) {
      throw new VaultHttpError(
        409,
        `Policy mismatch for ${project} (${branch}): stored checkpoint pins ${savedCheckpoint.policy}, refusing ${policyId || '(missing)'}.`,
      )
    }

    // V1 + VEN-1: NEVER let an untrusted remote trust.json advance or weaken a stored local checkpoint!
    if (savedCheckpoint) {
      const rawCp = trustRaw.checkpoint as { id?: unknown; sequence?: unknown } | undefined
      if (
        rawCp &&
        typeof rawCp.id === 'string' &&
        typeof rawCp.sequence === 'number' &&
        rawCp.sequence === savedCheckpoint.sequence &&
        rawCp.id !== savedCheckpoint.id
      ) {
        throw new VaultHttpError(409, 'Trust file checkpoint conflicts with stored checkpoint at the same sequence.')
      }
      trustRaw.checkpoint = {
        id: savedCheckpoint.id,
        sequence: savedCheckpoint.sequence,
        rotation: savedCheckpoint.rotation,
      }
    }

    let opened
    try {
      opened = await openRelease(
        scapeBytes,
        proofText,
        JSON.stringify(trustRaw),
        input.expected?.manifest,
        later?.length ? { later } : undefined,
      )
    } catch (error) {
      throw new VaultHttpError(409, error instanceof Error ? error.message : 'Release verification failed.')
    }
    // The vault pins the first policy and stores no changes of owners yet: it keeps the refusal of a release
    // under a later policy until it follows changes of owners (section 5 of the specification of step 3).
    if (opened.rotation !== null)
      throw new VaultHttpError(409, 'Check the ownership policy version before opening this release.')

    if (input.expected && !matchesSelection(input.expected, opened))
      throw new VaultHttpError(
        409,
        'The signed release does not match the catalog selection. The saved checkpoint did not change.',
      )
    const scapePal = opened.item.files.get('scape.pal')
    const title = scapePal ? header(new TextDecoder().decode(scapePal)).title : opened.project

    if (input.accept) {
      this.checkpoints.save(opened.project, opened.branch, {
        project: opened.project,
        branch: opened.branch,
        policy: policyId,
        id: opened.release.id,
        sequence: opened.release.sequence,
        rotation: opened.rotation,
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
      commit: opened.release.commit,
      ...(opened.release.policyVersion === undefined ? {} : { policyVersion: opened.release.policyVersion }),
      ...(opened.release.policyRotation === undefined ? {} : { policyRotation: opened.release.policyRotation }),
      ...(opened.release.sourceTree === undefined ? {} : { sourceTree: opened.release.sourceTree }),
      ...(opened.release.resolves === undefined ? {} : { resolves: opened.release.resolves }),
      freshness: opened.release.freshness,
      fileCount: opened.item.files.size,
      ideaCount: opened.ideas.length,
    }
  }
}
