import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LANGUAGE } from '@xpscapes/scape-core/lisp/parse'
import { memorySource, type Snapshot } from '@xpscapes/scape-core/scape/source'
import { LiveEnv } from '../studio/live/env.ts'
import { renderOfflineAudio } from './_services/audio-render.ts'
import {
  exportScapeClip,
  formatClipFilename,
  supportsMp4Export,
  type ClipExportProgress,
} from './_services/clip-export.ts'

const FIRST_LIGHT_DIR = join(import.meta.dirname, '../../../../../examples/first-light/content')
const FIRST_LIGHT_TEXTS: Record<string, string> = {
  picture: readFileSync(join(FIRST_LIGHT_DIR, 'picture.pal'), 'utf8'),
  'control/glow': readFileSync(join(FIRST_LIGHT_DIR, 'control/glow.pal'), 'utf8'),
  'words/swell': readFileSync(join(FIRST_LIGHT_DIR, 'words/swell.pal'), 'utf8'),
  'band/keys': readFileSync(join(FIRST_LIGHT_DIR, 'band/keys.pal'), 'utf8'),
  'synth/dawn': readFileSync(join(FIRST_LIGHT_DIR, 'synth/dawn.pal'), 'utf8'),
  tempo: readFileSync(join(FIRST_LIGHT_DIR, 'tempo.pal'), 'utf8'),
}

const TEST_AVCC = new Uint8Array([
  0x01, 0x64, 0x00, 0x28, 0xff, 0xe1, 0x00, 0x06, 0x67, 0x64, 0x00, 0x28, 0xac, 0xd9, 0x01, 0x00, 0x04, 0x68, 0xeb,
  0xe3, 0xcb,
])

async function makeLiveEnv(extraTexts: Record<string, string> = {}, omitPicture = false): Promise<LiveEnv> {
  const texts: Record<string, string> = { ...FIRST_LIGHT_TEXTS, ...extraTexts }
  if (omitPicture) delete texts.picture
  const snapshot: Snapshot = {
    title: 'First Light',
    language: LANGUAGE,
    requires: [],
    used: [],
    texts,
    media: {},
  }
  return LiveEnv.connect(memorySource(snapshot))
}

// ------------------------------------------------------------------ deterministic Web Audio mock

type ScheduledOsc = {
  startTime: number
  stopTime: number
  frequency: number
}

function createMockOfflineAudioContextClass() {
  const instances: { length: number; sampleRate: number; oscillators: ScheduledOsc[] }[] = []

  class MockAudioParam {
    value: number
    constructor(initial = 0) {
      this.value = initial
    }
    setValueAtTime(v: number, _t: number) {
      this.value = v
      return this
    }
    linearRampToValueAtTime(v: number, _t: number) {
      this.value = v
      return this
    }
    exponentialRampToValueAtTime(v: number, _t: number) {
      this.value = v
      return this
    }
    setTargetAtTime(v: number, _t: number, _tau: number) {
      this.value = v
      return this
    }
    cancelScheduledValues(_t: number) {
      return this
    }
  }

  class MockAudioNode {
    connect<T extends MockAudioNode>(dest: T): T {
      return dest
    }
    disconnect(): void {}
  }

  class MockOfflineAudioContext {
    readonly sampleRate: number
    readonly length: number
    readonly currentTime = 0
    readonly destination = new MockAudioNode()
    private readonly oscillators: ScheduledOsc[] = []

    constructor(_channels: number, length: number, sampleRate: number) {
      this.length = length
      this.sampleRate = sampleRate
      instances.push({ length, sampleRate, oscillators: this.oscillators })
    }

    createBuffer(channels: number, length: number, sampleRate: number): AudioBuffer {
      const data = Array.from({ length: channels }, () => new Float32Array(length))
      return {
        numberOfChannels: channels,
        length,
        sampleRate,
        duration: length / sampleRate,
        getChannelData(ch: number) {
          return data[ch]!
        },
      } as unknown as AudioBuffer
    }

    createGain() {
      return Object.assign(new MockAudioNode(), { gain: new MockAudioParam(1) })
    }
    createBiquadFilter() {
      return Object.assign(new MockAudioNode(), {
        type: 'lowpass',
        frequency: new MockAudioParam(350),
        Q: new MockAudioParam(1),
        detune: new MockAudioParam(0),
      })
    }
    createWaveShaper() {
      return Object.assign(new MockAudioNode(), { curve: null, oversample: 'none' })
    }
    createDynamicsCompressor() {
      return Object.assign(new MockAudioNode(), {
        threshold: new MockAudioParam(-24),
        knee: new MockAudioParam(30),
        ratio: new MockAudioParam(12),
        attack: new MockAudioParam(0.003),
        release: new MockAudioParam(0.25),
      })
    }
    createAnalyser() {
      return Object.assign(new MockAudioNode(), {
        fftSize: 1024,
        frequencyBinCount: 512,
        smoothingTimeConstant: 0.8,
        getByteFrequencyData() {},
      })
    }
    createConvolver() {
      return Object.assign(new MockAudioNode(), { buffer: null })
    }
    createDelay(_maxDelay?: number) {
      return Object.assign(new MockAudioNode(), { delayTime: new MockAudioParam(0) })
    }
    createStereoPanner() {
      return Object.assign(new MockAudioNode(), { pan: new MockAudioParam(0) })
    }
    createPeriodicWave(_real: Float32Array, _imag: Float32Array) {
      return {} as PeriodicWave
    }
    createBufferSource() {
      return Object.assign(new MockAudioNode(), {
        buffer: null,
        loop: false,
        playbackRate: new MockAudioParam(1),
        start() {},
        stop() {},
        addEventListener() {},
      })
    }
    createOscillator() {
      const freq = new MockAudioParam(440)
      const record: ScheduledOsc = { startTime: 0, stopTime: this.length / this.sampleRate, frequency: 440 }
      return Object.assign(new MockAudioNode(), {
        type: 'sine',
        frequency: freq,
        detune: new MockAudioParam(0),
        setPeriodicWave() {},
        start: (when = 0) => {
          record.startTime = when
          record.frequency = freq.value
          this.oscillators.push(record)
        },
        stop: (when = this.length / this.sampleRate) => {
          record.stopTime = when
        },
      })
    }

    async startRendering(): Promise<AudioBuffer> {
      const buf = this.createBuffer(2, this.length, this.sampleRate)
      const left = buf.getChannelData(0)
      const right = buf.getChannelData(1)
      // Synthesize a deterministic stereo waveform directly from the scheduled oscillator notes.
      const count = Math.min(this.oscillators.length, 32)
      for (let i = 0; i < count; i += 1) {
        const osc = this.oscillators[i]!
        const startSample = Math.max(0, Math.floor(osc.startTime * this.sampleRate))
        const endSample = Math.min(this.length, Math.floor(osc.stopTime * this.sampleRate))
        const hz = Math.min(4000, Math.max(60, osc.frequency))
        for (let s = startSample; s < endSample; s += 1) {
          const val = 0.04 * Math.sin((2 * Math.PI * hz * s) / this.sampleRate)
          left[s] = left[s]! + val
          right[s] = right[s]! + val * 0.9
        }
      }
      return buf
    }
  }

  return { MockOfflineAudioContext, instances }
}

// ------------------------------------------------------------------ deterministic WebGL2 + DOM + WebCodecs harness

function createMockExportEnvironment() {
  const createdCanvases: {
    width: number
    height: number
    clientWidth: number
    clientHeight: number
    removed: boolean
    lastUniformBytes: Uint8Array | null
  }[] = []
  const deletedResources = { programs: 0, framebuffers: 0, textures: 0, buffers: 0, vaos: 0, contextLost: 0 }
  const closedEncoders = { video: 0, audio: 0, videoFrames: 0, audioData: 0 }
  const encodedVideoFrames: { timestamp: number; duration: number; keyFrame: boolean }[] = []

  const GL = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    INVALID_INDEX: 0xffffffff,
    UNIFORM_BUFFER: 0x8a11,
    DYNAMIC_DRAW: 0x88e8,
    TEXTURE0: 0x84c0,
    TEXTURE_2D: 0x0de1,
    TEXTURE_2D_ARRAY: 0x8c1a,
    SRGB8_ALPHA8: 0x8c43,
    RGBA8: 0x8058,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    LINEAR: 0x2601,
    CLAMP_TO_EDGE: 0x812f,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
    FRAMEBUFFER: 0x8d40,
    COLOR_ATTACHMENT0: 0x8ce0,
    COLOR_BUFFER_BIT: 0x4000,
    BLEND: 0x0be2,
    CONSTANT_ALPHA: 0x8003,
    ONE_MINUS_CONSTANT_ALPHA: 0x8004,
    TRIANGLES: 0x0004,
  } as const

  function makeGl(canvasState: (typeof createdCanvases)[number]) {
    return {
      ...GL,
      createShader: () => ({}),
      shaderSource: () => {},
      compileShader: () => {},
      getShaderParameter: () => true,
      getShaderInfoLog: () => '',
      deleteShader: () => {},
      createProgram: () => ({}),
      attachShader: () => {},
      detachShader: () => {},
      linkProgram: () => {},
      getProgramParameter: () => true,
      getProgramInfoLog: () => '',
      deleteProgram: () => {
        deletedResources.programs += 1
      },
      useProgram: () => {},
      getUniformBlockIndex: () => 0,
      uniformBlockBinding: () => {},
      getUniformLocation: () => ({}),
      uniform1i: () => {},
      createBuffer: () => ({}),
      deleteBuffer: () => {
        deletedResources.buffers += 1
      },
      bindBuffer: () => {},
      bufferData: () => {},
      bufferSubData: (_target: number, _offset: number, data: ArrayBufferView) => {
        canvasState.lastUniformBytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice()
      },
      bindBufferBase: () => {},
      createVertexArray: () => ({}),
      deleteVertexArray: () => {
        deletedResources.vaos += 1
      },
      bindVertexArray: () => {},
      createTexture: () => ({}),
      deleteTexture: () => {
        deletedResources.textures += 1
      },
      activeTexture: () => {},
      bindTexture: () => {},
      texStorage2D: () => {},
      texStorage3D: () => {},
      texParameteri: () => {},
      pixelStorei: () => {},
      texSubImage3D: () => {},
      createFramebuffer: () => ({}),
      deleteFramebuffer: () => {
        deletedResources.framebuffers += 1
      },
      bindFramebuffer: () => {},
      framebufferTexture2D: () => {},
      viewport: () => {},
      clearColor: () => {},
      clear: () => {},
      enable: () => {},
      disable: () => {},
      blendFunc: () => {},
      blendColor: () => {},
      drawArrays: () => {},
      getExtension: (name: string) =>
        name === 'WEBGL_lose_context'
          ? {
              loseContext: () => {
                deletedResources.contextLost += 1
              },
            }
          : null,
    }
  }

  let docTitle = 'XP Scapes · Studio'
  const mockDocument = {
    get title() {
      return docTitle
    },
    set title(v: string) {
      docTitle = v
    },
    body: {
      appendChild: (_node: unknown) => _node,
    },
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`Unexpected element: ${tag}`)
      const state = {
        width: 0,
        height: 0,
        clientWidth: 0,
        clientHeight: 0,
        removed: false,
        lastUniformBytes: null as Uint8Array | null,
      }
      createdCanvases.push(state)
      const gl = makeGl(state)
      return {
        get width() {
          return state.width
        },
        set width(v: number) {
          state.width = v
        },
        get height() {
          return state.height
        },
        set height(v: number) {
          state.height = v
        },
        get clientWidth() {
          return state.clientWidth
        },
        set clientWidth(v: number) {
          state.clientWidth = v
        },
        get clientHeight() {
          return state.clientHeight
        },
        set clientHeight(v: number) {
          state.clientHeight = v
        },
        style: {} as Record<string, string>,
        getContext: (id: string) => (id === 'webgl2' ? gl : null),
        addEventListener: () => {},
        remove: () => {
          state.removed = true
        },
        mockState: state,
      }
    },
  }

  class MockVideoFrame {
    readonly timestamp: number
    readonly duration: number
    readonly uniformHash: Uint8Array
    constructor(canvas: { mockState?: { lastUniformBytes: Uint8Array | null } }, init: VideoFrameInit) {
      this.timestamp = init.timestamp ?? 0
      this.duration = init.duration ?? 33_333
      // Capture a deterministic 16-byte fingerprint of the exact uniform buffer rendered to the GPU!
      const u = canvas.mockState?.lastUniformBytes ?? new Uint8Array(16)
      this.uniformHash = u.slice(0, Math.min(32, u.byteLength))
    }
    close() {
      closedEncoders.videoFrames += 1
    }
  }

  class MockAudioData {
    readonly timestamp: number
    readonly numberOfFrames: number
    readonly sampleRate: number
    readonly fingerprint: Uint8Array
    constructor(init: AudioDataInit) {
      this.timestamp = init.timestamp
      this.numberOfFrames = init.numberOfFrames
      this.sampleRate = init.sampleRate
      const src = init.data as Float32Array
      const digest = new Uint8Array(8)
      const view = new DataView(digest.buffer)
      view.setFloat32(0, src[0] ?? 0, false)
      view.setFloat32(4, src[src.length - 1] ?? 0, false)
      this.fingerprint = digest
    }
    close() {
      closedEncoders.audioData += 1
    }
  }

  class MockVideoEncoder {
    state: CodecState = 'unconfigured'
    encodeQueueSize = 0
    private readonly output: VideoEncoderInit['output']
    private sentConfig = false
    constructor(init: VideoEncoderInit) {
      this.output = init.output
    }
    static async isConfigSupported(config: VideoEncoderConfig) {
      return { supported: config.codec === 'avc1.640028', config }
    }
    configure(_config: VideoEncoderConfig) {
      this.state = 'configured'
    }
    encode(frame: MockVideoFrame, options?: { keyFrame?: boolean }) {
      const isKey = Boolean(options?.keyFrame)
      encodedVideoFrames.push({ timestamp: frame.timestamp, duration: frame.duration, keyFrame: isKey })
      const naluBody = new Uint8Array(1 + frame.uniformHash.byteLength)
      naluBody[0] = isKey ? 0x65 : 0x41
      naluBody.set(frame.uniformHash, 1)
      const avccPayload = new Uint8Array(4 + naluBody.byteLength)
      new DataView(avccPayload.buffer).setUint32(0, naluBody.byteLength, false)
      avccPayload.set(naluBody, 4)

      const chunk = {
        type: isKey ? 'key' : 'delta',
        timestamp: frame.timestamp,
        duration: frame.duration,
        byteLength: avccPayload.byteLength,
        copyTo(dest: ArrayBufferView) {
          new Uint8Array(dest.buffer, dest.byteOffset, dest.byteLength).set(avccPayload)
        },
      } as unknown as EncodedVideoChunk

      const meta: EncodedVideoChunkMetadata = this.sentConfig
        ? {}
        : { decoderConfig: { codec: 'avc1.640028', description: TEST_AVCC } }
      this.sentConfig = true
      this.output(chunk, meta)
    }
    async flush() {}
    close() {
      this.state = 'closed'
      closedEncoders.video += 1
    }
  }

  class MockAudioEncoder {
    state: CodecState = 'unconfigured'
    private readonly output: AudioEncoderInit['output']
    private sentConfig = false
    constructor(init: AudioEncoderInit) {
      this.output = init.output
    }
    static async isConfigSupported(config: AudioEncoderConfig) {
      return { supported: config.codec === 'mp4a.40.2', config }
    }
    configure(_config: AudioEncoderConfig) {
      this.state = 'configured'
    }
    encode(data: MockAudioData) {
      const payload = new Uint8Array(2 + data.fingerprint.byteLength)
      payload[0] = 0x21
      payload[1] = 0x10
      payload.set(data.fingerprint, 2)
      const chunk = {
        type: 'key',
        timestamp: data.timestamp,
        duration: Math.round((data.numberOfFrames * 1_000_000) / data.sampleRate),
        byteLength: payload.byteLength,
        copyTo(dest: ArrayBufferView) {
          new Uint8Array(dest.buffer, dest.byteOffset, dest.byteLength).set(payload)
        },
      } as unknown as EncodedAudioChunk

      const meta: EncodedAudioChunkMetadata = this.sentConfig
        ? {}
        : {
            decoderConfig: {
              codec: 'mp4a.40.2',
              sampleRate: data.sampleRate,
              numberOfChannels: 2,
              description: new Uint8Array([0x11, 0x90]),
            },
          }
      this.sentConfig = true
      this.output(chunk, meta)
    }
    async flush() {}
    close() {
      this.state = 'closed'
      closedEncoders.audio += 1
    }
  }

  const audioMock = createMockOfflineAudioContextClass()

  vi.stubGlobal('navigator', {})
  vi.stubGlobal('window', { devicePixelRatio: 2 })
  vi.stubGlobal('document', mockDocument)
  vi.stubGlobal('OfflineAudioContext', audioMock.MockOfflineAudioContext)
  vi.stubGlobal('VideoEncoder', MockVideoEncoder)
  vi.stubGlobal('AudioEncoder', MockAudioEncoder)
  vi.stubGlobal('VideoFrame', MockVideoFrame)
  vi.stubGlobal('AudioData', MockAudioData)

  return {
    audioMock,
    createdCanvases,
    deletedResources,
    closedEncoders,
    encodedVideoFrames,
    getTitle: () => docTitle,
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('supportsMp4Export and filename formatting', () => {
  it('checks all four WebCodecs primitives accurately', () => {
    vi.stubGlobal('VideoEncoder', undefined)
    expect(supportsMp4Export()).toBe(false)

    createMockExportEnvironment()
    expect(supportsMp4Export()).toBe(true)

    vi.stubGlobal('AudioData', undefined)
    expect(supportsMp4Export()).toBe(false)
  })

  it('formats deterministic clean filenames for MP4 and WAV', () => {
    expect(formatClipFilename('First Light', 'mp4', 15, '16:9')).toBe('first-light-16x9-15s.mp4')
    expect(formatClipFilename('First Light', 'mp4', 30, '9:16')).toBe('first-light-9x16-30s.mp4')
    expect(formatClipFilename('First Light', 'wav', 15)).toBe('first-light-15s.wav')
    expect(formatClipFilename('***', 'wav', 10)).toBe('scape-10s.wav')
  })
})

describe('exportScapeClip end-to-end determinism, isolation, and cleanup', () => {
  it('produces byte-identical MP4 and WAV clips across independent runs separated in wall-clock time', async () => {
    const harness = createMockExportEnvironment()
    const env = await makeLiveEnv({
      song: '((dawn 1) (peak 1))',
      journey: '((dawn scene/dawn fade) (peak scene/peak melt))',
      scene: 'scene/dawn',
      'scene/dawn': '(oculus :panels 12)',
      'scene/peak': '(rings :glow 0.8)',
      'look/delay': '120',
    })
    const initialTitle = harness.getTitle()

    // Run 1 at wall clock T1
    const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
    const progressEvents: ClipExportProgress[] = []
    const mp4Run1 = await exportScapeClip(env, {
      format: 'mp4',
      durationSeconds: 1,
      preset: '1:1',
      fps: 24,
      startStep: 0,
      onProgress: (p) => progressEvents.push(p),
    })

    // Run 2 at wall clock T2 (+300 billion ms later!)
    dateSpy.mockReturnValue(1_999_999_999_999)
    const mp4Run2 = await exportScapeClip(env, {
      format: 'mp4',
      durationSeconds: 1,
      preset: '1:1',
      fps: 24,
      startStep: 0,
    })

    const bytes1 = new Uint8Array(await mp4Run1.blob.arrayBuffer())
    const bytes2 = new Uint8Array(await mp4Run2.blob.arrayBuffer())

    expect(mp4Run1.mime).toBe('video/mp4')
    expect(mp4Run1.filename).toBe('first-light-1x1-1s.mp4')
    expect(mp4Run1.frames).toBe(24)
    expect(mp4Run1.width).toBe(1080)
    expect(mp4Run1.height).toBe(1080)
    expect(bytes1.byteLength).toBeGreaterThan(200)
    expect(String.fromCharCode(...bytes1.subarray(4, 8))).toBe('ftyp')
    expect(bytes1).toEqual(bytes2)

    // Verify progress ran monotonically to 100% across phases.
    expect(progressEvents.length).toBeGreaterThan(24)
    expect(progressEvents.at(-1)!.progress).toBe(1)

    // Verify live env and document.title were NEVER mutated by offline export!
    expect(env.word('scene', '')).toBe('scene/dawn')
    expect(env.text('look/delay')).toBe('120')
    expect(harness.getTitle()).toBe(initialTitle)

    // Verify GPU, WebCodecs, and DOM resources were all disposed after both runs.
    expect(harness.closedEncoders.video).toBe(2)
    expect(harness.closedEncoders.audio).toBe(2)
    expect(harness.closedEncoders.videoFrames).toBe(48)
    expect(harness.deletedResources.contextLost).toBe(2)
    expect(harness.deletedResources.framebuffers).toBeGreaterThanOrEqual(4)
    expect(harness.createdCanvases.every((c) => c.removed)).toBe(true)

    // WAV determinism across wall-clock epochs
    dateSpy.mockReturnValue(1_700_000_000_000)
    const wav1 = await exportScapeClip(env, { format: 'wav', durationSeconds: 1 })
    dateSpy.mockReturnValue(1_950_000_000_000)
    const wav2 = await exportScapeClip(env, { format: 'wav', durationSeconds: 1 })

    const wavBytes1 = new Uint8Array(await wav1.blob.arrayBuffer())
    const wavBytes2 = new Uint8Array(await wav2.blob.arrayBuffer())
    expect(wav1.mime).toBe('audio/wav')
    expect(wav1.filename).toBe('first-light-1s.wav')
    expect(wavBytes1.byteLength).toBe(44 + 48_000 * 4)
    expect(String.fromCharCode(...wavBytes1.subarray(0, 4))).toBe('RIFF')
    expect(wavBytes1).toEqual(wavBytes2)

    env.close()
  })

  it('cancels cleanly via AbortSignal mid-render and disposes all GPU, encoder, and DOM resources', async () => {
    const harness = createMockExportEnvironment()
    const env = await makeLiveEnv()

    // Case 1: already aborted before starting
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      exportScapeClip(env, { format: 'mp4', durationSeconds: 2, fps: 30, signal: preAborted.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' })

    // Case 2: aborted mid-frame-loop
    const midAbort = new AbortController()
    await expect(
      exportScapeClip(env, {
        format: 'mp4',
        durationSeconds: 2,
        fps: 30,
        signal: midAbort.signal,
        onProgress: (update) => {
          if (update.phase === 'visual' && update.frame === 5) {
            midAbort.abort()
          }
        },
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })

    // Stopped promptly at frame 5 (not all 60 frames) and released every resource.
    expect(harness.encodedVideoFrames.length).toBe(5)
    expect(harness.closedEncoders.video).toBe(1)
    expect(harness.closedEncoders.audio).toBe(1)
    expect(harness.closedEncoders.videoFrames).toBe(5)
    expect(harness.deletedResources.contextLost).toBe(1)
    expect(harness.createdCanvases.every((c) => c.removed)).toBe(true)

    env.close()
  })

  it('schedules classic tracks, VOICES band instruments, and song journeys with exact virtual timestamps', async () => {
    const harness = createMockExportEnvironment()
    const env = await makeLiveEnv({
      tempo: '120',
      swing: '0.25',
      'pattern/1/kick': '(x . . .  x . . .  x . . .  x . . .)',
      'pattern/1/bass': '(0 . . .  . . 2 .  . . . .  4 . . .)',
      'band/donk': '(donk :notes (. . 0 .  . . 0 .  . . 0 .  . . 0 .) :level 0.7)',
      song: '((dawn 1) (peak 1))',
      journey: '((dawn scene/dawn fade) (peak scene/peak melt))',
      scene: 'scene/dawn',
      'scene/dawn': '(oculus :panels 12)',
      'scene/peak': '(rings :glow 0.8)',
      picture: 'scene',
    })

    // 120 BPM => 1 bar = 2.0 s, 2 bars = 4.0 s -> journey switches from scene/dawn (t=0) to scene/peak (t=2000ms).
    const audio = await renderOfflineAudio(env, { durationSeconds: 3, fps: 30, startStep: 0 })
    expect(audio.ticks.length).toBe(24)
    expect(audio.ticks[0]).toEqual({ step: 0, time: 0, stepSeconds: 0.125 })
    expect(audio.ticks[1]!.time).toBeCloseTo(0.125 + 0.25 * 0.125 * 0.5, 10)

    const stepMsgs = audio.messages.filter((m) => m.message.type === 'step')
    expect(stepMsgs).toHaveLength(24)
    const kickHits = audio.messages.filter((m) => m.message.type === 'hit' && m.message.track === 'kick')
    expect(kickHits.length).toBe(6) // steps 0, 4, 8, 12, 16, 20
    expect(kickHits[0]!.at).toBe(0)
    expect(kickHits[1]!.at).toBe(500)

    const bandPlays = audio.messages.filter((m) => m.message.type === 'play' && m.message.name === 'band/donk')
    expect(bandPlays.length).toBeGreaterThan(0)
    expect(audio.wordChanges).toEqual([
      { at: 2000, name: 'look/change', value: 'melt' },
      { at: 2000, name: 'scene', value: 'scene/peak' },
    ])

    // Export 9:16 clip covering the journey transition and confirm exact 720x1280 dimensions and live isolation.
    const clip = await exportScapeClip(env, { format: 'mp4', durationSeconds: 3, preset: '9:16', fps: 24 })
    expect(clip.width).toBe(720)
    expect(clip.height).toBe(1280)
    expect(clip.frames).toBe(72)
    expect(env.word('scene', '')).toBe('scene/dawn')
    expect(harness.createdCanvases.at(-1)!.removed).toBe(true)

    env.close()
  })

  it('rejects MP4 cleanly on audio-only Scapes or browsers without WebCodecs while allowing WAV', async () => {
    createMockExportEnvironment()
    const audioOnlyEnv = await makeLiveEnv({}, true)

    await expect(exportScapeClip(audioOnlyEnv, { format: 'mp4', durationSeconds: 1 })).rejects.toThrow(/no picture/i)
    const wav = await exportScapeClip(audioOnlyEnv, { format: 'wav', durationSeconds: 1 })
    expect(wav.mime).toBe('audio/wav')
    expect(wav.blob.size).toBe(44 + 48_000 * 4)

    // Without WebCodecs
    const visualEnv = await makeLiveEnv()
    vi.stubGlobal('VideoEncoder', undefined)
    await expect(exportScapeClip(visualEnv, { format: 'mp4', durationSeconds: 1 })).rejects.toThrow(/WebCodecs/i)
    const wavWithoutWebCodecs = await exportScapeClip(visualEnv, { format: 'wav', durationSeconds: 1 })
    expect(wavWithoutWebCodecs.mime).toBe('audio/wav')

    audioOnlyEnv.close()
    visualEnv.close()
  })
})
