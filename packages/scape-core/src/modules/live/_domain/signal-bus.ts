/**
 * Fast, zero-dependency, pure TypeScript in-memory signal bus for 60+ Hz runtime signals.
 *
 * Strictly separates transient runtime signals (audio RMS/bands, MIDI CC/velocity, LFOs,
 * beat phase, onset triggers) from structural `.pal` edits so high-rate modulation never
 * triggers AST recompiles, DOM rebuilds, or disk writes.
 */

export type SignalBusListener = (changed: Readonly<Record<string, number>>, bus: SignalBus) => void
export type SignalKeyListener = (value: number | undefined, prev: number | undefined, name: string) => void

/** A pure scalar operator step applied along a route edge. */
export type SignalRouteOp = (value: number, dtSec: number) => number

export type SignalRoute = {
  /** Optional stable route identifier (auto-generated if omitted). */
  readonly id?: string
  /** Source signal channel name. */
  readonly source: string
  /** One or more target signal channel names (1-to-many fanout). */
  readonly targets: readonly string[]
  /** Optional chain of scalar operators applied in order before fanning out to targets. */
  readonly ops?: readonly SignalRouteOp[]
  /** Whether this route is active (defaults to `true`). */
  readonly enabled?: boolean
}

export type CompiledSignalRoute = {
  readonly id: string
  readonly source: string
  readonly targets: readonly string[]
  readonly ops: readonly SignalRouteOp[]
  readonly enabled: boolean
}

export type ChannelTelemetry = {
  readonly name: string
  readonly value: number
  readonly lastUpdatedMs: number
  readonly peak: number
  readonly rms: number
  /** Smoothly decaying `0..1` activity indicator for animating patchbay cables. */
  readonly active: number
  readonly updates: number
}

export type SignalBusOptions = {
  /** Monotonic millisecond clock (defaults to `performance.now()` or `Date.now()`). */
  readonly clock?: () => number
  /** Half-life in ms for per-channel `peak` decay (default: `300`). */
  readonly peakHalfLifeMs?: number
  /** Half-life in ms for per-channel `active` cable indicator decay (default: `220`). */
  readonly activeHalfLifeMs?: number
  /** Smoothing factor in `(0, 1]` for exponential moving RMS (default: `0.25`). */
  readonly rmsAlpha?: number
  /** Minimum value delta treated as a live change for `active` boost (default: `1e-5`). */
  readonly changeEpsilon?: number
  /**
   * When `true` (default), `set()` / `setMany()` immediately propagate downstream routes
   * registered via `addRoute()`. Set to `false` when driving propagation manually via `propagate()`.
   */
  readonly autoPropagate?: boolean
}

type ChannelState = {
  value: number
  lastUpdatedMs: number
  lastDecayMs: number
  peak: number
  rmsSq: number
  active: number
  updates: number
}

const LN2 = Math.LN2

function defaultClock(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()
}

function decayFactor(elapsedMs: number, halfLifeMs: number): number {
  if (elapsedMs <= 0) return 1
  if (halfLifeMs <= 0) return 0
  return Math.exp((-LN2 * elapsedMs) / halfLifeMs)
}

export class SignalBus {
  private readonly channels = new Map<string, ChannelState>()
  private readonly globalListeners = new Set<SignalBusListener>()
  private readonly keyListeners = new Map<string, Set<SignalKeyListener>>()
  private readonly routeMap = new Map<string, CompiledSignalRoute>()
  private readonly routesBySource = new Map<string, CompiledSignalRoute[]>()
  private topoRoutes: CompiledSignalRoute[] = []
  private nextRouteSeq = 1
  private lastPropagateMs: number | undefined

  private readonly clock: () => number
  private readonly peakHalfLifeMs: number
  private readonly activeHalfLifeMs: number
  private readonly rmsAlpha: number
  private readonly changeEpsilon: number
  private readonly autoPropagate: boolean

  constructor(options: SignalBusOptions = {}) {
    this.clock = options.clock ?? defaultClock
    this.peakHalfLifeMs = options.peakHalfLifeMs ?? 300
    this.activeHalfLifeMs = options.activeHalfLifeMs ?? 220
    this.rmsAlpha = Math.max(1e-4, Math.min(1, options.rmsAlpha ?? 0.25))
    this.changeEpsilon = Math.max(0, options.changeEpsilon ?? 1e-5)
    this.autoPropagate = options.autoPropagate ?? true
  }

  /** Number of channels currently stored in the bus. */
  get size(): number {
    return this.channels.size
  }

  /** Sets a single transient signal channel. Ignores non-finite numbers safely. */
  set(name: string, value: number, nowMs?: number): void {
    if (!Number.isFinite(value)) return
    const ts = nowMs ?? this.clock()
    const changed: Record<string, number> = Object.create(null)
    this.writeChannel(name, value, ts, changed)
    if (this.autoPropagate && this.routeMap.size > 0) {
      this.propagateFrom([name], ts, changed)
    }
    this.notifyGlobal(changed)
  }

  /** Sets multiple transient signal channels in a single batched notification. */
  setMany(record: Readonly<Record<string, number>>, nowMs?: number): void {
    const ts = nowMs ?? this.clock()
    const changed: Record<string, number> = Object.create(null)
    const touched: string[] = []
    for (const key of Object.keys(record)) {
      const value = record[key]
      if (value === undefined || !Number.isFinite(value)) continue
      this.writeChannel(key, value, ts, changed)
      touched.push(key)
    }
    if (touched.length === 0) return
    if (this.autoPropagate && this.routeMap.size > 0) {
      this.propagateFrom(touched, ts, changed)
    }
    this.notifyGlobal(changed)
  }

  /** Reads a channel's current value, or `undefined` if unset. */
  get(name: string): number | undefined
  /** Reads a channel's current value, or `fallback` if unset. */
  get(name: string, fallback: number): number
  get(name: string, fallback?: number): number | undefined {
    const state = this.channels.get(name)
    return state === undefined ? fallback : state.value
  }

  /** Returns `true` when the named channel currently has a value. */
  has(name: string): boolean {
    return this.channels.has(name)
  }

  /** Lists all active channel names. */
  keys(): string[] {
    return [...this.channels.keys()]
  }

  /** Clears a single channel (or all channels when `name` is omitted). */
  clear(name?: string): void {
    if (name !== undefined) {
      const prev = this.channels.get(name)
      if (!prev) return
      this.channels.delete(name)
      this.notifyKey(name, undefined, prev.value)
      return
    }
    const previous = [...this.channels.entries()]
    this.channels.clear()
    for (const [key, state] of previous) {
      this.notifyKey(key, undefined, state.value)
    }
  }

  /** Returns a plain shallow snapshot of all current channel values. */
  snapshot(): Record<string, number> {
    const out: Record<string, number> = {}
    for (const [key, state] of this.channels) {
      out[key] = state.value
    }
    return out
  }

  /** Subscribes to batched signal updates. Returns an unsubscribe function. */
  subscribe(fn: SignalBusListener): () => void {
    this.globalListeners.add(fn)
    return () => {
      this.globalListeners.delete(fn)
    }
  }

  /** Subscribes to updates for one exact channel name with zero cross-talk. */
  subscribeKey(name: string, fn: SignalKeyListener): () => void {
    let bucket = this.keyListeners.get(name)
    if (!bucket) {
      bucket = new Set()
      this.keyListeners.set(name, bucket)
    }
    bucket.add(fn)
    return () => {
      const current = this.keyListeners.get(name)
      if (!current) return
      current.delete(fn)
      if (current.size === 0) this.keyListeners.delete(name)
    }
  }

  /**
   * Returns current activity telemetry for a channel with peak/activity decay
   * evaluated up to `nowMs`. Returns `undefined` when the channel is unset.
   */
  telemetry(name: string, nowMs?: number): ChannelTelemetry | undefined {
    const state = this.channels.get(name)
    if (!state) return undefined
    const ts = nowMs ?? this.clock()
    this.decayChannel(state, ts)
    return {
      name,
      value: state.value,
      lastUpdatedMs: state.lastUpdatedMs,
      peak: state.peak,
      rms: Math.sqrt(Math.max(0, state.rmsSq)),
      active: state.active,
      updates: state.updates,
    }
  }

  /** Returns decayed telemetry for every channel currently in the bus. */
  telemetrySnapshot(nowMs?: number): Record<string, ChannelTelemetry> {
    const ts = nowMs ?? this.clock()
    const out: Record<string, ChannelTelemetry> = {}
    for (const name of this.channels.keys()) {
      const info = this.telemetry(name, ts)
      if (info) out[name] = info
    }
    return out
  }

  /** Advances peak/active decay across all channels to `nowMs`. */
  tickDecay(nowMs?: number): void {
    const ts = nowMs ?? this.clock()
    for (const state of this.channels.values()) {
      this.decayChannel(state, ts)
    }
  }

  /**
   * Registers a 1-to-many signal fanout route (`source` → optional operator chain → `targets`).
   * Rejects duplicate route IDs, empty target lists, self-loops, and cycles.
   */
  addRoute(route: SignalRoute): string {
    const id = route.id ?? `route:${this.nextRouteSeq++}`
    if (this.routeMap.has(id)) {
      throw new Error(`SignalBus route "${id}" already exists.`)
    }
    if (!route.source) {
      throw new Error('SignalBus route requires a non-empty source channel name.')
    }
    const targets = [...new Set(route.targets.filter((t) => t.length > 0))]
    if (targets.length === 0) {
      throw new Error(`SignalBus route "${id}" requires at least one target channel.`)
    }
    if (targets.includes(route.source)) {
      throw new Error(`SignalBus route "${id}" creates a direct cycle on "${route.source}".`)
    }

    const compiled: CompiledSignalRoute = {
      id,
      source: route.source,
      targets,
      ops: route.ops ? [...route.ops] : [],
      enabled: route.enabled ?? true,
    }

    this.routeMap.set(id, compiled)
    try {
      this.rebuildRouteIndex()
    } catch (error) {
      this.routeMap.delete(id)
      this.rebuildRouteIndex()
      throw error
    }
    return id
  }

  /** Removes a registered signal route by ID. */
  removeRoute(id: string): boolean {
    if (!this.routeMap.delete(id)) return false
    this.rebuildRouteIndex()
    return true
  }

  /** Enables or disables a registered route by ID. */
  setRouteEnabled(id: string, enabled: boolean): boolean {
    const route = this.routeMap.get(id)
    if (!route) return false
    this.routeMap.set(id, { ...route, enabled })
    this.rebuildRouteIndex()
    return true
  }

  /** Lists all registered routes in deterministic topological order. */
  routes(): readonly CompiledSignalRoute[] {
    return this.topoRoutes
  }

  /**
   * Evaluates all enabled routes in topological order and writes fanned-out values into the bus.
   * Useful on frame ticks when routes contain time-dependent operators or when `autoPropagate` is `false`.
   */
  propagate(dtSec?: number, nowMs?: number): void {
    if (this.topoRoutes.length === 0) return
    const ts = nowMs ?? this.clock()
    const dt = dtSec ?? (this.lastPropagateMs === undefined ? 0 : Math.max(0, (ts - this.lastPropagateMs) / 1000))
    this.lastPropagateMs = ts

    const changed: Record<string, number> = Object.create(null)
    for (const route of this.topoRoutes) {
      if (!route.enabled) continue
      const srcState = this.channels.get(route.source)
      if (!srcState) continue
      let val = srcState.value
      for (const op of route.ops) {
        val = op(val, dt)
        if (!Number.isFinite(val)) break
      }
      if (!Number.isFinite(val)) continue
      for (const target of route.targets) {
        this.writeChannel(target, val, ts, changed)
      }
    }
    this.notifyGlobal(changed)
  }

  private writeChannel(name: string, value: number, nowMs: number, changed: Record<string, number>): void {
    const existing = this.channels.get(name)
    let prevValue: number | undefined
    if (!existing) {
      const mag = Math.abs(value)
      this.channels.set(name, {
        value,
        lastUpdatedMs: nowMs,
        lastDecayMs: nowMs,
        peak: mag,
        rmsSq: value * value,
        active: mag > this.changeEpsilon ? 1 : 0.25,
        updates: 1,
      })
    } else {
      prevValue = existing.value
      this.decayChannel(existing, nowMs)
      const delta = Math.abs(value - existing.value)
      const mag = Math.abs(value)
      existing.value = value
      existing.lastUpdatedMs = nowMs
      existing.lastDecayMs = nowMs
      existing.peak = Math.max(existing.peak, mag)
      existing.rmsSq = existing.rmsSq * (1 - this.rmsAlpha) + value * value * this.rmsAlpha
      const impulse = delta > this.changeEpsilon ? 1 : Math.min(1, mag)
      existing.active = Math.max(existing.active, impulse)
      existing.updates += 1
    }
    changed[name] = value
    this.notifyKey(name, value, prevValue)
  }

  private decayChannel(state: ChannelState, nowMs: number): void {
    const elapsed = nowMs - state.lastDecayMs
    if (elapsed <= 0) return
    state.peak *= decayFactor(elapsed, this.peakHalfLifeMs)
    state.active *= decayFactor(elapsed, this.activeHalfLifeMs)
    if (state.peak < 1e-6) state.peak = 0
    if (state.active < 1e-4) state.active = 0
    state.lastDecayMs = nowMs
  }

  private notifyKey(name: string, value: number | undefined, prev: number | undefined): void {
    const bucket = this.keyListeners.get(name)
    if (!bucket || bucket.size === 0) return
    for (const fn of bucket) {
      fn(value, prev, name)
    }
  }

  private notifyGlobal(changed: Record<string, number>): void {
    if (this.globalListeners.size === 0) return
    for (const _ in changed) {
      for (const fn of this.globalListeners) {
        fn(changed, this)
      }
      return
    }
  }

  private propagateFrom(sources: readonly string[], nowMs: number, changed: Record<string, number>): void {
    const dt = this.lastPropagateMs === undefined ? 0 : Math.max(0, (nowMs - this.lastPropagateMs) / 1000)
    this.lastPropagateMs = nowMs
    const dirty = new Set<string>(sources)
    for (const route of this.topoRoutes) {
      if (!route.enabled || !dirty.has(route.source)) continue
      const srcState = this.channels.get(route.source)
      if (!srcState) continue
      let val = srcState.value
      for (const op of route.ops) {
        val = op(val, dt)
        if (!Number.isFinite(val)) break
      }
      if (!Number.isFinite(val)) continue
      for (const target of route.targets) {
        this.writeChannel(target, val, nowMs, changed)
        dirty.add(target)
      }
    }
  }

  private rebuildRouteIndex(): void {
    this.routesBySource.clear()
    const nodes = new Set<string>()
    const adj = new Map<string, Set<string>>()
    const inDegree = new Map<string, number>()

    const ensureNode = (n: string) => {
      if (!nodes.has(n)) {
        nodes.add(n)
        adj.set(n, new Set())
        inDegree.set(n, 0)
      }
    }

    for (const route of this.routeMap.values()) {
      ensureNode(route.source)
      const list = this.routesBySource.get(route.source) ?? []
      list.push(route)
      this.routesBySource.set(route.source, list)
      for (const target of route.targets) {
        ensureNode(target)
        const neighbors = adj.get(route.source)!
        if (!neighbors.has(target)) {
          neighbors.add(target)
          inDegree.set(target, (inDegree.get(target) ?? 0) + 1)
        }
      }
    }

    // Kahn's algorithm for cycle rejection and deterministic topological ordering.
    const queue: string[] = []
    for (const [node, deg] of inDegree) {
      if (deg === 0) queue.push(node)
    }
    const order: string[] = []
    for (let head = 0; head < queue.length; head++) {
      const node = queue[head]!
      order.push(node)
      for (const next of adj.get(node) ?? []) {
        const deg = (inDegree.get(next) ?? 0) - 1
        inDegree.set(next, deg)
        if (deg === 0) queue.push(next)
      }
    }

    if (order.length !== nodes.size) {
      const stuck = [...nodes].filter((n) => (inDegree.get(n) ?? 0) > 0).toSorted()
      throw new Error(`SignalBus route graph contains a cycle involving: ${stuck.join(', ')}.`)
    }

    const orderedRoutes: CompiledSignalRoute[] = []
    for (const node of order) {
      const list = this.routesBySource.get(node)
      if (list) orderedRoutes.push(...list)
    }
    this.topoRoutes = orderedRoutes
  }
}
