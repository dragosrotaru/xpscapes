import { describe, expect, it } from 'vitest'
import { SignalBus } from '../../scape-core/src/modules/live/_domain/signal-bus.ts'
import {
  CapabilityRegistry,
  validateCapabilityContract,
} from '../../scape-core/src/modules/scape/_domain/capability-abi.ts'
import {
  SIGNAL_OPS,
  SIGNAL_OP_IDS,
  SignalChain,
  SignalGraph,
  createSignalCell,
  signalCapabilityContracts,
  type SignalContext,
} from './index.ts'

function ctx(overrides: Partial<SignalContext> = {}): SignalContext {
  return {
    dt: 1 / 60,
    beatPhase: 0,
    barPhase: 0,
    bpm: 120,
    playing: true,
    ...overrides,
  }
}

describe('Standard Library v2: signal operator metadata & capability ABI', () => {
  it('registers all 14 sig/* operators with valid xpscapes-capability@1 contracts', () => {
    expect(SIGNAL_OP_IDS).toEqual([
      'sig/smooth',
      'sig/slew',
      'sig/env-follow',
      'sig/onset',
      'sig/range',
      'sig/curve',
      'sig/gate',
      'sig/clamp',
      'sig/lfo',
      'sig/clock-div',
      'sig/sample-hold',
      'sig/mix',
      'sig/band',
      'sig/midi',
    ])

    const contracts = signalCapabilityContracts()
    expect(contracts).toHaveLength(14)

    const registry = new CapabilityRegistry()
    for (const contract of contracts) {
      const validated = validateCapabilityContract(contract)
      expect(validated.domain).toBe('sig')
      expect(validated.id).toBe(`sig/${validated.name}@1`)
      registry.register(validated)
    }

    for (const id of SIGNAL_OP_IDS) {
      const def = SIGNAL_OPS[id]
      expect(def.meta.id).toBe(id)
      expect(def.meta.domain).toBe('sig')
      expect(['frame', 'control']).toContain(def.meta.rate)
      expect(def.meta.description.length).toBeGreaterThan(10)
      expect(registry.has(def.meta.capabilityId)).toBe(true)
    }

    expect(() => createSignalCell('sig/nonexistent')).toThrow(/Unknown signal operator/)
  })
})

describe('Standard Library v2: all 14 stateful sig/* CHOP operators', () => {
  it('1. sig/smooth: exact exponential attack/release math', () => {
    const cell = createSignalCell('sig/smooth', { attack: 0.1, release: 0.5 })
    // After t = attack (0.1s) stepping from 0 -> 1, 1-pole reaches 1 - 1/e.
    const y1 = cell.step(1, ctx({ dt: 0.1 }))
    expect(y1).toBeCloseTo(1 - Math.exp(-1), 6)

    // Stepping down to 0 over t = release (0.5s) decays by factor 1/e.
    const y2 = cell.step(0, ctx({ dt: 0.5 }))
    expect(y2).toBeCloseTo(y1 * Math.exp(-1), 6)

    // Instant snap when attack = 0.
    const snap = createSignalCell('sig/smooth', { attack: 0, release: 0.2 })
    expect(snap.step(0.9, ctx({ dt: 0.016 }))).toBe(0.9)

    cell.reset()
    expect(cell.step(0, ctx({ dt: 0.016 }))).toBe(0)
  })

  it('2. sig/slew: linear rise/fall rate limiting', () => {
    const cell = createSignalCell('sig/slew', { rise: 2, fall: 0.5 })
    expect(cell.step(1, ctx({ dt: 0.25 }))).toBeCloseTo(0.5)
    expect(cell.step(1, ctx({ dt: 0.25 }))).toBeCloseTo(1.0)
    // Fall is slower (0.5 units/sec -> -0.125 over 0.25s).
    expect(cell.step(0, ctx({ dt: 0.25 }))).toBeCloseTo(0.875)
    expect(cell.step(0, ctx({ dt: 2 }))).toBeCloseTo(0)

    cell.reset()
    expect(cell.step(0, ctx({ dt: 0.1 }))).toBe(0)
  })

  it('3. sig/env-follow: full-wave rectified envelope follower with gain', () => {
    const cell = createSignalCell('sig/env-follow', { attack: 0.05, release: 0.2, gain: 2 })
    // Negative input rectifies cleanly to positive |input| * gain = 1.0.
    const y1 = cell.step(-0.5, ctx({ dt: 0.05 }))
    expect(y1).toBeCloseTo(1 - Math.exp(-1), 6)

    // Releases smoothly toward 0 when input drops.
    const y2 = cell.step(0, ctx({ dt: 0.2 }))
    expect(y2).toBeCloseTo(y1 * Math.exp(-1), 6)
    expect(y2).toBeGreaterThan(0)
  })

  it('4. sig/onset: adaptive peak/kick transient trigger with hold and refractory cooldown', () => {
    const cell = createSignalCell('sig/onset', {
      threshold: 0.35,
      hold: 0.04,
      cooldown: 0.16,
      decay: 0.1,
    })

    // Quiet floor does not trigger.
    expect(cell.step(0.1, ctx({ dt: 0.02 }))).toBe(0)

    // Sudden kick transient triggers immediately and holds for 40ms.
    expect(cell.step(0.85, ctx({ dt: 0.02 }))).toBe(1)
    expect(cell.step(0.1, ctx({ dt: 0.02 }))).toBe(1) // hold remaining = 0.02 > 0
    expect(cell.step(0.1, ctx({ dt: 0.02 }))).toBe(0) // hold elapsed

    // During refractory cooldown (remaining = 0.12s), another huge spike is suppressed.
    expect(cell.step(0.95, ctx({ dt: 0.02 }))).toBe(0)
    expect(cell.step(0.0, ctx({ dt: 0.06 }))).toBe(0)

    // Let cooldown expire and baseline decay, then trigger cleanly on next kick.
    for (let i = 0; i < 10; i++) cell.step(0.0, ctx({ dt: 0.05 }))
    expect(cell.step(0.8, ctx({ dt: 0.02 }))).toBe(1)

    // Sustained constant level adapts baseline and does NOT re-trigger after cooldown.
    let retriggers = 0
    for (let i = 0; i < 20; i++) {
      const out = cell.step(0.8, ctx({ dt: 0.05 }))
      if (i > 1 && out === 1) retriggers++
    }
    expect(retriggers).toBe(0)
  })

  it('5. sig/range: linear remap with clamping and inverted ranges', () => {
    const clamped = createSignalCell('sig/range', { inMin: 0, inMax: 10, outMin: -1, outMax: 1, clamp: true })
    expect(clamped.step(5, ctx())).toBeCloseTo(0)
    expect(clamped.step(-5, ctx())).toBe(-1)
    expect(clamped.step(20, ctx())).toBe(1)

    const unclamped = createSignalCell('sig/range', { inMin: 0, inMax: 1, outMin: 10, outMax: 20, clamp: false })
    expect(unclamped.step(2, ctx())).toBeCloseTo(30)

    const inverted = createSignalCell('sig/range', { inMin: 1, inMax: 0, outMin: 0, outMax: 100 })
    expect(inverted.step(0.25, ctx())).toBeCloseTo(75)

    const degenerate = createSignalCell('sig/range', { inMin: 0.5, inMax: 0.5, outMin: 0, outMax: 1 })
    expect(Number.isFinite(degenerate.step(0.5, ctx()))).toBe(true)
  })

  it('6. sig/curve: exponential power, Schlick bias, inversion, and smoothstep', () => {
    const powCell = createSignalCell('sig/curve', { exp: 2 })
    expect(powCell.step(0.5, ctx())).toBeCloseTo(0.25)

    const biasLift = createSignalCell('sig/curve', { bias: 0.75 })
    expect(biasLift.step(0, ctx())).toBe(0)
    expect(biasLift.step(0.5, ctx())).toBeCloseTo(0.75)
    expect(biasLift.step(1, ctx())).toBe(1)

    const inverted = createSignalCell('sig/curve', { invert: true, smoothstep: true })
    expect(inverted.step(0, ctx())).toBe(1)
    expect(inverted.step(0.5, ctx())).toBeCloseTo(0.5)
    expect(inverted.step(0.25, ctx())).toBeCloseTo(0.84375)
    expect(inverted.step(1, ctx())).toBe(0)
  })

  it('7. sig/gate: threshold gate with hysteresis', () => {
    const cell = createSignalCell('sig/gate', { open: 0.6, close: 0.3, high: 10, low: -1 })
    expect(cell.step(0.4, ctx())).toBe(-1)
    expect(cell.step(0.59, ctx())).toBe(-1)
    expect(cell.step(0.6, ctx())).toBe(10)
    // Stays open inside hysteresis band (0.3 < x < 0.6).
    expect(cell.step(0.45, ctx())).toBe(10)
    expect(cell.step(0.31, ctx())).toBe(10)
    // Closes at or below close threshold.
    expect(cell.step(0.3, ctx())).toBe(-1)
    expect(cell.step(0.5, ctx())).toBe(-1)
  })

  it('8. sig/clamp: hard and soft-knee tanh clamping', () => {
    const hard = createSignalCell('sig/clamp', { min: -1, max: 1, soft: 0 })
    expect(hard.step(-5, ctx())).toBe(-1)
    expect(hard.step(0.4, ctx())).toBe(0.4)
    expect(hard.step(5, ctx())).toBe(1)

    const soft = createSignalCell('sig/clamp', { min: 0, max: 1, soft: 0.4 })
    // Inside linear core (0.5 ± 0.3 -> [0.2, 0.8]) passes through unmodified.
    expect(soft.step(0.5, ctx())).toBeCloseTo(0.5)
    expect(soft.step(0.7, ctx())).toBeCloseTo(0.7)
    // Above knee smoothly approaches 1 without exceeding it.
    const high = soft.step(2.5, ctx())
    expect(high).toBeGreaterThan(0.8)
    expect(high).toBeLessThan(1.0)
    // Below knee smoothly approaches 0 without going below it.
    const low = soft.step(-2.5, ctx())
    expect(low).toBeGreaterThan(0.0)
    expect(low).toBeLessThan(0.2)
  })

  it('9. sig/lfo: tempo-synced phase, free-running Hz, and all 5 waveforms', () => {
    // Tempo-synced sine LFO: rate = 1 cycle/beat, bipolar (-1..1).
    const sine = createSignalCell('sig/lfo', { shape: 'sine', rate: 1, sync: true, depth: 1, offset: 0 })
    expect(sine.step(0, ctx({ beatPhase: 0.0, barPhase: 0.0 }))).toBeCloseTo(0, 5)
    expect(sine.step(0, ctx({ beatPhase: 0.25, barPhase: 0.0625 }))).toBeCloseTo(1, 5)
    expect(sine.step(0, ctx({ beatPhase: 0.5, barPhase: 0.125 }))).toBeCloseTo(0, 5)
    expect(sine.step(0, ctx({ beatPhase: 0.75, barPhase: 0.1875 }))).toBeCloseTo(-1, 5)

    // Tri, saw, square, and deterministic step shapes.
    const tri = createSignalCell('sig/lfo', { shape: 'tri', rate: 1, sync: true, depth: 1, offset: 0 })
    expect(tri.step(0, ctx({ beatPhase: 0.0 }))).toBeCloseTo(0, 5)
    expect(tri.step(0, ctx({ beatPhase: 0.25 }))).toBeCloseTo(1, 5)
    expect(tri.step(0, ctx({ beatPhase: 0.75 }))).toBeCloseTo(-1, 5)

    const saw = createSignalCell('sig/lfo', { shape: 'saw', rate: 1, sync: true, depth: 0.5, offset: 0.5 })
    expect(saw.step(0, ctx({ beatPhase: 0.0 }))).toBeCloseTo(0, 5)
    expect(saw.step(0, ctx({ beatPhase: 0.5 }))).toBeCloseTo(0.5, 5)

    const sq = createSignalCell('sig/lfo', { shape: 'square', rate: 1, sync: true, depth: 0.5, offset: 0.5 })
    expect(sq.step(0, ctx({ beatPhase: 0.1 }))).toBe(1)
    expect(sq.step(0, ctx({ beatPhase: 0.6 }))).toBe(0)

    const stepA = createSignalCell('sig/lfo', { shape: 'step', rate: 1, sync: false, depth: 1, offset: 0 })
    const stepB = createSignalCell('sig/lfo', { shape: 'step', rate: 1, sync: false, depth: 1, offset: 0 })
    const v0 = stepA.step(0, ctx({ dt: 0.1 }))
    const v1 = stepA.step(0, ctx({ dt: 0.2 })) // still cycle 0
    const v2 = stepA.step(0, ctx({ dt: 1.0 })) // cycle 1
    expect(v0).toBe(v1)
    expect(v2).not.toBe(v0)
    expect(stepB.step(0, ctx({ dt: 0.1 }))).toBe(v0)

    // Free-running Hz mode with phase offset.
    const free = createSignalCell('sig/lfo', { shape: 'sine', rate: 2, sync: false, phase: 0.25, depth: 1, offset: 0 })
    expect(free.step(0, ctx({ dt: 0 }))).toBeCloseTo(1, 5)
    expect(free.step(0, ctx({ dt: 0.25 }))).toBeCloseTo(-1, 5) // +0.5 cycle
  })

  it('10. sig/clock-div: deterministic beat/bar divider with pulse width and swing', () => {
    const div2 = createSignalCell('sig/clock-div', { div: 2, width: 0.25, swing: 0 })
    // Beat 0.0 -> divided = 0.0 (in [0, 0.25)) -> 1
    expect(div2.step(0, ctx({ beatPhase: 0.0, barPhase: 0.0 }))).toBe(1)
    // Beat 0.4 -> divided = 0.2 (in [0, 0.25)) -> 1
    expect(div2.step(0, ctx({ beatPhase: 0.4, barPhase: 0.1 }))).toBe(1)
    // Beat 0.6 -> divided = 0.3 (>= 0.25) -> 0
    expect(div2.step(0, ctx({ beatPhase: 0.6, barPhase: 0.15 }))).toBe(0)
    // Beat 2.0 (barPhase 0.5) -> divided = 1.0 (local 0.0) -> 1
    expect(div2.step(0, ctx({ beatPhase: 0.0, barPhase: 0.5 }))).toBe(1)
    // Stopped transport outputs 0.
    expect(div2.step(0, ctx({ beatPhase: 0.0, barPhase: 0.5, playing: false }))).toBe(0)

    // Swing delays odd pulses by `swing`.
    const swung = createSignalCell('sig/clock-div', { div: 1, width: 0.25, swing: 0.2 })
    // Step 0 (even): pulse at [0, 0.25).
    expect(swung.step(0, ctx({ beatPhase: 0.1, barPhase: 0.025 }))).toBe(1)
    // Step 1 (odd): pulse shifted to [0.2, 0.45).
    expect(swung.step(0, ctx({ beatPhase: 0.1, barPhase: 0.275 }))).toBe(0)
    expect(swung.step(0, ctx({ beatPhase: 0.25, barPhase: 0.3125 }))).toBe(1)
  })

  it('11. sig/sample-hold: latches input on rising edge crossing threshold', () => {
    const cell = createSignalCell('sig/sample-hold', { threshold: 0.5, initial: 0 })
    expect(cell.step(0.9, ctx({ trigger: 0.1 }))).toBe(0)
    // Rising edge latches 0.72.
    expect(cell.step(0.72, ctx({ trigger: 0.8 }))).toBeCloseTo(0.72)
    // While trigger stays high, changing input does not overwrite latched value.
    expect(cell.step(0.11, ctx({ trigger: 0.9 }))).toBeCloseTo(0.72)
    // Trigger drops low (re-arms) while still holding 0.72.
    expect(cell.step(0.33, ctx({ trigger: 0.2 }))).toBeCloseTo(0.72)
    // Next rising edge latches new input 0.44.
    expect(cell.step(0.44, ctx({ trigger: 0.5 }))).toBeCloseTo(0.44)

    // Can also read trigger from named channel in ctx.channels.
    const named = createSignalCell('sig/sample-hold', { threshold: 0.5, trigger: 'onset/kick' })
    expect(named.step(0.65, ctx({ channels: { 'onset/kick': 1 } }))).toBeCloseTo(0.65)
  })

  it('12. sig/mix: weighted multi-channel sum and 2-channel crossfade', () => {
    const weighted = createSignalCell('sig/mix', {
      channels: ['a', 'b', 'c'],
      weights: [0.5, 0.3, 0.2],
    })
    expect(weighted.step(0, ctx({ channels: { a: 1, b: 0.5, c: 0.25 } }))).toBeCloseTo(0.7)

    const normalized = createSignalCell('sig/mix', {
      channels: ['a', 'b'],
      weights: [2, 6],
      normalize: true,
    })
    expect(normalized.step(0, ctx({ channels: { a: 0, b: 1 } }))).toBeCloseTo(0.75)

    const crossfade = createSignalCell('sig/mix', { secondary: 'b', mix: 0.25 })
    expect(crossfade.step(1.0, ctx({ channels: { b: 0.2 } }))).toBeCloseTo(0.8)
  })

  it('13. sig/band: extracts exact RMS energy for arbitrary Hz bands', () => {
    // sampleRate = 48000, fftSize = 480 -> hzPerBin = 100 Hz across 240 bins.
    const spectrum = new Float32Array(240)
    // Put energy in 200..400 Hz (bins 2 and 3) and 4000..4200 Hz (bins 40 and 41).
    spectrum[2] = 0.6
    spectrum[3] = 0.8
    spectrum[40] = 0.5
    spectrum[41] = 0.5

    const subBand = createSignalCell('sig/band', { minHz: 200, maxHz: 400, gain: 1 })
    const highBand = createSignalCell('sig/band', { minHz: 4000, maxHz: 4200, gain: 2 })
    const emptyBand = createSignalCell('sig/band', { minHz: 1000, maxHz: 1500, gain: 1 })

    const frame = ctx({ audio: { spectrum, sampleRate: 48000, fftSize: 480 } })
    expect(subBand.step(0, frame)).toBeCloseTo(Math.sqrt((0.36 + 0.64) / 2), 6)
    expect(highBand.step(0, frame)).toBeCloseTo(0.5 * 2, 6)
    expect(emptyBand.step(0, frame)).toBe(0)

    // Also normalizes Uint8Array (0..255 Web Audio byte FFT) automatically.
    const bytes = new Uint8Array(240)
    bytes[2] = 255
    bytes[3] = 255
    expect(subBand.step(0, ctx({ audio: { spectrum: bytes, sampleRate: 48000, fftSize: 480 } }))).toBeCloseTo(1.0, 5)
  })

  it('14. sig/midi: extracts normalized note, vel, cc, bend, and gate with channel filtering', () => {
    const midiFrame = ctx({
      midi: {
        channels: {
          1: { note: 64, velocity: 127, gate: 1, bend: 0.5, cc: { 1: 64, 74: 127 } },
          2: { note: 36, velocity: 0.5, gate: 0, bend: 8192, cc: { 1: 0 } },
        },
      },
    })

    expect(createSignalCell('sig/midi', { kind: 'note', channel: 1 }).step(0, midiFrame)).toBeCloseTo(64 / 127, 5)
    expect(createSignalCell('sig/midi', { kind: 'vel', channel: 1 }).step(0, midiFrame)).toBeCloseTo(1, 5)
    expect(createSignalCell('sig/midi', { kind: 'vel', channel: 2 }).step(0, midiFrame)).toBeCloseTo(0.5, 5)
    expect(
      createSignalCell('sig/midi', { kind: 'cc', channel: 1, cc: 74, min: 20, max: 200 }).step(0, midiFrame),
    ).toBeCloseTo(200, 4)
    expect(createSignalCell('sig/midi', { kind: 'cc', channel: 1, cc: 1 }).step(0, midiFrame)).toBeCloseTo(64 / 127, 5)
    expect(createSignalCell('sig/midi', { kind: 'bend', channel: 1, min: -1, max: 1 }).step(0, midiFrame)).toBeCloseTo(
      0.5,
      5,
    )
    expect(createSignalCell('sig/midi', { kind: 'bend', channel: 2, min: -1, max: 1 }).step(0, midiFrame)).toBeCloseTo(
      0,
      3,
    )
    expect(createSignalCell('sig/midi', { kind: 'gate', channel: 1 }).step(0, midiFrame)).toBe(1)
    expect(createSignalCell('sig/midi', { kind: 'gate', channel: 2 }).step(0, midiFrame)).toBe(0)
  })
})

describe('SignalChain and SignalGraph', () => {
  it('evaluates sequential SignalChain pipelines cleanly', () => {
    const chain = new SignalChain([
      { op: 'sig/range', params: { inMin: 0, inMax: 10, outMin: 0, outMax: 1 } },
      { op: 'sig/curve', params: { exp: 2 } },
      { op: 'sig/clamp', params: { min: 0.1, max: 0.9 } },
    ])
    expect(chain.length).toBe(3)
    expect(chain.step(5, ctx())).toBeCloseTo(0.25)
    expect(chain.step(0, ctx())).toBeCloseTo(0.1)
    expect(chain.step(10, ctx())).toBeCloseTo(0.9)
    chain.reset()
  })

  it('compiles multi-hop DAGs with 1-to-many fanout and writes outputs into SignalBus', () => {
    let now = 0
    const bus = new SignalBus({ clock: () => now })

    // Deliberately declare downstream route before upstream route to verify topological sort.
    const graph = new SignalGraph([
      {
        id: 'onset-fanout',
        source: 'sig/bass-env',
        ops: [{ op: 'sig/onset', params: { threshold: 0.3, hold: 0.05, cooldown: 0.15 } }],
        targets: ['fx/bloom-amount', 'fx/strobe-trigger', 'look/kick-pulse'],
      },
      {
        id: 'bass-band',
        source: 'audio/fft',
        ops: [
          { op: 'sig/band', params: { minHz: 40, maxHz: 180, gain: 1.5 } },
          { op: 'sig/env-follow', params: { attack: 0, release: 0.1 } },
        ],
        targets: ['sig/bass-env'],
      },
      {
        id: 'latched-mod',
        source: 'mod/lfo',
        trigger: 'look/kick-pulse',
        ops: [{ op: 'sig/sample-hold', params: { threshold: 0.5 } }],
        targets: ['fx/grade-contrast'],
      },
      {
        id: 'lfo-source',
        source: 'clock/beat',
        ops: [{ op: 'sig/lfo', params: { shape: 'sine', rate: 1, sync: true, depth: 0.5, offset: 1.0 } }],
        targets: ['mod/lfo'],
      },
    ])

    // Upstream routes execute strictly before their consumers.
    const order = graph.order()
    expect(order.indexOf('bass-band')).toBeLessThan(order.indexOf('onset-fanout'))
    expect(order.indexOf('onset-fanout')).toBeLessThan(order.indexOf('latched-mod'))
    expect(order.indexOf('lfo-source')).toBeLessThan(order.indexOf('latched-mod'))

    // Frame 1: quiet spectrum, no onset.
    const quiet = new Float32Array(240)
    now = 16
    graph.step(
      ctx({ dt: 0.016, beatPhase: 0.0, audio: { spectrum: quiet, sampleRate: 48000, fftSize: 480 }, nowMs: now }),
      bus,
    )
    expect(bus.get('sig/bass-env')).toBe(0)
    expect(bus.get('fx/bloom-amount')).toBe(0)
    expect(bus.get('fx/strobe-trigger')).toBe(0)
    expect(bus.get('fx/grade-contrast')).toBe(0)

    // Frame 2: kick energy in 100 Hz bin (bin 1) + beatPhase = 0.25 (LFO peak = 1.5).
    const kickSpectrum = new Float32Array(240)
    kickSpectrum[1] = 0.8
    now = 32
    graph.step(
      ctx({
        dt: 0.016,
        beatPhase: 0.25,
        audio: { spectrum: kickSpectrum, sampleRate: 48000, fftSize: 480 },
        nowMs: now,
      }),
      bus,
    )

    expect(bus.get('sig/bass-env')!).toBeGreaterThan(0.5)
    // 1-to-many fanout populated all three targets simultaneously.
    expect(bus.get('fx/bloom-amount')).toBe(1)
    expect(bus.get('fx/strobe-trigger')).toBe(1)
    expect(bus.get('look/kick-pulse')).toBe(1)
    // Downstream sample-hold latched the LFO value (1.5) in the same frame!
    expect(bus.get('fx/grade-contrast')).toBeCloseTo(1.5, 4)
    expect(bus.telemetry('fx/bloom-amount', now)!.active).toBeCloseTo(1)

    graph.reset()
  })

  it('rejects cycles, duplicate IDs, and unknown operators at compile time', () => {
    // Direct self-cycle.
    expect(() => new SignalGraph([{ id: 'self', source: 'a', targets: ['a'] }])).toThrow(/cycle/i)

    // Transitive 3-node cycle: a -> b -> c -> a.
    expect(
      () =>
        new SignalGraph([
          { id: 'r1', source: 'a', targets: ['b'] },
          { id: 'r2', source: 'b', targets: ['c'] },
          { id: 'r3', source: 'c', targets: ['a'] },
        ]),
    ).toThrow(/cycle/i)

    // Cycle via sig/mix channel param.
    expect(
      () =>
        new SignalGraph([
          { id: 'r1', source: 'x', ops: [{ op: 'sig/mix', params: { channels: ['x', 'y'] } }], targets: ['z'] },
          { id: 'r2', source: 'z', targets: ['y'] },
        ]),
    ).toThrow(/cycle/i)

    // Duplicate route ID.
    expect(
      () =>
        new SignalGraph([
          { id: 'dup', source: 'a', targets: ['b'] },
          { id: 'dup', source: 'c', targets: ['d'] },
        ]),
    ).toThrow(/Duplicate/)

    // Unknown operator.
    expect(() => new SignalGraph([{ id: 'bad', source: 'a', ops: [{ op: 'sig/bogus' }], targets: ['b'] }])).toThrow(
      /Unknown signal operator/,
    )
  })
})
