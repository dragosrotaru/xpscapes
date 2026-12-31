import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { compareUtf8 } from '@xpscapes/protocol/canonical'
import { type LogState, type Signed } from '@xpscapes/protocol/keylog'
import { recordId } from '@xpscapes/protocol/record'
import { decodeResolve, decodeRotation, type PolicyResolve, type PolicyRotation } from '@xpscapes/protocol/rotation'
import {
  decodeGrant,
  decodeHead,
  decodeRevoke,
  readerOf,
  SCOPE_LIMITS,
  type RootRef,
  type ScopeGrant,
  type ScopeRevoke,
} from '@xpscapes/protocol/scope'
import { MAX_BYTES } from '@xpscapes/scape-core/package'
import { MAX_TRUST_LOGS, readEvidence, type ScopeEvidence } from '@xpscapes/scape-core/proof'
import { createRepository, mirror } from '../../../../service.mjs'
import { encodeBase64, EXACT_UTF8, HttpError } from '../../../lib/http.ts'
import { fetchPeerBytes, fetchPeerJson } from '../../../lib/peer-fetch.ts'
import type { GrantsService } from '../../grants/_services/grants-service.ts'
import { formatAllowedSigners, type StoredIdentity, type WireSignedEntry } from '../../identities/_domain/identity.ts'
import type { IdentitiesService } from '../../identities/_services/identities-service.ts'
import type { OperatorService } from '../../operator/_services/operator-service.ts'
import { MAX_OWNERS_FILE_BYTES, orderedOwnersRecords } from '../../owners/_domain/owners.ts'
import { ownerFiles } from '../_domain/owner-records.ts'
import type { OwnersService } from '../../owners/_services/owners-service.ts'
import { parseWireProof, validateHex64, type WireProof } from '../../releases/_domain/release-record.ts'
import type { ReleasesService } from '../../releases/_services/releases-service.ts'
import {
  allRepoBranches,
  assertUnambiguousBranches,
  DEFAULT_GIT_OBJECT_FORMAT,
  type GitObjectFormat,
  isReleaseRepoCreateProof,
  type RepoBranchTarget,
  type RepoCreationProof,
  parseAndVerifyPolicy,
  ROLE_REPO_OWNER_ERROR,
  validateRepoName,
  verifyReleaseRepoCreateProof,
  verifyRepoBranchProof,
  verifyRepoCreateProof,
  type RepoBranchProof,
  type StoredBranchSpec,
  type StoredRepoMeta,
} from '../../repos/_domain/policy.ts'
import type { ReposRepo } from '../../repos/_repo/repos-repo.ts'
import type { ReposService } from '../../repos/_services/repos-service.ts'
import type { RootsService } from '../../scope/_services/roots-service.ts'
import type { ScopeService } from '../../scope/_services/scope-service.ts'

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

type RemoteScopeDisplay = {
  root?: RootRef
  delegate?: unknown
}

type RemoteBranchSpec = {
  branch?: string
  project?: string
  releaseBranch?: string
  policy?: unknown
  policyId?: string
  root?: RootRef
  scope?: RemoteScopeDisplay
  addedAt?: string
  proof?: RepoBranchProof
}

type RemoteRepoMeta = {
  owner?: string
  branch?: string
  project?: string
  releaseBranch?: string
  objectFormat?: unknown
  policy?: unknown
  policyId?: string
  root?: RootRef
  scope?: RemoteScopeDisplay
  createdAt?: string
  creationProof?: RepoCreationProof
  branches?: readonly RemoteBranchSpec[]
}

function signedLogToWire(log: readonly Signed[]): WireSignedEntry[] {
  return log.map((entry) => ({
    bytes: encodeBase64(entry.bytes),
    signatures: [...entry.signatures],
  }))
}

function tryDecodeRot(bytes: Uint8Array): PolicyRotation | null {
  try {
    return decodeRotation(bytes)
  } catch {
    return null
  }
}

function tryDecodeRes(bytes: Uint8Array): PolicyResolve | null {
  try {
    return decodeResolve(bytes)
  } catch {
    return null
  }
}

function tryDecodeScopeRec(bytes: Uint8Array): ScopeGrant | ScopeRevoke | null {
  try {
    return decodeGrant(bytes)
  } catch {
    // Try revoke next.
  }
  try {
    return decodeRevoke(bytes)
  } catch {
    return null
  }
}

function orderScopeRecords(
  items: readonly { readonly id: string; readonly b64: string; readonly rec: ScopeGrant | ScopeRevoke }[],
): string[] {
  const byId = new Map(items.map((item) => [item.id, item]))
  const sorted = [...items].toSorted((a, b) => a.rec.rootVersion - b.rec.rootVersion || compareUtf8(a.id, b.id))
  const visited = new Set<string>()
  const out: string[] = []
  const visit = (item: { readonly id: string; readonly b64: string; readonly rec: ScopeGrant | ScopeRevoke }) => {
    if (visited.has(item.id)) return
    visited.add(item.id)
    if (item.rec.previous) {
      const parent = byId.get(item.rec.previous)
      if (parent) visit(parent)
    }
    out.push(item.b64)
  }
  for (const item of sorted) visit(item)
  return out
}

/**
 * Cryptographic peer-node mirror federation:
 * Pulls owner key logs, owner-signed `xpscapes-repo-create@1` proof, scoped root/grant/head evidence
 * for role projects, bare Git objects (from the peer's dumb-HTTP mirror), and paginated signed releases
 * from `peerUrl`, re-verifying EVERY signature, policy hash, repo-create proof, Git commit ancestry,
 * and manifest digest locally from scratch before accepting anything. Never creates a mirrored repository
 * from unsigned peer `/meta`.
 */
export class FederationService {
  private readonly identities: IdentitiesService
  private readonly reposRepo: ReposRepo
  private readonly repos: ReposService
  private readonly releases: ReleasesService
  private readonly owners?: OwnersService
  private readonly grants?: GrantsService
  private readonly operator?: OperatorService
  private readonly roots?: RootsService
  private readonly scope?: ScopeService

  constructor(options: {
    identities: IdentitiesService
    reposRepo: ReposRepo
    repos: ReposService
    releases: ReleasesService
    owners?: OwnersService
    grants?: GrantsService
    operator?: OperatorService
    roots?: RootsService
    scope?: ScopeService
  }) {
    this.identities = options.identities
    this.reposRepo = options.reposRepo
    this.repos = options.repos
    this.releases = options.releases
    this.owners = options.owners
    this.grants = options.grants
    this.operator = options.operator
    this.roots = options.roots
    this.scope = options.scope
  }

  private resolveRemoteRoot(project: string, candidateRoot?: RootRef, candidatePolicyId?: string): RootRef {
    if (!this.roots?.hasAnyRoots()) {
      const msg = `This node pins no root for ${project}.`
      throw new HttpError(422, msg, { code: 'D-NO-ROOT', text: msg })
    }
    const chain = candidateRoot?.chain ?? candidatePolicyId
    const pinned = chain ? this.roots.getByChain(chain) : undefined
    if (
      !pinned ||
      (candidateRoot && (pinned.project !== candidateRoot.project || pinned.branch !== candidateRoot.branch))
    ) {
      const msg = `This node pins no root for ${project}.`
      throw new HttpError(422, msg, { code: 'D-NO-ROOT', text: msg })
    }
    return { project: pinned.project, branch: pinned.branch, chain: pinned.chain }
  }

  private async assertMirroredRoleOwner(
    project: string,
    branch: string,
    root: RootRef,
    owner: string,
  ): Promise<readonly string[]> {
    if (!this.scope) {
      const msg = `This node pins no root for ${project}.`
      throw new HttpError(422, msg, { code: 'D-NO-ROOT', text: msg })
    }
    const live = await this.scope.resolveLiveScope(project, branch, root)
    if (!live) {
      throw new HttpError(403, ROLE_REPO_OWNER_ERROR)
    }
    const activeOwners = live.delegateTop?.policy.owners ?? []
    if (activeOwners.includes(owner)) return activeOwners
    if (live.walk.status === 'valid') {
      for (const seg of live.walk.segments) {
        if (seg.delegate.owners.includes(owner)) return activeOwners
        if (seg.rotation?.allowedOwners.includes(owner)) return activeOwners
      }
    }
    throw new HttpError(403, ROLE_REPO_OWNER_ERROR)
  }

  private async fetchAndIngestScopeRecords(
    cleanPeer: string,
    root: RootRef,
    project: string,
    branch: string,
  ): Promise<{
    readonly evidence: ScopeEvidence
    readonly verifiedLogs: Map<string, { readonly state: LogState; readonly wire: WireSignedEntry[] }>
    readonly deferred: string[]
  }> {
    const qs = new URLSearchParams({
      rootProject: root.project,
      rootBranch: root.branch,
      chain: root.chain,
      project,
      branch,
    })
    const url = `${cleanPeer}/api/v1/scope?${qs.toString()}`
    const { ok, status, bytes } = await fetchPeerBytes(url, {
      maxBytes: SCOPE_LIMITS.evidenceBytes,
      allowNonOk: true,
    })
    if (!ok) {
      throw new HttpError(502, `Peer ${cleanPeer} returned ${status} for scope evidence of ${project} (${branch}).`)
    }
    let text: string
    try {
      text = EXACT_UTF8.decode(bytes)
    } catch {
      throw new HttpError(502, `Peer ${cleanPeer} returned invalid UTF-8 for scope evidence of ${project}.`)
    }
    let evidence: ScopeEvidence
    try {
      evidence = readEvidence(text, root)
    } catch (err) {
      throw new HttpError(
        502,
        `Peer ${cleanPeer} returned invalid scope evidence for ${project}: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    if (evidence.project !== project || evidence.branch !== branch) {
      throw new HttpError(
        502,
        `Peer ${cleanPeer} returned scope evidence for ${evidence.project} (${evidence.branch}), expected ${project} (${branch}).`,
      )
    }

    const verifiedLogs = new Map<string, { readonly state: LogState; readonly wire: WireSignedEntry[] }>()
    for (const signedLog of evidence.logs) {
      const checked = await this.identities.verifyOffered(signedLog)
      if (checked.status !== 'valid') continue
      verifiedLogs.set(checked.state.person, {
        state: checked.state,
        wire: signedLogToWire(signedLog),
      })
    }
    const allWireLogs = [...verifiedLogs.values()].map((item) => item.wire)
    const selectPostLogs = (): WireSignedEntry[][] => allWireLogs.slice(0, 32)

    const rootChanges = new Map<string, PolicyRotation>()
    const rootResolves = new Map<string, PolicyResolve>()
    const rootEncoded = new Map<string, string>()
    const delChanges = new Map<string, PolicyRotation>()
    const delResolves = new Map<string, PolicyResolve>()
    const delEncoded = new Map<string, string>()
    const scopeItems: { readonly id: string; readonly b64: string; readonly rec: ScopeGrant | ScopeRevoke }[] = []

    for (const recBytes of evidence.records) {
      const b64 = encodeBase64(recBytes)
      const id = await recordId('stmt1', recBytes)
      const rot = tryDecodeRot(recBytes)
      if (rot) {
        if (rot.project === root.project && rot.branch === root.branch && rot.chain === root.chain) {
          rootChanges.set(id, rot)
          rootEncoded.set(id, b64)
        } else if (rot.project === project && rot.branch === branch) {
          delChanges.set(id, rot)
          delEncoded.set(id, b64)
        }
        continue
      }
      const res = tryDecodeRes(recBytes)
      if (res) {
        if (res.project === root.project && res.branch === root.branch && res.chain === root.chain) {
          rootResolves.set(id, res)
          rootEncoded.set(id, b64)
        } else if (res.project === project && res.branch === branch) {
          delResolves.set(id, res)
          delEncoded.set(id, b64)
        }
        continue
      }
      const sc = tryDecodeScopeRec(recBytes)
      if (
        sc &&
        sc.root.project === root.project &&
        sc.root.branch === root.branch &&
        sc.root.chain === root.chain &&
        sc.project === project &&
        sc.branch === branch
      ) {
        scopeItems.push({ id, b64, rec: sc })
      }
    }

    const orderedQueue: string[] = []
    const seenQueue = new Set<string>()
    for (const b64 of [
      ...orderedOwnersRecords(rootChanges, rootResolves, rootEncoded),
      ...orderScopeRecords(scopeItems),
      ...orderedOwnersRecords(delChanges, delResolves, delEncoded),
    ]) {
      if (seenQueue.has(b64)) continue
      seenQueue.add(b64)
      orderedQueue.push(b64)
    }

    let pending = orderedQueue
    let progress = true
    while (progress && pending.length > 0) {
      progress = false
      const nextPending: string[] = []
      for (const b64 of pending) {
        try {
          await this.scope!.registerScopeRecord({
            record: b64,
            logs: selectPostLogs(),
          })
          progress = true
        } catch (err) {
          if (err instanceof HttpError && err.status === 422) {
            nextPending.push(b64)
            continue
          }
          if (err instanceof HttpError && (err.status === 403 || err.status === 409)) {
            continue
          }
          throw err
        }
      }
      pending = nextPending
    }

    return { evidence, verifiedLogs, deferred: pending }
  }

  /** Pulls and cryptographically ingests `GET /api/v1/scope` evidence (records, logs, heads) from `peerUrl`. */
  async syncScopeFromPeer(peerUrl: string, root: RootRef, project: string, branch: string): Promise<void> {
    if (!this.scope || !this.roots) return
    const cleanPeer = peerUrl.replace(/\/+$/, '')
    const pinned = this.roots.getByChain(root.chain)
    if (!pinned || pinned.project !== root.project || pinned.branch !== root.branch) {
      const msg = `This node pins no root for ${project}.`
      throw new HttpError(422, msg, { code: 'D-NO-ROOT', text: msg })
    }

    const primary = await this.fetchAndIngestScopeRecords(cleanPeer, root, project, branch)
    const verifiedLogs = new Map(primary.verifiedLogs)
    let pending: string[] = [...primary.deferred]
    const seenDeferred = new Set(pending)

    // A root head covers every live scope of its root: pull sibling scopes listed in the head before posting it
    // so this mirror's walk meets the entire head cleanly.
    const syncedPlaces = new Set<string>([JSON.stringify([project, branch])])
    const siblingPlaces: { readonly project: string; readonly branch: string }[] = []
    for (const head of primary.evidence.heads) {
      try {
        const decoded = decodeHead(head)
        for (const item of decoded.scopes) {
          const key = JSON.stringify([item.project, item.branch])
          if (syncedPlaces.has(key) || siblingPlaces.length >= SCOPE_LIMITS.headScopes) continue
          syncedPlaces.add(key)
          siblingPlaces.push({ project: item.project, branch: item.branch })
        }
      } catch {
        // Ignore unreadable head while scanning sibling places.
      }
    }
    for (const sibling of siblingPlaces) {
      try {
        const sib = await this.fetchAndIngestScopeRecords(cleanPeer, root, sibling.project, sibling.branch)
        for (const [person, entry] of sib.verifiedLogs) {
          const prev = verifiedLogs.get(person)
          if (!prev || entry.state.entries.length > prev.state.entries.length) {
            verifiedLogs.set(person, entry)
          }
        }
        for (const b64 of sib.deferred) {
          if (seenDeferred.has(b64)) continue
          seenDeferred.add(b64)
          pending.push(b64)
        }
      } catch {
        // Best-effort sibling sync; head registration below enforces full meeting of every scope.
      }
    }

    // Ingest heads (passing any deferred records alongside so carry-path bundles verify atomically).
    const headLogs = [...verifiedLogs.values()].map((item) => item.wire).slice(0, MAX_TRUST_LOGS)
    for (const head of primary.evidence.heads) {
      try {
        await this.scope.registerScopeHead({
          head: {
            bytes: encodeBase64(head.bytes),
            signatures: head.signatures.map((s) => ({ person: s.person, key: s.key, signature: s.signature })),
          },
          records: pending.slice(0, SCOPE_LIMITS.postRecords),
          logs: headLogs,
        })
        pending = []
      } catch (err) {
        if (err instanceof HttpError && (err.status === 403 || err.status === 422 || err.status === 409)) {
          continue
        }
        throw err
      }
    }

    // Propagate verified key-log updates even when all records were already held locally.
    for (const [, entry] of verifiedLogs) {
      await this.identities.advanceIfAhead(entry.state, entry.wire, {
        allowNew: true,
        skipHardwareCheck: true,
      })
    }
  }

  private async syncBranchOwnersFromPeer(
    cleanPeer: string,
    cleanRepo: string,
    target: RepoBranchTarget,
  ): Promise<void> {
    if (!this.owners || readerOf(target.project) === 'scope') return
    const { releaseBranch } = target
    const url = `${cleanPeer}/api/v1/repos/${encodeURIComponent(cleanRepo)}/owners?branch=${encodeURIComponent(releaseBranch)}`
    const { ok, status, bytes } = await fetchPeerBytes(url, {
      maxBytes: MAX_OWNERS_FILE_BYTES,
      allowNonOk: true,
    })
    if (status === 404) return
    if (!ok) {
      throw new HttpError(502, `Peer ${cleanPeer} returned ${status} for owners of ${cleanRepo} (${releaseBranch}).`)
    }
    let body: unknown
    try {
      body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    } catch {
      throw new HttpError(502, `Peer ${cleanPeer} returned malformed JSON for owners of ${cleanRepo}.`)
    }
    const { files, verified } = await ownerFiles(cleanRepo, target, body, (log) => this.identities.verifyOffered(log))
    for (const file of files) {
      const result = await this.owners.registerOwnersRecord(cleanRepo, file)
      // A held record returns 200 without processing the logs. An owner who joined in an earlier
      // sync may since have removed a device or supplied the missing approval for a candidate.
      if (result.status === 200) {
        for (const wire of file.logs) {
          const state = verified.get(wire)
          if (!state) continue
          verified.delete(wire)
          await this.identities.advanceIfAhead(state, wire)
        }
      }
    }
  }

  private async fetchRemoteMeta(cleanPeer: string, cleanRepo: string): Promise<RemoteRepoMeta> {
    return fetchPeerJson<RemoteRepoMeta>(`${cleanPeer}/api/v1/repos/${encodeURIComponent(cleanRepo)}/meta`, {
      maxBytes: 2 * 1024 * 1024,
    })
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
      const body = await fetchPeerJson<{
        releases?: RemoteReleaseRow[]
        nextCursor?: number | null
      }>(`${cleanPeer}/api/v1/repos/${encodeURIComponent(cleanRepo)}/releases${qs}`, {
        maxBytes: 4 * 1024 * 1024,
      })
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

  private async fetchAndRegisterIdentityBestEffort(cleanPeer: string, person: string): Promise<StoredIdentity | null> {
    const existing = this.identities.get(person)
    try {
      const idJson = await fetchPeerJson<{ log?: WireSignedEntry[]; vaultKeyBinding?: unknown }>(
        `${cleanPeer}/api/v1/identities/${encodeURIComponent(person)}`,
        { maxBytes: 2 * 1024 * 1024 },
      )
      const saved = await this.identities.register({
        log: idJson.log,
        ...(idJson.vaultKeyBinding ? { vaultKeyBinding: idJson.vaultKeyBinding } : {}),
      })
      return saved.identity
    } catch {
      return existing
    }
  }

  async syncRepoFromPeer(peerUrl: string, repoName: string): Promise<FederationSyncResult> {
    const cleanPeer = peerUrl.replace(/\/+$/, '')
    const cleanRepo = validateRepoName(repoName)
    this.operator?.assertNotTombstoned('repo', cleanRepo)
    const remote = await this.fetchRemoteMeta(cleanPeer, cleanRepo)

    if (
      typeof remote.owner !== 'string' ||
      typeof remote.branch !== 'string' ||
      typeof remote.project !== 'string' ||
      typeof remote.releaseBranch !== 'string'
    ) {
      throw new HttpError(502, 'Peer returned malformed repository metadata.')
    }
    const primaryKind = readerOf(remote.project)
    if (primaryKind === 'bad') {
      throw new HttpError(502, 'Peer returned invalid role project name in repository metadata.')
    }
    if (!remote.creationProof) {
      throw new HttpError(
        502,
        `Peer ${cleanPeer} omitted signed creationProof for repository ${cleanRepo}; refusing unsigned metadata.`,
      )
    }

    const isRolePrimary = primaryKind === 'scope'
    const ownerIdentities: StoredIdentity[] = []
    let plainPolicy: Awaited<ReturnType<typeof parseAndVerifyPolicy>> | undefined
    let primaryRoot: RootRef | undefined
    let primaryActiveOwners: readonly string[] = []

    if (isRolePrimary) {
      primaryRoot = this.resolveRemoteRoot(remote.project, remote.scope?.root ?? remote.root, remote.policyId)
      await this.syncScopeFromPeer(cleanPeer, primaryRoot, remote.project, remote.releaseBranch)
      const creatorId = await this.fetchAndRegisterIdentityBestEffort(cleanPeer, remote.owner)
      if (creatorId) ownerIdentities.push(creatorId)
    } else {
      plainPolicy = await parseAndVerifyPolicy(remote.policy)
      if (!plainPolicy.owners.includes(remote.owner)) {
        throw new HttpError(502, 'Peer returned malformed repository metadata.')
      }
      // 1. Independently fetch and cryptographically verify every owner's key log (and optional signed vault key card) from inception.
      for (const owner of plainPolicy.owners) {
        const idJson = await fetchPeerJson<{ log?: WireSignedEntry[]; vaultKeyBinding?: unknown }>(
          `${cleanPeer}/api/v1/identities/${encodeURIComponent(owner)}`,
          { maxBytes: 2 * 1024 * 1024 },
        )
        const saved = await this.identities.register({
          log: idJson.log,
          ...(idJson.vaultKeyBinding ? { vaultKeyBinding: idJson.vaultKeyBinding } : {}),
        })
        ownerIdentities.push(saved.identity)
      }
    }

    // 2. Cryptographically verify the owner's signed creation proof (`repo-create` or `release-v1`) and confirm it matches EVERY reported field!
    const verifiedCreation = isReleaseRepoCreateProof(remote.creationProof)
      ? await verifyReleaseRepoCreateProof(remote.creationProof, {
          verifyOwner: (person) => this.identities.verifyStored(person),
          requireHardware: this.identities.requireHardware,
        })
      : await verifyRepoCreateProof(remote.creationProof, {
          expectedOrigin: null, // Multi-hop mirrors preserve the owner's original signed creation origin
          now: new Date(),
          maxClockSkewMs: null, // Historical repos may be mirrored long after initial creation
          verifyOwner: (person) => this.identities.verifyStored(person),
        })
    let remoteObjectFormat: GitObjectFormat | undefined
    if (remote.objectFormat !== undefined) {
      if (remote.objectFormat !== 'sha1' && remote.objectFormat !== 'sha256') {
        throw new HttpError(502, `Peer ${cleanPeer} reported invalid objectFormat for ${cleanRepo}.`)
      }
      remoteObjectFormat = remote.objectFormat
    }
    const signedMeta = verifiedCreation.record
    if (
      signedMeta.name !== cleanRepo ||
      signedMeta.owner !== remote.owner ||
      signedMeta.branch !== remote.branch ||
      signedMeta.project !== remote.project ||
      signedMeta.releaseBranch !== remote.releaseBranch ||
      (!isRolePrimary && signedMeta.policy?.id !== plainPolicy!.id) ||
      (signedMeta.objectFormat !== undefined &&
        remoteObjectFormat !== undefined &&
        signedMeta.objectFormat !== remoteObjectFormat)
    ) {
      throw new HttpError(
        502,
        `Peer ${cleanPeer} metadata for ${cleanRepo} does not match the owner-signed repo-create proof.`,
      )
    }
    const repoObjectFormat: GitObjectFormat = signedMeta.objectFormat ?? remoteObjectFormat ?? DEFAULT_GIT_OBJECT_FORMAT

    if (isRolePrimary) {
      primaryActiveOwners = await this.assertMirroredRoleOwner(
        signedMeta.project,
        signedMeta.releaseBranch,
        primaryRoot!,
        signedMeta.owner,
      )
      for (const owner of primaryActiveOwners) {
        if (ownerIdentities.some((o) => o.person === owner)) continue
        const stored = await this.fetchAndRegisterIdentityBestEffort(cleanPeer, owner)
        if (stored) ownerIdentities.push(stored)
      }
    }

    // Reject ambiguous peer metadata before creating the repository or reading any branch's records.
    if (remote.branches !== undefined && !Array.isArray(remote.branches))
      throw new HttpError(502, 'Peer returned malformed branch metadata.')
    const additional = (remote.branches ?? []).map((item) => {
      if (!item?.proof) throw new HttpError(502, `Peer ${cleanPeer} advertised an unsigned branch on ${cleanRepo}.`)
      if (typeof item.branch !== 'string' || typeof item.releaseBranch !== 'string' || typeof item.project !== 'string')
        throw new HttpError(502, 'Peer returned malformed branch metadata.')
      return {
        ...item,
        branch: item.branch,
        releaseBranch: item.releaseBranch,
        project: item.project,
        proof: item.proof,
      }
    })
    assertUnambiguousBranches([signedMeta, ...additional])

    let localMeta = await this.repos.withRepoLock(cleanRepo, () => {
      const existingMeta = this.repos.get(cleanRepo)
      if (existingMeta) {
        if (
          existingMeta.branch !== signedMeta.branch ||
          existingMeta.owner !== signedMeta.owner ||
          (existingMeta.policy?.id ?? null) !== (signedMeta.policy?.id ?? null) ||
          (existingMeta.root?.chain ?? null) !== (primaryRoot?.chain ?? null) ||
          existingMeta.project !== signedMeta.project ||
          existingMeta.releaseBranch !== signedMeta.releaseBranch ||
          (existingMeta.objectFormat ?? DEFAULT_GIT_OBJECT_FORMAT) !== repoObjectFormat
        ) {
          throw new HttpError(
            409,
            `Peer ${cleanPeer} metadata conflicts with locally pinned policy/project/branch for ${cleanRepo}.`,
          )
        }
        const existing = allRepoBranches(existingMeta)
        const byRef = new Map(existing.map((item) => [item.branch, item]))
        for (const item of additional) {
          const pinned = byRef.get(item.branch)
          if (pinned && (pinned.project !== item.project || pinned.releaseBranch !== item.releaseBranch))
            throw new HttpError(409, `Peer conflicts with locally pinned branch ${item.branch}.`)
        }
        assertUnambiguousBranches([...existing, ...additional.filter((item) => !byRef.has(item.branch))])
        return existingMeta
      }
      this.grants?.assertWriteAllowed({ person: signedMeta.owner, surface: 'public', addRepos: 1 })
      const repoFile = `${cleanRepo}.git`
      const signers = formatAllowedSigners(ownerIdentities)
      const initialOwners = isRolePrimary ? primaryActiveOwners : signedMeta.policy!.owners
      createRepository(this.reposRepo.gitDir, repoFile, {
        owners: { [`refs/heads/${signedMeta.branch}`]: [...initialOwners] },
        signers,
        mirrors: [this.reposRepo.mirrorsDir],
        objectFormat: repoObjectFormat,
      })
      const meta: StoredRepoMeta = isRolePrimary
        ? {
            name: cleanRepo,
            repoFile,
            owner: signedMeta.owner,
            branch: signedMeta.branch,
            project: signedMeta.project,
            releaseBranch: signedMeta.releaseBranch,
            objectFormat: repoObjectFormat,
            root: primaryRoot!,
            createdAt: remote.createdAt ?? ('issued' in signedMeta ? signedMeta.issued : new Date().toISOString()),
            creationProof: verifiedCreation.proof,
          }
        : {
            name: cleanRepo,
            repoFile,
            owner: signedMeta.owner,
            branch: signedMeta.branch,
            project: signedMeta.project,
            releaseBranch: signedMeta.releaseBranch,
            objectFormat: repoObjectFormat,
            policy: signedMeta.policy!,
            createdAt: remote.createdAt ?? ('issued' in signedMeta ? signedMeta.issued : new Date().toISOString()),
            creationProof: verifiedCreation.proof,
          }
      this.reposRepo.save(meta)
      return meta
    })

    // 3a. Sync root branch ownership changes FIRST so TOP-step root owners authorize extra branches.
    const rootTarget = allRepoBranches(localMeta)[0]!
    if (isRolePrimary) {
      await this.repos.syncRepoAccessFilesAsync(localMeta)
    } else {
      await this.syncBranchOwnersFromPeer(cleanPeer, cleanRepo, rootTarget)
    }
    const allowedRootOwners = this.owners
      ? await this.owners.resolveActiveBranchOwners(localMeta, rootTarget)
      : (localMeta.policy?.owners ?? primaryActiveOwners)

    // 3b. Cryptographically verify and apply any additional branches (`xpscapes-repo-branch@1`), then sync each branch's `/owners` or scope.
    const seenOwnerIds = new Set(ownerIdentities.map((o) => o.person))
    const branchTargets = [rootTarget]
    for (const remoteBranch of additional) {
      const branchKind = readerOf(remoteBranch.project)
      if (branchKind === 'bad') {
        throw new HttpError(
          502,
          `Peer ${cleanPeer} advertised an invalid role project on branch ${remoteBranch.branch}.`,
        )
      }
      const isRoleBranch = branchKind === 'scope'
      let branchPolicy: Awaited<ReturnType<typeof parseAndVerifyPolicy>> | undefined
      let branchRoot: RootRef | undefined

      if (isRoleBranch) {
        branchRoot = this.resolveRemoteRoot(
          remoteBranch.project,
          remoteBranch.scope?.root ?? remoteBranch.root,
          remoteBranch.policyId,
        )
        await this.syncScopeFromPeer(cleanPeer, branchRoot, remoteBranch.project, remoteBranch.releaseBranch)
      } else {
        branchPolicy = await parseAndVerifyPolicy(remoteBranch.policy)
        for (const owner of branchPolicy.owners) {
          if (seenOwnerIds.has(owner)) continue
          const idJson = await fetchPeerJson<{ log?: WireSignedEntry[]; vaultKeyBinding?: unknown }>(
            `${cleanPeer}/api/v1/identities/${encodeURIComponent(owner)}`,
            { maxBytes: 2 * 1024 * 1024 },
          )
          const saved = await this.identities.register({
            log: idJson.log,
            ...(idJson.vaultKeyBinding ? { vaultKeyBinding: idJson.vaultKeyBinding } : {}),
          })
          ownerIdentities.push(saved.identity)
          seenOwnerIds.add(owner)
        }
      }

      const verifiedBranch = await verifyRepoBranchProof(remoteBranch.proof, {
        expectedRepo: cleanRepo,
        allowedRootOwners,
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
        (!isRoleBranch && br.policy?.id !== branchPolicy!.id)
      ) {
        throw new HttpError(502, `Peer ${cleanPeer} branch metadata conflicts with signed repo-branch proof.`)
      }
      if (isRoleBranch) {
        const activeBranchOwners = await this.assertMirroredRoleOwner(
          br.project,
          br.releaseBranch,
          branchRoot!,
          br.owner,
        )
        for (const owner of activeBranchOwners) {
          if (seenOwnerIds.has(owner)) continue
          const stored = await this.fetchAndRegisterIdentityBestEffort(cleanPeer, owner)
          if (stored) {
            ownerIdentities.push(stored)
            seenOwnerIds.add(owner)
          }
        }
      }
      const spec: StoredBranchSpec = isRoleBranch
        ? {
            branch: br.branch,
            project: br.project,
            releaseBranch: br.releaseBranch,
            root: branchRoot!,
            addedAt: remoteBranch.addedAt ?? br.issued,
            proof: verifiedBranch.proof,
          }
        : {
            branch: br.branch,
            project: br.project,
            releaseBranch: br.releaseBranch,
            policy: br.policy!,
            addedAt: remoteBranch.addedAt ?? br.issued,
            proof: verifiedBranch.proof,
          }
      localMeta = await this.repos.applyMirroredBranch(localMeta, spec)
      const target = { ...spec, isPrimary: false }
      branchTargets.push(target)
      if (!isRoleBranch) {
        await this.syncBranchOwnersFromPeer(cleanPeer, cleanRepo, target)
      }
    }

    // 4. Mirror Git commits for EVERY authorized branch from the peer's public dumb-HTTP mirror (if initialized).
    const bareDir = this.repos.barePath(localMeta)
    const mirrorTarget = join(this.reposRepo.mirrorsDir, localMeta.repoFile)
    const peerMirrorUrl = `${cleanPeer}/mirrors/${localMeta.repoFile}`
    const mirrorProbe = await fetchPeerBytes(`${peerMirrorUrl}/info/refs`, {
      maxBytes: 1024 * 1024,
      allowNonOk: true,
    })
    if (mirrorProbe.ok) {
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
    }

    // 5. Paginate & cryptographically re-verify EVERY release per branch strictly via canonical artifact URLs.
    // Prefetch pending `.proof.json` files per branch so each release passes its succeeding chain as `later`
    // (preserving kept-chain releases signed by a device that was later removed retaining only the tip).
    let syncedReleases = 0
    for (const target of branchTargets) {
      const branchQuery = target.releaseBranch
      const initialLocal = this.releases.getIndex(cleanRepo, { branch: branchQuery })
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
            const { bytes: proofBytes } = await fetchPeerBytes(proofUrl, { maxBytes: MAX_REMOTE_PROOF_BYTES })
            let rawProof: unknown
            try {
              rawProof = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(proofBytes)) as unknown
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
        const localIndex = this.releases.getIndex(cleanRepo, { branch: branchQuery })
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
        const { bytes: scapeBytes } = await fetchPeerBytes(scapeUrl, { maxBytes: MAX_BYTES })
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
    const body = await fetchPeerJson<{ repos?: Array<{ name?: string }> }>(`${cleanPeer}/api/v1/repos`, {
      maxBytes: 4 * 1024 * 1024,
    })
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
