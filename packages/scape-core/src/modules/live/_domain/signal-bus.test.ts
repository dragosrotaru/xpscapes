import { describe, expect, it, vi } from 'vitest'
import { SignalBus } from './signal-bus.ts'

describe('SignalBus', () => {
  it('stores, updates, snapshots, and clears transient signals cleanly', () => {
    let now = 100
    const bus = new SignalBus({ clock: () => now })

    expect(bus.size).toBe(0)
    expect(bus.get('audio/bass')).toBeUndefined()
    expect(bus.get('audio/bass', 0.25)).toBe(0.25)

    bus.set('audio/bass', 0.75)
    expect(bus.has('audio/bass')).toBe(true)
    expect(bus.get('audio/bass')).toBe(0.75)
    expect(bus.get('audio/bass', 0)).toBe(0.75)

    // Non-finite values are ignored safely without corrupting state.
    bus.set('audio/bass', Number.NaN)
    bus.set('audio/bass', Number.POSITIVE_INFINITY)
    expect(bus.get('audio/bass')).toBe(0.75)

    bus.setMany({ 'audio/mid': 0.5, 'audio/high': 0.2, 'bad/nan': Number.NaN })
    expect(bus.size).toBe(3)
    expect(bus.keys().toSorted()).toEqual(['audio/bass', 'audio/high', 'audio/mid'])

    const snap = bus.snapshot()
    expect(snap).toEqual({ 'audio/bass': 0.75, 'audio/mid': 0.5, 'audio/high': 0.2 })
    // Mutating snapshot does not mutate internal state.
    snap['audio/bass'] = 999
    expect(bus.get('audio/bass')).toBe(0.75)

    bus.clear('audio/mid')
    expect(bus.has('audio/mid')).toBe(false)
    expect(bus.get('audio/mid')).toBeUndefined()
    expect(bus.size).toBe(2)

    bus.clear()
    expect(bus.size).toBe(0)
    expect(bus.snapshot()).toEqual({})
  })

  it('notifies global and key subscribers with zero cross-talk and clean unsubscribe', () => {
    const bus = new SignalBus({ clock: () => 0 })
    const bassEvents: Array<[number | undefined, number | undefined, string]> = []
    const highEvents: Array<[number | undefined, number | undefined, string]> = []
    const globalBatches: Array<Record<string, number>> = []

    const unsubBass = bus.subscribeKey('audio/bass', (val, prev, name) => {
      bassEvents.push([val, prev, name])
    })
    const unsubHigh = bus.subscribeKey('audio/high', (val, prev, name) => {
      highEvents.push([val, prev, name])
    })
    const unsubGlobal = bus.subscribe((changed) => {
      globalBatches.push({ ...changed })
    })

    bus.set('audio/bass', 0.8)
    expect(bassEvents).toEqual([[0.8, undefined, 'audio/bass']])
    expect(highEvents).toEqual([])
    expect(globalBatches).toEqual([{ 'audio/bass': 0.8 }])

    // setMany delivers one batched global notification and exact per-key notifications.
    bus.setMany({ 'audio/bass': 0.4, 'audio/high': 0.9 })
    expect(bassEvents).toEqual([
      [0.8, undefined, 'audio/bass'],
      [0.4, 0.8, 'audio/bass'],
    ])
    expect(highEvents).toEqual([[0.9, undefined, 'audio/high']])
    expect(globalBatches).toEqual([{ 'audio/bass': 0.8 }, { 'audio/bass': 0.4, 'audio/high': 0.9 }])

    bus.clear('audio/bass')
    expect(bassEvents.at(-1)).toEqual([undefined, 0.4, 'audio/bass'])
    expect(highEvents).toHaveLength(1)

    unsubBass()
    unsubHigh()
    unsubGlobal()

    bus.set('audio/bass', 1)
    bus.set('audio/high', 1)
    expect(bassEvents).toHaveLength(3)
    expect(highEvents).toHaveLength(1)
    expect(globalBatches).toHaveLength(2)
  })

  it('tracks per-channel telemetry with deterministic peak, rms, and activity decay', () => {
    let now = 1000
    const bus = new SignalBus({
      clock: () => now,
      peakHalfLifeMs: 200,
      activeHalfLifeMs: 100,
      rmsAlpha: 0.5,
    })

    expect(bus.telemetry('kick')).toBeUndefined()

    bus.set('kick', 1.0)
    const t0 = bus.telemetry('kick')!
    expect(t0.value).toBe(1.0)
    expect(t0.lastUpdatedMs).toBe(1000)
    expect(t0.peak).toBeCloseTo(1.0)
    expect(t0.rms).toBeCloseTo(1.0)
    expect(t0.active).toBeCloseTo(1.0)
    expect(t0.updates).toBe(1)

    // After one peak half-life (200ms) and two active half-lives (200ms):
    now = 1200
    const t1 = bus.telemetry('kick')!
    expect(t1.peak).toBeCloseTo(0.5, 4)
    expect(t1.active).toBeCloseTo(0.25, 4)
    expect(t1.lastUpdatedMs).toBe(1000)

    // New quieter sample updates RMS smoothly without overwriting higher decayed peak.
    bus.set('kick', 0.0)
    const t2 = bus.telemetry('kick')!
    expect(t2.value).toBe(0)
    expect(t2.peak).toBeCloseTo(0.5, 4)
    expect(t2.rms).toBeCloseTo(Math.SQRT1_2, 4)
    // Sudden delta (1 -> 0) spikes active indicator back to 1.
    expect(t2.active).toBeCloseTo(1.0, 4)
    expect(t2.updates).toBe(2)

    // Long idle period decays peak and active down to 0 cleanly.
    now = 10_000
    bus.tickDecay()
    const snap = bus.telemetrySnapshot()
    expect(snap.kick!.peak).toBe(0)
    expect(snap.kick!.active).toBe(0)
  })

  it('supports 1-to-many signal fanout routes, operator chains, and multi-hop DAG propagation', () => {
    let now = 0
    const bus = new SignalBus({ clock: () => now })

    const routeA = bus.addRoute({
      id: 'kick-fanout',
      source: 'audio/kick',
      ops: [(v) => Math.max(0, Math.min(1, v)), (v) => v * 0.5],
      targets: ['look/warp', 'fx/bloom', 'bus/kick-scaled'],
    })
    bus.addRoute({
      id: 'kick-boost',
      source: 'bus/kick-scaled',
      ops: [(v) => v + 0.1],
      targets: ['look/flash'],
    })

    expect(bus.routes().map((r) => r.id)).toEqual(['kick-fanout', 'kick-boost'])

    const flashListener = vi.fn()
    bus.subscribeKey('look/flash', flashListener)

    now = 16
    bus.set('audio/kick', 0.8)

    expect(bus.get('look/warp')).toBeCloseTo(0.4)
    expect(bus.get('fx/bloom')).toBeCloseTo(0.4)
    expect(bus.get('bus/kick-scaled')).toBeCloseTo(0.4)
    expect(bus.get('look/flash')).toBeCloseTo(0.5)
    expect(flashListener).toHaveBeenCalledTimes(1)
    expect(flashListener).toHaveBeenCalledWith(0.5, undefined, 'look/flash')

    // Disabling route stops downstream updates.
    expect(bus.setRouteEnabled(routeA, false)).toBe(true)
    now = 32
    bus.set('audio/kick', 0.2)
    expect(bus.get('look/warp')).toBeCloseTo(0.4)

    // Removing route cleans it from the graph.
    expect(bus.removeRoute(routeA)).toBe(true)
    expect(bus.removeRoute('nonexistent')).toBe(false)
    expect(bus.routes().map((r) => r.id)).toEqual(['kick-boost'])
  })

  it('supports manual propagation when autoPropagate is false', () => {
    let now = 0
    const bus = new SignalBus({ clock: () => now, autoPropagate: false })
    bus.addRoute({
      source: 'src',
      ops: [(v, dt) => v + dt],
      targets: ['dst-a', 'dst-b'],
    })

    bus.set('src', 1)
    expect(bus.get('dst-a')).toBeUndefined()

    now = 500
    bus.propagate(0.5, now)
    expect(bus.get('dst-a')).toBeCloseTo(1.5)
    expect(bus.get('dst-b')).toBeCloseTo(1.5)
  })

  it('rejects self-loops, transitive cycles, duplicate IDs, and invalid routes cleanly', () => {
    const bus = new SignalBus()

    expect(() => bus.addRoute({ source: '', targets: ['b'] })).toThrow(/source/i)
    expect(() => bus.addRoute({ source: 'a', targets: [] })).toThrow(/target/i)
    expect(() => bus.addRoute({ source: 'a', targets: ['a'] })).toThrow(/cycle/i)

    bus.addRoute({ id: 'r1', source: 'a', targets: ['b'] })
    bus.addRoute({ id: 'r2', source: 'b', targets: ['c'] })
    expect(() => bus.addRoute({ id: 'r1', source: 'x', targets: ['y'] })).toThrow(/already exists/i)
    expect(() => bus.addRoute({ id: 'r3', source: 'c', targets: ['a'] })).toThrow(/cycle/i)

    // Bus remains healthy and intact after rejected cycle addition.
    expect(bus.routes().map((r) => r.id)).toEqual(['r1', 'r2'])
    bus.set('a', 0.6)
    expect(bus.get('c')).toBeCloseTo(0.6)
  })
})
