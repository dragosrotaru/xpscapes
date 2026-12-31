import type { LayerCompiler } from '../../scape-core/src/modules/lisp/_domain/compile.ts'
import { LispError, type Arguments, type Ast } from '../../scape-core/src/modules/lisp/_domain/parse.ts'
import type { LayerForm, LayerSpec } from '../../scape-core/src/modules/scape/_domain/plugins.ts'
import { layerDefaults, layerAmount } from './defaults.ts'

function count(args: Arguments, name: string, min: number, max = min): void {
  if (args.plain.length < min || args.plain.length > max) {
    const want = min === max ? `${min}` : `${min} to ${max}`
    throw new LispError(`"${name}" takes ${want} plain arguments, and it has ${args.plain.length}.`)
  }
}

function options(
  c: LayerCompiler,
  args: Arguments,
  form: string,
  defaults: Record<string, Ast>,
): Record<string, string> {
  for (const key of args.named.keys()) {
    if (!Object.hasOwn(defaults, key)) {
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

const vec2 = (c: LayerCompiler, ...args: string[]): string =>
  `${c.target === 'glsl' ? 'vec2' : 'vec2f'}(${args.join(', ')})`
const vec3 = (c: LayerCompiler, ...args: string[]): string =>
  `${c.target === 'glsl' ? 'vec3' : 'vec3f'}(${args.join(', ')})`
const vec4 = (c: LayerCompiler, ...args: string[]): string =>
  `${c.target === 'glsl' ? 'vec4' : 'vec4f'}(${args.join(', ')})`
const decl = (c: LayerCompiler, glslType: string, wgslKind: 'let' | 'var', name: string, expr: string): string =>
  c.target === 'glsl' ? `${glslType} ${name} = ${expr};` : `${wgslKind} ${name} = ${expr};`

/** A scene: it covers the whole screen. */
function scene(call: string, defaults: Record<string, Ast>): LayerForm {
  return (c, args, name) => {
    count(args, name, 0)
    const n = options(c, args, name, defaults)
    return `return ${vec4(
      c,
      `${call}(p, ${Object.keys(defaults)
        .map((key) => n[key])
        .join(', ')})`,
      '1.0',
    )};`
  }
}

/** A premultiplied RGBA procedural layer with named options. */
function rgbaLayer(call: string, defaults: Record<string, Ast>): LayerForm {
  return (c, args, name) => {
    count(args, name, 0)
    const n = options(c, args, name, defaults)
    return `return ${call}(p, ${Object.keys(defaults)
      .map((key) => n[key])
      .join(', ')});`
  }
}

/** A change of position: `(name amount layer)` reads the layer at another place. */
function place(position: (amount: string) => string): LayerForm {
  return (c, args, name) => {
    count(args, name, 2)
    return `return ${c.layer(args.plain[1]!)}(${position(c.number(args.plain[0]!))});`
  }
}

const forms: Record<string, LayerForm> = {
  /** `(stack bottom ... top)` */
  stack: (c, args, name) => {
    count(args, name, 1, 99)
    const [first, ...rest] = args.plain.map((item) => c.layer(item))
    const lines = rest.map((layer) => `sum = over(sum, ${layer}(p));`)
    return [decl(c, 'vec4', 'var', 'sum', `${first}(p)`), ...lines, 'return sum;'].join('\n  ')
  },
  mosaic: scene('mosaic', layerDefaults.mosaic),
  caldarium: scene('caldarium', layerDefaults.caldarium),
  garden: scene('garden', layerDefaults.garden),
  oculus: scene('oculus', layerDefaults.oculus),
  /** `(columns amount :width 0.1 :glow 1)` */
  columns: (c, args, name) => {
    count(args, name, 0, 1)
    const n = options(c, args, name, layerDefaults.columns)
    return `return columnsLayer(p, ${c.number(args.plain[0] ?? layerAmount[name]!)}, ${n.width}, ${n.glow});`
  },
  mist: (c, args, name) => {
    count(args, name, 0, 1)
    return `return mistLayer(p, ${c.number(args.plain[0] ?? layerAmount[name]!)});`
  },
  steam: (c, args, name) => {
    count(args, name, 0, 1)
    return `return steamLayer(p, ${c.number(args.plain[0] ?? layerAmount[name]!)});`
  },
  /** `(shade value)` or `(shade value cover)`: a colour of the palette, 0 is the shadow and 1 is the highlight. */
  shade: (c, args, name) => {
    count(args, name, 1, 2)
    const cover = `clamp(${c.number(args.plain[1] ?? 1)}, 0.0, 1.0)`
    return `${decl(c, 'float', 'let', 'cover', cover)}\n  return ${vec4(c, `pal(${c.number(args.plain[0]!)}) * cover`, 'cover')};`
  },
  /** `(rgb red green blue)` or with a cover as the 4th number. */
  rgb: (c, args, name) => {
    count(args, name, 3, 4)
    const [red, green, blue] = args.plain.slice(0, 3).map((item) => c.number(item))
    const cover = `clamp(${c.number(args.plain[3] ?? 1)}, 0.0, 1.0)`
    return `${decl(c, 'float', 'let', 'cover', cover)}\n  return ${vec4(c, `${vec3(c, red!, green!, blue!)} * cover`, 'cover')};`
  },
  /** `(light value)`: adds the highlight colour, and covers nothing. */
  light: (c, args, name) => {
    count(args, name, 1)
    return `return ${vec4(c, `u.col3.rgb * max(${c.number(args.plain[0]!)}, 0.0)`, '0.0')};`
  },
  /** `(add layer)`: the layer adds its light to the layers below it, and covers nothing. */
  add: (c, args, name) => {
    count(args, name, 1)
    return `return ${vec4(c, `${c.layer(args.plain[0]!)}(p).rgb`, '0.0')};`
  },
  /** `(fade amount layer)`: 0 is gone, 1 is whole. The amount can use the position, so it is also a mask. */
  fade: (c, args, name) => {
    count(args, name, 2)
    return `return ${c.layer(args.plain[1]!)}(p) * clamp(${c.number(args.plain[0]!)}, 0.0, 1.0);`
  },
  /** `(bright amount layer)` */
  bright: (c, args, name) => {
    count(args, name, 2)
    return `${decl(c, 'vec4', 'let', 'below', `${c.layer(args.plain[1]!)}(p)`)}\n  return ${vec4(c, `below.rgb * max(${c.number(args.plain[0]!)}, 0.0)`, 'below.a')};`
  },
  /** `(blend amount a b)`: 0 is layer a, 1 is layer b. */
  blend: (c, args, name) => {
    count(args, name, 3)
    const [a, b] = [c.layer(args.plain[1]!), c.layer(args.plain[2]!)]
    return `return mix(${a}(p), ${b}(p), clamp(${c.number(args.plain[0]!)}, 0.0, 1.0));`
  },
  /**
   * `(image name :frame 0 :repeat 0 :tint 0 :ink 0)`: an image file of the Scape, 1 high, with its centre at (0, 0).
   * `:frame` picks the frame of a GIF. `:repeat 1` fills the screen with copies. `:tint 1` gives it the colours of
   * the palette. `:ink 1` is for a drawing in dark ink on light paper: the paper becomes clear.
   */
  image: (c, args, name) => {
    count(args, name, 1)
    const index = c.texture(args.plain[0], name)
    const n = options(c, args, name, layerDefaults.image)
    return `return imageLayer(p, tex${index}, u.img[${index}], ${n.frame}, ${n.repeat}, ${n.tint}, ${n.ink});`
  },
  /**
   * `(model name :turn 0 :tilt 0 :light 0.6 :tint 0)`: a 3D model file of the Scape, 1 high, with its centre at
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
   * `(video name :speed 1 :tint 0 :repeat 0)`: a video file of the Scape, 1 high, with its centre at (0, 0).
   * It plays in a loop with no sound. `:speed` cannot use the position.
   */
  video: (c, args, name) => {
    count(args, name, 1)
    const speed = args.named.get('speed') ?? 1
    args.named.delete('speed')
    const index = c.video(args.plain[0], name, speed)
    const n = options(c, args, name, layerDefaults.video)
    return `return imageLayer(p, tex${index}, u.img[${index}], 0.0, ${n.repeat}, ${n.tint}, 0.0);`
  },
  /**
   * `(text "LABEL" :value expr :digits 0 :size 0.14 :align 0 :weight 600 :mono 0 :box 0 :tint 0 :repeat 0)`:
   * dynamic typography, counters, and subtitle cards, 1 high with centre at (0, 0).
   * `:value`, `:digits`, `:size`, `:align`, `:weight`, `:mono`, and `:box` cannot use pixel position.
   * `:tint` and `:repeat` run on the GPU and may use position or signals.
   */
  text: (c, args, name) => {
    count(args, name, 1)
    const allowed = ['value', ...Object.keys(layerDefaults.text)]
    for (const key of args.named.keys()) {
      if (!allowed.includes(key)) {
        throw new LispError(`"${name}" has no ":${key}". It has: ${allowed.map((k) => `:${k}`).join(' ')}.`)
      }
    }
    const d = layerDefaults.text
    const value = args.named.get('value')
    const index = c.text(args.plain[0], name, {
      ...(value !== undefined ? { value } : {}),
      digits: args.named.get('digits') ?? d.digits,
      size: args.named.get('size') ?? d.size,
      align: args.named.get('align') ?? d.align,
      weight: args.named.get('weight') ?? d.weight,
      mono: args.named.get('mono') ?? d.mono,
      box: args.named.get('box') ?? d.box,
    })
    const tint = c.number(args.named.get('tint') ?? d.tint)
    const repeat = c.number(args.named.get('repeat') ?? d.repeat)
    return `return imageLayer(p, tex${index}, u.img[${index}], 0.0, ${repeat}, ${tint}, 0.0);`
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
    const n = options(c, args, name, layerDefaults.field)
    const index = herd === undefined ? -1 : c.texture(herd, name)
    const horses = index < 0 ? `tex0, ${vec4(c, '1.0')}, 0.0` : `tex${index}, u.img[${index}], ${n.count}`
    const look = vec3(c, n.turn!, n.tilt!, n.roll!)
    return `return fieldLayer(p, ${vec2(c, n.along!, n.forward!)}, ${n.eye}, ${look}, ${n.dusk}, ${horses}, ${n.gallop});`
  },
  /**
   * `(ocean ...)`: a 3D beach. The sea is on the far side of the line of the shore, the sand on the near side.
   * `:along` is the place of the camera along the shore, `:out` how far it is out to sea (below 0 is on the
   * sand), `:eye` its height. `:turn`, `:tilt`, `:roll` and `:dusk` are as for `field`. `:swell` is the height
   * of the waves: 1 is a calm day.
   */
  ocean: (c, args, name) => {
    count(args, name, 0)
    const n = options(c, args, name, layerDefaults.ocean)
    const look = vec3(c, n.turn!, n.tilt!, n.roll!)
    return `return oceanLayer(p, ${vec3(c, n.along!, n.eye!, n.out!)}, ${look}, ${n.dusk}, ${n.swell});`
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
    const n = options(c, args, name, layerDefaults.land)
    const look = vec3(c, n.turn!, n.tilt!, n.roll!)
    const shape = vec4(c, n.seed!, n.peaks!, n.rough!, n.water!)
    return `return landLayer(p, ${vec2(c, n.along!, n.forward!)}, ${n.eye}, ${look}, ${n.dusk}, ${shape}, ${vec2(c, n.snow!, n.green!)});`
  },
  /**
   * `(mandel ...)`: the Mandelbrot set, in the colours of the palette. `:x` and `:y` are the place that the
   * centre of the screen shows. Each +1 of `:zoom` makes the picture two times as large. `:shift` moves the
   * colours along the palette.
   */
  mandel: (c, args, name) => {
    count(args, name, 0)
    const n = options(c, args, name, layerDefaults.mandel)
    return `return fractalLayer(p, ${vec2(c, n.x!, n.y!)}, ${n.zoom}, ${n.turn}, ${vec2(c, '0.0')}, 0.0, ${n.shift});`
  },
  /**
   * `(julia ...)`: a Julia set. `:cx` and `:cy` are the number that gives the set its form: a slow change
   * makes the form flow. The other options are as for `mandel`.
   */
  julia: (c, args, name) => {
    count(args, name, 0)
    const n = options(c, args, name, layerDefaults.julia)
    return `return fractalLayer(p, ${vec2(c, n.x!, n.y!)}, ${n.zoom}, ${n.turn}, ${vec2(c, n.cx!, n.cy!)}, 1.0, ${n.shift});`
  },
  /**
   * `(bulb ...)`: a Mandelbulb, the 3D form of the Mandelbrot set. `:power` gives its form (8 is the usual
   * one, and a slow change makes it grow arms). The camera is `:far` away and goes around it with `:turn` and
   * `:tilt`. The space around it is clear, so it can stand over another layer.
   */
  bulb: (c, args, name) => {
    count(args, name, 0)
    const n = options(c, args, name, layerDefaults.bulb)
    return `return bulbLayer(p, ${n.power}, ${vec2(c, n.turn!, n.tilt!)}, ${n.far}, ${n.shift});`
  },
  /**
   * `(sponge ...)`: a flight through a Menger sponge with no end. `:forward` is the place of the camera along
   * the hole that it flies in. `:turn`, `:tilt` and `:roll` point it. `:twist` turns the hole around the line of
   * flight, more with each unit of distance.
   */
  sponge: (c, args, name) => {
    count(args, name, 0)
    const n = options(c, args, name, layerDefaults.sponge)
    return `return spongeLayer(p, ${n.forward}, ${vec3(c, n.turn!, n.tilt!, n.roll!)}, ${n.twist}, ${n.shift});`
  },
  /** `(particles :count 48 :speed 0.6 :size 0.025 :spread 1.0 :drift 0.4 :glow 0.8 :seed 0)`: hash-seeded particle swarm. */
  particles: rgbaLayer('particlesLayer', layerDefaults.particles),
  /** `(stars :density 1.0 :speed 0.4 :twinkle 0.6 :warp 0.0 :seed 0)`: volumetric parallax starfield with optional warp. */
  stars: rgbaLayer('starsLayer', layerDefaults.stars),
  /** `(ribbons :count 5 :amp 0.35 :freq 2.2 :speed 0.7 :width 0.025 :glow 0.8)`: flowing multi-strand harmonic ribbons. */
  ribbons: rgbaLayer('ribbonsLayer', layerDefaults.ribbons),
  /** `(grid :scale 6.0 :tilt 0.65 :speed 0.5 :glow 0.8 :width 0.03)`: perspective horizon laser grid. */
  grid: rgbaLayer('gridLayer', layerDefaults.grid),
  /** `(tint amount layer)`: gives the layer the colours of the palette. 0 keeps its own colours. */
  tint: (c, args, name) => {
    count(args, name, 2)
    const amount = `clamp(${c.number(args.plain[0]!)}, 0.0, 1.0)`
    return [
      decl(c, 'vec4', 'let', 'below', `${c.layer(args.plain[1]!)}(p)`),
      decl(
        c,
        'float',
        'let',
        'light',
        `dot(below.rgb, ${vec3(c, '0.2126', '0.7152', '0.0722')}) / max(below.a, 0.001)`,
      ),
      `return ${vec4(c, `mix(below.rgb, pal(light) * below.a, ${amount})`, 'below.a')};`,
    ].join('\n  ')
  },
  /** `(hue amount layer)`: turns each colour around the colour wheel. 1 is one full turn. */
  hue: (c, args, name) => {
    count(args, name, 2)
    return `${decl(c, 'vec4', 'let', 'below', `${c.layer(args.plain[1]!)}(p)`)}\n  return ${vec4(c, `hueTurn(below.rgb, ${c.number(args.plain[0]!)})`, 'below.a')};`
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
    return `return ${c.layer(args.plain[2]!)}(p - ${vec2(c, c.number(args.plain[0]!), c.number(args.plain[1]!))});`
  },
  /** `(mirror layer)`: the right half is the left half in a mirror. */
  mirror: (c, args, name) => {
    count(args, name, 1)
    return `return ${c.layer(args.plain[0]!)}(${vec2(c, 'abs(p.x)', 'p.y')});`
  },
  /** `(bloom layer :amount 0.5 :threshold 0.6 :radius 0.03)`: soft radial glow bloom around bright regions. */
  bloom: (c, args, name) => {
    count(args, name, 1)
    const child = c.layer(args.plain[0]!)
    const n = options(c, args, name, layerDefaults.bloom)
    const tap = (dx: string, dy: string) => `bloomExtract(${child}(p + ${vec2(c, dx, dy)} * rad).rgb, thr)`
    return [
      decl(c, 'vec4', 'let', 'base', `${child}(p)`),
      decl(c, 'float', 'let', 'amt', `max(${n.amount}, 0.0)`),
      decl(c, 'float', 'let', 'thr', `max(${n.threshold}, 0.0)`),
      decl(c, 'float', 'let', 'rad', `clamp(${n.radius}, 0.0, 0.5)`),
      decl(c, 'vec3', 'var', 'glow', `bloomExtract(base.rgb, thr) * 2.0`),
      `glow += ${tap('1.0', '0.0')};`,
      `glow += ${tap('0.7071', '0.7071')};`,
      `glow += ${tap('0.0', '1.0')};`,
      `glow += ${tap('-0.7071', '0.7071')};`,
      `glow += ${tap('-1.0', '0.0')};`,
      `glow += ${tap('-0.7071', '-0.7071')};`,
      `glow += ${tap('0.0', '-1.0')};`,
      `glow += ${tap('0.7071', '-0.7071')};`,
      `glow *= 0.1 * amt;`,
      decl(
        c,
        'float',
        'let',
        'bloomAlpha',
        `clamp(base.a + dot(glow, ${vec3(c, '0.2126', '0.7152', '0.0722')}) * 0.5, 0.0, 1.0)`,
      ),
      `return ${vec4(c, 'base.rgb + glow', 'bloomAlpha')};`,
    ].join('\n  ')
  },
  /** `(aberration layer :amount 0.02 :angle 0)`: radial/directional RGB chromatic split. */
  aberration: (c, args, name) => {
    count(args, name, 1)
    const child = c.layer(args.plain[0]!)
    const n = options(c, args, name, layerDefaults.aberration)
    return [
      decl(
        c,
        'vec2',
        'let',
        'shift',
        `(rot(${n.angle}) * ${vec2(c, '1.0', '0.0')}) * ${n.amount} * (0.35 + 0.65 * length(p))`,
      ),
      decl(c, 'vec4', 'let', 'rTap', `${child}(p + shift)`),
      decl(c, 'vec4', 'let', 'gTap', `${child}(p)`),
      decl(c, 'vec4', 'let', 'bTap', `${child}(p - shift)`),
      `return ${vec4(c, 'rTap.r', 'gTap.g', 'bTap.b', 'max(gTap.a, max(rTap.a, bTap.a))')};`,
    ].join('\n  ')
  },
  /** `(vignette layer :amount 0.6 :softness 0.5)`: cinematic edge darkening around its child layer. */
  vignette: (c, args, name) => {
    count(args, name, 1)
    const child = c.layer(args.plain[0]!)
    const n = options(c, args, name, layerDefaults.vignette)
    return `return fxVignette(${child}(p), p, ${n.amount}, ${n.softness});`
  },
  /** `(grade layer :contrast 1 :saturation 1 :lift 0 :gamma 1 :gain 1)`: color grading pass. */
  grade: (c, args, name) => {
    count(args, name, 1)
    const child = c.layer(args.plain[0]!)
    const n = options(c, args, name, layerDefaults.grade)
    return `return fxGrade(${child}(p), ${n.contrast}, ${n.saturation}, ${n.lift}, ${n.gamma}, ${n.gain});`
  },
  /** `(strobe layer :amount 0.8 :rate 8)`: crisp flash/strobe modulation on its child layer. */
  strobe: (c, args, name) => {
    count(args, name, 1)
    const child = c.layer(args.plain[0]!)
    const n = options(c, args, name, layerDefaults.strobe)
    return `return fxStrobe(${child}(p), ${n.amount}, ${n.rate});`
  },
}

const postFxMetadata: Readonly<Record<string, Pick<LayerSpec, 'capability' | 'fallback'>>> = {
  bloom: { capability: 'layer/bloom@1', fallback: { mode: 'passthrough-child', childIndex: 0 } },
  aberration: { capability: 'layer/aberration@1', fallback: { mode: 'passthrough-child', childIndex: 0 } },
  vignette: { capability: 'layer/vignette@1', fallback: { mode: 'passthrough-child', childIndex: 0 } },
  grade: { capability: 'layer/grade@1', fallback: { mode: 'passthrough-child', childIndex: 0 } },
  strobe: { capability: 'layer/strobe@1', fallback: { mode: 'passthrough-child', childIndex: 0 } },
}

const defaults: Record<string, Record<string, Ast>> = layerDefaults
export const layers: Record<string, LayerSpec> = Object.fromEntries(
  Object.entries(forms).map(([name, compile]) => [
    name,
    { compile, defaults: defaults[name], amount: layerAmount[name], ...postFxMetadata[name] },
  ]),
)
