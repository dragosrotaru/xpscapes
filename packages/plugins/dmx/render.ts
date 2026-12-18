import {
  DMX_UNIVERSE_CHANNELS,
  getPatchUniverses,
  type DmxBarLayout,
  type DmxPatch,
  type LaserFixture,
  type ParBand,
  type ParRole,
  type PixelBarFixture,
} from './schema.ts'

export type DmxSignals = {
  readonly low: number
  readonly mid: number
  readonly high: number
  readonly rms: number
  readonly kick: number
  readonly clap: number
  readonly hat: number
  readonly beat: number
  readonly bar: number
  readonly energy: number
  readonly onset: number
}

export type RgbColor = readonly [number, number, number]

/**
 * 4 linear-RGB palette colors (`shadow`, `body`, `accent`, `highlight`):
 * - `Float32Array` of length 16 (4 RGBA vec4f, as used by `VisualDriver`) or length 12 (4 RGB vec3f)
 * - or array of 4 `[r, g, b]` tuples (0..1 linear RGB)
 */
export type DmxPaletteInput = Float32Array | readonly RgbColor[]

export type DmxFxState = {
  readonly strobe: boolean
  readonly blackout: boolean
  readonly rise: number
  readonly drop: number
}

export type DmxControlState = {
  readonly dimmer: number
  readonly dmxBlackout: boolean
  readonly layoutOverride?: DmxBarLayout
  readonly laserArmed: boolean
}

export type DmxRenderInput = {
  readonly signals: DmxSignals
  readonly palette: DmxPaletteInput
  readonly fx: DmxFxState
  readonly controls: DmxControlState
  /** Optional wall/playback time in seconds for deterministic strobe phasing. */
  readonly timeSec?: number
  /** Optional 0..255 scene value forwarded to `:source scene` triggers. */
  readonly sceneValue?: number
}

export type LaserReadout = {
  readonly id: string
  readonly universe: number
  readonly active: boolean
  readonly modeValue: number
  readonly patternValue: number
  readonly colorValue: number
}

const DEFAULT_PALETTE: readonly [RgbColor, RgbColor, RgbColor, RgbColor] = [
  [0.03, 0.01, 0.04],
  [0.25, 0.04, 0.14],
  [0.72, 0.38, 0.08],
  [1.0, 0.88, 0.62],
]

const ROLE_INDEX: Record<ParRole, 0 | 1 | 2 | 3> = {
  shadow: 0,
  body: 1,
  accent: 2,
  highlight: 3,
}

function clamp01(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  if (value >= 1) return 1
  return value
}

function clampByte(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  if (value >= 255) return 255
  return Math.round(value)
}

/** Converts a 0..1 linear LED intensity to a DMX512 byte using LED gamma `pow(c, 1 / 2.0)`. */
export function linearToDmxByte(linear: number): number {
  const c = clamp01(linear)
  if (c === 0) return 0
  return clampByte(Math.pow(c, 1 / 2.0) * 255)
}

function normalizePalette(input: DmxPaletteInput): readonly [RgbColor, RgbColor, RgbColor, RgbColor] {
  if (input instanceof Float32Array) {
    if (input.length >= 16) {
      return [
        [clamp01(input[0]!), clamp01(input[1]!), clamp01(input[2]!)],
        [clamp01(input[4]!), clamp01(input[5]!), clamp01(input[6]!)],
        [clamp01(input[8]!), clamp01(input[9]!), clamp01(input[10]!)],
        [clamp01(input[12]!), clamp01(input[13]!), clamp01(input[14]!)],
      ]
    }
    if (input.length >= 12) {
      return [
        [clamp01(input[0]!), clamp01(input[1]!), clamp01(input[2]!)],
        [clamp01(input[3]!), clamp01(input[4]!), clamp01(input[5]!)],
        [clamp01(input[6]!), clamp01(input[7]!), clamp01(input[8]!)],
        [clamp01(input[9]!), clamp01(input[10]!), clamp01(input[11]!)],
      ]
    }
    return DEFAULT_PALETTE
  }

  const pick = (idx: 0 | 1 | 2 | 3): RgbColor => {
    const color = input[idx]
    if (!color) return DEFAULT_PALETTE[idx]
    return [clamp01(color[0]), clamp01(color[1]), clamp01(color[2])]
  }
  return [pick(0), pick(1), pick(2), pick(3)]
}

function mixRgb(a: RgbColor, b: RgbColor, t: number): [number, number, number] {
  const k = clamp01(t)
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k]
}

function samplePaletteGradient(
  palette: readonly [RgbColor, RgbColor, RgbColor, RgbColor],
  t: number,
): [number, number, number] {
  const u = clamp01(t) * 3
  const idx = Math.min(2, Math.floor(u))
  const frac = u - idx
  return mixRgb(palette[idx]!, palette[idx + 1]!, frac)
}

function readBandSignal(signals: DmxSignals, band: ParBand): number {
  switch (band) {
    case 'low':
      return clamp01(signals.low)
    case 'mid':
      return clamp01(signals.mid)
    case 'high':
      return clamp01(signals.high)
    case 'kick':
      return clamp01(signals.kick)
    case 'energy':
      return clamp01(signals.energy)
  }
}

function writeRgb(buffer: Uint8Array, offsetZeroBased: number, r: number, g: number, b: number, dimmer: number): void {
  buffer[offsetZeroBased] = linearToDmxByte(r * dimmer)
  buffer[offsetZeroBased + 1] = linearToDmxByte(g * dimmer)
  buffer[offsetZeroBased + 2] = linearToDmxByte(b * dimmer)
}

function isStrobeFlashOn(input: DmxRenderInput): boolean {
  if (input.timeSec !== undefined && Number.isFinite(input.timeSec)) {
    return Math.floor(input.timeSec * 14) % 2 === 0
  }
  const phase = clamp01(input.signals.beat) + clamp01(input.signals.bar) * 4
  return Math.floor(phase * 4) % 2 === 0
}

function renderPixelBarPixel(
  layout: DmxBarLayout,
  barIdx: number,
  barCount: number,
  px: number,
  barPixels: number,
  globalPx: number,
  totalPixels: number,
  signals: DmxSignals,
  palette: readonly [RgbColor, RgbColor, RgbColor, RgbColor],
  fx: DmxFxState,
): [number, number, number] {
  const low = clamp01(signals.low)
  const mid = clamp01(signals.mid)
  const high = clamp01(signals.high)
  const kick = clamp01(signals.kick)
  const clap = clamp01(signals.clap)
  const hat = clamp01(signals.hat)
  const beat = clamp01(signals.beat)
  const bar = clamp01(signals.bar)
  const energy = clamp01(signals.energy)
  const onset = clamp01(signals.onset)
  const rise = clamp01(fx.rise)
  const drop = clamp01(fx.drop)

  if (layout === 'zones-4') {
    const zone = barIdx % 4
    let color: [number, number, number]
    let level: number
    if (zone === 0) {
      color = mixRgb(palette[0], palette[1], 0.55 + kick * 0.45)
      level = clamp01(0.18 + low * 0.62 + kick * 0.45 + drop * 0.3)
    } else if (zone === 1) {
      color = mixRgb(palette[1], palette[2], 0.45 + clap * 0.55)
      level = clamp01(0.15 + mid * 0.65 + clap * 0.4 + rise * 0.25)
    } else if (zone === 2) {
      color = mixRgb(palette[2], palette[3], 0.4 + hat * 0.6)
      level = clamp01(0.12 + high * 0.68 + hat * 0.4 + onset * 0.2)
    } else {
      color = mixRgb(palette[1], palette[3], 0.35 + energy * 0.65)
      level = clamp01(0.2 + energy * 0.65 + onset * 0.25 + drop * 0.35)
    }
    return [color[0] * level, color[1] * level, color[2] * level]
  }

  if (layout === 'grid-4x40') {
    const u = barPixels > 1 ? px / (barPixels - 1) : 0.5
    const v = barCount > 1 ? barIdx / (barCount - 1) : 0.5
    const distFromCenter = Math.abs(u - 0.5) * 2

    const rowDrive =
      barIdx % 4 === 0
        ? Math.max(low, kick)
        : barIdx % 4 === 1
          ? Math.max(mid, clap)
          : barIdx % 4 === 2
            ? Math.max(high, hat)
            : Math.max(energy, rise, drop)

    const reach = clamp01(0.2 + rowDrive * 0.85 + drop * 0.25)
    const vuMask = distFromCenter <= reach ? 1 - (distFromCenter / Math.max(0.05, reach)) * 0.35 : 0.08
    const ripple = 0.5 + 0.5 * Math.sin((u * 2.5 + v * 0.75 - bar * 2 - beat * 0.5) * Math.PI * 2)
    const gradT = clamp01(v * 0.55 + (1 - distFromCenter) * 0.3 + ripple * 0.15)
    const base = samplePaletteGradient(palette, gradT)
    const level = clamp01(vuMask * (0.25 + rowDrive * 0.75 + ripple * 0.2 + onset * 0.2))
    return [base[0] * level, base[1] * level, base[2] * level]
  }

  // Default: 'strip-160' continuous 1D chase & spectrum wave across all bars
  const u = totalPixels > 1 ? globalPx / (totalPixels - 1) : 0.5
  const head = (bar + beat * 0.25) % 1
  const rawDist = Math.abs(u - head)
  const wrapDist = Math.min(rawDist, 1 - rawDist)
  const chase = Math.exp(-wrapDist * 14) * (0.55 + kick * 0.45 + onset * 0.35)

  const bandWeight = u < 0.33 ? low : u < 0.66 ? mid : high
  const wave = 0.5 + 0.5 * Math.sin((u * 4 - bar * 2) * Math.PI * 2)
  const base = samplePaletteGradient(palette, (u * 0.8 + bar * 0.35) % 1)
  const accent = mixRgb(base, palette[3], clamp01(chase + drop * 0.5 + hat * 0.25 * wave))
  const level = clamp01(0.14 + bandWeight * 0.55 + energy * 0.2 + chase * 0.65 + rise * 0.2 + drop * 0.3)
  return [accent[0] * level, accent[1] * level, accent[2] * level]
}

function renderPixelBar(
  bar: PixelBarFixture,
  barIdx: number,
  barCount: number,
  globalStartPx: number,
  totalPixels: number,
  layout: DmxBarLayout,
  buffer: Uint8Array,
  signals: DmxSignals,
  palette: readonly [RgbColor, RgbColor, RgbColor, RgbColor],
  fx: DmxFxState,
  dimmer: number,
  strobeMode: 'off' | 'flash' | 'dark',
): void {
  const base = bar.address - 1
  let pixelBase = base
  if (bar.master === 'first') {
    buffer[base] = bar.masterValue
    pixelBase = base + 1
  } else if (bar.master === 'last') {
    buffer[base + bar.pixels * 3] = bar.masterValue
  }

  for (let px = 0; px < bar.pixels; px++) {
    const ch = pixelBase + px * 3
    if (strobeMode === 'dark') {
      buffer[ch] = 0
      buffer[ch + 1] = 0
      buffer[ch + 2] = 0
      continue
    }
    if (strobeMode === 'flash') {
      const flash = mixRgb(palette[3], [1, 1, 1], 0.65)
      writeRgb(buffer, ch, flash[0], flash[1], flash[2], dimmer)
      continue
    }
    const [r, g, b] = renderPixelBarPixel(
      layout,
      barIdx,
      barCount,
      px,
      bar.pixels,
      globalStartPx + px,
      totalPixels,
      signals,
      palette,
      fx,
    )
    writeRgb(buffer, ch, r, g, b, dimmer)
  }
}

function writeBlankLaser(laser: LaserFixture, buffer: Uint8Array): void {
  const base = laser.address - 1
  for (let offset = 0; offset < laser.channels; offset++) {
    buffer[base + offset] = 0
  }
  buffer[base + laser.modeCh - 1] = laser.offVal
  buffer[base + laser.patternCh - 1] = 0
  buffer[base + laser.colorCh - 1] = 0
  if (laser.intensityCh !== undefined) {
    buffer[base + laser.intensityCh - 1] = 0
  }
}

function renderLaser(
  laser: LaserFixture,
  buffer: Uint8Array,
  signals: DmxSignals,
  fx: DmxFxState,
  controls: DmxControlState,
  dimmer: number,
): void {
  // STRICT LASER SAFETY INVARIANT:
  // Blank unconditionally when disarmed, in blackout, dimmer=0, or energy below threshold.
  const energy = Number.isFinite(signals.energy) ? signals.energy : 0
  const safeOff =
    controls.laserArmed !== true ||
    fx.blackout === true ||
    controls.dmxBlackout === true ||
    dimmer <= 0 ||
    energy < laser.minEnergy

  if (safeOff) {
    writeBlankLaser(laser, buffer)
    return
  }

  const base = laser.address - 1
  for (let offset = 0; offset < laser.channels; offset++) {
    buffer[base + offset] = 0
  }

  const bar = clamp01(signals.bar)
  const beat = clamp01(signals.beat)
  const kick = clamp01(signals.kick)
  const onset = clamp01(signals.onset)
  const high = clamp01(signals.high)
  const low = clamp01(signals.low)
  const drop = clamp01(fx.drop)

  const patIndex =
    Math.abs(Math.floor(bar * laser.patterns.length + (drop > 0.5 ? 2 : 0) + (kick > 0.7 ? 1 : 0))) %
    laser.patterns.length
  const colIndex =
    Math.abs(Math.floor(beat * laser.colors.length + (high > low ? 1 : 0) + (onset > 0.5 ? 1 : 0))) %
    laser.colors.length

  buffer[base + laser.modeCh - 1] = laser.activeVal
  buffer[base + laser.patternCh - 1] = laser.patterns[patIndex]!
  buffer[base + laser.colorCh - 1] = laser.colors[colIndex]!
  if (laser.intensityCh !== undefined) {
    buffer[base + laser.intensityCh - 1] = clampByte(Math.round(clamp01(energy * dimmer) * 255))
  }
}

/**
 * Produces safe blanking DMX buffers across all universes referenced by `patch`:
 * - All LEDs, PARs, and triggers set to `0`
 * - Every laser `modeCh` explicitly set to `offVal`, and pattern/color/intensity channels set to `0`
 */
export function renderBlankUniverses(patch: DmxPatch): Map<number, Uint8Array> {
  const result = new Map<number, Uint8Array>()
  for (const universe of getPatchUniverses(patch)) {
    result.set(universe, new Uint8Array(DMX_UNIVERSE_CHANNELS))
  }
  for (const laser of patch.lasers) {
    const buffer = result.get(laser.universe)!
    writeBlankLaser(laser, buffer)
  }
  return result
}

/**
 * Pure DMX512 frame renderer: turns musical signals, palette, FX, and studio controls
 * into 512-byte DMX universe maps (1-based universe keys).
 */
export function renderDmxUniverses(patch: DmxPatch, input: DmxRenderInput): Map<number, Uint8Array> {
  const { signals, fx, controls } = input
  if (fx.blackout === true || controls.dmxBlackout === true) {
    return renderBlankUniverses(patch)
  }

  const universes = new Map<number, Uint8Array>()
  for (const universe of getPatchUniverses(patch)) {
    universes.set(universe, new Uint8Array(DMX_UNIVERSE_CHANNELS))
  }

  const palette = normalizePalette(input.palette)
  const dimmer = clamp01(controls.dimmer)
  const layout = controls.layoutOverride ?? patch.layout
  const strobeMode: 'off' | 'flash' | 'dark' = fx.strobe ? (isStrobeFlashOn(input) ? 'flash' : 'dark') : 'off'

  const totalPixels = patch.pixelBars.reduce((sum, bar) => sum + bar.pixels, 0)
  let globalPx = 0
  for (let i = 0; i < patch.pixelBars.length; i++) {
    const bar = patch.pixelBars[i]!
    const buffer = universes.get(bar.universe)!
    renderPixelBar(
      bar,
      i,
      patch.pixelBars.length,
      globalPx,
      totalPixels,
      layout,
      buffer,
      signals,
      palette,
      fx,
      dimmer,
      strobeMode,
    )
    globalPx += bar.pixels
  }

  const drop = clamp01(fx.drop)
  const rise = clamp01(fx.rise)
  const rms = clamp01(signals.rms)

  for (const par of patch.rgbPars) {
    const buffer = universes.get(par.universe)!
    const base = par.address - 1
    if (strobeMode === 'dark') {
      buffer[base] = 0
      buffer[base + 1] = 0
      buffer[base + 2] = 0
      continue
    }
    if (strobeMode === 'flash') {
      const flash = mixRgb(palette[3], [1, 1, 1], 0.65)
      writeRgb(buffer, base, flash[0], flash[1], flash[2], dimmer)
      continue
    }
    const color = palette[ROLE_INDEX[par.role]]
    const drive = readBandSignal(signals, par.band)
    const intensity = clamp01(drive * 0.85 + rms * 0.15 + drop * 0.4 + rise * 0.2)
    writeRgb(buffer, base, color[0] * intensity, color[1] * intensity, color[2] * intensity, dimmer)
  }

  for (const laser of patch.lasers) {
    const buffer = universes.get(laser.universe)!
    renderLaser(laser, buffer, signals, fx, controls, dimmer)
  }

  for (const trigger of patch.triggers) {
    const buffer = universes.get(trigger.universe)!
    const base = trigger.address - 1
    if (trigger.source === 'kick') {
      buffer[base] = clampByte(Math.round(clamp01(Math.max(signals.kick, drop)) * 255))
    } else if (trigger.source === 'energy') {
      buffer[base] = clampByte(Math.round(clamp01(signals.energy) * 255))
    } else {
      buffer[base] =
        input.sceneValue !== undefined
          ? clampByte(input.sceneValue)
          : clampByte(Math.round(clamp01(Math.max(drop, rise)) * 255))
    }
  }

  return universes
}

/** Reads the rendered laser channel values for status badges and monitors. */
export function inspectLasers(patch: DmxPatch, universes: ReadonlyMap<number, Uint8Array>): LaserReadout[] {
  return patch.lasers.map((laser) => {
    const buffer = universes.get(laser.universe)
    const base = laser.address - 1
    const modeValue = buffer?.[base + laser.modeCh - 1] ?? laser.offVal
    const patternValue = buffer?.[base + laser.patternCh - 1] ?? 0
    const colorValue = buffer?.[base + laser.colorCh - 1] ?? 0
    const active = modeValue === laser.activeVal && modeValue !== laser.offVal
    return {
      id: laser.id,
      universe: laser.universe,
      active,
      modeValue,
      patternValue,
      colorValue,
    }
  })
}
