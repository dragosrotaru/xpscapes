import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_IMAGES, MAX_SLOTS } from '@xpscapes/scape-core/lisp/compile'
import type { LiveEnv } from '../studio/live/env.ts'
import { CHANGE_AT, IMAGES_AT, SLOTS_AT, UNIFORM_FLOATS, VisualDriver } from './driver.ts'

afterEach(() => {
  vi.restoreAllMocks()
})

function mockEnv(entries: Record<string, number> = {}): LiveEnv {
  return {
    word: (_name: string, fallback: string) => fallback,
    texts4: () => undefined,
    text: () => undefined,
    form: (name: string) => (name in entries ? entries[name] : undefined),
    number: (name: string, _signals: Record<string, number>, fallback: number) => entries[name] ?? fallback,
  } as unknown as LiveEnv
}

function asBytes(buffer: Float32Array): Uint8Array {
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength).slice()
}

function runDeterministicSequence(wallClockEpochMs: number): Uint8Array[] {
  const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(wallClockEpochMs)
  let t = 5_000
  const driver = new VisualDriver(
    mockEnv({
      'look/speed': 0.6,
      'look/intensity': 0.85,
      'look/delay': 20,
      'control/glow': 0.42,
    }),
    { now: () => t },
  )
  driver.slots = ['control/glow', 'sample/horn']
  driver.startChange()
  driver.handle({ type: 'transport', playing: true, bpm: 120, step: 0 })
  driver.handle({ type: 'step', step: 1, at: 5_125 })
  driver.handle({ type: 'hit', track: 'kick', at: 5_100, note: 0 })
  driver.handle({ type: 'hit', track: 'bass', at: 5_150, note: 0.5 })
  driver.handle({ type: 'play', name: 'sample/horn', at: 5_150 })
  driver.handle({ type: 'rise', level: 0.7 })
  driver.handle({ type: 'fx', strobe: true, blackout: false })

  const frames: Uint8Array[] = []
  const dt = 1 / 60
  for (let i = 0; i < 18; i++) {
    t += dt * 1000
    if (i === 6) {
      driver.handle({ type: 'levels', rms: 0.65, low: 0.8, mid: 0.45, high: 0.3, bass: 0.7, onset: 0.9 })
    }
    if (i === 12) {
      driver.handle({ type: 'drop', at: t - 20 })
    }
    frames.push(asBytes(driver.frame(1920, 1080, dt)))
  }

  expect(dateNowSpy).not.toHaveBeenCalled()
  dateNowSpy.mockRestore()
  return frames
}

describe('VisualDriver uniform layout', () => {
  it('aligns UNIFORM_FLOATS, SLOTS_AT, IMAGES_AT, and CHANGE_AT with MAX_IMAGES = 12', () => {
    expect(MAX_SLOTS).toBe(32)
    expect(MAX_IMAGES).toBe(12)
    expect(SLOTS_AT).toBe(48)
    expect(IMAGES_AT).toBe(SLOTS_AT + MAX_SLOTS)
    expect(CHANGE_AT).toBe(IMAGES_AT + MAX_IMAGES * 4)
    expect(UNIFORM_FLOATS).toBe(CHANGE_AT + 4)
    expect(UNIFORM_FLOATS).toBe(132)
  })

  it('writes slot values and scene change uniform at the updated 12-texture offsets', () => {
    const driver = new VisualDriver(mockEnv({ 'control/a': 0.25, 'control/b': 0.75 }))
    driver.slots = ['control/a', 'control/b']
    driver.startChange()

    const uniforms = driver.frame(1280, 720, 0.016)
    expect(uniforms).toHaveLength(UNIFORM_FLOATS)
    expect(uniforms[SLOTS_AT]).toBeCloseTo(0.25)
    expect(uniforms[SLOTS_AT + 1]).toBeCloseTo(0.75)
    // `u.img` (80..127) stays untouched by VisualDriver (owned by Renderer) while `u.change` lands at 128..131.
    expect(uniforms[IMAGES_AT]).toBe(0)
    expect(uniforms[CHANGE_AT - 1]).toBe(0)
    expect(uniforms[CHANGE_AT]).toBeGreaterThan(0.9)
    expect(uniforms[CHANGE_AT]).toBeLessThanOrEqual(1)
  })
})

describe('VisualDriver injectable virtual clock', () => {
  it('produces byte-identical uniform buffers across independent runs separated in real wall-clock time', () => {
    const runA = runDeterministicSequence(1_700_000_000_000)
    const runB = runDeterministicSequence(1_999_999_999_123)

    expect(runA).toHaveLength(18)
    expect(runB).toHaveLength(18)
    for (let i = 0; i < runA.length; i++) {
      expect(runA[i]).toEqual(runB[i])
    }
  })

  it('deterministically advances beat/bar phase, hit envelopes, and time uniform without wall-clock dependency', () => {
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
      throw new Error('wall clock must not be read when virtual clock is injected')
    })

    // At 120 BPM: 1 step = 125 ms, 1 beat = 500 ms, 1 bar = 2000 ms.
    let t = 10_000
    const driver = new VisualDriver(mockEnv({ 'look/speed': 0.5, 'look/delay': 50 }), { now: () => t })
    driver.handle({ type: 'transport', playing: true, bpm: 120, step: 0 })
    driver.handle({ type: 'hit', track: 'kick', at: 10_200, note: 0 })
    driver.handle({ type: 'hit', track: 'bass', at: 10_200, note: 0.75 })

    // Frame 1: t = 10_125 (due = 10_075 < 10_200 -> hits have not fired yet).
    t = 10_125
    const u1 = driver.frame(1280, 720, 0.125).slice()
    expect(u1[2]).toBeCloseTo(0.125, 6) // u.time = dt * (0.15 + 0.5 * 1.7) * 1
    expect(u1[3]).toBeCloseTo(0.125, 6) // u.real = (10_125 - 10_000) / 1000
    expect(u1[4]).toBeCloseTo(0.25, 6) // beat = 125 / 500
    expect(u1[5]).toBeCloseTo(0.0625, 6) // bar = 125 / 2000
    expect(u1[6]).toBe(1) // playing
    expect(u1[7]).toBeCloseTo(1 / 16, 6) // bars
    expect(u1[8]).toBe(0) // kick not yet triggered
    expect(u1[12]).toBe(0) // bass not yet triggered
    expect(driver.hits).toBe(0)

    // Frame 2: t = 10_250 (due = 10_200 >= 10_200 -> kick and bass fire).
    t = 10_250
    const u2 = driver.frame(1280, 720, 0.125).slice()
    const expectedKick2 = Math.exp(-0.125 / 0.18)
    const expectedBass2 = Math.exp(-0.125 / 0.22)
    const expectedTime2 = 0.125 + 0.125 * (1 + 1.8 * expectedKick2)
    expect(driver.hits).toBe(2)
    expect(u2[2]).toBeCloseTo(expectedTime2, 5)
    expect(u2[3]).toBeCloseTo(0.25, 6)
    expect(u2[4]).toBeCloseTo(0.5, 6) // beat = 250 / 500
    expect(u2[5]).toBeCloseTo(0.125, 6) // bar = 250 / 2000
    expect(u2[8]).toBeCloseTo(expectedKick2, 5)
    expect(u2[12]).toBeCloseTo(expectedBass2, 5)
    expect(u2[14]).toBeCloseTo(0.75, 6) // bassnote

    // Frame 3: advance by 250 ms to t = 10_500 with a step event for step 4 (beat 2 boundary, at = 10_450 + 50 delay = 10_500).
    driver.handle({ type: 'step', step: 4, at: 10_450 })
    t = 10_500
    const u3 = driver.frame(1280, 720, 0.25).slice()
    const expectedKick3 = expectedKick2 * Math.exp(-0.25 / 0.18)
    const expectedTime3 = expectedTime2 + 0.25 * (1 + 1.8 * expectedKick3)
    expect(u3[2]).toBeCloseTo(expectedTime3, 5)
    expect(u3[3]).toBeCloseTo(0.5, 6)
    expect(u3[4]).toBeCloseTo(0, 6) // wrapped cleanly at beat 2 start
    expect(u3[5]).toBeCloseTo(0.25, 6) // bar = 4 / 16
    expect(u3[7]).toBeCloseTo(0.25, 6) // bars = 4 / 16
    expect(u3[8]).toBeCloseTo(expectedKick3, 5)
    expect(u3[8]!).toBeLessThan(u2[8]!)

    expect(dateNowSpy).not.toHaveBeenCalled()
  })

  it('reads LiveEnv live signal overrides directly into GPU uniform slots and resyncs drifted playing steps', () => {
    let t = 20_000
    let liveGlow: number | undefined = 0.91
    const env = {
      word: (_name: string, fallback: string) => fallback,
      texts4: () => undefined,
      text: () => undefined,
      form: (name: string) => (name === 'control/glow' ? 0.2 : undefined),
      number: (name: string, _signals: Record<string, number>, fallback: number) =>
        name === 'control/glow' ? (liveGlow ?? 0.2) : fallback,
      liveSignal: (name: string) => (name === 'control/glow' ? liveGlow : undefined),
    } as unknown as LiveEnv

    const driver = new VisualDriver(env, { now: () => t })
    driver.slots = ['control/glow']

    // Starts playing at step 0
    driver.handle({ type: 'transport', playing: true, bpm: 120, step: 0 })
    const u1 = driver.frame(1920, 1080, 0.016)
    expect(u1[SLOTS_AT]).toBeCloseTo(0.91, 6)

    // Updating live signal override immediately updates uniform slot with zero structural change
    liveGlow = 0.37
    const u2 = driver.frame(1920, 1080, 0.016)
    expect(u2[SLOTS_AT]).toBeCloseTo(0.37, 6)

    // While already playing, a transport heartbeat whose step drifted by >1 step resyncs phase cleanly
    driver.handle({ type: 'transport', playing: true, bpm: 120, step: 8 })
    const u3 = driver.frame(1920, 1080, 0.016)
    expect(u3[5]).toBeCloseTo(0.5, 4) // bar = 8 / 16
    expect(u3[7]).toBeCloseTo(0.5, 4) // bars = 8 / 16
  })
})
