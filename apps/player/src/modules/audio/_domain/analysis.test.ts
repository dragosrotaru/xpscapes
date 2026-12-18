import { describe, expect, it } from 'vitest'
import {
  AudioAnalyzer,
  CLAP_REFRACTORY_MS,
  CLIP_THRESHOLD,
  HAT_REFRACTORY_MS,
  KICK_REFRACTORY_MS,
  freqBinRange,
} from './analysis.ts'

function spectrumWithHz(
  sampleRate: number,
  fftSize: number,
  tones: readonly { hz: number; amp: number; widthBins?: number }[],
): Float32Array {
  const bins = new Float32Array(fftSize / 2)
  const binHz = sampleRate / fftSize
  for (const { hz, amp, widthBins = 1 } of tones) {
    const center = Math.round(hz / binHz)
    for (let offset = -widthBins; offset <= widthBins; offset++) {
      const idx = center + offset
      if (idx >= 1 && idx < bins.length) bins[idx] = Math.max(bins[idx]!, amp)
    }
  }
  return bins
}

function sineTimeDomain(length: number, amplitude: number): Float32Array {
  const out = new Float32Array(length)
  for (let i = 0; i < length; i++) out[i] = amplitude * Math.sin((2 * Math.PI * i) / 32)
  return out
}

describe('AudioAnalyzer', () => {
  it('computes bin ranges dynamically from sampleRate and fftSize without hardcoded indices', () => {
    const at48k = new AudioAnalyzer({ sampleRate: 48000, fftSize: 2048 })
    const at44k = new AudioAnalyzer({ sampleRate: 44100, fftSize: 2048 })
    const at96k = new AudioAnalyzer({ sampleRate: 96000, fftSize: 4096 })

    // Contiguous band partition: low ends where mid begins, mid ends where high begins.
    expect(at48k.lowBins[1]).toBe(at48k.midBins[0])
    expect(at48k.midBins[1]).toBe(at48k.highBins[0])
    expect(at44k.lowBins[1]).toBe(at44k.midBins[0])
    expect(at44k.midBins[1]).toBe(at44k.highBins[0])

    // 96 kHz / 4096 has identical Hz/bin resolution to 48 kHz / 2048, so bins match.
    expect(at96k.lowBins).toEqual(at48k.lowBins)
    expect(at96k.midBins).toEqual(at48k.midBins)
    expect(at96k.highBins).toEqual(at48k.highBins)

    // 44.1 kHz / 2048 has finer Hz/bin than 48 kHz / 2048, so high upper bin index is higher.
    expect(at44k.highBins[1]).toBeGreaterThan(at48k.highBins[1])

    // Verify bin frequencies correspond accurately to requested Hz ranges.
    const [lowStart, lowEnd] = freqBinRange(48000, 2048, 30, 180, 'partition')
    const binHz = 48000 / 2048
    expect(lowStart * binHz).toBeLessThanOrEqual(40)
    expect(lowEnd * binHz).toBeGreaterThanOrEqual(170)
    expect(lowEnd * binHz).toBeLessThanOrEqual(200)
  })

  it('outputs zero levels, zero onset, and no clip on silence and sub-floor noise', () => {
    const analyzer = new AudioAnalyzer({ sampleRate: 48000, fftSize: 2048 })
    const silentSpec = new Float32Array(1024)
    const silentTime = new Float32Array(2048)

    for (let i = 0; i < 60; i++) {
      const frame = analyzer.analyzeMagnitudes(silentSpec, silentTime, i * (1000 / 60))
      expect(frame.rms).toBe(0)
      expect(frame.energy).toBe(0)
      expect(frame.low).toBe(0)
      expect(frame.bass).toBe(0)
      expect(frame.mid).toBe(0)
      expect(frame.high).toBe(0)
      expect(frame.onset).toBe(0)
      expect(frame.clip).toBe(false)
      expect(frame.kickHit).toBe(false)
      expect(frame.clapHit).toBe(false)
      expect(frame.hatHit).toBe(false)
    }

    // Very quiet room hiss below quiet-floor gate must stay gated at zero.
    const quietSpec = new Float32Array(1024).fill(0.005)
    const quietTime = new Float32Array(2048).fill(0.001)
    const quietFrame = analyzer.analyzeMagnitudes(quietSpec, quietTime, 2000)
    expect(quietFrame.rms).toBe(0)
    expect(quietFrame.low).toBe(0)
    expect(quietFrame.mid).toBe(0)
    expect(quietFrame.high).toBe(0)
    expect(quietFrame.kickHit).toBe(false)
  })

  it('cleanly separates low (30-180 Hz), mid (180-2500 Hz), and high (2500-14000 Hz) bands', () => {
    const sampleRate = 48000
    const fftSize = 2048
    const time = sineTimeDomain(fftSize, 0.5)

    // Pure 70 Hz sub-bass -> low only.
    const lowAnalyzer = new AudioAnalyzer({ sampleRate, fftSize })
    const lowSpec = spectrumWithHz(sampleRate, fftSize, [{ hz: 70, amp: 0.9, widthBins: 1 }])
    let lowFrame = lowAnalyzer.analyzeMagnitudes(lowSpec, time, 0)
    for (let i = 1; i <= 10; i++) lowFrame = lowAnalyzer.analyzeMagnitudes(lowSpec, time, i * 16)
    expect(lowFrame.low).toBeGreaterThan(0.5)
    expect(lowFrame.bass).toBe(lowFrame.low)
    expect(lowFrame.mid).toBe(0)
    expect(lowFrame.high).toBe(0)

    // Pure 1000 Hz mid tone -> mid only.
    const midAnalyzer = new AudioAnalyzer({ sampleRate, fftSize })
    const midSpec = spectrumWithHz(sampleRate, fftSize, [{ hz: 1000, amp: 0.9, widthBins: 3 }])
    let midFrame = midAnalyzer.analyzeMagnitudes(midSpec, time, 0)
    for (let i = 1; i <= 10; i++) midFrame = midAnalyzer.analyzeMagnitudes(midSpec, time, i * 16)
    expect(midFrame.mid).toBeGreaterThan(0.3)
    expect(midFrame.low).toBe(0)
    expect(midFrame.high).toBe(0)

    // Pure 8000 Hz high tone -> high only.
    const highAnalyzer = new AudioAnalyzer({ sampleRate, fftSize })
    const highSpec = spectrumWithHz(sampleRate, fftSize, [{ hz: 8000, amp: 0.9, widthBins: 6 }])
    let highFrame = highAnalyzer.analyzeMagnitudes(highSpec, time, 0)
    for (let i = 1; i <= 10; i++) highFrame = highAnalyzer.analyzeMagnitudes(highSpec, time, i * 16)
    expect(highFrame.high).toBeGreaterThan(0.2)
    expect(highFrame.low).toBe(0)
    expect(highFrame.mid).toBe(0)
  })

  it('detects 128 BPM kick pulses accurately and enforces the 250 ms kick refractory lock', () => {
    const sampleRate = 48000
    const fftSize = 2048
    const analyzer = new AudioAnalyzer({ sampleRate, fftSize, sensitivity: 0.5 })
    const beatMs = 60000 / 128 // 468.75 ms
    const frameMs = 1000 / 60
    const quietSpec = new Float32Array(fftSize / 2)
    const quietTime = new Float32Array(fftSize)
    const kickSpec = spectrumWithHz(sampleRate, fftSize, [{ hz: 65, amp: 0.85, widthBins: 2 }])
    const kickTime = sineTimeDomain(fftSize, 0.7)

    // Prime frame 0 with silence.
    analyzer.analyzeMagnitudes(quietSpec, quietTime, 0)

    const kickTimes: number[] = []
    const totalMs = beatMs * 8 + 100
    for (let t = frameMs; t <= totalMs; t += frameMs) {
      const phaseInBeat = t % beatMs
      // 35 ms kick transient at each beat boundary, followed by decay to silence.
      const isKick = phaseInBeat < 35
      const frame = analyzer.analyzeMagnitudes(isKick ? kickSpec : quietSpec, isKick ? kickTime : quietTime, t)
      if (frame.kickHit) kickTimes.push(t)
    }

    // Should catch 8 kicks (beats 1..8) without double-triggering on the 2-frame pulse width.
    expect(kickTimes.length).toBeGreaterThanOrEqual(7)
    expect(kickTimes.length).toBeLessThanOrEqual(9)
    for (let i = 1; i < kickTimes.length; i++) {
      const delta = kickTimes[i]! - kickTimes[i - 1]!
      expect(delta).toBeGreaterThanOrEqual(KICK_REFRACTORY_MS)
      expect(Math.abs(delta - beatMs)).toBeLessThan(frameMs * 2.5)
    }
  })

  it('enforces clap (180 ms) and hat (90 ms) refractory locks independently', () => {
    const sampleRate = 48000
    const fftSize = 2048
    const analyzer = new AudioAnalyzer({ sampleRate, fftSize, sensitivity: 0.6 })
    const quietSpec = new Float32Array(fftSize / 2)
    const time = sineTimeDomain(fftSize, 0.4)
    const clapSpec = spectrumWithHz(sampleRate, fftSize, [{ hz: 1200, amp: 0.9, widthBins: 10 }])
    const hatSpec = spectrumWithHz(sampleRate, fftSize, [{ hz: 9000, amp: 0.9, widthBins: 25 }])

    analyzer.analyzeMagnitudes(quietSpec, time, 0)
    // Trigger clap at t = 20 ms
    expect(analyzer.analyzeMagnitudes(clapSpec, time, 20).clapHit).toBe(true)
    // Reset spectrum then hit again at t = 120 ms (< 180 ms refractory): must NOT trigger.
    analyzer.analyzeMagnitudes(quietSpec, time, 70)
    expect(analyzer.analyzeMagnitudes(clapSpec, time, 120).clapHit).toBe(false)
    // Reset spectrum then hit at t = 20 + CLAP_REFRACTORY_MS + 10: MUST trigger.
    analyzer.analyzeMagnitudes(quietSpec, time, 170)
    expect(analyzer.analyzeMagnitudes(clapSpec, time, 20 + CLAP_REFRACTORY_MS + 10).clapHit).toBe(true)

    // Hat refractory lock (90 ms)
    analyzer.analyzeMagnitudes(quietSpec, time, 400)
    expect(analyzer.analyzeMagnitudes(hatSpec, time, 420).hatHit).toBe(true)
    analyzer.analyzeMagnitudes(quietSpec, time, 450)
    expect(analyzer.analyzeMagnitudes(hatSpec, time, 480).hatHit).toBe(false)
    analyzer.analyzeMagnitudes(quietSpec, time, 500)
    expect(analyzer.analyzeMagnitudes(hatSpec, time, 420 + HAT_REFRACTORY_MS + 10).hatHit).toBe(true)
  })

  it('detects clipping when peak >= 0.98 and does not clip below threshold', () => {
    const analyzer = new AudioAnalyzer({ sampleRate: 48000, fftSize: 2048 })
    const spec = new Float32Array(1024)

    const clean = new Float32Array(2048)
    clean[100] = CLIP_THRESHOLD - 0.01
    expect(analyzer.analyzeMagnitudes(spec, clean, 0).clip).toBe(false)

    const clippedPos = new Float32Array(2048)
    clippedPos[100] = CLIP_THRESHOLD
    const posRes = analyzer.analyzeMagnitudes(spec, clippedPos, 16)
    expect(posRes.clip).toBe(true)
    expect(posRes.peak).toBeCloseTo(CLIP_THRESHOLD, 5)

    const clippedNeg = new Float32Array(2048)
    clippedNeg[512] = -0.995
    const negRes = analyzer.analyzeMagnitudes(spec, clippedNeg, 32)
    expect(negRes.clip).toBe(true)
    expect(negRes.peak).toBeCloseTo(0.995, 5)
  })

  it('normalizes via slow adaptive gain over ~8 s and converts byte spectra cleanly', () => {
    const analyzer = new AudioAnalyzer({ sampleRate: 48000, fftSize: 2048 })
    const quietTone = sineTimeDomain(2048, 0.12) // raw RMS ~ 0.085
    const bytes = new Uint8Array(1024)
    bytes[3] = 200 // ~70 Hz bin

    const initial = analyzer.analyzeBytes(bytes, quietTone, 0)
    let afterEightSec = initial
    for (let i = 1; i <= 480; i++) {
      afterEightSec = analyzer.analyzeBytes(bytes, quietTone, i * (1000 / 60))
    }
    // Over 8 seconds, the adaptive ceiling relaxes down toward the steady 0.085 RMS signal, lifting normalized energy.
    expect(afterEightSec.rms).toBeGreaterThan(initial.rms)
    expect(afterEightSec.rms).toBeGreaterThan(0.55)
    expect(afterEightSec.rms).toBeLessThanOrEqual(1)
  })
})
