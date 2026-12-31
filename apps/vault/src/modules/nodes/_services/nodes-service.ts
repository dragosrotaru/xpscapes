import { randomBytes } from 'node:crypto'
import { readBoundedBytes, readBoundedJson } from '@xpscapes/protocol/node/public-api'
import { decodeRecord } from '@xpscapes/protocol/record'
import { MAX_RELEASE_BYTES, MAX_RELEASE_SIGNATURES, type ReleaseSignature } from '@xpscapes/protocol/release'
import {
  decodeBootstrapHex,
  loadBootstrap,
  loadBootstrapHex,
  mayKeep,
  noRootText,
  OFFICIAL_SEED_NODES,
  ROOT_BOOTSTRAP,
  roleOf,
  SCOPE_LIMITS,
  usableText,
  type Expiry,
  type LoadedBootstrap,
  type OfficialSeedNode,
  type RootBootstrap,
  type RootRef,
  type ScopeCheck,
  type ScopeCheckpoint,
  type ScopeCode,
} from '@xpscapes/protocol/scope'
import { CLOSURE_ID } from '@xpscapes/scape-core/closure'
import { MAX_BYTES } from '@xpscapes/scape-core/package'
import {
  acceptedTrust,
  MAX_LATER_TOTAL,
  MAX_PROOF,
  mergeOffer,
  OFFICIAL_REGISTRY_BRANCH,
  OFFICIAL_REGISTRY_PROJECT,
  openScoped,
  readEvidence,
  trustFromJson,
  type OpenedRelease,
  type ScopeHeld,
} from '@xpscapes/scape-core/proof'
import { borrow } from '@xpscapes/scape-core/reuse'
import { normalizeVaultNodeOrigin } from '../../../lib/node-url.ts'
import { ScopeVerificationError, VaultHttpError } from '../../../lib/security.ts'
import { encodeB64 } from '../../../lib/store.ts'
import { BranchTrustRepo } from '../../scapes/_repo/branch-trust-repo.ts'
import { CheckpointsRepo } from '../../scapes/_repo/checkpoints-repo.ts'
import { ScopeFilesRepo, type WireHeadFile } from '../../scapes/_repo/scope-files-repo.ts'
import {
  detectRepoEquivocation,
  expiryForScopeCheck,
  guardRegistryTrust,
  httpStatusForScopeCheck,
  isExpiryScopeCode,
  orderDistinctOperatorCandidates,
  readScopedNodeRegistryFile,
  verifyNodeChallengeResponse,
  type CandidateNode,
  type EquivocationCheckResult,
  type NodeChallengeResponse,
  type NodeRegistryDocument,
  type NodeRegistryEntry,
  type RepoReleaseObservation,
} from '../_domain/registry.ts'
import type { NodesRepo } from '../_repo/nodes-repo.ts'

export const FAILOVER_POLICY = {
  fanoutK: 3,
  hedgeDelayMs: 300,
  timeoutMs: 1500,
} as const

export type ActiveSignedRegistrySummary = {
  readonly project: string
  readonly branch: string
  readonly releaseId: string
  readonly releaseSequence: number
  readonly segment: string | null
  readonly rotation: string | null
  readonly manifest: string
  readonly policyId: string
  readonly usableUntil: string | null
  readonly effectiveExpires: string
  readonly registry: NodeRegistryDocument
}

export type NodesStatus = {
  readonly officialNodes: readonly OfficialSeedNode[]
  readonly personalNodes: readonly string[]
  readonly registryStatus: 'none' | 'active' | 'expired' | 'unverified'
  readonly registryCode: ScopeCode | null
  readonly registryReason: string | null
  readonly registryExpiry: Expiry | null
  readonly registryUsableUntil: string | null
  readonly registryEffectiveExpires: string | null
  readonly signedRegistry: ActiveSignedRegistrySummary | null
  readonly activeNodes: readonly (
    | { readonly origin: string; readonly source: 'personal' }
    | {
        readonly origin: string
        readonly expectedNodeKey: string
        readonly operator: string
        readonly source: 'registry'
      }
  )[]
  readonly failoverPolicy: {
    readonly fanoutK: number
    readonly hedgeDelayMs: number
    readonly timeoutMs: number
  }
}

export type NodeProbeResult = {
  readonly name?: string
  readonly origin: string
  readonly source: 'explicit' | 'personal' | 'registry' | 'official-seed'
  readonly ok: boolean
  readonly nodeKey?: string | null
  readonly expectedNodeKey?: string | null
  readonly nodeKeyVerified: boolean
  readonly operator?: string | null
  readonly capabilities?: string[]
  readonly latencyMs: number
  readonly error?: string
}

export type OfficialNetworkSyncResult = {
  readonly ok: boolean
  readonly syncedFrom: string | null
  readonly message: string
  readonly attempts: readonly { readonly name: string; readonly origin: string; readonly outcome: string }[]
  readonly status: NodesStatus
  readonly probes: readonly NodeProbeResult[]
}

export type NodesServiceOptions = {
  readonly repo: NodesRepo
  readonly checkpoints?: CheckpointsRepo
  /**
   * Injectable root bootstrap hex strictly for automated tests.
   * Defaults to `ROOT_BOOTSTRAP` from `@xpscapes/protocol/scope` and is never read from any HTTP request.
   */
  readonly rootBootstrapHex?: string | null
  /**
   * Injectable official seed nodes strictly for automated tests.
   * Defaults to `OFFICIAL_SEED_NODES` from `@xpscapes/protocol/scope`.
   */
  readonly officialSeedNodes?: readonly OfficialSeedNode[]
  /** Registry scope project (must be `registry:<name>`). Defaults to `registry:xpscapes`. */
  readonly registryProject?: string
  readonly fanoutK?: number
  readonly hedgeDelayMs?: number
  readonly timeoutMs?: number
}

type StoredRegistryVerification =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'active'
      readonly check: Extract<ScopeCheck, { status: 'verified' }>
      readonly opened: OpenedRelease
      readonly registry: NodeRegistryDocument
      readonly activeNodes: readonly NodeRegistryEntry[]
      readonly effectiveExpires: string
      readonly deadlineMs: number
    }
  | {
      readonly kind: 'expired' | 'unverified'
      readonly code: ScopeCode
      readonly reason: string
      readonly expiry: Expiry | null
    }

function toArrayBufferView(buf: Uint8Array): Uint8Array<ArrayBuffer> {
  const ab = new ArrayBuffer(buf.byteLength)
  const out = new Uint8Array(ab)
  out.set(buf)
  return out
}

function decodeBase64(raw: string, maxBytes: number): Uint8Array<ArrayBuffer> {
  if (typeof raw !== 'string' || !raw.length || raw.length > Math.ceil((maxBytes * 4) / 3) + 8) {
    throw new VaultHttpError(400, 'Invalid or oversized base64 payload.')
  }
  const buf = Buffer.from(raw, 'base64')
  if (buf.byteLength === 0 || buf.byteLength > maxBytes) {
    throw new VaultHttpError(400, 'Payload exceeds size cap.')
  }
  return toArrayBufferView(buf)
}

function normalizeSignatures(raw: readonly ReleaseSignature[]): ReleaseSignature[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_RELEASE_SIGNATURES) {
    throw new VaultHttpError(400, `proof.signatures must contain 1 to ${MAX_RELEASE_SIGNATURES} signatures.`)
  }
  const out: ReleaseSignature[] = []
  for (const item of raw) {
    if (
      !item ||
      typeof item !== 'object' ||
      Array.isArray(item) ||
      typeof item.person !== 'string' ||
      !item.person.length ||
      item.person.length > 160 ||
      typeof item.key !== 'string' ||
      !item.key.length ||
      item.key.length > SCOPE_LIMITS.signatureChars ||
      typeof item.signature !== 'string' ||
      !item.signature.length ||
      item.signature.length > SCOPE_LIMITS.signatureChars
    ) {
      throw new VaultHttpError(400, 'Invalid signature item in proof.signatures.')
    }
    out.push({ person: item.person, key: item.key, signature: item.signature })
  }
  return out
}

function validateLaterProofs(later: readonly string[] | undefined): readonly string[] | undefined {
  if (later === undefined) return undefined
  if (!Array.isArray(later) || later.length > SCOPE_LIMITS.held) {
    throw new VaultHttpError(400, `later proofs must contain at most ${SCOPE_LIMITS.held} items.`)
  }
  let total = 0
  for (const item of later) {
    if (typeof item !== 'string' || !item.length) {
      throw new VaultHttpError(400, 'Each later proof must be a non-empty JSON string.')
    }
    const len = Buffer.byteLength(item, 'utf8')
    if (len > MAX_PROOF) {
      throw new VaultHttpError(400, 'A later proof exceeds 2 MiB.')
    }
    total += len
    if (total > MAX_LATER_TOTAL) {
      throw new VaultHttpError(400, 'Later release proofs exceed 32 MiB in total.')
    }
  }
  return later
}

function scopeCheckpointOf(
  cp: { id: string; sequence: number; rotation: string | null; segment: string | null } | null,
): ScopeCheckpoint | null {
  if (!cp) return null
  return { id: cp.id, sequence: cp.sequence, rotation: cp.rotation, segment: cp.segment }
}

function wireHeadsOf(heads: readonly { bytes: Uint8Array; signatures: readonly ReleaseSignature[] }[]): WireHeadFile[] {
  return heads.map((h) => ({
    bytes: encodeB64(h.bytes),
    signatures: h.signatures.map((s) => ({ person: s.person, key: s.key, signature: s.signature })),
  }))
}

function wireLogsOf(
  logs: readonly (readonly { bytes: Uint8Array; signatures: readonly string[] }[])[],
): { bytes: string; signatures: string[] }[][] {
  return logs.map((entries) =>
    entries.map((entry) => ({
      bytes: encodeB64(entry.bytes),
      signatures: [...entry.signatures],
    })),
  )
}

function throwScopeCheckError(
  check: Exclude<ScopeCheck, { status: 'verified' }>,
  project: string,
  branch: string,
  root: RootRef,
  fallbackCheckpoint: ScopeCheckpoint | null,
  evidenceRefused?: string | null,
): never {
  const expiry = expiryForScopeCheck(check, project, branch, root, fallbackCheckpoint)
  throw new ScopeVerificationError(httpStatusForScopeCheck(check), {
    code: check.code,
    checkStatus: check.status,
    reason: check.reason,
    ...(expiry ? { expiry } : {}),
    ...(check.status === 'cannot-verify' ? { need: check.need } : {}),
    ...(check.status === 'conflict' ? { ids: check.ids } : {}),
    ...('reset' in check && check.reset !== undefined ? { reset: check.reset } : {}),
    ...(evidenceRefused ? { evidenceRefused } : {}),
  })
}

const SMALL_JSON_LIMIT = 64 * 1024
const NODE_JSON_LIMIT = 2 * 1024 * 1024
const EXACT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function resolveSameOriginUrl(origin: string, rawPath: string): string {
  const parsedOrigin = new URL(origin)
  const resolved = new URL(rawPath, parsedOrigin)
  if (resolved.origin !== parsedOrigin.origin) {
    throw new Error(`Refused cross-origin artifact URL from ${origin}.`)
  }
  return resolved.toString()
}

type CatalogReleasePointer = {
  readonly sequence: number
  readonly packagePath: string
  readonly proofPath: string
}

function findRegistryReleaseInCatalog(catalog: unknown, project: string, branch: string): CatalogReleasePointer | null {
  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) return null
  const doc = catalog as {
    releases?: unknown
    repos?: unknown
  }
  let best: CatalogReleasePointer | null = null

  if (Array.isArray(doc.releases)) {
    for (const item of doc.releases) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const r = item as Record<string, unknown>
      if (r.project !== project || r.branch !== branch) continue
      const sequence = typeof r.sequence === 'number' && Number.isSafeInteger(r.sequence) ? r.sequence : -1
      const packagePath =
        typeof r.scapeUrl === 'string' && r.scapeUrl
          ? r.scapeUrl
          : typeof r.packageUrl === 'string' && r.packageUrl
            ? r.packageUrl
            : ''
      const proofPath = typeof r.proofUrl === 'string' && r.proofUrl ? r.proofUrl : ''
      if (sequence < 0 || !packagePath || !proofPath) continue
      if (!best || sequence > best.sequence) {
        best = { sequence, packagePath, proofPath }
      }
    }
  }

  if (best) return best

  if (Array.isArray(doc.repos)) {
    for (const item of doc.repos) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const repo = item as Record<string, unknown>
      const repoBranch = typeof repo.releaseBranch === 'string' ? repo.releaseBranch : repo.branch
      const directMatch = repo.project === project && repoBranch === branch
      const branchMatch =
        Array.isArray(repo.branches) &&
        repo.branches.some(
          (b) =>
            b &&
            typeof b === 'object' &&
            (b as Record<string, unknown>).project === project &&
            ((b as Record<string, unknown>).releaseBranch ?? (b as Record<string, unknown>).branch) === branch,
        )
      if (!directMatch && !branchMatch) continue
      const latest = repo.latest
      if (!latest || typeof latest !== 'object' || Array.isArray(latest)) continue
      const l = latest as Record<string, unknown>
      const sequence = typeof l.sequence === 'number' && Number.isSafeInteger(l.sequence) ? l.sequence : -1
      const packagePath =
        typeof l.scapeUrl === 'string' && l.scapeUrl
          ? l.scapeUrl
          : typeof l.packageUrl === 'string' && l.packageUrl
            ? l.packageUrl
            : ''
      const proofPath = typeof l.proofUrl === 'string' && l.proofUrl ? l.proofUrl : ''
      if (sequence < 0 || !packagePath || !proofPath) continue
      if (!best || sequence > best.sequence) {
        best = { sequence, packagePath, proofPath }
      }
    }
  }

  return best
}

async function fetchWithTimeout(url: string, init: RequestInit | undefined, timeoutMs: number): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    })
  } finally {
    clearTimeout(timer)
  }
}

async function verifyLiveNodeKey(origin: string, expectedNodeKey: string, timeoutMs: number): Promise<void> {
  const nonce = randomBytes(24).toString('hex')
  const res = await fetchWithTimeout(
    `${origin}/api/v1/challenge`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce }),
    },
    timeoutMs,
  )
  if (!res.ok) {
    void res.body?.cancel().catch(() => {})
    throw new Error(`Node challenge failed (${res.status})`)
  }
  const body = (await readBoundedJson(res, SMALL_JSON_LIMIT)) as NodeChallengeResponse
  verifyNodeChallengeResponse(body, {
    expectedNodeKey,
    expectedNonce: nonce,
    expectedOrigin: origin,
  })
}

async function verifyPackageMatchesClosure(
  packageBytes: Uint8Array<ArrayBuffer>,
  expectedId: string,
  entry: string,
  manifest: string,
): Promise<boolean> {
  if (!CLOSURE_ID.test(expectedId)) throw new VaultHttpError(400, `Invalid closure ID: ${expectedId}`)
  const part = await borrow(packageBytes, entry, { pin: manifest })
  return part.id === expectedId
}

/**
 * Local Vault Node Pool, Scoped Signed Node Registry Manager, and Hedged Parallel K=3 Failover Service.
 * - Pins the registry root strictly to `ROOT_BOOTSTRAP` from `@xpscapes/protocol/scope` (never a request body).
 * - Persists the raw registry package, release proof, and scope files (`root.json`, `records.json`, `heads.json`,
 *   `logs.json`, and 9-key `checkpoint.json`) in the shared branch folder.
 * - Re-verifies the stored registry from disk through `openScoped` and `effectiveRegistryDeadline` at every use.
 * - Drops registry nodes on expiry, missing fresh head, or ended scope while keeping personal nodes active.
 */
export class NodesService {
  private readonly repo: NodesRepo
  private readonly checkpoints: CheckpointsRepo
  readonly rootBootstrapHex: string | null
  readonly officialSeedNodes: readonly OfficialSeedNode[]
  readonly registryProject: string
  readonly registryBranch: string
  private readonly fanoutK: number
  private readonly hedgeDelayMs: number
  private readonly timeoutMs: number
  private readonly syncTimeoutMs: number

  constructor(options: NodesServiceOptions) {
    this.repo = options.repo
    this.checkpoints = options.checkpoints ?? new CheckpointsRepo(options.repo.homeDir)
    this.rootBootstrapHex = options.rootBootstrapHex === undefined ? ROOT_BOOTSTRAP : options.rootBootstrapHex
    this.officialSeedNodes = options.officialSeedNodes ?? OFFICIAL_SEED_NODES
    const project = options.registryProject ?? OFFICIAL_REGISTRY_PROJECT
    if (roleOf(project) !== 'registry') {
      throw new Error(`Invalid registry scope project: ${project}`)
    }
    this.registryProject = project
    this.registryBranch = OFFICIAL_REGISTRY_BRANCH
    this.fanoutK = Math.max(1, options.fanoutK ?? FAILOVER_POLICY.fanoutK)
    this.hedgeDelayMs = Math.max(0, options.hedgeDelayMs ?? FAILOVER_POLICY.hedgeDelayMs)
    this.timeoutMs = Math.max(100, options.timeoutMs ?? FAILOVER_POLICY.timeoutMs)
    this.syncTimeoutMs = Math.max(this.timeoutMs, options.timeoutMs ?? 5000)
  }

  private scopeFiles(): { scopeRepo: ScopeFilesRepo; branchRepo: BranchTrustRepo } {
    return {
      scopeRepo: new ScopeFilesRepo(this.checkpoints, this.registryProject, this.registryBranch),
      branchRepo: new BranchTrustRepo(this.checkpoints, this.registryProject, this.registryBranch),
    }
  }

  private async readSavedTrustJson(
    scopeRepo: ScopeFilesRepo,
    branchRepo: BranchTrustRepo,
  ): Promise<{ savedTrustJson: string | null; storedCheckpoint: ScopeCheckpoint | null }> {
    const savedRoot = await scopeRepo.readRoot()
    const savedRecords = scopeRepo.readRecords()
    const savedHeads = scopeRepo.readHeads()
    const savedBranch = branchRepo.readState()
    const storedCheckpoint = scopeCheckpointOf(savedBranch.checkpoint)
    if (savedRoot === null) {
      return { savedTrustJson: null, storedCheckpoint }
    }
    const logs = savedBranch.logs.length > 0 ? savedBranch.logs : savedRoot.bootstrap.logs.map((entry) => [entry])
    const trustObj: Record<string, unknown> = {
      project: this.registryProject,
      branch: this.registryBranch,
      policy: savedRoot.loaded.pin.first,
      logs,
      changes: [...savedRecords],
      follow: [...savedBranch.follow],
      root: {
        project: savedRoot.loaded.pin.project,
        branch: savedRoot.loaded.pin.branch,
        chain: savedRoot.loaded.pin.first.id,
      },
      heads: [...savedHeads],
      ...(storedCheckpoint ? { checkpoint: storedCheckpoint } : {}),
    }
    return { savedTrustJson: JSON.stringify(trustObj), storedCheckpoint }
  }

  private async loadPinnedRoot(): Promise<{
    bootstrapHex: string
    rawBytes: Uint8Array
    loaded: LoadedBootstrap
    bootstrap: RootBootstrap
    rootRef: RootRef
  }> {
    if (this.rootBootstrapHex === null) {
      throw new ScopeVerificationError(422, {
        code: 'D-NO-ROOT',
        checkStatus: 'cannot-verify',
        reason: noRootText(this.registryProject),
        need: [],
      })
    }
    let rawBytes: Uint8Array
    let loaded: LoadedBootstrap
    try {
      rawBytes = decodeBootstrapHex(this.rootBootstrapHex)
      loaded = await loadBootstrap(rawBytes)
    } catch (error) {
      throw new ScopeVerificationError(403, {
        code: 'D-ROOT',
        checkStatus: 'invalid',
        reason: error instanceof Error ? error.message : 'Invalid built-in root bootstrap.',
      })
    }
    const bootstrap = decodeRecord(rawBytes) as unknown as RootBootstrap
    const rootRef: RootRef = {
      project: loaded.pin.project,
      branch: loaded.pin.branch,
      chain: loaded.pin.first.id,
    }
    return { bootstrapHex: this.rootBootstrapHex, rawBytes, loaded, bootstrap, rootRef }
  }

  /**
   * Re-verifies the persisted signed Node Registry package and scope files from disk at `now`
   * with zero network access. Never trusts pre-parsed node lists.
   */
  private async verifyStoredRegistry(now: Date): Promise<StoredRegistryVerification> {
    const { scopeRepo, branchRepo } = this.scopeFiles()
    let artifact
    try {
      artifact = scopeRepo.readRegistryArtifact()
    } catch (error) {
      return {
        kind: 'unverified',
        code: 'D-RELEASE',
        reason: error instanceof Error ? error.message : 'Cannot read the saved registry artifact.',
        expiry: null,
      }
    }
    if (!artifact) {
      return { kind: 'none' }
    }

    if (this.rootBootstrapHex === null) {
      return {
        kind: 'unverified',
        code: 'D-NO-ROOT',
        reason: noRootText(this.registryProject),
        expiry: null,
      }
    }

    let loaded: LoadedBootstrap
    try {
      loaded = await loadBootstrapHex(this.rootBootstrapHex)
    } catch (error) {
      return {
        kind: 'unverified',
        code: 'D-ROOT',
        reason: error instanceof Error ? error.message : 'Invalid built-in root bootstrap.',
        expiry: null,
      }
    }
    const expectedRoot: RootRef = {
      project: loaded.pin.project,
      branch: loaded.pin.branch,
      chain: loaded.pin.first.id,
    }

    let savedTrustJson: string | null
    let storedCheckpoint: ScopeCheckpoint | null
    try {
      ;({ savedTrustJson, storedCheckpoint } = await this.readSavedTrustJson(scopeRepo, branchRepo))
    } catch (error) {
      return {
        kind: 'unverified',
        code: 'D-RELEASE',
        reason: error instanceof Error ? error.message : 'Cannot read the saved registry scope files.',
        expiry: null,
      }
    }

    const guarded = await guardRegistryTrust(
      savedTrustJson,
      this.registryProject,
      this.registryBranch,
      this.rootBootstrapHex,
    )
    const packageBytes = decodeBase64(artifact.releaseBytesBase64, MAX_PROOF)
    const proofJson = JSON.stringify(artifact.proof)

    const openedRes = await openScoped(packageBytes, proofJson, guarded.trust, {
      now,
      bootstrap: this.rootBootstrapHex,
      expected: { project: this.registryProject, branch: this.registryBranch },
    })

    if (openedRes.check.status !== 'verified' || !openedRes.opened) {
      const check = openedRes.check
      if (check.status === 'verified') {
        return { kind: 'unverified', code: 'D-RELEASE', reason: 'Incomplete registry proof.', expiry: null }
      }
      const expiry = expiryForScopeCheck(
        check,
        this.registryProject,
        this.registryBranch,
        expectedRoot,
        storedCheckpoint,
      )
      return {
        kind: isExpiryScopeCode(check.code) ? 'expired' : 'unverified',
        code: check.code,
        reason: check.reason,
        expiry,
      }
    }

    if (!mayKeep(openedRes.check, now)) {
      const expiredAt = openedRes.check.usableUntil
      return {
        kind: 'expired',
        code: 'D-USABLE',
        reason: usableText(expiredAt!),
        expiry: {
          role: 'registry',
          project: this.registryProject,
          branch: this.registryBranch,
          root: expectedRoot,
          expiredAt,
          checkpoint: openedRes.check.checkpoint,
        },
      }
    }

    let regCheck
    try {
      regCheck = readScopedNodeRegistryFile(
        openedRes.opened.item.files.get('statements/nodes.json'),
        openedRes.opened.release.sequence,
        now,
        openedRes.check.usableUntil,
      )
    } catch (error) {
      return {
        kind: 'unverified',
        code: 'D-RELEASE',
        reason: error instanceof Error ? error.message : 'Invalid statements/nodes.json in stored registry.',
        expiry: null,
      }
    }

    if (regCheck.status === 'expired') {
      return {
        kind: 'expired',
        code: regCheck.code,
        reason: regCheck.reason,
        expiry: {
          role: 'registry',
          project: this.registryProject,
          branch: this.registryBranch,
          root: expectedRoot,
          expiredAt: regCheck.expiredAt,
          checkpoint: openedRes.check.checkpoint,
        },
      }
    }

    return {
      kind: 'active',
      check: openedRes.check,
      opened: openedRes.opened,
      registry: regCheck.registry,
      activeNodes: regCheck.activeNodes,
      effectiveExpires: regCheck.effectiveExpires,
      deadlineMs: regCheck.deadlineMs,
    }
  }

  async status(now = new Date()): Promise<NodesStatus> {
    const state = this.repo.readState()
    const verified = await this.verifyStoredRegistry(now)

    let registryStatus: NodesStatus['registryStatus'] = 'none'
    let registryCode: ScopeCode | null = null
    let registryReason: string | null = null
    let registryExpiry: Expiry | null = null
    let registryUsableUntil: string | null = null
    let registryEffectiveExpires: string | null = null
    let signedRegistry: ActiveSignedRegistrySummary | null = null
    let activeRegistryNodes: readonly {
      readonly origin: string
      readonly expectedNodeKey: string
      readonly operator: string
      readonly source: 'registry'
    }[] = []

    if (verified.kind === 'active') {
      registryStatus = 'active'
      registryUsableUntil = verified.check.usableUntil
      registryEffectiveExpires = verified.effectiveExpires
      signedRegistry = {
        project: this.registryProject,
        branch: this.registryBranch,
        releaseId: verified.check.checkpoint.id,
        releaseSequence: verified.check.checkpoint.sequence,
        segment: verified.check.checkpoint.segment,
        rotation: verified.check.checkpoint.rotation,
        manifest: verified.opened.item.id,
        policyId: verified.opened.policy.id,
        usableUntil: verified.check.usableUntil,
        effectiveExpires: verified.effectiveExpires,
        registry: verified.registry,
      }
      activeRegistryNodes = verified.activeNodes.map((n) => ({
        origin: n.originHint,
        expectedNodeKey: n.nodeKey,
        operator: n.operator,
        source: 'registry' as const,
      }))
    } else if (verified.kind === 'expired' || verified.kind === 'unverified') {
      registryStatus = verified.kind
      registryCode = verified.code
      registryReason = verified.reason
      registryExpiry = verified.expiry
    }

    return {
      officialNodes: this.officialSeedNodes,
      personalNodes: state.personalNodes,
      registryStatus,
      registryCode,
      registryReason,
      registryExpiry,
      registryUsableUntil,
      registryEffectiveExpires,
      signedRegistry,
      activeNodes: [
        ...state.personalNodes.map((origin) => ({ origin, source: 'personal' as const })),
        ...activeRegistryNodes,
      ],
      failoverPolicy: {
        fanoutK: this.fanoutK,
        hedgeDelayMs: this.hedgeDelayMs,
        timeoutMs: this.timeoutMs,
      },
    }
  }

  async setPersonalNodes(urls: readonly string[], now = new Date()): Promise<NodesStatus> {
    const normalized: string[] = []
    const seen = new Set<string>()
    for (const raw of urls) {
      const trimmed = raw.trim()
      if (!trimmed) continue
      const clean = normalizeVaultNodeOrigin(trimmed)
      if (!seen.has(clean)) {
        seen.add(clean)
        normalized.push(clean)
      }
    }
    const state = this.repo.readState()
    this.repo.saveState({
      ...state,
      personalNodes: normalized,
      updatedAt: now.toISOString(),
    })
    return this.status(now)
  }

  /**
   * Verifies and persists a signed `registry:<name>` / `main` release strictly under the built-in
   * `ROOT_BOOTSTRAP` pin (never reading any root or policy from the request body).
   */
  async importSignedRegistryRelease(input: {
    readonly packageBase64: string
    readonly proof: { readonly bytes: string; readonly signatures: readonly ReleaseSignature[] }
    readonly evidence?: string
    readonly later?: readonly string[]
    readonly now?: Date
  }): Promise<NodesStatus> {
    const now = input.now ?? new Date()
    const { bootstrapHex, loaded, bootstrap, rootRef } = await this.loadPinnedRoot()

    if (input.evidence !== undefined && typeof input.evidence !== 'string') {
      throw new VaultHttpError(400, 'evidence must be a JSON string.')
    }
    const later = validateLaterProofs(input.later)
    const packageBytes = decodeBase64(input.packageBase64, MAX_PROOF)
    const releaseRecordBytes = decodeBase64(input.proof.bytes, MAX_RELEASE_BYTES)
    const signatures = normalizeSignatures(input.proof.signatures)
    const normalizedProof = { bytes: encodeB64(releaseRecordBytes), signatures }
    const proofJson = JSON.stringify(normalizedProof)

    const { scopeRepo, branchRepo } = this.scopeFiles()
    const { savedTrustJson, storedCheckpoint } = await this.readSavedTrustJson(scopeRepo, branchRepo)
    const guarded = await guardRegistryTrust(savedTrustJson, this.registryProject, this.registryBranch, bootstrapHex)

    const openedRes = await openScoped(packageBytes, proofJson, guarded.trust, {
      now,
      bootstrap: bootstrapHex,
      expected: { project: this.registryProject, branch: this.registryBranch },
      ...(input.evidence !== undefined ? { evidence: input.evidence } : {}),
      ...(later !== undefined ? { later } : {}),
    })

    if (openedRes.check.status !== 'verified' || !openedRes.opened) {
      if (openedRes.check.status === 'verified') {
        throw new VaultHttpError(403, 'Incomplete registry proof.')
      }
      throwScopeCheckError(
        openedRes.check,
        this.registryProject,
        this.registryBranch,
        rootRef,
        storedCheckpoint,
        openedRes.evidence?.refused,
      )
    }

    const saveNow = input.now ?? new Date()
    if (!mayKeep(openedRes.check, saveNow)) {
      const expiredAt = openedRes.check.usableUntil
      throw new ScopeVerificationError(422, {
        code: 'D-USABLE',
        checkStatus: 'cannot-verify',
        reason: usableText(expiredAt!),
        need: [],
        expiry: {
          role: 'registry',
          project: this.registryProject,
          branch: this.registryBranch,
          root: rootRef,
          expiredAt,
          checkpoint: openedRes.check.checkpoint,
        },
      })
    }

    const regCheck = readScopedNodeRegistryFile(
      openedRes.opened.item.files.get('statements/nodes.json'),
      openedRes.opened.release.sequence,
      saveNow,
      openedRes.check.usableUntil,
    )
    if (regCheck.status === 'expired') {
      throw new ScopeVerificationError(422, {
        code: regCheck.code,
        checkStatus: 'cannot-verify',
        reason: regCheck.reason,
        need: [],
        expiry: {
          role: 'registry',
          project: this.registryProject,
          branch: this.registryBranch,
          root: rootRef,
          expiredAt: regCheck.expiredAt,
          checkpoint: openedRes.check.checkpoint,
        },
      })
    }

    // Verify D-USABLE and checkpointMoves via acceptedTrust before writing any file.
    try {
      await acceptedTrust(guarded.trust, openedRes.opened, saveNow)
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Cannot accept registry checkpoint.'
      if (openedRes.check.usableUntil !== null && reason === usableText(openedRes.check.usableUntil)) {
        throw new ScopeVerificationError(422, {
          code: 'D-USABLE',
          checkStatus: 'cannot-verify',
          reason,
          need: [],
          expiry: {
            role: 'registry',
            project: this.registryProject,
            branch: this.registryBranch,
            root: rootRef,
            expiredAt: openedRes.check.usableUntil,
            checkpoint: openedRes.check.checkpoint,
          },
        })
      }
      throw new VaultHttpError(409, reason)
    }

    const baseTrust = await trustFromJson(guarded.trust)
    let held: ScopeHeld = {
      project: baseTrust.project,
      branch: baseTrust.branch,
      records: baseTrust.changes,
      heads: baseTrust.heads,
      logs: baseTrust.logs,
      follow: baseTrust.follow,
      later: [],
      checkpoint: baseTrust.checkpoint ?? null,
    }
    if (input.evidence !== undefined && (openedRes.evidence?.refused ?? null) === null) {
      const offerRes = await mergeOffer(held, input.evidence, loaded.pin, now)
      if (offerRes.refused === null) {
        held = offerRes.merged
      }
    }

    const commitRoot = await scopeRepo.prepareRoot(bootstrap)
    const commitRecords = scopeRepo.prepareRecords(held.records.map(encodeB64))
    const commitHeads = scopeRepo.prepareHeads(wireHeadsOf(held.heads))
    const commitLogs = branchRepo.prepare('logs', wireLogsOf(held.logs))
    const commitArtifact = scopeRepo.prepareRegistryArtifact({
      v: 1,
      releaseBytesBase64: encodeB64(packageBytes),
      proof: normalizedProof,
    })
    const commitCheckpoint = this.checkpoints.prepareSave(this.registryProject, this.registryBranch, {
      project: this.registryProject,
      branch: this.registryBranch,
      policy: openedRes.opened.policy.id,
      id: openedRes.check.checkpoint.id,
      sequence: openedRes.check.checkpoint.sequence,
      rotation: openedRes.check.checkpoint.rotation,
      segment: openedRes.check.checkpoint.segment,
      manifest: openedRes.opened.item.id,
      updatedAt: saveNow.toISOString(),
    })

    commitRoot()
    commitRecords()
    commitHeads()
    commitLogs()
    commitArtifact()
    commitCheckpoint()

    return this.status(saveNow)
  }

  /**
   * Merges an offered scope evidence file into the stored registry scope folder without moving the
   * checkpoint or dropping held items, restoring active registry nodes when fresh heads or renewals
   * arrive (or disabling them immediately when the root owners validly ended the scope).
   */
  async refreshRegistryEvidence(evidence: string, now = new Date()): Promise<NodesStatus> {
    if (typeof evidence !== 'string' || !evidence.length) {
      throw new VaultHttpError(400, 'Provide a non-empty evidence JSON string.')
    }
    const { bootstrapHex, loaded, bootstrap, rootRef } = await this.loadPinnedRoot()
    const { scopeRepo, branchRepo } = this.scopeFiles()
    const artifact = scopeRepo.readRegistryArtifact()
    if (!artifact) {
      throw new VaultHttpError(400, 'No signed Node Registry is saved on this device yet.')
    }

    try {
      readEvidence(evidence, rootRef)
    } catch (error) {
      throw new VaultHttpError(400, error instanceof Error ? error.message : 'Invalid evidence file.')
    }

    const { savedTrustJson, storedCheckpoint } = await this.readSavedTrustJson(scopeRepo, branchRepo)
    const guarded = await guardRegistryTrust(savedTrustJson, this.registryProject, this.registryBranch, bootstrapHex)
    const baseTrust = await trustFromJson(guarded.trust)
    const held: ScopeHeld = {
      project: baseTrust.project,
      branch: baseTrust.branch,
      records: baseTrust.changes,
      heads: baseTrust.heads,
      logs: baseTrust.logs,
      follow: baseTrust.follow,
      later: [],
      checkpoint: baseTrust.checkpoint ?? null,
    }
    const offerRes = await mergeOffer(held, evidence, loaded.pin, now)
    if (offerRes.refused !== null) {
      throw new VaultHttpError(400, offerRes.refused)
    }

    const packageBytes = decodeBase64(artifact.releaseBytesBase64, MAX_PROOF)
    const proofJson = JSON.stringify(artifact.proof)
    const openedRes = await openScoped(packageBytes, proofJson, guarded.trust, {
      now,
      bootstrap: bootstrapHex,
      evidence,
      expected: { project: this.registryProject, branch: this.registryBranch },
    })

    if (openedRes.check.status === 'verified' && openedRes.opened) {
      if (!mayKeep(openedRes.check, now)) {
        const expiredAt = openedRes.check.usableUntil
        throw new ScopeVerificationError(422, {
          code: 'D-USABLE',
          checkStatus: 'cannot-verify',
          reason: usableText(expiredAt!),
          need: [],
          expiry: {
            role: 'registry',
            project: this.registryProject,
            branch: this.registryBranch,
            root: rootRef,
            expiredAt,
            checkpoint: openedRes.check.checkpoint,
          },
        })
      }
      const regCheck = readScopedNodeRegistryFile(
        openedRes.opened.item.files.get('statements/nodes.json'),
        openedRes.opened.release.sequence,
        now,
        openedRes.check.usableUntil,
      )
      if (regCheck.status === 'expired') {
        throw new ScopeVerificationError(422, {
          code: regCheck.code,
          checkStatus: 'cannot-verify',
          reason: regCheck.reason,
          need: [],
          expiry: {
            role: 'registry',
            project: this.registryProject,
            branch: this.registryBranch,
            root: rootRef,
            expiredAt: regCheck.expiredAt,
            checkpoint: openedRes.check.checkpoint,
          },
        })
      }
      const commitRoot = await scopeRepo.prepareRoot(bootstrap)
      const commitRecords = scopeRepo.prepareRecords(offerRes.merged.records.map(encodeB64))
      const commitHeads = scopeRepo.prepareHeads(wireHeadsOf(offerRes.merged.heads))
      const commitLogs = branchRepo.prepare('logs', wireLogsOf(offerRes.merged.logs))
      commitRoot()
      commitRecords()
      commitHeads()
      commitLogs()
      return this.status(now)
    }

    if (openedRes.check.status !== 'verified' && openedRes.check.code === 'D-ENDED') {
      const commitRoot = await scopeRepo.prepareRoot(bootstrap)
      const commitRecords = scopeRepo.prepareRecords(offerRes.merged.records.map(encodeB64))
      const commitHeads = scopeRepo.prepareHeads(wireHeadsOf(offerRes.merged.heads))
      const commitLogs = branchRepo.prepare('logs', wireLogsOf(offerRes.merged.logs))
      commitRoot()
      commitRecords()
      commitHeads()
      commitLogs()
      return this.status(now)
    }

    if (openedRes.check.status === 'verified') {
      throw new VaultHttpError(403, 'Incomplete registry proof.')
    }
    throwScopeCheckError(
      openedRes.check,
      this.registryProject,
      this.registryBranch,
      rootRef,
      storedCheckpoint,
      openedRes.evidence?.refused,
    )
  }

  async buildCandidatePool(extraNodeUrl?: string, now = new Date()): Promise<CandidateNode[]> {
    const state = this.repo.readState()
    const seen = new Set<string>()
    const explicitAndPersonal: CandidateNode[] = []

    if (extraNodeUrl?.trim()) {
      const clean = normalizeVaultNodeOrigin(extraNodeUrl.trim())
      seen.add(clean)
      explicitAndPersonal.push({ origin: clean, source: 'explicit' })
    }
    for (const origin of state.personalNodes) {
      if (!seen.has(origin)) {
        seen.add(origin)
        explicitAndPersonal.push({ origin, source: 'personal' })
      }
    }

    const registryCandidates: CandidateNode[] = []
    const verified = await this.verifyStoredRegistry(now)
    if (verified.kind === 'active') {
      for (const n of verified.activeNodes) {
        if (!seen.has(n.originHint)) {
          seen.add(n.originHint)
          registryCandidates.push({
            origin: n.originHint,
            expectedNodeKey: n.nodeKey,
            operator: n.operator,
            source: 'registry',
          })
        }
      }
    } else if (verified.kind === 'expired' || verified.kind === 'unverified') {
      if (explicitAndPersonal.length === 0) {
        throw new ScopeVerificationError(409, {
          code: verified.code,
          checkStatus: verified.kind === 'expired' ? 'cannot-verify' : 'invalid',
          reason: verified.reason,
          ...(verified.expiry ? { expiry: verified.expiry } : {}),
        })
      }
    }

    return [...explicitAndPersonal, ...orderDistinctOperatorCandidates(registryCandidates)]
  }

  private async probeCandidate(
    c: {
      readonly name?: string
      readonly origin: string
      readonly expectedNodeKey?: string
      readonly operator?: string
      readonly source: 'explicit' | 'personal' | 'registry' | 'official-seed'
    },
    timeoutMs = this.timeoutMs,
  ): Promise<NodeProbeResult> {
    const started = Date.now()
    try {
      const healthRes = await fetchWithTimeout(`${c.origin}/api/v1/health`, undefined, timeoutMs)
      if (!healthRes.ok) {
        void healthRes.body?.cancel().catch(() => {})
        return {
          ...(c.name ? { name: c.name } : {}),
          origin: c.origin,
          source: c.source,
          ok: false,
          nodeKeyVerified: false,
          expectedNodeKey: c.expectedNodeKey ?? null,
          latencyMs: Date.now() - started,
          error: `HTTP ${healthRes.status}`,
        }
      }
      const health = (await readBoundedJson(healthRes, SMALL_JSON_LIMIT)) as {
        nodeKey?: string
        operator?: string | null
        capabilities?: string[]
      }
      const targetKey = c.expectedNodeKey ?? health.nodeKey
      let nodeKeyVerified = false
      if (targetKey) {
        await verifyLiveNodeKey(c.origin, targetKey, timeoutMs)
        nodeKeyVerified = true
      }
      return {
        ...(c.name ? { name: c.name } : {}),
        origin: c.origin,
        source: c.source,
        ok: true,
        nodeKey: health.nodeKey ?? null,
        expectedNodeKey: c.expectedNodeKey ?? null,
        nodeKeyVerified,
        operator: health.operator ?? c.operator ?? null,
        capabilities: health.capabilities ?? [],
        latencyMs: Date.now() - started,
      }
    } catch (err) {
      return {
        ...(c.name ? { name: c.name } : {}),
        origin: c.origin,
        source: c.source,
        ok: false,
        nodeKeyVerified: false,
        expectedNodeKey: c.expectedNodeKey ?? null,
        latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  /**
   * Fetches the live signed `registry:xpscapes` release (`.scape` + `.proof.json`) and live scope evidence
   * from the canonical `OFFICIAL_SEED_NODES` (falling back from Ulysses to Odysseus), strictly verifies
   * everything against the pinned `ROOT_BOOTSTRAP` via `importSignedRegistryRelease`, and probes live Ed25519
   * liveness on the verified nodes. Returns a clean human-readable result even when offline or unverified.
   */
  async syncOfficialNetwork(now = new Date()): Promise<OfficialNetworkSyncResult> {
    let rootRef: RootRef
    try {
      const pinned = await this.loadPinnedRoot()
      rootRef = pinned.rootRef
    } catch (error) {
      const status = await this.status(now)
      return {
        ok: false,
        syncedFrom: null,
        message: error instanceof Error ? error.message : 'No built-in XP Scapes root is configured on this build.',
        attempts: [],
        status,
        probes: [],
      }
    }

    const attempts: { name: string; origin: string; outcome: string }[] = []
    let syncedFrom: string | null = null
    let syncedName: string | null = null

    for (const seed of this.officialSeedNodes) {
      let seedOrigin: string
      try {
        seedOrigin = normalizeVaultNodeOrigin(seed.origin)
      } catch (err) {
        attempts.push({
          name: seed.name,
          origin: seed.origin,
          outcome: err instanceof Error ? err.message : 'Invalid seed node origin.',
        })
        continue
      }

      try {
        const catalogRes = await fetchWithTimeout(`${seedOrigin}/api/v1/catalog`, undefined, this.syncTimeoutMs)
        if (!catalogRes.ok) {
          void catalogRes.body?.cancel().catch(() => {})
          attempts.push({
            name: seed.name,
            origin: seedOrigin,
            outcome: `Catalog unavailable (HTTP ${catalogRes.status})`,
          })
          continue
        }
        const catalog = await readBoundedJson(catalogRes, NODE_JSON_LIMIT)
        const pointer = findRegistryReleaseInCatalog(catalog, this.registryProject, this.registryBranch)
        if (!pointer) {
          attempts.push({
            name: seed.name,
            origin: seedOrigin,
            outcome: `No published ${this.registryProject} release listed yet`,
          })
          continue
        }

        const packageUrl = resolveSameOriginUrl(seedOrigin, pointer.packagePath)
        const proofUrl = resolveSameOriginUrl(seedOrigin, pointer.proofPath)
        const scopeParams = new URLSearchParams({
          rootProject: rootRef.project,
          rootBranch: rootRef.branch,
          chain: rootRef.chain,
          project: this.registryProject,
          branch: this.registryBranch,
        })
        const scopeUrl = `${seedOrigin}/api/v1/scope?${scopeParams.toString()}`

        const [pkgRes, proofRes, scopeRes] = await Promise.all([
          fetchWithTimeout(packageUrl, undefined, this.syncTimeoutMs),
          fetchWithTimeout(proofUrl, undefined, this.syncTimeoutMs),
          fetchWithTimeout(scopeUrl, undefined, this.syncTimeoutMs),
        ])

        if (!pkgRes.ok) {
          void pkgRes.body?.cancel().catch(() => {})
          void proofRes.body?.cancel().catch(() => {})
          void scopeRes.body?.cancel().catch(() => {})
          attempts.push({
            name: seed.name,
            origin: seedOrigin,
            outcome: `Package download failed (HTTP ${pkgRes.status})`,
          })
          continue
        }
        if (!proofRes.ok) {
          void pkgRes.body?.cancel().catch(() => {})
          void proofRes.body?.cancel().catch(() => {})
          void scopeRes.body?.cancel().catch(() => {})
          attempts.push({
            name: seed.name,
            origin: seedOrigin,
            outcome: `Proof download failed (HTTP ${proofRes.status})`,
          })
          continue
        }
        if (!scopeRes.ok) {
          void pkgRes.body?.cancel().catch(() => {})
          void proofRes.body?.cancel().catch(() => {})
          void scopeRes.body?.cancel().catch(() => {})
          attempts.push({
            name: seed.name,
            origin: seedOrigin,
            outcome: `Scope evidence unavailable (HTTP ${scopeRes.status})`,
          })
          continue
        }

        const [pkgBytes, proofRaw, scopeBytes] = await Promise.all([
          readBoundedBytes(pkgRes, MAX_PROOF),
          readBoundedJson(proofRes, NODE_JSON_LIMIT),
          readBoundedBytes(scopeRes, SCOPE_LIMITS.evidenceBytes),
        ])

        const proofObj = proofRaw as { bytes?: unknown; signatures?: unknown } | null
        if (
          !proofObj ||
          typeof proofObj !== 'object' ||
          Array.isArray(proofObj) ||
          typeof proofObj.bytes !== 'string' ||
          !Array.isArray(proofObj.signatures)
        ) {
          attempts.push({ name: seed.name, origin: seedOrigin, outcome: 'Malformed registry proof JSON' })
          continue
        }
        const evidence = EXACT_UTF8_DECODER.decode(scopeBytes)

        await this.importSignedRegistryRelease({
          packageBase64: encodeB64(pkgBytes),
          proof: {
            bytes: proofObj.bytes,
            signatures: proofObj.signatures as ReleaseSignature[],
          },
          evidence,
          now,
        })

        syncedFrom = seedOrigin
        syncedName = seed.name
        attempts.push({ name: seed.name, origin: seedOrigin, outcome: 'verified' })
        break
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        attempts.push({ name: seed.name, origin: seedOrigin, outcome: msg })
      }
    }

    const status = await this.status(now)
    const seedNameByOrigin = new Map<string, string>()
    for (const seed of this.officialSeedNodes) {
      try {
        seedNameByOrigin.set(normalizeVaultNodeOrigin(seed.origin), seed.name)
      } catch {
        seedNameByOrigin.set(seed.origin, seed.name)
      }
    }

    const probeTargets: Array<{
      readonly name?: string
      readonly origin: string
      readonly expectedNodeKey?: string
      readonly operator?: string
      readonly source: 'explicit' | 'personal' | 'registry' | 'official-seed'
    }> = []
    const seen = new Set<string>()

    for (const node of status.activeNodes) {
      if (node.source !== 'registry') continue
      if (seen.has(node.origin)) continue
      seen.add(node.origin)
      probeTargets.push({
        name: seedNameByOrigin.get(node.origin),
        origin: node.origin,
        expectedNodeKey: node.expectedNodeKey,
        operator: node.operator,
        source: 'registry',
      })
    }

    for (const seed of this.officialSeedNodes) {
      let origin = seed.origin
      try {
        origin = normalizeVaultNodeOrigin(seed.origin)
      } catch {
        // keep original
      }
      if (seen.has(origin)) continue
      seen.add(origin)
      probeTargets.push({
        name: seed.name,
        origin,
        expectedNodeKey: seed.nodeKey,
        source: 'official-seed',
      })
    }

    const probes = await Promise.all(probeTargets.map((target) => this.probeCandidate(target, this.syncTimeoutMs)))
    const onlineVerifiedCount = probes.filter((p) => p.ok && p.nodeKeyVerified).length

    let message: string
    if (syncedFrom) {
      message =
        onlineVerifiedCount > 0
          ? `Official Network verified via ${syncedName ?? syncedFrom} (${onlineVerifiedCount} of ${probes.length} nodes online).`
          : `Official Network verified via ${syncedName ?? syncedFrom}.`
    } else if (status.registryStatus === 'active') {
      message =
        onlineVerifiedCount > 0
          ? `Using your verified Official Network list (${onlineVerifiedCount} of ${probes.length} nodes online).`
          : 'Could not refresh the Official Network right now. Using your saved verified list.'
    } else {
      message =
        onlineVerifiedCount > 0
          ? `Reached ${onlineVerifiedCount} Official Network server(s), but no verified node directory was returned yet.`
          : 'Could not reach the Official Network right now. Check your connection and try again.'
    }

    return {
      ok: syncedFrom !== null,
      syncedFrom,
      message,
      attempts,
      status,
      probes,
    }
  }

  async probeNodes(extraNodeUrl?: string, now = new Date()) {
    const candidates = await this.buildCandidatePool(extraNodeUrl, now)
    const results = await Promise.all(candidates.map((c) => this.probeCandidate(c)))
    return { probedAt: new Date().toISOString(), results }
  }

  /**
   * Hedged Parallel K=3 runner with full-pool replacement:
   * launches candidate 0 immediately; after `hedgeDelayMs` (or immediately on fault) hedges up to `fanoutK`.
   */
  private runHedgedFirst<T>(
    candidates: readonly CandidateNode[],
    tryCandidate: (candidate: CandidateNode) => Promise<{ ok: true; value: T } | { ok: false; outcome: string }>,
    label: string,
  ): Promise<{ value: T; attempts: readonly { origin: string; outcome: string }[] }> {
    if (candidates.length === 0) {
      throw new VaultHttpError(400, `No candidate nodes configured for ${label}.`)
    }
    const attempts: { origin: string; outcome: string }[] = []
    return new Promise((resolve, reject) => {
      let settled = false
      let nextIndex = 0
      let inFlight = 0
      let hedgeTimer: ReturnType<typeof setTimeout> | null = null

      const checkExhausted = () => {
        if (!settled && inFlight === 0 && nextIndex >= candidates.length) {
          settled = true
          if (hedgeTimer) clearTimeout(hedgeTimer)
          reject(
            new VaultHttpError(
              502,
              `${label} failed across ${candidates.length} node(s): ${attempts.map((a) => `${a.origin} (${a.outcome})`).join('; ')}`,
            ),
          )
        }
      }

      const launchNext = () => {
        if (settled || nextIndex >= candidates.length) return
        const c = candidates[nextIndex]!
        nextIndex += 1
        inFlight += 1
        void tryCandidate(c).then((res) => {
          inFlight -= 1
          if (settled) return
          if (res.ok) {
            settled = true
            if (hedgeTimer) clearTimeout(hedgeTimer)
            attempts.push({ origin: c.origin, outcome: 'ok' })
            resolve({ value: res.value, attempts })
            return
          }
          attempts.push({ origin: c.origin, outcome: res.outcome })
          launchNext()
          checkExhausted()
        })
      }

      launchNext()
      if (this.fanoutK > 1 && candidates.length > 1) {
        hedgeTimer = setTimeout(() => {
          hedgeTimer = null
          if (settled) return
          while (inFlight < this.fanoutK && nextIndex < candidates.length) {
            launchNext()
          }
        }, this.hedgeDelayMs)
      }
    })
  }

  async browseCatalogFailover(extraNodeUrl?: string, now = new Date()) {
    const candidates = await this.buildCandidatePool(extraNodeUrl, now)
    const { value, attempts } = await this.runHedgedFirst(
      candidates,
      async (c) => {
        try {
          let nodeKeyVerified = false
          if (c.expectedNodeKey) {
            await verifyLiveNodeKey(c.origin, c.expectedNodeKey, this.timeoutMs)
            nodeKeyVerified = true
          }
          const res = await fetchWithTimeout(`${c.origin}/api/v1/catalog`, undefined, this.timeoutMs)
          if (!res.ok) {
            void res.body?.cancel().catch(() => {})
            return { ok: false, outcome: `HTTP ${res.status}` }
          }
          const catalog = await readBoundedJson(res, NODE_JSON_LIMIT)
          return { ok: true, value: { nodeOrigin: c.origin, nodeKeyVerified, catalog } }
        } catch (err) {
          return { ok: false, outcome: err instanceof Error ? err.message : String(err) }
        }
      },
      'Catalog lookup',
    )
    return { ...value, attempts }
  }

  /**
   * Layered Verifying Public CAS Resolver (Layer 1 local verified cache -> Layer 2 Hedged Parallel K=3).
   * Strictly refuses private `cipher1:` / `env1:` vault IDs before any network activity.
   */
  async resolvePublicExpression(id: string, extraNodeUrl?: string, now = new Date()) {
    if (id.startsWith('cipher1:') || id.startsWith('env1:')) {
      throw new VaultHttpError(400, 'Private vault IDs (cipher1:/env1:) must NEVER query public CAS lookups.')
    }
    if (!CLOSURE_ID.test(id)) throw new VaultHttpError(400, 'Expression ID must be closure2:<64 hex>.')
    const hex = id.slice('closure2:'.length)

    // Layer 1: local verified cache
    const cached = this.repo.readCachedExpression(hex)
    if (cached) {
      try {
        const ok = await verifyPackageMatchesClosure(cached.bytes, id, cached.meta.entry, cached.meta.manifest)
        if (ok) {
          return {
            id,
            source: 'local-cache' as const,
            nodeOrigin: null,
            nodeKeyVerified: true,
            entry: cached.meta.entry,
            manifest: cached.meta.manifest,
            bytes: cached.bytes.byteLength,
            attempts: [],
          }
        }
      } catch {
        // Corrupted cache falls through to remote failover
      }
    }

    const candidates = await this.buildCandidatePool(extraNodeUrl, now)
    const { value, attempts } = await this.runHedgedFirst(
      candidates,
      async (c) => {
        try {
          let nodeKeyVerified = false
          if (c.expectedNodeKey) {
            await verifyLiveNodeKey(c.origin, c.expectedNodeKey, this.timeoutMs)
            nodeKeyVerified = true
          }
          const exprRes = await fetchWithTimeout(
            `${c.origin}/api/v1/expressions/${encodeURIComponent(id)}?summary=1`,
            undefined,
            this.timeoutMs,
          )
          if (!exprRes.ok) {
            void exprRes.body?.cancel().catch(() => {})
            return { ok: false, outcome: `lookup HTTP ${exprRes.status}` }
          }
          const hint = (await readBoundedJson(exprRes, NODE_JSON_LIMIT)) as {
            sources?: readonly { repo?: unknown; manifest?: unknown; entry?: unknown }[]
          }
          const sources = Array.isArray(hint.sources) ? hint.sources : []
          if (sources.length === 0) {
            return { ok: false, outcome: 'missing-sources' }
          }
          for (const src of sources) {
            if (
              !src ||
              typeof src.repo !== 'string' ||
              !src.repo ||
              typeof src.entry !== 'string' ||
              !src.entry ||
              typeof src.manifest !== 'string' ||
              !/^sha256:[0-9a-f]{64}$/.test(src.manifest)
            ) {
              continue
            }
            const manifestHex = src.manifest.slice('sha256:'.length)
            const pkgRes = await fetchWithTimeout(
              `${c.origin}/api/v1/repos/${encodeURIComponent(src.repo)}/packages/${manifestHex}.scape`,
              undefined,
              this.timeoutMs,
            )
            if (!pkgRes.ok) {
              void pkgRes.body?.cancel().catch(() => {})
              continue
            }
            const pkgBytes = toArrayBufferView(await readBoundedBytes(pkgRes, MAX_BYTES))
            const ok = await verifyPackageMatchesClosure(pkgBytes, id, src.entry, src.manifest)
            if (!ok) continue
            this.repo.writeCachedExpression(hex, { id, entry: src.entry, manifest: src.manifest }, pkgBytes)
            return {
              ok: true,
              value: {
                id,
                source: 'remote-node' as const,
                nodeOrigin: c.origin,
                nodeKeyVerified,
                entry: src.entry,
                manifest: src.manifest,
                bytes: pkgBytes.byteLength,
              },
            }
          }
          return { ok: false, outcome: 'unverifiable-hint' }
        } catch (err) {
          return { ok: false, outcome: err instanceof Error ? err.message : String(err) }
        }
      },
      `Resolve ${id}`,
    )
    return { ...value, attempts }
  }

  /**
   * Queries up to `fanoutK` (default 3) distinct-operator nodes in parallel (replacing dead/imposter nodes
   * from the remaining pool) and checks for conflicting `stmt1:` release IDs at any sequence number.
   */
  async checkRepoEquivocation(
    repoName: string,
    options: { branch?: string; extraNodeUrl?: string; now?: Date } = {},
  ): Promise<{
    readonly repo: string
    readonly branch: string | null
    readonly targetQuorum: number
    readonly observedCount: number
    readonly result: EquivocationCheckResult
    readonly attempts: readonly { readonly origin: string; readonly outcome: string }[]
  }> {
    const cleanRepo = repoName.trim()
    if (!cleanRepo) throw new VaultHttpError(400, 'Provide repo name.')
    const candidates = await this.buildCandidatePool(options.extraNodeUrl, options.now)
    if (candidates.length === 0) {
      throw new VaultHttpError(400, 'No candidate nodes configured to check repository.')
    }
    const targetQuorum = Math.min(this.fanoutK, candidates.length)
    const observations: RepoReleaseObservation[] = []
    const attempts: { origin: string; outcome: string }[] = []

    const qs = options.branch ? `?branch=${encodeURIComponent(options.branch)}` : ''
    let nextIndex = 0

    const fetchOne = async (c: CandidateNode): Promise<void> => {
      try {
        let nodeKeyVerified = false
        if (c.expectedNodeKey) {
          await verifyLiveNodeKey(c.origin, c.expectedNodeKey, this.timeoutMs)
          nodeKeyVerified = true
        }
        const res = await fetchWithTimeout(
          `${c.origin}/api/v1/repos/${encodeURIComponent(cleanRepo)}/releases${qs}`,
          undefined,
          this.timeoutMs,
        )
        if (!res.ok) {
          void res.body?.cancel().catch(() => {})
          attempts.push({ origin: c.origin, outcome: `HTTP ${res.status}` })
          return
        }
        const body = (await readBoundedJson(res, NODE_JSON_LIMIT)) as {
          releases?: Array<{ id?: string; sequence?: number; previous?: string | null }>
        }
        const releases = (body.releases ?? [])
          .filter((r) => typeof r.id === 'string' && typeof r.sequence === 'number')
          .map((r) => ({ id: r.id!, sequence: r.sequence!, previous: r.previous ?? null }))
        observations.push({ origin: c.origin, nodeKeyVerified, releases })
        attempts.push({ origin: c.origin, outcome: `ok (${releases.length} releases)` })
      } catch (err) {
        attempts.push({ origin: c.origin, outcome: err instanceof Error ? err.message : String(err) })
      }
    }

    const worker = async (): Promise<void> => {
      while (observations.length < targetQuorum && nextIndex < candidates.length) {
        const idx = nextIndex
        nextIndex += 1
        await fetchOne(candidates[idx]!)
      }
    }
    await Promise.all(Array.from({ length: targetQuorum }, () => worker()))

    if (observations.length === 0) {
      throw new VaultHttpError(
        502,
        `Could not reach any node for ${cleanRepo}: ${attempts.map((a) => `${a.origin} (${a.outcome})`).join('; ')}`,
      )
    }

    return {
      repo: cleanRepo,
      branch: options.branch ?? null,
      targetQuorum,
      observedCount: observations.length,
      result: detectRepoEquivocation(observations),
      attempts,
    }
  }
}
