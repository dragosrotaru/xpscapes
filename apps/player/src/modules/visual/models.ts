import type { ModelUse } from '@xpscapes/scape-core/lisp/compile'
import { evalNumber, type Scope } from '@xpscapes/scape-core/lisp/eval'
import { modelFormat } from '@xpscapes/scape-core/scape/media'
import type { LiveEnv } from '../studio/live/env.ts'
import type { VisualRenderer, WebGl2VisualRenderer, WebGpuVisualRenderer } from './backend.ts'
import type { Mesh } from './mesh-files.ts'
import MeshWorker from './mesh-worker.ts?worker&inline'
import type { MeshReply, MeshRequest } from './mesh-worker.ts'

/**
 * Draws the 3D models of the Scape. Each use of `(model name ...)` in the picture gets a small picture of its
 * own, drawn again on each frame with the turn that its numbers give now. The Scape picture then reads that
 * small picture like an image file, so each layer tool works on a model.
 */

/** The side of the small picture of one model, in pixels. */
const SIZE = 1024
const SAMPLES = 4
/** The angle of view of the camera, and how far it is, so a model with the radius 0.5 fills the picture. */
const VIEW_ANGLE = 0.55
const CAMERA_AT = 0.53 / Math.tan(VIEW_ANGLE / 2)
/** 9 numbers for each vertex: position, normal, colour. */
const VERTEX_BYTES = 36

const WGSL_SHADER = /* wgsl */ `
struct Model {
  toScreen: mat4x4f,
  turn: mat4x4f,
  light: vec4f,
}
@group(0) @binding(0) var<uniform> model: Model;

struct Corner {
  @builtin(position) at: vec4f,
  @location(0) normal: vec3f,
  @location(1) color: vec3f,
}

@vertex
fn vs(@location(0) position: vec3f, @location(1) normal: vec3f, @location(2) color: vec3f) -> Corner {
  var corner: Corner;
  corner.at = model.toScreen * vec4f(position, 1.0);
  corner.normal = (model.turn * vec4f(normal, 0.0)).xyz;
  corner.color = color;
  return corner;
}

@fragment
fn fs(corner: Corner, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  var normal = normalize(corner.normal);
  // A scan can have faces that look the wrong way. Light the two sides the same.
  if (!front) {
    normal = -normal;
  }
  let key = max(dot(normal, normalize(model.light.xyz)), 0.0);
  // The camera looks along -z, so a face that turns away from +z is at the edge: it gets a rim of light.
  let rim = pow(1.0 - clamp(normal.z, 0.0, 1.0), 3.0);
  return vec4f(corner.color * (0.1 + 0.95 * key) + vec3f(0.22) * rim, 1.0);
}
`

const GLSL_VERTEX_SHADER = `#version 300 es
precision highp float;

layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec3 aColor;

uniform mat4 uToScreen;
uniform mat4 uTurn;

out vec3 vNormal;
out vec3 vColor;

void main() {
  vec4 clip = uToScreen * vec4(aPosition, 1.0);
  // Flip clip-space Y so FBO row 0 (uv.y = 0) holds the top of the model, matching WebGPU & imageLayer's 0.5 - p.y.
  gl_Position = vec4(clip.x, -clip.y, clip.z, clip.w);
  vNormal = (uTurn * vec4(aNormal, 0.0)).xyz;
  vColor = aColor;
}
`

const GLSL_FRAGMENT_SHADER = `#version 300 es
precision highp float;

uniform vec4 uLight;

in vec3 vNormal;
in vec3 vColor;

out vec4 outColor;

void main() {
  vec3 normal = normalize(vNormal);
  // A scan can have faces that look the wrong way. Light the two sides the same.
  if (!gl_FrontFacing) {
    normal = -normal;
  }
  float key = max(dot(normal, normalize(uLight.xyz)), 0.0);
  // The camera looks along -z, so a face that turns away from +z is at the edge: it gets a rim of light.
  float rim = pow(1.0 - clamp(normal.z, 0.0, 1.0), 3.0);
  outColor = vec4(vColor * (0.1 + 0.95 * key) + vec3(0.22) * rim, 1.0);
}
`

type WebGpuBuffers = { vertices: GPUBuffer; indices: GPUBuffer; count: number }
type WebGpuInstance = {
  key: string
  use: ModelUse
  address: string | undefined
  buffers: WebGpuBuffers | null
  colour: GPUTexture
  many: GPUTexture
  depth: GPUTexture
  numbers: GPUBuffer
  bindGroup: GPUBindGroup
}

type WebGl2Buffers = { vao: WebGLVertexArrayObject; vertices: WebGLBuffer; indices: WebGLBuffer; count: number }
type WebGl2Instance = {
  key: string
  use: ModelUse
  address: string | undefined
  buffers: WebGl2Buffers | null
  fbo: WebGLFramebuffer
  depth: WebGLRenderbuffer
}
type WebGl2ProgramHandle = {
  program: WebGLProgram
  toScreen: WebGLUniformLocation | null
  turn: WebGLUniformLocation | null
  light: WebGLUniformLocation | null
}

/** Column-major 4x4: what the camera sees of a model that is turned by `turn` (around up) and `tilt`. */
function matrices(
  turn: number,
  tilt: number,
  depthZeroToOne: boolean,
): { toScreen: Float32Array; rotation: Float32Array } {
  const [ct, st, cx, sx] = [Math.cos(turn), Math.sin(turn), Math.cos(tilt), Math.sin(tilt)]
  // First the turn around the y axis, then the tilt around the x axis.
  const rotation = new Float32Array([ct, sx * st, -cx * st, 0, 0, cx, sx, 0, st, -sx * ct, cx * ct, 0, 0, 0, 0, 1])
  const f = 1 / Math.tan(VIEW_ANGLE / 2)
  const [near, far] = [CAMERA_AT - 0.6, CAMERA_AT + 0.6]
  // Perspective for depth [0, 1] (WebGPU) or [-1, 1] (WebGL 2), with the camera at z = CAMERA_AT looking at the centre.
  const a = depthZeroToOne ? far / (near - far) : (far + near) / (near - far)
  const b = depthZeroToOne ? (near * far) / (near - far) : (2 * near * far) / (near - far)
  const toScreen = new Float32Array(16)
  for (let column = 0; column < 4; column++) {
    const [x, y, z, w] = [
      rotation[column * 4]!,
      rotation[column * 4 + 1]!,
      rotation[column * 4 + 2]!,
      column === 3 ? 1 : 0,
    ]
    const depth = z - CAMERA_AT * w
    toScreen.set([f * x, f * y, a * depth + b * w, -depth], column * 4)
  }
  return { toScreen, rotation }
}

/** Reads a model file in a worker, so the picture keeps its frame rate while a large file loads. */
function readInWorker(request: MeshRequest): Promise<Mesh> {
  return new Promise((resolve, reject) => {
    const worker = new MeshWorker()
    worker.addEventListener('message', (event: MessageEvent<MeshReply>) => {
      worker.terminate()
      if ('fault' in event.data) reject(new Error(event.data.fault))
      else resolve(event.data)
    })
    worker.addEventListener('error', (event) => {
      worker.terminate()
      reject(new Error(event.message || 'The model reader stopped.'))
    })
    worker.postMessage(request, [request.buffer])
  })
}

function buildWebGl2Program(gl: WebGL2RenderingContext): WebGl2ProgramHandle {
  const vs = gl.createShader(gl.VERTEX_SHADER)
  const fs = gl.createShader(gl.FRAGMENT_SHADER)
  const program = gl.createProgram()
  if (!vs || !fs || !program) {
    if (vs) gl.deleteShader(vs)
    if (fs) gl.deleteShader(fs)
    if (program) gl.deleteProgram(program)
    throw new Error('WebGL 2 could not allocate 3D model shader.')
  }
  gl.shaderSource(vs, GLSL_VERTEX_SHADER)
  gl.compileShader(vs)
  if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(vs) || 'WebGL 2 3D vertex shader failed to compile.'
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    gl.deleteProgram(program)
    throw new Error(log)
  }
  gl.shaderSource(fs, GLSL_FRAGMENT_SHADER)
  gl.compileShader(fs)
  if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(fs) || 'WebGL 2 3D fragment shader failed to compile.'
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    gl.deleteProgram(program)
    throw new Error(log)
  }
  gl.attachShader(program, vs)
  gl.attachShader(program, fs)
  gl.linkProgram(program)
  gl.detachShader(program, vs)
  gl.detachShader(program, fs)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) || 'WebGL 2 3D shader program failed to link.'
    gl.deleteProgram(program)
    throw new Error(log)
  }
  return {
    program,
    toScreen: gl.getUniformLocation(program, 'uToScreen'),
    turn: gl.getUniformLocation(program, 'uTurn'),
    light: gl.getUniformLocation(program, 'uLight'),
  }
}

export class ModelStore {
  private readonly gpu: {
    renderer: WebGpuVisualRenderer
    pipeline: GPURenderPipeline
    meshes: Map<string, Promise<WebGpuBuffers>>
    instances: Map<number, WebGpuInstance>
  } | null = null

  private readonly gl2: {
    renderer: WebGl2VisualRenderer
    program: WebGl2ProgramHandle | null
    meshes: Map<string, Promise<WebGl2Buffers>>
    instances: Map<number, WebGl2Instance>
  } | null = null

  constructor(
    renderer: VisualRenderer,
    private readonly env: LiveEnv,
  ) {
    if (renderer.target === 'wgsl') {
      const { device } = renderer
      const module = device.createShaderModule({ code: WGSL_SHADER })
      const pipeline = device.createRenderPipeline({
        layout: 'auto',
        vertex: {
          module,
          entryPoint: 'vs',
          buffers: [
            {
              arrayStride: VERTEX_BYTES,
              attributes: [
                { shaderLocation: 0, offset: 0, format: 'float32x3' },
                { shaderLocation: 1, offset: 12, format: 'float32x3' },
                { shaderLocation: 2, offset: 24, format: 'float32x3' },
              ],
            },
          ],
        },
        fragment: { module, entryPoint: 'fs', targets: [{ format: 'rgba8unorm-srgb' }] },
        primitive: { cullMode: 'none' },
        depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
        multisample: { count: SAMPLES },
      })
      this.gpu = { renderer, pipeline, meshes: new Map(), instances: new Map() }
    } else {
      this.gl2 = { renderer, program: null, meshes: new Map(), instances: new Map() }
    }
  }

  private async fetchMesh(address: string, mime: string): Promise<Mesh> {
    const response = await fetch(address)
    if (!response.ok) throw new Error(`The file did not load (${response.status}).`)
    const kind = modelFormat(mime)
    return readInWorker({ buffer: await response.arrayBuffer(), kind })
  }

  private async loadWebGpu(address: string, mime: string): Promise<WebGpuBuffers> {
    const { device } = this.gpu!.renderer
    const mesh = await this.fetchMesh(address, mime)
    const make = (data: Float32Array | Uint32Array, usage: number): GPUBuffer => {
      const buffer = device.createBuffer({ size: data.byteLength, usage: usage | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(buffer, 0, data.buffer, data.byteOffset, data.byteLength)
      return buffer
    }
    return {
      vertices: make(mesh.vertices, GPUBufferUsage.VERTEX),
      indices: make(mesh.indices, GPUBufferUsage.INDEX),
      count: mesh.indices.length,
    }
  }

  private async loadWebGl2(address: string, mime: string): Promise<WebGl2Buffers> {
    const { gl } = this.gl2!.renderer
    const mesh = await this.fetchMesh(address, mime)
    const vao = gl.createVertexArray()
    const vertices = gl.createBuffer()
    const indices = gl.createBuffer()
    if (!vao || !vertices || !indices) {
      if (vao) gl.deleteVertexArray(vao)
      if (vertices) gl.deleteBuffer(vertices)
      if (indices) gl.deleteBuffer(indices)
      throw new Error('WebGL 2 could not allocate 3D mesh buffers.')
    }
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, vertices)
    gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, gl.STATIC_DRAW)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, VERTEX_BYTES, 0)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, VERTEX_BYTES, 12)
    gl.enableVertexAttribArray(2)
    gl.vertexAttribPointer(2, 3, gl.FLOAT, false, VERTEX_BYTES, 24)
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices)
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW)
    gl.bindVertexArray(null)
    gl.bindBuffer(gl.ARRAY_BUFFER, null)
    return { vao, vertices, indices, count: mesh.indices.length }
  }

  private makeWebGpu(index: number, use: ModelUse): WebGpuInstance {
    const gpu = this.gpu!
    const { device } = gpu.renderer
    const colour = device.createTexture({
      size: [SIZE, SIZE, 1],
      format: 'rgba8unorm-srgb',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
    })
    const part = (format: GPUTextureFormat): GPUTexture =>
      device.createTexture({
        size: [SIZE, SIZE],
        format,
        sampleCount: SAMPLES,
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      })
    const numbers = device.createBuffer({ size: 144, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const instance: WebGpuInstance = {
      key: use.key,
      use,
      address: undefined,
      buffers: null,
      colour,
      many: part('rgba8unorm-srgb'),
      depth: part('depth24plus'),
      numbers,
      bindGroup: device.createBindGroup({
        layout: gpu.pipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: numbers } }],
      }),
    }
    // The renderer owns `colour` from here: it destroys it when another picture takes the place.
    gpu.renderer.setImage(index, { texture: colour, aspect: 1, frames: 1 })
    return instance
  }

  private makeWebGl2(index: number, use: ModelUse): WebGl2Instance {
    const gl2 = this.gl2!
    const { gl } = gl2.renderer
    if (!gl2.program) gl2.program = buildWebGl2Program(gl)
    const colour = gl.createTexture()
    const depth = gl.createRenderbuffer()
    const fbo = gl.createFramebuffer()
    if (!colour || !depth || !fbo) {
      if (colour) gl.deleteTexture(colour)
      if (depth) gl.deleteRenderbuffer(depth)
      if (fbo) gl.deleteFramebuffer(fbo)
      throw new Error('WebGL 2 could not allocate 3D model render target.')
    }

    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, colour)
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.SRGB8_ALPHA8, SIZE, SIZE, 1)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null)

    gl.bindRenderbuffer(gl.RENDERBUFFER, depth)
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, SIZE, SIZE)
    gl.bindRenderbuffer(gl.RENDERBUFFER, null)

    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, colour, 0, 0)
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth)
    gl.viewport(0, 0, SIZE, SIZE)
    gl.clearColor(0, 0, 0, 0)
    gl.clearDepth(1)
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)

    // The renderer owns `colour` from here: it destroys it when another picture takes the place.
    gl2.renderer.setTexture(index, { texture: colour, width: SIZE, height: SIZE, frames: 1, aspect: 1 })
    return { key: use.key, use, address: undefined, buffers: null, fbo, depth }
  }

  /**
   * `uses` is the list of models from the compiler. Makes a small picture for each new use, and loads each
   * model whose file is new or changed. A file with a fault draws nothing and goes in the faults of the Scape.
   */
  sync(uses: readonly ModelUse[]): void {
    if (this.gpu) {
      this.syncWebGpu(uses)
    } else if (this.gl2) {
      this.syncWebGl2(uses)
    }
  }

  private syncWebGpu(uses: readonly ModelUse[]): void {
    const gpu = this.gpu!
    for (const [index, instance] of gpu.instances) {
      if (uses.some((use) => use.index === index && use.key === instance.key)) continue
      instance.many.destroy()
      instance.depth.destroy()
      instance.numbers.destroy()
      gpu.instances.delete(index)
    }
    for (const use of uses) {
      let instance = gpu.instances.get(use.index)
      if (!instance) {
        instance = this.makeWebGpu(use.index, use)
        gpu.instances.set(use.index, instance)
      }
      const file = this.env.media(use.name, 'model')
      const address = file && file.mime + ' ' + file.url
      if (instance.address === address) continue
      instance.address = address
      instance.buffers = null
      if (!file || !address) continue
      let mesh = gpu.meshes.get(address)
      if (!mesh) {
        mesh = this.loadWebGpu(file.url, file.mime)
        gpu.meshes.set(address, mesh)
      }
      const target = instance
      mesh.then(
        (buffers) => {
          if (target.address !== address) return
          target.buffers = buffers
          this.env.clear(use.name)
        },
        (error: unknown) => {
          gpu.meshes.delete(address)
          if (target.address === address) this.env.fault(use.name, error)
        },
      )
    }
  }

  private syncWebGl2(uses: readonly ModelUse[]): void {
    const gl2 = this.gl2!
    const { gl } = gl2.renderer
    for (const [index, instance] of gl2.instances) {
      if (uses.some((use) => use.index === index && use.key === instance.key)) continue
      gl.deleteFramebuffer(instance.fbo)
      gl.deleteRenderbuffer(instance.depth)
      gl2.instances.delete(index)
    }
    for (const use of uses) {
      let instance = gl2.instances.get(use.index)
      if (!instance) {
        instance = this.makeWebGl2(use.index, use)
        gl2.instances.set(use.index, instance)
      }
      const file = this.env.media(use.name, 'model')
      const address = file && file.mime + ' ' + file.url
      if (instance.address === address) continue
      instance.address = address
      instance.buffers = null
      if (!file || !address) continue
      let mesh = gl2.meshes.get(address)
      if (!mesh) {
        mesh = this.loadWebGl2(file.url, file.mime)
        gl2.meshes.set(address, mesh)
      }
      const target = instance
      mesh.then(
        (buffers) => {
          if (target.address !== address) return
          target.buffers = buffers
          this.env.clear(use.name)
        },
        (error: unknown) => {
          gl2.meshes.delete(address)
          if (target.address === address) this.env.fault(use.name, error)
        },
      )
    }
  }

  private evalForm(form: ModelUse['turn'], signals: Scope['signals']): number {
    try {
      return evalNumber(form, { signals, lookup: this.env.form })
    } catch {
      // The compiler checked the form. A fault here is an entry that changed and is about to compile again.
      return 0
    }
  }

  /** Draws each model into its small picture, with the turn that its numbers give now. */
  draw(context: unknown, signals: Scope['signals']): void {
    if (this.gpu) {
      this.drawWebGpu(context as GPUCommandEncoder, signals)
    } else if (this.gl2) {
      this.drawWebGl2(signals)
    }
  }

  private drawWebGpu(encoder: GPUCommandEncoder, signals: Scope['signals']): void {
    const gpu = this.gpu!
    for (const instance of gpu.instances.values()) {
      const { toScreen, rotation } = matrices(
        this.evalForm(instance.use.turn, signals),
        this.evalForm(instance.use.tilt, signals),
        true,
      )
      const light = this.evalForm(instance.use.light, signals)
      const numbers = new Float32Array(36)
      numbers.set(toScreen, 0)
      numbers.set(rotation, 16)
      numbers.set([Math.sin(light), 0.55, Math.cos(light), 0], 32)
      gpu.renderer.device.queue.writeBuffer(instance.numbers, 0, numbers)
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: instance.many.createView(),
            resolveTarget: instance.colour.createView({ dimension: '2d', baseArrayLayer: 0, arrayLayerCount: 1 }),
            clearValue: [0, 0, 0, 0],
            loadOp: 'clear',
            storeOp: 'discard',
          },
        ],
        depthStencilAttachment: {
          view: instance.depth.createView(),
          depthClearValue: 1,
          depthLoadOp: 'clear',
          depthStoreOp: 'discard',
        },
      })
      if (instance.buffers) {
        pass.setPipeline(gpu.pipeline)
        pass.setBindGroup(0, instance.bindGroup)
        pass.setVertexBuffer(0, instance.buffers.vertices)
        pass.setIndexBuffer(instance.buffers.indices, 'uint32')
        pass.drawIndexed(instance.buffers.count)
      }
      pass.end()
    }
  }

  private drawWebGl2(signals: Scope['signals']): void {
    const gl2 = this.gl2!
    if (gl2.instances.size === 0) return
    const { gl } = gl2.renderer
    gl.disable(gl.BLEND)
    gl.disable(gl.CULL_FACE)
    gl.enable(gl.DEPTH_TEST)
    gl.depthFunc(gl.LESS)
    gl.depthMask(true)
    // Clip-space Y is negated in GLSL_VERTEX_SHADER so FBO row 0 is the top; swap front-face winding to match WebGPU.
    gl.frontFace(gl.CW)

    for (const instance of gl2.instances.values()) {
      const { toScreen, rotation } = matrices(
        this.evalForm(instance.use.turn, signals),
        this.evalForm(instance.use.tilt, signals),
        false,
      )
      const light = this.evalForm(instance.use.light, signals)
      gl.bindFramebuffer(gl.FRAMEBUFFER, instance.fbo)
      gl.viewport(0, 0, SIZE, SIZE)
      gl.clearColor(0, 0, 0, 0)
      gl.clearDepth(1)
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
      if (instance.buffers && gl2.program) {
        gl.useProgram(gl2.program.program)
        if (gl2.program.toScreen !== null) gl.uniformMatrix4fv(gl2.program.toScreen, false, toScreen)
        if (gl2.program.turn !== null) gl.uniformMatrix4fv(gl2.program.turn, false, rotation)
        if (gl2.program.light !== null) gl.uniform4f(gl2.program.light, Math.sin(light), 0.55, Math.cos(light), 0)
        gl.bindVertexArray(instance.buffers.vao)
        gl.drawElements(gl.TRIANGLES, instance.buffers.count, gl.UNSIGNED_INT, 0)
      }
    }

    gl.bindVertexArray(null)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.disable(gl.DEPTH_TEST)
    gl.frontFace(gl.CCW)
  }
}
