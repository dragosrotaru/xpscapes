import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { compilePictureGlsl, MAX_IMAGES, type ModelUse, type Scape } from '@xpscapes/scape-core/lisp/compile'
import { parse } from '@xpscapes/scape-core/lisp/parse'
import type { LiveEnv } from '../studio/live/env.ts'
import { IMAGES_AT, UNIFORM_FLOATS, VisualDriver } from './driver.ts'
import { ModelStore } from './models.ts'
import { runPicture } from './picture.ts'
import { createRenderer, Renderer, WebGl2Renderer } from './renderer.ts'

const POST_GLSL = readFileSync(join(import.meta.dirname, 'post.glsl'), 'utf8')
const FIRST_LIGHT_PICTURE = readFileSync(
  join(import.meta.dirname, '../../../../../examples/first-light/content/picture.pal'),
  'utf8',
)
const FIRST_LIGHT_GLOW = readFileSync(
  join(import.meta.dirname, '../../../../../examples/first-light/content/control/glow.pal'),
  'utf8',
)
const FIRST_LIGHT_SWELL = readFileSync(
  join(import.meta.dirname, '../../../../../examples/first-light/content/words/swell.pal'),
  'utf8',
)

type MockShader = { id: number; type: number; source: string; compiled: boolean; deleted: boolean }
type MockProgram = {
  id: number
  shaders: MockShader[]
  linked: boolean
  deleted: boolean
  blockBindings: Map<string, number>
  uniformInts: Map<string, number>
}
type MockTexture = {
  id: number
  deleted: boolean
  storage2d?: { internalformat: number; width: number; height: number }
  storage3d?: { internalformat: number; width: number; height: number; depth: number }
  params: Map<number, number>
  subImage3dCalls: {
    zoffset: number
    width: number
    height: number
    flipY: boolean
    premultiplyAlpha: boolean
    source: unknown
  }[]
}
type MockFramebuffer = {
  id: number
  deleted: boolean
  colorAttachment?: { texture: MockTexture; layer?: number }
  depthAttachment?: MockRenderbuffer
}
type MockRenderbuffer = {
  id: number
  deleted: boolean
  storage?: { internalformat: number; width: number; height: number }
}
type MockBuffer = { id: number; deleted: boolean; byteLength: number; lastData: Uint8Array | null }
type MockVao = { id: number; deleted: boolean }

type DrawRecord = {
  program: MockProgram | null
  framebuffer: MockFramebuffer | null
  blendEnabled: boolean
  blendFunc: [number, number] | null
  blendColor: [number, number, number, number]
  tex2dArrayUnits: Map<number, MockTexture | null>
  tex2dUnits: Map<number, MockTexture | null>
  count: number
}

const GL = {
  VERTEX_SHADER: 0x8b31,
  FRAGMENT_SHADER: 0x8b30,
  COMPILE_STATUS: 0x8b81,
  LINK_STATUS: 0x8b82,
  INVALID_INDEX: 0xffffffff,
  UNIFORM_BUFFER: 0x8a11,
  ARRAY_BUFFER: 0x8892,
  ELEMENT_ARRAY_BUFFER: 0x8893,
  DYNAMIC_DRAW: 0x88e8,
  STATIC_DRAW: 0x88e4,
  TEXTURE0: 0x84c0,
  TEXTURE_2D: 0x0de1,
  TEXTURE_2D_ARRAY: 0x8c1a,
  SRGB8_ALPHA8: 0x8c43,
  RGBA8: 0x8058,
  RGBA: 0x1908,
  UNSIGNED_BYTE: 0x1401,
  UNSIGNED_INT: 0x1405,
  FLOAT: 0x1406,
  LINEAR: 0x2601,
  CLAMP_TO_EDGE: 0x812f,
  TEXTURE_MIN_FILTER: 0x2801,
  TEXTURE_MAG_FILTER: 0x2800,
  TEXTURE_WRAP_S: 0x2802,
  TEXTURE_WRAP_T: 0x2803,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  FRAMEBUFFER: 0x8d40,
  RENDERBUFFER: 0x8d41,
  COLOR_ATTACHMENT0: 0x8ce0,
  DEPTH_ATTACHMENT: 0x8d00,
  DEPTH_COMPONENT24: 0x81a6,
  COLOR_BUFFER_BIT: 0x4000,
  DEPTH_BUFFER_BIT: 0x0100,
  BLEND: 0x0be2,
  CULL_FACE: 0x0b44,
  DEPTH_TEST: 0x0b71,
  LESS: 0x0201,
  CW: 0x0900,
  CCW: 0x0901,
  CONSTANT_ALPHA: 0x8003,
  ONE_MINUS_CONSTANT_ALPHA: 0x8004,
  TRIANGLES: 0x0004,
} as const

type MockGlOptions = {
  failCompileWhen?: (source: string) => string | null
  failLinkWhen?: (program: MockProgram) => string | null
}

function createMockWebGl2(options: MockGlOptions = {}) {
  let nextId = 1
  const shaders: MockShader[] = []
  const programs: MockProgram[] = []
  const textures: MockTexture[] = []
  const framebuffers: MockFramebuffer[] = []
  const renderbuffers: MockRenderbuffer[] = []
  const buffers: MockBuffer[] = []
  const vaos: MockVao[] = []
  const draws: DrawRecord[] = []
  const frontFaces: number[] = []
  const depthTestStates: boolean[] = []

  let activeUnit = 0
  const boundTex2d = new Map<number, MockTexture | null>()
  const boundTex2dArray = new Map<number, MockTexture | null>()
  let boundFramebuffer: MockFramebuffer | null = null
  let boundRenderbuffer: MockRenderbuffer | null = null
  const boundBuffers = new Map<number, MockBuffer | null>()
  const uboBindings = new Map<number, MockBuffer | null>()
  let currentProgram: MockProgram | null = null
  let flipY = false
  let premultiplyAlpha = false
  let blendEnabled = false
  let blendFunc: [number, number] | null = null
  let blendColor: [number, number, number, number] = [0, 0, 0, 0]

  const gl = {
    ...GL,
    createShader: vi.fn((type: number) => {
      const shader: MockShader = { id: nextId++, type, source: '', compiled: false, deleted: false }
      shaders.push(shader)
      return shader
    }),
    shaderSource: vi.fn((shader: MockShader, source: string) => {
      shader.source = source
    }),
    compileShader: vi.fn((shader: MockShader) => {
      const err = options.failCompileWhen?.(shader.source) ?? null
      shader.compiled = err === null
    }),
    getShaderParameter: vi.fn((shader: MockShader, pname: number) => {
      if (pname === GL.COMPILE_STATUS) return shader.compiled
      return null
    }),
    getShaderInfoLog: vi.fn((shader: MockShader) => options.failCompileWhen?.(shader.source) ?? ''),
    deleteShader: vi.fn((shader: MockShader) => {
      shader.deleted = true
    }),
    createProgram: vi.fn(() => {
      const program: MockProgram = {
        id: nextId++,
        shaders: [],
        linked: false,
        deleted: false,
        blockBindings: new Map(),
        uniformInts: new Map(),
      }
      programs.push(program)
      return program
    }),
    attachShader: vi.fn((program: MockProgram, shader: MockShader) => {
      program.shaders.push(shader)
    }),
    detachShader: vi.fn((_program: MockProgram, _shader: MockShader) => {}),
    linkProgram: vi.fn((program: MockProgram) => {
      const err = options.failLinkWhen?.(program) ?? null
      program.linked = err === null
    }),
    getProgramParameter: vi.fn((program: MockProgram, pname: number) => {
      if (pname === GL.LINK_STATUS) return program.linked
      return null
    }),
    getProgramInfoLog: vi.fn((program: MockProgram) => options.failLinkWhen?.(program) ?? ''),
    deleteProgram: vi.fn((program: MockProgram) => {
      program.deleted = true
    }),
    useProgram: vi.fn((program: MockProgram | null) => {
      currentProgram = program
    }),
    getUniformBlockIndex: vi.fn((_program: MockProgram, name: string) => (name === 'U' ? 0 : GL.INVALID_INDEX)),
    uniformBlockBinding: vi.fn((program: MockProgram, blockIndex: number, bindingPoint: number) => {
      if (blockIndex === 0) program.blockBindings.set('U', bindingPoint)
    }),
    getUniformLocation: vi.fn((program: MockProgram, name: string) => ({ program, name })),
    uniform1i: vi.fn((loc: { program: MockProgram; name: string } | null, value: number) => {
      if (loc) loc.program.uniformInts.set(loc.name, value)
    }),
    uniformMatrix4fv: vi.fn(),
    uniform4f: vi.fn(),
    createBuffer: vi.fn(() => {
      const buffer: MockBuffer = { id: nextId++, deleted: false, byteLength: 0, lastData: null }
      buffers.push(buffer)
      return buffer
    }),
    deleteBuffer: vi.fn((buffer: MockBuffer) => {
      buffer.deleted = true
    }),
    bindBuffer: vi.fn((target: number, buffer: MockBuffer | null) => {
      boundBuffers.set(target, buffer)
    }),
    bufferData: vi.fn((target: number, dataOrSize: number | ArrayBufferView, _usage: number) => {
      const buffer = boundBuffers.get(target)
      if (!buffer) return
      if (typeof dataOrSize === 'number') {
        buffer.byteLength = dataOrSize
      } else {
        buffer.byteLength = dataOrSize.byteLength
        buffer.lastData = new Uint8Array(dataOrSize.buffer, dataOrSize.byteOffset, dataOrSize.byteLength).slice()
      }
    }),
    bufferSubData: vi.fn((target: number, _offset: number, data: ArrayBufferView) => {
      const buffer = boundBuffers.get(target)
      if (!buffer) return
      buffer.lastData = new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice()
    }),
    bindBufferBase: vi.fn((_target: number, index: number, buffer: MockBuffer | null) => {
      uboBindings.set(index, buffer)
    }),
    createVertexArray: vi.fn(() => {
      const vao: MockVao = { id: nextId++, deleted: false }
      vaos.push(vao)
      return vao
    }),
    deleteVertexArray: vi.fn((vao: MockVao) => {
      vao.deleted = true
    }),
    bindVertexArray: vi.fn(),
    enableVertexAttribArray: vi.fn(),
    vertexAttribPointer: vi.fn(),
    createTexture: vi.fn(() => {
      const texture: MockTexture = { id: nextId++, deleted: false, params: new Map(), subImage3dCalls: [] }
      textures.push(texture)
      return texture
    }),
    deleteTexture: vi.fn((texture: MockTexture) => {
      texture.deleted = true
    }),
    activeTexture: vi.fn((unit: number) => {
      activeUnit = unit - GL.TEXTURE0
    }),
    bindTexture: vi.fn((target: number, texture: MockTexture | null) => {
      if (target === GL.TEXTURE_2D) boundTex2d.set(activeUnit, texture)
      if (target === GL.TEXTURE_2D_ARRAY) boundTex2dArray.set(activeUnit, texture)
    }),
    texStorage2D: vi.fn((target: number, _levels: number, internalformat: number, width: number, height: number) => {
      if (target !== GL.TEXTURE_2D) return
      const texture = boundTex2d.get(activeUnit)
      if (texture) texture.storage2d = { internalformat, width, height }
    }),
    texStorage3D: vi.fn(
      (target: number, _levels: number, internalformat: number, width: number, height: number, depth: number) => {
        if (target !== GL.TEXTURE_2D_ARRAY) return
        const texture = boundTex2dArray.get(activeUnit)
        if (texture) texture.storage3d = { internalformat, width, height, depth }
      },
    ),
    texParameteri: vi.fn((target: number, pname: number, param: number) => {
      const texture = target === GL.TEXTURE_2D ? boundTex2d.get(activeUnit) : boundTex2dArray.get(activeUnit)
      texture?.params.set(pname, param)
    }),
    pixelStorei: vi.fn((pname: number, param: boolean | number) => {
      if (pname === GL.UNPACK_FLIP_Y_WEBGL) flipY = Boolean(param)
      if (pname === GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL) premultiplyAlpha = Boolean(param)
    }),
    texSubImage3D: vi.fn(
      (
        target: number,
        _level: number,
        _xoffset: number,
        _yoffset: number,
        zoffset: number,
        width: number,
        height: number,
        _depth: number,
        _format: number,
        _type: number,
        source: unknown,
      ) => {
        if (target !== GL.TEXTURE_2D_ARRAY) return
        const texture = boundTex2dArray.get(activeUnit)
        texture?.subImage3dCalls.push({ zoffset, width, height, flipY, premultiplyAlpha, source })
      },
    ),
    createFramebuffer: vi.fn(() => {
      const fb: MockFramebuffer = { id: nextId++, deleted: false }
      framebuffers.push(fb)
      return fb
    }),
    deleteFramebuffer: vi.fn((fb: MockFramebuffer) => {
      fb.deleted = true
    }),
    bindFramebuffer: vi.fn((_target: number, fb: MockFramebuffer | null) => {
      boundFramebuffer = fb
    }),
    framebufferTexture2D: vi.fn(
      (_target: number, _attachment: number, _textarget: number, texture: MockTexture, _level: number) => {
        if (boundFramebuffer) boundFramebuffer.colorAttachment = { texture }
      },
    ),
    framebufferTextureLayer: vi.fn(
      (_target: number, _attachment: number, texture: MockTexture, _level: number, layer: number) => {
        if (boundFramebuffer) boundFramebuffer.colorAttachment = { texture, layer }
      },
    ),
    createRenderbuffer: vi.fn(() => {
      const rb: MockRenderbuffer = { id: nextId++, deleted: false }
      renderbuffers.push(rb)
      return rb
    }),
    deleteRenderbuffer: vi.fn((rb: MockRenderbuffer) => {
      rb.deleted = true
    }),
    bindRenderbuffer: vi.fn((_target: number, rb: MockRenderbuffer | null) => {
      boundRenderbuffer = rb
    }),
    renderbufferStorage: vi.fn((_target: number, internalformat: number, width: number, height: number) => {
      if (boundRenderbuffer) boundRenderbuffer.storage = { internalformat, width, height }
    }),
    framebufferRenderbuffer: vi.fn((_target: number, _attachment: number, _rbTarget: number, rb: MockRenderbuffer) => {
      if (boundFramebuffer) boundFramebuffer.depthAttachment = rb
    }),
    viewport: vi.fn(),
    clearColor: vi.fn(),
    clearDepth: vi.fn(),
    clear: vi.fn(),
    enable: vi.fn((cap: number) => {
      if (cap === GL.BLEND) blendEnabled = true
      if (cap === GL.DEPTH_TEST) depthTestStates.push(true)
    }),
    disable: vi.fn((cap: number) => {
      if (cap === GL.BLEND) blendEnabled = false
      if (cap === GL.DEPTH_TEST) depthTestStates.push(false)
    }),
    depthFunc: vi.fn(),
    depthMask: vi.fn(),
    frontFace: vi.fn((mode: number) => {
      frontFaces.push(mode)
    }),
    blendFunc: vi.fn((sfactor: number, dfactor: number) => {
      blendFunc = [sfactor, dfactor]
    }),
    blendColor: vi.fn((r: number, g: number, b: number, a: number) => {
      blendColor = [r, g, b, a]
    }),
    drawArrays: vi.fn((_mode: number, _first: number, count: number) => {
      draws.push({
        program: currentProgram,
        framebuffer: boundFramebuffer,
        blendEnabled,
        blendFunc,
        blendColor: [...blendColor] as [number, number, number, number],
        tex2dArrayUnits: new Map(boundTex2dArray),
        tex2dUnits: new Map(boundTex2d),
        count,
      })
    }),
    drawElements: vi.fn(),
  }

  return {
    gl: gl as unknown as WebGL2RenderingContext,
    raw: gl,
    shaders,
    programs,
    textures,
    framebuffers,
    renderbuffers,
    buffers,
    vaos,
    draws,
    uboBindings,
    frontFaces,
    depthTestStates,
  }
}

function createMockCanvas(
  gl: WebGL2RenderingContext | null,
  options: { width?: number; height?: number; rejectHighPerf?: boolean } = {},
) {
  const listeners = new Map<string, ((event: { preventDefault: () => void }) => void)[]>()
  const contextCalls: { id: string; attrs: unknown }[] = []
  const canvas = {
    clientWidth: options.width ?? 1280,
    clientHeight: options.height ?? 720,
    width: options.width ?? 1280,
    height: options.height ?? 720,
    getContext: vi.fn((id: string, attrs?: WebGLContextAttributes) => {
      contextCalls.push({ id, attrs })
      if (id !== 'webgl2') return null
      if (options.rejectHighPerf && attrs?.powerPreference === 'high-performance') return null
      return gl
    }),
    addEventListener: vi.fn((type: string, handler: (event: { preventDefault: () => void }) => void) => {
      const list = listeners.get(type) ?? []
      list.push(handler)
      listeners.set(type, list)
    }),
  }
  return {
    canvas: canvas as unknown as HTMLCanvasElement,
    raw: canvas,
    contextCalls,
    emit(type: string, event: { preventDefault: () => void }): void {
      for (const handler of listeners.get(type) ?? []) handler(event)
    },
  }
}

function firstLightGlsl(): string {
  const pictureAst = parse(FIRST_LIGHT_PICTURE)
  const glowAst = parse(FIRST_LIGHT_GLOW)
  const swellAst = parse(FIRST_LIGHT_SWELL)
  const entries = new Map([
    ['control/glow', glowAst],
    ['words/swell', swellAst],
  ])
  const scape: Scape = {
    lookup: (name) => entries.get(name),
    isImage: () => false,
    isModel: () => false,
    isVideo: () => false,
    isWord: () => false,
  }
  return compilePictureGlsl(pictureAst, scape, [], []).glsl
}

function fallbackGlsl(): string {
  const scape: Scape = {
    lookup: () => undefined,
    isImage: () => false,
    isModel: () => false,
    isVideo: () => false,
    isWord: () => false,
  }
  return compilePictureGlsl(['mosaic'], scape, [], []).glsl
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('createRenderer / Renderer.create automatic WebGPU -> WebGL 2 fallback', () => {
  it('falls back to WebGL 2 when navigator.gpu is undefined', async () => {
    vi.stubGlobal('navigator', {})
    const mock = createMockWebGl2()
    const { canvas } = createMockCanvas(mock.gl)

    const renderer = await createRenderer(canvas)
    expect(renderer).toBeInstanceOf(WebGl2Renderer)
    expect(renderer.backend).toBe('webgl2')
    expect(renderer.target).toBe('glsl')
  })

  it('falls back to WebGL 2 when navigator.gpu.requestAdapter resolves to null', async () => {
    vi.stubGlobal('navigator', {
      gpu: {
        requestAdapter: vi.fn(async () => null),
        getPreferredCanvasFormat: () => 'bgra8unorm',
      },
    })
    const mock = createMockWebGl2()
    const { canvas } = createMockCanvas(mock.gl)

    const renderer = await Renderer.create(canvas)
    expect(renderer).toBeInstanceOf(WebGl2Renderer)
    expect(renderer.backend).toBe('webgl2')
    expect(renderer.target).toBe('glsl')
  })

  it('falls back to WebGL 2 when adapter.requestDevice rejects', async () => {
    vi.stubGlobal('navigator', {
      gpu: {
        requestAdapter: vi.fn(async () => ({
          requestDevice: vi.fn(async () => {
            throw new Error('device lost')
          }),
        })),
        getPreferredCanvasFormat: () => 'bgra8unorm',
      },
    })
    const mock = createMockWebGl2()
    const { canvas } = createMockCanvas(mock.gl)

    const renderer = await createRenderer(canvas)
    expect(renderer).toBeInstanceOf(WebGl2Renderer)
    expect(renderer.backend).toBe('webgl2')
    expect(renderer.target).toBe('glsl')
  })

  it('retries WebGL 2 context creation without high-performance powerPreference when first attempt returns null', async () => {
    vi.stubGlobal('navigator', {})
    const mock = createMockWebGl2()
    const { canvas, contextCalls } = createMockCanvas(mock.gl, { rejectHighPerf: true })

    const renderer = await createRenderer(canvas)
    expect(renderer).toBeInstanceOf(WebGl2Renderer)
    const gl2Calls = contextCalls.filter((c) => c.id === 'webgl2')
    expect(gl2Calls).toHaveLength(2)
    expect(gl2Calls[0]!.attrs).toMatchObject({
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    })
    expect((gl2Calls[1]!.attrs as WebGLContextAttributes).powerPreference).toBeUndefined()
  })

  it('throws a clear user-facing error only when both WebGPU and WebGL 2 are unavailable', async () => {
    vi.stubGlobal('navigator', {})
    const { canvas } = createMockCanvas(null)

    await expect(createRenderer(canvas)).rejects.toThrow('This browser supports neither WebGPU nor WebGL 2.')
  })
})

describe('WebGl2Renderer shader loading, UBO/sampler bindings, textures, ping-pong FBOs, and crossfade', () => {
  it('compiles and links lib.glsl + First Light + post.glsl with UBO 0 and tex0..tex11 + lastFrame bindings', async () => {
    const mock = createMockWebGl2()
    const { canvas } = createMockCanvas(mock.gl)
    const renderer = WebGl2Renderer.create(canvas)

    // Initial UBO allocates 528 bytes (UNIFORM_FLOATS * 4) bound to binding point 0.
    expect(mock.buffers[0]!.byteLength).toBe(UNIFORM_FLOATS * 4)
    expect(mock.buffers[0]!.byteLength).toBe(528)
    expect(mock.uboBindings.get(0)).toBe(mock.buffers[0])

    // Initial 1x1x1 transparent sRGB placeholder texture array exists for empty slots.
    const noImage = mock.textures[0]!
    expect(noImage.storage3d).toEqual({
      internalformat: GL.SRGB8_ALPHA8,
      width: 1,
      height: 1,
      depth: 1,
    })
    expect(noImage.params.get(GL.TEXTURE_MIN_FILTER)).toBe(GL.LINEAR)
    expect(noImage.params.get(GL.TEXTURE_MAG_FILTER)).toBe(GL.LINEAR)
    expect(noImage.params.get(GL.TEXTURE_WRAP_S)).toBe(GL.CLAMP_TO_EDGE)
    expect(noImage.params.get(GL.TEXTURE_WRAP_T)).toBe(GL.CLAMP_TO_EDGE)

    await renderer.load(firstLightGlsl(), 0)

    // programs[0] is the copy program, programs[1] is the First Light picture program.
    expect(mock.programs).toHaveLength(2)
    const pictureProgram = mock.programs[1]!
    expect(pictureProgram.linked).toBe(true)
    expect(pictureProgram.blockBindings.get('U')).toBe(0)
    for (let i = 0; i < MAX_IMAGES; i++) {
      expect(pictureProgram.uniformInts.get(`tex${i}`)).toBe(i)
    }
    expect(pictureProgram.uniformInts.get('lastFrame')).toBe(12)

    // Fragment shader contains #version 300 es, lib.glsl, compiled root(vec2 p), and post.glsl.
    const fragmentShader = pictureProgram.shaders.find((s) => s.type === GL.FRAGMENT_SHADER)!
    expect(fragmentShader.source.startsWith('#version 300 es')).toBe(true)
    expect(fragmentShader.source).toContain('vec3 root(vec2 p)')
    expect(fragmentShader.source).toContain('out vec4 outColor;')
    expect(fragmentShader.source).toContain('textureLod(lastFrame, vec2(uv.x, 1.0 - uv.y), 0.0)')
    // Fragment shader object is deleted right after linking (no GPU shader leaks).
    expect(fragmentShader.deleted).toBe(true)
  })

  it('uploads SRGB8_ALPHA8 texture arrays with UNPACK_FLIP_Y_WEBGL=false and updates u.img in the 528-byte UBO', async () => {
    const mock = createMockWebGl2()
    const { canvas } = createMockCanvas(mock.gl, { width: 640, height: 360 })
    const renderer = WebGl2Renderer.create(canvas)
    await renderer.load(fallbackGlsl(), 0)
    renderer.fit()

    const frame0 = { width: 320, height: 160 } as unknown as OffscreenCanvas
    const frame1 = { width: 320, height: 160 } as unknown as OffscreenCanvas
    renderer.uploadTextureArray(2, 320, 160, [frame0, frame1], 2.0)

    const uploadedTex = mock.textures.at(-1)!
    expect(uploadedTex.storage3d).toEqual({
      internalformat: GL.SRGB8_ALPHA8,
      width: 320,
      height: 160,
      depth: 2,
    })
    expect(uploadedTex.subImage3dCalls).toHaveLength(2)
    expect(uploadedTex.subImage3dCalls[0]).toMatchObject({
      zoffset: 0,
      width: 320,
      height: 160,
      flipY: false,
      premultiplyAlpha: true,
      source: frame0,
    })
    expect(uploadedTex.subImage3dCalls[1]).toMatchObject({
      zoffset: 1,
      width: 320,
      height: 160,
      flipY: false,
      premultiplyAlpha: true,
      source: frame1,
    })

    // Allocate + update a single-frame text/video texture in slot 5.
    renderer.allocateTextureArray(5, 512, 256, 1, 2.0)
    const dynamicTex = mock.textures.at(-1)!
    const textCanvas = { width: 512, height: 256 } as unknown as OffscreenCanvas
    renderer.updateTextureFrame(5, 0, textCanvas, 512, 256)
    expect(dynamicTex.subImage3dCalls).toHaveLength(1)
    expect(dynamicTex.subImage3dCalls[0]!.flipY).toBe(false)

    // Draw uploads 528-byte UBO containing u.img[2] = [2.0, 2, 0, 0] and u.img[5] = [2.0, 1, 0, 0].
    const uniforms = new Float32Array(UNIFORM_FLOATS)
    uniforms[0] = 640
    uniforms[1] = 360
    renderer.draw(uniforms, 1 / 60)

    const uploadedBytes = mock.buffers[0]!.lastData!
    expect(uploadedBytes.byteLength).toBe(528)
    const uploadedFloats = new Float32Array(uploadedBytes.buffer, uploadedBytes.byteOffset, UNIFORM_FLOATS)
    expect(uploadedFloats[IMAGES_AT + 2 * 4]).toBeCloseTo(2.0)
    expect(uploadedFloats[IMAGES_AT + 2 * 4 + 1]).toBe(2)
    expect(uploadedFloats[IMAGES_AT + 5 * 4]).toBeCloseTo(2.0)
    expect(uploadedFloats[IMAGES_AT + 5 * 4 + 1]).toBe(1)

    // Clearing slot 2 deletes its WebGLTexture and restores the noImage placeholder on the next draw.
    renderer.clearTexture(2)
    expect(uploadedTex.deleted).toBe(true)
    renderer.draw(uniforms, 1 / 60)
    const latestMainDraw = mock.draws.at(-2)!
    expect(latestMainDraw.tex2dArrayUnits.get(2)).toBe(mock.textures[0])
    expect(latestMainDraw.tex2dArrayUnits.get(5)).toBe(dynamicTex)
  })

  it('alternates ping-pong FBOs across consecutive frames without framebuffer feedback loops', async () => {
    const mock = createMockWebGl2()
    const { canvas } = createMockCanvas(mock.gl, { width: 800, height: 600 })
    const renderer = WebGl2Renderer.create(canvas)
    await renderer.load(fallbackGlsl(), 0)
    expect(renderer.fit()).toEqual([800, 600])

    const [fb0, fb1] = mock.framebuffers
    const tex0 = fb0!.colorAttachment!.texture
    const tex1 = fb1!.colorAttachment!.texture
    expect(tex0.storage2d).toEqual({ internalformat: GL.RGBA8, width: 800, height: 600 })
    expect(tex1.storage2d).toEqual({ internalformat: GL.RGBA8, width: 800, height: 600 })

    const uniforms = new Float32Array(UNIFORM_FLOATS)

    // Frame 1: renders into fb0 while sampling tex1 as lastFrame, then copies tex0 to screen (null).
    renderer.draw(uniforms, 1 / 60)
    expect(mock.draws).toHaveLength(2)
    expect(mock.draws[0]!.framebuffer).toBe(fb0)
    expect(mock.draws[0]!.tex2dUnits.get(12)).toBe(tex1)
    expect(mock.draws[1]!.framebuffer).toBeNull()
    expect(mock.draws[1]!.program).toBe(mock.programs[0])
    expect(mock.draws[1]!.tex2dUnits.get(12)).toBe(tex0)

    // Frame 2: renders into fb1 while sampling tex0 as lastFrame, then copies tex1 to screen (null).
    renderer.draw(uniforms, 1 / 60)
    expect(mock.draws).toHaveLength(4)
    expect(mock.draws[2]!.framebuffer).toBe(fb1)
    expect(mock.draws[2]!.tex2dUnits.get(12)).toBe(tex0)
    expect(mock.draws[3]!.framebuffer).toBeNull()
    expect(mock.draws[3]!.tex2dUnits.get(12)).toBe(tex1)

    // Frame 3: back to fb0 while sampling tex1 as lastFrame.
    renderer.draw(uniforms, 1 / 60)
    expect(mock.draws[4]!.framebuffer).toBe(fb0)
    expect(mock.draws[4]!.tex2dUnits.get(12)).toBe(tex1)
  })

  it('crossfades programs with smoothstep CONSTANT_ALPHA blending, caches recent scenes, and deletes evicted/disposed programs', async () => {
    const mock = createMockWebGl2()
    const { canvas } = createMockCanvas(mock.gl, { width: 640, height: 360 })
    const renderer = WebGl2Renderer.create(canvas)
    renderer.fit()

    await renderer.load(fallbackGlsl(), 0)
    const progA = mock.programs[1]!
    await renderer.load(firstLightGlsl(), 1.0)
    const progB = mock.programs[2]!

    const uniforms = new Float32Array(UNIFORM_FLOATS)

    // At dt = 0.5 -> mix = 0.5, smoothstep = 0.5.
    renderer.draw(uniforms, 0.5)
    expect(mock.draws).toHaveLength(3) // current + next + copy
    expect(mock.draws[0]!.program).toBe(progA)
    expect(mock.draws[0]!.blendEnabled).toBe(false)
    expect(mock.draws[1]!.program).toBe(progB)
    expect(mock.draws[1]!.blendEnabled).toBe(true)
    expect(mock.draws[1]!.blendFunc).toEqual([GL.CONSTANT_ALPHA, GL.ONE_MINUS_CONSTANT_ALPHA])
    expect(mock.draws[1]!.blendColor).toEqual([0, 0, 0, 0.5])
    expect(mock.draws[2]!.blendEnabled).toBe(false)

    // At dt = 0.25 -> mix = 0.75, smoothstep = 0.75^2 * (3 - 1.5) = 0.84375.
    renderer.draw(uniforms, 0.25)
    const nextDraw = mock.draws[4]!
    expect(nextDraw.program).toBe(progB)
    expect(nextDraw.blendColor[3]).toBeCloseTo(0.84375, 6)
    expect(progA.deleted).toBe(false)

    // At dt = 0.3 -> mix >= 1.0: progB becomes current (single draw + copy), while progA stays cached for instant switch-back.
    renderer.draw(uniforms, 0.3)
    expect(progA.deleted).toBe(false)
    expect(progB.deleted).toBe(false)
    const finalMainDraw = mock.draws.at(-2)!
    expect(finalMainDraw.program).toBe(progB)
    expect(finalMainDraw.blendEnabled).toBe(false)

    // Switching back to fallbackGlsl() hits the LRU cache without compiling a new WebGLProgram!
    const countBeforeCacheHit = mock.programs.length
    await renderer.load(fallbackGlsl(), 1.0)
    expect(mock.programs).toHaveLength(countBeforeCacheHit)

    // Loading > 16 distinct shaders evicts and deletes the least recently used inactive program.
    for (let i = 0; i < 18; i++) {
      await renderer.load(`vec3 root(vec2 p) { return vec3(${(i / 20).toFixed(2)}); }`, 0)
      renderer.draw(uniforms, 1.0)
    }
    expect(progB.deleted).toBe(true)

    // dispose() deletes all remaining cached and active programs cleanly.
    renderer.dispose()
    expect(mock.programs.slice(1).every((p) => p.deleted)).toBe(true)
  })

  it('polls KHR_parallel_shader_compile asynchronously across frames and aborts superseded programs cleanly', async () => {
    const COMPLETION_STATUS_KHR = 0x91b1
    const rafQueue: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    })

    const mock = createMockWebGl2()
    let polls = 0
    const origGetProgramParam = mock.raw.getProgramParameter
    mock.raw.getProgramParameter = vi.fn((program: MockProgram, pname: number) => {
      if (pname === COMPLETION_STATUS_KHR) {
        polls += 1
        return polls >= 3
      }
      return origGetProgramParam(program, pname)
    })
    ;(mock.raw as Record<string, unknown>).getExtension = vi.fn((name: string) =>
      name === 'KHR_parallel_shader_compile' ? { COMPLETION_STATUS_KHR } : null,
    )

    const { canvas } = createMockCanvas(mock.gl, { width: 640, height: 360 })
    const renderer = WebGl2Renderer.create(canvas)
    renderer.fit()

    const loading = renderer.load(firstLightGlsl(), 0.5)
    expect(rafQueue).toHaveLength(1)
    rafQueue.shift()!(16)
    await Promise.resolve()
    expect(rafQueue).toHaveLength(1)
    rafQueue.shift()!(32)
    await loading

    expect(polls).toBe(3)
    const compiledProgram = mock.programs[1]!
    expect(compiledProgram.linked).toBe(true)
    expect(compiledProgram.deleted).toBe(false)
  })

  it('aborts KHR_parallel_shader_compile polling cleanly on context loss and dispose() without hanging or leaking', async () => {
    const COMPLETION_STATUS_KHR = 0x91b1
    const rafQueue: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    })

    // Case 1: context lost mid-poll (getProgramParameter returns null while lost).
    const mockLost = createMockWebGl2()
    let lost = false
    const origParamLost = mockLost.raw.getProgramParameter
    mockLost.raw.getProgramParameter = vi.fn((program: MockProgram, pname: number) => {
      if (pname === COMPLETION_STATUS_KHR) return lost ? null : false
      return origParamLost(program, pname)
    })
    ;(mockLost.raw as Record<string, unknown>).isContextLost = vi.fn(() => lost)
    ;(mockLost.raw as Record<string, unknown>).getExtension = vi.fn((name: string) =>
      name === 'KHR_parallel_shader_compile' ? { COMPLETION_STATUS_KHR } : null,
    )

    const { canvas: canvasLost } = createMockCanvas(mockLost.gl, { width: 640, height: 360 })
    const rendererLost = WebGl2Renderer.create(canvasLost)
    const loadLost = rendererLost.load(firstLightGlsl(), 0.5)
    expect(rafQueue).toHaveLength(1)
    lost = true
    rafQueue.shift()!(16)
    await loadLost
    expect(rafQueue).toHaveLength(0)
    expect(mockLost.programs[1]!.deleted).toBe(true)

    // Case 2: dispose() called mid-poll aborts cleanly without caching or activating.
    const mockDisposed = createMockWebGl2()
    const origParamDisp = mockDisposed.raw.getProgramParameter
    mockDisposed.raw.getProgramParameter = vi.fn((program: MockProgram, pname: number) => {
      if (pname === COMPLETION_STATUS_KHR) return false
      return origParamDisp(program, pname)
    })
    ;(mockDisposed.raw as Record<string, unknown>).getExtension = vi.fn((name: string) =>
      name === 'KHR_parallel_shader_compile' ? { COMPLETION_STATUS_KHR } : null,
    )

    const { canvas: canvasDisp } = createMockCanvas(mockDisposed.gl, { width: 640, height: 360 })
    const rendererDisp = WebGl2Renderer.create(canvasDisp)
    const loadDisp = rendererDisp.load(firstLightGlsl(), 0.5)
    expect(rafQueue).toHaveLength(1)
    rendererDisp.dispose()
    rafQueue.shift()!(16)
    await loadDisp
    expect(rafQueue).toHaveLength(0)
    expect(mockDisposed.programs[1]!.deleted).toBe(true)
  })

  it('detaches shaders strictly before calling deleteProgram on compile failure, link failure, and superseded loads', async () => {
    const COMPLETION_STATUS_KHR = 0x91b1
    const rafQueue: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    })

    const events: string[] = []
    const mock = createMockWebGl2({
      failCompileWhen: (source) => (source.includes('BAD_COMPILE') ? 'compile boom' : null),
      failLinkWhen: (program) => (program.shaders.some((s) => s.source.includes('BAD_LINK')) ? 'link boom' : null),
    })
    const origDetach = mock.raw.detachShader
    mock.raw.detachShader = vi.fn((program: MockProgram, shader: MockShader) => {
      events.push(`detach:${program.id}`)
      return origDetach(program, shader)
    })
    const origDelete = mock.raw.deleteProgram
    mock.raw.deleteProgram = vi.fn((program: MockProgram) => {
      events.push(`delete:${program.id}`)
      return origDelete(program)
    })
    const origParam = mock.raw.getProgramParameter
    mock.raw.getProgramParameter = vi.fn((program: MockProgram, pname: number) => {
      if (pname === COMPLETION_STATUS_KHR) {
        return !program.shaders.some((s) => s.source.includes('SLOW_SCENE'))
      }
      return origParam(program, pname)
    })
    ;(mock.raw as Record<string, unknown>).getExtension = vi.fn((name: string) =>
      name === 'KHR_parallel_shader_compile' ? { COMPLETION_STATUS_KHR } : null,
    )

    const { canvas } = createMockCanvas(mock.gl, { width: 640, height: 360 })
    const renderer = WebGl2Renderer.create(canvas)

    // 1. Compile failure: detachShader runs before deleteProgram.
    events.length = 0
    await expect(renderer.load('vec3 root(vec2 p) { return BAD_COMPILE; }', 0)).rejects.toThrow(/compile boom/)
    const compileProgId = mock.programs.at(-1)!.id
    expect(events.indexOf(`detach:${compileProgId}`)).toBeGreaterThanOrEqual(0)
    expect(events.lastIndexOf(`detach:${compileProgId}`)).toBeLessThan(events.indexOf(`delete:${compileProgId}`))

    // 2. Link failure: detachShader runs before deleteProgram.
    events.length = 0
    await expect(renderer.load('vec3 root(vec2 p) { /* BAD_LINK */ return vec3(0.0); }', 0)).rejects.toThrow(
      /link boom/,
    )
    const linkProgId = mock.programs.at(-1)!.id
    expect(events.indexOf(`detach:${linkProgId}`)).toBeGreaterThanOrEqual(0)
    expect(events.lastIndexOf(`detach:${linkProgId}`)).toBeLessThan(events.indexOf(`delete:${linkProgId}`))

    // 3. Superseded parallel compile: detachShader runs before deleteProgram.
    events.length = 0
    const slow = renderer.load('vec3 root(vec2 p) { /* SLOW_SCENE */ return vec3(0.1); }', 0)
    const slowProgId = mock.programs.at(-1)!.id
    const fast = renderer.load(fallbackGlsl(), 0)
    while (rafQueue.length > 0) rafQueue.shift()!(16)
    await Promise.all([slow, fast])
    expect(events.indexOf(`detach:${slowProgId}`)).toBeGreaterThanOrEqual(0)
    expect(events.lastIndexOf(`detach:${slowProgId}`)).toBeLessThan(events.indexOf(`delete:${slowProgId}`))
  })

  it('recreates ping-pong FBOs cleanly on resize without leaks and respects maxWidth', async () => {
    vi.stubGlobal('window', { devicePixelRatio: 2 })
    const mock = createMockWebGl2()
    const { canvas, raw } = createMockCanvas(mock.gl, { width: 1000, height: 500 })
    const renderer = WebGl2Renderer.create(canvas, { maxWidth: 1200 })

    // 1000 * min(2, 1200 / 1000) = 1200x600.
    expect(renderer.fit()).toEqual([1200, 600])
    const firstFbs = [...mock.framebuffers]
    const firstFrameTexs = firstFbs.map((fb) => fb.colorAttachment!.texture)
    expect(firstFbs).toHaveLength(2)

    // Calling fit() at identical size reuses existing FBOs without reallocation.
    expect(renderer.fit()).toEqual([1200, 600])
    expect(mock.framebuffers).toHaveLength(2)
    expect(firstFbs[0]!.deleted).toBe(false)

    // Resizing deletes both old FBOs + textures and creates 2 new ones.
    raw.clientWidth = 400
    raw.clientHeight = 300
    expect(renderer.fit()).toEqual([800, 600])
    expect(firstFbs.every((fb) => fb.deleted)).toBe(true)
    expect(firstFrameTexs.every((t) => t.deleted)).toBe(true)
    expect(mock.framebuffers).toHaveLength(4)
    expect(mock.framebuffers[2]!.colorAttachment!.texture.storage2d).toEqual({
      internalformat: GL.RGBA8,
      width: 800,
      height: 600,
    })

    // dispose() cleans up all remaining GPU resources.
    renderer.dispose()
    expect(mock.framebuffers[2]!.deleted).toBe(true)
    expect(mock.framebuffers[3]!.deleted).toBe(true)
    expect(mock.vaos[0]!.deleted).toBe(true)
    expect(mock.buffers[0]!.deleted).toBe(true)
  })

  it('survives shader compile and link faults by rejecting cleanly and keeping the previous program rendering', async () => {
    const mock = createMockWebGl2({
      failCompileWhen: (source) => (source.includes('BROKEN_TOKEN') ? 'ERROR: 0:42: undeclared identifier' : null),
      failLinkWhen: (program) =>
        program.shaders.some((s) => s.source.includes('FORCE_LINK_FAIL')) ? 'ERROR: link failure' : null,
    })
    const { canvas } = createMockCanvas(mock.gl, { width: 640, height: 360 })
    const renderer = WebGl2Renderer.create(canvas)
    renderer.fit()

    await renderer.load(fallbackGlsl(), 0)
    const workingProgram = mock.programs[1]!

    // Compile error: rejects, deletes failed shader, keeps workingProgram rendering.
    await expect(renderer.load('vec3 root(vec2 p) { return BROKEN_TOKEN; }', 0.5)).rejects.toThrow(
      /refused the picture.*undeclared identifier/i,
    )
    expect(mock.shaders.at(-1)!.deleted).toBe(true)

    // Link error: rejects, deletes failed program, keeps workingProgram rendering.
    await expect(renderer.load('vec3 root(vec2 p) { /* FORCE_LINK_FAIL */ return vec3(0.0); }', 0.5)).rejects.toThrow(
      /refused the picture.*link failure/i,
    )
    expect(mock.programs.at(-1)!.deleted).toBe(true)

    const uniforms = new Float32Array(UNIFORM_FLOATS)
    renderer.draw(uniforms, 1 / 60)
    expect(mock.draws[0]!.program).toBe(workingProgram)
    expect(workingProgram.deleted).toBe(false)
  })

  it('resolves renderer.lost and calls preventDefault when webglcontextlost fires', async () => {
    const mock = createMockWebGl2()
    const { canvas, emit } = createMockCanvas(mock.gl)
    const renderer = WebGl2Renderer.create(canvas)

    const preventDefault = vi.fn()
    emit('webglcontextlost', { preventDefault })
    expect(preventDefault).toHaveBeenCalledTimes(1)
    await expect(renderer.lost).resolves.toContain('WebGL 2 context lost')
  })
})

describe('ModelStore WebGL 2 3D render-to-texture pass', () => {
  it('allocates a 1-layer SRGB8_ALPHA8 texture array + DEPTH_COMPONENT24 FBO, renders with Y-flip CW winding, and cleans up on removal', () => {
    const mock = createMockWebGl2()
    const { canvas } = createMockCanvas(mock.gl, { width: 640, height: 360 })
    const renderer = WebGl2Renderer.create(canvas)
    const env = {
      media: () => undefined,
      form: () => undefined,
      clear: vi.fn(),
      fault: vi.fn(),
    } as unknown as LiveEnv

    const models = new ModelStore(renderer, env)
    const modelUse: ModelUse = {
      key: 'model bust 0 0 0',
      index: 3,
      name: 'bust',
      turn: 0.5,
      tilt: 0.1,
      light: 0.8,
    }
    models.sync([modelUse])

    const modelFbo = mock.framebuffers.at(-1)!
    const modelDepth = mock.renderbuffers.at(-1)!
    const modelColorTex = modelFbo.colorAttachment!.texture
    expect(modelFbo.colorAttachment!.layer).toBe(0)
    expect(modelColorTex.storage3d).toEqual({
      internalformat: GL.SRGB8_ALPHA8,
      width: 1024,
      height: 1024,
      depth: 1,
    })
    expect(modelDepth.storage).toEqual({
      internalformat: GL.DEPTH_COMPONENT24,
      width: 1024,
      height: 1024,
    })

    // Model vertex shader flips clip-space Y so FBO row 0 holds the top of the model.
    const modelVs = mock.shaders.find((s) => s.type === GL.VERTEX_SHADER && s.source.includes('uToScreen'))!
    expect(modelVs.source).toContain('gl_Position = vec4(clip.x, -clip.y, clip.z, clip.w)')

    // Drawing enables depth test & CW frontFace (matching Y-flip), then restores CCW & disables depth test.
    models.draw(renderer.gl, {})
    expect(mock.frontFaces).toEqual([GL.CW, GL.CCW])
    expect(mock.depthTestStates).toEqual([true, false])

    // Removing the model frees FBO + depth renderbuffer while leaving color texture owned by the renderer for crossfade.
    models.sync([])
    expect(modelFbo.deleted).toBe(true)
    expect(modelDepth.deleted).toBe(true)
    expect(modelColorTex.deleted).toBe(false)
  })
})

describe('runPicture WebGL 2 fallback integration', () => {
  it('compiles First Light with compilePictureGlsl and draws frames on WebGL 2 when WebGPU is absent', async () => {
    vi.stubGlobal('navigator', {})
    const rafCallbacks: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb)
      return rafCallbacks.length
    })

    const mock = createMockWebGl2()
    const { canvas, emit } = createMockCanvas(mock.gl, { width: 640, height: 360 })

    const pictureAst = parse(FIRST_LIGHT_PICTURE)
    const glowAst = parse(FIRST_LIGHT_GLOW)
    const swellAst = parse(FIRST_LIGHT_SWELL)
    const forms = new Map([
      ['picture', pictureAst],
      ['control/glow', glowAst],
      ['words/swell', swellAst],
    ])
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

    await runPicture(canvas, env, driver, onFault)
    await Promise.resolve()

    expect(onFault).not.toHaveBeenCalled()
    expect(env.fault).not.toHaveBeenCalled()
    // programs[0] = copy, programs[1] = compiled GLSL First Light picture.
    expect(mock.programs).toHaveLength(2)
    const fs = mock.programs[1]!.shaders.find((s) => s.type === GL.FRAGMENT_SHADER)!
    expect(fs.source).toContain('vec3 root(vec2 p)')
    expect(fs.source).not.toContain('fn root(')

    // Step one animation frame to confirm fit() + draw() execute cleanly through WebGl2Renderer.
    expect(rafCallbacks).toHaveLength(1)
    rafCallbacks[0]!(1016)
    expect(mock.draws).toHaveLength(2) // main pass + copy pass

    // Stop the loop cleanly via context loss and verify onFault receives the disconnect message.
    emit('webglcontextlost', { preventDefault: () => {} })
    await Promise.resolve()
    expect(onFault).toHaveBeenCalledWith(expect.stringContaining('WebGL 2 context lost'))
  })
})

describe('post.glsl static GLSL ES 3.00 parity sanity', () => {
  it('has balanced delimiters, zero WGSL tokens, and exact Y-axis / FBO flip parity with post.wgsl', () => {
    const stack: string[] = []
    const match: Record<string, string> = { ')': '(', '}': '{', ']': '[' }
    for (const ch of POST_GLSL) {
      if (ch === '(' || ch === '{' || ch === '[') stack.push(ch)
      else if (ch in match) expect(stack.pop()).toBe(match[ch])
    }
    expect(stack).toEqual([])

    // Zero WGSL syntax leaks.
    const wgslPatterns = [
      /@fragment\b/,
      /@vertex\b/,
      /@builtin\b/,
      /@location\b/,
      /\bvar</,
      /\bvec[234]f\b/,
      /\bmat2x2f\b/,
      /\bfn\s+\w+/,
      /\blet\s+\w+/,
      /\bi32\(/,
      /\btextureSampleLevel\b/,
    ]
    for (const pattern of wgslPatterns) {
      expect(POST_GLSL).not.toMatch(pattern)
    }

    // Required GLSL ES 3.00 entry point, output, Y-axis contract, and post-processing effects.
    expect(POST_GLSL).toContain('out vec4 outColor;')
    expect(POST_GLSL).toContain('void main()')
    expect(POST_GLSL).toContain('vec2 res = u.res_time.xy;')
    expect(POST_GLSL).toContain('vec2 frag = vec2(gl_FragCoord.x, res.y - gl_FragCoord.y);')
    expect(POST_GLSL).toContain('vec2 p = (gl_FragCoord.xy - 0.5 * res) / res.y * 2.0;')
    expect(POST_GLSL).toContain('vec3 col = root(p);')
    expect(POST_GLSL).toContain('hash21(frag + vec2(u.res_time.w))')
    expect(POST_GLSL).toContain('textureLod(lastFrame, vec2(uv.x, 1.0 - uv.y), 0.0)')
    expect(POST_GLSL).toContain('if (kind == 1)')
    expect(POST_GLSL).toContain('if (kind == 2)')
    expect(POST_GLSL).toContain('if (kind == 3)')
    expect(POST_GLSL).toContain('1.0 / 2.2')
    expect(POST_GLSL).toContain('outColor = vec4(col, 1.0);')
  })
})
