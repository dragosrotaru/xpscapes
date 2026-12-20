import {
  compilePicture,
  compilePictureGlsl,
  MAX_IMAGES,
  MAX_SLOTS,
  type CompileOptions,
  type Picture,
  type Scape,
} from '@xpscapes/scape-core/lisp/compile'
import type { Ast } from '@xpscapes/scape-core/lisp/parse'
import type { LiveEnv } from '../studio/live/env.ts'
import type { VisualRenderer } from './backend.ts'
import { CHANGE_SECONDS, type VisualDriver } from './driver.ts'
import { ImageStore } from './images.ts'
import { ModelStore } from './models.ts'
import { createRenderer } from './renderer.ts'
import { TextStore } from './texts.ts'
import { VideoStore } from './videos.ts'

/** The entry of the Scape that holds the picture, and the one that holds the scene that shows. */
const PICTURE = 'picture'
const SCENE = 'scene'
const SCENE_FADE_SECONDS = CHANGE_SECONDS * 0.7
const EDIT_FADE_SECONDS = 0.35
const FALLBACK = ['mosaic'] as const

type CompiledPicture = {
  code: string
  images: readonly string[]
  models: Picture['models']
  videos: Picture['videos']
  texts: Picture['texts']
}

/**
 * Gives each image and model that a picture needs one of the texture places.
 * One that had a place keeps it. A new one gets a place that the picture on the screen does not use, so the
 * fade from the old picture to the new one shows the right images. `clash` is true when there was no such place.
 */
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

export type PictureOptions = {
  /** Caps backing GPU texture width (e.g. 1920 for TV, 1280 for ceiling projector). */
  maxWidth?: number
  /** Optional output-specific root entry (e.g. `output/ceiling`), falling back to `'picture'` when absent. */
  entry?: string
  /** Optional pause check: skips GPU drawing while still ticking driver signals. */
  isPaused?: () => boolean
}

/**
 * Draws the picture of the Scape on `canvas` for as long as the page lives.
 * When an entry changes, it compiles the picture again and fades the new one in. A picture with a fault never
 * shows: the old one stays, and the fault goes in the faults of the Scape, under the active root entry.
 * `onFault` gets a message when the graphics itself cannot start or stops.
 */
export async function runPicture(
  canvas: HTMLCanvasElement,
  env: LiveEnv,
  driver: VisualDriver,
  onFault: (message: string) => void,
  options?: PictureOptions,
): Promise<void> {
  let renderer: VisualRenderer
  try {
    renderer = await createRenderer(canvas, { maxWidth: options?.maxWidth })
  } catch (error) {
    onFault(error instanceof Error ? error.message : String(error))
    return
  }
  const store = new ImageStore(renderer, env)
  const models = new ModelStore(renderer, env)
  const videos = new VideoStore(renderer, env)
  const texts = new TextStore(renderer, env)
  const scape: Scape = {
    lookup: env.form,
    isImage: (name) => env.image(name) !== undefined,
    isModel: (name) => env.model(name) !== undefined,
    isVideo: (name) => env.video(name) !== undefined,
    // A number that the driver has and that is no entry: the parts of the song.
    isWord: (name) => typeof driver.signals[name] === 'number',
  }

  const compile = (
    root: Ast,
    usedSlots: string[],
    usedImages: string[],
    compileOptions?: CompileOptions,
  ): CompiledPicture => {
    const mergedOptions = typeof env.compileOptions === 'function' ? env.compileOptions(compileOptions) : compileOptions
    if (renderer.target === 'glsl') {
      const built = compilePictureGlsl(root, scape, usedSlots, usedImages, mergedOptions)
      return { code: built.glsl, images: built.images, models: built.models, videos: built.videos, texts: built.texts }
    }
    const built = compilePicture(root, scape, usedSlots, usedImages, mergedOptions)
    return { code: built.wgsl, images: built.images, models: built.models, videos: built.videos, texts: built.texts }
  }

  // An entry keeps its slot and an image keeps its texture place from one picture to the next, so the two
  // pictures of a fade read the same numbers and the same images.
  let slots: string[] = []
  /** The image or the model in each texture place. '' is a free place. */
  let places: string[] = []
  /** The images and the models of the picture that is on the screen now. */
  let shown: readonly string[] = []
  let wanted = ''
  let scene = env.word(SCENE, '')

  const rootName = (): string => (options?.entry && env.form(options.entry) !== undefined ? options.entry : PICTURE)

  const build = (): void => {
    const entry = rootName()
    const root = env.form(entry)
    let picture: CompiledPicture
    let clash = false
    // True when the picture shows with nothing in the place of a file or an entry that is not here.
    let partial = false
    try {
      // A Scape can have sound alone. The reader already reports a malformed picture.
      if (root === undefined) return
      if (slots.length >= MAX_SLOTS) slots = []
      // The first compile tells which images and models the picture needs. The second gives each one its place.
      const needed = compile(root, slots, []).images
      const next = arrange(places, needed, shown)
      picture = compile(root, slots, next.places)
      places = next.places
      clash = next.clash
    } catch (error) {
      env.fault(entry, error)
      // A window that opens while the picture has a fault has no old picture to keep. When the fault is a file
      // or an entry that is not here, it shows the other layers. For each other fault it shows a plain scene.
      if (wanted !== '') return
      try {
        if (root === undefined) throw error
        const needed = compile(root, slots, [], { missing: 'empty' }).images
        const next = arrange(places, needed, shown)
        picture = compile(root, slots, next.places, { missing: 'empty' })
        places = next.places
        clash = next.clash
        partial = true
      } catch {
        wanted = compile(FALLBACK, slots, []).code
        void renderer.load(wanted, 0).catch(() => {})
        return
      }
    }
    const { code } = picture
    driver.slots = slots
    // A file can change with no change of the picture code, so look at the images and the models on each build.
    store.sync(places)
    models.sync(picture.models)
    videos.sync(picture.videos)
    texts.sync(picture.texts)
    // The fault of a picture that is not whole stays, so the person sees which name is not here.
    if (code === wanted) return partial ? undefined : env.clear(entry)
    wanted = code
    const needed = picture.images.filter((name) => name !== '')
    // With a clash, the old picture would show the images of the new one in the fade: change with no fade.
    const newScene = env.word(SCENE, '') !== scene
    const fade = clash ? 0 : newScene ? SCENE_FADE_SECONDS : EDIT_FADE_SECONDS
    scene = env.word(SCENE, '')
    // A new scene comes with the effect that the entry `look/change` names: a melt, a zoom or a swirl.
    if (newScene) driver.startChange()
    renderer.load(code, fade).then(
      () => {
        if (code !== wanted) return
        shown = needed
        if (!partial) env.clear(entry)
      },
      (error: unknown) => code === wanted && env.fault(entry, error),
    )
  }

  let scheduled = false
  env.onChange(() => {
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      build()
    })
  })
  build()

  let running = true
  void renderer.lost.then((reason) => {
    running = false
    onFault(`The graphics device stopped (${reason}). Load the page again.`)
  })
  let last = performance.now()
  const loop = (time: number): void => {
    if (!running) return
    // A hidden window gets no frames. The limit keeps the first frame after that from a large jump.
    const dt = Math.min(0.1, (time - last) / 1000)
    last = time
    if (options?.isPaused?.() || env.form(rootName()) === undefined) {
      driver.frame(1, 1, dt)
      requestAnimationFrame(loop)
      return
    }
    const [width, height] = renderer.fit()
    const numbers = driver.frame(width, height, dt)
    videos.copy(driver.signals)
    texts.update(driver.signals)
    renderer.draw(numbers, dt, (context) => models.draw(context, driver.signals))
    requestAnimationFrame(loop)
  }
  requestAnimationFrame(loop)
}
