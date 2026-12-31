import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LiveEnv } from '../studio/live/env.ts'
import { UNIFORM_FLOATS, VisualDriver } from './driver.ts'
import { runPicture } from './picture.ts'
import { WebGpuRenderer } from './renderer.ts'
import { VideoStore } from './videos.ts'

const GPU_BUFFER_USAGE = { UNIFORM: 0x40, COPY_DST: 0x08 }
const GPU_TEXTURE_USAGE = { TEXTURE_BINDING: 0x04, COPY_DST: 0x02, RENDER_ATTACHMENT: 0x10 }
const GPU_SHADER_STAGE = { FRAGMENT: 0x2 }

type CopyCall = { source: unknown; texture: unknown; origin: number[]; size: number[] }

function createMockWebGpu(
  options: {
    rejectVideoCopy?: boolean
    compileDelay?: (code: string) => Promise<void>
    compilationMessages?: (code: string) => { type: string; message: string }[]
  } = {},
) {
  vi.stubGlobal('GPUBufferUsage', GPU_BUFFER_USAGE)
  vi.stubGlobal('GPUTextureUsage', GPU_TEXTURE_USAGE)
  vi.stubGlobal('GPUShaderStage', GPU_SHADER_STAGE)

  let nextId = 1
  const copyCalls: CopyCall[] = []
  const pipelineCalls: string[] = []
  const shaderModuleCalls: string[] = []
  const drawCalls: { pipeline: unknown; blendConstant: number[] }[] = []

  const queue = {
    writeBuffer: vi.fn(),
    submit: vi.fn(),
    copyExternalImageToTexture: vi.fn(
      (src: { source: unknown }, dst: { texture: unknown; origin: number[] }, size: number[]) => {
        if (
          options.rejectVideoCopy &&
          typeof HTMLVideoElement !== 'undefined' &&
          src.source instanceof HTMLVideoElement
        ) {
          throw new TypeError(
            "GPUQueue.copyExternalImageToTexture: 'source' member of GPUCopyExternalImageSourceInfo could not be converted to any of: ImageBitmap, HTMLImageElement, HTMLCanvasElement, OffscreenCanvas.",
          )
        }
        copyCalls.push({ source: src.source, texture: dst.texture, origin: dst.origin, size })
      },
    ),
  }

  const device = {
    queue,
    lost: new Promise<{ reason: string; message: string }>(() => {}),
    createBuffer: vi.fn(() => ({ id: nextId++ })),
    createBindGroupLayout: vi.fn(() => ({ id: nextId++ })),
    createPipelineLayout: vi.fn(() => ({ id: nextId++ })),
    createSampler: vi.fn(() => ({ id: nextId++ })),
    createTexture: vi.fn((desc: { size: number[] }) => ({
      id: nextId++,
      width: desc.size[0] ?? 1,
      height: desc.size[1] ?? 1,
      depthOrArrayLayers: desc.size[2] ?? 1,
      createView: vi.fn(() => ({ id: nextId++ })),
      destroy: vi.fn(),
    })),
    createBindGroup: vi.fn(() => ({ id: nextId++ })),
    createShaderModule: vi.fn(({ code }: { code: string }) => {
      shaderModuleCalls.push(code)
      return {
        code,
        getCompilationInfo: vi.fn(async () => ({
          messages: options.compilationMessages?.(code) ?? [],
        })),
      }
    }),
    createRenderPipeline: vi.fn(() => ({
      id: nextId++,
      getBindGroupLayout: vi.fn(() => ({ id: nextId++ })),
    })),
    createRenderPipelineAsync: vi.fn(async (desc: { vertex: { module: { code: string } } }) => {
      const code = desc.vertex.module.code
      pipelineCalls.push(code)
      await options.compileDelay?.(code)
      return { id: nextId++, code }
    }),
    createCommandEncoder: vi.fn(() => ({
      beginRenderPass: vi.fn(() => {
        let currentPipeline: unknown = null
        let currentBlend: number[] = [1, 1, 1, 1]
        return {
          setBindGroup: vi.fn(),
          setPipeline: vi.fn((p: unknown) => {
            currentPipeline = p
          }),
          setBlendConstant: vi.fn((c: number[]) => {
            currentBlend = c
          }),
          draw: vi.fn(() => {
            drawCalls.push({ pipeline: currentPipeline, blendConstant: currentBlend })
          }),
          end: vi.fn(),
        }
      }),
      finish: vi.fn(() => ({ id: nextId++ })),
    })),
  }

  const context = {
    configure: vi.fn(),
    getCurrentTexture: vi.fn(() => ({ createView: vi.fn(() => ({ id: nextId++ })) })),
  }

  const canvas = {
    clientWidth: 640,
    clientHeight: 360,
    width: 640,
    height: 360,
    getContext: vi.fn((id: string) => (id === 'webgpu' ? context : null)),
  } as unknown as HTMLCanvasElement

  vi.stubGlobal('navigator', {
    gpu: {
      requestAdapter: vi.fn(async () => ({
        requestDevice: vi.fn(async () => device),
      })),
      getPreferredCanvasFormat: () => 'bgra8unorm',
    },
  })

  return { canvas, device, queue, copyCalls, pipelineCalls, shaderModuleCalls, drawCalls }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('WebGpuRenderer cross-browser resilience (Firefox video staging, pipeline cache, compile coalescing)', () => {
  it('stages HTMLVideoElement frames through a reused 2D canvas when WebGPU copyExternalImageToTexture rejects video (Firefox 162)', async () => {
    class MockVideoElement {
      readonly tagName = 'VIDEO'
    }
    const callOrder: string[] = []
    const clearRect = vi.fn(() => callOrder.push('clearRect'))
    const drawImage = vi.fn(() => callOrder.push('drawImage'))
    const createdCanvases: { width: number; height: number }[] = []
    class MockOffscreenCanvas {
      width: number
      height: number
      constructor(width: number, height: number) {
        this.width = width
        this.height = height
        createdCanvases.push(this)
      }
      getContext(kind: string) {
        return kind === '2d' ? { clearRect, drawImage } : null
      }
    }
    vi.stubGlobal('HTMLVideoElement', MockVideoElement)
    vi.stubGlobal('OffscreenCanvas', MockOffscreenCanvas)

    const mock = createMockWebGpu({ rejectVideoCopy: true })
    const renderer = await WebGpuRenderer.create(mock.canvas)
    renderer.allocateTextureArray(0, 320, 180, 1, 320 / 180)

    const video = new MockVideoElement() as unknown as HTMLVideoElement
    // First video frame: direct call throws TypeError (Firefox behavior) -> flips to staging and succeeds cleanly.
    renderer.updateTextureFrame(0, 0, video, 320, 180)
    // Second video frame: bypasses direct video call and reuses the exact same staging canvas without reallocation.
    renderer.updateTextureFrame(0, 0, video, 320, 180)

    expect(createdCanvases).toHaveLength(1)
    expect(clearRect).toHaveBeenCalledTimes(2)
    expect(drawImage).toHaveBeenCalledTimes(2)
    expect(callOrder).toEqual(['clearRect', 'drawImage', 'clearRect', 'drawImage'])
    expect(mock.copyCalls).toHaveLength(2)
    expect(mock.copyCalls[0]!.source).toBeInstanceOf(MockOffscreenCanvas)
    expect(mock.copyCalls[1]!.source).toBe(mock.copyCalls[0]!.source)
    // First attempt tried video once (threw), then staged; second attempt went straight to staging (3 total calls).
    expect(mock.queue.copyExternalImageToTexture).toHaveBeenCalledTimes(3)
  })

  it('caches compiled GPURenderPipelines across repeat scene switches and coalesces rapid overlapping loads', async () => {
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const mock = createMockWebGpu({
      compileDelay: async (code) => {
        if (code.includes('scene_a')) await firstGate
      },
    })
    const renderer = await WebGpuRenderer.create(mock.canvas)
    renderer.fit()

    const sceneA = 'fn root(p: vec2f) -> vec3f { /* scene_a */ return vec3f(0.1); }'
    const sceneB = 'fn root(p: vec2f) -> vec3f { /* scene_b */ return vec3f(0.2); }'
    const sceneC = 'fn root(p: vec2f) -> vec3f { /* scene_c */ return vec3f(0.3); }'

    // Start A and let it enter GPU pipeline creation, then rapidly trigger B and C while A is still compiling.
    const loadA = renderer.load(sceneA, 0.5)
    await vi.waitFor(() => expect(mock.pipelineCalls).toHaveLength(1))
    const loadB = renderer.load(sceneB, 0.5)
    const loadC = renderer.load(sceneC, 0.5)

    releaseFirst()
    await Promise.all([loadA, loadB, loadC])

    // B was superseded before its turn in the compile queue: only A and C compiled!
    expect(mock.pipelineCalls).toHaveLength(2)
    expect(mock.pipelineCalls[0]).toContain('scene_a')
    expect(mock.pipelineCalls[1]).toContain('scene_c')

    // Switching back to A hits the pipeline cache immediately with zero additional GPU compilation.
    await renderer.load(sceneA, 0.5)
    expect(mock.pipelineCalls).toHaveLength(2)

    // Drawing renders smoothly with active pipelines.
    renderer.draw(new Float32Array(UNIFORM_FLOATS), 1 / 60)
    expect(mock.queue.submit).toHaveBeenCalledTimes(1)
  })

  it('recovers cleanly when an earlier load fails compilation and a subsequent load succeeds', async () => {
    const mock = createMockWebGpu({
      compilationMessages: (code) =>
        code.includes('BROKEN_WGSL') ? [{ type: 'error', message: 'unexpected token BROKEN_WGSL' }] : [],
    })
    const renderer = await WebGpuRenderer.create(mock.canvas)
    renderer.fit()

    const bad = 'fn root(p: vec2f) -> vec3f { return BROKEN_WGSL; }'
    const good = 'fn root(p: vec2f) -> vec3f { return vec3f(0.4); }'

    await expect(renderer.load(bad, 0.5)).rejects.toThrow(/refused the picture.*BROKEN_WGSL/i)
    await expect(renderer.load(good, 0.5)).resolves.toBeUndefined()

    expect(mock.pipelineCalls).toHaveLength(1)
    expect(mock.pipelineCalls[0]).toContain('vec3f(0.4)')
    renderer.draw(new Float32Array(UNIFORM_FLOATS), 1 / 60)
    expect(mock.queue.submit).toHaveBeenCalledTimes(1)
  })
})

describe('VideoStore cleanup safety', () => {
  it('detaches the element before calling load() in close() so synchronous error events never report a false fault', () => {
    const fault = vi.fn()
    const clear = vi.fn()
    const listeners = new Map<string, (() => void)[]>()
    const fakeVideo = {
      muted: false,
      loop: false,
      playsInline: false,
      preload: '',
      src: '',
      videoWidth: 320,
      videoHeight: 180,
      readyState: 0,
      paused: false,
      playbackRate: 1,
      addEventListener: vi.fn((type: string, cb: () => void) => {
        const list = listeners.get(type) ?? []
        list.push(cb)
        listeners.set(type, list)
      }),
      play: vi.fn(async () => {}),
      pause: vi.fn(),
      removeAttribute: vi.fn(),
      // Simulate Firefox/Safari dispatching a synchronous `error` event when `load()` runs with empty `src`.
      load: vi.fn(() => {
        for (const cb of listeners.get('error') ?? []) cb()
      }),
    }
    vi.stubGlobal('document', { createElement: vi.fn(() => fakeVideo) })

    const env = {
      media: () => ({ kind: 'video', mime: 'video/mp4', url: 'blob:test-video' }),
      form: () => undefined,
      clear,
      fault,
    } as unknown as LiveEnv
    const renderer = {
      allocateTextureArray: vi.fn(),
      updateTextureFrame: vi.fn(),
    } as unknown as WebGpuRenderer

    const store = new VideoStore(renderer, env)
    store.sync([{ key: 'video clip 1', index: 0, name: 'clip', speed: 1 }])
    // Switch away to a scene without the video: close() calls load() which fires `error` synchronously.
    store.sync([])

    expect(fakeVideo.load).toHaveBeenCalledTimes(1)
    expect(fault).not.toHaveBeenCalled()
  })
})

describe('runPicture loop error resilience', () => {
  it('keeps scheduling requestAnimationFrame and recovers when a single frame throws', async () => {
    const rafCallbacks: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb)
      return rafCallbacks.length
    })

    const mock = createMockWebGpu()
    let throwOnce = true
    const origSubmit = mock.queue.submit
    mock.queue.submit = vi.fn((...args: unknown[]) => {
      if (throwOnce) {
        throwOnce = false
        throw new Error('transient GPU submit error')
      }
      return origSubmit(...args)
    })

    const forms = new Map<string, unknown>([['picture', ['mosaic']]])
    const env = {
      form: (name: string) => forms.get(name),
      image: () => undefined,
      model: () => undefined,
      video: () => undefined,
      media: () => undefined,
      word: (_name: string, fallback: string) => fallback,
      texts4: () => undefined,
      text: () => undefined,
      number: (_name: string, _signals: Record<string, number>, fallback: number) => fallback,
      onChange: () => () => {},
      clear: vi.fn(),
      fault: vi.fn(),
    } as unknown as LiveEnv

    const driver = new VisualDriver(env, { now: () => 1000 })
    const onFault = vi.fn()

    await runPicture(mock.canvas, env, driver, onFault)
    await Promise.resolve()

    // Frame 1 throws -> fault is reported, AND the next rAF is STILL scheduled!
    expect(rafCallbacks).toHaveLength(1)
    rafCallbacks[0]!(1016)
    expect(onFault).toHaveBeenCalledWith('transient GPU submit error')
    expect(rafCallbacks).toHaveLength(2)

    // Frame 2 succeeds -> clears fault and keeps animating!
    rafCallbacks[1]!(1032)
    expect(onFault).toHaveBeenLastCalledWith('')
    expect(rafCallbacks).toHaveLength(3)
  })
})
