import type { Levels, Tick } from '../../audio/engine.ts'

export type ClipPresetId = '16:9' | '1:1' | '9:16'
export type ClipFps = 24 | 30 | 60

export type ClipPreset = {
  readonly id: ClipPresetId
  readonly width: number
  readonly height: number
  readonly label: string
}

/** Social-ready aspect presets with even H.264 4:2:0 pixel dimensions. */
export const CLIP_PRESETS: Readonly<Record<ClipPresetId, ClipPreset>> = {
  '16:9': { id: '16:9', width: 1280, height: 720, label: '16:9 · 1280×720' },
  '1:1': { id: '1:1', width: 1080, height: 1080, label: '1:1 · 1080×1080' },
  '9:16': { id: '9:16', width: 720, height: 1280, label: '9:16 · 720×1280' },
}

export const MIN_CLIP_DURATION_SECONDS = 1
export const MAX_CLIP_DURATION_SECONDS = 60
export const MIN_CLIP_BPM = 20
export const MAX_CLIP_BPM = 300
export const VALID_CLIP_FPS: readonly ClipFps[] = [24, 30, 60]

/** First-order crossover frequencies (Hz) for offline 3-band PCM level extraction. */
const LOW_CROSSOVER_HZ = 250
const HIGH_CROSSOVER_HZ = 2500

export type ClipTimelineInput = {
  durationSeconds: number
  fps: number
  bpm: number
  swing?: number
  startStep?: number
}

export type ClipTimeline = {
  readonly durationSeconds: number
  readonly fps: ClipFps
  readonly bpm: number
  readonly swing: number
  readonly startStep: number
  readonly frameCount: number
  readonly frameDurationSeconds: number
  readonly frameTimes: readonly number[]
  readonly ticks: readonly Tick[]
}

function isValidFps(value: number): value is ClipFps {
  return value === 24 || value === 30 || value === 60
}

/**
 * Builds an exact deterministic step and video-frame timeline over `[0, durationSeconds)`.
 * Matches `clock.worklet.js` and `timerClock` swing math (`odd step += swing * stepSeconds * 0.5`).
 */
export function buildClipTimeline(input: ClipTimelineInput): ClipTimeline {
  const { durationSeconds, fps, bpm, swing = 0, startStep = 0 } = input

  if (
    !Number.isFinite(durationSeconds) ||
    durationSeconds < MIN_CLIP_DURATION_SECONDS ||
    durationSeconds > MAX_CLIP_DURATION_SECONDS
  ) {
    throw new RangeError(
      `Clip duration must be between ${MIN_CLIP_DURATION_SECONDS} and ${MAX_CLIP_DURATION_SECONDS} seconds.`,
    )
  }
  if (!isValidFps(fps)) {
    throw new RangeError(`Clip fps must be one of ${VALID_CLIP_FPS.join(', ')}.`)
  }
  if (!Number.isFinite(bpm) || bpm < MIN_CLIP_BPM || bpm > MAX_CLIP_BPM) {
    throw new RangeError(`Clip bpm must be between ${MIN_CLIP_BPM} and ${MAX_CLIP_BPM}.`)
  }
  if (!Number.isFinite(swing) || swing < 0 || swing > 1) {
    throw new RangeError('Clip swing must be between 0 and 1.')
  }
  if (!Number.isFinite(startStep) || !Number.isInteger(startStep) || startStep < 0) {
    throw new RangeError('Clip startStep must be a non-negative integer.')
  }

  const frameCount = Math.round(durationSeconds * fps)
  const frameDurationSeconds = 1 / fps
  const frameTimes: number[] = Array.from({ length: frameCount }, (_, i) => i / fps)

  const stepSeconds = 60 / bpm / 4
  const ticks: Tick[] = []
  for (let offset = 0; ; offset += 1) {
    const step = startStep + offset
    const gridTime = offset * stepSeconds
    const time = gridTime + (step % 2 === 1 ? swing * stepSeconds * 0.5 : 0)
    if (time >= durationSeconds) break
    ticks.push({ step, time, stepSeconds })
  }

  return {
    durationSeconds,
    fps,
    bpm,
    swing,
    startStep,
    frameCount,
    frameDurationSeconds,
    frameTimes,
    ticks,
  }
}

function clamp01(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  return value >= 1 ? 1 : value
}

/**
 * Extracts deterministic per-frame `{ rms, low, mid, high }` (0..1) audio reactivity levels directly
 * from stereo PCM samples using continuous first-order complementary low-pass (~250 Hz) and
 * high-pass (~2500 Hz) filters across frame windows, without requiring a live `AnalyserNode`.
 */
export function extractFrameLevels(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  fps: number,
  frameCount: number,
): Levels[] {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new RangeError('sampleRate must be a positive finite number.')
  }
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new RangeError('fps must be a positive finite number.')
  }
  if (!Number.isFinite(frameCount) || !Number.isInteger(frameCount) || frameCount < 0) {
    throw new RangeError('frameCount must be a non-negative integer.')
  }

  const totalSamples = Math.min(left.length, right.length)
  // Complementary 1st-order bilinear (Tustin) crossover: exact -3 dB at 250 Hz & 2500 Hz, low + mid + high === mono.
  const kLow = Math.tan((Math.PI * Math.min(LOW_CROSSOVER_HZ, sampleRate * 0.45)) / sampleRate)
  const bLow = kLow / (1 + kLow)
  const aLow = (1 - kLow) / (1 + kLow)

  const kHigh = Math.tan((Math.PI * Math.min(HIGH_CROSSOVER_HZ, sampleRate * 0.45)) / sampleRate)
  const bHighLp = kHigh / (1 + kHigh)
  const bHighHp = 1 / (1 + kHigh)
  const aHigh = (1 - kHigh) / (1 + kHigh)

  let prevMono = 0
  let lpLow = 0
  let lpHigh = 0
  let hpHigh = 0
  const result: Levels[] = []

  for (let frame = 0; frame < frameCount; frame += 1) {
    const start = Math.floor((frame * sampleRate) / fps)
    const end = Math.min(totalSamples, Math.floor(((frame + 1) * sampleRate) / fps))
    const count = end - start
    if (count <= 0) {
      result.push({ rms: 0, low: 0, mid: 0, high: 0 })
      continue
    }

    let sumTotal = 0
    let sumLow = 0
    let sumMid = 0
    let sumHigh = 0

    for (let i = start; i < end; i += 1) {
      const rawL = left[i]!
      const rawR = right[i]!
      const l = Number.isFinite(rawL) ? rawL : 0
      const r = Number.isFinite(rawR) ? rawR : 0
      const mono = 0.5 * (l + r)

      lpLow = bLow * (mono + prevMono) + aLow * lpLow
      lpHigh = bHighLp * (mono + prevMono) + aHigh * lpHigh
      hpHigh = bHighHp * (mono - prevMono) + aHigh * hpHigh
      prevMono = mono

      const low = lpLow
      const mid = lpHigh - lpLow
      const high = hpHigh

      sumTotal += mono * mono
      sumLow += low * low
      sumMid += mid * mid
      sumHigh += high * high
    }

    result.push({
      rms: clamp01(Math.sqrt(sumTotal / count) * Math.SQRT2),
      low: clamp01(Math.sqrt(sumLow / count) * Math.SQRT2),
      mid: clamp01(Math.sqrt(sumMid / count) * Math.SQRT2),
      high: clamp01(Math.sqrt(sumHigh / count) * Math.SQRT2),
    })
  }

  return result
}
