import { MAX_IMAGES } from '@xpscapes/scape-core/lisp/compile'
import library from '../../../../../packages/plugins/visuals/lib.wgsl?raw'
import {
  resolveMaxWidth,
  type RendererOptions,
  type TextureSource,
  type VisualRenderer,
  type WebGpuVisualRenderer,
} from './backend.ts'
import { IMAGES_AT, UNIFORM_FLOATS } from './driver.ts'
import lastStep from './post.wgsl?raw'
import { WebGl2Renderer } from './webgl2-renderer.ts'

export type { RendererBackend, RendererOptions, TextureSource, VisualRenderer } from './backend.ts'
export { WebGl2Renderer } from './webgl2-renderer.ts'

/** The bindings of the library: 0 is the numbers, 1 is the sampler, 2 to 13 are the images, 14 is the last frame. */
const FIRST_IMAGE_BINDING = 2
const LAST_FRAME_BINDING = FIRST_IMAGE_BINDING + MAX_IMAGES
/** The picture is drawn into a frame of this format, and then copied to the screen. */
const FRAME_FORMAT: GPUTextureFormat = 'rgba8unorm'
/** Number of compiled picture pipelines kept in memory for instant repeat scene switches. */
const MAX_CACHED_PIPELINES = 16

function isVideoElement(source: TextureSource): source is HTMLVideoElement {
  return typeof HTMLVideoElement !== 'undefined' && source instanceof HTMLVideoElement
}

const COPY_SHADER = /* wgsl */ `
@group(0) @binding(0) var frame: texture_2d<f32>;
@vertex
fn vs(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  var corners = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(corners[index], 0.0, 1.0);
}
@fragment
fn fs(@builtin(position) at: vec4f) -> @location(0) vec4f {
  return textureLoad(frame, vec2i(at.xy), 0);
}
`

/**
 * Draws the picture on WebGPU. It can hold two pictures at one time: the one that shows, and a new one that fades in.
 * So a change of the Scape never gives a black frame.
 * It also keeps the frame before this one, and gives it to the picture: trails and melts read it.
 */
export class WebGpuRenderer implements WebGpuVisualRenderer {
  readonly target = 'wgsl' as const
  readonly backend = 'webgpu' as const

  private current: GPURenderPipeline | null = null
  private next: GPURenderPipeline | null = null
  private mix = 0
  private fadeSeconds = 1
  private loads = 0
  private pendingCompile: Promise<void> = Promise.resolve()
  private readonly pipelineCache = new Map<string, GPURenderPipeline>()
  /** Firefox's WebGPU `copyExternalImageToTexture` rejects `HTMLVideoElement`; lazily stage via a reused 2D canvas. */
  private videoNeedsStaging = false
  private stagingCanvas: OffscreenCanvas | HTMLCanvasElement | null = null
  private stagingCtx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null = null
  private readonly textures: (GPUTexture | null)[] = Array.from({ length: MAX_IMAGES }, () => null)
  /** For each image: width / height, and the number of frames. The picture reads them as `u.img`. */
  private readonly imageInfo = new Float32Array(MAX_IMAGES * 4)
  /** Two frames: the picture is drawn into one while it reads the other, then they change places. */
  private frames: GPUTexture[] = []
  /** For each frame: the bindings to draw into it, and the bindings to copy it to the screen. */
  private drawGroups: GPUBindGroup[] = []
  private copyGroups: GPUBindGroup[] = []
  private turn = 0

  private constructor(
    private readonly canvas: HTMLCanvasElement,
    readonly device: GPUDevice,
    private readonly context: GPUCanvasContext,
    private readonly uniformBuffer: GPUBuffer,
    private readonly layout: GPUBindGroupLayout,
    private readonly sampler: GPUSampler,
    /** What a picture reads where it has no image: one clear pixel. */
    private readonly noImage: GPUTexture,
    private readonly copy: GPURenderPipeline,
    private readonly maxWidth: number,
  ) {}

  /** Throws an Error with a message for the user when the browser has no WebGPU. */
  static async create(canvas: HTMLCanvasElement, options?: RendererOptions): Promise<WebGpuRenderer> {
    if (typeof navigator === 'undefined' || !navigator.gpu) {
      throw new Error('This browser has no WebGPU. Use Google Chrome.')
    }
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })
    if (!adapter) throw new Error('WebGPU found no graphics adapter.')
    const device = await adapter.requestDevice()
    const context = canvas.getContext('webgpu')
    if (!context) throw new Error('The canvas gave no WebGPU context.')
    const format = navigator.gpu.getPreferredCanvasFormat()
    context.configure({ device, format, alphaMode: 'opaque' })
    const uniformBuffer = device.createBuffer({
      size: UNIFORM_FLOATS * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
    // Each picture has the same bindings, so the two pictures of a fade share the numbers and the images.
    const layout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        ...(Array.from({ length: MAX_IMAGES }, (_, i) => ({
          binding: FIRST_IMAGE_BINDING + i,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d-array' },
        })) satisfies GPUBindGroupLayoutEntry[]),
        { binding: LAST_FRAME_BINDING, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      ],
    })
    const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
    const noImage = device.createTexture({
      size: [1, 1, 1],
      format: 'rgba8unorm-srgb',
      usage: GPUTextureUsage.TEXTURE_BINDING,
    })
    const module = device.createShaderModule({ code: COPY_SHADER })
    const copy = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', targets: [{ format }] },
    })
    return new WebGpuRenderer(
      canvas,
      device,
      context,
      uniformBuffer,
      layout,
      sampler,
      noImage,
      copy,
      resolveMaxWidth(options),
    )
  }

  /** Makes the two frames for the size of the canvas, and the bindings that go with them. */
  private makeFrames(width: number, height: number): void {
    for (const frame of this.frames) frame.destroy()
    this.frames = [0, 1].map(() =>
      this.device.createTexture({
        size: [width, height],
        format: FRAME_FORMAT,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      }),
    )
    this.copyGroups = this.frames.map((frame) =>
      this.device.createBindGroup({
        layout: this.copy.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: frame.createView() }],
      }),
    )
    this.bind()
  }

  /** The bindings for a draw into each frame: the numbers, the images, and the other frame as the last one. */
  private bind(): void {
    if (this.frames.length < 2) return
    this.drawGroups = [0, 1].map((target) =>
      this.device.createBindGroup({
        layout: this.layout,
        entries: [
          { binding: 0, resource: { buffer: this.uniformBuffer } },
          { binding: 1, resource: this.sampler },
          ...this.textures.map((texture, i) => ({
            binding: FIRST_IMAGE_BINDING + i,
            resource: (texture ?? this.noImage).createView({ dimension: '2d-array' }),
          })),
          { binding: LAST_FRAME_BINDING, resource: this.frames[1 - target]!.createView() },
        ],
      }),
    )
  }

  /** Puts an image in a texture place of the picture, or takes it out with `null`. The renderer owns the texture. */
  setImage(index: number, image: { texture: GPUTexture; aspect: number; frames: number } | null): void {
    this.textures[index]?.destroy()
    this.textures[index] = image?.texture ?? null
    this.imageInfo.set([image?.aspect ?? 1, image?.frames ?? 1, 0, 0], index * 4)
    this.bind()
  }

  allocateTextureArray(index: number, width: number, height: number, frames: number, aspect: number): void {
    const w = Math.max(1, Math.round(width))
    const h = Math.max(1, Math.round(height))
    const count = Math.max(1, Math.round(frames))
    const texture = this.device.createTexture({
      size: [w, h, count],
      // The file holds display colours. This format gives the picture the light values that its mathematics needs.
      format: 'rgba8unorm-srgb',
      // The copy from a canvas needs the last flag.
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    })
    this.setImage(index, { texture, aspect, frames: count })
  }

  private stageToCanvas(source: TextureSource, width: number, height: number): OffscreenCanvas | HTMLCanvasElement {
    let canvas = this.stagingCanvas
    let ctx = this.stagingCtx
    if (!canvas || !ctx) {
      if (typeof OffscreenCanvas !== 'undefined') {
        const offscreen = new OffscreenCanvas(width, height)
        const offscreenCtx = offscreen.getContext('2d')
        if (offscreenCtx) {
          canvas = offscreen
          ctx = offscreenCtx
        }
      }
      if (!canvas || !ctx) {
        const element = document.createElement('canvas')
        element.width = width
        element.height = height
        const elementCtx = element.getContext('2d')
        if (!elementCtx) throw new Error('Canvas 2D context is unavailable for WebGPU video texture staging.')
        canvas = element
        ctx = elementCtx
      }
      this.stagingCanvas = canvas
      this.stagingCtx = ctx
    }
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
    }
    ctx.clearRect(0, 0, width, height)
    ctx.drawImage(source as CanvasImageSource, 0, 0, width, height)
    return canvas
  }

  private copySourceToTexture(
    source: TextureSource,
    texture: GPUTexture,
    frame: number,
    width: number,
    height: number,
  ): void {
    const isVideo = isVideoElement(source)
    if (!isVideo || !this.videoNeedsStaging) {
      try {
        this.device.queue.copyExternalImageToTexture(
          { source },
          { texture, origin: [0, 0, frame], premultipliedAlpha: true },
          [width, height],
        )
        return
      } catch (error) {
        if (!isVideo || !(error instanceof TypeError)) throw error
        // Gecko / Firefox WebGPU does not accept HTMLVideoElement in GPUCopyExternalImageSourceInfo:
        // switch permanently to the reused 2D canvas staging path for all subsequent video frames.
        this.videoNeedsStaging = true
      }
    }
    const staged = this.stageToCanvas(source, width, height)
    this.device.queue.copyExternalImageToTexture(
      { source: staged },
      { texture, origin: [0, 0, frame], premultipliedAlpha: true },
      [width, height],
    )
  }

  updateTextureFrame(index: number, frame: number, source: TextureSource, width?: number, height?: number): void {
    let texture = this.textures[index]
    if (!texture) return
    const w = Math.round(width ?? texture.width)
    const h = Math.round(height ?? texture.height)
    if (w <= 0 || h <= 0) return
    if (w !== texture.width || h !== texture.height) {
      this.allocateTextureArray(index, w, h, Math.max(1, texture.depthOrArrayLayers), w / h)
      texture = this.textures[index]
      if (!texture) return
    }
    this.copySourceToTexture(source, texture, frame, w, h)
  }

  uploadTextureArray(
    index: number,
    width: number,
    height: number,
    sources: readonly TextureSource[],
    aspect: number,
  ): void {
    const w = Math.max(1, Math.round(width))
    const h = Math.max(1, Math.round(height))
    const frames = Math.max(1, sources.length)
    const texture = this.device.createTexture({
      size: [w, h, frames],
      format: 'rgba8unorm-srgb',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    })
    for (let frame = 0; frame < sources.length; frame++) {
      this.copySourceToTexture(sources[frame]!, texture, frame, w, h)
    }
    this.setImage(index, { texture, aspect, frames })
  }

  clearTexture(index: number): void {
    this.setImage(index, null)
  }

  /** Resolves with the reason when the graphics device stops (for example, the display went away). */
  get lost(): Promise<string> {
    return this.device.lost.then((info) => info.message || info.reason)
  }

  private cachePipeline(picture: string, pipeline: GPURenderPipeline): void {
    this.pipelineCache.delete(picture)
    this.pipelineCache.set(picture, pipeline)
    while (this.pipelineCache.size > MAX_CACHED_PIPELINES) {
      const oldest = this.pipelineCache.keys().next().value
      if (oldest === undefined) break
      this.pipelineCache.delete(oldest)
    }
  }

  private activate(pipeline: GPURenderPipeline, fadeSeconds: number): void {
    if (!this.current) {
      this.current = pipeline
      return
    }
    if (this.next && this.mix > 0.5) this.current = this.next
    this.next = pipeline
    this.mix = 0
    this.fadeSeconds = Math.max(0.01, fadeSeconds)
  }

  /**
   * Compiles a picture (the code from [[../lisp/compile.ts]]) and fades it in over `fadeSeconds`.
   * Throws an Error when the code has a fault. The picture that shows stays.
   */
  async load(picture: string, fadeSeconds: number): Promise<void> {
    const id = ++this.loads
    const cached = this.pipelineCache.get(picture)
    if (cached) {
      this.cachePipeline(picture, cached)
      this.activate(cached, fadeSeconds)
      return
    }
    // Serialize shader compilation so rapid scene clicks coalesce to the latest scene
    // instead of queuing overlapping pipeline builds in the GPU process.
    const previous = this.pendingCompile
    let release!: () => void
    this.pendingCompile = new Promise<void>((resolve) => {
      release = resolve
    })
    try {
      await previous
      if (id !== this.loads) return
      const warm = this.pipelineCache.get(picture)
      if (warm) {
        this.cachePipeline(picture, warm)
        this.activate(warm, fadeSeconds)
        return
      }
      const { device } = this
      const module = device.createShaderModule({ code: `${library}\n${picture}\n${lastStep}` })
      const info = await module.getCompilationInfo()
      const faults = info.messages.filter((m) => m.type === 'error')
      if (faults.length > 0) throw new Error(`The graphics card refused the picture: ${faults[0]!.message}`)
      // The mix of the two pictures is the blend constant: 1 draws over all, 0.3 lets 70% of the old one stay.
      const part: GPUBlendComponent = { srcFactor: 'constant', dstFactor: 'one-minus-constant' }
      const pipeline = await device.createRenderPipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
        vertex: { module, entryPoint: 'vs' },
        fragment: {
          module,
          entryPoint: 'fs',
          targets: [{ format: FRAME_FORMAT, blend: { color: part, alpha: part } }],
        },
      })
      this.cachePipeline(picture, pipeline)
      // A newer picture started to load while this one compiled: keep it cached, do not activate it.
      if (id !== this.loads) return
      this.activate(pipeline, fadeSeconds)
    } finally {
      release()
    }
  }

  /** Makes the canvas as sharp as its place on the screen, and returns its size in pixels. */
  fit(): [number, number] {
    const { canvas } = this
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1
    const ratio = Math.min(dpr, this.maxWidth / Math.max(1, canvas.clientWidth))
    const width = Math.max(1, Math.round(canvas.clientWidth * ratio))
    const height = Math.max(1, Math.round(canvas.clientHeight * ratio))
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
    }
    if (this.frames[0]?.width !== width || this.frames[0]?.height !== height) this.makeFrames(width, height)
    return [width, height]
  }

  /** `before` can add its own drawing to the same batch, before the picture: the 3D models use it. */
  draw(uniforms: Float32Array, dt: number, before?: (context: unknown) => void): void {
    if (this.frames.length < 2) return
    if (this.next) {
      this.mix += dt / this.fadeSeconds
      if (this.mix >= 1) {
        this.current = this.next
        this.next = null
      }
    }
    uniforms.set(this.imageInfo, IMAGES_AT)
    this.device.queue.writeBuffer(this.uniformBuffer, 0, uniforms.buffer, uniforms.byteOffset, uniforms.byteLength)
    const encoder = this.device.createCommandEncoder()
    before?.(encoder)

    // The picture goes into one frame, and reads the other frame as the last one.
    const target = this.turn
    this.turn = 1 - this.turn
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: this.frames[target]!.createView(), loadOp: 'clear', storeOp: 'store' }],
    })
    pass.setBindGroup(0, this.drawGroups[target]!)
    const paint = (pipeline: GPURenderPipeline, amount: number): void => {
      pass.setPipeline(pipeline)
      pass.setBlendConstant([amount, amount, amount, amount])
      pass.draw(3)
    }
    if (this.current) paint(this.current, 1)
    if (this.next) paint(this.next, this.mix * this.mix * (3 - 2 * this.mix))
    pass.end()

    const show = encoder.beginRenderPass({
      colorAttachments: [{ view: this.context.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store' }],
    })
    show.setPipeline(this.copy)
    show.setBindGroup(0, this.copyGroups[target]!)
    show.draw(3)
    show.end()
    this.device.queue.submit([encoder.finish()])
  }
}

/**
 * Creates a visual renderer for `canvas`: prefers WebGPU and seamlessly falls back to WebGL 2
 * whenever WebGPU is unavailable or adapter/device creation fails.
 */
export async function createRenderer(canvas: HTMLCanvasElement, options?: RendererOptions): Promise<VisualRenderer> {
  try {
    return await WebGpuRenderer.create(canvas, options)
  } catch {
    // WebGPU unavailable or adapter/device creation failed: fall back to WebGL 2.
  }
  try {
    return WebGl2Renderer.create(canvas, options)
  } catch {
    throw new Error('This browser supports neither WebGPU nor WebGL 2.')
  }
}

export type Renderer = VisualRenderer
export const Renderer = {
  create: createRenderer,
} as const
