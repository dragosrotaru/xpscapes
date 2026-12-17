import type { ModelUse } from '@xpscapes/scape-core/lisp/compile'
import { evalNumber, type Scope } from '@xpscapes/scape-core/lisp/eval'
import type { LiveEnv } from '../studio/live/env.ts'
import { modelFormat } from '@xpscapes/scape-core/scape/media'
import type { Mesh } from './mesh-files.ts'
import MeshWorker from './mesh-worker.ts?worker&inline'
import type { MeshReply, MeshRequest } from './mesh-worker.ts'
import type { Renderer } from './renderer.ts'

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

const SHADER = /* wgsl */ `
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

type Buffers = { vertices: GPUBuffer; indices: GPUBuffer; count: number }
type Instance = {
  key: string
  use: ModelUse
  address: string | undefined
  buffers: Buffers | null
  colour: GPUTexture
  many: GPUTexture
  depth: GPUTexture
  numbers: GPUBuffer
  bindGroup: GPUBindGroup
}

/** Column-major 4x4: what the camera sees of a model that is turned by `turn` (around up) and `tilt`. */
function matrices(turn: number, tilt: number): { toScreen: Float32Array; rotation: Float32Array } {
  const [ct, st, cx, sx] = [Math.cos(turn), Math.sin(turn), Math.cos(tilt), Math.sin(tilt)]
  // First the turn around the y axis, then the tilt around the x axis.
  const rotation = new Float32Array([ct, sx * st, -cx * st, 0, 0, cx, sx, 0, st, -sx * ct, cx * ct, 0, 0, 0, 0, 1])
  const f = 1 / Math.tan(VIEW_ANGLE / 2)
  const [near, far] = [CAMERA_AT - 0.6, CAMERA_AT + 0.6]
  // Perspective for a depth of 0 to 1, with the camera at z = CAMERA_AT that looks at the centre.
  const a = far / (near - far)
  const b = (near * far) / (near - far)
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

export class ModelStore {
  private readonly device: GPUDevice
  private readonly pipeline: GPURenderPipeline
  /** The meshes on the graphics card, by the address of their file. Two uses of one model share one. */
  private readonly meshes = new Map<string, Promise<Buffers>>()
  /** For each texture place of the picture that holds a model. */
  private readonly instances = new Map<number, Instance>()

  constructor(
    private readonly renderer: Renderer,
    private readonly env: LiveEnv,
  ) {
    this.device = renderer.device
    const module = this.device.createShaderModule({ code: SHADER })
    this.pipeline = this.device.createRenderPipeline({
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
  }

  private async load(address: string, mime: string): Promise<Buffers> {
    const response = await fetch(address)
    if (!response.ok) throw new Error(`The file did not load (${response.status}).`)
    const kind = modelFormat(mime)
    const mesh = await readInWorker({ buffer: await response.arrayBuffer(), kind })
    const make = (data: Float32Array | Uint32Array, usage: number): GPUBuffer => {
      const buffer = this.device.createBuffer({ size: data.byteLength, usage: usage | GPUBufferUsage.COPY_DST })
      this.device.queue.writeBuffer(buffer, 0, data.buffer, data.byteOffset, data.byteLength)
      return buffer
    }
    return {
      vertices: make(mesh.vertices, GPUBufferUsage.VERTEX),
      indices: make(mesh.indices, GPUBufferUsage.INDEX),
      count: mesh.indices.length,
    }
  }

  private make(index: number, use: ModelUse): Instance {
    const { device } = this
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
    const instance: Instance = {
      key: use.key,
      use,
      address: undefined,
      buffers: null,
      colour,
      many: part('rgba8unorm-srgb'),
      depth: part('depth24plus'),
      numbers,
      bindGroup: device.createBindGroup({
        layout: this.pipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: numbers } }],
      }),
    }
    // The renderer owns `colour` from here: it destroys it when another picture takes the place.
    this.renderer.setImage(index, { texture: colour, aspect: 1, frames: 1 })
    return instance
  }

  /**
   * `uses` is the list of models from the compiler. Makes a small picture for each new use, and loads each
   * model whose file is new or changed. A file with a fault draws nothing and goes in the faults of the Scape.
   */
  sync(uses: readonly ModelUse[]): void {
    for (const [index, instance] of this.instances) {
      if (uses.some((use) => use.index === index && use.key === instance.key)) continue
      instance.many.destroy()
      instance.depth.destroy()
      instance.numbers.destroy()
      this.instances.delete(index)
    }
    for (const use of uses) {
      let instance = this.instances.get(use.index)
      if (!instance) {
        instance = this.make(use.index, use)
        this.instances.set(use.index, instance)
      }
      const file = this.env.media(use.name, 'model')
      const address = file && file.mime + ' ' + file.url
      if (instance.address === address) continue
      instance.address = address
      instance.buffers = null
      if (!file || !address) continue
      let mesh = this.meshes.get(address)
      if (!mesh) {
        mesh = this.load(file.url, file.mime)
        this.meshes.set(address, mesh)
      }
      const target = instance
      mesh.then(
        (buffers) => {
          if (target.address !== address) return
          target.buffers = buffers
          this.env.clear(use.name)
        },
        (error: unknown) => {
          this.meshes.delete(address)
          if (target.address === address) this.env.fault(use.name, error)
        },
      )
    }
  }

  /** Draws each model into its small picture, with the turn that its numbers give now. */
  draw(encoder: GPUCommandEncoder, signals: Scope['signals']): void {
    for (const instance of this.instances.values()) {
      const value = (form: ModelUse['turn']): number => {
        try {
          return evalNumber(form, { signals, lookup: this.env.form })
        } catch {
          // The compiler checked the form. A fault here is an entry that changed and is about to compile again.
          return 0
        }
      }
      const { toScreen, rotation } = matrices(value(instance.use.turn), value(instance.use.tilt))
      const light = value(instance.use.light)
      const numbers = new Float32Array(36)
      numbers.set(toScreen, 0)
      numbers.set(rotation, 16)
      numbers.set([Math.sin(light), 0.55, Math.cos(light), 0], 32)
      this.device.queue.writeBuffer(instance.numbers, 0, numbers)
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
        pass.setPipeline(this.pipeline)
        pass.setBindGroup(0, instance.bindGroup)
        pass.setVertexBuffer(0, instance.buffers.vertices)
        pass.setIndexBuffer(instance.buffers.indices, 'uint32')
        pass.drawIndexed(instance.buffers.count)
      }
      pass.end()
    }
  }
}
