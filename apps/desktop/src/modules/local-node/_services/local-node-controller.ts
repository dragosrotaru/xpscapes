import { spawn, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { startNode, type RunningNode } from '@xpscapes/node/src/app.ts'
import { nodeOrigin } from '@xpscapes/protocol/node/address'
import { matchesSelection, parseCatalog, type CatalogSelection } from '@xpscapes/protocol/node/catalog'
import { unpack } from '@xpscapes/scape-core/package'
import { openRelease } from '@xpscapes/scape-core/proof'
import { header } from '@xpscapes/scape-core/scape/header'
import type { DesktopConfigStore } from '../../../lib/config-store.ts'
import { ensurePrivateDir } from '../../../lib/config-store.ts'
import { DesktopHttpError } from '../../../lib/security.ts'
import type { ActiveNodeTarget } from '../_domain/node-mode.ts'

export type LocalNodeEngine = 'typescript' | 'rust'

export type LocalNodeCounts = {
  readonly identities: number
  readonly repos: number
  readonly releases: number
  readonly expressions: number
  readonly vaultObjects: number
  readonly venues: number
}

export type LocalNodeStatus = {
  readonly running: boolean
  readonly engine: LocalNodeEngine | null
  readonly url: string | null
  readonly origin: string | null
  readonly port: number | null
  readonly configuredPort: number
  readonly dataDir: string
  readonly nodeKey: string | null
  readonly uptimeSeconds: number | null
  readonly counts: LocalNodeCounts
}

export type ExploreLatestRelease = {
  readonly id: string | null
  readonly manifest: string | null
  readonly sequence: number | null
  readonly title: string | null
  readonly publishedAt: string | null
  readonly project: string | null
  readonly branch: string | null
  readonly packageUrl: string | null
  readonly proofUrl: string | null
  readonly previewUrl: string | null
  readonly trustUrl: string | null
}

export type ExploreRepoView = {
  readonly name: string
  readonly slug: string
  readonly title: string
  readonly project: string
  readonly releaseBranch: string
  readonly owner: string | null
  readonly latest: ExploreLatestRelease | null
}

export type ExploreVenueItemView = {
  readonly title: string
  readonly topic: string | null
  readonly note: string | null
  readonly release: string | null
  readonly project: string | null
  readonly branch: string | null
  readonly manifest: string | null
  readonly author: string | null
  readonly slug: string | null
  readonly playable: boolean
}

export type HydratedVenue = {
  readonly id: string | null
  readonly venue: string | null
  readonly title: string
  readonly description: string
  readonly status: string
  readonly historyCount: number
  readonly items: readonly ExploreVenueItemView[]
}

export type ExploreSnapshot = {
  readonly reachable: boolean
  readonly mode: ActiveNodeTarget['mode']
  readonly label: string
  readonly activeNodeUrl: string | null
  readonly repos: readonly ExploreRepoView[]
  readonly venues: readonly HydratedVenue[]
  readonly fetchedAt: string
  readonly note?: string
}

export type OpenExploreScapeInput = {
  readonly nodeUrl?: unknown
  readonly slug?: unknown
  readonly releaseId?: unknown
  readonly manifest?: unknown
  readonly inspectOnly?: unknown
}

export type OpenedExploreScape = {
  readonly verified: boolean
  readonly trustSource: 'node-preview' | 'refused'
  readonly error?: string
  readonly title: string
  readonly slug: string
  readonly project: string | null
  readonly branch: string | null
  readonly manifest: string | null
  readonly releaseId: string | null
  readonly sequence: number | null
  readonly fileCount: number
  readonly packageBytes: number
  readonly scenes: readonly string[]
  readonly capabilities: readonly string[]
  readonly packageBase64?: string
  readonly proofJson?: string
  readonly trustJson?: string
}

type RunningRustNode = {
  readonly proc: ChildProcess
  readonly url: string
  readonly origin: string
  readonly port: number
  readonly dataDir: string
  nodeKey: string | null
}

type ResolvedCatalogRelease = {
  readonly slug: string
  readonly title: string
  readonly project: string | null
  readonly branch: string | null
  readonly releaseId: string | null
  readonly manifest: string | null
  readonly sequence: number | null
  readonly packageUrl: string
  readonly proofUrl: string | null
  readonly trustUrl: string | null
}

const EMPTY_COUNTS: LocalNodeCounts = {
  identities: 0,
  repos: 0,
  releases: 0,
  expressions: 0,
  vaultObjects: 0,
  venues: 0,
}

const MAX_REMOTE_JSON_BYTES = 2 * 1024 * 1024
const MAX_REMOTE_SCAPE_BYTES = 64 * 1024 * 1024
const MAX_HYDRATED_VENUES = 12
const RUST_NODE_START_TIMEOUT_MS = 6_000
const RUST_NODE_STOP_GRACE_MS = 3_000
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

function stripGitSuffix(name: string): string {
  return name.endsWith('.git') ? name.slice(0, -4) : name
}

function strOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function numOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function resolveSameOriginEndpoint(origin: string, raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const trimmed = raw.trim()
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || /[\0\r\n\\]/.test(trimmed)) return null
    try {
      const parsed = new URL(trimmed, origin)
      if (parsed.origin !== origin) return null
      return parsed.href
    } catch {
      return null
    }
  }
  try {
    const parsed = new URL(trimmed)
    if (parsed.origin !== origin || parsed.username || parsed.password) return null
    return parsed.href
  } catch {
    return null
  }
}

async function readBoundedBytes(res: Response, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const rawLength = res.headers.get('content-length')
  if (rawLength !== null) {
    const declared = Number(rawLength)
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await res.body?.cancel()
      } catch {
        // Ignore cancel errors
      }
      return null
    }
  }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer())
    return buf.byteLength <= maxBytes ? buf : null
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(new ArrayBuffer(total))
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

async function fetchBytesWithTimeout(
  url: string,
  maxBytes: number,
  timeoutMs: number,
  accept = '*/*',
): Promise<{ ok: true; bytes: Uint8Array<ArrayBuffer> } | { ok: false; error: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: accept },
      redirect: 'error',
      signal: controller.signal,
    })
    if (!res.ok) {
      try {
        await res.body?.cancel()
      } catch {
        // Ignore cancel errors
      }
      return { ok: false, error: `Upstream returned HTTP ${res.status}.` }
    }
    const bytes = await readBoundedBytes(res, maxBytes)
    if (!bytes) {
      return { ok: false, error: `Artifact exceeded maximum size (${maxBytes} bytes).` }
    }
    return { ok: true, bytes }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Network fetch failed.' }
  } finally {
    clearTimeout(timer)
  }
}

async function fetchJsonWithTimeout(url: string, timeoutMs: number): Promise<Record<string, unknown> | null> {
  const res = await fetchBytesWithTimeout(url, MAX_REMOTE_JSON_BYTES, timeoutMs, 'application/json')
  if (!res.ok) return null
  try {
    const data = JSON.parse(UTF8_DECODER.decode(res.bytes)) as unknown
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null
    return data as Record<string, unknown>
  } catch {
    return null
  }
}

function readCount(obj: Record<string, unknown> | null, key: keyof LocalNodeCounts): number {
  const val = obj?.[key]
  return typeof val === 'number' && Number.isFinite(val) ? val : 0
}

function normalizeExploreRepo(
  rawRepo: Record<string, unknown>,
  flatReleases: readonly Record<string, unknown>[],
  origin: string,
): ExploreRepoView | null {
  const rawName = strOrNull(rawRepo.name) ?? strOrNull(rawRepo.slug)
  if (!rawName) return null
  const slug = strOrNull(rawRepo.slug) ?? stripGitSuffix(rawName)
  const rawLatest =
    rawRepo.latest && typeof rawRepo.latest === 'object' && !Array.isArray(rawRepo.latest)
      ? (rawRepo.latest as Record<string, unknown>)
      : null

  const latestId = strOrNull(rawLatest?.id) ?? strOrNull(rawRepo.latestReleaseId)
  const latestManifest = strOrNull(rawLatest?.manifest) ?? strOrNull(rawRepo.latestManifest)

  // Fall back to matching flat `catalog.releases` entry if `repo.latest` omits URLs.
  const matchedFlat =
    flatReleases.find(
      (r) =>
        (r.repo === rawName || stripGitSuffix(String(r.repo ?? '')) === slug) &&
        ((latestId && r.id === latestId) || (latestManifest && r.manifest === latestManifest)),
    ) ?? null

  const releaseSource = rawLatest ?? matchedFlat
  const packageUrl =
    resolveSameOriginEndpoint(origin, releaseSource?.packageUrl) ??
    resolveSameOriginEndpoint(origin, matchedFlat?.packageUrl)
  const proofUrl =
    resolveSameOriginEndpoint(origin, releaseSource?.proofUrl) ??
    resolveSameOriginEndpoint(origin, matchedFlat?.proofUrl)
  const trustUrl =
    resolveSameOriginEndpoint(origin, releaseSource?.trustUrl) ??
    resolveSameOriginEndpoint(origin, releaseSource?.previewUrl) ??
    resolveSameOriginEndpoint(origin, matchedFlat?.trustUrl) ??
    resolveSameOriginEndpoint(origin, matchedFlat?.previewUrl)

  const latest: ExploreLatestRelease | null =
    latestId || latestManifest || packageUrl
      ? {
          id: latestId ?? strOrNull(matchedFlat?.id),
          manifest: latestManifest ?? strOrNull(matchedFlat?.manifest),
          sequence: numOrNull(releaseSource?.sequence) ?? numOrNull(matchedFlat?.sequence),
          title: strOrNull(releaseSource?.title) ?? strOrNull(matchedFlat?.title),
          publishedAt: strOrNull(releaseSource?.publishedAt) ?? strOrNull(matchedFlat?.publishedAt),
          project: strOrNull(releaseSource?.project) ?? strOrNull(matchedFlat?.project) ?? strOrNull(rawRepo.project),
          branch:
            strOrNull(releaseSource?.branch) ?? strOrNull(matchedFlat?.branch) ?? strOrNull(rawRepo.releaseBranch),
          packageUrl,
          proofUrl,
          previewUrl: trustUrl,
          trustUrl,
        }
      : null

  const title = strOrNull(rawRepo.title) ?? latest?.title ?? slug
  const project = strOrNull(rawRepo.project) ?? latest?.project ?? slug
  const releaseBranch = strOrNull(rawRepo.releaseBranch) ?? latest?.branch ?? strOrNull(rawRepo.branch) ?? 'main'
  const owner = strOrNull(rawRepo.owner)

  return {
    name: rawName,
    slug,
    title,
    project,
    releaseBranch,
    owner,
    latest,
  }
}

function matchVenueItemToRepo(
  item: Record<string, unknown>,
  repos: readonly ExploreRepoView[],
): ExploreRepoView | null {
  const release = strOrNull(item.release)
  const manifest = strOrNull(item.manifest)
  const project = strOrNull(item.project)
  const branch = strOrNull(item.branch)
  const itemSlug = strOrNull(item.slug)

  if (release) {
    const byRelease = repos.find((r) => r.latest?.id === release)
    if (byRelease) return byRelease
  }
  if (manifest) {
    const byManifest = repos.find((r) => r.latest?.manifest === manifest)
    if (byManifest) return byManifest
  }
  if (itemSlug) {
    const bySlug = repos.find((r) => r.slug === itemSlug || r.name === itemSlug)
    if (bySlug) return bySlug
  }
  if (project && branch) {
    const byProjectBranch = repos.find((r) => r.project === project && r.releaseBranch === branch)
    if (byProjectBranch) return byProjectBranch
  }
  if (project) {
    const byProject = repos.find(
      (r) => r.project === project || r.slug === project || r.name === project || r.name === `${project}.git`,
    )
    if (byProject) return byProject
  }
  return null
}

function normalizeVenueView(
  hint: Record<string, unknown>,
  full: Record<string, unknown> | null,
  repos: readonly ExploreRepoView[],
): HydratedVenue {
  const record =
    full?.record && typeof full.record === 'object' && !Array.isArray(full.record)
      ? (full.record as Record<string, unknown>)
      : null

  const venueId = strOrNull(record?.venue) ?? strOrNull(hint.venue)
  const id = strOrNull(full?.id) ?? strOrNull(hint.id)
  const title =
    strOrNull(record?.title) ?? strOrNull(full?.title) ?? strOrNull(hint.title) ?? venueId ?? id ?? 'Curated Venue'
  const description =
    strOrNull(record?.description) ?? strOrNull(full?.description) ?? strOrNull(hint.description) ?? ''
  const status = strOrNull(full?.status) ?? strOrNull(hint.status) ?? 'active'
  const historyCount = numOrNull(full?.historyCount) ?? numOrNull(hint.historyCount) ?? 1

  const rawItems = Array.isArray(record?.items)
    ? record.items
    : Array.isArray(full?.items)
      ? full.items
      : Array.isArray(hint.items)
        ? hint.items
        : []

  const items: ExploreVenueItemView[] = rawItems
    .filter(
      (item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item),
    )
    .map((item) => {
      const matched = matchVenueItemToRepo(item, repos)
      const release = strOrNull(item.release) ?? matched?.latest?.id ?? null
      const manifest = strOrNull(item.manifest) ?? matched?.latest?.manifest ?? null
      const project = strOrNull(item.project) ?? matched?.project ?? null
      const branch = strOrNull(item.branch) ?? matched?.releaseBranch ?? null
      const slug = matched?.slug ?? strOrNull(item.slug) ?? null
      const itemTitle = strOrNull(item.title) ?? matched?.title ?? project ?? slug ?? 'Untitled Scape'
      return {
        title: itemTitle,
        topic: strOrNull(item.topic),
        note: strOrNull(item.note),
        release,
        project,
        branch,
        manifest,
        author: strOrNull(item.author) ?? matched?.owner ?? null,
        slug,
        playable: Boolean(matched?.latest?.packageUrl || (slug && (release || manifest))),
      }
    })

  return {
    id,
    venue: venueId,
    title,
    description,
    status,
    historyCount,
    items,
  }
}

function resolveCatalogRelease(
  origin: string,
  rawCatalog: Record<string, unknown>,
  query: { readonly slug: string | null; readonly releaseId: string | null; readonly manifest: string | null },
): ResolvedCatalogRelease | null {
  // Prefer strict `@xpscapes/protocol/node/catalog` validation whenever the node serves a full catalog.
  try {
    const parsed = parseCatalog(origin, rawCatalog)
    const rawRepos = Array.isArray(rawCatalog.repos) ? (rawCatalog.repos as Record<string, unknown>[]) : []
    const slugByName = new Map<string, string>()
    for (const r of rawRepos) {
      if (r && typeof r === 'object' && typeof r.name === 'string') {
        slugByName.set(r.name, strOrNull(r.slug) ?? stripGitSuffix(r.name))
      }
    }

    const candidates: Array<{
      repo: (typeof parsed.repos)[number]
      slug: string
      release: NonNullable<(typeof parsed.repos)[number]['latest']>
    }> = []
    for (const repo of parsed.repos) {
      const repoSlug = slugByName.get(repo.name) ?? stripGitSuffix(repo.name)
      for (const rel of repo.releases) {
        candidates.push({ repo, slug: repoSlug, release: rel })
      }
    }

    const matches = (entry: (typeof candidates)[number]): boolean => {
      if (query.releaseId && entry.release.id !== query.releaseId) return false
      if (query.manifest && entry.release.manifest !== query.manifest) return false
      if (query.slug) {
        const s = query.slug
        if (
          entry.slug !== s &&
          entry.repo.name !== s &&
          entry.repo.name !== `${s}.git` &&
          entry.release.project !== s
        ) {
          return false
        }
      }
      return true
    }

    // Prefer the repo's advertised `latest` release when only `slug` is specified.
    if (query.slug && !query.releaseId && !query.manifest) {
      const matchedRepo = parsed.repos.find((repo) => {
        const repoSlug = slugByName.get(repo.name) ?? stripGitSuffix(repo.name)
        return (
          repoSlug === query.slug ||
          repo.name === query.slug ||
          repo.name === `${query.slug}.git` ||
          repo.latest?.project === query.slug
        )
      })
      if (matchedRepo?.latest) {
        const repoSlug = slugByName.get(matchedRepo.name) ?? stripGitSuffix(matchedRepo.name)
        return {
          slug: repoSlug,
          title: matchedRepo.latest.title ?? matchedRepo.title ?? repoSlug,
          project: matchedRepo.latest.project,
          branch: matchedRepo.latest.branch,
          releaseId: matchedRepo.latest.id,
          manifest: matchedRepo.latest.manifest,
          sequence: matchedRepo.latest.sequence,
          packageUrl: matchedRepo.latest.packageUrl,
          proofUrl: matchedRepo.latest.proofUrl,
          trustUrl: matchedRepo.latest.previewUrl ?? null,
        }
      }
    }

    const hit = candidates.find(matches)
    if (hit) {
      return {
        slug: hit.slug,
        title: hit.release.title ?? hit.repo.title ?? hit.slug,
        project: hit.release.project,
        branch: hit.release.branch,
        releaseId: hit.release.id,
        manifest: hit.release.manifest,
        sequence: hit.release.sequence,
        packageUrl: hit.release.packageUrl,
        proofUrl: hit.release.proofUrl,
        trustUrl: hit.release.previewUrl ?? null,
      }
    }
    return null
  } catch {
    // Fallback for lightweight/minimal catalogs: still enforce strict same-origin endpoint validation.
    const flatReleases = Array.isArray(rawCatalog.releases)
      ? rawCatalog.releases.filter(
          (r): r is Record<string, unknown> => Boolean(r) && typeof r === 'object' && !Array.isArray(r),
        )
      : []
    const rawRepos = Array.isArray(rawCatalog.repos)
      ? rawCatalog.repos.filter(
          (r): r is Record<string, unknown> => Boolean(r) && typeof r === 'object' && !Array.isArray(r),
        )
      : []
    const normalized = rawRepos
      .map((r) => normalizeExploreRepo(r, flatReleases, origin))
      .filter((r): r is ExploreRepoView => r !== null)

    const hit = normalized.find((repo) => {
      if (query.releaseId && repo.latest?.id !== query.releaseId) return false
      if (query.manifest && repo.latest?.manifest !== query.manifest) return false
      if (query.slug) {
        if (
          repo.slug !== query.slug &&
          repo.name !== query.slug &&
          repo.name !== `${query.slug}.git` &&
          repo.project !== query.slug
        ) {
          return false
        }
      }
      return Boolean(repo.latest?.packageUrl)
    })
    if (!hit || !hit.latest?.packageUrl) return null
    return {
      slug: hit.slug,
      title: hit.latest.title ?? hit.title,
      project: hit.latest.project ?? hit.project,
      branch: hit.latest.branch ?? hit.releaseBranch,
      releaseId: hit.latest.id,
      manifest: hit.latest.manifest,
      sequence: hit.latest.sequence,
      packageUrl: hit.latest.packageUrl,
      proofUrl: hit.latest.proofUrl,
      trustUrl: hit.latest.trustUrl ?? hit.latest.previewUrl,
    }
  }
}

function extractScapeInspection(files: ReadonlyMap<string, Uint8Array<ArrayBuffer>>, fallbackTitle: string) {
  let title = fallbackTitle
  let capabilities: string[] = []
  const scapePalBytes = files.get('scape.pal')
  if (scapePalBytes) {
    try {
      const parsed = header(UTF8_DECODER.decode(scapePalBytes))
      title = parsed.title
      capabilities = [...parsed.used]
    } catch {
      // Keep fallback title
    }
  }

  const scenes: string[] = []
  for (const path of files.keys()) {
    if (path.startsWith('content/scene/') && path.endsWith('.pal')) {
      scenes.push(path.slice('content/'.length, -'.pal'.length))
    } else if (path === 'content/picture.pal') {
      scenes.push('picture')
    }
  }
  scenes.sort()

  return { title, scenes, capabilities }
}

async function terminateProcess(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return
  const exited = new Promise<void>((resolveExit) => {
    proc.once('exit', () => resolveExit())
  })
  try {
    proc.kill('SIGTERM')
  } catch {
    return
  }
  const timer = setTimeout(() => {
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill('SIGKILL')
      } catch {
        // Ignore already-dead process
      }
    }
  }, RUST_NODE_STOP_GRACE_MS)
  try {
    await exited
  } finally {
    clearTimeout(timer)
  }
}

export type LocalNodeControllerOptions = {
  readonly findRustBinary?: () => string | null
}

/**
 * Lifecycle manager for the built-in Local Node inside the Unified App, supporting both the
 * embedded TypeScript `@xpscapes/node` engine and the native Rust `xpscapes-rs node` engine.
 * Binds strictly to `127.0.0.1` and stores its private Ed25519 node key strictly outside `dataDir`.
 */
export class LocalNodeController {
  private readonly configStore: DesktopConfigStore
  private readonly findRustBinary: () => string | null
  readonly dataDir: string
  readonly keysDir: string
  readonly nodeKeyPath: string
  private runningTs: RunningNode | null = null
  private runningRust: RunningRustNode | null = null
  private pending: Promise<void> = Promise.resolve()

  constructor(configStore: DesktopConfigStore, options: LocalNodeControllerOptions = {}) {
    this.configStore = configStore
    this.findRustBinary = options.findRustBinary ?? (() => null)
    const rootDir = join(configStore.desktopDir, 'local-node')
    this.dataDir = join(rootDir, 'data')
    this.keysDir = join(rootDir, 'keys')
    this.nodeKeyPath = join(this.keysDir, 'node-key.pem')
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.pending.then(fn, fn)
    this.pending = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  getRunningUrl(): string | null {
    return this.runningTs?.url ?? this.runningRust?.url ?? null
  }

  isRunning(): boolean {
    return this.runningTs !== null || this.runningRust !== null
  }

  private async stopCurrentLocked(): Promise<void> {
    if (this.runningTs) {
      const current = this.runningTs
      this.runningTs = null
      await current.stop()
    }
    if (this.runningRust) {
      const current = this.runningRust
      this.runningRust = null
      await terminateProcess(current.proc)
    }
  }

  private async startRustNodeLocked(requestedPort: number): Promise<RunningRustNode> {
    const rustBin = this.findRustBinary()
    if (!rustBin) {
      throw new DesktopHttpError(
        400,
        'Rust node binary (xpscapes-rs) is not compiled yet. Build with: cargo build --release --manifest-path crates/Cargo.toml',
      )
    }

    ensurePrivateDir(this.dataDir)

    const child = spawn(
      rustBin,
      ['node', 'start', '--host', '127.0.0.1', '--port', String(requestedPort), '--data', this.dataDir],
      {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )

    let discoveredUrl: string | null = requestedPort > 0 ? `http://127.0.0.1:${requestedPort}` : null
    let stdoutBuf = ''
    let stderrBuf = ''
    let earlyExit: string | null = null

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf = (stdoutBuf + chunk.toString('utf8')).slice(-2000)
      const match = /listening on (http:\/\/127\.0\.0\.1:(\d+))/.exec(stdoutBuf)
      if (match?.[1]) {
        discoveredUrl = match[1]
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(-2000)
    })
    child.once('error', (err) => {
      earlyExit = err.message
    })
    child.once('exit', (code, signal) => {
      if (this.runningRust?.proc === child) {
        this.runningRust = null
      }
      if (earlyExit === null) {
        earlyExit = `xpscapes-rs node exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'}).`
      }
    })

    const deadline = Date.now() + RUST_NODE_START_TIMEOUT_MS
    let healthJson: Record<string, unknown> | null = null
    while (Date.now() < deadline) {
      if (earlyExit !== null) break
      if (discoveredUrl) {
        const res = await fetchJsonWithTimeout(`${discoveredUrl}/api/v1/health`, 400)
        if (res?.ok === true) {
          healthJson = res
          break
        }
      }
      await sleep(100)
    }

    if (!healthJson || !discoveredUrl) {
      await terminateProcess(child)
      const combined = `${earlyExit ?? ''} ${stderrBuf}`.trim()
      if (/address already in use|EADDRINUSE/i.test(combined)) {
        throw new DesktopHttpError(
          409,
          `Local node port ${requestedPort} is already in use. Choose another port or stop the other listener.`,
        )
      }
      throw new DesktopHttpError(
        502,
        combined || `Rust local node did not respond to /api/v1/health within ${RUST_NODE_START_TIMEOUT_MS}ms.`,
      )
    }

    const parsed = new URL(discoveredUrl)
    return {
      proc: child,
      url: discoveredUrl,
      origin: parsed.origin,
      port: Number(parsed.port),
      dataDir: this.dataDir,
      nodeKey: strOrNull(healthJson.nodeKey),
    }
  }

  async start(
    options: { readonly port?: number; readonly autoStart?: boolean; readonly engine?: unknown } = {},
  ): Promise<LocalNodeStatus> {
    return this.enqueue(async () => {
      let engine: LocalNodeEngine = 'typescript'
      if (options.engine !== undefined) {
        if (options.engine !== 'typescript' && options.engine !== 'rust') {
          throw new DesktopHttpError(400, 'Local node engine must be "typescript" or "rust".')
        }
        engine = options.engine
      }

      const currentEngine: LocalNodeEngine | null = this.runningTs ? 'typescript' : this.runningRust ? 'rust' : null

      if (currentEngine === engine) {
        if (typeof options.autoStart === 'boolean') {
          this.configStore.update({ localNodeAutoStart: options.autoStart })
        }
        return this.getStatus()
      }

      const configuredPort = this.configStore.get().localNodePort
      const requestedPort = options.port !== undefined ? options.port : configuredPort
      if (!Number.isSafeInteger(requestedPort) || requestedPort < 0 || requestedPort > 65_535) {
        throw new DesktopHttpError(400, 'Local node port must be an integer between 0 and 65535.')
      }

      // If switching engines while running, validate Rust binary availability BEFORE stopping TS!
      if (engine === 'rust' && !this.findRustBinary()) {
        throw new DesktopHttpError(
          400,
          'Rust node binary (xpscapes-rs) is not compiled yet. Build with: cargo build --release --manifest-path crates/Cargo.toml',
        )
      }

      if (currentEngine !== null) {
        await this.stopCurrentLocked()
      }

      if (engine === 'rust') {
        this.runningRust = await this.startRustNodeLocked(requestedPort)
      } else {
        ensurePrivateDir(this.keysDir)
        ensurePrivateDir(this.dataDir)
        try {
          this.runningTs = await startNode({
            host: '127.0.0.1',
            port: requestedPort,
            dataDir: this.dataDir,
            nodeKeyPath: this.nodeKeyPath,
            requireHardware: false,
            requireGrants: false,
            rateLimitPerMinute: 0,
          })
        } catch (error) {
          if ((error as NodeJS.ErrnoException | null)?.code === 'EADDRINUSE') {
            throw new DesktopHttpError(
              409,
              `Local node port ${requestedPort} is already in use. Choose another port or stop the other listener.`,
            )
          }
          throw error
        }
      }

      const patch: { localNodePort?: number; localNodeAutoStart?: boolean } = {}
      if (options.port !== undefined && options.port > 0) {
        patch.localNodePort = options.port
      }
      if (typeof options.autoStart === 'boolean') {
        patch.localNodeAutoStart = options.autoStart
      }
      if (Object.keys(patch).length > 0) {
        this.configStore.update(patch)
      }

      return this.getStatus()
    })
  }

  async stop(): Promise<LocalNodeStatus> {
    return this.enqueue(async () => {
      await this.stopCurrentLocked()
      return this.getStatus()
    })
  }

  async getStatus(): Promise<LocalNodeStatus> {
    const configuredPort = this.configStore.get().localNodePort

    if (this.runningTs) {
      const current = this.runningTs
      const metrics = await fetchJsonWithTimeout(`${current.url}/api/v1/metrics`, 1500)
      const rawCounts =
        metrics?.counts && typeof metrics.counts === 'object' && !Array.isArray(metrics.counts)
          ? (metrics.counts as Record<string, unknown>)
          : null
      const counts: LocalNodeCounts = {
        identities: readCount(rawCounts, 'identities'),
        repos: readCount(rawCounts, 'repos'),
        releases: readCount(rawCounts, 'releases'),
        expressions: readCount(rawCounts, 'expressions'),
        vaultObjects: readCount(rawCounts, 'vaultObjects'),
        venues: readCount(rawCounts, 'venues'),
      }
      const uptimeSeconds =
        typeof metrics?.uptimeSeconds === 'number' && Number.isFinite(metrics.uptimeSeconds) ? metrics.uptimeSeconds : 0

      return {
        running: true,
        engine: 'typescript',
        url: current.url,
        origin: current.origin,
        port: current.port,
        configuredPort,
        dataDir: current.dataDir,
        nodeKey: current.nodeKey,
        uptimeSeconds,
        counts,
      }
    }

    if (this.runningRust) {
      const current = this.runningRust
      const [info, catalog, venuesRes] = await Promise.all([
        fetchJsonWithTimeout(`${current.url}/api/v1/info`, 1500),
        fetchJsonWithTimeout(`${current.url}/api/v1/catalog`, 1500),
        fetchJsonWithTimeout(`${current.url}/api/v1/venues`, 1500),
      ])
      const rawCounts =
        catalog?.counts && typeof catalog.counts === 'object' && !Array.isArray(catalog.counts)
          ? (catalog.counts as Record<string, unknown>)
          : null
      const reposArr = Array.isArray(catalog?.repos) ? catalog.repos : []
      const venuesArr = Array.isArray(venuesRes?.venues) ? venuesRes.venues : []
      if (strOrNull(info?.nodeKey)) {
        current.nodeKey = strOrNull(info?.nodeKey)
      }
      const counts: LocalNodeCounts = {
        identities: readCount(rawCounts, 'identities'),
        repos: readCount(rawCounts, 'repos') || reposArr.length,
        releases: readCount(rawCounts, 'releases'),
        expressions: readCount(rawCounts, 'expressions'),
        vaultObjects: readCount(rawCounts, 'vaultObjects'),
        venues: readCount(rawCounts, 'venues') || venuesArr.length,
      }
      const uptimeSeconds =
        typeof info?.uptimeSeconds === 'number' && Number.isFinite(info.uptimeSeconds) ? info.uptimeSeconds : 0

      return {
        running: true,
        engine: 'rust',
        url: current.url,
        origin: current.origin,
        port: current.port,
        configuredPort,
        dataDir: current.dataDir,
        nodeKey: current.nodeKey,
        uptimeSeconds,
        counts,
      }
    }

    return {
      running: false,
      engine: null,
      url: null,
      origin: null,
      port: null,
      configuredPort,
      dataDir: this.dataDir,
      nodeKey: null,
      uptimeSeconds: null,
      counts: EMPTY_COUNTS,
    }
  }

  async fetchExplore(target: ActiveNodeTarget): Promise<ExploreSnapshot> {
    const fetchedAt = new Date().toISOString()
    if (target.mode === 'local' && !this.isRunning()) {
      return {
        reachable: false,
        mode: target.mode,
        label: target.label,
        activeNodeUrl: target.primaryUrl,
        repos: [],
        venues: [],
        fetchedAt,
        note: 'Your built-in Local Node is off. Turn it on in Local Node & Engine to browse local Scapes and Venues.',
      }
    }

    const candidates = [target.primaryUrl, ...target.fallbackUrls].filter(
      (origin): origin is string => typeof origin === 'string' && origin.length > 0,
    )

    for (const origin of candidates) {
      const [catalog, venuesRes] = await Promise.all([
        fetchJsonWithTimeout(`${origin}/api/v1/catalog`, 3500),
        fetchJsonWithTimeout(`${origin}/api/v1/venues`, 3500),
      ])
      if (catalog || venuesRes) {
        const flatReleases = Array.isArray(catalog?.releases)
          ? catalog.releases.filter(
              (item): item is Record<string, unknown> =>
                Boolean(item) && typeof item === 'object' && !Array.isArray(item),
            )
          : []
        const rawRepos = Array.isArray(catalog?.repos)
          ? catalog.repos.filter(
              (item): item is Record<string, unknown> =>
                Boolean(item) && typeof item === 'object' && !Array.isArray(item),
            )
          : []
        const repos = rawRepos
          .map((repo) => normalizeExploreRepo(repo, flatReleases, origin))
          .filter((repo): repo is ExploreRepoView => repo !== null)

        const rawVenueHints = Array.isArray(venuesRes?.venues)
          ? venuesRes.venues
              .filter(
                (item): item is Record<string, unknown> =>
                  Boolean(item) && typeof item === 'object' && !Array.isArray(item),
              )
              .slice(0, MAX_HYDRATED_VENUES)
          : []
        const venues = await Promise.all(
          rawVenueHints.map(async (hint) => {
            const venueId = typeof hint.venue === 'string' && hint.venue.length > 0 ? hint.venue : null
            const hydrated = venueId
              ? await fetchJsonWithTimeout(`${origin}/api/v1/venues/${encodeURIComponent(venueId)}`, 3500)
              : null
            return normalizeVenueView(hint, hydrated, repos)
          }),
        )
        return {
          reachable: true,
          mode: target.mode,
          label: target.label,
          activeNodeUrl: origin,
          repos,
          venues,
          fetchedAt,
        }
      }
    }

    return {
      reachable: false,
      mode: target.mode,
      label: target.label,
      activeNodeUrl: target.primaryUrl,
      repos: [],
      venues: [],
      fetchedAt,
      note: 'Could not reach the active node right now. Switch to your Local Node or check your connection.',
    }
  }

  /**
   * Fetches and cryptographically verifies a published Scape from the active (or specified) node.
   * Uses `@xpscapes/protocol` (`nodeOrigin`, `parseCatalog`, `matchesSelection`) and `@xpscapes/scape-core`
   * (`openRelease`, `unpack`, `header`). Strictly fail-closed on missing/failed advertised preview trust,
   * bad signatures, selection mismatch, redirects, oversized artifacts, or tampered `.scape` bytes.
   */
  async openExploreScape(target: ActiveNodeTarget, input: OpenExploreScapeInput): Promise<OpenedExploreScape> {
    const slug = strOrNull(input.slug)
    const releaseId = strOrNull(input.releaseId)
    const manifest = strOrNull(input.manifest)
    const inspectOnly = input.inspectOnly === true

    if (!slug && !releaseId && !manifest) {
      throw new DesktopHttpError(400, 'Provide a Scape "slug", "releaseId", or "manifest" to open.')
    }
    if (slug && /[\0\r\n/\\]/.test(slug)) {
      throw new DesktopHttpError(400, 'Invalid Scape slug.')
    }
    if (releaseId && !/^stmt1:[0-9a-f]{64}$/.test(releaseId)) {
      throw new DesktopHttpError(400, 'Invalid releaseId format.')
    }
    if (manifest && !/^sha256:[0-9a-f]{64}$/.test(manifest)) {
      throw new DesktopHttpError(400, 'Invalid manifest digest format.')
    }

    let origins: string[]
    if (input.nodeUrl !== undefined && input.nodeUrl !== null && input.nodeUrl !== '') {
      if (typeof input.nodeUrl !== 'string') {
        throw new DesktopHttpError(400, 'nodeUrl must be a valid node origin string.')
      }
      let validated: string
      try {
        validated = nodeOrigin(input.nodeUrl.trim())
      } catch (error) {
        throw new DesktopHttpError(400, error instanceof Error ? error.message : 'Invalid nodeUrl.')
      }
      origins = [validated]
    } else {
      if (target.mode === 'local' && !this.isRunning()) {
        throw new DesktopHttpError(400, 'Built-in Local Node is off. Start it before opening a local Scape.')
      }
      origins = [target.primaryUrl, ...target.fallbackUrls].filter(
        (origin): origin is string => typeof origin === 'string' && origin.length > 0,
      )
    }

    if (!origins.length) {
      throw new DesktopHttpError(400, 'No active node URL is configured.')
    }

    let rawCatalog: Record<string, unknown> | null = null
    let chosenOrigin: string | null = null
    for (const candidate of origins) {
      const fetched = await fetchJsonWithTimeout(`${candidate}/api/v1/catalog`, 5000)
      if (fetched) {
        rawCatalog = fetched
        chosenOrigin = candidate
        break
      }
    }
    if (!rawCatalog || !chosenOrigin) {
      throw new DesktopHttpError(502, 'Could not reach the node catalog to resolve this Scape.')
    }

    const resolved = resolveCatalogRelease(chosenOrigin, rawCatalog, { slug, releaseId, manifest })
    if (!resolved) {
      throw new DesktopHttpError(404, 'Matching published Scape release was not found in the node catalog.')
    }

    const refused = (error: string): OpenedExploreScape => ({
      verified: false,
      trustSource: 'refused',
      error,
      title: resolved.title,
      slug: resolved.slug,
      project: resolved.project,
      branch: resolved.branch,
      manifest: resolved.manifest,
      releaseId: resolved.releaseId,
      sequence: resolved.sequence,
      fileCount: 0,
      packageBytes: 0,
      scenes: [],
      capabilities: [],
    })

    // Fetch .scape package (<= 64 MiB), .proof.json (<= 2 MiB), and advertised trustUrl preview (<= 2 MiB).
    const [scapeFetch, proofFetch, trustFetch] = await Promise.all([
      fetchBytesWithTimeout(resolved.packageUrl, MAX_REMOTE_SCAPE_BYTES, 20_000, 'application/octet-stream'),
      resolved.proofUrl
        ? fetchBytesWithTimeout(resolved.proofUrl, MAX_REMOTE_JSON_BYTES, 10_000, 'application/json')
        : Promise.resolve(null),
      resolved.trustUrl
        ? fetchBytesWithTimeout(resolved.trustUrl, MAX_REMOTE_JSON_BYTES, 10_000, 'application/json')
        : Promise.resolve(null),
    ])

    if (!scapeFetch.ok) {
      return refused(`Could not download .scape package: ${scapeFetch.error}`)
    }

    // Fail-closed whenever an advertised trust preview or release proof fails to load!
    if (!resolved.proofUrl || !proofFetch || !proofFetch.ok) {
      return refused(
        proofFetch && !proofFetch.ok
          ? `Could not download release proof: ${proofFetch.error}`
          : 'Node catalog did not advertise a signed release proof.',
      )
    }
    if (!resolved.trustUrl || !trustFetch || !trustFetch.ok) {
      return refused(
        trustFetch && !trustFetch.ok
          ? `Advertised trust preview failed to load: ${trustFetch.error}`
          : 'Node catalog did not advertise a verifiable trust preview.',
      )
    }

    let proofJson: string
    let trustJson: string
    try {
      proofJson = UTF8_DECODER.decode(proofFetch.bytes)
      trustJson = UTF8_DECODER.decode(trustFetch.bytes)
    } catch {
      return refused('Proof or trust preview was not valid UTF-8.')
    }

    // Cryptographic verification via @xpscapes/scape-core (`openRelease` + `unpack`) and `matchesSelection`.
    let opened
    try {
      opened = await openRelease(scapeFetch.bytes, proofJson, trustJson, resolved.manifest ?? undefined, {
        now: new Date(),
      })
    } catch (error) {
      return refused(error instanceof Error ? error.message : 'Cryptographic release verification failed.')
    }

    // Cross-check the unpacked archive manifest digest explicitly via `unpack`.
    try {
      await unpack(scapeFetch.bytes, opened.item.id)
    } catch (error) {
      return refused(error instanceof Error ? error.message : 'Package archive verification failed.')
    }

    if (resolved.project && resolved.branch && resolved.releaseId && resolved.manifest && resolved.sequence !== null) {
      const expected: CatalogSelection = {
        id: resolved.releaseId,
        manifest: resolved.manifest,
        project: resolved.project,
        branch: resolved.branch,
        sequence: resolved.sequence,
      }
      if (!matchesSelection(expected, opened)) {
        return refused('Signed release does not match the catalog selection.')
      }
    }

    const inspection = extractScapeInspection(opened.item.files, resolved.title)

    return {
      verified: true,
      trustSource: 'node-preview',
      title: inspection.title,
      slug: resolved.slug,
      project: opened.project,
      branch: opened.branch,
      manifest: opened.item.id,
      releaseId: opened.release.id,
      sequence: opened.release.sequence,
      fileCount: opened.item.files.size,
      packageBytes: scapeFetch.bytes.byteLength,
      scenes: inspection.scenes,
      capabilities: inspection.capabilities,
      ...(inspectOnly
        ? {}
        : {
            packageBase64: Buffer.from(
              scapeFetch.bytes.buffer,
              scapeFetch.bytes.byteOffset,
              scapeFetch.bytes.byteLength,
            ).toString('base64'),
            proofJson,
            trustJson,
          }),
    }
  }
}
