/**
 * The number functions of the Scape language. Each one has two forms that must agree:
 * `js` runs in the browser (controls, patterns), `wgsl` is the code for the graphics card (the picture).
 */

export type Op = {
  /** The fewest and the most arguments. */
  min: number
  max: number
  js: (...args: number[]) => number
  wgsl: (...args: string[]) => string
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

/** Folds a function of two arguments over a list, for `(+ a b c)`. */
function chain(js: (a: number, b: number) => number, sign: string): Pick<Op, 'js' | 'wgsl'> {
  return {
    js: (...args) => args.reduce(js),
    wgsl: (...args) => `(${args.join(` ${sign} `)})`,
  }
}

function one(name: keyof Math & string, wgslName = name): Op {
  const fn = Math[name] as (x: number) => number
  return { min: 1, max: 1, js: (x) => fn(x), wgsl: (x) => `${wgslName}(${x})` }
}

const truth = (test: string): string => `select(0.0, 1.0, ${test})`

export const OPS: Record<string, Op> = table({
  '+': { min: 1, max: 99, ...chain((a, b) => a + b, '+') },
  '*': { min: 1, max: 99, ...chain((a, b) => a * b, '*') },
  '-': {
    min: 1,
    max: 99,
    js: (...args) => (args.length === 1 ? -args[0]! : args.reduce((a, b) => a - b)),
    wgsl: (...args) => (args.length === 1 ? `(-${args[0]})` : `(${args.join(' - ')})`),
  },
  '/': { min: 2, max: 2, js: (a, b) => a / b, wgsl: (a, b) => `(${a} / ${b})` },
  sin: one('sin'),
  cos: one('cos'),
  abs: one('abs'),
  floor: one('floor'),
  sqrt: one('sqrt'),
  exp: one('exp'),
  fract: { min: 1, max: 1, js: fract, wgsl: (x) => `fract(${x})` },
  /** A triangle wave: 0, up to 1, down to 0, one time for each 1 of `x`. */
  tri: {
    min: 1,
    max: 1,
    js: (x) => 1 - Math.abs(fract(x) * 2 - 1),
    wgsl: (x) => `(1.0 - abs(fract(${x}) * 2.0 - 1.0))`,
  },
  min: { min: 2, max: 2, js: Math.min, wgsl: (a, b) => `min(${a}, ${b})` },
  max: { min: 2, max: 2, js: Math.max, wgsl: (a, b) => `max(${a}, ${b})` },
  pow: { min: 2, max: 2, js: (a, b) => Math.abs(a) ** b, wgsl: (a, b) => `pow(abs(${a}), ${b})` },
  mod: { min: 2, max: 2, js: (a, b) => a - b * Math.floor(a / b), wgsl: (a, b) => `pmod(${a}, ${b})` },
  mix: { min: 3, max: 3, js: (a, b, t) => a + (b - a) * t, wgsl: (a, b, t) => `mix(${a}, ${b}, ${t})` },
  clamp: { min: 3, max: 3, js: clamp, wgsl: (x, a, b) => `clamp(${x}, ${a}, ${b})` },
  smoothstep: { min: 3, max: 3, js: smoothstep, wgsl: (a, b, x) => `smoothstep(${a}, ${b}, ${x})` },
  '<': { min: 2, max: 2, js: (a, b) => (a < b ? 1 : 0), wgsl: (a, b) => truth(`${a} < ${b}`) },
  '>': { min: 2, max: 2, js: (a, b) => (a > b ? 1 : 0), wgsl: (a, b) => truth(`${a} > ${b}`) },
  '=': { min: 2, max: 2, js: (a, b) => (a === b ? 1 : 0), wgsl: (a, b) => truth(`${a} == ${b}`) },
  /** `(if test then else)`: `test` is true when it is more than 0. */
  if: { min: 3, max: 3, js: (c, a, b) => (c > 0 ? a : b), wgsl: (c, a, b) => `select(${b}, ${a}, ${c} > 0.0)` },
  noise: { min: 2, max: 2, js: noise, wgsl: (x, y) => `vnoise(vec2f(${x}, ${y}))` },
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

export const CONSTANTS: Record<string, number> = table({ pi: Math.PI })
