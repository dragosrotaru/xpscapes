import { describe, expect, it } from 'vitest'
import { CLIP_PRESETS, buildClipTimeline, extractFrameLevels } from './_domain/timeline.ts'

function sineStereo(
  freqHz: number,
  sampleRate: number,
  durationSeconds: number,
  amplitude = 1,
): [Float32Array, Float32Array] {
  const length = Math.round(sampleRate * durationSeconds)
  const left = new Float32Array(length)
  const right = new Float32Array(length)
  for (let i = 0; i < length; i += 1) {
    const sample = amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate)
    left[i] = sample
    right[i] = sample
  }
  return [left, right]
}

describe('CLIP_PRESETS', () => {
  it('defines exact social aspect ratios with even H.264 dimensions', () => {
    expect(CLIP_PRESETS['16:9']).toMatchObject({ width: 1280, height: 720 })
    expect(CLIP_PRESETS['1:1']).toMatchObject({ width: 1080, height: 1080 })
    expect(CLIP_PRESETS['9:16']).toMatchObject({ width: 720, height: 1280 })
    for (const preset of Object.values(CLIP_PRESETS)) {
      expect(preset.width % 2).toBe(0)
      expect(preset.height % 2).toBe(0)
    }
  })
})

describe('buildClipTimeline', () => {
  it('computes exact deterministic frames and straight ticks covering [0, durationSeconds)', () => {
    // 120 BPM => 16th-note stepSeconds = 0.125 s => exactly 16 ticks in 2 seconds ([0, 2)).
    const a = buildClipTimeline({ durationSeconds: 2, fps: 30, bpm: 120, swing: 0, startStep: 0 })
    const b = buildClipTimeline({ durationSeconds: 2, fps: 30, bpm: 120, swing: 0, startStep: 0 })

    expect(a).toEqual(b)
    expect(a.frameCount).toBe(60)
    expect(a.frameTimes).toHaveLength(60)
    expect(a.frameTimes[0]).toBe(0)
    expect(a.frameTimes[15]).toBeCloseTo(0.5, 10)
    expect(a.frameTimes[59]).toBeCloseTo(59 / 30, 10)

    expect(a.ticks).toHaveLength(16)
    expect(a.ticks[0]).toEqual({ step: 0, time: 0, stepSeconds: 0.125 })
    expect(a.ticks[15]).toEqual({ step: 15, time: 1.875, stepSeconds: 0.125 })
    expect(a.ticks.every((tick) => tick.time >= 0 && tick.time < 2)).toBe(true)
  })

  it('applies exact swing offsets to odd step numbers and honors startStep', () => {
    // 120 BPM => stepSeconds = 0.125, swing = 0.5 => odd steps delayed by 0.5 * 0.125 * 0.5 = 0.03125 s.
    const fromEven = buildClipTimeline({ durationSeconds: 1, fps: 24, bpm: 120, swing: 0.5, startStep: 16 })
    expect(fromEven.frameCount).toBe(24)
    expect(fromEven.ticks[0]).toEqual({ step: 16, time: 0, stepSeconds: 0.125 })
    expect(fromEven.ticks[1]!.step).toBe(17)
    expect(fromEven.ticks[1]!.time).toBeCloseTo(0.125 + 0.03125, 10)
    expect(fromEven.ticks[2]!.step).toBe(18)
    expect(fromEven.ticks[2]!.time).toBeCloseTo(0.25, 10)

    // Starting on an odd step applies swing to offset 0 (step 3) and leaves step 4 unswung.
    const fromOdd = buildClipTimeline({ durationSeconds: 1, fps: 60, bpm: 120, swing: 0.5, startStep: 3 })
    expect(fromOdd.frameCount).toBe(60)
    expect(fromOdd.ticks[0]!.step).toBe(3)
    expect(fromOdd.ticks[0]!.time).toBeCloseTo(0.03125, 10)
    expect(fromOdd.ticks[1]!.step).toBe(4)
    expect(fromOdd.ticks[1]!.time).toBeCloseTo(0.125, 10)
    expect(fromOdd.ticks.at(-1)!.time).toBeLessThan(1)
  })

  it('rejects out-of-range duration, fps, bpm, swing, and startStep', () => {
    expect(() => buildClipTimeline({ durationSeconds: 0.5, fps: 30, bpm: 120 })).toThrow(RangeError)
    expect(() => buildClipTimeline({ durationSeconds: 61, fps: 30, bpm: 120 })).toThrow(RangeError)
    expect(() => buildClipTimeline({ durationSeconds: Number.NaN, fps: 30, bpm: 120 })).toThrow(RangeError)
    expect(() => buildClipTimeline({ durationSeconds: 5, fps: 25, bpm: 120 })).toThrow(RangeError)
    expect(() => buildClipTimeline({ durationSeconds: 5, fps: 30, bpm: 19 })).toThrow(RangeError)
    expect(() => buildClipTimeline({ durationSeconds: 5, fps: 30, bpm: 301 })).toThrow(RangeError)
    expect(() => buildClipTimeline({ durationSeconds: 5, fps: 30, bpm: 120, swing: -0.1 })).toThrow(RangeError)
    expect(() => buildClipTimeline({ durationSeconds: 5, fps: 30, bpm: 120, swing: 1.1 })).toThrow(RangeError)
    expect(() => buildClipTimeline({ durationSeconds: 5, fps: 30, bpm: 120, startStep: -1 })).toThrow(RangeError)
    expect(() => buildClipTimeline({ durationSeconds: 5, fps: 30, bpm: 120, startStep: 1.5 })).toThrow(RangeError)
  })
})

describe('extractFrameLevels', () => {
  const sampleRate = 48_000
  const fps = 30
  const durationSeconds = 1
  const frameCount = 30

  it('returns exact zeros for digital silence', () => {
    const silence = new Float32Array(sampleRate)
    const levels = extractFrameLevels(silence, silence, sampleRate, fps, frameCount)

    expect(levels).toHaveLength(frameCount)
    for (const frame of levels) {
      expect(frame).toEqual({ rms: 0, low: 0, mid: 0, high: 0 })
    }
  })

  it('separates pure 100 Hz (low), 1 kHz (mid), and 6 kHz (high) sine tones accurately', () => {
    const [lowL, lowR] = sineStereo(100, sampleRate, durationSeconds)
    const lowLevels = extractFrameLevels(lowL, lowR, sampleRate, fps, frameCount)
    const lowSteady = lowLevels[15]!
    expect(lowSteady.rms).toBeGreaterThan(0.95)
    expect(lowSteady.low).toBeGreaterThan(0.8)
    expect(lowSteady.low).toBeGreaterThan(lowSteady.mid * 2)
    expect(lowSteady.high).toBeLessThan(0.1)

    const [midL, midR] = sineStereo(1_000, sampleRate, durationSeconds)
    const midLevels = extractFrameLevels(midL, midR, sampleRate, fps, frameCount)
    const midSteady = midLevels[15]!
    expect(midSteady.rms).toBeGreaterThan(0.95)
    expect(midSteady.mid).toBeGreaterThan(0.75)
    expect(midSteady.mid).toBeGreaterThan(midSteady.low * 2.5)
    expect(midSteady.mid).toBeGreaterThan(midSteady.high * 1.8)

    const [highL, highR] = sineStereo(6_000, sampleRate, durationSeconds)
    const highLevels = extractFrameLevels(highL, highR, sampleRate, fps, frameCount)
    const highSteady = highLevels[15]!
    expect(highSteady.rms).toBeGreaterThan(0.95)
    expect(highSteady.high).toBeGreaterThan(0.8)
    expect(highSteady.high).toBeGreaterThan(highSteady.mid * 2)
    expect(highSteady.low).toBeLessThan(0.1)
  })

  it('sanitizes non-finite PCM samples, pads short buffers, and is strictly deterministic', () => {
    const left = new Float32Array(sampleRate / 2)
    const right = new Float32Array(sampleRate / 2)
    left[0] = Number.NaN
    right[0] = Number.POSITIVE_INFINITY
    left[1] = Number.NEGATIVE_INFINITY
    right[1] = 0.5

    const run1 = extractFrameLevels(left, right, sampleRate, fps, frameCount)
    const run2 = extractFrameLevels(left, right, sampleRate, fps, frameCount)
    expect(run1).toEqual(run2)
    expect(Number.isFinite(run1[0]!.rms)).toBe(true)
    expect(run1[25]).toEqual({ rms: 0, low: 0, mid: 0, high: 0 })
  })

  it('rejects invalid sampleRate, fps, or frameCount', () => {
    const pcm = new Float32Array(16)
    expect(() => extractFrameLevels(pcm, pcm, 0, 30, 1)).toThrow(RangeError)
    expect(() => extractFrameLevels(pcm, pcm, 48_000, 0, 1)).toThrow(RangeError)
    expect(() => extractFrameLevels(pcm, pcm, 48_000, 30, -1)).toThrow(RangeError)
    expect(() => extractFrameLevels(pcm, pcm, 48_000, 30, 1.5)).toThrow(RangeError)
  })
})
