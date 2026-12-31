import type { SignalBus } from '../../scape-core/src/modules/live/_domain/signal-bus.ts'
import { createSignalCell, type SignalOpId } from './ops.ts'
import type { AudioFrameState, MidiFrameState, SignalCell, SignalContext } from './types.ts'

export type SignalOpSpec = {
  readonly op: SignalOpId | (string & {})
  readonly params?: Readonly<Record<string, unknown>>
}

export type SignalRouteSpec = {
  /** Optional stable route identifier (auto-generated if omitted). */
  readonly id?: string
  /** Primary source signal channel name (or generator source name for `sig/lfo`, `sig/band`, `sig/midi`). */
  readonly source: string
  /** Optional additional source channels read by multi-input operators (e.g. `sig/mix`). */
  readonly sources?: readonly string[]
  /** Optional trigger channel name routed into `ctx.trigger` for `sig/sample-hold`. */
  readonly trigger?: string
  /** Ordered chain of signal operators applied sequentially. */
  readonly ops?: readonly SignalOpSpec[]
  /** One or more target signal channel names (1-to-many fanout). */
  readonly targets: readonly string[]
  /** Whether the route is active (default: `true`). */
  readonly enabled?: boolean
  /** Post-chain linear gain multiplier (default: `1`). */
  readonly gain?: number
  /** Post-chain constant offset (default: `0`). */
  readonly offset?: number
}

/**
 * Composable sequential chain of stateful `sig/*` cells.
 * Pre-allocates all cells at construction so `step()` performs zero allocations.
 */
export class SignalChain {
  private readonly cells: readonly SignalCell[]

  constructor(specs: readonly SignalOpSpec[]) {
    this.cells = specs.map((spec) => createSignalCell(spec.op, spec.params))
  }

  get length(): number {
    return this.cells.length
  }

  step(input: number, ctx: SignalContext): number {
    let value = input
    const cells = this.cells
    for (let i = 0; i < cells.length; i++) {
      value = cells[i]!.step(value, ctx)
    }
    return value
  }

  reset(): void {
    const cells = this.cells
    for (let i = 0; i < cells.length; i++) {
      cells[i]!.reset()
    }
  }
}

type MutableSignalContext = {
  dt: number
  beatPhase: number
  barPhase: number
  bpm: number
  playing: boolean
  audio: AudioFrameState | undefined
  midi: MidiFrameState | undefined
  channels: Record<string, number>
  trigger: number | undefined
  nowMs: number | undefined
}

type CompiledNode = {
  readonly id: string
  readonly source: string
  readonly trigger: string | undefined
  readonly cells: readonly SignalCell[]
  readonly targets: readonly string[]
  readonly enabled: boolean
  readonly gain: number
  readonly offset: number
}

/**
 * Compiles declarative signal routes into a topologically sorted DAG evaluator.
 *
 * Guarantees:
 * - 1-to-many fanout and multi-hop DAG chaining in a single pass
 * - Deterministic cycle rejection at compile time
 * - Zero heap allocations in the hot `step(ctx, bus)` loop
 * - Clean writes into a `SignalBus`
 */
export class SignalGraph {
  private readonly nodes: readonly CompiledNode[]
  private readonly readKeys: readonly string[]
  private readonly scratchChannels: Record<string, number>
  private readonly scratchCtx: MutableSignalContext

  constructor(routes: readonly SignalRouteSpec[]) {
    const seenIds = new Set<string>()
    const rawNodes: {
      id: string
      source: string
      inputs: string[]
      trigger: string | undefined
      cells: SignalCell[]
      targets: string[]
      enabled: boolean
      gain: number
      offset: number
    }[] = []

    const allReadKeys = new Set<string>()

    for (let i = 0; i < routes.length; i++) {
      const spec = routes[i]!
      const id = spec.id ?? `route:${i + 1}`
      if (seenIds.has(id)) {
        throw new Error(`Duplicate SignalGraph route id "${id}".`)
      }
      seenIds.add(id)

      if (!spec.source) {
        throw new Error(`SignalGraph route "${id}" requires a non-empty source channel.`)
      }
      const targets = [...new Set(spec.targets.filter((t) => t.length > 0))]
      if (targets.length === 0) {
        throw new Error(`SignalGraph route "${id}" requires at least one target channel.`)
      }

      const inputs = new Set<string>([spec.source])
      if (spec.sources) {
        for (const s of spec.sources) {
          if (s.length > 0) inputs.add(s)
        }
      }
      if (spec.trigger && spec.trigger.length > 0) {
        inputs.add(spec.trigger)
      }
      // Also inspect `sig/mix` (`channels`, `secondary`) and `sig/sample-hold` (`trigger`) params for DAG edges.
      if (spec.ops) {
        for (const opSpec of spec.ops) {
          const params = opSpec.params
          if (!params) continue
          if (Array.isArray(params.channels)) {
            for (const ch of params.channels) {
              if (typeof ch === 'string' && ch.length > 0) inputs.add(ch)
            }
          }
          if (typeof params.secondary === 'string' && params.secondary.length > 0) {
            inputs.add(params.secondary)
          }
          if (typeof params.trigger === 'string' && params.trigger.length > 0) {
            inputs.add(params.trigger)
          }
        }
      }

      for (const target of targets) {
        if (inputs.has(target)) {
          throw new Error(`SignalGraph route "${id}" creates a direct cycle on "${target}".`)
        }
      }

      const cells = (spec.ops ?? []).map((opSpec) => createSignalCell(opSpec.op, opSpec.params))
      for (const key of inputs) allReadKeys.add(key)

      rawNodes.push({
        id,
        source: spec.source,
        inputs: [...inputs],
        trigger: spec.trigger && spec.trigger.length > 0 ? spec.trigger : undefined,
        cells,
        targets,
        enabled: spec.enabled ?? true,
        gain: spec.gain ?? 1,
        offset: spec.offset ?? 0,
      })
    }

    // Topological sort over route nodes via Kahn's algorithm:
    // If route A writes channel X and route B reads channel X, A must execute before B.
    const writersByChannel = new Map<string, number[]>()
    for (let i = 0; i < rawNodes.length; i++) {
      for (const target of rawNodes[i]!.targets) {
        let list = writersByChannel.get(target)
        if (!list) {
          list = []
          writersByChannel.set(target, list)
        }
        list.push(i)
      }
    }

    const adj: Set<number>[] = rawNodes.map(() => new Set<number>())
    const inDegree = new Int32Array(rawNodes.length)

    for (let b = 0; b < rawNodes.length; b++) {
      for (const input of rawNodes[b]!.inputs) {
        const writers = writersByChannel.get(input)
        if (!writers) continue
        for (const a of writers) {
          if (a === b) {
            throw new Error(`SignalGraph route "${rawNodes[a]!.id}" creates a self-cycle on "${input}".`)
          }
          if (!adj[a]!.has(b)) {
            adj[a]!.add(b)
            inDegree[b] = (inDegree[b] ?? 0) + 1
          }
        }
      }
    }

    const queue: number[] = []
    for (let i = 0; i < rawNodes.length; i++) {
      if (inDegree[i] === 0) queue.push(i)
    }

    const sorted: CompiledNode[] = []
    for (let head = 0; head < queue.length; head++) {
      const idx = queue[head]!
      const node = rawNodes[idx]!
      sorted.push({
        id: node.id,
        source: node.source,
        trigger: node.trigger,
        cells: node.cells,
        targets: node.targets,
        enabled: node.enabled,
        gain: node.gain,
        offset: node.offset,
      })
      for (const next of adj[idx]!) {
        const deg = (inDegree[next] ?? 0) - 1
        inDegree[next] = deg
        if (deg === 0) queue.push(next)
      }
    }

    if (sorted.length !== rawNodes.length) {
      const stuck = rawNodes
        .filter((_, idx) => (inDegree[idx] ?? 0) > 0)
        .map((n) => n.id)
        .toSorted()
      throw new Error(`SignalGraph contains a cycle involving routes: ${stuck.join(', ')}.`)
    }

    this.nodes = sorted
    this.readKeys = [...allReadKeys]

    // Pre-allocate scratch channel map and reusable evaluation context so step() is allocation-free.
    const scratchChannels: Record<string, number> = Object.create(null)
    for (const key of this.readKeys) scratchChannels[key] = 0
    for (const node of sorted) {
      for (const target of node.targets) scratchChannels[target] = 0
    }
    this.scratchChannels = scratchChannels
    this.scratchCtx = {
      dt: 0,
      beatPhase: 0,
      barPhase: 0,
      bpm: 120,
      playing: false,
      audio: undefined,
      midi: undefined,
      channels: scratchChannels,
      trigger: undefined,
      nowMs: undefined,
    }
  }

  /** Number of compiled routes in the graph. */
  get size(): number {
    return this.nodes.length
  }

  /** Returns compiled route IDs in deterministic topological execution order. */
  order(): readonly string[] {
    return this.nodes.map((n) => n.id)
  }

  /**
   * Evaluates every enabled route in topological order and writes fanned-out target values
   * directly into `bus`. Performs zero heap allocations inside the hot loop.
   */
  step(ctx: SignalContext, bus: SignalBus): void {
    const nodes = this.nodes
    const readKeys = this.readKeys
    const scratch = this.scratchChannels
    const sCtx = this.scratchCtx

    // Sync input channel snapshot from bus + optional ctx.channels override.
    const ctxChannels = ctx.channels
    for (let i = 0; i < readKeys.length; i++) {
      const key = readKeys[i]!
      const fromBus = bus.get(key)
      if (fromBus !== undefined) {
        scratch[key] = fromBus
      } else if (ctxChannels !== undefined && Object.hasOwn(ctxChannels, key)) {
        scratch[key] = ctxChannels[key]!
      } else {
        scratch[key] = 0
      }
    }

    sCtx.dt = ctx.dt
    sCtx.beatPhase = ctx.beatPhase
    sCtx.barPhase = ctx.barPhase
    sCtx.bpm = ctx.bpm
    sCtx.playing = ctx.playing
    sCtx.audio = ctx.audio
    sCtx.midi = ctx.midi
    sCtx.nowMs = ctx.nowMs

    const nowMs = ctx.nowMs
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!
      if (!node.enabled) continue

      let val = scratch[node.source] ?? 0
      sCtx.trigger = node.trigger !== undefined ? (scratch[node.trigger] ?? 0) : ctx.trigger

      const cells = node.cells
      for (let j = 0; j < cells.length; j++) {
        val = cells[j]!.step(val, sCtx)
      }

      val = val * node.gain + node.offset
      if (!Number.isFinite(val)) continue

      const targets = node.targets
      for (let k = 0; k < targets.length; k++) {
        const target = targets[k]!
        scratch[target] = val
        bus.set(target, val, nowMs)
      }
    }
  }

  /** Resets all stateful operator cells across all routes. */
  reset(): void {
    const nodes = this.nodes
    for (let i = 0; i < nodes.length; i++) {
      const cells = nodes[i]!.cells
      for (let j = 0; j < cells.length; j++) {
        cells[j]!.reset()
      }
    }
  }
}
