import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createWriteStream, readFileSync, renameSync, rmSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import type { LogState } from '@xpscapes/protocol/keylog'
import { verifyRelease } from '@xpscapes/protocol/release'
import { unpack } from '@xpscapes/scape-core/package'
import { header } from '@xpscapes/scape-core/scape/header'
import { decodeBase64Strict, HttpError } from '../../../lib/http.ts'
import type { ExpressionsService } from '../../expressions/_services/expressions-service.ts'
import type { WireSignedEntry } from '../../identities/_domain/identity.ts'
import type { IdentitiesService } from '../../identities/_services/identities-service.ts'
import type { StoredRepoMeta } from '../../repos/_domain/policy.ts'
import type { ReposService } from '../../repos/_services/repos-service.ts'
import {
  buildPreviewTrustObject,
  decodeVerifiedRelease,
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
  private readonly maxPackageBytes: number
  private readonly uploadTickets = new Map<string, UploadTicket>()
  private readonly repoLocks = new Map<string, Promise<unknown>>()

  constructor(options: {
    repo: ReleasesRepo
    repos: ReposService
    identities: IdentitiesService
    expressions: ExpressionsService
    maxPackageBytes: number
  }) {
    this.repo = options.repo
    this.repos = options.repos
    this.identities = options.identities
    this.expressions = options.expressions
    this.maxPackageBytes = options.maxPackageBytes
  }

  getIndex(
    repoName: string,
    pagination?: { limit?: number; cursor?: number },
  ): StoredRepoReleases & {
    readonly total: number
    readonly nextCursor: number | null
  } {
    const meta = this.repos.get(repoName)
    if (!meta) throw new HttpError(404, `Repository ${repoName} not found.`)
    const full = this.repo.getIndex(meta.name)
    const total = full.releases.length
    if (!pagination || (pagination.limit === undefined && pagination.cursor === undefined)) {
      return { ...full, total, nextCursor: null }
    }
    const limit = Math.min(200, Math.max(1, Math.floor(pagination.limit ?? 50)))
    const cursor = pagination.cursor
    const filtered =
      cursor !== undefined && Number.isSafeInteger(cursor)
        ? full.releases.filter((r) => r.sequence > cursor)
        : full.releases
    const page = filtered.slice(0, limit)
    const hasMore = filtered.length > page.length
    const nextCursor = hasMore && page.length > 0 ? page.at(-1)!.sequence : null
    return {
      repo: full.repo,
      latest: full.latest,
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

  private async loadOwnerLogs(meta: StoredRepoMeta): Promise<{
    logs: Map<string, LogState>
    wireLogs: (readonly WireSignedEntry[])[]
  }> {
    const logs = new Map<string, LogState>()
    const wireLogs: (readonly WireSignedEntry[])[] = []
    for (const owner of meta.policy.owners) {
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
    checkpoint?: { id: string; sequence: number },
  ) {
    // Strict verify-before-parse: verify signatures over raw bytes against stored policy FIRST.
    const { logs, wireLogs } = await this.loadOwnerLogs(meta)
    const check = await verifyRelease(parsed.recordBytes, parsed.signatures, {
      logs,
      policy: meta.policy,
      checkpoint,
      expected: expectedManifest ? { manifest: expectedManifest } : undefined,
    })
    if (check.status !== 'verified' || !check.id || !check.manifest) {
      throw new HttpError(403, `Release verification failed (${check.status}): ${check.reason ?? 'incomplete proof'}`)
    }
    const claim = decodeVerifiedRelease(parsed.recordBytes)
    if (claim.project !== meta.project || claim.branch !== meta.releaseBranch) {
      throw new HttpError(
        403,
        `Release project/branch mismatch: repository pins ${meta.project} / ${meta.releaseBranch}.`,
      )
    }
    if (claim.policyVersion !== meta.policy.version) {
      throw new HttpError(403, 'Release policyVersion does not match the pinned repository policy.')
    }
    return { check, claim, wireLogs }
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
    const parsedProof = parseWireProof((body as Record<string, unknown>).proof)
    const { check } = await this.verifyProofAgainstStoredPolicy(meta, parsedProof)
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

  private verifyCommitReachable(meta: StoredRepoMeta, commit: { algorithm: 'sha1' | 'sha256'; id: string }): void {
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
    const branchRef = `refs/heads/${meta.branch}`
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
      await this.verifyProofAgainstStoredPolicy(meta, parsedProof, expectedManifest)
    }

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
          if (written > this.maxPackageBytes) {
            req.pause()
            fail(new HttpError(413, `Package exceeds ${this.maxPackageBytes} byte limit.`))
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

  async publish(repoName: string, body: unknown): Promise<{ status: 200 | 201; release: StoredReleaseEntry }> {
    const meta = this.repos.get(repoName)
    if (!meta) throw new HttpError(404, `Repository ${repoName} not found.`)
    return this.withRepoLock(meta.name, () => this.publishLocked(meta, body))
  }

  private async publishLocked(
    meta: StoredRepoMeta,
    body: unknown,
  ): Promise<{ status: 200 | 201; release: StoredReleaseEntry }> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'Expected JSON body with proof (and optional packageBase64 for packages under 16 MiB).')
    }
    const obj = body as Record<string, unknown>
    const parsedProof = parseWireProof(obj.proof)
    const index = this.repo.getIndex(meta.name)
    const checkpoint = index.latest ? { id: index.latest.id, sequence: index.latest.sequence } : undefined

    const { check, claim, wireLogs } = await this.verifyProofAgainstStoredPolicy(
      meta,
      parsedProof,
      undefined,
      checkpoint,
    )

    // Strict freshness: accept ONLY first (no checkpoint, seq 0, prev null), next, or same (idempotent 200).
    if (!checkpoint) {
      if (claim.sequence !== 0 || claim.previous !== null) {
        throw new HttpError(409, 'First release for a repository must have sequence 0 and previous null.')
      }
    } else if (check.freshness === 'same') {
      return { status: 200, release: index.latest! }
    } else if (check.freshness !== 'next') {
      throw new HttpError(
        409,
        `Release freshness refused (${check.freshness}): expected direct successor of ${checkpoint.id} (sequence ${checkpoint.sequence + 1}).`,
      )
    }

    this.verifyCommitReachable(meta, claim.commit)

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
      project: meta.project,
      branch: meta.releaseBranch,
      policy: meta.policy,
      ownerLogs: wireLogs,
    })

    this.repo.saveReleaseArtifacts({
      repo: meta.name,
      releaseHex,
      packageBytes,
      proof: parsedProof.wire,
      trust,
    })

    const extractedExpressions = await this.expressions.extractRelease({
      packageBytes,
      manifest: check.manifest!,
      releaseId: check.id!,
      sequence: claim.sequence,
      repoName: meta.name,
      project: meta.project,
      branch: meta.releaseBranch,
    })

    const entry: StoredReleaseEntry = {
      id: check.id!,
      releaseHex,
      sequence: claim.sequence,
      previous: claim.previous,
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

    this.repo.saveIndex({
      repo: meta.name,
      latest: entry,
      releases: [...index.releases, entry],
    })

    // Persist expression records only AFTER the release index is committed so a crash never leaves 404 pointers.
    this.expressions.saveAll(extractedExpressions)

    return { status: 201, release: entry }
  }
}
