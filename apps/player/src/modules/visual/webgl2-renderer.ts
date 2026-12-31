import { MAX_IMAGES } from '@xpscapes/scape-core/lisp/compile'
import library from '../../../../../packages/plugins/visuals/lib.glsl?raw'
import {
  resolveMaxWidth,
  type RendererOptions,
  type TextureSource,
  type WebGl2TextureSlot,
  type WebGl2VisualRenderer,
} from './backend.ts'
import { IMAGES_AT, UNIFORM_FLOATS } from './driver.ts'
import lastStep from './post.glsl?raw'

/** UBO binding point for `layout(std140) uniform U`. */
const UBO_BINDING = 0
/** Texture unit for `lastFrame` (`tex0..tex11` occupy units `0..11`). */
const LAST_FRAME_UNIT = MAX_IMAGES
/** Number of linked picture programs kept in memory for instant repeat scene switches. */
const MAX_CACHED_PROGRAMS = 16

type ParallelShaderCompileExt = { readonly COMPLETION_STATUS_KHR: number }

function nextAnimationFrame(): Promise<void> {
  if (typeof requestAnimationFrame === 'function') {
    return new Promise((resolve) => {
      requestAnimationFrame(() => resolve())
    })
  }
  return new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

const FULLSCREEN_VERTEX_SHADER = `#version 300 es
precision highp float;

void main() {
  vec2 pos = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  gl_Position = vec4(pos, 0.0, 1.0);
}
`

const COPY_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp sampler2D;

uniform highp sampler2D frame;
out vec4 outColor;

void main() {
  outColor = texelFetch(frame, ivec2(gl_FragCoord.xy), 0);
}
`

function compileShader(gl: WebGL2RenderingContext, type: number, source: string, label: string): WebGLShader {
  const shader = gl.createShader(type)
  if (!shader) throw new Error(`WebGL 2 could not create ${label} shader.`)
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) || `Failed to compile ${label} shader.`
    gl.deleteShader(shader)
    throw new Error(`The graphics card refused the picture: ${log}`)
  }
  return shader
}

function linkProgram(gl: WebGL2RenderingContext, vertexShader: WebGLShader, fragmentShader: WebGLShader): WebGLProgram {
  const program = gl.createProgram()
  if (!program) throw new Error('WebGL 2 could not create shader program.')
  gl.attachShader(program, vertexShader)
  gl.attachShader(program, fragmentShader)
  gl.linkProgram(program)
  gl.detachShader(program, vertexShader)
  gl.detachShader(program, fragmentShader)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) || 'Failed to link shader program.'
    gl.deleteProgram(program)
    throw new Error(`The graphics card refused the picture: ${log}`)
  }
  return program
}

function configureTextureArray(
  gl: WebGL2RenderingContext,
  texture: WebGLTexture,
  width: number,
  height: number,
  frames: number,
): void {
  gl.activeTexture(gl.TEXTURE0)
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture)
  gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.SRGB8_ALPHA8, width, height, frames)
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
}

/**
 * WebGL 2 (GLSL ES 3.00) fallback visual renderer with exact visual parity to `WebGpuRenderer`.
 * Holds up to two programs for smoothstep scene/edit crossfades and ping-pong offscreen FBOs for trails/melts.
 */
export class WebGl2Renderer implements WebGl2VisualRenderer {
  readonly target = 'glsl' as const
  readonly backend = 'webgl2' as const
  readonly lost: Promise<string>

  private current: WebGLProgram | null = null
  private next: WebGLProgram | null = null
  private mix = 0
  private fadeSeconds = 1
  private loads = 0
  private disposed = false
  private readonly programCache = new Map<string, WebGLProgram>()
  private readonly cachedPrograms = new Set<WebGLProgram>()
  private readonly textures: (WebGl2TextureSlot | null)[] = Array.from({ length: MAX_IMAGES }, () => null)
  /** For each image: width / height, and the number of frames. The picture reads them as `u.img`. */
  private readonly imageInfo = new Float32Array(MAX_IMAGES * 4)
  /** Two offscreen FBOs: the picture renders into one while sampling the other as `lastFrame`. */
  private framebuffers: WebGLFramebuffer[] = []
  private frameTextures: WebGLTexture[] = []
  private frameWidth = 0
  private frameHeight = 0
  private turn = 0

  private constructor(
    private readonly canvas: HTMLCanvasElement,
    readonly gl: WebGL2RenderingContext,
    private readonly uniformBuffer: WebGLBuffer,
    private readonly vao: WebGLVertexArrayObject,
    private readonly vertexShader: WebGLShader,
    private readonly copyProgram: WebGLProgram,
    /** What a picture reads where it has no image: one 1×1×1 transparent sRGB pixel. */
    private readonly noImage: WebGLTexture,
    private readonly maxWidth: number,
    private readonly parallelCompile: ParallelShaderCompileExt | null,
  ) {
    this.lost = new Promise<string>((resolve) => {
      canvas.addEventListener?.(
        'webglcontextlost',
        (event) => {
          event.preventDefault()
          resolve('WebGL 2 context lost')
        },
        { once: true },
      )
    })
  }

  static create(canvas: HTMLCanvasElement, options?: RendererOptions): WebGl2Renderer {
    const baseAttrs: WebGLContextAttributes = {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
    }
    const gl =
      canvas.getContext('webgl2', { ...baseAttrs, powerPreference: 'high-performance' }) ??
      canvas.getContext('webgl2', baseAttrs)
    if (!gl) throw new Error('This browser gave no WebGL 2 context.')

    const uniformBuffer = gl.createBuffer()
    const vao = gl.createVertexArray()
    const noImage = gl.createTexture()
    if (!uniformBuffer || !vao || !noImage) {
      if (uniformBuffer) gl.deleteBuffer(uniformBuffer)
      if (vao) gl.deleteVertexArray(vao)
      if (noImage) gl.deleteTexture(noImage)
      throw new Error('WebGL 2 could not allocate base GPU resources.')
    }

    gl.bindBuffer(gl.UNIFORM_BUFFER, uniformBuffer)
    gl.bufferData(gl.UNIFORM_BUFFER, UNIFORM_FLOATS * 4, gl.DYNAMIC_DRAW)
    gl.bindBufferBase(gl.UNIFORM_BUFFER, UBO_BINDING, uniformBuffer)

    configureTextureArray(gl, noImage, 1, 1, 1)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 0]))

    let vertexShader: WebGLShader | null = null
    let copyProgram: WebGLProgram
    try {
      vertexShader = compileShader(gl, gl.VERTEX_SHADER, FULLSCREEN_VERTEX_SHADER, 'fullscreen vertex')
      const copyFragment = compileShader(gl, gl.FRAGMENT_SHADER, COPY_FRAGMENT_SHADER, 'copy fragment')
      try {
        copyProgram = linkProgram(gl, vertexShader, copyFragment)
      } finally {
        gl.deleteShader(copyFragment)
      }
    } catch (error) {
      if (vertexShader) gl.deleteShader(vertexShader)
      gl.deleteBuffer(uniformBuffer)
      gl.deleteVertexArray(vao)
      gl.deleteTexture(noImage)
      throw error
    }
    gl.useProgram(copyProgram)
    const copyFrameLoc = gl.getUniformLocation(copyProgram, 'frame')
    if (copyFrameLoc !== null) gl.uniform1i(copyFrameLoc, LAST_FRAME_UNIT)
    gl.useProgram(null)

    const parallelCompile = (
      typeof gl.getExtension === 'function' ? gl.getExtension('KHR_parallel_shader_compile') : null
    ) as ParallelShaderCompileExt | null

    return new WebGl2Renderer(
      canvas,
      gl,
      uniformBuffer,
      vao,
      vertexShader,
      copyProgram,
      noImage,
      resolveMaxWidth(options),
      parallelCompile,
    )
  }

  private makeFrames(width: number, height: number): void {
    const { gl } = this
    for (const fb of this.framebuffers) gl.deleteFramebuffer(fb)
    for (const tex of this.frameTextures) gl.deleteTexture(tex)
    this.framebuffers = []
    this.frameTextures = []

    for (let i = 0; i < 2; i++) {
      const tex = gl.createTexture()
      const fb = gl.createFramebuffer()
      if (!tex || !fb) {
        if (tex) gl.deleteTexture(tex)
        if (fb) gl.deleteFramebuffer(fb)
        throw new Error('WebGL 2 could not allocate offscreen framebuffers.')
      }
      gl.activeTexture(gl.TEXTURE0 + LAST_FRAME_UNIT)
      gl.bindTexture(gl.TEXTURE_2D, tex)
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      gl.bindTexture(gl.TEXTURE_2D, null)

      gl.bindFramebuffer(gl.FRAMEBUFFER, fb)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
      gl.viewport(0, 0, width, height)
      gl.clearColor(0, 0, 0, 1)
      gl.clear(gl.COLOR_BUFFER_BIT)
      this.frameTextures.push(tex)
      this.framebuffers.push(fb)
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    this.frameWidth = width
    this.frameHeight = height
  }

  private uploadLayer(
    texture: WebGLTexture,
    frame: number,
    width: number,
    height: number,
    source: TextureSource,
  ): void {
    const { gl } = this
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture)
    const isBitmap = typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, !isBitmap)
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, frame, width, height, 1, gl.RGBA, gl.UNSIGNED_BYTE, source)
  }

  /** Puts a caller-created WebGL 2 texture array into slot `index`, or clears it with `null`. The renderer owns it. */
  setTexture(index: number, image: WebGl2TextureSlot | null): void {
    const prev = this.textures[index]
    if (prev) this.gl.deleteTexture(prev.texture)
    this.textures[index] = image
    this.imageInfo.set([image?.aspect ?? 1, image?.frames ?? 1, 0, 0], index * 4)
  }

  allocateTextureArray(index: number, width: number, height: number, frames: number, aspect: number): void {
    const w = Math.max(1, Math.round(width))
    const h = Math.max(1, Math.round(height))
    const count = Math.max(1, Math.round(frames))
    const texture = this.gl.createTexture()
    if (!texture) throw new Error('WebGL 2 could not allocate texture array.')
    configureTextureArray(this.gl, texture, w, h, count)
    this.setTexture(index, { texture, width: w, height: h, frames: count, aspect })
  }

  updateTextureFrame(index: number, frame: number, source: TextureSource, width?: number, height?: number): void {
    let slot = this.textures[index]
    if (!slot) return
    const w = Math.round(width ?? slot.width)
    const h = Math.round(height ?? slot.height)
    if (w <= 0 || h <= 0 || frame < 0 || frame >= slot.frames) return
    if (w !== slot.width || h !== slot.height) {
      this.allocateTextureArray(index, w, h, slot.frames, w / h)
      slot = this.textures[index]
      if (!slot) return
    }
    this.uploadLayer(slot.texture, frame, w, h, source)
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
    const count = Math.max(1, sources.length)
    const texture = this.gl.createTexture()
    if (!texture) throw new Error('WebGL 2 could not allocate texture array.')
    configureTextureArray(this.gl, texture, w, h, count)
    for (let frame = 0; frame < sources.length; frame++) {
      this.uploadLayer(texture, frame, w, h, sources[frame]!)
    }
    this.setTexture(index, { texture, width: w, height: h, frames: count, aspect })
  }

  clearTexture(index: number): void {
    this.setTexture(index, null)
  }

  private releaseProgramIfUnused(program: WebGLProgram | null): void {
    if (!program || program === this.current || program === this.next || this.cachedPrograms.has(program)) return
    this.gl.deleteProgram(program)
  }

  private cacheProgram(picture: string, program: WebGLProgram): void {
    const existing = this.programCache.get(picture)
    if (existing && existing !== program) {
      this.programCache.delete(picture)
      this.cachedPrograms.delete(existing)
      this.releaseProgramIfUnused(existing)
    } else {
      this.programCache.delete(picture)
    }
    this.programCache.set(picture, program)
    this.cachedPrograms.add(program)
    while (this.programCache.size > MAX_CACHED_PROGRAMS) {
      const oldestKey = this.programCache.keys().next().value
      if (oldestKey === undefined) break
      const evicted = this.programCache.get(oldestKey)!
      this.programCache.delete(oldestKey)
      this.cachedPrograms.delete(evicted)
      this.releaseProgramIfUnused(evicted)
    }
  }

  private activate(program: WebGLProgram, fadeSeconds: number): void {
    if (!this.current) {
      this.current = program
      return
    }
    if (this.next) {
      if (this.mix > 0.5) {
        const prev = this.current
        this.current = this.next
        this.next = null
        this.releaseProgramIfUnused(prev)
      } else {
        const prevNext = this.next
        this.next = null
        this.releaseProgramIfUnused(prevNext)
      }
    }
    this.next = program
    this.mix = 0
    this.fadeSeconds = Math.max(0.01, fadeSeconds)
  }

  /**
   * Compiles a GLSL ES 3.00 picture (`compilePictureGlsl(...).glsl`) and fades it in over `fadeSeconds`.
   * Uses `KHR_parallel_shader_compile` when available so shader compilation does not stall the main thread,
   * and caches recently compiled programs for instant repeat scene switches.
   * Rejects with a descriptive Error when the shader has a fault, leaving the currently shown picture intact.
   */
  async load(picture: string, fadeSeconds: number): Promise<void> {
    const { gl } = this
    if (this.disposed || gl.isContextLost?.()) return
    const id = ++this.loads
    const cached = this.programCache.get(picture)
    if (cached) {
      this.cacheProgram(picture, cached)
      this.activate(cached, fadeSeconds)
      return
    }

    const fragmentShader = gl.createShader(gl.FRAGMENT_SHADER)
    if (!fragmentShader) throw new Error('WebGL 2 could not create picture shader.')
    const program = gl.createProgram()
    if (!program) {
      gl.deleteShader(fragmentShader)
      throw new Error('WebGL 2 could not create shader program.')
    }

    gl.shaderSource(fragmentShader, `${library}\n${picture}\n${lastStep}`)
    gl.compileShader(fragmentShader)
    gl.attachShader(program, this.vertexShader)
    gl.attachShader(program, fragmentShader)
    gl.linkProgram(program)

    let keepProgram = false
    try {
      if (this.parallelCompile) {
        while (!this.disposed && id === this.loads && !gl.isContextLost?.()) {
          if (gl.getProgramParameter(program, this.parallelCompile.COMPLETION_STATUS_KHR)) break
          await nextAnimationFrame()
        }
        if (this.disposed || id !== this.loads || gl.isContextLost?.()) return
      }

      if (this.disposed || gl.isContextLost?.()) return

      const compiled = Boolean(gl.getShaderParameter(fragmentShader, gl.COMPILE_STATUS))
      if (!compiled) {
        const log = gl.getShaderInfoLog(fragmentShader) || 'Failed to compile picture shader.'
        throw new Error(`The graphics card refused the picture: ${log}`)
      }
      const linked = Boolean(gl.getProgramParameter(program, gl.LINK_STATUS))
      if (!linked) {
        const log = gl.getProgramInfoLog(program) || 'Failed to link shader program.'
        throw new Error(`The graphics card refused the picture: ${log}`)
      }
      keepProgram = true
    } finally {
      if (!this.disposed && !gl.isContextLost?.()) {
        gl.detachShader(program, this.vertexShader)
        gl.detachShader(program, fragmentShader)
      }
      gl.deleteShader(fragmentShader)
      if (!keepProgram) gl.deleteProgram(program)
    }

    if (this.disposed || gl.isContextLost?.()) {
      gl.deleteProgram(program)
      return
    }

    const blockIndex = gl.getUniformBlockIndex(program, 'U')
    if (blockIndex !== gl.INVALID_INDEX) {
      gl.uniformBlockBinding(program, blockIndex, UBO_BINDING)
    }
    gl.useProgram(program)
    for (let i = 0; i < MAX_IMAGES; i++) {
      const loc = gl.getUniformLocation(program, `tex${i}`)
      if (loc !== null) gl.uniform1i(loc, i)
    }
    const lastFrameLoc = gl.getUniformLocation(program, 'lastFrame')
    if (lastFrameLoc !== null) gl.uniform1i(lastFrameLoc, LAST_FRAME_UNIT)
    gl.useProgram(null)

    if (id !== this.loads) {
      if (this.programCache.has(picture)) gl.deleteProgram(program)
      else this.cacheProgram(picture, program)
      return
    }
    this.cacheProgram(picture, program)
    this.activate(program, fadeSeconds)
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
    if (this.frameWidth !== width || this.frameHeight !== height || this.framebuffers.length < 2) {
      this.makeFrames(width, height)
    }
    return [width, height]
  }

  /** `before` runs before the picture pass so 3D models can render into their offscreen textures first. */
  draw(uniforms: Float32Array, dt: number, before?: (context: unknown) => void): void {
    if (this.framebuffers.length < 2) return
    const { gl } = this
    if (this.next) {
      this.mix += dt / this.fadeSeconds
      if (this.mix >= 1) {
        const prev = this.current
        this.current = this.next
        this.next = null
        this.releaseProgramIfUnused(prev)
      }
    }

    before?.(gl)

    uniforms.set(this.imageInfo, IMAGES_AT)
    gl.bindBuffer(gl.UNIFORM_BUFFER, this.uniformBuffer)
    gl.bufferSubData(gl.UNIFORM_BUFFER, 0, uniforms)
    gl.bindBufferBase(gl.UNIFORM_BUFFER, UBO_BINDING, this.uniformBuffer)

    // Render into `frames[target]` while sampling `frames[1 - target]` as `lastFrame`.
    const target = this.turn
    this.turn = 1 - this.turn

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffers[target]!)
    gl.viewport(0, 0, this.frameWidth, this.frameHeight)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.bindVertexArray(this.vao)

    for (let i = 0; i < MAX_IMAGES; i++) {
      gl.activeTexture(gl.TEXTURE0 + i)
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.textures[i]?.texture ?? this.noImage)
    }
    gl.activeTexture(gl.TEXTURE0 + LAST_FRAME_UNIT)
    gl.bindTexture(gl.TEXTURE_2D, this.frameTextures[1 - target]!)

    if (this.current) {
      gl.disable(gl.BLEND)
      gl.useProgram(this.current)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
    }
    if (this.next) {
      const t = Math.max(0, Math.min(1, this.mix))
      const amount = t * t * (3 - 2 * t)
      gl.enable(gl.BLEND)
      gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA)
      gl.blendColor(0, 0, 0, amount)
      gl.useProgram(this.next)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
      gl.disable(gl.BLEND)
    }

    // Copy `frames[target]` to the default framebuffer (`null`) without vertical flip.
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, this.frameWidth, this.frameHeight)
    gl.disable(gl.BLEND)
    gl.useProgram(this.copyProgram)
    gl.activeTexture(gl.TEXTURE0 + LAST_FRAME_UNIT)
    gl.bindTexture(gl.TEXTURE_2D, this.frameTextures[target]!)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  /** Frees all owned WebGL 2 programs, shaders, buffers, VAO, textures, and FBOs. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.loads++
    const { gl } = this
    const toDelete = new Set<WebGLProgram>(this.cachedPrograms)
    if (this.current) toDelete.add(this.current)
    if (this.next) toDelete.add(this.next)
    for (const program of toDelete) gl.deleteProgram(program)
    this.programCache.clear()
    this.cachedPrograms.clear()
    this.current = null
    this.next = null
    for (let i = 0; i < this.textures.length; i++) {
      const slot = this.textures[i]
      if (slot) gl.deleteTexture(slot.texture)
      this.textures[i] = null
    }
    for (const fb of this.framebuffers) gl.deleteFramebuffer(fb)
    for (const tex of this.frameTextures) gl.deleteTexture(tex)
    this.framebuffers = []
    this.frameTextures = []
    gl.deleteTexture(this.noImage)
    gl.deleteProgram(this.copyProgram)
    gl.deleteShader(this.vertexShader)
    gl.deleteVertexArray(this.vao)
    gl.deleteBuffer(this.uniformBuffer)
  }
}
