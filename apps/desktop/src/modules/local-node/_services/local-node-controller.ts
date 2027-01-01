import { join } from 'node:path'
import { startNode, type RunningNode } from '@xpscapes/node/src/app.ts'
import type { DesktopConfigStore } from '../../../lib/config-store.ts'
import { ensurePrivateDir } from '../../../lib/config-store.ts'
import { DesktopHttpError } from '../../../lib/security.ts'
import type { ActiveNodeTarget } from '../_domain/node-mode.ts'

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
  readonly url: string | null
  readonly origin: string | null
  readonly port: number | null
  readonly configuredPort: number
  readonly dataDir: string
  readonly nodeKey: string | null
  readonly uptimeSeconds: number | null
  readonly counts: LocalNodeCounts
}

export type ExploreSnapshot = {
  readonly reachable: boolean
  readonly mode: ActiveNodeTarget['mode']
  readonly label: string
  readonly activeNodeUrl: string | null
  readonly repos: readonly Record<string, unknown>[]
  readonly venues: readonly Record<string, unknown>[]
  readonly fetchedAt: string
  readonly note?: string
}

const EMPTY_COUNTS: LocalNodeCounts = {
  identities: 0,
  repos: 0,
  releases: 0,
  expressions: 0,
  vaultObjects: 0,
  venues: 0,
}

async function fetchJsonWithTimeout(url: string, timeoutMs: number): Promise<Record<string, unknown> | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
    if (!res.ok) return null
    const data = (await res.json()) as unknown
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null
    return data as Record<string, unknown>
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

function readCount(obj: Record<string, unknown> | null, key: keyof LocalNodeCounts): number {
  const val = obj?.[key]
  return typeof val === 'number' && Number.isFinite(val) ? val : 0
}

/**
 * Lifecycle manager for the built-in embedded `@xpscapes/node` server inside the Unified App.
 * Binds strictly to `127.0.0.1` and stores its private Ed25519 node key strictly outside `dataDir`.
 */
export class LocalNodeController {
  private readonly configStore: DesktopConfigStore
  readonly dataDir: string
  readonly keysDir: string
  readonly nodeKeyPath: string
  private running: RunningNode | null = null
  private pending: Promise<void> = Promise.resolve()

  constructor(configStore: DesktopConfigStore) {
    this.configStore = configStore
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
    return this.running?.url ?? null
  }

  isRunning(): boolean {
    return this.running !== null
  }

  async start(options: { readonly port?: number; readonly autoStart?: boolean } = {}): Promise<LocalNodeStatus> {
    return this.enqueue(async () => {
      if (this.running) {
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

      ensurePrivateDir(this.keysDir)
      ensurePrivateDir(this.dataDir)

      this.running = await startNode({
        host: '127.0.0.1',
        port: requestedPort,
        dataDir: this.dataDir,
        nodeKeyPath: this.nodeKeyPath,
        requireHardware: false,
        requireGrants: false,
        rateLimitPerMinute: 0,
      })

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
      const current = this.running
      if (current) {
        this.running = null
        await current.stop()
      }
      return this.getStatus()
    })
  }

  async getStatus(): Promise<LocalNodeStatus> {
    const configuredPort = this.configStore.get().localNodePort
    const current = this.running
    if (!current) {
      return {
        running: false,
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

  async fetchExplore(target: ActiveNodeTarget): Promise<ExploreSnapshot> {
    const fetchedAt = new Date().toISOString()
    if (target.mode === 'local' && !this.running) {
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
        const repos = Array.isArray(catalog?.repos) ? (catalog.repos as Record<string, unknown>[]) : []
        const venues = Array.isArray(venuesRes?.venues) ? (venuesRes.venues as Record<string, unknown>[]) : []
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
}
