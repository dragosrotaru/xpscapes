import { expandWord, wordOf } from './words.ts'
import { expandMacros } from './macros.ts'
import { LAYERS } from '@xpscapes/plugins'
import type { FallbackPolicy } from '../../scape/_domain/capability-abi.ts'
import { CONSTANTS, GLSL_PLACES, OPS, PLACES, SIGNALS } from './ops.ts'
import { isList, isText, LispError, print, show as write, splitArguments, type Ast } from './parse.ts'

/**
 * Turns the picture form of the Scape into WGSL (WebGPU) or GLSL ES 3.00 (WebGL 2), the languages of the graphics card.
 * Each layer becomes one function from a position `p` to a colour with a cover (see [[../../../../../plugins/visuals/lib.wgsl]]
 * and [[../../../../../plugins/visuals/lib.glsl]]).
 * A number can use the music (`kick`, `bar`), the position (`x`, `y`, `r`, `a`) and the other entries of the
 * Scape. The value of an entry goes to the card in a slot, so a change of that value needs no new compile.
 */

export type ShaderTarget = 'wgsl' | 'glsl'

export type Picture = {
  /** The layer functions and `root`. It goes between the library and the last step. */
  wgsl: string
  /** The entries that the picture reads, by slot. */
  slots: readonly string[]
  /** The image entries that the picture draws, by texture. A model, video, or text layer has its key here in place of a name. */
  images: readonly string[]
  /** The 3D models that the picture draws. */
  models: readonly ModelUse[]
  /** The videos that the picture plays. */
  videos: readonly VideoUse[]
  /** The dynamic text layers that the picture renders. */
  texts: readonly TextUse[]
  /** The names that the picture uses and that the Scape does not have. Only a compile with `missing: 'empty'` fills it. */
  missing: readonly string[]
  /** Optional `:used` capabilities that were unavailable and degraded to their fallback policy. */
  degraded: readonly string[]
}

export type GlslPicture = Omit<Picture, 'wgsl'> & {
  /** The GLSL ES 3.00 layer functions and `root`. It goes between `lib.glsl` and `post.glsl`. */
  glsl: string
}

export type FallbackLookup =
  | ReadonlyMap<string, FallbackPolicy>
  | { readonly fallbackOf: (id: string) => FallbackPolicy | undefined }

export type CompileOptions = {
  /**
   * What to do with a layer that names a file or an entry that is not in the Scape. `'fault'` stops the compile:
   * a person who edits must see the wrong name. `'empty'` draws nothing in the place of that layer and shows the
   * other layers: a window that opens with no old picture, or a reader with one file that is not here yet.
   */
  missing?: 'fault' | 'empty'
  /** Optional `:used` capabilities unavailable on this host; matching layers degrade cleanly instead of throwing. */
  optionalUnsupported?: ReadonlySet<string>
  /** Optional fallback policies keyed by capability ID (accepts a Map or `CapabilityRegistry`). */
  fallbacks?: FallbackLookup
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

/** One `(text "..." ...)` in the picture. The browser draws it onto a 2D canvas and uploads to texture `index` when changed. */
export type TextUse = {
  /** The text literal and its CPU-side number forms as one key. Identical uses share one texture. */
  key: string
  index: number
  content: string
  /** Optional dynamic number form evaluated on each frame. */
  value?: Ast
  digits: Ast
  size: Ast
  align: Ast
  weight: Ast
  mono: Ast
  box: Ast
}

/** What the compiler must know about the Scape. */
export type Scape = {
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
/** `tex0` to `tex11` in the library. */
export const MAX_IMAGES = 12
/** Maximum characters accepted by `(text "...")` so huge strings cannot stall Canvas2D rasterization. */
export const MAX_TEXT_LENGTH = 256
const MAX_LAYERS = 300
const MAX_DEPTH = 24
/**
 * The most steps for one picture. A step is one form that the compiler looks at. A picture of a Scape needs
 * a few thousand: more is a fault, or a file that someone made to stop the player.
 */
export const MAX_COMPILE_STEPS = 200_000

/** A layer names a media file or an entry that the Scape does not have. */
class Missing extends LispError {
  // A plain field: Node runs the tools with type stripping, which cannot read a parameter property.
  readonly what: string
  constructor(message: string, what: string) {
    super(message)
    this.what = what
  }
}

function float(value: number): string {
  if (!Number.isFinite(value)) throw new LispError('A number is not finite.')
  const text = String(value)
  return /[.e]/.test(text) ? text : `${text}.0`
}

const WGSL_ONLY_TOKEN = /\b(?:let|var|vec[234][fiu]|mat2x2f|f32|i32|u32|atan2|select)\b/

const WGSL_TYPE_TO_GLSL: Record<string, string> = {
  f32: 'float',
  i32: 'int',
  u32: 'uint',
  bool: 'bool',
  vec2f: 'vec2',
  vec3f: 'vec3',
  vec4f: 'vec4',
  vec2i: 'ivec2',
  vec3i: 'ivec3',
  vec4i: 'ivec4',
  vec2u: 'uvec2',
  vec3u: 'uvec3',
  vec4u: 'uvec4',
  mat2x2f: 'mat2',
  vec2: 'vec2',
  vec3: 'vec3',
  vec4: 'vec4',
  ivec2: 'ivec2',
  ivec3: 'ivec3',
  ivec4: 'ivec4',
  mat2: 'mat2',
}

function inferGlslType(rawExpr: string): string {
  const expr = rawExpr.trim()
  if (
    /^(?:dot|length|distance|sin|cos|tan|asin|acos|atan|pow|exp|exp2|log|log2|sqrt|inversesqrt|abs|sign|floor|trunc|ceil|fract|mod|pmod|wgslMod|min|max|clamp|step|smoothstep|smoothstepSafe|hash21|vnoise|fbm|caustic|steamField|mistField|mosaicDesign|hill|seaHeight|landHeight|remapVal|easeIn|easeOut|quantVal|sdCircle|sdBox|sdRing|sdSeg|sminVal|sdfStroke|sdfFill)\s*\(/.test(
      expr,
    )
  ) {
    return 'float'
  }
  if (/^(?:vec4|layer\d+|over|column|[a-z]+Layer|textureLod|texture)\s*\(/.test(expr)) return 'vec4'
  if (
    /^(?:vec3|pal|loopPal|mosaic|hall|caldarium|garden|oculus|hueTurn|rayDirection|sunDirection|airColor|worldSky|slopeNoise)\s*\(/.test(
      expr,
    )
  ) {
    return 'vec3'
  }
  if (/^(?:vec2|hash22|kaleid|swirl|warpBy|tileBy|pixelBy|bulbDistance|spongeDistance)\s*\(/.test(expr)) return 'vec2'
  if (/^[A-Za-z_][A-Za-z0-9_.]*\.(?:rgba|xyzw)\b/.test(expr)) return 'vec4'
  if (/^[A-Za-z_][A-Za-z0-9_.]*\.(?:rgb|xyz)\b/.test(expr)) return 'vec3'
  if (/^[A-Za-z_][A-Za-z0-9_.]*\.(?:xy|xz|yz)\b/.test(expr)) return 'vec2'
  if (/^(?:int\s*\(|-?\d+$)/.test(expr)) return 'int'
  if (/^uint\s*\(/.test(expr)) return 'uint'
  if (/^(?:true|false|bool\s*\()/.test(expr)) return 'bool'
  return 'float'
}

/** Splits a balanced `select(f, t, cond)` call into GLSL `((cond) ? (t) : (f))`. */
function rewriteSelectCalls(source: string): string {
  let out = source
  while (true) {
    const match = /\bselect\s*\(/.exec(out)
    if (!match) return out
    const start = match.index
    const open = start + match[0].length - 1
    let depth = 1
    let partStart = open + 1
    const parts: string[] = []
    let end = -1
    for (let i = open + 1; i < out.length; i++) {
      const ch = out[i]
      if (ch === '(') depth++
      else if (ch === ')') {
        depth--
        if (depth === 0) {
          parts.push(out.slice(partStart, i).trim())
          end = i
          break
        }
      } else if (ch === ',' && depth === 1) {
        parts.push(out.slice(partStart, i).trim())
        partStart = i + 1
      }
    }
    if (end < 0 || parts.length !== 3) return out
    const replacement = `((${parts[2]}) ? (${parts[1]}) : (${parts[0]}))`
    out = out.slice(0, start) + replacement + out.slice(end + 1)
  }
}

/**
 * Translates WGSL-only layer plugin bodies (for external plugins such as `rings` that do not branch on `c.target`)
 * into valid GLSL ES 3.00. Built-in target-aware layers pass through untouched.
 */
function wgslBodyToGlsl(body: string): string {
  if (!WGSL_ONLY_TOKEN.test(body)) return body
  let out = rewriteSelectCalls(body)
  out = out
    .replace(/\bvec2f\b/g, 'vec2')
    .replace(/\bvec3f\b/g, 'vec3')
    .replace(/\bvec4f\b/g, 'vec4')
    .replace(/\bvec2i\b/g, 'ivec2')
    .replace(/\bvec3i\b/g, 'ivec3')
    .replace(/\bvec4i\b/g, 'ivec4')
    .replace(/\bvec2u\b/g, 'uvec2')
    .replace(/\bvec3u\b/g, 'uvec3')
    .replace(/\bvec4u\b/g, 'uvec4')
    .replace(/\bmat2x2f\b/g, 'mat2')
    .replace(/\bf32\s*\(/g, 'float(')
    .replace(/\bi32\s*\(/g, 'int(')
    .replace(/\bu32\s*\(/g, 'uint(')
    .replace(/\batan2\s*\(/g, 'atan(')
    .replace(
      /\b(?:let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([A-Za-z0-9_]+)\b/g,
      (_m, name: string, wgslType: string) => `${WGSL_TYPE_TO_GLSL[wgslType] ?? wgslType} ${name}`,
    )
    .replace(
      /\b(?:let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([^;]+);/g,
      (_m, name: string, expr: string) => `${inferGlslType(expr)} ${name} = ${expr};`,
    )
  return out
}

class Compiler {
  readonly functions: string[] = []
  /** The entries that are open now, to find an entry that names itself. */
  private readonly open: string[] = []

  private readonly rawLookup: Lookup
  private readonly expandedEntries = new Map<string, Ast | undefined>()
  private readonly lookup: Lookup
  readonly models: ModelUse[] = []
  readonly videos: VideoUse[] = []
  readonly texts: TextUse[] = []
  readonly target: ShaderTarget

  private readonly scape: Scape
  private readonly slots: string[]
  private readonly images: string[]
  private readonly tolerant: boolean
  private readonly optionalUnsupported?: ReadonlySet<string>
  private readonly fallbacks?: FallbackLookup
  readonly missing: string[] = []
  readonly degraded: string[] = []
  private steps = 0
  /** What `usesPlace` found for an entry, by its name: the least depth with the answer yes, the most with no. */
  private readonly places = new Map<string, { yes?: number; no?: number }>()
  constructor(
    scape: Scape,
    slots: string[],
    images: string[],
    options: CompileOptions = {},
    target: ShaderTarget = 'wgsl',
  ) {
    this.scape = scape
    this.slots = slots
    this.images = images
    this.rawLookup = scape.lookup
    this.lookup = (name: string) => {
      if (name.startsWith('macros/') || name.startsWith('words/') || name === 'song' || name === 'journey') {
        return this.rawLookup(name)
      }
      if (this.expandedEntries.has(name)) return this.expandedEntries.get(name)
      const raw = this.rawLookup(name)
      if (raw === undefined) {
        this.expandedEntries.set(name, undefined)
        return undefined
      }
      const expanded = expandMacros(raw, { lookup: this.rawLookup, entry: name, reduceLet: true }).ast
      this.expandedEntries.set(name, expanded)
      return expanded
    }
    this.tolerant = options.missing === 'empty'
    this.optionalUnsupported = options.optionalUnsupported
    this.fallbacks = options.fallbacks
    this.target = target
  }

  private step(): void {
    if (++this.steps > MAX_COMPILE_STEPS) throw new LispError('The picture is too large. Make it smaller.')
  }

  /** A layer that draws nothing, in the place of a thing that is not here. */
  private empty(what: string): string {
    if (!this.missing.includes(what)) this.missing.push(what)
    return this.emit(this.target === 'glsl' ? 'return vec4(0.0);' : 'return vec4f(0.0);')
  }

  private unsupportedCapability(head: string): string | undefined {
    const unsupported = this.optionalUnsupported
    if (!unsupported || unsupported.size === 0) return undefined
    const v1 = `layer/${head}@1`
    if (unsupported.has(v1)) return v1
    const layerPrefix = `layer/${head}@`
    for (const cap of unsupported) {
      if (cap.startsWith(layerPrefix)) return cap
    }
    if (head === 'image' || head === 'model' || head === 'video') {
      const mediaV1 = `media/${head}@1`
      if (unsupported.has(mediaV1)) return mediaV1
      const mediaPrefix = `media/${head}@`
      for (const cap of unsupported) {
        if (cap.startsWith(mediaPrefix)) return cap
      }
    }
    return undefined
  }

  private fallbackFor(capability: string, head: string): FallbackPolicy | undefined {
    if (this.fallbacks) {
      const policy =
        'fallbackOf' in this.fallbacks ? this.fallbacks.fallbackOf(capability) : this.fallbacks.get(capability)
      if (policy) return policy
    }
    return LAYERS[head]?.fallback
  }

  private degradeLayer(capability: string, head: string, rawArgs: readonly Ast[]): string {
    if (!this.degraded.includes(capability)) this.degraded.push(capability)
    const policy = this.fallbackFor(capability, head)
    if (policy?.mode === 'passthrough-child') {
      const args = splitArguments(rawArgs)
      const child = args.plain[policy.childIndex]
      if (child !== undefined) return this.layer(child)
    }
    return this.emit(this.target === 'glsl' ? 'return vec4(0.0);' : 'return vec4f(0.0);')
  }

  /** The texture of an image entry. An image keeps its texture from one picture to the next. */
  texture(name: Ast | undefined, form: string): number {
    if (typeof name !== 'string' || !this.scape.isImage(name)) {
      const shown = typeof name === 'string' ? `"${name}"` : 'The first argument'
      const message = `${shown} is not an image. "${form}" needs the name of an image file of the Scape, as assets/warrior.`
      throw typeof name === 'string' ? new Missing(message, name) : new LispError(message)
    }
    return this.place(name)
  }

  /** The texture place of an image name or of a model key. */
  private place(key: string): number {
    let index = this.images.indexOf(key)
    if (index < 0) {
      if (this.images.length >= MAX_IMAGES) {
        throw new LispError(`The picture draws more than ${MAX_IMAGES} images, models, videos, or text layers.`)
      }
      index = this.images.push(key) - 1
    }
    return index
  }

  /** The texture of one use of a video. The browser copies the frames into it. */
  video(name: Ast | undefined, form: string, speed: Ast): number {
    if (typeof name !== 'string' || !this.scape.isVideo(name)) {
      const shown = typeof name === 'string' ? `"${name}"` : 'The first argument'
      const message = `${shown} is not a video. "${form}" needs the name of a .mp4 or .webm file of the Scape.`
      throw typeof name === 'string' ? new Missing(message, name) : new LispError(message)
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
    if (typeof name !== 'string' || !this.scape.isModel(name)) {
      const shown = typeof name === 'string' ? `"${name}"` : 'The first argument'
      const message = `${shown} is not a 3D model. "${form}" needs the name of a .glb, .obj or .stl file of the Scape.`
      throw typeof name === 'string' ? new Missing(message, name) : new LispError(message)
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

  /** The texture of one use of dynamic text. The browser rasterizes it via Canvas2D when text or style changes. */
  text(
    content: Ast | undefined,
    form: string,
    forms: { value?: Ast; digits: Ast; size: Ast; align: Ast; weight: Ast; mono: Ast; box: Ast },
  ): number {
    if (content === undefined || !isText(content)) {
      throw new LispError(`The first argument of "${form}" must be a quoted text, as "FIRST LIGHT".`)
    }
    if (content.text.length > MAX_TEXT_LENGTH) {
      throw new LispError(`The text of "${form}" exceeds ${MAX_TEXT_LENGTH} characters.`)
    }
    const entries: [string, Ast][] = [
      ...(forms.value !== undefined ? ([['value', forms.value]] as [string, Ast][]) : []),
      ['digits', forms.digits],
      ['size', forms.size],
      ['align', forms.align],
      ['weight', forms.weight],
      ['mono', forms.mono],
      ['box', forms.box],
    ]
    for (const [word, expr] of entries) {
      if (!this.isNumber(expr) || this.usesPlace(expr)) {
        throw new LispError(`":${word}" of "${form}" must be a number that does not use the position.`)
      }
    }
    const key = [
      'text',
      print(content),
      forms.value === undefined ? 'none' : `val:${print(forms.value)}`,
      print(forms.digits),
      print(forms.size),
      print(forms.align),
      print(forms.weight),
      print(forms.mono),
      print(forms.box),
    ].join(' ')
    const index = this.place(key)
    if (!this.texts.some((use) => use.key === key)) {
      this.texts.push({
        key,
        index,
        content: content.text,
        ...(forms.value !== undefined ? { value: forms.value } : {}),
        digits: forms.digits,
        size: forms.size,
        align: forms.align,
        weight: forms.weight,
        mono: forms.mono,
        box: forms.box,
      })
    }
    return index
  }

  private emit(body: string): string {
    if (this.functions.length >= MAX_LAYERS) throw new LispError('The picture has too many layers.')
    const name = `layer${this.functions.length}`
    if (this.target === 'glsl') {
      this.functions.push(`vec4 ${name}(vec2 p) {\n  ${body}\n}`)
    } else {
      this.functions.push(`fn ${name}(p: vec2f) -> vec4f {\n  ${body}\n}`)
    }
    return name
  }

  /** Is this form a number, and not a layer? An entry is a number when its form is one. */
  private isNumber(ast: Ast, depth = 0): boolean {
    this.step()
    if (typeof ast === 'number') return true
    if (isText(ast) || depth > MAX_DEPTH) return false
    if (typeof ast === 'string') {
      if (ast in SIGNALS || ast in PLACES || ast in CONSTANTS) return true
      const other = this.lookup(ast)
      return other === undefined ? this.scape.isWord(ast) : this.isNumber(other, depth + 1)
    }
    // A sample player is a number too: 1 when its sound starts, then it falls.
    return (
      typeof ast[0] === 'string' &&
      (ast[0] in OPS || ast[0] === 'sample' || (!(ast[0] in LAYERS) && !!wordOf(ast[0], this.lookup)))
    )
  }

  /** Shader expression for a number, in a function that has the position `p`. */
  number(ast: Ast): string {
    this.step()
    if (typeof ast === 'number') return float(ast)
    if (isText(ast)) throw new LispError(`The text "${ast.text}" is not a number.`)
    if (typeof ast === 'string') {
      const places = this.target === 'glsl' ? GLSL_PLACES : PLACES
      const word = SIGNALS[ast] ?? places[ast]
      if (word) return word
      const constant = CONSTANTS[ast]
      if (constant !== undefined) return float(constant)
      return this.slot(ast)
    }
    const [head, ...rest] = ast
    const op = typeof head === 'string' ? OPS[head] : undefined
    if (!op) {
      const expanded = expandWord(ast, this.lookup)
      if (expanded !== undefined) return this.number(expanded)
    }
    if (!op) throw new LispError(`"${typeof head === 'string' ? head : '(...)'}" is not a number function.`)
    if (rest.length < op.min || rest.length > op.max)
      throw new LispError(`"${head}" has the wrong number of arguments.`)
    const args = rest.map((item) => this.number(item))
    return this.target === 'glsl' ? op.glsl(...args) : op.wgsl(...args)
  }

  /** The value of another entry. The browser sends it on each frame, so it can follow the music. */
  private slot(name: string): string {
    const other = this.lookup(name)
    if (other === undefined && !this.scape.isWord(name)) throw new LispError(`"${name}" is not a known word.`)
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
    this.step()
    if (depth > MAX_DEPTH) return false
    // The `x` in the row of a sample player is a step, not the position.
    if (isList(ast) && ast[0] === 'sample') return false
    if (isList(ast) && wordOf(ast[0], this.lookup)) return this.usesPlace(expandWord(ast, this.lookup)!, depth + 1)
    if (typeof ast === 'string') {
      if (ast in PLACES) return true
      const other = ast in SIGNALS || ast in CONSTANTS ? undefined : this.lookup(ast)
      if (other === undefined) return false
      // The answer for an entry depends only on the depth that is left, and more depth can only find more.
      // To keep it gives the old answers with no repeated work. Without it, twelve entries that each name
      // the next one eight times need 8^12 steps, and the browser stops.
      const known = this.places.get(ast)
      if (known?.yes !== undefined && depth <= known.yes) return true
      if (known?.no !== undefined && depth >= known.no) return false
      const result = this.usesPlace(other, depth + 1)
      const kept = known ?? {}
      if (result) kept.yes = Math.min(kept.yes ?? depth, depth)
      else kept.no = Math.max(kept.no ?? depth, depth)
      this.places.set(ast, kept)
      return result
    }
    return isList(ast) && ast.some((item) => this.usesPlace(item, depth + 1))
  }

  /** The name of the function for a layer. */
  layer(ast: Ast): string {
    this.step()
    if (typeof ast === 'string' && !(ast in SIGNALS) && !(ast in PLACES) && !(ast in CONSTANTS)) {
      const other = this.lookup(ast)
      // The bare name of an image or of a model is that image or that model.
      if (other === undefined && this.scape.isImage(ast)) return this.layer(['image', ast])
      if (other === undefined && this.scape.isModel(ast)) return this.layer(['model', ast])
      if (other === undefined && this.scape.isVideo(ast)) return this.layer(['video', ast])
      if (other === undefined) {
        if (this.tolerant) return this.empty(ast)
        throw new LispError(`"${ast}" is not a known word.`)
      }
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
    if (this.isNumber(ast)) {
      const vec = this.target === 'glsl' ? 'vec4' : 'vec4f'
      return this.emit(`return ${vec}(pal(${this.number(ast)}), 1.0);`)
    }
    if (!isList(ast) || typeof ast[0] !== 'string')
      throw new LispError('A layer must be a list that starts with a name.')
    const head = ast[0]
    const unsupportedCap = this.unsupportedCapability(head)
    if (unsupportedCap !== undefined) return this.degradeLayer(unsupportedCap, head, ast.slice(1))
    const form = LAYERS[head]
    if (!form) throw new LispError(`"${head}" is not a layer. The layers are: ${Object.keys(LAYERS).join(', ')}.`)
    let body: string
    try {
      body = form.compile(this, splitArguments(ast.slice(1)), head)
    } catch (error) {
      if (this.tolerant && error instanceof Missing) return this.empty(error.what)
      throw error
    }
    return this.emit(this.target === 'glsl' ? wgslBodyToGlsl(body) : body)
  }
}

export type LayerCompiler = Pick<Compiler, 'target' | 'number' | 'layer' | 'texture' | 'model' | 'video' | 'text'>

export const LAYER_NAMES: readonly string[] = Object.keys(LAYERS)

/**
 * Compiles the picture. `slots` and `images` hold what earlier pictures used: an entry keeps its slot and an
 * image keeps its texture, so the old picture and the new one can show at the same time in a fade.
 * This function adds to the two lists.
 */
export function compilePicture(
  root: Ast,
  scape: Scape,
  slots: string[],
  images: string[],
  options: CompileOptions = {},
): Picture {
  const expanded = expandMacros(root, { lookup: scape.lookup, reduceLet: true }).ast
  const compiler = new Compiler(scape, slots, images, options, 'wgsl')
  const top = compiler.layer(expanded)
  const wgsl = [...compiler.functions, `fn root(p: vec2f) -> vec3f {\n  return ${top}(p).rgb;\n}`].join('\n\n')
  return {
    wgsl,
    slots,
    images,
    models: compiler.models,
    videos: compiler.videos,
    texts: compiler.texts,
    missing: compiler.missing,
    degraded: compiler.degraded,
  }
}

/**
 * Compiles the picture into GLSL ES 3.00 (`#version 300 es`) for WebGL 2 fallback playback.
 * Shares 100% of AST validation, slot allocation, media extraction, and fault handling with `compilePicture`.
 */
export function compilePictureGlsl(
  root: Ast,
  scape: Scape,
  slots: string[],
  images: string[],
  options: CompileOptions = {},
): GlslPicture {
  const expanded = expandMacros(root, { lookup: scape.lookup, reduceLet: true }).ast
  const compiler = new Compiler(scape, slots, images, options, 'glsl')
  const top = compiler.layer(expanded)
  const glsl = [...compiler.functions, `vec3 root(vec2 p) {\n  return ${top}(p).rgb;\n}`].join('\n\n')
  return {
    glsl,
    slots,
    images,
    models: compiler.models,
    videos: compiler.videos,
    texts: compiler.texts,
    missing: compiler.missing,
    degraded: compiler.degraded,
  }
}
