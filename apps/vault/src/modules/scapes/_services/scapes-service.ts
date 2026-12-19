import { isSelection, matchesSelection, type CatalogSelection } from '@xpscapes/protocol/node/catalog'
import { downloadArtifacts, MAX_LATER_BYTES } from './artifacts.ts'
import { readVaultCatalog } from '../../../lib/node-catalog.ts'
import { MAX_PROOF, MAX_LATER_PROOFS, openRelease, type TrustReading } from '@xpscapes/scape-core/proof'
import { header } from '@xpscapes/scape-core/scape/header'
import { normalizeVaultNodeOrigin, validateRemoteArtifactUrl } from '../../../lib/node-url.ts'
import { fetchVaultNodeJson } from '../../../lib/node-fetch.ts'
import { VaultHttpError } from '../../../lib/security.ts'
import { encodeB64 } from '../../../lib/store.ts'
import type { CheckpointsRepo } from '../_repo/checkpoints-repo.ts'

import { readResetTrust, resetPreview } from './checkpoint-reset.ts'
import { branchTrust, OwnershipProblem } from './branch-trust.ts'
import { readOwnerRecords } from './owner-records.ts'

type RemoteInput = {
  scapeUrl: string
  proofUrl: string
  trustUrl: string
  first?: string
  accept?: boolean
  expected?: CatalogSelection
  laterProofUrls?: readonly string[]
  laterProofs?: readonly string[]
}

const SAFE_PLAY_FILENAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}\.scape$/

function sanitizePlayFileStem(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 64)
    .replace(/[-_]+$/g, '')
}

function safePlayFileName(title: string, project: string): string {
  const stem = sanitizePlayFileStem(title) || sanitizePlayFileStem(project) || 'scape'
  const candidate = `${stem}.scape`
  return SAFE_PLAY_FILENAME_RE.test(candidate) ? candidate : 'scape.scape'
}

function refuse(error: unknown, reading?: TrustReading, logsLeftOut?: string[]): never {
  const message =
    error instanceof Error && !(error instanceof SyntaxError)
      ? error.message
      : 'Cannot read the saved ownership records.'
  // A missing key history can be the reason verification stopped. Keep the warning visible in that case too.
  if (reading && logsLeftOut?.length && (!(error instanceof VaultHttpError) || error.status === 409)) {
    const problem = error instanceof OwnershipProblem ? error : new OwnershipProblem(message, reading)
    problem.review.logsLeftOut = logsLeftOut
    throw problem
  }
  if (error instanceof VaultHttpError) throw error
  throw new VaultHttpError(409, message)
}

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
    const { data } = await fetchVaultNodeJson(`${clean}/api/v1/expressions${qs}`)
    return data
  }

  /** Export the locally held checkpoint and choices only after checking the ownership path. */
  async exportPortableTrust(options: {
    project: string
    branch: string
    policy: Record<string, unknown>
    logs: unknown[]
    changes?: unknown[]
    root?: unknown
    heads?: unknown
  }) {
    try {
      const state = await branchTrust(this.checkpoints, {
        ...options,
        changes: options.changes ?? [],
        root: options.root === undefined ? null : options.root,
        heads: options.heads === undefined ? [] : options.heads,
      })
      state.validate()
      return JSON.parse(state.reading.trust) as Record<string, unknown>
    } catch (error) {
      refuse(error)
    }
  }

  private async prepare(input: RemoteInput) {
    if (input.first !== undefined && (typeof input.first !== 'string' || !/^policy1:[0-9a-f]{64}$/.test(input.first)))
      throw new VaultHttpError(400, 'Enter the first policy ID starting with policy1:.')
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

    try {
      if (input.expected && (trustRaw.project !== input.expected.project || trustRaw.branch !== input.expected.branch))
        throw new VaultHttpError(409, 'The trust file names another project or branch.')
      const node = await readOwnerRecords(trustUrl, input.expected)
      const state = await branchTrust(this.checkpoints, trustRaw, node, input.first)
      return { state, scapeBytes, proofText, later, node }
    } catch (error) {
      refuse(error)
    }
  }

  /** A preview never writes. Confirmation recomputes the same signed destination from the start. */
  async reset(input: RemoteInput, confirm?: unknown, review?: unknown) {
    if (
      !input.first ||
      !input.expected ||
      !isSelection(input.expected) ||
      input.accept !== undefined ||
      (confirm !== undefined && confirm !== true) ||
      (confirm === true) !== (typeof review === 'string') ||
      (confirm === undefined && review !== undefined)
    )
      throw new VaultHttpError(400, 'Select a release and its first policy. Review the checkpoint before confirming.')
    const trustUrl = validateRemoteArtifactUrl(input.trustUrl)
    const node = await readOwnerRecords(trustUrl, input.expected)
    if (!node) throw new VaultHttpError(400, 'Choose a release from the node catalog to review a checkpoint.')
    const raw = await readResetTrust(trustUrl, input.expected.project, input.expected.branch)
    try {
      const state = await branchTrust(this.checkpoints, raw, node, input.first)
      const preview = await resetPreview(state.reading, state.checkpoint, trustUrl)
      state.unchanged()
      if (confirm === undefined) return { ...preview, logsLeftOut: node.logsLeftOut, applied: false }
      if (review !== preview.review)
        throw new VaultHttpError(409, 'The checkpoint or ownership records changed. Review the reset again.')
      this.checkpoints.reset(
        preview.from,
        preview.to === null
          ? null
          : { ...preview.to, project: preview.project, branch: preview.branch, updatedAt: new Date().toISOString() },
      )
      return { ...preview, logsLeftOut: node.logsLeftOut, applied: true }
    } catch (error) {
      if (error instanceof VaultHttpError) throw error
      throw new VaultHttpError(
        409,
        'Could not confirm the checkpoint and the ownership records. Check the saved files.',
      )
    }
  }

  async follow(input: RemoteInput, id: string) {
    if (!input.expected || !input.first || !/^stmt1:[0-9a-f]{64}$/.test(id))
      throw new VaultHttpError(400, 'Select a release, its first policy and a competing record.')
    const { state, node } = await this.prepare(input)
    try {
      return { ...(await state.choose(id)), logsLeftOut: node?.logsLeftOut ?? [] }
    } catch (error) {
      refuse(error, state.reading, node?.logsLeftOut)
    }
  }

  /** Verification never imports a server's checkpoint or choices. Only explicit acceptance writes the result. */
  async verifyRemoteRelease(input: RemoteInput) {
    const { state, scapeBytes, proofText, later, node } = await this.prepare(input)
    const { reading, follow } = state
    let opened
    try {
      state.validate()
      opened = await openRelease(scapeBytes, proofText, reading.trust, input.expected?.manifest, {
        later,
        chosenHere: follow,
      })
    } catch (error) {
      refuse(error, reading, node?.logsLeftOut)
    }

    if (input.expected && !matchesSelection(input.expected, opened))
      throw new VaultHttpError(
        409,
        'The signed release does not match the catalog selection. The saved checkpoint did not change.',
      )
    const scapePal = opened.item.files.get('scape.pal')
    const title = scapePal ? header(new TextDecoder().decode(scapePal)).title : opened.project

    let portableTrust
    if (input.accept) {
      try {
        portableTrust = await state.accept(opened)
      } catch (error) {
        refuse(error)
      }
    }

    return {
      verified: true,
      accepted: Boolean(input.accept),
      title,
      project: opened.project,
      branch: opened.branch,
      first: opened.first,
      firstOwners: reading.policy.owners,
      policy: opened.policy.id,
      rotation: opened.rotation,
      owners: opened.policy.owners,
      threshold: opened.policy.threshold,
      changes: reading.changes.slice(0, opened.steps.length - 1),
      warnings: opened.warnings,
      need: opened.need,
      forked: reading.forked,
      changesIgnored: reading.changesIgnored,
      logsIgnored: reading.logsIgnored,
      nodeForks: node?.forked ?? [],
      logsLeftOut: node?.logsLeftOut ?? [],
      ...(portableTrust ? { portableTrust } : {}),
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

  /**
   * Downloads and cryptographically verifies a remote release end-to-end (`prepare()` + `openRelease()`)
   * without mutating local checkpoints, returning verified package bytes, proof, and trust for isolated
   * sandboxed playback.
   */
  async fetchVerifiedForPlay(input: Omit<RemoteInput, 'accept'>) {
    const { state, scapeBytes, proofText, later, node } = await this.prepare({
      first: input.first,
      expected: input.expected,
      scapeUrl: input.scapeUrl,
      proofUrl: input.proofUrl,
      trustUrl: input.trustUrl,
      ...(input.laterProofUrls !== undefined ? { laterProofUrls: input.laterProofUrls } : {}),
      ...(input.laterProofs !== undefined ? { laterProofs: input.laterProofs } : {}),
    })
    const { reading, follow } = state
    let opened
    try {
      state.validate()
      opened = await openRelease(scapeBytes, proofText, reading.trust, input.expected?.manifest, {
        later,
        chosenHere: follow,
      })
    } catch (error) {
      refuse(error, reading, node?.logsLeftOut)
    }

    if (input.expected && !matchesSelection(input.expected, opened)) {
      throw new VaultHttpError(
        409,
        'The signed release does not match the catalog selection. Refusing to open an unverified package.',
      )
    }

    const scapePal = opened.item.files.get('scape.pal')
    const title = scapePal ? header(new TextDecoder().decode(scapePal)).title : opened.project

    return {
      fileName: safePlayFileName(title, opened.project),
      title,
      manifest: opened.item.id,
      packageBase64: encodeB64(scapeBytes),
      proofJson: proofText,
      trustJson: reading.trust,
      ...(later?.length ? { laterProofsJson: later } : {}),
      verification: {
        verified: true as const,
        title,
        project: opened.project,
        branch: opened.branch,
        first: opened.first,
        firstOwners: reading.policy.owners,
        policy: opened.policy.id,
        rotation: opened.rotation,
        owners: opened.policy.owners,
        threshold: opened.policy.threshold,
        changes: reading.changes.slice(0, opened.steps.length - 1),
        warnings: opened.warnings,
        need: opened.need,
        forked: reading.forked,
        changesIgnored: reading.changesIgnored,
        logsIgnored: reading.logsIgnored,
        nodeForks: node?.forked ?? [],
        logsLeftOut: node?.logsLeftOut ?? [],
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
      },
    }
  }
}
