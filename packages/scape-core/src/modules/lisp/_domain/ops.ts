/**
 * The number functions of the Scape language. Each one has three forms that must agree:
 * `js` runs in the browser (controls, patterns), `wgsl` targets WebGPU, and `glsl` targets WebGL 2 (GLSL ES 3.00).
 */

export type Op = {
  /** The fewest and the most arguments. */
  min: number
  max: number
  js: (...args: number[]) => number
  wgsl: (...args: string[]) => string
  glsl: (...args: string[]) => string
}

/** A table with no inherited names, so a word like `constructor` in a Scape file finds nothing. */
export function table<T>(entries: Record<string, T>): Record<string, T> {
  return Object.assign(Object.create(null) as Record<string, T>, entries)
}

const fract = (x: number): number => x - Math.floor(x)

/** The same noise as `hash21` and `vnoise` in [[../../../../../plugins/visuals/lib.wgsl]], so a control and the picture agree. */
function hash21(x: number, y: number): number {
  let qx = fract(x * 123.34)
  let qy = fract(y * 456.21)
  const d = qx * (qx + 45.32) + qy * (qy + 45.32)
  qx += d
  qy += d
  return fract(qx * qy)
}

function noise(x: number, y: number): number {
  const ix = Math.floor(x)
  const iy = Math.floor(y)
  const fx = x - ix
  const fy = y - iy
  const wx = fx * fx * (3 - 2 * fx)
  const wy = fy * fy * (3 - 2 * fy)
  const top = hash21(ix, iy) + (hash21(ix + 1, iy) - hash21(ix, iy)) * wx
  const bottom = hash21(ix, iy + 1) + (hash21(ix + 1, iy + 1) - hash21(ix, iy + 1)) * wx
  return top + (bottom - top) * wy
}

const clamp = (x: number, low: number, high: number): number => Math.min(high, Math.max(low, x))

function smoothstep(low: number, high: number, x: number): number {
  const t = clamp((x - low) / (high - low), 0, 1)
  return t * t * (3 - 2 * t)
}

function remap(x: number, inLo: number, inHi: number, outLo: number, outHi: number): number {
  const span = inHi - inLo
  if (span === 0) return x >= inLo ? outHi : outLo
  const t = clamp((x - inLo) / span, 0, 1)
  return outLo + (outHi - outLo) * t
}

function ease(t: number): number {
  const c = clamp(t, 0, 1)
  return c * c * (3 - 2 * c)
}

function easeIn(t: number, power: number): number {
  const c = clamp(t, 0, 1)
  const e = Math.max(power, 0)
  if (e === 0) return 1
  return c === 0 ? 0 : c ** e
}

function easeOut(t: number, power: number): number {
  return 1 - easeIn(1 - t, power)
}

function quant(x: number, steps: number): number {
  if (steps <= 0) return x
  return Math.floor(x * steps) / steps
}

function sdBox(px: number, py: number, halfW: number, halfH: number): number {
  const dx = Math.abs(px) - halfW
  const dy = Math.abs(py) - halfH
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0)
}

function sdRing(px: number, py: number, radius: number, halfThick: number): number {
  return Math.abs(Math.hypot(px, py) - radius) - halfThick
}

function sdSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const pax = px - ax
  const pay = py - ay
  const bax = bx - ax
  const bay = by - ay
  const bb = bax * bax + bay * bay
  if (bb === 0) return Math.hypot(pax, pay)
  const h = clamp((pax * bax + pay * bay) / bb, 0, 1)
  return Math.hypot(pax - bax * h, pay - bay * h)
}

function smin(a: number, b: number, k: number): number {
  if (k <= 0) return Math.min(a, b)
  const h = Math.max(k - Math.abs(a - b), 0) / k
  return Math.min(a, b) - h * h * k * 0.25
}

function stroke(d: number, width: number): number {
  return 1 - smoothstep(0, Math.max(width, 1e-4), Math.abs(d))
}

function fill(d: number, edge: number): number {
  const e = Math.max(edge, 1e-4)
  return 1 - smoothstep(-e, e, d)
}

/** Folds a function of two arguments over a list, for `(+ a b c)`. */
function chain(js: (a: number, b: number) => number, sign: string): Pick<Op, 'js' | 'wgsl' | 'glsl'> {
  const emit = (...args: string[]): string => `(${args.join(` ${sign} `)})`
  return {
    js: (...args) => args.reduce(js),
    wgsl: emit,
    glsl: emit,
  }
}

function one(name: keyof Math & string, wgslName = name, glslName = wgslName): Op {
  const fn = Math[name] as (x: number) => number
  return {
    min: 1,
    max: 1,
    js: (x) => fn(x),
    wgsl: (x) => `${wgslName}(${x})`,
    glsl: (x) => `${glslName}(${x})`,
  }
}

const truth = (test: string): string => `select(0.0, 1.0, ${test})`
const glslTruth = (test: string): string => `((${test}) ? 1.0 : 0.0)`

export const OPS: Record<string, Op> = table({
  '+': { min: 1, max: 99, ...chain((a, b) => a + b, '+') },
  '*': { min: 1, max: 99, ...chain((a, b) => a * b, '*') },
  '-': {
    min: 1,
    max: 99,
    js: (...args) => (args.length === 1 ? -args[0]! : args.reduce((a, b) => a - b)),
    wgsl: (...args) => (args.length === 1 ? `(-${args[0]})` : `(${args.join(' - ')})`),
    glsl: (...args) => (args.length === 1 ? `(-${args[0]})` : `(${args.join(' - ')})`),
  },
  '/': { min: 2, max: 2, js: (a, b) => a / b, wgsl: (a, b) => `(${a} / ${b})`, glsl: (a, b) => `(${a} / ${b})` },
  sin: one('sin'),
  cos: one('cos'),
  abs: one('abs'),
  floor: one('floor'),
  sqrt: one('sqrt'),
  exp: one('exp'),
  fract: { min: 1, max: 1, js: fract, wgsl: (x) => `fract(${x})`, glsl: (x) => `fract(${x})` },
  /** A triangle wave: 0, up to 1, down to 0, one time for each 1 of `x`. */
  tri: {
    min: 1,
    max: 1,
    js: (x) => 1 - Math.abs(fract(x) * 2 - 1),
    wgsl: (x) => `(1.0 - abs(fract(${x}) * 2.0 - 1.0))`,
    glsl: (x) => `(1.0 - abs(fract(${x}) * 2.0 - 1.0))`,
  },
  min: { min: 2, max: 2, js: Math.min, wgsl: (a, b) => `min(${a}, ${b})`, glsl: (a, b) => `min(${a}, ${b})` },
  max: { min: 2, max: 2, js: Math.max, wgsl: (a, b) => `max(${a}, ${b})`, glsl: (a, b) => `max(${a}, ${b})` },
  pow: {
    min: 2,
    max: 2,
    js: (a, b) => Math.abs(a) ** b,
    wgsl: (a, b) => `pow(abs(${a}), ${b})`,
    glsl: (a, b) => `pow(abs(${a}), ${b})`,
  },
  mod: {
    min: 2,
    max: 2,
    js: (a, b) => a - b * Math.floor(a / b),
    wgsl: (a, b) => `pmod(${a}, ${b})`,
    glsl: (a, b) => `pmod(${a}, ${b})`,
  },
  mix: {
    min: 3,
    max: 3,
    js: (a, b, t) => a + (b - a) * t,
    wgsl: (a, b, t) => `mix(${a}, ${b}, ${t})`,
    glsl: (a, b, t) => `mix(${a}, ${b}, ${t})`,
  },
  clamp: {
    min: 3,
    max: 3,
    js: clamp,
    wgsl: (x, a, b) => `clamp(${x}, ${a}, ${b})`,
    glsl: (x, a, b) => `clamp(${x}, ${a}, ${b})`,
  },
  smoothstep: {
    min: 3,
    max: 3,
    js: smoothstep,
    wgsl: (a, b, x) => `smoothstep(${a}, ${b}, ${x})`,
    glsl: (a, b, x) => `smoothstepSafe(${a}, ${b}, ${x})`,
  },
  '<': {
    min: 2,
    max: 2,
    js: (a, b) => (a < b ? 1 : 0),
    wgsl: (a, b) => truth(`${a} < ${b}`),
    glsl: (a, b) => glslTruth(`${a} < ${b}`),
  },
  '>': {
    min: 2,
    max: 2,
    js: (a, b) => (a > b ? 1 : 0),
    wgsl: (a, b) => truth(`${a} > ${b}`),
    glsl: (a, b) => glslTruth(`${a} > ${b}`),
  },
  '=': {
    min: 2,
    max: 2,
    js: (a, b) => (a === b ? 1 : 0),
    wgsl: (a, b) => truth(`${a} == ${b}`),
    glsl: (a, b) => glslTruth(`${a} == ${b}`),
  },
  /** `(if test then else)`: `test` is true when it is more than 0. */
  if: {
    min: 3,
    max: 3,
    js: (c, a, b) => (c > 0 ? a : b),
    wgsl: (c, a, b) => `select(${b}, ${a}, ${c} > 0.0)`,
    glsl: (c, a, b) => `((${c} > 0.0) ? (${a}) : (${b}))`,
  },
  noise: {
    min: 2,
    max: 2,
    js: noise,
    wgsl: (x, y) => `vnoise(vec2f(${x}, ${y}))`,
    glsl: (x, y) => `vnoise(vec2(${x}, ${y}))`,
  },
  /** A 0..1 rising sawtooth wave, one cycle for each 1 of `x`. Named `sawtooth` because `saw` is a band voice. */
  sawtooth: { min: 1, max: 1, js: fract, wgsl: (x) => `fract(${x})`, glsl: (x) => `fract(${x})` },
  /** A 0 or 1 square wave at 50% duty: 1 while `fract(x) < 0.5`, else 0. */
  square: {
    min: 1,
    max: 1,
    js: (x) => (fract(x) < 0.5 ? 1 : 0),
    wgsl: (x) => truth(`fract(${x}) < 0.5`),
    glsl: (x) => glslTruth(`fract(${x}) < 0.5`),
  },
  /** `(pulse-wave x width)`: 1 while `fract(x) < clamp(width, 0, 1)`, else 0. Named `pulse-wave` so creators keep `words/pulse`. */
  'pulse-wave': {
    min: 2,
    max: 2,
    js: (x, width) => (fract(x) < clamp(width, 0, 1) ? 1 : 0),
    wgsl: (x, width) => truth(`fract(${x}) < clamp(${width}, 0.0, 1.0)`),
    glsl: (x, width) => glslTruth(`fract(${x}) < clamp(${width}, 0.0, 1.0)`),
  },
  /** `(gate x threshold)`: 1 when `x >= threshold`, else 0. */
  gate: {
    min: 2,
    max: 2,
    js: (x, threshold) => (x >= threshold ? 1 : 0),
    wgsl: (x, threshold) => truth(`${x} >= ${threshold}`),
    glsl: (x, threshold) => glslTruth(`${x} >= ${threshold}`),
  },
  /** `(remap x inLo inHi outLo outHi)`: clamped linear remap; safe when `inLo = inHi`. */
  remap: {
    min: 5,
    max: 5,
    js: remap,
    wgsl: (x, inLo, inHi, outLo, outHi) => `remapVal(${x}, ${inLo}, ${inHi}, ${outLo}, ${outHi})`,
    glsl: (x, inLo, inHi, outLo, outHi) => `remapVal(${x}, ${inLo}, ${inHi}, ${outLo}, ${outHi})`,
  },
  /** `(ease t)`: smooth cubic 0..1 curve `t*t*(3-2*t)` clamped to 0..1. */
  ease: {
    min: 1,
    max: 1,
    js: ease,
    wgsl: (t) => `smoothstep(0.0, 1.0, ${t})`,
    glsl: (t) => `smoothstep(0.0, 1.0, ${t})`,
  },
  /** `(ease-in t p)`: power ease-in `pow(clamp(t, 0, 1), max(p, 0))`. */
  'ease-in': {
    min: 2,
    max: 2,
    js: easeIn,
    wgsl: (t, p) => `easeIn(${t}, ${p})`,
    glsl: (t, p) => `easeIn(${t}, ${p})`,
  },
  /** `(ease-out t p)`: power ease-out `1 - pow(1 - clamp(t, 0, 1), max(p, 0))`. */
  'ease-out': {
    min: 2,
    max: 2,
    js: easeOut,
    wgsl: (t, p) => `easeOut(${t}, ${p})`,
    glsl: (t, p) => `easeOut(${t}, ${p})`,
  },
  /** `(quant x steps)`: stepped quantization `floor(x * steps) / steps`; returns `x` when `steps <= 0`. */
  quant: {
    min: 2,
    max: 2,
    js: quant,
    wgsl: (x, steps) => `quantVal(${x}, ${steps})`,
    glsl: (x, steps) => `quantVal(${x}, ${steps})`,
  },
  /** `(sd-circle px py radius)`: signed distance to a circle centred at `(0, 0)`. */
  'sd-circle': {
    min: 3,
    max: 3,
    js: (px, py, radius) => Math.hypot(px, py) - radius,
    wgsl: (px, py, radius) => `sdCircle(vec2f(${px}, ${py}), ${radius})`,
    glsl: (px, py, radius) => `sdCircle(vec2(${px}, ${py}), ${radius})`,
  },
  /** `(sd-box px py halfW halfH)`: exact 2D box signed distance centred at `(0, 0)`. */
  'sd-box': {
    min: 4,
    max: 4,
    js: sdBox,
    wgsl: (px, py, halfW, halfH) => `sdBox(vec2f(${px}, ${py}), vec2f(${halfW}, ${halfH}))`,
    glsl: (px, py, halfW, halfH) => `sdBox(vec2(${px}, ${py}), vec2(${halfW}, ${halfH}))`,
  },
  /** `(sd-ring px py radius halfThick)`: signed distance to an annular ring centred at `(0, 0)`. */
  'sd-ring': {
    min: 4,
    max: 4,
    js: sdRing,
    wgsl: (px, py, radius, halfThick) => `sdRing(vec2f(${px}, ${py}), ${radius}, ${halfThick})`,
    glsl: (px, py, radius, halfThick) => `sdRing(vec2(${px}, ${py}), ${radius}, ${halfThick})`,
  },
  /** `(sd-seg px py ax ay bx by)`: distance from `(px, py)` to segment `(ax, ay)-(bx, by)`. */
  'sd-seg': {
    min: 6,
    max: 6,
    js: sdSeg,
    wgsl: (px, py, ax, ay, bx, by) => `sdSeg(vec2f(${px}, ${py}), vec2f(${ax}, ${ay}), vec2f(${bx}, ${by}))`,
    glsl: (px, py, ax, ay, bx, by) => `sdSeg(vec2(${px}, ${py}), vec2(${ax}, ${ay}), vec2(${bx}, ${by}))`,
  },
  /** `(smin a b k)`: quadratic smooth minimum of `a` and `b` with blend width `k`; returns `min(a, b)` when `k <= 0`. */
  smin: {
    min: 3,
    max: 3,
    js: smin,
    wgsl: (a, b, k) => `sminVal(${a}, ${b}, ${k})`,
    glsl: (a, b, k) => `sminVal(${a}, ${b}, ${k})`,
  },
  /** `(stroke d width)`: smooth 0..1 outline mask around `d = 0`. */
  stroke: {
    min: 2,
    max: 2,
    js: stroke,
    wgsl: (d, width) => `sdfStroke(${d}, ${width})`,
    glsl: (d, width) => `sdfStroke(${d}, ${width})`,
  },
  /** `(fill d edge)`: smooth 0..1 interior mask where `d < 0`. */
  fill: {
    min: 2,
    max: 2,
    js: fill,
    wgsl: (d, edge) => `sdfFill(${d}, ${edge})`,
    glsl: (d, edge) => `sdfFill(${d}, ${edge})`,
  },
})

/**
 * The numbers that come from the music. In the picture each one is a value on the graphics card.
 * In a control or a pattern, [[eval.ts]] gets the same names from the caller.
 */
export const SIGNALS: Record<string, string> = table({
  kick: 'u.hits.x',
  clap: 'u.hits.y',
  hat: 'u.hits.z',
  cymbala: 'u.hits.w',
  bass: 'u.tones.x',
  lyre: 'u.tones.y',
  bassnote: 'u.tones.z',
  lyrenote: 'u.tones.w',
  level: 'u.levels.x',
  low: 'u.levels.y',
  mid: 'u.levels.z',
  high: 'u.levels.w',
  beat: 'u.beat.x',
  bar: 'u.beat.y',
  playing: 'u.beat.z',
  bars: 'u.beat.w',
  time: 'u.res_time.z',
  real: 'u.res_time.w',
  rise: 'u.fx.z',
  drop: 'u.fx.w',
})

/** Words that only the picture has: the place of the pixel in the layer. */
export const PLACES: Record<string, string> = table({
  x: 'p.x',
  y: 'p.y',
  r: 'length(p)',
  a: 'atan2(p.y, p.x)',
})

/** GLSL ES 3.00 pixel-position bindings matching `PLACES` (`atan(y, x)` is WGSL `atan2(y, x)`). */
export const GLSL_PLACES: Record<string, string> = table({
  x: 'p.x',
  y: 'p.y',
  r: 'length(p)',
  a: 'atan(p.y, p.x)',
})

export const CONSTANTS: Record<string, number> = table({ pi: Math.PI })
