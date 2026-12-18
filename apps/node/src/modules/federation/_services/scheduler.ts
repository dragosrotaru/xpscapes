import { readFileSync } from 'node:fs'
import type { FederationSyncAllResult } from './federation-service.ts'

export type MirrorCycleReport = {
  readonly at: string
  readonly peers: readonly FederationSyncAllResult[]
  readonly peerErrors: readonly { readonly peer: string; readonly error: string }[]
}

/** Parses peer node origins from a comma/whitespace-separated string or a JSON/newline peer list file. */
export function parsePeerList(raw: string): string[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed) as unknown
    if (!Array.isArray(parsed)) throw new Error('Peer list JSON must be an array of URLs.')
    return [...new Set(parsed.map((item) => String(item).trim()).filter(Boolean))]
  }
  return [
    ...new Set(
      trimmed
        .split(/[\r\n,]+/)
        .map((line) => line.replace(/#.*$/, '').trim())
        .filter(Boolean),
    ),
  ]
}

export function loadPeersFromFile(filePath: string): string[] {
  return parsePeerList(readFileSync(filePath, 'utf8'))
}

/**
 * Runs non-overlapping periodic peer mirroring cycles against one or more `xpscapes-node@1` peers.
 * Safe to embed inside `server.ts` or run standalone via `mirror-peer.ts --interval <sec>`.
 */
export class PeerMirrorScheduler {
  private readonly peers: readonly string[]
  private readonly intervalMs: number
  private readonly syncPeer: (peerUrl: string) => Promise<FederationSyncAllResult>
  private readonly onCycle?: (report: MirrorCycleReport) => void
  private timer: NodeJS.Timeout | null = null
  private running = false
  private stopped = false

  constructor(options: {
    peers: readonly string[]
    intervalMs: number
    syncPeer: (peerUrl: string) => Promise<FederationSyncAllResult>
    onCycle?: (report: MirrorCycleReport) => void
  }) {
    this.peers = [...new Set(options.peers.map((p) => p.trim()).filter(Boolean))]
    this.intervalMs = Math.max(1000, Math.floor(options.intervalMs))
    this.syncPeer = options.syncPeer
    this.onCycle = options.onCycle
  }

  async runOnce(): Promise<MirrorCycleReport> {
    const results: FederationSyncAllResult[] = []
    const peerErrors: { peer: string; error: string }[] = []
    for (const peer of this.peers) {
      if (this.stopped) break
      try {
        results.push(await this.syncPeer(peer))
      } catch (err) {
        peerErrors.push({ peer, error: err instanceof Error ? err.message : String(err) })
      }
    }
    const report: MirrorCycleReport = {
      at: new Date().toISOString(),
      peers: results,
      peerErrors,
    }
    this.onCycle?.(report)
    return report
  }

  start(): void {
    if (this.timer || this.stopped || this.peers.length === 0) return
    const tick = async () => {
      if (this.running || this.stopped) return
      this.running = true
      try {
        await this.runOnce()
      } finally {
        this.running = false
        if (!this.stopped) {
          this.timer = setTimeout(() => {
            void tick()
          }, this.intervalMs)
          this.timer.unref()
        }
      }
    }
    void tick()
  }

  stop(): void {
    this.stopped = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }
}
