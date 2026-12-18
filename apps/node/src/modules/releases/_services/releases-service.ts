import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createWriteStream, readFileSync, renameSync, rmSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import type { LogState } from '@xpscapes/protocol/keylog'
import type { OwnerPolicy } from '@xpscapes/protocol/release'
import { verifyRelease } from '@xpscapes/protocol/release'
import { unpack } from '@xpscapes/scape-core/package'
import { header } from '@xpscapes/scape-core/scape/header'
import { decodeBase64Strict, HttpError } from '../../../lib/http.ts'
import type { ExpressionsService } from '../../expressions/_services/expressions-service.ts'
import type { GrantsService } from '../../grants/_services/grants-service.ts'
import type { WireSignedEntry } from '../../identities/_domain/identity.ts'
import type { IdentitiesService } from '../../identities/_services/identities-service.ts'
import { allRepoBranches, type RepoBranchTarget, type StoredRepoMeta } from '../../repos/_domain/policy.ts'
import type { ReposService } from '../../repos/_services/repos-service.ts'
import {
  buildPreviewTrustObject,
  decodeVerifiedRelease,
  parseWireLater,
  parseWireProof,
  validateHex64,
  type ParsedProof,
  type StoredReleaseEntry,
  type StoredRepoReleases,
} from '../_domain/release-record.ts'
import type { ReleasesRepo } from '../_repo/releases-repo.ts'

const MAX_INLINE_PACKAGE_BYTES = 16 * 1024 * 1024
const UPLOAD_TICKET_TTL_MS = 5 * 60 * 1000

type UploadTicket = {
  readonly repo: string
  readonly manifestHex: string
  readonly expiresAt: number
}

export class ReleasesService {
  private readonly repo: ReleasesRepo
  private readonly repos: ReposService
  private readonly identities: IdentitiesService
  private readonly expressions: ExpressionsService
  private readonly grants?: GrantsService
  private readonly maxPackageBytes: number
  private readonly uploadTickets = new Map<string, UploadTicket>()
  private readonly repoLocks = new Map<string, Promise<unknown>>()

  constructor(options: {
    repo: ReleasesRepo
    repos: ReposService
    identities: IdentitiesService
    expressions: ExpressionsService
    grants?: GrantsService
    maxPackageBytes: number
  }) {
    this.repo = options.repo
    this.repos = options.repos
    this.identities = options.identities
    this.expressions = options.expressions
    this.grants = options.grants
    this.maxPackageBytes = options.maxPackageBytes
  }

  getIndex(
    repoName: string,
    pagination?: { limit?: number; cursor?: number; branch?: string },
  ): StoredRepoReleases & {
    readonly total: number
    readonly nextCursor: number | null
  } {
    const meta = this.repos.get(repoName)
    if (!meta) throw new HttpError(404, `Repository ${repoName} not found.`)
    const full = this.repo.getIndex(meta.name)
    const branchFilter = pagination?.branch
    const scopedReleases = branchFilter
      ? full.releases.filter(
          (r) => (r.releaseBranch ?? meta.releaseBranch) === branchFilter || (r.branch ?? meta.branch) === branchFilter,
        )
      : full.releases
    const scopedLatest = branchFilter ? (scopedReleases.at(-1) ?? null) : full.latest
    const total = scopedReleases.length
    if (!pagination || (pagination.limit === undefined && pagination.cursor === undefined)) {
      return {
        repo: full.repo,
        latest: scopedLatest,
        releases: scopedReleases,
        total,
        nextCursor: null,
      }
    }
    const limit = Math.min(200, Math.max(1, Math.floor(pagination.limit ?? 50)))
    const cursor = pagination.cursor
    const filtered =
      cursor !== undefined && Number.isSafeInteger(cursor)
        ? scopedReleases.filter((r) => r.sequence > cursor)
        : scopedReleases
    const page = filtered.slice(0, limit)
    const hasMore = filtered.length > page.length
    const nextCursor = hasMore && page.length > 0 ? page.at(-1)!.sequence : null
    return {
      repo: full.repo,
      latest: scopedLatest,
      releases: page,
      total,
      nextCursor,
    }
  }

  getReleaseById(repoName: string, idOrHex: string): StoredReleaseEntry | null {
    const meta = this.repos.get(repoName)
    if (!meta) throw new HttpError(404, `Repository ${repoName} not found.`)
    const full = this.repo.getIndex(meta.name)
    return full.releases.find((r) => r.id === idOrHex || r.releaseHex === idOrHex) ?? null
  }

  readScape(repoName: string, releaseHex: string): Uint8Array | null {
    return this.repo.readArtifact(this.repo.releaseScapePath(repoName, releaseHex))
  }

  /** Serves a published `.scape` package by manifest digest (used by site Node Explorer `packageUrl`). */
  readPublishedPackage(repoName: string, manifestHex: string): Uint8Array | null {
    const meta = this.repos.get(repoName)
    if (!meta) return null
    const cleanHex = validateHex64(manifestHex, 'manifestHex')
    const index = this.repo.getIndex(meta.name)
    const match = index.releases.find((r) => r.manifestHex === cleanHex)
    if (!match) return null
    return this.repo.readArtifact(this.repo.releaseScapePath(meta.name, match.releaseHex))
  }

  readProof(repoName: string, releaseHex: string): Uint8Array | null {
    return this.repo.readArtifact(this.repo.releaseProofPath(repoName, releaseHex))
  }

  readTrust(repoName: string, releaseHex: string): Uint8Array | null {
    return this.repo.readArtifact(this.repo.releaseTrustPath(repoName, releaseHex))
  }

  private async loadPolicyOwnerLogs(policy: OwnerPolicy): Promise<{
    logs: Map<string, LogState>
    wireLogs: (readonly WireSignedEntry[])[]
  }> {
    const logs = new Map<string, LogState>()
    const wireLogs: (readonly WireSignedEntry[])[] = []
    for (const owner of policy.owners) {
      const verified = await this.identities.verifyStored(owner)
      if (!verified) {
        throw new HttpError(500, `Stored identity for policy owner ${owner} is missing.`)
      }
      logs.set(owner, verified.state)
      wireLogs.push(verified.record.log)
    }
    return { logs, wireLogs }
  }

  private async verifyProofAgainstStoredPolicy(
    meta: StoredRepoMeta,
    parsed: ParsedProof,
    expectedManifest?: string,
    resolveCheckpoint?: (target: RepoBranchTarget) => { id: string; sequence: number } | undefined,
    options?: { later?: readonly Uint8Array[] },
  ) {
    // Strict verify-before-parse: verify signatures over raw bytes against stored policies FIRST.
    const branches = allRepoBranches(meta)
    const uniquePolicies = new Map<string, OwnerPolicy>()
    for (const target of branches) {
      if (!uniquePolicies.has(target.policy.id)) {
        uniquePolicies.set(target.policy.id, target.policy)
      }
    }

    const later = options?.later
    const laterOption = later?.length ? { later } : {}

    let matchedPolicy: OwnerPolicy | null = null
    let matchedLogs: Map<string, LogState> | null = null
    let matchedWireLogs: (readonly WireSignedEntry[])[] | null = null
    let baseCheck: Awaited<ReturnType<typeof verifyRelease>> | null = null

    for (const policy of uniquePolicies.values()) {
      const { logs, wireLogs } = await this.loadPolicyOwnerLogs(policy)
      const check = await verifyRelease(parsed.recordBytes, parsed.signatures, {
        logs,
        policy,
        expected: expectedManifest ? { manifest: expectedManifest } : undefined,
        ...laterOption,
      })
      baseCheck = check
      if (check.status === 'verified' && check.id && check.manifest) {
        matchedPolicy = policy
        matchedLogs = logs
        matchedWireLogs = wireLogs
        break
      }
    }

    if (!matchedPolicy || !matchedLogs || !matchedWireLogs || !baseCheck || baseCheck.status !== 'verified') {
      throw new HttpError(
        403,
        `Release verification failed (${baseCheck?.status ?? 'invalid'}): ${baseCheck?.reason ?? 'incomplete proof'}`,
      )
    }

    const claim = decodeVerifiedRelease(parsed.recordBytes)
    const target = branches.find(
      (b) => b.policy.id === matchedPolicy.id && b.project === claim.project && b.releaseBranch === claim.branch,
    )
    if (!target) {
      throw new HttpError(
        403,
        `Release project/branch mismatch: ${claim.project} / ${claim.branch} is not authorized on repository ${meta.name}.`,
      )
    }
    if (claim.policyVersion !== target.policy.version) {
      throw new HttpError(403, 'Release policyVersion does not match the pinned repository policy.')
    }

    const checkpoint = resolveCheckpoint ? resolveCheckpoint(target) : undefined
    let finalCheck = baseCheck
    if (checkpoint) {
      finalCheck = await verifyRelease(parsed.recordBytes, parsed.signatures, {
        logs: matchedLogs,
        policy: target.policy,
        checkpoint,
        expected: expectedManifest ? { manifest: expectedManifest } : undefined,
        ...laterOption,
      })
      if (finalCheck.status !== 'verified' || !finalCheck.id || !finalCheck.manifest) {
        throw new HttpError(
          403,
          `Release verification failed (${finalCheck.status}): ${finalCheck.reason ?? 'incomplete proof'}`,
        )
      }
    }
    return { check: finalCheck, claim, wireLogs: matchedWireLogs, target, checkpoint }
  }

  private async verifyFreshUploadProof(
    meta: StoredRepoMeta,
    parsedProof: ParsedProof,
    expectedManifest?: string,
    options?: { later?: readonly Uint8Array[] },
  ) {
    const index = this.repo.getIndex(meta.name)
    // HG-7: Require a FRESH next-sequence proof (blocking anyone from replaying old public /proofs/*.proof.json for unlimited uploads).
    const verified = await this.verifyProofAgainstStoredPolicy(
      meta,
      parsedProof,
      expectedManifest,
      (resolvedTarget) => {
        const branchReleases = index.releases.filter(
          (r) =>
            (r.releaseBranch ?? meta.releaseBranch) === resolvedTarget.releaseBranch &&
            (r.project ?? meta.project) === resolvedTarget.project,
        )
        const latest = branchReleases.at(-1)
        return latest ? { id: latest.id, sequence: latest.sequence } : undefined
      },
      options,
    )
    if (!verified.checkpoint) {
      if (verified.claim.sequence !== 0 || verified.claim.previous !== null) {
        throw new HttpError(409, 'Package upload requires a fresh sequence 0 proof (previous: null).')
      }
    } else if (verified.check.freshness !== 'next' && verified.check.freshness !== 'resolved') {
      throw new HttpError(
        409,
        `Package upload refused (${verified.check.freshness}): proof must be the direct next or conflict-resolving release (sequence ${verified.checkpoint.sequence + 1}).`,
      )
    }
    return verified
  }

  /**
   * Authorizes a large `.scape` upload (up to 256 MiB) by verifying `{ proof }` in a JSON request body
   * (avoiding 8 KiB / 16 KiB HTTP header limits for multi-owner PQ proofs) and issuing a short-lived upload ticket.
   */
  async createUploadTicket(
    repoName: string,
    body: unknown,
  ): Promise<{ upload: string; manifest: string; manifestHex: string; expiresAt: string }> {
    const meta = this.repos.get(repoName)
    if (!meta) throw new HttpError(404, `Repository ${repoName} not found.`)
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'Expected JSON body { proof }.')
    }
    const obj = body as Record<string, unknown>
    const parsedProof = parseWireProof(obj.proof)
    const later = obj.later !== undefined ? parseWireLater(obj.later) : undefined
    const { check } = await this.verifyFreshUploadProof(
      meta,
      parsedProof,
      undefined,
      later?.length ? { later } : undefined,
    )
    this.grants?.assertWriteAllowed({ person: meta.owner, surface: 'public' })
    const manifest = check.manifest!
    const manifestHex = manifest.slice('sha256:'.length)

    // Prune expired tickets
    const now = Date.now()
    for (const [k, ticket] of this.uploadTickets) {
      if (ticket.expiresAt <= now) this.uploadTickets.delete(k)
    }

    const upload = randomBytes(16).toString('hex')
    const expiresAt = now + UPLOAD_TICKET_TTL_MS
    this.uploadTickets.set(upload, { repo: meta.name, manifestHex, expiresAt })
    return { upload, manifest, manifestHex, expiresAt: new Date(expiresAt).toISOString() }
  }

  private verifyCommitReachable(
    meta: StoredRepoMeta,
    commit: { algorithm: 'sha1' | 'sha256'; id: string },
    gitBranch: string,
  ): void {
    const bareDir = this.repos.barePath(meta)
    const fmt = spawnSync('git', ['-C', bareDir, 'config', '--get', 'extensions.objectformat'], {
      encoding: 'utf8',
    })
    const repoAlgorithm = fmt.status === 0 && fmt.stdout.trim() === 'sha256' ? 'sha256' : 'sha1'
    if (commit.algorithm !== repoAlgorithm) {
      throw new HttpError(
        409,
        `Release commit algorithm (${commit.algorithm}) does not match repository object format (${repoAlgorithm}).`,
      )
    }
    const branchRef = `refs/heads/${gitBranch}`
    const reachable = spawnSync('git', ['-C', bareDir, 'merge-base', '--is-ancestor', commit.id, branchRef], {
      encoding: 'utf8',
    })
    if (reachable.status !== 0) {
      throw new HttpError(
        409,
        `Release commit ${commit.id} is not reachable from ${branchRef}. Push the signed Git commit first.`,
      )
    }
  }

  /**
   * Streams a raw `.scape` package (up to 256 MiB) to disk ONLY AFTER verifying either:
   * - a short-lived `?upload=<id>` ticket from `POST /api/v1/repos/:name/uploads` (supports arbitrary-size PQ proofs), or
   * - a compact `X-XP-Proof` header (for small single-key proofs under 8 KiB).
   */
  async stagePackageStream(
    repoName: string,
    manifestHex: string,
    req: IncomingMessage,
    uploadTicketId?: string,
  ): Promise<{ manifest: string; bytes: number }> {
    const meta = this.repos.get(repoName)
    if (!meta) throw new HttpError(404, `Repository ${repoName} not found.`)
    const cleanHex = validateHex64(manifestHex, 'manifestHex')
    const expectedManifest = `sha256:${cleanHex}`

    if (uploadTicketId) {
      const ticket = this.uploadTickets.get(uploadTicketId)
      if (!ticket || ticket.expiresAt <= Date.now()) {
        this.uploadTickets.delete(uploadTicketId)
        throw new HttpError(403, 'Upload ticket is missing or expired. Request a new ticket from POST /uploads.')
      }
      if (ticket.repo !== meta.name || ticket.manifestHex !== cleanHex) {
        throw new HttpError(403, 'Upload ticket is bound to a different repository or manifest digest.')
      }
      this.uploadTickets.delete(uploadTicketId)
    } else {
      const rawProofHeader = req.headers['x-xp-proof']
      if (typeof rawProofHeader !== 'string' || !rawProofHeader.length) {
        throw new HttpError(401, 'Provide ?upload=<ticket> from POST /uploads or an X-XP-Proof header.')
      }
      let parsedProofJson: unknown
      try {
        const decoded = decodeBase64Strict(rawProofHeader, 256 * 1024)
        parsedProofJson = JSON.parse(new TextDecoder().decode(decoded)) as unknown
      } catch (error) {
        if (error instanceof HttpError) throw error
        throw new HttpError(400, 'Malformed X-XP-Proof JSON header.')
      }
      const parsedProof = parseWireProof(parsedProofJson)
      await this.verifyFreshUploadProof(meta, parsedProof, expectedManifest)
    }

    const runStage = async (): Promise<{ manifest: string; bytes: number }> => {
      const allowance = this.grants?.assertWriteAllowed({ person: meta.owner, surface: 'public' })
      const effectiveMaxBytes = Math.min(
        this.maxPackageBytes,
        allowance?.remainingBytes ?? this.maxPackageBytes,
        allowance?.maxObjectBytes ?? this.maxPackageBytes,
      )
      const targetPath = this.repo.stagedPackagePath(meta.name, cleanHex)
      const tempPath = `${targetPath}.tmp.${process.pid}.${randomBytes(8).toString('hex')}`
      let written = 0

      try {
        await new Promise<void>((resolve, reject) => {
          const out = createWriteStream(tempPath, { mode: 0o644 })
          let finished = false
          const fail = (err: Error) => {
            if (finished) return
            finished = true
            req.unpipe(out)
            out.destroy()
            reject(err)
          }
          req.on('data', (chunk: Buffer) => {
            if (finished) return
            written += chunk.byteLength
            if (written > effectiveMaxBytes) {
              req.pause()
              fail(new HttpError(413, `Package exceeds ${effectiveMaxBytes} byte limit.`))
            }
          })
          req.on('error', fail)
          out.on('error', fail)
          out.on('finish', () => {
            if (finished) return
            finished = true
            resolve()
          })
          req.pipe(out)
        })

        const buf = readFileSync(tempPath)
        const ab = new ArrayBuffer(buf.byteLength)
        const bytes = new Uint8Array(ab)
        bytes.set(buf)
        try {
          await unpack(bytes, expectedManifest)
        } catch (error) {
          throw new HttpError(400, error instanceof Error ? error.message : 'Package unpack or manifest digest failed.')
        }
        renameSync(tempPath, targetPath)
        return { manifest: expectedManifest, bytes: written }
      } catch (error) {
        rmSync(tempPath, { force: true })
        throw error
      }
    }
    return this.grants ? this.grants.withGuestLock(meta.owner, runStage) : runStage()
  }

  /** N2: Serialize release writes per repository so concurrent publishes cannot lose updates or create hidden forks. */
  private withRepoLock<T>(repoName: string, task: () => Promise<T>): Promise<T> {
    const prev = this.repoLocks.get(repoName) ?? Promise.resolve()
    const next = prev.then(task, task)
    const settled = next.then(
      () => undefined,
      () => undefined,
    )
    const cleanup = settled.then(() => {
      if (this.repoLocks.get(repoName) === cleanup) {
        this.repoLocks.delete(repoName)
      }
    })
    this.repoLocks.set(repoName, cleanup)
    return next
  }

  async publish(
    repoName: string,
    body: unknown,
    options?: { later?: readonly Uint8Array[] },
  ): Promise<{ status: 200 | 201; release: StoredReleaseEntry }> {
    const meta = this.repos.get(repoName)
    if (!meta) throw new HttpError(404, `Repository ${repoName} not found.`)
    const locked = () => this.withRepoLock(meta.name, () => this.publishLocked(meta, body, options))
    return this.grants ? this.grants.withGuestLock(meta.owner, locked) : locked()
  }

  private async publishLocked(
    meta: StoredRepoMeta,
    body: unknown,
    options?: { later?: readonly Uint8Array[] },
  ): Promise<{ status: 200 | 201; release: StoredReleaseEntry }> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'Expected JSON body with proof (and optional packageBase64 for packages under 16 MiB).')
    }
    const obj = body as Record<string, unknown>
    const parsedProof = parseWireProof(obj.proof)
    const bodyLater = obj.later !== undefined ? parseWireLater(obj.later) : undefined
    const later = options?.later ?? bodyLater
    const index = this.repo.getIndex(meta.name)
    let branchLatest: StoredReleaseEntry | null = null

    const { check, claim, wireLogs, target, checkpoint } = await this.verifyProofAgainstStoredPolicy(
      meta,
      parsedProof,
      undefined,
      (resolvedTarget) => {
        const branchReleases = index.releases.filter(
          (r) =>
            (r.releaseBranch ?? meta.releaseBranch) === resolvedTarget.releaseBranch &&
            (r.project ?? meta.project) === resolvedTarget.project,
        )
        branchLatest = branchReleases.at(-1) ?? null
        return branchLatest ? { id: branchLatest.id, sequence: branchLatest.sequence } : undefined
      },
      later?.length ? { later } : undefined,
    )

    // Strict freshness: accept ONLY first (no checkpoint, seq 0, prev null), next, resolved, or same (idempotent 200).
    if (!checkpoint) {
      if (claim.sequence !== 0 || claim.previous !== null) {
        throw new HttpError(
          409,
          `First release for branch ${target.releaseBranch} must have sequence 0 and previous null.`,
        )
      }
    } else if (check.freshness === 'same') {
      return { status: 200, release: branchLatest! }
    } else if (check.freshness !== 'next' && check.freshness !== 'resolved') {
      throw new HttpError(
        409,
        `Release freshness refused (${check.freshness}): expected direct successor or conflict resolution of ${checkpoint.id} (sequence ${checkpoint.sequence + 1}).`,
      )
    }

    this.verifyCommitReachable(meta, claim.commit, target.branch)

    const manifestHex = check.manifest!.slice('sha256:'.length)
    let packageBytes: Uint8Array<ArrayBuffer>
    if (typeof obj.packageBase64 === 'string' && obj.packageBase64.length > 0) {
      packageBytes = decodeBase64Strict(obj.packageBase64, MAX_INLINE_PACKAGE_BYTES)
    } else {
      const staged = this.repo.readStagedPackage(meta.name, manifestHex)
      if (!staged) {
        throw new HttpError(
          400,
          `Missing package for ${check.manifest}. Upload via PUT /api/v1/repos/${meta.name}/packages/${manifestHex}.scape first or pass packageBase64.`,
        )
      }
      packageBytes = staged
    }

    let unpacked
    try {
      unpacked = await unpack(packageBytes, check.manifest!)
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : 'Package verification failed.')
    }

    this.grants?.assertWriteAllowed({
      person: meta.owner,
      surface: 'public',
      addBytes: packageBytes.byteLength,
      objectBytes: packageBytes.byteLength,
    })

    const scapePalBytes = unpacked.files.get('scape.pal')
    let title = meta.name
    if (scapePalBytes) {
      try {
        title = header(new TextDecoder().decode(scapePalBytes)).title
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : 'Invalid scape.pal header.')
      }
    }
    const releaseHex = check.id!.slice('stmt1:'.length)
    const trust = buildPreviewTrustObject({
      project: target.project,
      branch: target.releaseBranch,
      policy: target.policy,
      ownerLogs: wireLogs,
    })

    this.repo.saveReleaseArtifacts({
      repo: meta.name,
      releaseHex,
      packageBytes,
      proof: parsedProof.wire,
      trust,
    })
    // HG-6: Clean up any staged upload copy once release artifacts are atomically committed so disk is not doubled.
    rmSync(this.repo.stagedPackagePath(meta.name, manifestHex), { force: true })

    const extractedExpressions = await this.expressions.extractRelease({
      packageBytes,
      manifest: check.manifest!,
      releaseId: check.id!,
      sequence: claim.sequence,
      repoName: meta.name,
      project: target.project,
      branch: target.releaseBranch,
    })

    const entry: StoredReleaseEntry = {
      id: check.id!,
      releaseHex,
      sequence: claim.sequence,
      previous: claim.previous,
      branch: target.branch,
      releaseBranch: target.releaseBranch,
      project: target.project,
      manifest: check.manifest!,
      manifestHex,
      commit: claim.commit,
      title,
      scapeBytes: packageBytes.byteLength,
      scapeUrl: `/api/v1/repos/${meta.name}/scapes/${releaseHex}.scape`,
      proofUrl: `/api/v1/repos/${meta.name}/proofs/${releaseHex}.proof.json`,
      trustUrl: `/api/v1/repos/${meta.name}/trust/${releaseHex}.trust.json`,
      expressions: extractedExpressions.map((e) => e.id),
      publishedAt: new Date().toISOString(),
    }

    const nextLatest = target.isPrimary || !index.latest ? entry : index.latest
    this.repo.saveIndex({
      repo: meta.name,
      latest: nextLatest,
      releases: [...index.releases, entry],
    })

    // Persist expression records only AFTER the release index is committed so a crash never leaves 404 pointers.
    this.expressions.saveAll(extractedExpressions)

    return { status: 201, release: entry }
  }
}
