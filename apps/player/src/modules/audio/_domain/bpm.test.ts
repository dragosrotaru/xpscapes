import { describe, expect, it } from 'vitest'
import { BeatClock, MAX_BPM, MIN_BPM, PLL_MAX_DEVIATION, TAP_RESET_MS, tempoPrior } from './bpm.ts'

function runAutoClock(targetBpm: number, startBpm: number): BeatClock {
  const clock = new BeatClock({ bpm: startBpm, mode: 'auto' })
  clock.start(0)
  const beatMs = 60000 / targetBpm
  const frameMs = 1000 / 60
  let nextBeat = beatMs
  for (let t = frameMs; t <= 8500; t += frameMs) {
    const hit = t >= nextBeat
    if (hit) nextBeat += beatMs
    clock.update(t, hit ? 0.8 : 0.01, hit)
  }
  return clock
}

describe('BeatClock', () => {
  it('computes Tap Tempo from median of recent taps, aligns phase to 0, resets after 2 s, and clamps 60..200 BPM', () => {
    const clock = new BeatClock({ bpm: 120, mode: 'tap' })
    clock.start(0)

    // Advance off-beat to verify tap immediately aligns beat phase to 0.
    clock.update(200)
    expect(clock.beatPhase).toBeGreaterThan(0.1)

    // Tap at 128 BPM (468.75 ms interval) with one sloppy outlier tap to verify median rejection.
    const beatMs = 60000 / 128
    const firstTap = clock.tap(1000)
    expect(clock.beatPhase).toBe(0)
    expect(firstTap.step.step % 4).toBe(0)

    clock.tap(1000 + beatMs)
    clock.tap(1000 + beatMs * 2)
    // Sloppy tap (+80 ms late), followed by steady taps back on 128 BPM spacing
    clock.tap(1000 + beatMs * 3 + 80)
    clock.tap(1000 + beatMs * 4 + 80)
    clock.tap(1000 + beatMs * 5 + 80)
    const last = clock.tap(1000 + beatMs * 6 + 80)

    expect(Math.abs(last.bpm - 128)).toBeLessThan(0.5)
    expect(clock.beatPhase).toBe(0)

    // Pause > 2 seconds resets tap history so a new 140 BPM sequence takes over cleanly.
    const afterPause = 1000 + beatMs * 6 + 80 + TAP_RESET_MS + 500
    const beat140 = 60000 / 140
    clock.tap(afterPause)
    clock.tap(afterPause + beat140)
    clock.tap(afterPause + beat140 * 2)
    const newTempo = clock.tap(afterPause + beat140 * 3)
    expect(Math.abs(newTempo.bpm - 140)).toBeLessThan(0.5)

    // Clamping extremes: super fast (<250 ms -> 240 BPM) clamps to MAX_BPM (200), slow (1500 ms -> 40 BPM) clamps to MIN_BPM (60).
    const fastBase = afterPause + 10000
    clock.tap(fastBase)
    expect(clock.tap(fastBase + 200).bpm).toBe(MAX_BPM)

    const slowBase = fastBase + 10000
    clock.tap(slowBase)
    expect(clock.tap(slowBase + 1500).bpm).toBe(MIN_BPM)
  })

  it('snaps bar 1 beat 1 cleanly on resyncDownbeat()', () => {
    const clock = new BeatClock({ bpm: 120, mode: 'tap' })
    clock.start(0)
    // Advance 9 steps (~1.125 seconds at 120 BPM).
    clock.update(1150)
    expect(clock.step).toBeGreaterThan(0)

    const resync = clock.resyncDownbeat(1150)
    expect(resync).toEqual({ step: 0, at: 1150 })
    expect(clock.step).toBe(0)
    expect(clock.beatPhase).toBe(0)
    expect(clock.barPhase).toBe(0)
  })

  it('advances 16th-note steps cleanly at the configured BPM', () => {
    const clock = new BeatClock({ bpm: 120, mode: 'lock' })
    // At 120 BPM: 1 beat = 500 ms, 1 16th-note step = 125 ms, 1 bar (16 steps) = 2000 ms.
    clock.start(0)
    const emitted: number[] = []
    for (let t = 16; t <= 2000; t += 16) {
      const res = clock.update(t)
      for (const ev of res.steps) emitted.push(ev.step)
    }
    expect(emitted).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16])
  })

  it('locks onto 128 BPM and 140 BPM low-band flux via 8 s autocorrelation and resists half/double-time', () => {
    // Prior favors 118..152 BPM over extreme octave edges.
    expect(tempoPrior(128)).toBe(1)
    expect(tempoPrior(140)).toBe(1)
    expect(tempoPrior(90)).toBeLessThan(tempoPrior(135))
    expect(tempoPrior(180)).toBeLessThan(tempoPrior(135))

    const locked128 = runAutoClock(128, 120)
    expect(locked128.confidence).toBeGreaterThan(0.5)
    expect(Math.abs(locked128.bpm - 128)).toBeLessThan(1.5)

    const locked140 = runAutoClock(140, 115)
    expect(locked140.confidence).toBeGreaterThan(0.5)
    expect(Math.abs(locked140.bpm - 140)).toBeLessThan(1.5)
  })

  it('does not jump BPM on silence and allows manual tap to override Auto-BPM immediately', () => {
    const clock = new BeatClock({ bpm: 126, mode: 'auto' })
    clock.start(0)
    const frameMs = 1000 / 60
    for (let t = frameMs; t <= 6000; t += frameMs) {
      const res = clock.update(t, 0, false)
      expect(res.bpmChanged).toBe(false)
    }
    expect(clock.bpm).toBe(126)
    expect(clock.confidence).toBe(0)

    // Manual tap immediately overrides auto mode and updates BPM.
    const beat136 = 60000 / 136
    clock.tap(7000)
    expect(clock.mode).toBe('tap')
    const second = clock.tap(7000 + beat136)
    expect(Math.abs(second.bpm - 136)).toBeLessThan(0.5)
  })

  it('applies gentle PLL rate pull strictly within +/- 4% on kicks in auto mode and ignores PLL in lock mode', () => {
    const autoClock = new BeatClock({ bpm: 120, mode: 'auto' })
    autoClock.start(0)
    // Repeatedly feed kicks slightly ahead of the 120 BPM beat grid (450 ms instead of 500 ms).
    const frameMs = 1000 / 60
    let nextKick = 450
    let sawPull = false
    for (let t = frameMs; t <= 3000; t += frameMs) {
      const kick = t >= nextKick
      if (kick) nextKick += 450
      autoClock.update(t, 0, kick)
      expect(autoClock.pllRate).toBeGreaterThanOrEqual(1 - PLL_MAX_DEVIATION - 1e-9)
      expect(autoClock.pllRate).toBeLessThanOrEqual(1 + PLL_MAX_DEVIATION + 1e-9)
      if (Math.abs(autoClock.pllRate - 1) > 0.002) sawPull = true
    }
    expect(sawPull).toBe(true)

    // Lock mode: PLL must stay strictly at 1.0 and BPM must never drift.
    const lockClock = new BeatClock({ bpm: 120, mode: 'lock' })
    lockClock.start(0)
    nextKick = 450
    for (let t = frameMs; t <= 6000; t += frameMs) {
      const kick = t >= nextKick
      if (kick) nextKick += 450
      lockClock.update(t, kick ? 0.9 : 0, kick)
      expect(lockClock.pllRate).toBe(1)
      expect(lockClock.bpm).toBe(120)
    }
  })
})
