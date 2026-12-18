import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { borrow } from '@xpscapes/scape-core/reuse'
import { ensureDir, safeJoin, writeBytesAtomic, writeJsonAtomic } from '../../../lib/atomic-fs.ts'
import { parseClosureId } from '../../expressions/_repo/expressions-repo.ts'
import { verifyNodeChallengeResponse, type NodeChallengeResponse } from '../../operator/_domain/node-identity.ts'
import type { NodeRegistryEntry } from '../_domain/registry.ts'

export type ResolverCandidateNode = {
  readonly origin: string
  /** When present (from a verified signed Node Registry), verifies live Ed25519 challenge possession. */
  readonly expectedNodeKey?: string
  /** Optional operator person ID for distinct-operator randomized failover ordering. */
  readonly operator?: string
}

export type ResolvedExpressionResult = {
  readonly id: string
  readonly source: 'local-cache' | 'remote-node'
  readonly nodeOrigin?: string
  readonly nodeKeyVerified: boolean
  readonly entry: string
  readonly manifest: string
  readonly packageBytes: Uint8Array<ArrayBuffer>
  readonly attempts: readonly { readonly origin: string; readonly outcome: string }[]
}

type CacheMeta = {
  readonly id: string
  readonly entry: string
  readonly manifest: string
}

function toArrayBufferView(buf: Uint8Array): Uint8Array<ArrayBuffer> {
  const ab = new ArrayBuffer(buf.byteLength)
  const out = new Uint8Array(ab)
  out.set(buf)
  return out
}

function secureShuffle<T>(items: T[]): T[] {
  const arr = [...items]
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = randomBytes(4).readUInt32BE(0) % (i + 1)
    const tmp = arr[i]!
    arr[i] = arr[j]!
    arr[j] = tmp
  }
  return arr
}

/**
 * Selects candidates in randomized distinct-operator waves (so hedged K=3 queries spread across
 * independent operators rather than always hitting the same fixed prefix or same operator).
 */
export function orderDistinctOperatorCandidates(candidates: readonly ResolverCandidateNode[]): ResolverCandidateNode[] {
  const buckets = new Map<string, ResolverCandidateNode[]>()
  for (const c of candidates) {
    const key = c.operator ?? c.origin
    const list = buckets.get(key)
    if (list) list.push(c)
    else buckets.set(key, [c])
  }
  const shuffledBuckets = secureShuffle([...buckets.values()].map((list) => secureShuffle(list)))
  const ordered: ResolverCandidateNode[] = []
  let added = true
  while (added) {
    added = false
    for (const bucket of shuffledBuckets) {
      const next = bucket.shift()
      if (next) {
        ordered.push(next)
        added = true
      }
    }
  }
  return ordered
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
  if (!res.ok) {
    throw new Error(`Node challenge failed (${res.status})`)
  }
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
  const parsed = parseClosureId(expectedId)
  const part = (await borrow(packageBytes, entry, { pin: manifest })) as Awaited<ReturnType<typeof borrow>> & {
    readonly ids?: { readonly 1?: string; readonly 2?: string }
  }
  const computed = part.ids?.[parsed.version] ?? part.id
  return computed === expectedId
}

/**
 * Layered Verifying Public CAS Resolver (Wave 3B-2 — Hedged Parallel K=3):
 * 1. Layer 1: Local verified cache (re-checks manifest & closure ID before returning).
 * 2. Layer 2: Hedged Parallel K=3 (default `fanoutK=3`, `hedgeDelayMs=300`, `timeoutMs=1500`) with
 *    full-candidate-pool replacement. Verifies live Ed25519 `nodeKey` challenge when pinned, treats
 *    expression listings as untrusted hints, downloads `.scape`, and recomputes exact SHA-256 manifest
 *    and `closure1:`/`closure2:` locally.
 * Hard privacy invariant: private `cipher1:` / `env1:` vault IDs are ALWAYS rejected before any network call.
 */
export class LayeredCasResolver {
  private readonly cacheDir: string
  private readonly timeoutMs: number
  private readonly fanoutK: number
  private readonly hedgeDelayMs: number
  private readonly randomizeOrder: boolean

  constructor(options: {
    cacheDir: string
    timeoutMs?: number
    fanoutK?: number
    hedgeDelayMs?: number
    randomizeOrder?: boolean
  }) {
    this.cacheDir = options.cacheDir
    this.timeoutMs = options.timeoutMs ?? 1500
    this.fanoutK = Math.max(1, options.fanoutK ?? 3)
    this.hedgeDelayMs = Math.max(0, options.hedgeDelayMs ?? 300)
    this.randomizeOrder = options.randomizeOrder ?? false
    ensureDir(this.cacheDir)
  }

  private cachePaths(id: string): { metaPath: string; pkgPath: string } {
    const parsed = parseClosureId(id)
    const dir = safeJoin(this.cacheDir, parsed.prefix)
    ensureDir(dir)
    return {
      metaPath: safeJoin(dir, `${parsed.hex}.meta.json`),
      pkgPath: safeJoin(dir, `${parsed.hex}.scape`),
    }
  }

  private async trySingleCandidate(
    id: string,
    candidate: ResolverCandidateNode,
  ): Promise<
    | {
        readonly ok: true
        readonly nodeOrigin: string
        readonly nodeKeyVerified: boolean
        readonly entry: string
        readonly manifest: string
        readonly packageBytes: Uint8Array<ArrayBuffer>
      }
    | { readonly ok: false; readonly origin: string; readonly outcome: string }
  > {
    const origin = candidate.origin.replace(/\/+$/, '')
    try {
      let nodeKeyVerified = false
      if (candidate.expectedNodeKey) {
        await verifyLiveNodeKey(origin, candidate.expectedNodeKey, this.timeoutMs)
        nodeKeyVerified = true
      }

      const exprRes = await fetchWithTimeout(
        `${origin}/api/v1/expressions/${encodeURIComponent(id)}?summary=1`,
        undefined,
        this.timeoutMs,
      )
      if (!exprRes.ok) {
        return { ok: false, origin, outcome: `lookup HTTP ${exprRes.status}` }
      }
      const hint = (await exprRes.json()) as {
        entry?: string
        repo?: string
        manifest?: string
        sources?: readonly { repo: string; manifest: string; entry: string }[]
      }
      const hintSources =
        Array.isArray(hint.sources) && hint.sources.length > 0
          ? hint.sources
          : hint.repo && hint.manifest && hint.entry
            ? [{ repo: hint.repo, manifest: hint.manifest, entry: hint.entry }]
            : []

      for (const src of hintSources) {
        if (!/^sha256:[0-9a-f]{64}$/.test(src.manifest)) continue
        const manifestHex = src.manifest.slice('sha256:'.length)
        const pkgRes = await fetchWithTimeout(
          `${origin}/api/v1/repos/${encodeURIComponent(src.repo)}/packages/${manifestHex}.scape`,
          undefined,
          this.timeoutMs,
        )
        if (!pkgRes.ok) continue
        const pkgBytes = toArrayBufferView(new Uint8Array(await pkgRes.arrayBuffer()))
        const verified = await verifyPackageMatchesClosure(pkgBytes, id, src.entry, src.manifest)
        if (!verified) continue
        return {
          ok: true,
          nodeOrigin: origin,
          nodeKeyVerified,
          entry: src.entry,
          manifest: src.manifest,
          packageBytes: pkgBytes,
        }
      }
      return { ok: false, origin, outcome: 'unverifiable-hint' }
    } catch (err) {
      return { ok: false, origin, outcome: err instanceof Error ? err.message : String(err) }
    }
  }

  async resolvePublicExpression(
    id: string,
    candidates: readonly ResolverCandidateNode[],
  ): Promise<ResolvedExpressionResult> {
    if (id.startsWith('cipher1:') || id.startsWith('env1:')) {
      throw new Error('Private vault IDs (cipher1:/env1:) must NEVER query public CAS lookups.')
    }
    parseClosureId(id)

    // Layer 1: Local verified cache
    const { metaPath, pkgPath } = this.cachePaths(id)
    if (existsSync(metaPath) && existsSync(pkgPath)) {
      try {
        const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as CacheMeta
        const cachedBytes = toArrayBufferView(readFileSync(pkgPath))
        const ok = await verifyPackageMatchesClosure(cachedBytes, id, meta.entry, meta.manifest)
        if (ok) {
          return {
            id,
            source: 'local-cache',
            nodeKeyVerified: true,
            entry: meta.entry,
            manifest: meta.manifest,
            packageBytes: cachedBytes,
            attempts: [],
          }
        }
      } catch {
        // Corrupted local cache falls through to remote replicas
      }
    }

    const queue = this.randomizeOrder ? orderDistinctOperatorCandidates(candidates) : [...candidates]
    if (queue.length === 0) {
      throw new Error(`Could not resolve and verify ${id}: no candidate nodes available.`)
    }

    // Layer 2: Hedged Parallel K=3 with full-pool replacement (t=0 launches primary; after hedgeDelayMs or early fault, hedges up to K).
    const attempts: { origin: string; outcome: string }[] = []
    return new Promise<ResolvedExpressionResult>((resolve, reject) => {
      let settled = false
      let nextIndex = 0
      let inFlight = 0
      let hedgeTimer: ReturnType<typeof setTimeout> | null = null

      const finishWin = (hit: {
        nodeOrigin: string
        nodeKeyVerified: boolean
        entry: string
        manifest: string
        packageBytes: Uint8Array<ArrayBuffer>
      }) => {
        if (settled) return
        settled = true
        if (hedgeTimer) clearTimeout(hedgeTimer)
        writeBytesAtomic(pkgPath, hit.packageBytes)
        writeJsonAtomic(metaPath, { id, entry: hit.entry, manifest: hit.manifest } satisfies CacheMeta)
        attempts.push({ origin: hit.nodeOrigin, outcome: 'verified' })
        resolve({
          id,
          source: 'remote-node',
          nodeOrigin: hit.nodeOrigin,
          nodeKeyVerified: hit.nodeKeyVerified,
          entry: hit.entry,
          manifest: hit.manifest,
          packageBytes: hit.packageBytes,
          attempts,
        })
      }

      const checkExhausted = () => {
        if (!settled && inFlight === 0 && nextIndex >= queue.length) {
          settled = true
          if (hedgeTimer) clearTimeout(hedgeTimer)
          reject(
            new Error(
              `Could not resolve and verify ${id} from ${candidates.length} candidate node(s): ${attempts.map((a) => `${a.origin} (${a.outcome})`).join('; ')}`,
            ),
          )
        }
      }

      const launchNext = () => {
        if (settled || nextIndex >= queue.length) return
        const candidate = queue[nextIndex]!
        nextIndex += 1
        inFlight += 1
        void this.trySingleCandidate(id, candidate).then((res) => {
          inFlight -= 1
          if (settled) return
          if (res.ok) {
            finishWin(res)
            return
          }
          attempts.push({ origin: res.origin, outcome: res.outcome })
          // Immediate replacement from remaining pool on fault (and fill up to K if hedge already fired or primary died fast)
          launchNext()
          checkExhausted()
        })
      }

      // Launch primary immediately
      launchNext()

      // Launch hedged backups up to fanoutK after hedgeDelayMs
      if (this.fanoutK > 1 && queue.length > 1) {
        hedgeTimer = setTimeout(() => {
          hedgeTimer = null
          if (settled) return
          while (inFlight < this.fanoutK && nextIndex < queue.length) {
            launchNext()
          }
        }, this.hedgeDelayMs)
      }
    })
  }
}

export function candidatesFromRegistry(entries: readonly NodeRegistryEntry[]): ResolverCandidateNode[] {
  return entries.map((e) => ({ origin: e.originHint, expectedNodeKey: e.nodeKey, operator: e.operator }))
}
