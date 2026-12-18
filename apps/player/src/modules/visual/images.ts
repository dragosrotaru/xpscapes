import { svgImage, SVG_PREFIX } from '@xpscapes/scape-core/scape/media'
import type { LiveEnv } from '../studio/live/env.ts'
import type { Renderer } from './renderer.ts'

/**
 * Loads the image files of the Scape into the graphics card, for the layer `(image name)`.
 * A still image is one frame. A GIF is one frame for each of its pictures, and the Scape picks the frame.
 */

/** The longest side of a still image, and of one frame of a GIF, in pixels. A larger file is made smaller. */
const MAX_STILL = 1536
const MAX_FRAME = 512
/** The most frames that a GIF gives. Each frame uses graphics memory. */
const MAX_FRAMES = 64

type Loaded = { texture: GPUTexture; aspect: number; frames: number }

function fitted(width: number, height: number, longest: number): [number, number] {
  const scale = Math.min(1, longest / Math.max(width, height))
  return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))]
}

function makeTexture(device: GPUDevice, width: number, height: number, frames: number): GPUTexture {
  return device.createTexture({
    size: [width, height, frames],
    // The file holds display colours. This format gives the picture the light values that its mathematics needs.
    format: 'rgba8unorm-srgb',
    // The copy from a canvas needs the last flag.
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
  })
}

function copyFrame(device: GPUDevice, texture: GPUTexture, frame: number, source: OffscreenCanvas): void {
  device.queue.copyExternalImageToTexture({ source }, { texture, origin: [0, 0, frame], premultipliedAlpha: true }, [
    source.width,
    source.height,
  ])
}

async function loadStill(device: GPUDevice, address: string): Promise<Loaded> {
  // An <img> reads each type, also SVG, which `createImageBitmap` refuses.
  const element = new Image()
  element.src = address
  await element.decode()
  // An SVG with no size of its own gives 0: draw it as a square.
  const [width, height] = fitted(element.naturalWidth || MAX_STILL, element.naturalHeight || MAX_STILL, MAX_STILL)
  const canvas = new OffscreenCanvas(width, height)
  canvas.getContext('2d')!.drawImage(element, 0, 0, width, height)
  const texture = makeTexture(device, width, height, 1)
  copyFrame(device, texture, 0, canvas)
  return { texture, aspect: width / height, frames: 1 }
}

async function loadFrames(device: GPUDevice, blob: Blob): Promise<Loaded> {
  const decoder = new ImageDecoder({ data: blob.stream(), type: blob.type })
  await decoder.tracks.ready
  await decoder.completed
  const frames = Math.min(decoder.tracks.selectedTrack?.frameCount ?? 1, MAX_FRAMES)
  let texture: GPUTexture | null = null
  let canvas: OffscreenCanvas | null = null
  for (let frame = 0; frame < frames; frame++) {
    const { image } = await decoder.decode({ frameIndex: frame })
    if (!texture || !canvas) {
      const [width, height] = fitted(image.displayWidth, image.displayHeight, MAX_FRAME)
      canvas = new OffscreenCanvas(width, height)
      texture = makeTexture(device, width, height, frames)
    }
    const context = canvas.getContext('2d')!
    context.clearRect(0, 0, canvas.width, canvas.height)
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    image.close()
    copyFrame(device, texture, frame, canvas)
  }
  decoder.close()
  if (!texture || !canvas) throw new Error('The file has no frame.')
  return { texture, aspect: canvas.width / canvas.height, frames }
}

async function load(device: GPUDevice, address: string, mime: string): Promise<Loaded> {
  if (mime === 'image/svg+xml' && address.startsWith(SVG_PREFIX)) return loadStill(device, address)
  const response = await fetch(address)
  if (!response.ok) throw new Error(`The file did not load (${response.status}).`)
  const raw = await response.blob()
  const blob = raw.type === mime ? raw : raw.slice(0, raw.size, mime)
  const moves = blob.type === 'image/gif' && 'ImageDecoder' in window
  if (moves) return loadFrames(device, blob)
  if (mime === 'image/svg+xml') return loadStill(device, svgImage(new Uint8Array(await blob.arrayBuffer())))
  const url = URL.createObjectURL(blob)
  try {
    return await loadStill(device, url)
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** Keeps the textures of one renderer the same as the image entries that its picture draws. */
export class ImageStore {
  /** For each texture place: the address that is loaded, or loads now. */
  private readonly addresses: (string | undefined)[] = []

  constructor(
    private readonly renderer: Renderer,
    private readonly env: LiveEnv,
  ) {}

  /**
   * `names` is the list of images from the compiler, by texture place. Loads each image whose file is new
   * or changed. A file with a fault leaves the place empty and goes in the faults of the Scape.
   */
  sync(names: readonly string[]): void {
    names.forEach((name, index) => {
      // A free place keeps what it holds: a picture that fades out can still show it.
      if (name === '') return
      // A 3D model, video, or text layer has its key in the list. [[models.ts]], [[videos.ts]], or [[texts.ts]] owns that place.
      if (name.startsWith('model ') || name.startsWith('video ') || name.startsWith('text ')) {
        this.addresses[index] = undefined
        return
      }
      const file = this.env.media(name, 'image')
      const address = file && file.mime + ' ' + file.url
      if (this.addresses[index] === address) return
      this.addresses[index] = address
      if (!file) return this.renderer.setImage(index, null)
      load(this.renderer.device, file.url, file.mime).then(
        (loaded) => {
          // The file changed again while this one loaded: this one is old.
          if (this.addresses[index] !== address) return loaded.texture.destroy()
          this.renderer.setImage(index, loaded)
          this.env.clear(name)
        },
        (error: unknown) => {
          if (this.addresses[index] === address) this.env.fault(name, error)
        },
      )
    })
  }
}
