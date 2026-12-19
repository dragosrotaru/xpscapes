import {
  compilePicture,
  compilePictureGlsl,
  MAX_IMAGES,
  MAX_SLOTS,
  type CompileOptions,
  type Picture,
  type Scape,
} from '@xpscapes/scape-core/lisp/compile'
import type { Scope } from '@xpscapes/scape-core/lisp/eval'
import type { Ast } from '@xpscapes/scape-core/lisp/parse'
import { svgImage, SVG_PREFIX } from '@xpscapes/scape-core/scape/media'
import type { LiveEnv } from '../../studio/live/env.ts'
import type { TextureSource, VisualRenderer } from '../../visual/backend.ts'
import { CHANGE_SECONDS, type VisualDriver } from '../../visual/driver.ts'
import { ModelStore } from '../../visual/models.ts'
import { TextStore } from '../../visual/texts.ts'
import { VideoStore } from '../../visual/videos.ts'

const PICTURE = 'picture'
const SCENE = 'scene'
const SCENE_FADE_SECONDS = CHANGE_SECONDS * 0.7
const EDIT_FADE_SECONDS = 0.35
const MAX_STILL = 1536
const MAX_FRAME = 512
const MAX_GIF_FRAMES = 64

type CompiledPicture = {
  code: string
  images: readonly string[]
  models: Picture['models']
  videos: Picture['videos']
  texts: Picture['texts']
}

type LoadedImage = {
  width: number
  height: number
  sources: TextureSource[]
  aspect: number
}

function arrange(old: readonly string[], needed: readonly string[], shown: readonly string[]) {
  const places = Array.from({ length: MAX_IMAGES }, (_, i) => (needed.includes(old[i] ?? '') ? old[i]! : ''))
  let clash = false
  for (const key of needed) {
    if (places.includes(key)) continue
    let index = places.findIndex((taken, i) => taken === '' && !shown.includes(old[i] ?? ''))
    if (index < 0) {
      index = places.indexOf('')
      clash = true
    }
    places[index] = key
  }
  return { places, clash }
}

function fitted(width: number, height: number, longest: number): [number, number] {
  const scale = Math.min(1, longest / Math.max(width, height))
  return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))]
}

function makeScratchCanvas(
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

async function decodeStill(address: string): Promise<LoadedImage> {
  const element = new Image()
  element.src = address
  await element.decode()
  const [width, height] = fitted(element.naturalWidth || MAX_STILL, element.naturalHeight || MAX_STILL, MAX_STILL)
  const { canvas, ctx } = makeScratchCanvas(width, height)
  ctx.drawImage(element, 0, 0, width, height)
  return { width, height, sources: [canvas], aspect: width / height }
}

async function decodeGifFrames(blob: Blob): Promise<LoadedImage> {
  const decoder = new ImageDecoder({ data: blob.stream(), type: blob.type })
  try {
    await decoder.tracks.ready
    await decoder.completed
    const frames = Math.min(decoder.tracks.selectedTrack?.frameCount ?? 1, MAX_GIF_FRAMES)
    let width = 0
    let height = 0
    const sources: TextureSource[] = []
    for (let frame = 0; frame < frames; frame += 1) {
      const { image } = await decoder.decode({ frameIndex: frame })
      if (width === 0 || height === 0) {
        ;[width, height] = fitted(image.displayWidth, image.displayHeight, MAX_FRAME)
      }
      const { canvas, ctx } = makeScratchCanvas(width, height)
      ctx.clearRect(0, 0, width, height)
      ctx.drawImage(image, 0, 0, width, height)
      image.close()
      sources.push(canvas)
    }
    if (sources.length === 0 || width === 0 || height === 0) throw new Error('The image file has no frame.')
    return { width, height, sources, aspect: width / height }
  } finally {
    decoder.close()
  }
}

async function loadImageMedia(address: string, mime: string): Promise<LoadedImage> {
  if (mime === 'image/svg+xml' && address.startsWith(SVG_PREFIX)) return decodeStill(address)
  const response = await fetch(address)
  if (!response.ok) throw new Error(`The image file did not load (${response.status}).`)
  const raw = await response.blob()
  const blob = raw.type === mime ? raw : raw.slice(0, raw.size, mime)
  if (blob.type === 'image/gif' && typeof ImageDecoder !== 'undefined') return decodeGifFrames(blob)
  if (mime === 'image/svg+xml') return decodeStill(svgImage(new Uint8Array(await blob.arrayBuffer())))
  const url = URL.createObjectURL(blob)
  try {
    return await decodeStill(url)
  } finally {
    URL.revokeObjectURL(url)
  }
}

export type PictureHostOptions = {
  /** Optional root picture entry (defaults to `'picture'`). */
  entry?: string
}

/**
 * Synchronous/awaitable offline picture host mirroring `visual/picture.ts` for deterministic clip rendering.
 * Compiles WGSL or GLSL shaders, awaits image decoding and shader compilation before drawing frame 0,
 * and supports deterministic scene crossfades during song journeys.
 */
export class PictureHost {
  private readonly scape: Scape
  private readonly loadedImages: (string | undefined)[] = Array.from({ length: MAX_IMAGES }, () => undefined)
  private models: ModelStore | null = null
  private videos: VideoStore | null = null
  private texts: TextStore | null = null

  private slots: string[] = []
  private places: string[] = []
  private shown: readonly string[] = []
  private wanted = ''
  private scene: string

  constructor(
    private readonly renderer: VisualRenderer,
    private readonly env: LiveEnv,
    private readonly driver: VisualDriver,
    private readonly options?: PictureHostOptions,
  ) {
    this.scene = env.word(SCENE, '')
    this.scape = {
      lookup: env.form,
      isImage: (name) => env.image(name) !== undefined,
      isModel: (name) => env.model(name) !== undefined,
      isVideo: (name) => env.video(name) !== undefined,
      isWord: (name) => typeof driver.signals[name] === 'number',
    }
  }

  rootEntry(): string {
    return this.options?.entry && this.env.form(this.options.entry) !== undefined ? this.options.entry : PICTURE
  }

  private compile(
    root: Ast,
    usedSlots: string[],
    usedImages: string[],
    compileOptions?: CompileOptions,
  ): CompiledPicture {
    if (this.renderer.target === 'glsl') {
      const built = compilePictureGlsl(root, this.scape, usedSlots, usedImages, compileOptions)
      return { code: built.glsl, images: built.images, models: built.models, videos: built.videos, texts: built.texts }
    }
    const built = compilePicture(root, this.scape, usedSlots, usedImages, compileOptions)
    return { code: built.wgsl, images: built.images, models: built.models, videos: built.videos, texts: built.texts }
  }

  private async syncImages(names: readonly string[]): Promise<void> {
    const tasks: Promise<void>[] = []
    names.forEach((name, index) => {
      if (name === '') return
      if (name.startsWith('model ') || name.startsWith('video ') || name.startsWith('text ')) {
        this.loadedImages[index] = undefined
        return
      }
      const file = this.env.media(name, 'image')
      const address = file && `${file.mime} ${file.url}`
      if (this.loadedImages[index] === address) return
      this.loadedImages[index] = address
      if (!file) {
        this.renderer.clearTexture(index)
        return
      }
      tasks.push(
        loadImageMedia(file.url, file.mime)
          .then((loaded) => {
            if (this.loadedImages[index] === address) {
              this.renderer.uploadTextureArray(index, loaded.width, loaded.height, loaded.sources, loaded.aspect)
            }
          })
          .catch(() => {
            // Missing optional image leaves slot clear without aborting export.
          }),
      )
    })
    if (tasks.length > 0) await Promise.all(tasks)
  }

  /** Compiles the active Scape picture, loads required textures, and awaits GPU pipeline readiness. */
  async build(): Promise<void> {
    const entry = this.rootEntry()
    const root = this.env.form(entry)
    if (root === undefined) {
      throw new Error('This Scape has no picture to export as MP4. Export WAV audio instead.')
    }
    if (this.slots.length >= MAX_SLOTS) this.slots = []

    let picture: CompiledPicture
    let clash = false
    try {
      const needed = this.compile(root, this.slots, []).images
      const next = arrange(this.places, needed, this.shown)
      picture = this.compile(root, this.slots, next.places)
      this.places = next.places
      clash = next.clash
    } catch {
      const needed = this.compile(root, this.slots, [], { missing: 'empty' }).images
      const next = arrange(this.places, needed, this.shown)
      picture = this.compile(root, this.slots, next.places, { missing: 'empty' })
      this.places = next.places
      clash = next.clash
    }

    this.driver.slots = this.slots

    await this.syncImages(this.places)

    if (picture.models.length > 0 || this.models) {
      this.models ??= new ModelStore(this.renderer, this.env)
      this.models.sync(picture.models)
    }
    if (picture.videos.length > 0 || this.videos) {
      this.videos ??= new VideoStore(this.renderer, this.env)
      this.videos.sync(picture.videos)
    }
    if (picture.texts.length > 0 || this.texts) {
      this.texts ??= new TextStore(this.renderer, this.env)
      this.texts.sync(picture.texts)
    }

    if (picture.code === this.wanted) return
    const isInitial = this.wanted === ''
    this.wanted = picture.code

    const nextScene = this.env.word(SCENE, '')
    const newScene = !isInitial && nextScene !== this.scene
    const fade = isInitial || clash ? 0 : newScene ? SCENE_FADE_SECONDS : EDIT_FADE_SECONDS
    this.scene = nextScene
    if (newScene) this.driver.startChange()

    await this.renderer.load(picture.code, fade)
    this.shown = picture.images.filter((name) => name !== '')
  }

  updateDynamic(signals: Scope['signals']): void {
    this.videos?.copy(signals)
    this.texts?.update(signals)
  }

  drawModels(context: unknown, signals: Scope['signals']): void {
    this.models?.draw(context, signals)
  }

  dispose(): void {
    this.videos?.sync([])
    this.models?.sync([])
    this.texts?.sync([])
    this.videos = null
    this.models = null
    this.texts = null
    for (let i = 0; i < MAX_IMAGES; i += 1) {
      if (this.loadedImages[i] !== undefined) {
        try {
          this.renderer.clearTexture(i)
        } catch {
          // Ignore cleanup errors on already-lost GPU contexts.
        }
        this.loadedImages[i] = undefined
      }
    }
  }
}
