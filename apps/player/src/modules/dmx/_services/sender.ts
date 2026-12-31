import {
  encodeFrameBatch,
  renderBlankUniverses,
  renderDmxUniverses,
  type DmxPatch,
  type DmxRenderInput,
  type LaserSafetyChannel,
} from '@xpscapes/plugins/dmx'
import { EMPTY_DMX_PATCH } from '../_domain/default-patch.ts'

export type DmxRemoteProtocol = 'artnet' | 'sacn'

export type DmxRemoteConfig = {
  enabled: boolean
  protocol: DmxRemoteProtocol
  host: string
  port: number
  universeOffset: number
  laserSafetyChannels: LaserSafetyChannel[]
}

export type DmxRemoteStatus = {
  config: DmxRemoteConfig
  activeUniverses: number[]
  framesSent: number
  packetsSent: number
  lastFrameAt: number | null
  blackoutActive: boolean
  watchdogTripped: boolean
  watchdogTrips: number
  lastError: string | null
  closed: boolean
}

export type DmxSenderStats = {
  sentFrames: number
  droppedFrames: number
  inFlight: boolean
  streaming: boolean
  running: boolean
  fps: number
}

export type DmxSenderOptions = {
  getPatch?: () => DmxPatch
  getFrameInput: () => DmxRenderInput
  framesEndpoint?: string
  blackoutEndpoint?: string
  statusEndpoint?: string
  configEndpoint?: string
  fetchImpl?: typeof fetch
  onFrame?: (universes: Map<number, Uint8Array>, patch: DmxPatch, input: DmxRenderInput) => void
  onError?: (message: string | null) => void
}

/**
 * Browser-side 35 Hz DMX frame loop. Renders fixtures via `@xpscapes/plugins/dmx`,
 * updates the local 168-zone monitor, and transmits binary frame batches to
 * `PUT /live/dmx/frames` using strict drop-oldest single-flight backpressure so
 * slow responses never cause HTTP request pile-up.
 */
export class DmxSender {
  private readonly getPatch: () => DmxPatch
  private readonly getFrameInput: () => DmxRenderInput
  private readonly framesEndpoint: string
  private readonly blackoutEndpoint: string
  private readonly statusEndpoint: string
  private readonly configEndpoint: string
  private readonly fetchImpl: typeof fetch
  private readonly onFrame:
    | ((universes: Map<number, Uint8Array>, patch: DmxPatch, input: DmxRenderInput) => void)
    | undefined
  private readonly onError: ((message: string | null) => void) | undefined

  private timer: ReturnType<typeof setInterval> | null = null
  private currentFps = 35
  private streaming = false
  private inFlight = false
  private pendingBatch: Uint8Array | null = null
  private sentFrames = 0
  private droppedFrames = 0

  constructor(options: DmxSenderOptions) {
    this.getPatch = options.getPatch ?? (() => EMPTY_DMX_PATCH)
    this.getFrameInput = options.getFrameInput
    this.framesEndpoint = options.framesEndpoint ?? '/live/dmx/frames'
    this.blackoutEndpoint = options.blackoutEndpoint ?? '/live/dmx/blackout'
    this.statusEndpoint = options.statusEndpoint ?? '/live/dmx/status'
    this.configEndpoint = options.configEndpoint ?? '/live/dmx/config'
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
    this.onFrame = options.onFrame
    this.onError = options.onError
  }

  /** Starts the 35 Hz render/send loop (idempotent). */
  start(): void {
    if (this.timer !== null) return
    const patch = this.getPatch()
    this.schedule(patch.fps)
    this.tick()
  }

  /** Stops the render/send loop and clears any queued frame. */
  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.pendingBatch = null
  }

  /** Enables or disables live HTTP streaming to the Node DMX bridge. */
  setStreaming(enabled: boolean): void {
    this.streaming = enabled
    if (!enabled) {
      this.pendingBatch = null
    }
  }

  private schedule(fps: number): void {
    const safeFps = Math.max(1, Math.min(44, Math.round(fps)))
    this.currentFps = safeFps
    if (this.timer !== null) clearInterval(this.timer)
    this.timer = setInterval(() => this.tick(), Math.round(1000 / safeFps))
  }

  /** Renders a single DMX frame, updates monitor callback, and enqueues transmission if streaming. */
  tick(): Map<number, Uint8Array> {
    const patch = this.getPatch()
    if (this.timer !== null && Math.round(patch.fps) !== this.currentFps) {
      this.schedule(patch.fps)
    }

    const input = this.getFrameInput()
    const universes = renderDmxUniverses(patch, input)
    this.onFrame?.(universes, patch, input)

    if (this.streaming && universes.size > 0) {
      const batch = encodeFrameBatch(universes)
      this.enqueue(batch)
    }

    return universes
  }

  private enqueue(batch: Uint8Array): void {
    if (this.inFlight) {
      // Drop-oldest backpressure: keep only the latest unsent frame while one PUT is in flight.
      if (this.pendingBatch !== null) {
        this.droppedFrames += 1
      }
      this.pendingBatch = batch
      return
    }
    void this.dispatch(batch)
  }

  private async dispatch(initialBatch: Uint8Array): Promise<void> {
    this.inFlight = true
    let current: Uint8Array | null = initialBatch

    while (current !== null) {
      try {
        const payload = new Uint8Array(current)
        const response = await this.fetchImpl(this.framesEndpoint, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: payload,
        })
        if (!response.ok) {
          this.onError?.(`DMX bridge rejected frame (${response.status})`)
        } else {
          this.sentFrames += 1
          this.onError?.(null)
        }
      } catch (error) {
        this.onError?.(error instanceof Error ? error.message : String(error))
      }

      if (this.streaming && this.pendingBatch !== null) {
        current = this.pendingBatch
        this.pendingBatch = null
      } else {
        this.pendingBatch = null
        current = null
      }
    }

    this.inFlight = false
  }

  /** Immediately updates monitor to blank and requests server-side blackout across all active universes. */
  async sendBlackout(): Promise<void> {
    this.pendingBatch = null
    const patch = this.getPatch()
    const blank = renderBlankUniverses(patch)
    const input = this.getFrameInput()
    this.onFrame?.(blank, patch, {
      ...input,
      controls: { ...input.controls, dmxBlackout: true },
    })

    try {
      const response = await this.fetchImpl(this.blackoutEndpoint, { method: 'PUT' })
      if (!response.ok) {
        this.onError?.(`DMX blackout failed (${response.status})`)
      } else {
        this.onError?.(null)
      }
    } catch (error) {
      this.onError?.(error instanceof Error ? error.message : String(error))
    }
  }

  /** Queries current status & config from the local Node DMX bridge. */
  async fetchStatus(): Promise<DmxRemoteStatus | null> {
    try {
      const response = await this.fetchImpl(this.statusEndpoint, { method: 'GET' })
      if (!response.ok) return null
      return (await response.json()) as DmxRemoteStatus
    } catch {
      return null
    }
  }

  /** Updates configuration on the local Node DMX bridge. */
  async updateRemoteConfig(partial: Partial<DmxRemoteConfig>): Promise<DmxRemoteStatus | null> {
    try {
      const response = await this.fetchImpl(this.configEndpoint, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(partial),
      })
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        this.onError?.(text || `DMX config error (${response.status})`)
        return null
      }
      this.onError?.(null)
      return (await response.json()) as DmxRemoteStatus
    } catch (error) {
      this.onError?.(error instanceof Error ? error.message : String(error))
      return null
    }
  }

  getStats(): DmxSenderStats {
    return {
      sentFrames: this.sentFrames,
      droppedFrames: this.droppedFrames,
      inFlight: this.inFlight,
      streaming: this.streaming,
      running: this.timer !== null,
      fps: this.currentFps,
    }
  }
}
