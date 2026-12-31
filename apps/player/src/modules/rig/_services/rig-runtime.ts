/**
 * Zero-disk-write 60 Hz Rig Runtime connecting `LiveEnv`, `SignalBus`, and `SignalGraph`.
 *
 * - Reads `content/rig.pal` (`env.text('rig')`) on startup and whenever `'rig'` changes structurally.
 * - Saves to `env.set('rig', serializeRigPal(rig))` strictly on explicit user patch edits — NEVER on 60 Hz ticks.
 * - Evaluates every enabled cable's CHOP chain in `step(frame)` and applies live values via
 *   `env.setLiveSignal(target, value)` (zero disk writes, zero shader recompiles, zero DOM rebuilds).
 * - Cleans up orphaned targets via `env.clearLiveSignal(target)` when cables are removed or disabled.
 * - Exposes genuine per-source, per-cable, and per-target telemetry directly from `SignalBus.telemetry()`.
 */

import {
  SignalGraph,
  type AudioFrameState,
  type MidiFrameState,
  type SignalContext,
  type SignalRouteSpec,
} from '@xpscapes/plugins/signals'
import { SignalBus, type ChannelTelemetry } from '@xpscapes/scape-core/live/signal-bus'
import { listSignalTargets, type LiveEnv } from '../../studio/live/env.ts'
import {
  EMPTY_RIG,
  addPatch as appendPatch,
  listBuiltInSources,
  parseRigPal,
  removePatch as deletePatch,
  serializeRigPal,
  updatePatch as modifyPatch,
  type RigDocument,
  type RigPatch,
  type RigPatchInput,
  type RigSourceDescriptor,
} from '../_domain/rig-pal.ts'

export type RigEnv = Pick<
  LiveEnv,
  'text' | 'set' | 'onChange' | 'setLiveSignal' | 'clearLiveSignal' | 'names' | 'number'
>

export type RigLevelsInput = {
  readonly rms?: number
  readonly low?: number
  readonly mid?: number
  readonly high?: number
  readonly kick?: number
  readonly clap?: number
  readonly hat?: number
  readonly kickHit?: boolean
  readonly clapHit?: boolean
  readonly hatHit?: boolean
  readonly onset?: number
  readonly channels?: Readonly<Record<string, number>>
  readonly spectrum?: ArrayLike<number>
  readonly sampleRate?: number
  readonly fftSize?: number
}

export type RigFrame = {
  readonly dt: number
  readonly levels?: RigLevelsInput | null
  readonly beatPhase?: number
  readonly barPhase?: number
  readonly bpm?: number
  readonly playing?: boolean
  readonly midi?: MidiFrameState | null
  readonly nowMs?: number
}

export type PortTelemetry = {
  readonly id: string
  readonly value: number
  readonly rms: number
  readonly peak: number
  /** Real decaying `0..1` activity level sourced directly from `SignalBus.telemetry()`. */
  readonly active: number
  readonly updates: number
}

export type CableTelemetry = PortTelemetry & {
  readonly from: string
  readonly to: string
  readonly enabled: boolean
}

export type RigTelemetry = {
  readonly sources: Readonly<Record<string, PortTelemetry>>
  readonly cables: Readonly<Record<string, CableTelemetry>>
  readonly targets: Readonly<Record<string, PortTelemetry>>
}

export type RigRuntimeOptions = {
  /** Optional custom `SignalBus` instance (created internally if omitted). */
  readonly bus?: SignalBus
  /** Optional deterministic millisecond clock for `SignalBus` telemetry decay. */
  readonly clock?: () => number
}

type CompiledTargetSum = {
  readonly target: string
  readonly cableChannels: readonly string[]
}

const CABLE_PREFIX = '__rig/cable/'
const SILENCE_EPS = 1e-5

function cableChannelOf(patchId: string): string {
  return `${CABLE_PREFIX}${patchId}`
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value
}

function normalizeMidi01(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return 0
  return raw > 1 ? clamp01(raw / 127) : clamp01(raw)
}

function normalizeMidiBend(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return 0
  if (raw >= -1 && raw <= 1) return raw
  return Math.max(-1, Math.min(1, (raw - 8192) / 8192))
}

function toPortTelemetry(id: string, info: ChannelTelemetry | undefined): PortTelemetry {
  if (!info) {
    return { id, value: 0, rms: 0, peak: 0, active: 0, updates: 0 }
  }
  const silent = info.peak <= SILENCE_EPS && Math.abs(info.value) <= SILENCE_EPS
  return {
    id,
    value: info.value,
    rms: info.rms,
    peak: info.peak,
    active: silent ? 0 : clamp01(info.active),
    updates: info.updates,
  }
}

export class RigRuntime {
  private readonly env: RigEnv
  private readonly bus: SignalBus
  private readonly customClock: (() => number) | undefined
  private readonly listeners = new Set<(rig: RigDocument) => void>()
  private readonly discoveredSources = new Set<string>()

  private rig: RigDocument = EMPTY_RIG
  private graph: SignalGraph = new SignalGraph([])
  private compiledTargets: CompiledTargetSum[] = []
  private activeTargets = new Set<string>()
  private activeCableChannels = new Set<string>()
  private lastSavedText: string | undefined
  private lastNowMs = 0
  private lastBpm = 0
  private disposed = false

  // Reusable scratch objects for zero-allocation 60 Hz frame stepping.
  private readonly scratchAudio: {
    spectrum?: ArrayLike<number>
    sampleRate?: number
    fftSize?: number
    rms?: number
  } = {}
  private readonly scratchCtx: {
    dt: number
    beatPhase: number
    barPhase: number
    bpm: number
    playing: boolean
    audio?: AudioFrameState
    midi?: MidiFrameState
    nowMs: number
  } = {
    dt: 0,
    beatPhase: 0,
    barPhase: 0,
    bpm: 120,
    playing: false,
    nowMs: 0,
  }

  constructor(env: RigEnv, options: RigRuntimeOptions = {}) {
    this.env = env
    this.customClock = options.clock
    this.bus =
      options.bus ??
      new SignalBus({
        autoPropagate: false,
        clock: () => this.currentNowMs(),
      })

    this.reloadFromEnv()
    this.env.onChange((name) => {
      if (this.disposed || name !== 'rig') return
      const text = this.env.text('rig')
      if (text !== undefined && text === this.lastSavedText) return
      this.reloadFromEnv()
    })
  }

  private currentNowMs(): number {
    return this.customClock ? this.customClock() : this.lastNowMs
  }

  getRig(): RigDocument {
    return this.rig
  }

  getBus(): SignalBus {
    return this.bus
  }

  getErrors(): readonly string[] {
    return this.rig.errors ?? []
  }

  /** Lists all built-in sources plus any dynamically discovered audio channels and MIDI CCs. */
  listSources(): RigSourceDescriptor[] {
    return listBuiltInSources([...this.discoveredSources])
  }

  /** Lists every routable Scape target (`control/*`, `look/*`, `sound/*`, and `tempo` when present). */
  listTargets(): string[] {
    const targets = listSignalTargets(this.env)
    if (this.env.text('tempo') !== undefined && !targets.includes('tempo')) {
      targets.push('tempo')
      targets.sort()
    }
    return targets
  }

  /** Subscribes to structural `rig.pal` changes (user edits or disk reloads). */
  onChange(listener: (rig: RigDocument) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Re-parses `content/rig.pal` from `LiveEnv` and recompiles the live `SignalGraph`. */
  reloadFromEnv(): void {
    const raw = this.env.text('rig')
    this.lastSavedText = raw
    const parsed = raw ? parseRigPal(raw) : EMPTY_RIG
    this.applyRig(parsed, false)
  }

  /** Replaces the active `RigDocument`, recompiles the graph, and persists to `rig.pal` by default. */
  setRig(rig: RigDocument, options: { persist?: boolean } = {}): void {
    this.applyRig(rig, options.persist !== false)
  }

  /** Adds a new patch cable and persists `content/rig.pal`. */
  addPatch(patch: RigPatchInput): RigPatch {
    const next = appendPatch(this.rig, patch)
    const created = next.patches[next.patches.length - 1]!
    this.applyRig(next, true)
    return created
  }

  /** Removes an existing patch cable by ID, clearing its target live signal if orphaned, and persists `rig.pal`. */
  removePatch(id: string): boolean {
    const next = deletePatch(this.rig, id)
    if (next === this.rig) return false
    this.applyRig(next, true)
    return true
  }

  /** Updates an existing patch cable by ID (CHOP ops, enabled state, weight, endpoints) and persists `rig.pal`. */
  updatePatch(id: string, patch: Partial<Omit<RigPatch, 'id'>>): RigPatch | undefined {
    const next = modifyPatch(this.rig, id, patch)
    if (next === this.rig) return undefined
    this.applyRig(next, true)
    return next.patches.find((p) => p.id === id)
  }

  private applyRig(nextRig: RigDocument, persist: boolean): void {
    this.rig = nextRig
    this.compileGraph(nextRig)

    if (persist) {
      const serialized = serializeRigPal(nextRig)
      this.lastSavedText = serialized
      this.env.set('rig', serialized)
    }

    for (const listener of this.listeners) {
      listener(this.rig)
    }
  }

  private compileGraph(rig: RigDocument): void {
    const routeSpecs: SignalRouteSpec[] = []
    const cablesByTarget = new Map<string, string[]>()
    const nextCableChannels = new Set<string>()
    const nextTargets = new Set<string>()

    for (const patch of rig.patches) {
      if (!patch.enabled) continue
      const cableCh = cableChannelOf(patch.id)
      nextCableChannels.add(cableCh)
      nextTargets.add(patch.to)

      routeSpecs.push({
        id: patch.id,
        source: patch.from,
        ops: patch.ops.map((op) => ({ op: op.op, params: op.params })),
        targets: [cableCh],
        enabled: true,
        gain: patch.weight ?? 1,
        offset: 0,
      })

      let list = cablesByTarget.get(patch.to)
      if (!list) {
        list = []
        cablesByTarget.set(patch.to, list)
      }
      list.push(cableCh)
    }

    // Clear live signals for any target no longer driven by an enabled patch.
    for (const prevTarget of this.activeTargets) {
      if (!nextTargets.has(prevTarget)) {
        this.env.clearLiveSignal(prevTarget)
        this.bus.clear(prevTarget)
      }
    }

    // Clear stale cable telemetry channels.
    for (const prevCable of this.activeCableChannels) {
      if (!nextCableChannels.has(prevCable)) {
        this.bus.clear(prevCable)
      }
    }

    this.activeTargets = nextTargets
    this.activeCableChannels = nextCableChannels
    this.compiledTargets = [...cablesByTarget.entries()].map(([target, cableChannels]) => ({
      target,
      cableChannels,
    }))

    try {
      this.graph = new SignalGraph(routeSpecs)
    } catch {
      // Defensive fallback: if an unexpected cycle or invalid op slips through, isolate cleanly.
      this.graph = new SignalGraph([])
      for (const target of this.activeTargets) {
        this.env.clearLiveSignal(target)
      }
      this.compiledTargets = []
      this.activeTargets.clear()
    }
  }

  private pushSource(channel: string, value: number, nowMs: number): void {
    if (!Number.isFinite(value)) return
    // Keep untouched silent channels absent until first real signal so startup telemetry is strictly 0.
    if (Math.abs(value) <= SILENCE_EPS && !this.bus.has(channel)) return
    this.bus.set(channel, value, nowMs)
  }

  /**
   * 60 Hz frame step:
   * 1. Pushes live audio, clock, and MIDI input sources into `SignalBus`.
   * 2. Steps the compiled `SignalGraph` (executing all CHOP chains with zero heap allocations).
   * 3. Sums many-to-1 routes cleanly and writes every active target via `env.setLiveSignal(target, value)`.
   *
   * NEVER writes to disk, NEVER triggers slow `onChange`, and NEVER rebuilds DOM.
   */
  step(frame: RigFrame): void {
    if (this.disposed) return

    const dt = Number.isFinite(frame.dt) && frame.dt > 0 ? frame.dt : 0
    const nowMs =
      frame.nowMs !== undefined ? frame.nowMs : this.customClock ? this.customClock() : this.lastNowMs + dt * 1000
    this.lastNowMs = nowMs

    // 1. Audio Input sources
    const levels = frame.levels
    if (levels) {
      this.pushSource('audio/rms', levels.rms ?? 0, nowMs)
      this.pushSource('audio/low', levels.low ?? 0, nowMs)
      this.pushSource('audio/mid', levels.mid ?? 0, nowMs)
      this.pushSource('audio/high', levels.high ?? 0, nowMs)
      const kick = levels.kick !== undefined ? levels.kick : levels.kickHit ? 1 : 0
      const clap = levels.clap !== undefined ? levels.clap : levels.clapHit ? 1 : 0
      const hat = levels.hat !== undefined ? levels.hat : levels.hatHit ? 1 : 0
      this.pushSource('audio/kick', kick, nowMs)
      this.pushSource('audio/clap', clap, nowMs)
      this.pushSource('audio/hat', hat, nowMs)

      const extra = levels.channels
      if (extra) {
        for (const rawKey in extra) {
          const val = extra[rawKey]
          if (val === undefined || !Number.isFinite(val)) continue
          const channelId = rawKey.startsWith('audio/') ? rawKey : `audio/${rawKey}`
          this.discoveredSources.add(channelId)
          this.pushSource(channelId, val, nowMs)
        }
      }
    } else {
      // Decay any previously active audio channels cleanly toward 0 during silence.
      this.pushSource('audio/rms', 0, nowMs)
      this.pushSource('audio/low', 0, nowMs)
      this.pushSource('audio/mid', 0, nowMs)
      this.pushSource('audio/high', 0, nowMs)
      this.pushSource('audio/kick', 0, nowMs)
      this.pushSource('audio/clap', 0, nowMs)
      this.pushSource('audio/hat', 0, nowMs)
    }

    // 2. Clock & Tempo sources
    const playing = frame.playing === true
    const beatPhase = playing && Number.isFinite(frame.beatPhase) ? frame.beatPhase! : 0
    const barPhase = playing && Number.isFinite(frame.barPhase) ? frame.barPhase! : 0
    const bpm = Number.isFinite(frame.bpm) && frame.bpm! > 0 ? frame.bpm! : 120

    this.pushSource('clock/beat', beatPhase, nowMs)
    this.pushSource('clock/bar', barPhase, nowMs)
    if (playing || (frame.bpm !== undefined && bpm !== this.lastBpm)) {
      this.lastBpm = bpm
      this.pushSource('clock/bpm', bpm, nowMs)
    }

    // 3. MIDI Input sources
    const midi = frame.midi
    if (midi) {
      this.pushSource('midi/note', normalizeMidi01(midi.note), nowMs)
      this.pushSource('midi/vel', normalizeMidi01(midi.velocity), nowMs)
      this.pushSource('midi/bend', normalizeMidiBend(midi.bend), nowMs)

      const cc = midi.cc
      if (cc) {
        for (const rawCc in cc) {
          const val = cc[Number(rawCc)]
          if (val === undefined || !Number.isFinite(val)) continue
          const channelId = `midi/cc-${rawCc}`
          if (rawCc !== '1' && rawCc !== '74') this.discoveredSources.add(channelId)
          this.pushSource(channelId, normalizeMidi01(val), nowMs)
        }
      }
      if (midi.channels) {
        for (const chKey in midi.channels) {
          const chState = midi.channels[Number(chKey)]
          if (!chState?.cc) continue
          for (const rawCc in chState.cc) {
            const val = chState.cc[Number(rawCc)]
            if (val === undefined || !Number.isFinite(val)) continue
            const channelId = `midi/cc-${rawCc}`
            if (rawCc !== '1' && rawCc !== '74') this.discoveredSources.add(channelId)
            this.pushSource(channelId, normalizeMidi01(val), nowMs)
          }
        }
      }
    }

    // 4. Advance peak/activity decay across all channels (including untouched ones).
    this.bus.tickDecay(nowMs)

    if (this.compiledTargets.length === 0) return

    // 5. Evaluate compiled SignalGraph (zero heap allocations).
    const sCtx = this.scratchCtx
    sCtx.dt = dt
    sCtx.beatPhase = Number.isFinite(frame.beatPhase) ? frame.beatPhase! : 0
    sCtx.barPhase = Number.isFinite(frame.barPhase) ? frame.barPhase! : 0
    sCtx.bpm = bpm
    sCtx.playing = playing
    sCtx.nowMs = nowMs
    sCtx.midi = midi ?? undefined

    if (levels && (levels.spectrum !== undefined || levels.rms !== undefined)) {
      this.scratchAudio.spectrum = levels.spectrum
      this.scratchAudio.sampleRate = levels.sampleRate
      this.scratchAudio.fftSize = levels.fftSize
      this.scratchAudio.rms = levels.rms
      sCtx.audio = this.scratchAudio
    } else {
      sCtx.audio = undefined
    }

    this.graph.step(sCtx as SignalContext, this.bus)

    // 6. Write summed/direct target values into SignalBus and LiveEnv (zero disk writes!).
    const targets = this.compiledTargets
    for (let i = 0; i < targets.length; i++) {
      const entry = targets[i]!
      const channels = entry.cableChannels
      let value = 0
      if (channels.length === 1) {
        value = this.bus.get(channels[0]!, 0)
      } else {
        for (let j = 0; j < channels.length; j++) {
          value += this.bus.get(channels[j]!, 0)
        }
      }
      if (!Number.isFinite(value)) continue
      if (Math.abs(value) > SILENCE_EPS || this.bus.has(entry.target)) {
        this.bus.set(entry.target, value, nowMs)
      }
      this.env.setLiveSignal(entry.target, value)
    }
  }

  /**
   * Returns live RMS, peak, value, and decaying `0..1` activity telemetry directly from `SignalBus`
   * for every source port, cable, and target port. Strictly `0` when silent.
   */
  getTelemetry(nowMs = this.currentNowMs()): RigTelemetry {
    const sources: Record<string, PortTelemetry> = {}
    for (const source of this.listSources()) {
      sources[source.id] = toPortTelemetry(source.id, this.bus.telemetry(source.id, nowMs))
    }

    const cables: Record<string, CableTelemetry> = {}
    for (const patch of this.rig.patches) {
      const cableCh = cableChannelOf(patch.id)
      const base = patch.enabled
        ? toPortTelemetry(patch.id, this.bus.telemetry(cableCh, nowMs))
        : { id: patch.id, value: 0, rms: 0, peak: 0, active: 0, updates: 0 }
      cables[patch.id] = {
        ...base,
        from: patch.from,
        to: patch.to,
        enabled: patch.enabled,
      }
    }

    const targets: Record<string, PortTelemetry> = {}
    const targetIds = new Set<string>(this.listTargets())
    for (const patch of this.rig.patches) targetIds.add(patch.to)
    for (const targetId of targetIds) {
      const busInfo = this.bus.telemetry(targetId, nowMs)
      if (busInfo) {
        targets[targetId] = toPortTelemetry(targetId, busInfo)
      } else {
        const authored = this.env.number(targetId, {}, 0)
        targets[targetId] = { id: targetId, value: authored, rms: 0, peak: 0, active: 0, updates: 0 }
      }
    }

    return { sources, cables, targets }
  }

  /** Clears all live signal overrides owned by this rig and detaches listeners. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const target of this.activeTargets) {
      this.env.clearLiveSignal(target)
      this.bus.clear(target)
    }
    for (const cableCh of this.activeCableChannels) {
      this.bus.clear(cableCh)
    }
    this.activeTargets.clear()
    this.activeCableChannels.clear()
    this.compiledTargets = []
    this.listeners.clear()
  }
}
