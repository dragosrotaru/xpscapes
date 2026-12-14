import { CONSTANTS, OPS, PLACES, SIGNALS, table } from './ops'
import { isList, isText, LispError, show as write, splitArguments, type Arguments, type Ast } from './parse'

/**
 * Turns the picture form of the show into WGSL, the language of the graphics card.
 * Each layer becomes one function from a position `p` to a colour with a cover (see [[../visual/lib.wgsl]]).
 * A number can use the music (`kick`, `bar`), the position (`x`, `y`, `r`, `a`) and the other entries of the
 * show. The value of an entry goes to the card in a slot, so a change of that value needs no new compile.
 */

export type Picture = {
  /** The layer functions and `root`. It goes between the library and the last step. */
  wgsl: string
  /** The entries that the picture reads, by slot. */
  slots: readonly string[]
  /** The image entries that the picture draws, by texture. A model has its key here in place of a name. */
  images: readonly string[]
  /** The 3D models that the picture draws. */
  models: readonly ModelUse[]
  /** The videos that the picture plays. */
  videos: readonly VideoUse[]
}

/** One `(video name ...)` in the picture. The browser copies each frame of the video into the texture `index`. */
export type VideoUse = {
  key: string
  index: number
  name: string
  /** A number form that the browser evaluates on each frame: 1 is the speed of the file. */
  speed: Ast
}

/** One `(model name ...)` in the picture. The browser draws it into the texture `index` on each frame. */
export type ModelUse = {
  /** The model entry and its number forms as one text. Two uses with the same key share one texture. */
  key: string
  index: number
  name: string
  /** Number forms that the browser evaluates on each frame: the turn around the up axis, the tilt, the light. */
  turn: Ast
  tilt: Ast
  light: Ast
}

/** What the compiler must know about the show. */
export type Show = {
  /** The form of an entry, by its name. */
  lookup: Lookup
  /** Is this the name of an image entry? */
  isImage: (name: string) => boolean
  /** Is this the name of a 3D model entry? */
  isModel: (name: string) => boolean
  /** Is this the name of a video entry? */
  isVideo: (name: string) => boolean
  /** Is this a number that the browser knows by its name and that is not an entry, as the part of a song? */
  isWord: (name: string) => boolean
}

export type Lookup = (name: string) => Ast | undefined

/** `k: array<vec4f, 8>` in the library. */
export const MAX_SLOTS = 32
/** `tex0` to `tex7` in the library. */
export const MAX_IMAGES = 8
const MAX_LAYERS = 300
const MAX_DEPTH = 24

function float(value: number): string {
  if (!Number.isFinite(value)) throw new LispError('A number is not finite.')
  const text = String(value)
  return /[.e]/.test(text) ? text : `${text}.0`
}

class Compiler {
  readonly functions: string[] = []
  /** The entries that are open now, to find an entry that names itself. */
  private readonly open: string[] = []

  private readonly lookup: Lookup
  readonly models: ModelUse[] = []
  readonly videos: VideoUse[] = []

  constructor(
    private readonly show: Show,
    private readonly slots: string[],
    private readonly images: string[],
  ) {
    this.lookup = show.lookup
  }

  /** The texture of an image entry. An image keeps its texture from one picture to the next. */
  texture(name: Ast | undefined, form: string): number {
    if (typeof name !== 'string' || !this.show.isImage(name)) {
      const shown = typeof name === 'string' ? `"${name}"` : 'The first argument'
      throw new LispError(
        `${shown} is not an image. "${form}" needs the name of an image file of the show, as assets/warrior.`,
      )
    }
    return this.place(name)
  }

  /** The texture place of an image name or of a model key. */
  private place(key: string): number {
    let index = this.images.indexOf(key)
    if (index < 0) {
      if (this.images.length >= MAX_IMAGES) {
        throw new LispError(`The picture draws more than ${MAX_IMAGES} images and models.`)
      }
      index = this.images.push(key) - 1
    }
    return index
  }

  /** The texture of one use of a video. The browser copies the frames into it. */
  video(name: Ast | undefined, form: string, speed: Ast): number {
    if (typeof name !== 'string' || !this.show.isVideo(name)) {
      const shown = typeof name === 'string' ? `"${name}"` : 'The first argument'
      throw new LispError(`${shown} is not a video. "${form}" needs the name of a .mp4 or .webm file of the show.`)
    }
    if (!this.isNumber(speed) || this.usesPlace(speed)) {
      throw new LispError(`":speed" of "${form}" must be a number that does not use the position.`)
    }
    const key = `video ${name} ${write(speed)}`
    const index = this.place(key)
    if (!this.videos.some((use) => use.key === key)) this.videos.push({ key, index, name, speed })
    return index
  }

  /** The texture of one use of a 3D model. The browser draws the model into it. */
  model(name: Ast | undefined, form: string, forms: { turn: Ast; tilt: Ast; light: Ast }): number {
    if (typeof name !== 'string' || !this.show.isModel(name)) {
      const shown = typeof name === 'string' ? `"${name}"` : 'The first argument'
      throw new LispError(
        `${shown} is not a 3D model. "${form}" needs the name of a .glb, .obj or .stl file of the show.`,
      )
    }
    for (const [word, value] of Object.entries(forms)) {
      if (!this.isNumber(value) || this.usesPlace(value)) {
        throw new LispError(`":${word}" of "${form}" must be a number that does not use the position.`)
      }
    }
    const key = `model ${name} ${write(forms.turn)} ${write(forms.tilt)} ${write(forms.light)}`
    const index = this.place(key)
    if (!this.models.some((use) => use.key === key)) this.models.push({ key, index, name, ...forms })
    return index
  }

  private emit(body: string): string {
    if (this.functions.length >= MAX_LAYERS) throw new LispError('The picture has too many layers.')
    const name = `layer${this.functions.length}`
    this.functions.push(`fn ${name}(p: vec2f) -> vec4f {\n  ${body}\n}`)
    return name
  }

  /** Is this form a number, and not a layer? An entry is a number when its form is one. */
  private isNumber(ast: Ast, depth = 0): boolean {
    if (typeof ast === 'number') return true
    if (isText(ast) || depth > MAX_DEPTH) return false
    if (typeof ast === 'string') {
      if (ast in SIGNALS || ast in PLACES || ast in CONSTANTS) return true
      const other = this.lookup(ast)
      return other === undefined ? this.show.isWord(ast) : this.isNumber(other, depth + 1)
    }
    // A sample player is a number too: 1 when its sound starts, then it falls.
    return typeof ast[0] === 'string' && (ast[0] in OPS || ast[0] === 'sample')
  }

  /** WGSL for a number, in a function that has the position `p`. */
  number(ast: Ast): string {
    if (typeof ast === 'number') return float(ast)
    if (isText(ast)) throw new LispError(`The text "${ast.text}" is not a number.`)
    if (typeof ast === 'string') {
      const word = SIGNALS[ast] ?? PLACES[ast]
      if (word) return word
      const constant = CONSTANTS[ast]
      if (constant !== undefined) return float(constant)
      return this.slot(ast)
    }
    const [head, ...rest] = ast
    const op = typeof head === 'string' ? OPS[head] : undefined
    if (!op) throw new LispError(`"${typeof head === 'string' ? head : '(...)'}" is not a number function.`)
    if (rest.length < op.min || rest.length > op.max)
      throw new LispError(`"${head}" has the wrong number of arguments.`)
    return op.wgsl(...rest.map((item) => this.number(item)))
  }

  /** The value of another entry. The browser sends it on each frame, so it can follow the music. */
  private slot(name: string): string {
    const other = this.lookup(name)
    if (other === undefined && !this.show.isWord(name)) throw new LispError(`"${name}" is not a known word.`)
    if (other !== undefined && (!this.isNumber(other) || this.usesPlace(other))) {
      throw new LispError(`"${name}" is a layer or uses the position. It cannot be a number here.`)
    }
    let index = this.slots.indexOf(name)
    if (index < 0) {
      if (this.slots.length >= MAX_SLOTS) throw new LispError(`The picture reads more than ${MAX_SLOTS} entries.`)
      index = this.slots.push(name) - 1
    }
    return `u.k[${Math.floor(index / 4)}].${'xyzw'[index % 4]}`
  }

  private usesPlace(ast: Ast, depth = 0): boolean {
    if (depth > MAX_DEPTH) return false
    // The `x` in the row of a sample player is a step, not the position.
    if (isList(ast) && ast[0] === 'sample') return false
    if (typeof ast === 'string') {
      if (ast in PLACES) return true
      const other = ast in SIGNALS || ast in CONSTANTS ? undefined : this.lookup(ast)
      return other !== undefined && this.usesPlace(other, depth + 1)
    }
    return isList(ast) && ast.some((item) => this.usesPlace(item, depth + 1))
  }

  /** The name of the function for a layer. */
  layer(ast: Ast): string {
    if (typeof ast === 'string' && !(ast in SIGNALS) && !(ast in PLACES) && !(ast in CONSTANTS)) {
      const other = this.lookup(ast)
      // The bare name of an image or of a model is that image or that model.
      if (other === undefined && this.show.isImage(ast)) return this.layer(['image', ast])
      if (other === undefined && this.show.isModel(ast)) return this.layer(['model', ast])
      if (other === undefined && this.show.isVideo(ast)) return this.layer(['video', ast])
      if (other === undefined) throw new LispError(`"${ast}" is not a known word.`)
      if (!this.isNumber(other)) {
        if (this.open.includes(ast) || this.open.length > MAX_DEPTH) {
          throw new LispError(`"${ast}" names itself.`)
        }
        this.open.push(ast)
        const name = this.layer(other)
        this.open.pop()
        return name
      }
    }
    // A number where a layer must be: a shade of the palette.
    if (this.isNumber(ast)) return this.emit(`return vec4f(pal(${this.number(ast)}), 1.0);`)
    if (!isList(ast) || typeof ast[0] !== 'string')
      throw new LispError('A layer must be a list that starts with a name.')
    const form = LAYERS[ast[0]]
    if (!form) throw new LispError(`"${ast[0]}" is not a layer. The layers are: ${Object.keys(LAYERS).join(', ')}.`)
    return this.emit(form(this, splitArguments(ast.slice(1)), ast[0]))
  }
}

type LayerForm = (c: Compiler, args: Arguments, name: string) => string

function count(args: Arguments, name: string, min: number, max = min): void {
  if (args.plain.length < min || args.plain.length > max) {
    const want = min === max ? `${min}` : `${min} to ${max}`
    throw new LispError(`"${name}" takes ${want} plain arguments, and it has ${args.plain.length}.`)
  }
}

function options(c: Compiler, args: Arguments, form: string, defaults: Record<string, Ast>): Record<string, string> {
  for (const key of args.named.keys()) {
    if (!(key in defaults)) {
      throw new LispError(
        `"${form}" has no ":${key}". It has: ${Object.keys(defaults)
          .map((k) => `:${k}`)
          .join(' ')}.`,
      )
    }
  }
  return Object.fromEntries(
    Object.entries(defaults).map(([key, value]) => [key, c.number(args.named.get(key) ?? value)]),
  )
}

/** A scene: it covers the whole screen. */
function scene(call: string, defaults: Record<string, Ast>): LayerForm {
  return (c, args, name) => {
    count(args, name, 0)
    const n = options(c, args, name, defaults)
    return `return vec4f(${call}(p, ${Object.keys(defaults)
      .map((key) => n[key])
      .join(', ')}), 1.0);`
  }
}

/** A change of position: `(name amount layer)` reads the layer at another place. */
function place(position: (amount: string) => string): LayerForm {
  return (c, args, name) => {
    count(args, name, 2)
    return `return ${c.layer(args.plain[1]!)}(${position(c.number(args.plain[0]!))});`
  }
}

const LAYERS: Record<string, LayerForm> = table({
  /** `(stack bottom ... top)` */
  stack: (c, args, name) => {
    count(args, name, 1, 99)
    const [first, ...rest] = args.plain.map((item) => c.layer(item))
    const lines = rest.map((layer) => `sum = over(sum, ${layer}(p));`)
    return [`var sum = ${first}(p);`, ...lines, 'return sum;'].join('\n  ')
  },
  mosaic: scene('mosaic', { tiles: 34, spin: ['*', 0.2, 'time'] }),
  caldarium: scene('caldarium', { heat: 1 }),
  garden: scene('garden', { fold: 0.92, turn: 0.35 }),
  oculus: scene('oculus', { panels: 28, eye: 0.2 }),
  /** `(columns amount :width 0.1 :glow 1)` */
  columns: (c, args, name) => {
    count(args, name, 0, 1)
    const n = options(c, args, name, { width: 0.1, glow: 1 })
    return `return columnsLayer(p, ${c.number(args.plain[0] ?? 0.7)}, ${n.width}, ${n.glow});`
  },
  mist: (c, args, name) => {
    count(args, name, 0, 1)
    return `return mistLayer(p, ${c.number(args.plain[0] ?? 0.5)});`
  },
  steam: (c, args, name) => {
    count(args, name, 0, 1)
    return `return steamLayer(p, ${c.number(args.plain[0] ?? 0.5)});`
  },
  /** `(shade value)` or `(shade value cover)`: a colour of the palette, 0 is the shadow and 1 is the highlight. */
  shade: (c, args, name) => {
    count(args, name, 1, 2)
    const cover = `clamp(${c.number(args.plain[1] ?? 1)}, 0.0, 1.0)`
    return `let cover = ${cover};\n  return vec4f(pal(${c.number(args.plain[0]!)}) * cover, cover);`
  },
  /** `(rgb red green blue)` or with a cover as the 4th number. */
  rgb: (c, args, name) => {
    count(args, name, 3, 4)
    const [red, green, blue] = args.plain.slice(0, 3).map((item) => c.number(item))
    const cover = `clamp(${c.number(args.plain[3] ?? 1)}, 0.0, 1.0)`
    return `let cover = ${cover};\n  return vec4f(vec3f(${red}, ${green}, ${blue}) * cover, cover);`
  },
  /** `(light value)`: adds the highlight colour, and covers nothing. */
  light: (c, args, name) => {
    count(args, name, 1)
    return `return vec4f(u.col3.rgb * max(${c.number(args.plain[0]!)}, 0.0), 0.0);`
  },
  /** `(add layer)`: the layer adds its light to the layers below it, and covers nothing. */
  add: (c, args, name) => {
    count(args, name, 1)
    return `return vec4f(${c.layer(args.plain[0]!)}(p).rgb, 0.0);`
  },
  /** `(fade amount layer)`: 0 is gone, 1 is whole. The amount can use the position, so it is also a mask. */
  fade: (c, args, name) => {
    count(args, name, 2)
    return `return ${c.layer(args.plain[1]!)}(p) * clamp(${c.number(args.plain[0]!)}, 0.0, 1.0);`
  },
  /** `(bright amount layer)` */
  bright: (c, args, name) => {
    count(args, name, 2)
    return `let below = ${c.layer(args.plain[1]!)}(p);\n  return vec4f(below.rgb * max(${c.number(args.plain[0]!)}, 0.0), below.a);`
  },
  /** `(blend amount a b)`: 0 is layer a, 1 is layer b. */
  blend: (c, args, name) => {
    count(args, name, 3)
    const [a, b] = [c.layer(args.plain[1]!), c.layer(args.plain[2]!)]
    return `return mix(${a}(p), ${b}(p), clamp(${c.number(args.plain[0]!)}, 0.0, 1.0));`
  },
  /**
   * `(image name :frame 0 :repeat 0 :tint 0 :ink 0)`: an image file of the show, 1 high, with its centre at (0, 0).
   * `:frame` picks the frame of a GIF. `:repeat 1` fills the screen with copies. `:tint 1` gives it the colours of
   * the palette. `:ink 1` is for a drawing in dark ink on light paper: the paper becomes clear.
   */
  image: (c, args, name) => {
    count(args, name, 1)
    const index = c.texture(args.plain[0], name)
    const n = options(c, args, name, { frame: 0, repeat: 0, tint: 0, ink: 0 })
    return `return imageLayer(p, tex${index}, u.img[${index}], ${n.frame}, ${n.repeat}, ${n.tint}, ${n.ink});`
  },
  /**
   * `(model name :turn 0 :tilt 0 :light 0.6 :tint 0)`: a 3D model file of the show, 1 high, with its centre at
   * (0, 0). `:turn` turns it around its up axis and `:tilt` tips it toward us, in radians. `:light` is the side
   * that the light comes from. These three cannot use the position. `:tint 1` gives it the colours of the palette.
   */
  model: (c, args, name) => {
    count(args, name, 1)
    for (const key of args.named.keys()) {
      if (!['turn', 'tilt', 'light', 'tint'].includes(key)) {
        throw new LispError(`"${name}" has no ":${key}". It has: :turn :tilt :light :tint.`)
      }
    }
    const index = c.model(args.plain[0], name, {
      turn: args.named.get('turn') ?? 0,
      tilt: args.named.get('tilt') ?? 0,
      light: args.named.get('light') ?? 0.6,
    })
    const tint = c.number(args.named.get('tint') ?? 0)
    return `return imageLayer(p, tex${index}, u.img[${index}], 0.0, 0.0, ${tint}, 0.0);`
  },
  /**
   * `(video name :speed 1 :tint 0 :repeat 0)`: a video file of the show, 1 high, with its centre at (0, 0).
   * It plays in a loop with no sound. `:speed` cannot use the position.
   */
  video: (c, args, name) => {
    count(args, name, 1)
    const speed = args.named.get('speed') ?? 1
    args.named.delete('speed')
    const index = c.video(args.plain[0], name, speed)
    const n = options(c, args, name, { tint: 0, repeat: 0 })
    return `return imageLayer(p, tex${index}, u.img[${index}], 0.0, ${n.repeat}, ${n.tint}, 0.0);`
  },
  /**
   * `(field ...)`: a 3D world of grass hills under a sky, seen from a camera that you move.
   * `:along` and `:forward` are the place of the camera on the ground. `:eye` is its height over the grass.
   * `:turn`, `:tilt` and `:roll` point it, in radians. `:dusk` goes from day (0) to sunset (1).
   * `:herd name` puts horses from an image file in the world, `:count` of them (10 at most). They run with the
   * camera, and `:gallop` picks the frame: 1 is one full gallop.
   */
  field: (c, args, name) => {
    count(args, name, 0)
    const herd = args.named.get('herd')
    args.named.delete('herd')
    const n = options(c, args, name, {
      along: 0,
      forward: ['*', 3, 'time'],
      eye: 1.7,
      turn: 0,
      tilt: 0,
      roll: 0,
      dusk: 0,
      count: 6,
      gallop: ['+', 'beat', ['*', 2, 'real', ['-', 1, 'playing']]],
    })
    const index = herd === undefined ? -1 : c.texture(herd, name)
    const horses = index < 0 ? 'tex0, vec4f(1.0), 0.0' : `tex${index}, u.img[${index}], ${n.count}`
    const look = `vec3f(${n.turn}, ${n.tilt}, ${n.roll})`
    return `return fieldLayer(p, vec2f(${n.along}, ${n.forward}), ${n.eye}, ${look}, ${n.dusk}, ${horses}, ${n.gallop});`
  },
  /**
   * `(ocean ...)`: a 3D beach. The sea is on the far side of the line of the shore, the sand on the near side.
   * `:along` is the place of the camera along the shore, `:out` how far it is out to sea (below 0 is on the
   * sand), `:eye` its height. `:turn`, `:tilt`, `:roll` and `:dusk` are as for `field`. `:swell` is the height
   * of the waves: 1 is a calm day.
   */
  ocean: (c, args, name) => {
    count(args, name, 0)
    const n = options(c, args, name, {
      along: ['*', 1.5, 'time'],
      out: -1.5,
      eye: 1.5,
      turn: 0.5,
      tilt: 0,
      roll: 0,
      dusk: 0,
      swell: 1,
    })
    const look = `vec3f(${n.turn}, ${n.tilt}, ${n.roll})`
    return `return oceanLayer(p, vec3f(${n.along}, ${n.eye}, ${n.out}), ${look}, ${n.dusk}, ${n.swell});`
  },
  /**
   * `(land ...)`: a 3D land that the numbers make, with no file. `:seed` picks the land: each whole number is
   * a new one. `:peaks` is the height of the mountains (0 is a plain), `:rough` goes from soft hills (0) to
   * sharp ridges (1), `:water` is the level of the lakes and the sea (0 is none), `:snow` the height of the
   * snow line (1 is none), `:green` goes from desert (0) to grass and woods (1). The camera is as for `field`:
   * `:eye` is its height over the land.
   */
  land: (c, args, name) => {
    count(args, name, 0)
    const n = options(c, args, name, {
      seed: 1,
      along: 0,
      forward: ['*', 8, 'time'],
      eye: 6,
      turn: 0,
      tilt: 0,
      roll: 0,
      dusk: 0,
      peaks: 1,
      rough: 0.5,
      water: 0.3,
      snow: 0.6,
      green: 0.7,
    })
    const look = `vec3f(${n.turn}, ${n.tilt}, ${n.roll})`
    const shape = `vec4f(${n.seed}, ${n.peaks}, ${n.rough}, ${n.water})`
    return `return landLayer(p, vec2f(${n.along}, ${n.forward}), ${n.eye}, ${look}, ${n.dusk}, ${shape}, vec2f(${n.snow}, ${n.green}));`
  },
  /**
   * `(mandel ...)`: the Mandelbrot set, in the colours of the palette. `:x` and `:y` are the place that the
   * centre of the screen shows. Each +1 of `:zoom` makes the picture two times as large. `:shift` moves the
   * colours along the palette.
   */
  mandel: (c, args, name) => {
    count(args, name, 0)
    const n = options(c, args, name, { x: -0.7436439, y: 0.1318259, zoom: 0, turn: 0, shift: 0 })
    return `return fractalLayer(p, vec2f(${n.x}, ${n.y}), ${n.zoom}, ${n.turn}, vec2f(0.0), 0.0, ${n.shift});`
  },
  /**
   * `(julia ...)`: a Julia set. `:cx` and `:cy` are the number that gives the set its form: a slow change
   * makes the form flow. The other options are as for `mandel`.
   */
  julia: (c, args, name) => {
    count(args, name, 0)
    const n = options(c, args, name, { cx: -0.8, cy: 0.156, x: 0, y: 0, zoom: 0, turn: 0, shift: 0 })
    return `return fractalLayer(p, vec2f(${n.x}, ${n.y}), ${n.zoom}, ${n.turn}, vec2f(${n.cx}, ${n.cy}), 1.0, ${n.shift});`
  },
  /**
   * `(bulb ...)`: a Mandelbulb, the 3D form of the Mandelbrot set. `:power` gives its form (8 is the usual
   * one, and a slow change makes it grow arms). The camera is `:far` away and goes around it with `:turn` and
   * `:tilt`. The space around it is clear, so it can stand over another layer.
   */
  bulb: (c, args, name) => {
    count(args, name, 0)
    const n = options(c, args, name, { power: 8, turn: ['*', 0.3, 'time'], tilt: 0.3, far: 2.6, shift: 0 })
    return `return bulbLayer(p, ${n.power}, vec2f(${n.turn}, ${n.tilt}), ${n.far}, ${n.shift});`
  },
  /**
   * `(sponge ...)`: a flight through a Menger sponge with no end. `:forward` is the place of the camera along
   * the hole that it flies in. `:turn`, `:tilt` and `:roll` point it. `:twist` turns the hole around the line of
   * flight, more with each unit of distance.
   */
  sponge: (c, args, name) => {
    count(args, name, 0)
    const n = options(c, args, name, { forward: ['*', 0.5, 'time'], turn: 0, tilt: 0, roll: 0, twist: 0, shift: 0 })
    return `return spongeLayer(p, ${n.forward}, vec3f(${n.turn}, ${n.tilt}, ${n.roll}), ${n.twist}, ${n.shift});`
  },
  /** `(tint amount layer)`: gives the layer the colours of the palette. 0 keeps its own colours. */
  tint: (c, args, name) => {
    count(args, name, 2)
    const amount = `clamp(${c.number(args.plain[0]!)}, 0.0, 1.0)`
    return [
      `let below = ${c.layer(args.plain[1]!)}(p);`,
      'let light = dot(below.rgb, vec3f(0.2126, 0.7152, 0.0722)) / max(below.a, 0.001);',
      `return vec4f(mix(below.rgb, pal(light) * below.a, ${amount}), below.a);`,
    ].join('\n  ')
  },
  /** `(hue amount layer)`: turns each colour around the colour wheel. 1 is one full turn. */
  hue: (c, args, name) => {
    count(args, name, 2)
    return `let below = ${c.layer(args.plain[1]!)}(p);\n  return vec4f(hueTurn(below.rgb, ${c.number(args.plain[0]!)}), below.a);`
  },
  zoom: place((amount) => `p / max(${amount}, 0.001)`),
  rotate: place((amount) => `rot(${amount}) * p`),
  kaleid: place((amount) => `kaleid(p, ${amount})`),
  swirl: place((amount) => `swirl(p, ${amount})`),
  warp: place((amount) => `warpBy(p, ${amount})`),
  tile: place((amount) => `tileBy(p, ${amount})`),
  pixel: place((amount) => `pixelBy(p, max(${amount}, 1.0))`),
  /** `(move dx dy layer)` */
  move: (c, args, name) => {
    count(args, name, 3)
    return `return ${c.layer(args.plain[2]!)}(p - vec2f(${c.number(args.plain[0]!)}, ${c.number(args.plain[1]!)}));`
  },
  /** `(mirror layer)`: the right half is the left half in a mirror. */
  mirror: (c, args, name) => {
    count(args, name, 1)
    return `return ${c.layer(args.plain[0]!)}(vec2f(abs(p.x), p.y));`
  },
})

export const LAYER_NAMES: readonly string[] = Object.keys(LAYERS)

/**
 * Compiles the picture. `slots` and `images` hold what earlier pictures used: an entry keeps its slot and an
 * image keeps its texture, so the old picture and the new one can show at the same time in a fade.
 * This function adds to the two lists.
 */
export function compilePicture(root: Ast, show: Show, slots: string[], images: string[]): Picture {
  const compiler = new Compiler(show, slots, images)
  const top = compiler.layer(root)
  const wgsl = [...compiler.functions, `fn root(p: vec2f) -> vec3f {\n  return ${top}(p).rgb;\n}`].join('\n\n')
  return { wgsl, slots, images, models: compiler.models, videos: compiler.videos }
}
