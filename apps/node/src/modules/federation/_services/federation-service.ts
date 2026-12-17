import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createRepository, mirror } from '../../../../service.mjs'
import { encodeBase64, HttpError } from '../../../lib/http.ts'
import { formatAllowedSigners, type StoredIdentity, type WireSignedEntry } from '../../identities/_domain/identity.ts'
import type { IdentitiesService } from '../../identities/_services/identities-service.ts'
import type { WireProof } from '../../releases/_domain/release-record.ts'
import type { ReleasesService } from '../../releases/_services/releases-service.ts'
import { parseAndVerifyPolicy, validateRepoName, type StoredRepoMeta } from '../../repos/_domain/policy.ts'
import type { ReposRepo } from '../../repos/_repo/repos-repo.ts'
import type { ReposService } from '../../repos/_services/repos-service.ts'

function runGitAsync(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
      },
    })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve()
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

/**
 * Cryptographic peer-node mirror federation:
 * Pulls owner key logs, pinned repo metadata, bare Git objects (from the peer's dumb-HTTP mirror),
 * and signed releases from `peerUrl`, re-verifying EVERY signature, policy hash, Git commit ancestry,
 * and manifest digest locally from scratch before accepting anything.
 */
export class FederationService {
  private readonly identities: IdentitiesService
  private readonly reposRepo: ReposRepo
  private readonly repos: ReposService
  private readonly releases: ReleasesService

  constructor(options: {
    identities: IdentitiesService
    reposRepo: ReposRepo
    repos: ReposService
    releases: ReleasesService
  }) {
    this.identities = options.identities
    this.reposRepo = options.reposRepo
    this.repos = options.repos
    this.releases = options.releases
  }

  async syncRepoFromPeer(peerUrl: string, repoName: string): Promise<FederationSyncResult> {
    const cleanPeer = peerUrl.replace(/\/+$/, '')
    const cleanRepo = validateRepoName(repoName)

    const repoRes = await fetch(`${cleanPeer}/api/v1/repos/${encodeURIComponent(cleanRepo)}`)
    if (!repoRes.ok) {
      throw new HttpError(502, `Peer ${cleanPeer} returned ${repoRes.status} for repo ${cleanRepo}.`)
    }
    const remote = (await repoRes.json()) as {
      name?: string
      repoFile?: string
      owner?: string
      branch?: string
      project?: string
      releaseBranch?: string
      policy?: unknown
      createdAt?: string
      releases?: {
        releases?: {
          id: string
          releaseHex: string
          sequence: number
          manifest: string
          manifestHex: string
          scapeUrl: string
          proofUrl: string
        }[]
      }
    }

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

    // 1. Independently fetch and cryptographically verify every owner's key log from inception.
    const ownerIdentities: StoredIdentity[] = []
    for (const owner of policy.owners) {
      const idRes = await fetch(`${cleanPeer}/api/v1/identities/${encodeURIComponent(owner)}`)
      if (!idRes.ok) {
        throw new HttpError(502, `Peer missing identity key log for policy owner ${owner}.`)
      }
      const idJson = (await idRes.json()) as { log?: WireSignedEntry[] }
      const saved = await this.identities.register({ log: idJson.log })
      ownerIdentities.push(saved.identity)
    }

    // 2. Ensure local repository metadata & pinned policy agree (refuse peer policy substitution!).
    const existingMeta = this.repos.get(cleanRepo)
    if (existingMeta) {
      if (
        existingMeta.policy.id !== policy.id ||
        existingMeta.project !== remote.project ||
        existingMeta.releaseBranch !== remote.releaseBranch
      ) {
        throw new HttpError(
          409,
          `Peer ${cleanPeer} metadata conflicts with locally pinned policy/project/branch for ${cleanRepo}.`,
        )
      }
    } else {
      const repoFile = `${cleanRepo}.git`
      const signers = formatAllowedSigners(ownerIdentities)
      createRepository(this.reposRepo.gitDir, repoFile, {
        owners: { [`refs/heads/${remote.branch}`]: [...policy.owners] },
        signers,
        mirrors: [this.reposRepo.mirrorsDir],
      })
      const meta: StoredRepoMeta = {
        name: cleanRepo,
        repoFile,
        owner: remote.owner,
        branch: remote.branch,
        project: remote.project,
        releaseBranch: remote.releaseBranch,
        policy,
        createdAt: remote.createdAt ?? new Date().toISOString(),
      }
      this.reposRepo.save(meta)
    }

    // 3. Mirror Git commits from the peer's public dumb-HTTP mirror into our local bare repo + static mirror.
    const localMeta = this.repos.get(cleanRepo)!
    const bareDir = this.repos.barePath(localMeta)
    const mirrorTarget = join(this.reposRepo.mirrorsDir, localMeta.repoFile)
    const peerMirrorUrl = `${cleanPeer}/mirrors/${localMeta.repoFile}`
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
    if (existsSync(bareDir)) {
      mirror(bareDir, mirrorTarget)
    }

    // 4. Fetch & cryptographically re-verify EVERY release in monotonic sequence order via publish().
    const remoteReleases = [...(remote.releases?.releases ?? [])].toSorted((a, b) => a.sequence - b.sequence)
    let syncedReleases = 0
    for (const rel of remoteReleases) {
      const localIndex = this.releases.getIndex(cleanRepo)
      if (localIndex.latest && rel.sequence <= localIndex.latest.sequence) {
        if (rel.sequence === localIndex.latest.sequence && rel.id !== localIndex.latest.id) {
          throw new HttpError(409, `Peer release conflict at sequence ${rel.sequence} for ${cleanRepo}.`)
        }
        continue
      }
      const [scapeRes, proofRes] = await Promise.all([
        fetch(`${cleanPeer}${rel.scapeUrl}`),
        fetch(`${cleanPeer}${rel.proofUrl}`),
      ])
      if (!scapeRes.ok || !proofRes.ok) {
        throw new HttpError(502, `Peer failed to serve release ${rel.id} artifacts.`)
      }
      const scapeBytes = new Uint8Array(await scapeRes.arrayBuffer())
      const proof = (await proofRes.json()) as WireProof
      await this.releases.publish(cleanRepo, {
        proof,
        packageBase64: encodeBase64(scapeBytes),
      })
      syncedReleases += 1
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
}
