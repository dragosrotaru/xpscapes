import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createRepository, mirror } from '../../../../service.mjs'
import { encodeBase64, HttpError } from '../../../lib/http.ts'
import type { GrantsService } from '../../grants/_services/grants-service.ts'
import { formatAllowedSigners, type StoredIdentity, type WireSignedEntry } from '../../identities/_domain/identity.ts'
import type { IdentitiesService } from '../../identities/_services/identities-service.ts'
import type { OperatorService } from '../../operator/_services/operator-service.ts'
import { parseWireProof, validateHex64, type WireProof } from '../../releases/_domain/release-record.ts'
import type { ReleasesService } from '../../releases/_services/releases-service.ts'
import {
  allRepoBranches,
  parseAndVerifyPolicy,
  validateRepoName,
  verifyRepoBranchProof,
  verifyRepoCreateProof,
  type RepoBranchProof,
  type RepoCreateProof,
  type StoredBranchSpec,
  type StoredRepoMeta,
} from '../../repos/_domain/policy.ts'
import type { ReposRepo } from '../../repos/_repo/repos-repo.ts'
import type { ReposService } from '../../repos/_services/repos-service.ts'

function runGitAsync(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
      },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve(stdout)
      else reject(new Error(`git ${args.join(' ')} failed (${code}): ${stderr.trim()}`))
    })
  })
}

export type FederationSyncResult = {
  readonly peer: string
  readonly repo: string
  readonly syncedIdentities: number
  readonly syncedReleases: number
  readonly latestReleaseId: string | null
}

export type FederationSyncAllResult = {
  readonly peer: string
  readonly results: readonly FederationSyncResult[]
  readonly errors: readonly { readonly repo: string; readonly error: string }[]
}

type RemoteReleaseRow = {
  readonly id: string
  readonly releaseHex: string
  readonly sequence: number
  readonly manifest: string
  readonly manifestHex: string
}

const MAX_REMOTE_PROOF_BYTES = 2 * 1024 * 1024
const PROOF_FETCH_CONCURRENCY = 8

type PendingRemoteRelease = {
  readonly row: RemoteReleaseRow
  readonly hex: string
  readonly proof: WireProof
  readonly recordBytes: Uint8Array<ArrayBuffer>
}

type RemoteBranchSpec = {
  branch?: string
  project?: string
  releaseBranch?: string
  policy?: unknown
  addedAt?: string
  proof?: RepoBranchProof
}

type RemoteRepoMeta = {
  owner?: string
  branch?: string
  project?: string
  releaseBranch?: string
  policy?: unknown
  createdAt?: string
  creationProof?: RepoCreateProof
  branches?: readonly RemoteBranchSpec[]
}

/**
 * Cryptographic peer-node mirror federation:
 * Pulls owner key logs, owner-signed `xpscapes-repo-create@1` proof, bare Git objects (from the peer's
 * dumb-HTTP mirror), and paginated signed releases from `peerUrl`, re-verifying EVERY signature,
 * policy hash, repo-create proof, Git commit ancestry, and manifest digest locally from scratch before
 * accepting anything. Never creates a mirrored repository from unsigned peer `/meta`.
 */
export class FederationService {
  private readonly identities: IdentitiesService
  private readonly reposRepo: ReposRepo
  private readonly repos: ReposService
  private readonly releases: ReleasesService
  private readonly grants?: GrantsService
  private readonly operator?: OperatorService

  constructor(options: {
    identities: IdentitiesService
    reposRepo: ReposRepo
    repos: ReposService
    releases: ReleasesService
    grants?: GrantsService
    operator?: OperatorService
  }) {
    this.identities = options.identities
    this.reposRepo = options.reposRepo
    this.repos = options.repos
    this.releases = options.releases
    this.grants = options.grants
    this.operator = options.operator
  }

  private async readResponseBytesBounded(
    res: Response,
    maxBytes: number,
    label: string,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const lenHeader = res.headers.get('content-length')
    if (lenHeader !== null) {
      const declared = Number(lenHeader)
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw new HttpError(502, `Peer ${label} exceeds ${maxBytes} byte limit.`)
      }
    }
    if (!res.body) {
      const buf = new Uint8Array(await res.arrayBuffer())
      if (buf.byteLength > maxBytes) {
        throw new HttpError(502, `Peer ${label} exceeds ${maxBytes} byte limit.`)
      }
      return buf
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
        throw new HttpError(502, `Peer ${label} exceeds ${maxBytes} byte limit.`)
      }
      chunks.push(value)
    }
    const ab = new ArrayBuffer(total)
    const out = new Uint8Array(ab)
    let offset = 0
    for (const chunk of chunks) {
      out.set(chunk, offset)
      offset += chunk.byteLength
    }
    return out
  }

  private async fetchRemoteMeta(cleanPeer: string, cleanRepo: string): Promise<RemoteRepoMeta> {
    const metaRes = await fetch(`${cleanPeer}/api/v1/repos/${encodeURIComponent(cleanRepo)}/meta`)
    if (metaRes.ok) {
      return (await metaRes.json()) as RemoteRepoMeta
    }
    const fallbackRes = await fetch(`${cleanPeer}/api/v1/repos/${encodeURIComponent(cleanRepo)}`)
    if (!fallbackRes.ok) {
      throw new HttpError(502, `Peer ${cleanPeer} returned ${fallbackRes.status} for repo ${cleanRepo}.`)
    }
    return (await fallbackRes.json()) as RemoteRepoMeta
  }

  private async fetchRemoteReleasesAfter(
    cleanPeer: string,
    cleanRepo: string,
    afterSequence: number | null,
    branch?: string,
  ): Promise<RemoteReleaseRow[]> {
    const collected: RemoteReleaseRow[] = []
    let cursor: number | null = afterSequence
    const branchPart = branch ? `&branch=${encodeURIComponent(branch)}` : ''
    for (let page = 0; page < 1000; page += 1) {
      const qs =
        cursor !== null
          ? `?limit=100&cursor=${encodeURIComponent(String(cursor))}${branchPart}`
          : `?limit=100${branchPart}`
      const res = await fetch(`${cleanPeer}/api/v1/repos/${encodeURIComponent(cleanRepo)}/releases${qs}`)
      if (!res.ok) {
        throw new HttpError(502, `Peer ${cleanPeer} returned ${res.status} for releases of ${cleanRepo}.`)
      }
      const body = (await res.json()) as {
        releases?: RemoteReleaseRow[]
        nextCursor?: number | null
      }
      const items = Array.isArray(body.releases) ? body.releases : []
      collected.push(...items)
      if (typeof body.nextCursor !== 'number' || items.length === 0) {
        break
      }
      if (cursor !== null && body.nextCursor <= cursor) {
        throw new HttpError(502, `Peer ${cleanPeer} returned non-advancing release cursor.`)
      }
      cursor = body.nextCursor
    }
    return collected.toSorted((a, b) => a.sequence - b.sequence)
  }

  async syncRepoFromPeer(peerUrl: string, repoName: string): Promise<FederationSyncResult> {
    const cleanPeer = peerUrl.replace(/\/+$/, '')
    const cleanRepo = validateRepoName(repoName)
    this.operator?.assertNotTombstoned('repo', cleanRepo)
    const remote = await this.fetchRemoteMeta(cleanPeer, cleanRepo)

    const policy = await parseAndVerifyPolicy(remote.policy)
    if (
      typeof remote.owner !== 'string' ||
      !policy.owners.includes(remote.owner) ||
      typeof remote.branch !== 'string' ||
      typeof remote.project !== 'string' ||
      typeof remote.releaseBranch !== 'string'
    ) {
      throw new HttpError(502, 'Peer returned malformed repository metadata.')
    }
    if (!remote.creationProof) {
      throw new HttpError(
        502,
        `Peer ${cleanPeer} omitted signed creationProof for repository ${cleanRepo}; refusing unsigned metadata.`,
      )
    }

    // 1. Independently fetch and cryptographically verify every owner's key log (and optional signed vault key card) from inception.
    const ownerIdentities: StoredIdentity[] = []
    for (const owner of policy.owners) {
      const idRes = await fetch(`${cleanPeer}/api/v1/identities/${encodeURIComponent(owner)}`)
      if (!idRes.ok) {
        throw new HttpError(502, `Peer missing identity key log for policy owner ${owner}.`)
      }
      const idJson = (await idRes.json()) as { log?: WireSignedEntry[]; vaultKeyBinding?: unknown }
      const saved = await this.identities.register({
        log: idJson.log,
        ...(idJson.vaultKeyBinding ? { vaultKeyBinding: idJson.vaultKeyBinding } : {}),
      })
      ownerIdentities.push(saved.identity)
    }

    // 2. Cryptographically verify the owner's signed `xpscapes-repo-create@1` proof and confirm it matches EVERY reported field!
    const verifiedCreation = await verifyRepoCreateProof(remote.creationProof, {
      expectedOrigin: null, // Multi-hop mirrors preserve the owner's original signed creation origin
      now: new Date(),
      maxClockSkewMs: null, // Historical repos may be mirrored long after initial creation
      verifyOwner: (person) => this.identities.verifyStored(person),
    })
    const signedMeta = verifiedCreation.record
    if (
      signedMeta.name !== cleanRepo ||
      signedMeta.owner !== remote.owner ||
      signedMeta.branch !== remote.branch ||
      signedMeta.project !== remote.project ||
      signedMeta.releaseBranch !== remote.releaseBranch ||
      signedMeta.policy.id !== policy.id
    ) {
      throw new HttpError(
        502,
        `Peer ${cleanPeer} metadata for ${cleanRepo} does not match the owner-signed repo-create proof.`,
      )
    }

    // 3. Ensure local repository metadata & pinned policy agree (refuse peer policy substitution!).
    const existingMeta = this.repos.get(cleanRepo)
    if (existingMeta) {
      if (
        existingMeta.policy.id !== signedMeta.policy.id ||
        existingMeta.project !== signedMeta.project ||
        existingMeta.releaseBranch !== signedMeta.releaseBranch
      ) {
        throw new HttpError(
          409,
          `Peer ${cleanPeer} metadata conflicts with locally pinned policy/project/branch for ${cleanRepo}.`,
        )
      }
    } else {
      this.grants?.assertWriteAllowed({ person: signedMeta.owner, surface: 'public', addRepos: 1 })
      const repoFile = `${cleanRepo}.git`
      const signers = formatAllowedSigners(ownerIdentities)
      createRepository(this.reposRepo.gitDir, repoFile, {
        owners: { [`refs/heads/${signedMeta.branch}`]: [...signedMeta.policy.owners] },
        signers,
        mirrors: [this.reposRepo.mirrorsDir],
      })
      const meta: StoredRepoMeta = {
        name: cleanRepo,
        repoFile,
        owner: signedMeta.owner,
        branch: signedMeta.branch,
        project: signedMeta.project,
        releaseBranch: signedMeta.releaseBranch,
        policy: signedMeta.policy,
        createdAt: remote.createdAt ?? signedMeta.issued,
        creationProof: verifiedCreation.proof,
      }
      this.reposRepo.save(meta)
    }

    // 3b. Cryptographically verify and apply any additional branches (`xpscapes-repo-branch@1`).
    let localMeta = this.repos.get(cleanRepo)!
    const seenOwnerIds = new Set(ownerIdentities.map((o) => o.person))
    for (const remoteBranch of remote.branches ?? []) {
      if (!remoteBranch || typeof remoteBranch !== 'object' || !remoteBranch.proof) {
        throw new HttpError(502, `Peer ${cleanPeer} advertised an unsigned branch on ${cleanRepo}.`)
      }
      const branchPolicy = await parseAndVerifyPolicy(remoteBranch.policy)
      for (const owner of branchPolicy.owners) {
        if (seenOwnerIds.has(owner)) continue
        const idRes = await fetch(`${cleanPeer}/api/v1/identities/${encodeURIComponent(owner)}`)
        if (!idRes.ok) {
          throw new HttpError(502, `Peer missing identity key log for branch policy owner ${owner}.`)
        }
        const idJson = (await idRes.json()) as { log?: WireSignedEntry[]; vaultKeyBinding?: unknown }
        const saved = await this.identities.register({
          log: idJson.log,
          ...(idJson.vaultKeyBinding ? { vaultKeyBinding: idJson.vaultKeyBinding } : {}),
        })
        ownerIdentities.push(saved.identity)
        seenOwnerIds.add(owner)
      }
      const verifiedBranch = await verifyRepoBranchProof(remoteBranch.proof, {
        expectedRepo: cleanRepo,
        allowedRootOwners: localMeta.policy.owners,
        expectedOrigin: null,
        now: new Date(),
        maxClockSkewMs: null,
        verifyOwner: (person) => this.identities.verifyStored(person),
      })
      const br = verifiedBranch.record
      if (
        br.branch !== remoteBranch.branch ||
        br.project !== remoteBranch.project ||
        br.releaseBranch !== remoteBranch.releaseBranch ||
        br.policy.id !== branchPolicy.id
      ) {
        throw new HttpError(502, `Peer ${cleanPeer} branch metadata conflicts with signed repo-branch proof.`)
      }
      const spec: StoredBranchSpec = {
        branch: br.branch,
        project: br.project,
        releaseBranch: br.releaseBranch,
        policy: br.policy,
        addedAt: remoteBranch.addedAt ?? br.issued,
        proof: verifiedBranch.proof,
      }
      localMeta = this.repos.applyMirroredBranch(localMeta, spec)
    }

    // 4. Mirror Git commits for EVERY authorized branch from the peer's public dumb-HTTP mirror.
    const bareDir = this.repos.barePath(localMeta)
    const mirrorTarget = join(this.reposRepo.mirrorsDir, localMeta.repoFile)
    const peerMirrorUrl = `${cleanPeer}/mirrors/${localMeta.repoFile}`
    const branchTargets = allRepoBranches(localMeta)
    if (branchTargets.length === 1) {
      await runGitAsync([
        '-C',
        bareDir,
        '-c',
        'http.followRedirects=false',
        'fetch',
        '--quiet',
        peerMirrorUrl,
        `+refs/heads/${localMeta.branch}:refs/heads/${localMeta.branch}`,
      ])
    } else {
      const lsOut = await runGitAsync(['-c', 'http.followRedirects=false', 'ls-remote', '--heads', peerMirrorUrl])
      const remoteHeads = new Set(
        lsOut
          .split('\n')
          .map((line) => line.trim().split(/\s+/)[1] ?? '')
          .filter(Boolean),
      )
      const refspecs = branchTargets
        .map((t) => `refs/heads/${t.branch}`)
        .filter((ref) => remoteHeads.has(ref))
        .map((ref) => `+${ref}:${ref}`)
      if (refspecs.length > 0) {
        await runGitAsync([
          '-C',
          bareDir,
          '-c',
          'http.followRedirects=false',
          'fetch',
          '--quiet',
          peerMirrorUrl,
          ...refspecs,
        ])
      }
    }
    if (existsSync(bareDir)) {
      mirror(bareDir, mirrorTarget)
    }

    // 5. Paginate & cryptographically re-verify EVERY release per branch strictly via canonical artifact URLs.
    // Prefetch pending `.proof.json` files per branch so each release passes its succeeding chain as `later`
    // (preserving kept-chain releases signed by a device that was later removed retaining only the tip).
    let syncedReleases = 0
    for (const target of branchTargets) {
      const branchQuery = branchTargets.length > 1 ? target.releaseBranch : undefined
      const initialLocal = this.releases.getIndex(cleanRepo, branchQuery ? { branch: branchQuery } : undefined)
      const startAfter =
        initialLocal.latest && initialLocal.latest.sequence > 0 ? initialLocal.latest.sequence - 1 : null
      const remoteReleases = await this.fetchRemoteReleasesAfter(cleanPeer, cleanRepo, startAfter, branchQuery)

      const pendingRows: RemoteReleaseRow[] = []
      for (const rel of remoteReleases) {
        if (initialLocal.latest && rel.sequence <= initialLocal.latest.sequence) {
          if (rel.sequence === initialLocal.latest.sequence && rel.id !== initialLocal.latest.id) {
            throw new HttpError(
              409,
              `Peer release conflict at sequence ${rel.sequence} for ${cleanRepo} (${target.releaseBranch}).`,
            )
          }
          continue
        }
        pendingRows.push(rel)
      }

      const pending = Array.from<PendingRemoteRelease>({ length: pendingRows.length })
      let nextIndex = 0
      const workerCount = Math.min(PROOF_FETCH_CONCURRENCY, pendingRows.length)
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (nextIndex < pendingRows.length) {
            const idx = nextIndex++
            const row = pendingRows[idx]!
            const hex = validateHex64(row.releaseHex, 'releaseHex')
            const proofUrl = `${cleanPeer}/api/v1/repos/${encodeURIComponent(cleanRepo)}/proofs/${hex}.proof.json`
            const proofRes = await fetch(proofUrl)
            if (!proofRes.ok) {
              throw new HttpError(502, `Peer failed to serve release ${row.id} proof.`)
            }
            const proofBytes = await this.readResponseBytesBounded(
              proofRes,
              MAX_REMOTE_PROOF_BYTES,
              `proof for ${row.id}`,
            )
            let rawProof: unknown
            try {
              rawProof = JSON.parse(new TextDecoder().decode(proofBytes)) as unknown
            } catch {
              throw new HttpError(502, `Peer returned malformed JSON proof for release ${row.id}.`)
            }
            const parsed = parseWireProof(rawProof)
            pending[idx] = { row, hex, proof: parsed.wire, recordBytes: parsed.recordBytes }
          }
        }),
      )

      for (let i = 0; i < pending.length; i += 1) {
        const item = pending[i]!
        const localIndex = this.releases.getIndex(cleanRepo, branchQuery ? { branch: branchQuery } : undefined)
        if (localIndex.latest && item.row.sequence <= localIndex.latest.sequence) {
          if (item.row.sequence === localIndex.latest.sequence && item.row.id !== localIndex.latest.id) {
            throw new HttpError(
              409,
              `Peer release conflict at sequence ${item.row.sequence} for ${cleanRepo} (${target.releaseBranch}).`,
            )
          }
          continue
        }
        const scapeUrl = `${cleanPeer}/api/v1/repos/${encodeURIComponent(cleanRepo)}/scapes/${item.hex}.scape`
        const scapeRes = await fetch(scapeUrl)
        if (!scapeRes.ok) {
          throw new HttpError(502, `Peer failed to serve release ${item.row.id} package.`)
        }
        const scapeBytes = new Uint8Array(await scapeRes.arrayBuffer())
        const later = pending.slice(i + 1).map((p) => p.recordBytes)
        await this.releases.publish(
          cleanRepo,
          {
            proof: item.proof,
            packageBase64: encodeBase64(scapeBytes),
          },
          later.length > 0 ? { later } : undefined,
        )
        syncedReleases += 1
      }
    }

    const finalIndex = this.releases.getIndex(cleanRepo)
    return {
      peer: cleanPeer,
      repo: cleanRepo,
      syncedIdentities: ownerIdentities.length,
      syncedReleases,
      latestReleaseId: finalIndex.latest?.id ?? null,
    }
  }

  /** Discovers all repositories advertised by `peerUrl` and cryptographically mirrors each one independently. */
  async syncAllFromPeer(peerUrl: string): Promise<FederationSyncAllResult> {
    const cleanPeer = peerUrl.replace(/\/+$/, '')
    const listRes = await fetch(`${cleanPeer}/api/v1/repos`)
    if (!listRes.ok) {
      throw new HttpError(502, `Peer ${cleanPeer} returned ${listRes.status} for /api/v1/repos.`)
    }
    const body = (await listRes.json()) as { repos?: Array<{ name?: string }> }
    const names = (body.repos ?? []).map((r) => (typeof r?.name === 'string' ? r.name : '')).filter(Boolean)

    const results: FederationSyncResult[] = []
    const errors: { repo: string; error: string }[] = []
    for (const name of names) {
      try {
        results.push(await this.syncRepoFromPeer(cleanPeer, name))
      } catch (err) {
        errors.push({ repo: name, error: err instanceof Error ? err.message : String(err) })
      }
    }
    return { peer: cleanPeer, results, errors }
  }
}
