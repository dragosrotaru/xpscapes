import { MAX_PROOF, openRelease } from '@xpscapes/scape-core/proof'
import { header } from '@xpscapes/scape-core/scape/header'
import { normalizeVaultNodeOrigin, validateRemoteArtifactUrl } from '../../../lib/node-url.ts'
import { VaultHttpError } from '../../../lib/security.ts'
import type { CheckpointsRepo } from '../_repo/checkpoints-repo.ts'

const MAX_LATER_PROOFS = 1024
const LATER_FETCH_CONCURRENCY = 8

async function readResponseTextBounded(res: Response, maxBytes: number, label: string): Promise<string> {
  const lenHeader = res.headers.get('content-length')
  if (lenHeader !== null) {
    const declared = Number(lenHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new VaultHttpError(502, `Remote ${label} exceeds ${maxBytes} byte limit.`)
    }
  }
  if (!res.body) {
    const bytes = new Uint8Array(await res.arrayBuffer())
    if (bytes.byteLength > maxBytes) {
      throw new VaultHttpError(502, `Remote ${label} exceeds ${maxBytes} byte limit.`)
    }
    return new TextDecoder().decode(bytes)
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel()
      throw new VaultHttpError(502, `Remote ${label} exceeds ${maxBytes} byte limit.`)
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(out)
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
    laterProofUrls?: readonly string[]
    laterProofs?: readonly string[]
  }) {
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
      later = input.laterProofs.map((raw) => {
        if (typeof raw !== 'string' || !raw.length || raw.length > MAX_PROOF) {
          throw new VaultHttpError(400, 'Every entry in laterProofs must be a non-empty proof JSON string.')
        }
        return raw
      })
    }

    const [scapeRes, proofRes, trustRes] = await Promise.all([fetch(scapeUrl), fetch(proofUrl), fetch(trustUrl)])
    if (!scapeRes.ok || !proofRes.ok || !trustRes.ok) {
      throw new VaultHttpError(502, 'Could not download release artifacts from node.')
    }
    const scapeBytes = new Uint8Array(await scapeRes.arrayBuffer())
    const proofText = await readResponseTextBounded(proofRes, MAX_PROOF, 'release proof')
    const trustRaw = JSON.parse(await readResponseTextBounded(trustRes, MAX_PROOF, 'release trust')) as Record<
      string,
      unknown
    >

    if (validatedLaterUrls && validatedLaterUrls.length > 0) {
      const fetched = Array.from<string>({ length: validatedLaterUrls.length })
      let nextIdx = 0
      const workers = Math.min(LATER_FETCH_CONCURRENCY, validatedLaterUrls.length)
      await Promise.all(
        Array.from({ length: workers }, async () => {
          while (nextIdx < validatedLaterUrls.length) {
            const idx = nextIdx++
            const res = await fetch(validatedLaterUrls[idx]!)
            if (!res.ok) {
              throw new VaultHttpError(502, 'Could not download later release proof from node.')
            }
            fetched[idx] = await readResponseTextBounded(res, MAX_PROOF, 'later release proof')
          }
        }),
      )
      later = fetched
    }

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
      trustRaw.checkpoint = { id: savedCheckpoint.id, sequence: savedCheckpoint.sequence }
    }

    let opened
    try {
      opened = await openRelease(
        scapeBytes,
        proofText,
        JSON.stringify(trustRaw),
        undefined,
        later?.length ? { later } : undefined,
      )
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
