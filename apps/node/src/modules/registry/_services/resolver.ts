import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { borrow } from '@xpscapes/scape-core/reuse'
import { ensureDir, safeJoin, writeBytesAtomic, writeJsonAtomic } from '../../../lib/atomic-fs.ts'
import { parseClosureId } from '../../expressions/_repo/expressions-repo.ts'
import { verifyNodeChallengeResponse, type NodeChallengeResponse } from '../../operator/_domain/node-identity.ts'
import type { NodeRegistryEntry } from '../_domain/registry.ts'

export type ResolverCandidateNode = {
  readonly origin: string
  /** When present (from a signed Node Registry), client verifies live Ed25519 challenge possession before trusting this host. */
  readonly expectedNodeKey?: string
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
 * Layered Verifying Public CAS Resolver (Wave 3B-2):
 * 1. Layer 1: Local verified cache (re-checks manifest & closure ID before returning).
 * 2. Layer 2: Ordered personal nodes + signed Node Registry mirrors (challenges `nodeKey` when pinned,
 *    treats every remote expression listing as an untrusted hint, downloads `.scape`, verifies exact
 *    SHA-256 manifest digest and recomputes `closure1:`/`closure2:` locally, failing over cleanly on fault).
 * Hard privacy invariant: private `cipher1:` / `env1:` vault IDs are ALWAYS rejected before any network call.
 */
export class LayeredCasResolver {
  private readonly cacheDir: string
  private readonly timeoutMs: number

  constructor(options: { cacheDir: string; timeoutMs?: number }) {
    this.cacheDir = options.cacheDir
    this.timeoutMs = options.timeoutMs ?? 8000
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

  async resolvePublicExpression(
    id: string,
    candidates: readonly ResolverCandidateNode[],
  ): Promise<ResolvedExpressionResult> {
    if (id.startsWith('cipher1:') || id.startsWith('env1:')) {
      throw new Error('Private vault IDs (cipher1:/env1:) must NEVER query public CAS lookups.')
    }
    parseClosureId(id) // Validates closure1: or closure2:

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

    // Layer 2: Ordered candidate nodes & registry mirrors with failover
    const attempts: { origin: string; outcome: string }[] = []
    for (const candidate of candidates) {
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
          attempts.push({ origin, outcome: `lookup HTTP ${exprRes.status}` })
          continue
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

        let resolvedHere: ResolvedExpressionResult | null = null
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

          writeBytesAtomic(pkgPath, pkgBytes)
          writeJsonAtomic(metaPath, { id, entry: src.entry, manifest: src.manifest } satisfies CacheMeta)
          attempts.push({ origin, outcome: 'verified' })
          resolvedHere = {
            id,
            source: 'remote-node',
            nodeOrigin: origin,
            nodeKeyVerified,
            entry: src.entry,
            manifest: src.manifest,
            packageBytes: pkgBytes,
            attempts,
          }
          break
        }
        if (resolvedHere) return resolvedHere
        attempts.push({ origin, outcome: 'unverifiable-hint' })
      } catch (err) {
        attempts.push({ origin, outcome: err instanceof Error ? err.message : String(err) })
      }
    }

    throw new Error(
      `Could not resolve and verify ${id} from ${candidates.length} candidate node(s): ${attempts.map((a) => `${a.origin} (${a.outcome})`).join('; ')}`,
    )
  }
}

export function candidatesFromRegistry(entries: readonly NodeRegistryEntry[]): ResolverCandidateNode[] {
  return entries.map((e) => ({ origin: e.originHint, expectedNodeKey: e.nodeKey }))
}
