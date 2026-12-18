import { randomBytes } from 'node:crypto'
import { verifyLog, type LogState } from '@xpscapes/protocol/keylog'
import { policyId } from '@xpscapes/protocol/policy'
import type { OwnerPolicy, ReleaseSignature } from '@xpscapes/protocol/release'
import { closureVersion } from '@xpscapes/scape-core/closure'
import { borrow } from '@xpscapes/scape-core/reuse'
import { normalizeVaultNodeOrigin } from '../../../lib/node-url.ts'
import { VaultHttpError } from '../../../lib/security.ts'
import { decodeWireLog, type WireLogEntry } from '../../identity/_domain/identity.ts'
import {
  detectRepoEquivocation,
  orderDistinctOperatorCandidates,
  parseAndCheckNodeRegistry,
  verifyNodeChallengeResponse,
  verifySignedNodeRegistryRelease,
  type CandidateNode,
  type EquivocationCheckResult,
  type NodeChallengeResponse,
  type RepoReleaseObservation,
} from '../_domain/registry.ts'
import type { NodesRepo, StoredSignedRegistry } from '../_repo/nodes-repo.ts'

export const FAILOVER_POLICY = {
  fanoutK: 3,
  hedgeDelayMs: 300,
  timeoutMs: 1500,
} as const

function toArrayBufferView(buf: Uint8Array): Uint8Array<ArrayBuffer> {
  const ab = new ArrayBuffer(buf.byteLength)
  const out = new Uint8Array(ab)
  out.set(buf)
  return out
}

function decodeBase64(raw: string, maxBytes: number): Uint8Array<ArrayBuffer> {
  if (!raw || raw.length > Math.ceil((maxBytes * 4) / 3) + 8) {
    throw new VaultHttpError(400, 'Invalid or oversized base64 payload.')
  }
  const buf = Buffer.from(raw, 'base64')
  if (buf.byteLength > maxBytes) throw new VaultHttpError(400, 'Payload exceeds size cap.')
  return toArrayBufferView(buf)
}

async function fetchWithTimeout(url: string, init: RequestInit | undefined, timeoutMs: number): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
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
  if (!res.ok) throw new Error(`Node challenge failed (${res.status})`)
  const body = (await res.json()) as NodeChallengeResponse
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
  const ver = closureVersion(expectedId)
  if (ver !== 1 && ver !== 2) throw new VaultHttpError(400, `Invalid closure ID: ${expectedId}`)
  const part = (await borrow(packageBytes, entry, { pin: manifest })) as Awaited<ReturnType<typeof borrow>> & {
    readonly ids?: { readonly 1?: string; readonly 2?: string }
  }
  return (part.ids?.[ver] ?? part.id) === expectedId
}

/**
 * Local Vault Node Pool, Signed Node Registry Manager, and Hedged Parallel K=3 Failover Service.
 * - Never accepts unsigned JSON node registries over the network; verifies the enclosing `.scape`
 *   release via `verifyRelease` + `unpack` + monotonic sequence checkpoint.
 * - Enforces strict registry expiry (halts with 409 rather than silently reusing a frozen list).
 * - Uses randomized distinct-operator Hedged Parallel K=3 (300ms hedge, 1500ms timeout) for failover
 *   and parallel K=3 release-index quorum checks for equivocation detection.
 */
export class NodesService {
  private readonly repo: NodesRepo
  private readonly fanoutK: number
  private readonly hedgeDelayMs: number
  private readonly timeoutMs: number

  constructor(options: { repo: NodesRepo; fanoutK?: number; hedgeDelayMs?: number; timeoutMs?: number }) {
    this.repo = options.repo
    this.fanoutK = Math.max(1, options.fanoutK ?? FAILOVER_POLICY.fanoutK)
    this.hedgeDelayMs = Math.max(0, options.hedgeDelayMs ?? FAILOVER_POLICY.hedgeDelayMs)
    this.timeoutMs = Math.max(100, options.timeoutMs ?? FAILOVER_POLICY.timeoutMs)
  }

  status(now = new Date()) {
    const state = this.repo.readState()
    let registryStatus: 'none' | 'active' | 'expired' = 'none'
    let registryReason: string | null = null
    let activeRegistryNodes: readonly CandidateNode[] = []

    if (state.signedRegistry) {
      const check = parseAndCheckNodeRegistry(state.signedRegistry.registry, now)
      registryStatus = check.status
      if (check.status === 'active') {
        activeRegistryNodes = check.activeNodes.map((n) => ({
          origin: n.originHint,
          expectedNodeKey: n.nodeKey,
          operator: n.operator,
          source: 'registry' as const,
        }))
      } else {
        registryReason = check.reason
      }
    }

    return {
      personalNodes: state.personalNodes,
      registryStatus,
      registryReason,
      signedRegistry: state.signedRegistry,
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

  setPersonalNodes(urls: readonly string[]) {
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
      updatedAt: new Date().toISOString(),
    })
    return this.status()
  }

  /**
   * Cryptographically verifies and pins a signed Node Registry `.scape` release (`statements/nodes.json`).
   * Enforces policy ID binding, owner key-log verification from inception, monotonic sequence against
   * any previously pinned registry, and rejects already-expired registries.
   */
  async importSignedRegistryRelease(input: {
    readonly packageBase64: string
    readonly proof: { readonly bytes: string; readonly signatures: readonly ReleaseSignature[] }
    readonly trust: { readonly policy: OwnerPolicy; readonly logs: readonly (readonly WireLogEntry[])[] }
    readonly now?: Date
  }) {
    const state = this.repo.readState()
    const policy = input.trust?.policy
    if (!policy || !Array.isArray(policy.owners) || !policy.id) {
      throw new VaultHttpError(400, 'Missing registry trust.policy.')
    }
    const expectedPolicyId = await policyId({
      owners: policy.owners,
      threshold: policy.threshold,
      ...(policy.version !== undefined ? { version: policy.version } : {}),
      ...(policy.requiredSuites !== undefined ? { requiredSuites: policy.requiredSuites } : {}),
    })
    if (policy.id !== expectedPolicyId) {
      throw new VaultHttpError(400, `Registry trust.policy.id mismatch: expected ${expectedPolicyId}.`)
    }
    if (state.signedRegistry && state.signedRegistry.policyId !== policy.id) {
      throw new VaultHttpError(
        409,
        `Registry policy mismatch: pinned ${state.signedRegistry.policyId}, refusing ${policy.id}.`,
      )
    }

    const logs = new Map<string, LogState>()
    for (const wireLog of input.trust.logs ?? []) {
      const checked = await verifyLog(decodeWireLog(wireLog))
      if (checked.status !== 'valid') {
        throw new VaultHttpError(403, `Registry owner key log invalid: ${checked.reason}`)
      }
      logs.set(checked.state.person, checked.state)
    }

    const packageBytes = decodeBase64(input.packageBase64, 4 * 1024 * 1024)
    const releaseRecordBytes = decodeBase64(input.proof.bytes, 256 * 1024)
    const checkpoint = state.signedRegistry
      ? { id: state.signedRegistry.releaseId, sequence: state.signedRegistry.releaseSequence }
      : undefined

    const verified = await verifySignedNodeRegistryRelease({
      packageBytes,
      releaseRecordBytes,
      signatures: input.proof.signatures,
      policy,
      logs,
      checkpoint,
      now: input.now ?? new Date(),
    })

    if (verified.status === 'expired') {
      throw new VaultHttpError(400, verified.reason)
    }

    const stored: StoredSignedRegistry = {
      releaseId: verified.releaseId,
      releaseSequence: verified.releaseSequence,
      manifest: verified.manifest,
      policyId: policy.id,
      registry: verified.registry,
      importedAt: (input.now ?? new Date()).toISOString(),
    }
    this.repo.saveState({
      ...state,
      signedRegistry: stored,
      updatedAt: (input.now ?? new Date()).toISOString(),
    })
    return this.status(input.now)
  }

  buildCandidatePool(extraNodeUrl?: string, now = new Date()): CandidateNode[] {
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
    if (state.signedRegistry) {
      const check = parseAndCheckNodeRegistry(state.signedRegistry.registry, now)
      if (check.status === 'expired') {
        if (explicitAndPersonal.length === 0) {
          throw new VaultHttpError(409, check.reason)
        }
      } else {
        for (const n of check.activeNodes) {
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
      }
    }

    return [...explicitAndPersonal, ...orderDistinctOperatorCandidates(registryCandidates)]
  }

  async probeNodes(extraNodeUrl?: string) {
    const candidates = this.buildCandidatePool(extraNodeUrl)
    const results = await Promise.all(
      candidates.map(async (c) => {
        const started = Date.now()
        try {
          const healthRes = await fetchWithTimeout(`${c.origin}/api/v1/health`, undefined, this.timeoutMs)
          if (!healthRes.ok) {
            return {
              origin: c.origin,
              source: c.source,
              ok: false,
              nodeKeyVerified: false,
              latencyMs: Date.now() - started,
              error: `HTTP ${healthRes.status}`,
            }
          }
          const health = (await healthRes.json()) as {
            nodeKey?: string
            operator?: string | null
            capabilities?: string[]
          }
          const targetKey = c.expectedNodeKey ?? health.nodeKey
          let nodeKeyVerified = false
          if (targetKey) {
            await verifyLiveNodeKey(c.origin, targetKey, this.timeoutMs)
            nodeKeyVerified = true
          }
          return {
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
            origin: c.origin,
            source: c.source,
            ok: false,
            nodeKeyVerified: false,
            expectedNodeKey: c.expectedNodeKey ?? null,
            latencyMs: Date.now() - started,
            error: err instanceof Error ? err.message : String(err),
          }
        }
      }),
    )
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

  async browseCatalogFailover(extraNodeUrl?: string) {
    const candidates = this.buildCandidatePool(extraNodeUrl)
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
          if (!res.ok) return { ok: false, outcome: `HTTP ${res.status}` }
          const catalog = (await res.json()) as unknown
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
  async resolvePublicExpression(id: string, extraNodeUrl?: string) {
    if (id.startsWith('cipher1:') || id.startsWith('env1:')) {
      throw new VaultHttpError(400, 'Private vault IDs (cipher1:/env1:) must NEVER query public CAS lookups.')
    }
    const ver = closureVersion(id)
    if (ver !== 1 && ver !== 2) {
      throw new VaultHttpError(400, 'Expression ID must be closure1:<64 hex> or closure2:<64 hex>.')
    }
    const prefix = ver === 2 ? 'closure2' : 'closure1'
    const hex = id.slice(prefix.length + 1)

    // Layer 1: local verified cache
    const cached = this.repo.readCachedExpression(prefix, hex)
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

    const candidates = this.buildCandidatePool(extraNodeUrl)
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
          if (!exprRes.ok) return { ok: false, outcome: `lookup HTTP ${exprRes.status}` }
          const hint = (await exprRes.json()) as {
            entry?: string
            repo?: string
            manifest?: string
            sources?: readonly { repo: string; manifest: string; entry: string }[]
          }
          const sources =
            Array.isArray(hint.sources) && hint.sources.length > 0
              ? hint.sources
              : hint.repo && hint.manifest && hint.entry
                ? [{ repo: hint.repo, manifest: hint.manifest, entry: hint.entry }]
                : []
          for (const src of sources) {
            if (!/^sha256:[0-9a-f]{64}$/.test(src.manifest)) continue
            const manifestHex = src.manifest.slice('sha256:'.length)
            const pkgRes = await fetchWithTimeout(
              `${c.origin}/api/v1/repos/${encodeURIComponent(src.repo)}/packages/${manifestHex}.scape`,
              undefined,
              this.timeoutMs,
            )
            if (!pkgRes.ok) continue
            const pkgBytes = toArrayBufferView(new Uint8Array(await pkgRes.arrayBuffer()))
            const ok = await verifyPackageMatchesClosure(pkgBytes, id, src.entry, src.manifest)
            if (!ok) continue
            this.repo.writeCachedExpression(prefix, hex, { id, entry: src.entry, manifest: src.manifest }, pkgBytes)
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
    options: { branch?: string; extraNodeUrl?: string } = {},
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
    const candidates = this.buildCandidatePool(options.extraNodeUrl)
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
          attempts.push({ origin: c.origin, outcome: `HTTP ${res.status}` })
          return
        }
        const body = (await res.json()) as {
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

    // Parallel worker pool filling up to `targetQuorum` successful observations with full-pool replacement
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
