import type { LiveEnv } from '../../studio/live/env.ts'
import type { VisualRenderer } from '../../visual/backend.ts'
import { VisualDriver } from '../../visual/driver.ts'
import { createRenderer } from '../../visual/renderer.ts'
import { muxMp4, type Mp4AudioSample, type Mp4VideoSample } from '../_domain/mp4-muxer.ts'
import { CLIP_PRESETS, extractFrameLevels, type ClipFps, type ClipPresetId } from '../_domain/timeline.ts'
import { encodeWavPcm16 } from '../_domain/wav.ts'
import { DEFAULT_EXPORT_SAMPLE_RATE, renderOfflineAudio, throwIfAborted } from './audio-render.ts'
import { cloneLiveEnv } from './env-clone.ts'
import { PictureHost } from './picture-host.ts'

export type ClipExportFormat = 'mp4' | 'wav'

export type ClipExportPhase = 'audio' | 'visual' | 'encode' | 'mux'

export type ClipExportProgress = {
  readonly phase: ClipExportPhase
  /** Overall export progress in `0..1`. */
  readonly progress: number
  readonly frame?: number
  readonly totalFrames?: number
  readonly detail?: string
}

export type ClipExportOptions = {
  format: ClipExportFormat
  durationSeconds: number
  preset?: ClipPresetId
  fps?: ClipFps
  startStep?: number
  sampleRate?: number
  seed?: number
  entry?: string
  onProgress?: (progress: ClipExportProgress) => void
  signal?: AbortSignal
}

export type ClipExportResult = {
  readonly blob: Blob
  readonly filename: string
  readonly mime: 'video/mp4' | 'audio/wav'
  readonly durationSeconds: number
  readonly sampleRate: number
  readonly frames?: number
  readonly width?: number
  readonly height?: number
  readonly fps?: ClipFps
}

const VIDEO_CODEC_CANDIDATES = ['avc1.640028', 'avc1.64002a', 'avc1.4d002a', 'avc1.420028', 'avc1.42001f'] as const
const AUDIO_BITRATE_CANDIDATES = [192_000, 128_000, 96_000] as const
const AAC_CHUNK_FRAMES = 1024
const MAX_VIDEO_ENCODE_QUEUE = 8
const TARGET_VIDEO_ENCODE_QUEUE = 4

/** Returns true when WebCodecs H.264 + AAC MP4 export primitives are available in this runtime. */
export function supportsMp4Export(): boolean {
  return (
    typeof globalThis.VideoEncoder === 'function' &&
    typeof globalThis.AudioEncoder === 'function' &&
    typeof globalThis.VideoFrame === 'function' &&
    typeof globalThis.AudioData === 'function'
  )
}

export function formatClipFilename(
  title: string,
  format: ClipExportFormat,
  durationSeconds: number,
  preset?: ClipPresetId,
): string {
  const slug =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'scape'
  const secs = Math.round(durationSeconds)
  if (format === 'wav') return `${slug}-${secs}s.wav`
  const aspect = (preset ?? '16:9').replace(':', 'x')
  return `${slug}-${aspect}-${secs}s.mp4`
}

function toUint8Array(source: AllowSharedBufferSource): Uint8Array<ArrayBuffer> {
  if (source instanceof ArrayBuffer) return new Uint8Array(source.slice(0))
  if (ArrayBuffer.isView(source)) {
    const out = new Uint8Array(new ArrayBuffer(source.byteLength))
    out.set(new Uint8Array(source.buffer, source.byteOffset, source.byteLength))
    return out
  }
  const view = new Uint8Array(source)
  const out = new Uint8Array(new ArrayBuffer(view.byteLength))
  out.set(view)
  return out
}

function copyEncodedChunk(chunk: EncodedVideoChunk | EncodedAudioChunk): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(chunk.byteLength))
  chunk.copyTo(out)
  return out
}

function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0)
  })
}

async function resolveVideoConfig(width: number, height: number, fps: ClipFps): Promise<VideoEncoderConfig> {
  const bitrate = Math.min(12_000_000, Math.max(4_000_000, Math.round(width * height * fps * 0.14)))
  const baseConfigs = (withLatency: boolean): VideoEncoderConfig[] =>
    VIDEO_CODEC_CANDIDATES.map((codec) => ({
      codec,
      width,
      height,
      bitrate,
      framerate: fps,
      avc: { format: 'avc' as const },
      ...(withLatency ? { latencyMode: 'quality' as const } : {}),
    }))

  if (typeof VideoEncoder.isConfigSupported !== 'function') {
    return baseConfigs(true)[0]!
  }

  for (const withLatency of [true, false]) {
    for (const candidate of baseConfigs(withLatency)) {
      try {
        const support = await VideoEncoder.isConfigSupported(candidate)
        if (support.supported) {
          return {
            ...(support.config ?? candidate),
            avc: { format: 'avc' },
          }
        }
      } catch {
        // Try next H.264 profile/level candidate.
      }
    }
  }

  throw new Error('This browser cannot encode H.264 MP4 video at this resolution. Try WAV audio or another aspect.')
}

async function resolveAudioConfig(sampleRate: number, channels: number): Promise<AudioEncoderConfig> {
  const candidates: AudioEncoderConfig[] = AUDIO_BITRATE_CANDIDATES.map((bitrate) => ({
    codec: 'mp4a.40.2',
    sampleRate,
    numberOfChannels: channels,
    bitrate,
  }))

  if (typeof AudioEncoder.isConfigSupported !== 'function') {
    return candidates[0]!
  }

  for (const candidate of candidates) {
    try {
      const support = await AudioEncoder.isConfigSupported(candidate)
      if (support.supported) return support.config ?? candidate
    } catch {
      // Try next AAC-LC bitrate candidate.
    }
  }

  throw new Error('This browser cannot encode AAC audio for MP4. Export WAV audio instead.')
}

function createExportCanvas(width: number, height: number): { canvas: HTMLCanvasElement; cleanup(): void } {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    throw new Error('DOM canvas creation is unavailable in this environment.')
  }
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height

  const dpr =
    typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
      ? window.devicePixelRatio
      : 1
  const cssWidth = dpr < 1 ? Math.round(width / dpr) : width
  const cssHeight = dpr < 1 ? Math.round(height / dpr) : height

  if (canvas.style) {
    canvas.style.position = 'fixed'
    canvas.style.left = '-99999px'
    canvas.style.top = '-99999px'
    canvas.style.width = `${cssWidth}px`
    canvas.style.height = `${cssHeight}px`
    canvas.style.visibility = 'hidden'
    canvas.style.pointerEvents = 'none'
    canvas.style.border = '0'
    canvas.style.padding = '0'
    canvas.style.margin = '0'
  }

  let mounted = false
  if (document.body && typeof document.body.appendChild === 'function') {
    document.body.appendChild(canvas)
    mounted = true
  }

  // Headless / test DOMs without layout engines report clientWidth === 0.
  if (canvas.clientWidth === 0 || canvas.clientHeight === 0) {
    Object.defineProperty(canvas, 'clientWidth', { value: cssWidth, configurable: true })
    Object.defineProperty(canvas, 'clientHeight', { value: cssHeight, configurable: true })
  }

  return {
    canvas,
    cleanup() {
      if (mounted && typeof canvas.remove === 'function') canvas.remove()
    },
  }
}

function disposeRenderer(renderer: VisualRenderer | null): void {
  if (!renderer) return
  try {
    if (renderer.backend === 'webgl2') {
      if ('dispose' in renderer && typeof renderer.dispose === 'function') {
        ;(renderer as VisualRenderer & { dispose(): void }).dispose()
      }
      const loseExt = renderer.gl.getExtension?.('WEBGL_lose_context') as { loseContext?: () => void } | null
      loseExt?.loseContext?.()
    } else if (renderer.backend === 'webgpu') {
      renderer.device.destroy?.()
    }
  } catch {
    // Ignore disposal errors on already-lost GPU contexts.
  }
}

/**
 * Deterministically exports a social-ready `.mp4` (H.264 + AAC-LC) or lossless stereo `.wav` clip
 * from any Scape snapshot with zero frame drops and zero external dependencies.
 */
export async function exportScapeClip(env: LiveEnv, options: ClipExportOptions): Promise<ClipExportResult> {
  const {
    format,
    durationSeconds,
    preset = '16:9',
    fps = 30,
    startStep = 0,
    sampleRate = DEFAULT_EXPORT_SAMPLE_RATE,
    seed,
    entry,
    onProgress,
    signal,
  } = options

  throwIfAborted(signal)

  if (format !== 'mp4' && format !== 'wav') {
    throw new RangeError(`Unsupported clip export format: ${String(format)}.`)
  }
  const presetSpec = CLIP_PRESETS[preset]
  if (!presetSpec) {
    throw new RangeError(`Unsupported clip aspect preset: ${String(preset)}.`)
  }
  if (format === 'mp4' && !supportsMp4Export()) {
    throw new Error('MP4 export requires WebCodecs (VideoEncoder, AudioEncoder, VideoFrame, AudioData).')
  }

  const filename = formatClipFilename(env.title || 'scape', format, durationSeconds, preset)

  // Phase 1: deterministic offline audio render + timeline/event capture.
  onProgress?.({ phase: 'audio', progress: 0, detail: 'Rendering offline audio…' })
  const rendered = await renderOfflineAudio(env, {
    durationSeconds,
    fps,
    startStep,
    sampleRate,
    seed,
    signal,
    onProgress: (frac) => {
      const weight = format === 'wav' ? 0.9 : 0.25
      onProgress?.({ phase: 'audio', progress: frac * weight, detail: 'Rendering offline audio…' })
    },
  })
  throwIfAborted(signal)

  if (format === 'wav') {
    onProgress?.({ phase: 'mux', progress: 0.92, detail: 'Encoding 16-bit WAV…' })
    const wavBytes = encodeWavPcm16(rendered.left, rendered.right, rendered.sampleRate)
    onProgress?.({ phase: 'mux', progress: 1, detail: 'WAV ready.' })
    return {
      blob: new Blob([wavBytes], { type: 'audio/wav' }),
      filename,
      mime: 'audio/wav',
      durationSeconds,
      sampleRate: rendered.sampleRate,
    }
  }

  // Phase 2: deterministic offline visual frame stepping + WebCodecs H.264 / AAC encoding.
  const { width, height } = presetSpec
  const frameCount = Math.round(durationSeconds * fps)
  const frameLevels = extractFrameLevels(rendered.left, rendered.right, rendered.sampleRate, fps, frameCount)
  const dt = 1 / fps
  const keyFrameInterval = fps * 2

  let canvasHandle: { canvas: HTMLCanvasElement; cleanup(): void } | null = null
  let renderer: VisualRenderer | null = null
  let host: PictureHost | null = null
  let videoEncoder: VideoEncoder | null = null
  let audioEncoder: AudioEncoder | null = null
  const visualClone = await cloneLiveEnv(env)

  try {
    throwIfAborted(signal)
    const visualEnv = visualClone.env
    const rootName = entry && visualEnv.form(entry) !== undefined ? entry : 'picture'
    if (visualEnv.form(rootName) === undefined) {
      throw new Error('This Scape has no picture to export as MP4. Export WAV audio instead.')
    }
    // Offline MP4 A/V timestamps are exact: disable any live HDMI sync delay on the isolated export clone.
    if (typeof visualEnv.text === 'function' && visualEnv.text('look/delay') !== undefined) {
      visualEnv.set('look/delay', '0')
    }

    canvasHandle = createExportCanvas(width, height)
    renderer = await createRenderer(canvasHandle.canvas, { maxWidth: width })
    throwIfAborted(signal)

    const [fitWidth, fitHeight] = renderer.fit()
    const videoConfig = await resolveVideoConfig(fitWidth, fitHeight, fps)
    const audioConfig = await resolveAudioConfig(rendered.sampleRate, 2)
    throwIfAborted(signal)

    let virtualTimeMs = 0
    const driver = new VisualDriver(visualEnv, { now: () => virtualTimeMs })
    driver.handle({ type: 'transport', playing: true, paused: false, bpm: rendered.bpm, step: startStep })

    host = new PictureHost(renderer, visualEnv, driver, { entry })
    await host.build()
    throwIfAborted(signal)

    const videoSamples: Mp4VideoSample[] = []
    let videoDescription: Uint8Array | undefined
    const errors: { video: Error | null; audio: Error | null } = { video: null, audio: null }

    videoEncoder = new VideoEncoder({
      output(chunk, meta) {
        if (!videoDescription && meta?.decoderConfig?.description) {
          videoDescription = toUint8Array(meta.decoderConfig.description)
        }
        videoSamples.push({
          data: copyEncodedChunk(chunk),
          timestampUs: chunk.timestamp,
          durationUs: chunk.duration ?? undefined,
          isKey: chunk.type === 'key',
        })
      },
      error(err) {
        errors.video = err instanceof Error ? err : new Error(String(err))
      },
    })
    videoEncoder.configure(videoConfig)

    const audioSamples: Mp4AudioSample[] = []
    let audioDescription: Uint8Array | undefined

    audioEncoder = new AudioEncoder({
      output(chunk, meta) {
        if (!audioDescription && meta?.decoderConfig?.description) {
          audioDescription = toUint8Array(meta.decoderConfig.description)
        }
        audioSamples.push({
          data: copyEncodedChunk(chunk),
          timestampUs: chunk.timestamp,
          durationUs: chunk.duration ?? undefined,
        })
      },
      error(err) {
        errors.audio = err instanceof Error ? err : new Error(String(err))
      },
    })
    audioEncoder.configure(audioConfig)

    let msgCursor = 0
    let wordCursor = 0

    for (let frameIndex = 0; frameIndex < frameCount; frameIndex += 1) {
      throwIfAborted(signal)
      if (errors.video) throw errors.video

      virtualTimeMs = (frameIndex / fps) * 1000

      let wordChanged = false
      while (wordCursor < rendered.wordChanges.length && rendered.wordChanges[wordCursor]!.at <= virtualTimeMs) {
        const change = rendered.wordChanges[wordCursor]!
        visualEnv.playWord(change.name, change.value)
        wordChanged = true
        wordCursor += 1
      }
      if (wordChanged) {
        await host.build()
        throwIfAborted(signal)
      }

      while (msgCursor < rendered.messages.length && rendered.messages[msgCursor]!.at <= virtualTimeMs) {
        driver.handle(rendered.messages[msgCursor]!.message)
        msgCursor += 1
      }

      const levels = frameLevels[frameIndex] ?? { rms: 0, low: 0, mid: 0, high: 0 }
      driver.handle({ type: 'levels', ...levels })

      const uniforms = driver.frame(fitWidth, fitHeight, dt)
      host.updateDynamic(driver.signals)
      renderer.draw(uniforms, dt, (context) => host?.drawModels(context, driver.signals))

      const timestampUs = Math.round((frameIndex * 1_000_000) / fps)
      const nextTimestampUs = Math.round(((frameIndex + 1) * 1_000_000) / fps)
      const durationUs = Math.max(1, nextTimestampUs - timestampUs)

      // Capture the rendered frame synchronously before yielding so WebGL2 preserveDrawingBuffer=false stays exact.
      const frame = new VideoFrame(canvasHandle.canvas, { timestamp: timestampUs, duration: durationUs })
      try {
        videoEncoder.encode(frame, { keyFrame: frameIndex === 0 || frameIndex % keyFrameInterval === 0 })
      } finally {
        frame.close()
      }

      if (errors.video) throw errors.video

      const visualProgress = 0.25 + ((frameIndex + 1) / frameCount) * 0.6
      onProgress?.({
        phase: 'visual',
        progress: visualProgress,
        frame: frameIndex + 1,
        totalFrames: frameCount,
        detail: `Rendering frame ${frameIndex + 1} / ${frameCount}…`,
      })

      if (videoEncoder.encodeQueueSize > MAX_VIDEO_ENCODE_QUEUE) {
        while (videoEncoder.encodeQueueSize > TARGET_VIDEO_ENCODE_QUEUE) {
          throwIfAborted(signal)
          if (errors.video) throw errors.video
          await yieldToEventLoop()
        }
      } else if ((frameIndex + 1) % 4 === 0) {
        await yieldToEventLoop()
      }
    }

    // Phase 3: encode stereo PCM into AAC-LC frames and flush both encoders.
    onProgress?.({ phase: 'encode', progress: 0.86, detail: 'Encoding AAC audio…' })
    const totalSamples = rendered.left.length
    for (let offset = 0; offset < totalSamples; offset += AAC_CHUNK_FRAMES) {
      throwIfAborted(signal)
      if (errors.audio) throw errors.audio
      const frames = Math.min(AAC_CHUNK_FRAMES, totalSamples - offset)
      const planar = new Float32Array(frames * 2)
      planar.set(rendered.left.subarray(offset, offset + frames), 0)
      planar.set(rendered.right.subarray(offset, offset + frames), frames)
      const audioData = new AudioData({
        format: 'f32-planar',
        sampleRate: rendered.sampleRate,
        numberOfFrames: frames,
        numberOfChannels: 2,
        timestamp: Math.round((offset * 1_000_000) / rendered.sampleRate),
        data: planar,
      })
      try {
        audioEncoder.encode(audioData)
      } finally {
        audioData.close()
      }
    }

    onProgress?.({ phase: 'encode', progress: 0.91, detail: 'Flushing encoders…' })
    await Promise.all([videoEncoder.flush(), audioEncoder.flush()])
    throwIfAborted(signal)
    if (errors.video) throw errors.video
    if (errors.audio) throw errors.audio

    // Phase 4: mux H.264 + AAC into a fast-start ISO BMFF MP4.
    onProgress?.({ phase: 'mux', progress: 0.95, detail: 'Muxing MP4…' })
    const mp4Bytes = muxMp4({
      video: {
        width: fitWidth,
        height: fitHeight,
        fps,
        description: videoDescription,
        samples: videoSamples,
      },
      audio:
        audioSamples.length > 0
          ? {
              sampleRate: rendered.sampleRate,
              channels: 2,
              description: audioDescription,
              samples: audioSamples,
            }
          : undefined,
    })

    onProgress?.({ phase: 'mux', progress: 1, detail: 'MP4 ready.' })
    return {
      blob: new Blob([mp4Bytes], { type: 'video/mp4' }),
      filename,
      mime: 'video/mp4',
      durationSeconds,
      sampleRate: rendered.sampleRate,
      frames: frameCount,
      width: fitWidth,
      height: fitHeight,
      fps,
    }
  } finally {
    if (videoEncoder && videoEncoder.state !== 'closed') {
      try {
        videoEncoder.close()
      } catch {
        // Ignore close errors if encoder already errored.
      }
    }
    if (audioEncoder && audioEncoder.state !== 'closed') {
      try {
        audioEncoder.close()
      } catch {
        // Ignore close errors if encoder already errored.
      }
    }
    host?.dispose()
    disposeRenderer(renderer)
    canvasHandle?.cleanup()
    visualClone.dispose()
  }
}
