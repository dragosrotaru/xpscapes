import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createWriteStream, readFileSync, renameSync, rmSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verifyRelease } from '@xpscapes/protocol/release'
import { mirror } from '../../../../service.mjs'
import { staleCheckpoint } from '@xpscapes/protocol/rotation'
import {
  checkpointMoves,
  readerOf,
  roleNameText,
  roleOf,
  SCOPE_LIMITS,
  type ScopeCheckpoint,
} from '@xpscapes/protocol/scope'
import { TreeFault } from '@xpscapes/protocol/tree'
import { GitReadFault, readBareRepository } from '@xpscapes/protocol/tree-git'
import { MAX_PROOF } from '@xpscapes/scape-core/proof'
import type { OwnersService } from '../../owners/_services/owners-service.ts'
import { unpack } from '@xpscapes/scape-core/package'
import { header } from '@xpscapes/scape-core/scape/header'
import { decodeBase64Strict, EXACT_UTF8, HttpError } from '../../../lib/http.ts'
import type { ExpressionsService } from '../../expressions/_services/expressions-service.ts'
import type { GrantsService } from '../../grants/_services/grants-service.ts'
import type { IdentitiesService } from '../../identities/_services/identities-service.ts'
import {
  DEFAULT_GIT_OBJECT_FORMAT,
  validateGitBranchName,
  validateObjectFormat,
  type StoredRepoMeta,
} from '../../repos/_domain/policy.ts'
import type { ReposService } from '../../repos/_services/repos-service.ts'
import type { PinnedRoot } from '../../scope/_domain/roots.ts'
import type { RootsService } from '../../scope/_services/roots-service.ts'
import type { ScopeService } from '../../scope/_services/scope-service.ts'
import {
  buildPreviewTrustObject,
  decodeVerifiedRelease,
  parseWireLater,
  parseWireProof,
  releaseTarget,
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

type SourceUploadTicket = {
  readonly repo: string
  readonly gitBranch: string
  readonly commit: { readonly algorithm: 'sha1' | 'sha256'; readonly id: string }
  readonly sourceTree: string
  readonly expiresAt: number
}

export class ReleasesService {
  private readonly repo: ReleasesRepo
  private readonly repos: ReposService
  private readonly identities: IdentitiesService
  private readonly expressions: ExpressionsService
  private readonly grants?: GrantsService
  private readonly roots?: RootsService
  private readonly scope?: ScopeService
  private readonly maxPackageBytes: number
  private readonly maxGitPushBytes: number
  private readonly uploadTickets = new Map<string, UploadTicket>()
  private readonly sourceUploadTickets = new Map<string, SourceUploadTicket>()
  private readonly owners: OwnersService

  constructor(options: {
    repo: ReleasesRepo
    repos: ReposService
    identities: IdentitiesService
    owners: OwnersService
    expressions: ExpressionsService
    grants?: GrantsService
    roots?: RootsService
    scope?: ScopeService
    maxPackageBytes: number
    maxGitPushBytes?: number
  }) {
    this.owners = options.owners
    this.repo = options.repo
    this.repos = options.repos
    this.identities = options.identities
    this.expressions = options.expressions
    this.grants = options.grants
    this.roots = options.roots
    this.scope = options.scope
    this.maxPackageBytes = options.maxPackageBytes
    this.maxGitPushBytes = options.maxGitPushBytes ?? options.maxPackageBytes
  }

  private current(meta: StoredRepoMeta) {
    const current = this.repos.get(meta.name)
    if (
      !current ||
      current.owner !== meta.owner ||
      current.project !== meta.project ||
      (current.policy?.id ?? null) !== (meta.policy?.id ?? null) ||
      (current.root?.chain ?? null) !== (meta.root?.chain ?? null) ||
      current.releaseBranch !== meta.releaseBranch ||
      current.branch !== meta.branch ||
      (current.objectFormat ?? DEFAULT_GIT_OBJECT_FORMAT) !== (meta.objectFormat ?? DEFAULT_GIT_OBJECT_FORMAT)
    )
      throw new HttpError(409, 'The repository changed while this request waited. Check it again.')
    return current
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
      ? full.releases.filter((r) => r.releaseBranch === branchFilter || r.branch === branchFilter)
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
    if (!this.getReleaseById(repoName, releaseHex)) return null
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
    if (!this.getReleaseById(repoName, releaseHex)) return null
    return this.repo.readArtifact(this.repo.releaseProofPath(repoName, releaseHex))
  }

  readTrust(repoName: string, releaseHex: string): Uint8Array | null {
    if (!this.getReleaseById(repoName, releaseHex)) return null
    return this.repo.readArtifact(this.repo.releaseTrustPath(repoName, releaseHex))
  }

  private loadBranchHeldReleaseBytes(
    repoName: string,
    project: string,
    releaseBranch: string,
    index: StoredRepoReleases,
    extraLater?: readonly Uint8Array[],
  ): Uint8Array[] {
    const out: Uint8Array[] = []
    const seenHex = new Set<string>()
    const active = index.releases.filter((r) => r.project === project && r.releaseBranch === releaseBranch)
    const rewound = (index.rewound ?? []).filter((r) => r.project === project && r.releaseBranch === releaseBranch)

    const addEntries = (entries: readonly StoredReleaseEntry[]) => {
      for (let i = entries.length - 1; i >= 0 && out.length < SCOPE_LIMITS.held; i -= 1) {
        const entry = entries[i]!
        if (seenHex.has(entry.releaseHex)) continue
        const raw = this.repo.readArtifact(this.repo.releaseProofPath(repoName, entry.releaseHex))
        if (!raw) continue
        try {
          const wire = JSON.parse(EXACT_UTF8.decode(raw)) as unknown
          const parsed = parseWireProof(wire)
          seenHex.add(entry.releaseHex)
          out.push(parsed.recordBytes)
        } catch {
          // Ignore unreadable proof file.
        }
      }
    }

    addEntries(active)
    if (extraLater?.length) {
      for (const bytes of extraLater) {
        if (out.length >= SCOPE_LIMITS.held) break
        out.push(bytes)
      }
    }
    addEntries(rewound)
    return out
  }

  private async verifyProofAgainstStoredPolicy(
    meta: StoredRepoMeta,
    parsed: ParsedProof,
    index: StoredRepoReleases,
    options?: { later?: readonly Uint8Array[] },
  ) {
    const target = await releaseTarget(meta, parsed)
    const targetReader = readerOf(target.project)
    if (targetReader === 'bad') {
      throw new HttpError(400, roleNameText(target.project))
    }
    const latest = index.releases.findLast(
      (r) => r.project === target.project && r.releaseBranch === target.releaseBranch,
    )

    if (targetReader === 'scope') {
      const claim = decodeVerifiedRelease(parsed.recordBytes)
      if (!this.roots?.hasAnyRoots() || !this.scope) {
        const msg = `This node pins no root for ${target.project}.`
        throw new HttpError(422, msg, { code: 'D-NO-ROOT', text: msg })
      }
      const checkpoint: ScopeCheckpoint | null = latest
        ? {
            id: latest.id,
            sequence: latest.sequence,
            rotation: latest.rotation ?? null,
            segment: latest.segment ?? null,
          }
        : null
      const held = this.loadBranchHeldReleaseBytes(
        meta.name,
        target.project,
        target.releaseBranch,
        index,
        options?.later,
      )
      const scoped = await this.scope.verifyScopedRelease({
        project: target.project,
        branch: target.releaseBranch,
        preferredRoot: target.root,
        recordBytes: parsed.recordBytes,
        signatures: parsed.signatures,
        checkpoint,
        held,
        later: options?.later ?? [],
      })
      const check = {
        status: 'verified' as const,
        freshness: scoped.check.freshness,
        id: scoped.check.checkpoint.id,
        manifest: claim.manifest,
        policy: scoped.check.policy,
        rotation: scoped.check.checkpoint.rotation,
        segment: scoped.check.checkpoint.segment,
      }
      return {
        isScoped: true as const,
        pinned: scoped.pinned as PinnedRoot | undefined,
        expectedFirstSequence: scoped.expectedFirstSequence,
        check,
        claim,
        target,
        checkpoint: checkpoint ?? undefined,
        latest,
        records: [] as Uint8Array[],
        logs: new Map(),
      }
    }

    if (latest?.segment !== undefined && latest.segment !== null) {
      throw new HttpError(422, 'Stored checkpoint carries a grant segment on a plain branch.')
    }
    const checkpoint = latest
      ? { id: latest.id, sequence: latest.sequence, rotation: latest.rotation ?? null, segment: null }
      : undefined
    const { walk, logs, records } = await this.owners.walkBranch(meta, target, { checkpoint })
    if (walk.status === 'conflict') {
      const reason = 'The node’s operator must choose one change of owners.'
      throw new HttpError(409, reason, { status: walk.status, version: walk.version, ids: walk.ids, reason })
    }
    if (walk.status === 'cannot-verify') throw new HttpError(422, walk.reason, { ...walk })
    if (walk.status !== 'valid') throw new HttpError(403, walk.reason, { ...walk })
    const stale = staleCheckpoint(walk.steps, checkpoint)
    if (stale) throw new HttpError(422, stale.reason, { status: 'cannot-verify', need: [], ...stale })
    if (
      latest?.policy &&
      walk.steps.find((step) => step.rotation === checkpoint?.rotation)?.policy.id !== latest.policy
    )
      throw new HttpError(422, 'The stored release policy disagrees with the ownership history.', {
        status: 'cannot-verify',
        need: [],
      })
    const checked = await verifyRelease(parsed.recordBytes, parsed.signatures, {
      logs,
      steps: walk.steps,
      records,
      checkpoint,
      pending: walk.pending,
      candidates: walk.candidates,
      expected: { project: target.project, branch: target.releaseBranch },
      ...(options?.later?.length ? { later: options.later } : {}),
    })
    if (checked.status === 'cannot-verify') {
      const reason = checked.reason ?? 'Missing records for the release.'
      throw new HttpError(422, reason, { status: checked.status, reason, need: checked.need ?? [] })
    }
    if (
      checked.status !== 'verified' ||
      !checked.id ||
      !checked.manifest ||
      !checked.policy ||
      checked.rotation === undefined
    ) {
      throw new HttpError(
        403,
        `Release verification failed (${checked.status}): ${checked.reason ?? 'incomplete proof'}`,
      )
    }
    const claim = decodeVerifiedRelease(parsed.recordBytes)
    if (roleOf(claim.project) !== null && !this.roots?.hasAnyRoots()) {
      throw new HttpError(422, `This node pins no root for ${claim.project}.`)
    }
    const check = {
      ...checked,
      id: checked.id,
      manifest: checked.manifest,
      policy: checked.policy,
      rotation: checked.rotation,
      segment: null as string | null,
    }
    return {
      isScoped: false as const,
      pinned: undefined as PinnedRoot | undefined,
      expectedFirstSequence: 0,
      check,
      claim,
      target,
      checkpoint,
      latest,
      records,
      logs,
    }
  }

  private async verifyFreshUploadProof(
    meta: StoredRepoMeta,
    parsedProof: ParsedProof,
    options?: { later?: readonly Uint8Array[] },
  ) {
    const verified = await this.verifyProofAgainstStoredPolicy(
      meta,
      parsedProof,
      this.repo.getIndex(meta.name),
      options,
    )
    if (!verified.checkpoint) {
      if (
        verified.claim.sequence !== verified.expectedFirstSequence ||
        (!verified.isScoped && verified.claim.previous !== null)
      ) {
        throw new HttpError(409, `Package upload requires a fresh sequence ${verified.expectedFirstSequence} proof.`)
      }
    } else if (verified.check.freshness !== 'next' && verified.check.freshness !== 'resolved') {
      throw new HttpError(
        409,
        `Package upload refused (${verified.check.freshness}): proof must be the direct next or conflict-resolving release (sequence ${verified.checkpoint.sequence + 1}).`,
      )
    } else if (verified.claim.sequence !== verified.checkpoint.sequence + 1) {
      throw new HttpError(
        409,
        `Package upload refused: expected direct successor sequence ${verified.checkpoint.sequence + 1}.`,
      )
    }
    if (!verified.claim.sourceTree) {
      throw new HttpError(422, 'The release names no digest of its source tree.')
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
    const { check } = await this.owners.withRepoLock(meta.name, () =>
      this.verifyFreshUploadProof(this.current(meta), parsedProof, { later }),
    )
    this.grants?.assertWriteAllowed({ person: meta.owner, surface: 'public' })
    const manifest = check.manifest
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

  /**
   * Authorizes a release-backed Git source bundle upload (and auto-creates a plain repository when absent),
   * eliminating redundant `repo-create` and `git push --signed` hardware-key touches.
   */
  async createSourceUploadTicket(
    repoName: string,
    body: unknown,
  ): Promise<{
    alreadyPresent: boolean
    upload?: string
    repo: string
    branch: string
    commit: string
    expiresAt?: string
  }> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'Expected JSON body { proof, gitBranch?, owner?, policy?, objectFormat? }.')
    }
    const obj = body as Record<string, unknown>
    const parsedProof = parseWireProof(obj.proof)
    const later = obj.later !== undefined ? parseWireLater(obj.later) : undefined
    const claim = decodeVerifiedRelease(parsedProof.recordBytes)
    if (!claim.sourceTree) {
      throw new HttpError(422, 'The release names no digest of its source tree.')
    }

    let meta = this.repos.get(repoName)
    if (!meta) {
      if (readerOf(claim.project) === 'scope') {
        throw new HttpError(404, `Repository ${repoName} not found.`)
      }
      if (typeof obj.owner !== 'string' || !obj.policy) {
        throw new HttpError(404, `Repository ${repoName} not found (supply owner and policy to auto-create).`)
      }
      const requestedBranch = validateGitBranchName(typeof obj.gitBranch === 'string' ? obj.gitBranch : 'main')
      const requestedFormat =
        obj.objectFormat !== undefined ? validateObjectFormat(obj.objectFormat) : claim.commit.algorithm
      meta = await this.repos.createFromRelease({
        name: repoName,
        owner: obj.owner,
        branch: requestedBranch,
        project: claim.project,
        releaseBranch: claim.branch,
        objectFormat: requestedFormat,
        policy: obj.policy,
        proof: obj.proof,
      })
    }

    const verified = await this.owners.withRepoLock(meta.name, () =>
      this.verifyFreshUploadProof(this.current(meta), parsedProof, { later }),
    )
    const gitBranch = verified.target.branch
    this.grants?.assertWriteAllowed({ person: meta.owner, surface: 'public' })

    const bareDir = this.repos.barePath(meta)
    const branchRef = `refs/heads/${gitBranch}`
    const already = spawnSync('git', ['-C', bareDir, 'merge-base', '--is-ancestor', claim.commit.id, branchRef], {
      encoding: 'utf8',
      timeout: 30_000,
    })
    if (already.status === 0) {
      return { alreadyPresent: true, repo: meta.name, branch: gitBranch, commit: claim.commit.id }
    }

    const now = Date.now()
    for (const [k, t] of this.sourceUploadTickets) {
      if (t.expiresAt <= now) this.sourceUploadTickets.delete(k)
    }
    const upload = randomBytes(16).toString('hex')
    const expiresAt = now + UPLOAD_TICKET_TTL_MS
    this.sourceUploadTickets.set(upload, {
      repo: meta.name,
      gitBranch,
      commit: claim.commit,
      sourceTree: claim.sourceTree,
      expiresAt,
    })
    return {
      alreadyPresent: false,
      upload,
      repo: meta.name,
      branch: gitBranch,
      commit: claim.commit.id,
      expiresAt: new Date(expiresAt).toISOString(),
    }
  }

  /**
   * Streams a standard `git bundle` authorized by a short-lived source upload ticket, verifies exact commit SHA,
   * exact `tree1:` source digest, and fast-forward ancestry, then updates `refs/heads/<branch>` and refreshes the mirror.
   */
  async applySourceBundleStream(
    repoName: string,
    ticketId: string,
    req: IncomingMessage,
  ): Promise<{ ok: true; repo: string; branch: string; commit: string }> {
    const meta = this.repos.get(repoName)
    if (!meta) throw new HttpError(404, `Repository ${repoName} not found.`)
    const ticket = this.sourceUploadTickets.get(ticketId)
    if (!ticket || ticket.expiresAt <= Date.now()) {
      this.sourceUploadTickets.delete(ticketId)
      throw new HttpError(403, 'Source upload ticket is missing or expired.')
    }
    if (ticket.repo !== meta.name) {
      throw new HttpError(403, 'Source upload ticket is bound to a different repository.')
    }
    this.sourceUploadTickets.delete(ticketId)

    const runApply = async (): Promise<{ ok: true; repo: string; branch: string; commit: string }> => {
      const allowance = this.grants?.assertWriteAllowed({ person: meta.owner, surface: 'public' })
      const effectiveMaxBytes = Math.min(this.maxGitPushBytes, allowance?.remainingBytes ?? this.maxGitPushBytes)
      const tempBundle = join(tmpdir(), `xps-bundle-${process.pid}-${randomBytes(8).toString('hex')}.bundle`)
      let written = 0
      try {
        await new Promise<void>((resolve, reject) => {
          const out = createWriteStream(tempBundle, { mode: 0o600 })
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
              fail(new HttpError(413, `Git bundle exceeds ${effectiveMaxBytes} byte limit.`))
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

        return await this.repos.withRepoLock(meta.name, async () => {
          const current = this.current(meta)
          const bareDir = this.repos.barePath(current)
          const stageRef = `refs/xpscapes-staging/${ticketId}`
          const branchRef = `refs/heads/${ticket.gitBranch}`
          try {
            const fetched = spawnSync(
              'git',
              ['--git-dir', bareDir, 'fetch', '--no-tags', tempBundle, `+HEAD:${stageRef}`],
              { encoding: 'utf8', timeout: 120_000 },
            )
            if (fetched.status !== 0) {
              throw new HttpError(400, `Git bundle fetch failed: ${(fetched.stderr || '').trim().slice(0, 200)}`)
            }
            const rev = spawnSync('git', ['--git-dir', bareDir, 'rev-parse', '--verify', `${stageRef}^{commit}`], {
              encoding: 'utf8',
              timeout: 30_000,
            })
            const tip = rev.status === 0 ? rev.stdout.trim() : ''
            if (tip !== ticket.commit.id) {
              throw new HttpError(
                409,
                `Git bundle HEAD (${tip || 'none'}) does not match signed release commit ${ticket.commit.id}.`,
              )
            }

            // Verify canonical tree1 digest BEFORE advancing the branch ref
            await this.verifySourceTree(current, ticket.commit, ticket.sourceTree)

            // Enforce fast-forward-only if the branch already has a commit
            const oldRev = spawnSync('git', ['--git-dir', bareDir, 'rev-parse', '--verify', `${branchRef}^{commit}`], {
              encoding: 'utf8',
              timeout: 30_000,
            })
            if (oldRev.status === 0 && oldRev.stdout.trim()) {
              const oldTip = oldRev.stdout.trim()
              if (oldTip !== ticket.commit.id) {
                const ff = spawnSync(
                  'git',
                  ['--git-dir', bareDir, 'merge-base', '--is-ancestor', oldTip, ticket.commit.id],
                  { encoding: 'utf8', timeout: 30_000 },
                )
                if (ff.status !== 0) {
                  throw new HttpError(
                    409,
                    `Non-fast-forward update refused for ${branchRef}: ${oldTip} is not an ancestor of ${ticket.commit.id}.`,
                  )
                }
              }
            }

            const upd = spawnSync('git', ['--git-dir', bareDir, 'update-ref', branchRef, ticket.commit.id], {
              encoding: 'utf8',
              timeout: 30_000,
            })
            if (upd.status !== 0) {
              throw new HttpError(500, `Failed to update ${branchRef}: ${(upd.stderr || '').trim().slice(0, 200)}`)
            }
            mirror(bareDir, this.repos.mirrorPath(current))
            return { ok: true as const, repo: current.name, branch: ticket.gitBranch, commit: ticket.commit.id }
          } finally {
            spawnSync('git', ['--git-dir', bareDir, 'update-ref', '-d', stageRef], {
              encoding: 'utf8',
              timeout: 15_000,
            })
          }
        })
      } finally {
        rmSync(tempBundle, { force: true })
      }
    }
    return this.grants ? this.grants.withGuestLock(meta.owner, runApply) : runApply()
  }

  private verifyCommitReachable(
    meta: StoredRepoMeta,
    commit: { algorithm: 'sha1' | 'sha256'; id: string },
    gitBranch: string,
  ): void {
    const bareDir = this.repos.barePath(meta)
    const fmt = spawnSync('git', ['-C', bareDir, 'config', '--get', 'extensions.objectformat'], {
      encoding: 'utf8',
      timeout: 30_000,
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
      timeout: 30_000,
    })
    if (reachable.status !== 0) {
      throw new HttpError(
        409,
        `Release commit ${commit.id} is not reachable from ${branchRef}. Push the signed Git commit first.`,
      )
    }
  }

  private async verifySourceTree(
    meta: StoredRepoMeta,
    commit: { algorithm: 'sha1' | 'sha256'; id: string },
    sourceTree: string | undefined,
  ): Promise<string> {
    if (!sourceTree) {
      throw new HttpError(422, 'The release names no digest of its source tree.')
    }
    const bareDir = this.repos.barePath(meta)
    let computed
    try {
      computed = await readBareRepository(bareDir, commit.id, { algorithm: commit.algorithm })
    } catch (error) {
      if (error instanceof TreeFault) {
        throw new HttpError(409, error.text || error.message)
      }
      if (error instanceof GitReadFault) {
        const status = error.code === 'git-old' || error.code === 'timeout' ? 503 : 409
        throw new HttpError(status, error.message)
      }
      throw error
    }
    if (computed.tree !== sourceTree) {
      throw new HttpError(
        409,
        `The release names the source tree ${sourceTree}, and commit ${commit.id} gives ${computed.tree}.`,
      )
    }
    return computed.tree
  }

  /**
   * Streams a raw `.scape` package (up to 256 MiB) to disk ONLY AFTER verifying a short-lived
   * `?upload=<id>` ticket from `POST /api/v1/repos/:name/uploads` (supports arbitrary-size PQ proofs).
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

    if (!uploadTicketId) {
      throw new HttpError(401, 'Missing ?upload=<ticket> query parameter. Request a ticket from POST /uploads.')
    }
    const ticket = this.uploadTickets.get(uploadTicketId)
    if (!ticket || ticket.expiresAt <= Date.now()) {
      this.uploadTickets.delete(uploadTicketId)
      throw new HttpError(403, 'Upload ticket is missing or expired. Request a new ticket from POST /uploads.')
    }
    if (ticket.repo !== meta.name || ticket.manifestHex !== cleanHex) {
      throw new HttpError(403, 'Upload ticket is bound to a different repository or manifest digest.')
    }
    this.uploadTickets.delete(uploadTicketId)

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

  async publish(
    repoName: string,
    body: unknown,
    options?: { later?: readonly Uint8Array[]; packageBytes?: Uint8Array<ArrayBuffer> },
  ): Promise<{ status: 200 | 201; release: StoredReleaseEntry }> {
    const meta = this.repos.get(repoName)
    if (!meta) throw new HttpError(404, `Repository ${repoName} not found.`)
    const locked = () =>
      this.owners.withRepoLock(meta.name, () => this.publishLocked(this.current(meta), body, options))
    return this.grants ? this.grants.withGuestLock(meta.owner, locked) : locked()
  }

  private async publishLocked(
    meta: StoredRepoMeta,
    body: unknown,
    options?: { later?: readonly Uint8Array[]; packageBytes?: Uint8Array<ArrayBuffer> },
  ): Promise<{ status: 200 | 201; release: StoredReleaseEntry }> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'Expected JSON body with proof (and optional packageBase64 for packages under 16 MiB).')
    }
    const obj = body as Record<string, unknown>
    const parsedProof = parseWireProof(obj.proof)
    const bodyLater = obj.later !== undefined ? parseWireLater(obj.later) : undefined
    const later = options?.later ?? bodyLater
    const index = this.repo.getIndex(meta.name)
    const { isScoped, pinned, expectedFirstSequence, check, claim, target, checkpoint, latest, records, logs } =
      await this.verifyProofAgainstStoredPolicy(meta, parsedProof, index, { later })

    // Strict freshness: accept ONLY first (no checkpoint), direct next, resolved, or same (idempotent 200).
    if (!checkpoint) {
      if (claim.sequence !== expectedFirstSequence || (!isScoped && claim.previous !== null)) {
        throw new HttpError(
          409,
          `First release for branch ${target.releaseBranch} must have sequence ${expectedFirstSequence}.`,
        )
      }
    } else if (check.freshness === 'same') {
      return { status: 200, release: latest! }
    } else if (check.freshness !== 'next' && check.freshness !== 'resolved') {
      throw new HttpError(
        409,
        `Release freshness refused (${check.freshness}): expected direct successor or conflict resolution of ${checkpoint.id} (sequence ${checkpoint.sequence + 1}).`,
      )
    } else if (claim.sequence !== checkpoint.sequence + 1) {
      throw new HttpError(
        409,
        `Release freshness refused: expected direct successor sequence ${checkpoint.sequence + 1} after ${checkpoint.id}.`,
      )
    } else if (isScoped) {
      const guard = checkpointMoves(checkpoint, {
        id: check.id,
        sequence: claim.sequence,
        rotation: check.rotation,
        segment: check.segment,
      })
      if (guard !== null) {
        throw new HttpError(409, guard)
      }
    }

    this.verifyCommitReachable(meta, claim.commit, target.branch)
    const verifiedSourceTree = await this.verifySourceTree(meta, claim.commit, claim.sourceTree)

    const manifestHex = check.manifest.slice('sha256:'.length)
    let packageBytes: Uint8Array<ArrayBuffer>
    if (options?.packageBytes) {
      if (options.packageBytes.byteLength > this.maxPackageBytes) {
        throw new HttpError(413, `Package exceeds ${this.maxPackageBytes} byte limit.`)
      }
      packageBytes = options.packageBytes
    } else if (typeof obj.packageBase64 === 'string' && obj.packageBase64.length > 0) {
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
      unpacked = await unpack(packageBytes, check.manifest)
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
    const releaseHex = check.id.slice('stmt1:'.length)
    const trust =
      isScoped && pinned && this.scope
        ? await this.scope.buildScopedPreviewTrust(pinned, target.project, target.releaseBranch)
        : buildPreviewTrustObject({
            project: target.project,
            branch: target.releaseBranch,
            policy: target.policy!,
            changes: records.map((bytes) => Buffer.from(bytes).toString('base64')),
            ownerLogs: Array.from(logs, ([person, state]) => {
              const entry = this.identities.get(person)
              if (!entry || entry.head !== state.head)
                throw new HttpError(
                  409,
                  'An owner updated their key history while the node checked the release. Try again.',
                )
              return entry.log
            }),
          })

    if (Buffer.byteLength(JSON.stringify(trust, null, 2) + '\n') > MAX_PROOF)
      throw new HttpError(422, 'The trust file for this release exceeds 2 MiB.')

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
      manifest: check.manifest,
      releaseId: check.id,
      sequence: claim.sequence,
      repoName: meta.name,
      project: target.project,
      branch: target.releaseBranch,
    })

    const entry: StoredReleaseEntry = {
      policy: check.policy.id,
      rotation: check.rotation,
      segment: check.segment,
      id: check.id,
      releaseHex,
      sequence: claim.sequence,
      previous: claim.previous,
      branch: target.branch,
      releaseBranch: target.releaseBranch,
      project: target.project,
      manifest: check.manifest,
      manifestHex,
      commit: claim.commit,
      sourceTree: verifiedSourceTree,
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
      ...(index.rewound?.length ? { rewound: index.rewound } : {}),
    })

    // Persist expression records only AFTER the release index is committed so a crash never leaves 404 pointers.
    this.expressions.saveAll(extractedExpressions)

    return { status: 201, release: entry }
  }
}
