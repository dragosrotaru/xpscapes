import { svgImage, SVG_PREFIX } from '@xpscapes/scape-core/scape/media'
import type { LiveEnv } from '../studio/live/env.ts'
import type { TextureSource, VisualRenderer } from './backend.ts'

/**
 * Loads the image files of the Scape into the graphics card, for the layer `(image name)`.
 * A still image is one frame. A GIF is one frame for each of its pictures, and the Scape picks the frame.
 */

/** The longest side of a still image, and of one frame of a GIF, in pixels. A larger file is made smaller. */
const MAX_STILL = 1536
const MAX_FRAME = 512
/** The most frames that a GIF gives. Each frame uses graphics memory. */
const MAX_FRAMES = 64

type LoadedImage = {
  width: number
  height: number
  sources: TextureSource[]
  aspect: number
}

function fitted(width: number, height: number, longest: number): [number, number] {
  const scale = Math.min(1, longest / Math.max(width, height))
  return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))]
}

function makeCanvas(
  width: number,
  height: number,
): {
  canvas: OffscreenCanvas | HTMLCanvasElement
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D
} {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height)
    const ctx = canvas.getContext('2d')
    if (ctx) return { canvas, ctx }
  }
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas 2D context is unavailable for image decoding.')
  return { canvas, ctx }
}

async function loadStill(address: string): Promise<LoadedImage> {
  // An <img> reads each type, also SVG, which `createImageBitmap` refuses.
  const element = new Image()
  element.src = address
  await element.decode()
  // An SVG with no size of its own gives 0: draw it as a square.
  const [width, height] = fitted(element.naturalWidth || MAX_STILL, element.naturalHeight || MAX_STILL, MAX_STILL)
  const { canvas, ctx } = makeCanvas(width, height)
  ctx.drawImage(element, 0, 0, width, height)
  return { width, height, sources: [canvas], aspect: width / height }
}

async function loadFrames(blob: Blob, isCurrent: () => boolean): Promise<LoadedImage | null> {
  const decoder = new ImageDecoder({ data: blob.stream(), type: blob.type })
  try {
    await decoder.tracks.ready
    await decoder.completed
    const frames = Math.min(decoder.tracks.selectedTrack?.frameCount ?? 1, MAX_FRAMES)
    let width = 0
    let height = 0
    const sources: TextureSource[] = []
    for (let frame = 0; frame < frames; frame++) {
      if (!isCurrent()) return null
      const { image } = await decoder.decode({ frameIndex: frame })
      if (width === 0 || height === 0) {
        ;[width, height] = fitted(image.displayWidth, image.displayHeight, MAX_FRAME)
      }
      const { canvas, ctx } = makeCanvas(width, height)
      ctx.clearRect(0, 0, width, height)
      ctx.drawImage(image, 0, 0, width, height)
      image.close()
      sources.push(canvas)
    }
    if (sources.length === 0 || width === 0 || height === 0) throw new Error('The file has no frame.')
    return { width, height, sources, aspect: width / height }
  } finally {
    decoder.close()
  }
}

async function load(address: string, mime: string, isCurrent: () => boolean): Promise<LoadedImage | null> {
  if (mime === 'image/svg+xml' && address.startsWith(SVG_PREFIX)) return loadStill(address)
  const response = await fetch(address)
  if (!response.ok) throw new Error(`The file did not load (${response.status}).`)
  const raw = await response.blob()
  const blob = raw.type === mime ? raw : raw.slice(0, raw.size, mime)
  const moves = blob.type === 'image/gif' && typeof ImageDecoder !== 'undefined'
  if (moves) return loadFrames(blob, isCurrent)
  if (mime === 'image/svg+xml') return loadStill(svgImage(new Uint8Array(await blob.arrayBuffer())))
  const url = URL.createObjectURL(blob)
  try {
    return await loadStill(url)
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** Keeps the textures of one renderer the same as the image entries that its picture draws. */
export class ImageStore {
  /** For each texture place: the address that is loaded, or loads now. */
  private readonly addresses: (string | undefined)[] = []

  constructor(
    private readonly renderer: VisualRenderer,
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
      if (!file) return this.renderer.clearTexture(index)
      load(file.url, file.mime, () => this.addresses[index] === address).then(
        (loaded) => {
          // The file changed again while this one loaded: this one is old.
          if (!loaded || this.addresses[index] !== address) return
          this.renderer.uploadTextureArray(index, loaded.width, loaded.height, loaded.sources, loaded.aspect)
          this.env.clear(name)
        },
        (error: unknown) => {
          if (this.addresses[index] === address) this.env.fault(name, error)
        },
      )
    })
  }
}
