import { isList, LispError, parse, splitArguments, type Ast } from '../../scape-core/src/modules/lisp/_domain/parse.ts'

/** Maximum 1-based universe index supported across Art-Net and sACN. */
export const MAX_DMX_UNIVERSE = 16
/** Number of channels in a standard DMX512 universe. */
export const DMX_UNIVERSE_CHANNELS = 512

export const DMX_BAR_LAYOUTS = ['strip-160', 'grid-4x40', 'zones-4'] as const
export type DmxBarLayout = (typeof DMX_BAR_LAYOUTS)[number]

export const PIXEL_BAR_MASTER_MODES = ['first', 'last', 'none'] as const
export type PixelBarMasterMode = (typeof PIXEL_BAR_MASTER_MODES)[number]

export const PAR_ROLES = ['shadow', 'body', 'accent', 'highlight'] as const
export type ParRole = (typeof PAR_ROLES)[number]

export const PAR_BANDS = ['low', 'mid', 'high', 'kick', 'energy'] as const
export type ParBand = (typeof PAR_BANDS)[number]

export const TRIGGER_SOURCES = ['kick', 'scene', 'energy'] as const
export type TriggerSource = (typeof TRIGGER_SOURCES)[number]

export type PixelBarFixture = {
  readonly kind: 'pixel-bar'
  readonly id: string
  readonly universe: number
  readonly address: number
  readonly pixels: number
  readonly master: PixelBarMasterMode
  readonly masterValue: number
}

export type RgbParFixture = {
  readonly kind: 'rgb-par'
  readonly id: string
  readonly universe: number
  readonly address: number
  readonly role: ParRole
  readonly band: ParBand
}

export type LaserFixture = {
  readonly kind: 'laser'
  readonly id: string
  readonly universe: number
  readonly address: number
  /** Total fixture DMX footprint (at least max referenced offset). */
  readonly channels: number
  /** 1-based channel offset within fixture for mode / blanking control. */
  readonly modeCh: number
  /** Safe DMX value that blanks the laser beam. */
  readonly offVal: number
  /** DMX value that enables DMX-controlled pattern mode when armed. */
  readonly activeVal: number
  /** 1-based channel offset within fixture for pattern selection. */
  readonly patternCh: number
  /** Allowlisted DMX values for pattern selection. */
  readonly patterns: readonly number[]
  /** 1-based channel offset within fixture for color selection. */
  readonly colorCh: number
  /** Allowlisted DMX values for color selection. */
  readonly colors: readonly number[]
  /** Optional 1-based channel offset within fixture for beam intensity/dimmer. */
  readonly intensityCh?: number
  /** Minimum normalized energy (0..1) required to emit when armed. */
  readonly minEnergy: number
}

export type TriggerFixture = {
  readonly kind: 'trigger'
  readonly id: string
  readonly universe: number
  readonly address: number
  readonly source: TriggerSource
}

export type DmxPatch = {
  readonly fps: number
  readonly layout: DmxBarLayout
  readonly pixelBars: readonly PixelBarFixture[]
  readonly rgbPars: readonly RgbParFixture[]
  readonly lasers: readonly LaserFixture[]
  readonly triggers: readonly TriggerFixture[]
}

export type LaserSafetyChannel = {
  /** 1-based DMX universe. */
  readonly universe: number
  /** 1-based DMX channel (1..512). */
  readonly channel: number
  /** Safe DMX byte value written during blackout / watchdog timeout. */
  readonly offValue: number
}

const VALID_ID = /^[a-z0-9][a-z0-9_-]*$/i

function assertChoice<T extends string>(value: Ast | undefined, choices: readonly T[], label: string): T {
  if (typeof value !== 'string' || !choices.includes(value as T)) {
    throw new LispError(`${label} must be one of ${choices.join(', ')}.`)
  }
  return value as T
}

function assertInt(value: Ast | undefined, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new LispError(`${label} must be an integer between ${min} and ${max}.`)
  }
  return value
}

function assertUnitNumber(value: Ast | undefined, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new LispError(`${label} must be a number between ${min} and ${max}.`)
  }
  return value
}

function assertByteList(value: Ast | undefined, label: string): number[] {
  if (!value || !isList(value) || value.length === 0 || value.length > 64) {
    throw new LispError(`${label} must be a list of 1 to 64 DMX values (0..255).`)
  }
  return value.map((entry, idx) => assertInt(entry, 0, 255, `${label}[${idx}]`))
}

function assertId(value: Ast | undefined, kind: string): string {
  if (typeof value !== 'string' || !VALID_ID.test(value)) {
    throw new LispError(`Each ${kind} needs a valid identifier name.`)
  }
  return value
}

export function pixelBarChannelCount(bar: Pick<PixelBarFixture, 'pixels' | 'master'>): number {
  return bar.pixels * 3 + (bar.master === 'none' ? 0 : 1)
}

function takeNamed(named: Map<string, Ast>, key: string): Ast | undefined {
  const value = named.get(key)
  named.delete(key)
  return value
}

function parsePixelBar(items: readonly Ast[]): PixelBarFixture {
  const { plain, named } = splitArguments(items)
  const id = assertId(plain.shift(), 'pixel-bar')
  if (plain.length > 0) throw new LispError(`pixel-bar "${id}" has unexpected positional arguments.`)

  const universe = assertInt(takeNamed(named, 'universe') ?? 1, 1, MAX_DMX_UNIVERSE, `pixel-bar "${id}" :universe`)
  const address = assertInt(takeNamed(named, 'address'), 1, DMX_UNIVERSE_CHANNELS, `pixel-bar "${id}" :address`)
  const pixels = assertInt(takeNamed(named, 'pixels') ?? 40, 1, 170, `pixel-bar "${id}" :pixels`)
  const master = assertChoice(
    takeNamed(named, 'master') ?? 'first',
    PIXEL_BAR_MASTER_MODES,
    `pixel-bar "${id}" :master`,
  )
  const masterValue = assertInt(takeNamed(named, 'master-value') ?? 255, 0, 255, `pixel-bar "${id}" :master-value`)

  if (named.size > 0) {
    throw new LispError(`pixel-bar "${id}" has unknown option :${[...named.keys()][0]}.`)
  }

  const count = pixelBarChannelCount({ pixels, master })
  if (address + count - 1 > DMX_UNIVERSE_CHANNELS) {
    throw new LispError(
      `pixel-bar "${id}" exceeds 512 channels (address ${address} + ${count} channels = ${address + count - 1}).`,
    )
  }

  return { kind: 'pixel-bar', id, universe, address, pixels, master, masterValue }
}

function parseRgbPar(items: readonly Ast[]): RgbParFixture {
  const { plain, named } = splitArguments(items)
  const id = assertId(plain.shift(), 'rgb-par')
  if (plain.length > 0) throw new LispError(`rgb-par "${id}" has unexpected positional arguments.`)

  const universe = assertInt(takeNamed(named, 'universe') ?? 1, 1, MAX_DMX_UNIVERSE, `rgb-par "${id}" :universe`)
  const address = assertInt(takeNamed(named, 'address'), 1, DMX_UNIVERSE_CHANNELS - 2, `rgb-par "${id}" :address`)
  const role = assertChoice(takeNamed(named, 'role') ?? 'accent', PAR_ROLES, `rgb-par "${id}" :role`)
  const band = assertChoice(takeNamed(named, 'band') ?? 'energy', PAR_BANDS, `rgb-par "${id}" :band`)

  if (named.size > 0) {
    throw new LispError(`rgb-par "${id}" has unknown option :${[...named.keys()][0]}.`)
  }

  return { kind: 'rgb-par', id, universe, address, role, band }
}

function parseLaser(items: readonly Ast[]): LaserFixture {
  const { plain, named } = splitArguments(items)
  const id = assertId(plain.shift(), 'laser')
  if (plain.length > 0) throw new LispError(`laser "${id}" has unexpected positional arguments.`)

  const universe = assertInt(takeNamed(named, 'universe') ?? 2, 1, MAX_DMX_UNIVERSE, `laser "${id}" :universe`)
  const address = assertInt(takeNamed(named, 'address'), 1, DMX_UNIVERSE_CHANNELS, `laser "${id}" :address`)
  const modeCh = assertInt(takeNamed(named, 'mode-ch') ?? 1, 1, 64, `laser "${id}" :mode-ch`)
  const offVal = assertInt(takeNamed(named, 'off-val') ?? 0, 0, 255, `laser "${id}" :off-val`)
  const activeVal = assertInt(takeNamed(named, 'active-val') ?? 128, 0, 255, `laser "${id}" :active-val`)
  const patternCh = assertInt(takeNamed(named, 'pattern-ch') ?? 2, 1, 64, `laser "${id}" :pattern-ch`)
  const patterns = assertByteList(takeNamed(named, 'patterns'), `laser "${id}" :patterns`)
  const colorCh = assertInt(takeNamed(named, 'color-ch') ?? 3, 1, 64, `laser "${id}" :color-ch`)
  const colors = assertByteList(takeNamed(named, 'colors'), `laser "${id}" :colors`)
  const rawIntensityCh = takeNamed(named, 'intensity-ch')
  const intensityCh =
    rawIntensityCh === undefined ? undefined : assertInt(rawIntensityCh, 1, 64, `laser "${id}" :intensity-ch`)
  const minEnergy = assertUnitNumber(takeNamed(named, 'min-energy') ?? 0.18, 0, 1, `laser "${id}" :min-energy`)
  const maxRef = Math.max(modeCh, patternCh, colorCh, intensityCh ?? 0)
  const rawChannels = takeNamed(named, 'channels')
  const channels = rawChannels === undefined ? maxRef : assertInt(rawChannels, maxRef, 64, `laser "${id}" :channels`)

  if (named.size > 0) {
    throw new LispError(`laser "${id}" has unknown option :${[...named.keys()][0]}.`)
  }

  const usedOffsets = [modeCh, patternCh, colorCh, ...(intensityCh === undefined ? [] : [intensityCh])]
  if (new Set(usedOffsets).size !== usedOffsets.length) {
    throw new LispError(`laser "${id}" channels (:mode-ch, :pattern-ch, :color-ch, :intensity-ch) must be distinct.`)
  }
  if (address + channels - 1 > DMX_UNIVERSE_CHANNELS) {
    throw new LispError(
      `laser "${id}" exceeds 512 channels (address ${address} + ${channels} channels = ${address + channels - 1}).`,
    )
  }

  return {
    kind: 'laser',
    id,
    universe,
    address,
    channels,
    modeCh,
    offVal,
    activeVal,
    patternCh,
    patterns,
    colorCh,
    colors,
    ...(intensityCh === undefined ? {} : { intensityCh }),
    minEnergy,
  }
}

function parseTrigger(items: readonly Ast[]): TriggerFixture {
  const { plain, named } = splitArguments(items)
  const id = assertId(plain.shift(), 'trigger')
  if (plain.length > 0) throw new LispError(`trigger "${id}" has unexpected positional arguments.`)

  const universe = assertInt(takeNamed(named, 'universe') ?? 2, 1, MAX_DMX_UNIVERSE, `trigger "${id}" :universe`)
  const address = assertInt(takeNamed(named, 'address'), 1, DMX_UNIVERSE_CHANNELS, `trigger "${id}" :address`)
  const source = assertChoice(takeNamed(named, 'source') ?? 'kick', TRIGGER_SOURCES, `trigger "${id}" :source`)

  if (named.size > 0) {
    throw new LispError(`trigger "${id}" has unknown option :${[...named.keys()][0]}.`)
  }

  return { kind: 'trigger', id, universe, address, source }
}

/** Validates channel uniqueness and fixture IDs across a complete DMX patch. */
export function validateDmxPatch(patch: DmxPatch): DmxPatch {
  assertInt(patch.fps, 1, 44, ':fps')
  assertChoice(patch.layout, DMX_BAR_LAYOUTS, ':layout')

  const seenIds = new Set<string>()
  const occupied = new Map<string, string>()

  const claim = (id: string, universe: number, start: number, length: number): void => {
    if (seenIds.has(id)) throw new LispError(`Duplicate DMX fixture id "${id}".`)
    seenIds.add(id)
    if (universe < 1 || universe > MAX_DMX_UNIVERSE || !Number.isInteger(universe)) {
      throw new LispError(`Fixture "${id}" has invalid universe ${universe}.`)
    }
    if (start < 1 || length < 1 || start + length - 1 > DMX_UNIVERSE_CHANNELS) {
      throw new LispError(`Fixture "${id}" channels ${start}..${start + length - 1} exceed 1..512.`)
    }
    for (let ch = start; ch < start + length; ch++) {
      const key = `${universe}:${ch}`
      const existing = occupied.get(key)
      if (existing !== undefined) {
        throw new LispError(
          `DMX channel overlap on universe ${universe} channel ${ch} between "${existing}" and "${id}".`,
        )
      }
      occupied.set(key, id)
    }
  }

  for (const bar of patch.pixelBars) {
    claim(bar.id, bar.universe, bar.address, pixelBarChannelCount(bar))
  }
  for (const par of patch.rgbPars) {
    claim(par.id, par.universe, par.address, 3)
  }
  for (const laser of patch.lasers) {
    claim(laser.id, laser.universe, laser.address, laser.channels)
  }
  for (const trigger of patch.triggers) {
    claim(trigger.id, trigger.universe, trigger.address, 1)
  }

  return patch
}

/** Parses and validates a `content/dmx.pal` AST or source string into a `DmxPatch`. */
export function parseDmxPatch(source: string | Ast): DmxPatch {
  const form = typeof source === 'string' ? parse(source) : source
  if (!isList(form) || form[0] !== 'dmx') {
    throw new LispError('A DMX patch must start with (dmx ...).')
  }

  let fps = 35
  let layout: DmxBarLayout = 'strip-160'
  let seenFps = false
  let seenLayout = false
  const pixelBars: PixelBarFixture[] = []
  const rgbPars: RgbParFixture[] = []
  const lasers: LaserFixture[] = []
  const triggers: TriggerFixture[] = []

  const items = form.slice(1)
  for (let i = 0; i < items.length; i++) {
    const entry = items[i]!
    // Support inline top-level options: `(dmx :fps 35 :layout strip-160 ...)`
    if (typeof entry === 'string' && entry.startsWith(':')) {
      const value = items[i + 1]
      if (value === undefined) throw new LispError(`"${entry}" has no value after it.`)
      i += 1
      if (entry === ':fps') {
        if (seenFps) throw new LispError('":fps" occurs twice. Keep one value.')
        fps = assertInt(value, 1, 44, ':fps')
        seenFps = true
      } else if (entry === ':layout') {
        if (seenLayout) throw new LispError('":layout" occurs twice. Keep one value.')
        layout = assertChoice(value, DMX_BAR_LAYOUTS, ':layout')
        seenLayout = true
      } else {
        throw new LispError(`Unknown DMX option "${entry}".`)
      }
      continue
    }

    if (!isList(entry) || typeof entry[0] !== 'string') {
      throw new LispError('Each item inside (dmx ...) must be a form such as (:fps 35) or (pixel-bar ...).')
    }

    const [head, ...rest] = entry
    switch (head) {
      case ':fps':
        if (rest.length !== 1) throw new LispError('(:fps <number>) takes one value.')
        if (seenFps) throw new LispError('":fps" occurs twice. Keep one value.')
        fps = assertInt(rest[0], 1, 44, ':fps')
        seenFps = true
        break
      case ':layout':
        if (rest.length !== 1) throw new LispError('(:layout <mode>) takes one value.')
        if (seenLayout) throw new LispError('":layout" occurs twice. Keep one value.')
        layout = assertChoice(rest[0], DMX_BAR_LAYOUTS, ':layout')
        seenLayout = true
        break
      case 'pixel-bar':
        pixelBars.push(parsePixelBar(rest))
        break
      case 'rgb-par':
        rgbPars.push(parseRgbPar(rest))
        break
      case 'laser':
        lasers.push(parseLaser(rest))
        break
      case 'trigger':
        triggers.push(parseTrigger(rest))
        break
      default:
        throw new LispError(`Unknown DMX form "${head}".`)
    }
  }

  return validateDmxPatch({ fps, layout, pixelBars, rgbPars, lasers, triggers })
}

/** Returns the sorted unique 1-based universes referenced by a DMX patch. */
export function getPatchUniverses(patch: DmxPatch): number[] {
  const universes = new Set<number>()
  for (const bar of patch.pixelBars) universes.add(bar.universe)
  for (const par of patch.rgbPars) universes.add(par.universe)
  for (const laser of patch.lasers) universes.add(laser.universe)
  for (const trigger of patch.triggers) universes.add(trigger.universe)
  return [...universes].toSorted((a, b) => a - b)
}

/** Extracts absolute 1-based laser safety blanking channels for the UDP bridge watchdog. */
export function getLaserSafetyChannels(patch: DmxPatch): LaserSafetyChannel[] {
  return patch.lasers.map((laser) => ({
    universe: laser.universe,
    channel: laser.address + laser.modeCh - 1,
    offValue: laser.offVal,
  }))
}

/** Formats a `DmxPatch` back into clean, human-editable `content/dmx.pal` Lisp source. */
export function formatDmxPatch(patch: DmxPatch): string {
  validateDmxPatch(patch)
  const lines: string[] = ['(dmx', `  (:fps ${patch.fps})`, `  (:layout ${patch.layout})`]

  for (const bar of patch.pixelBars) {
    lines.push(
      `  (pixel-bar ${bar.id} :universe ${bar.universe} :address ${bar.address} :pixels ${bar.pixels} :master ${bar.master} :master-value ${bar.masterValue})`,
    )
  }
  for (const par of patch.rgbPars) {
    lines.push(
      `  (rgb-par ${par.id} :universe ${par.universe} :address ${par.address} :role ${par.role} :band ${par.band})`,
    )
  }
  for (const laser of patch.lasers) {
    const parts = [
      `  (laser ${laser.id}`,
      `:universe ${laser.universe}`,
      `:address ${laser.address}`,
      `:channels ${laser.channels}`,
      `:mode-ch ${laser.modeCh}`,
      `:off-val ${laser.offVal}`,
      `:active-val ${laser.activeVal}`,
      `:pattern-ch ${laser.patternCh}`,
      `:patterns (${laser.patterns.join(' ')})`,
      `:color-ch ${laser.colorCh}`,
      `:colors (${laser.colors.join(' ')})`,
    ]
    if (laser.intensityCh !== undefined) parts.push(`:intensity-ch ${laser.intensityCh}`)
    parts.push(`:min-energy ${laser.minEnergy})`)
    lines.push(parts.join(' '))
  }
  for (const trigger of patch.triggers) {
    lines.push(
      `  (trigger ${trigger.id} :universe ${trigger.universe} :address ${trigger.address} :source ${trigger.source})`,
    )
  }

  lines.push(')')
  return lines.join('\n')
}

/**
 * Built-in default NYE Rave rig preset for Christiaan's Windows + QLC+ setup:
 * - Universe 1: 4 x 40-pixel RGB LED Bars (121 ch each = 484 ch) + 8 x 3-ch RGB PARs (24 ch) = 508 ch
 * - Universe 2: 1 x safety-gated 4-color DMX Laser Scanner (ch 1..12) + 1 x QLC+ drop trigger (ch 20)
 */
export const CHRISTIAAN_NYE_PATCH: DmxPatch = validateDmxPatch({
  fps: 35,
  layout: 'strip-160',
  pixelBars: [
    { kind: 'pixel-bar', id: 'bar1', universe: 1, address: 1, pixels: 40, master: 'first', masterValue: 255 },
    { kind: 'pixel-bar', id: 'bar2', universe: 1, address: 122, pixels: 40, master: 'first', masterValue: 255 },
    { kind: 'pixel-bar', id: 'bar3', universe: 1, address: 243, pixels: 40, master: 'first', masterValue: 255 },
    { kind: 'pixel-bar', id: 'bar4', universe: 1, address: 364, pixels: 40, master: 'first', masterValue: 255 },
  ],
  rgbPars: [
    { kind: 'rgb-par', id: 'par1', universe: 1, address: 485, role: 'shadow', band: 'low' },
    { kind: 'rgb-par', id: 'par2', universe: 1, address: 488, role: 'body', band: 'kick' },
    { kind: 'rgb-par', id: 'par3', universe: 1, address: 491, role: 'accent', band: 'mid' },
    { kind: 'rgb-par', id: 'par4', universe: 1, address: 494, role: 'highlight', band: 'high' },
    { kind: 'rgb-par', id: 'par5', universe: 1, address: 497, role: 'body', band: 'low' },
    { kind: 'rgb-par', id: 'par6', universe: 1, address: 500, role: 'accent', band: 'kick' },
    { kind: 'rgb-par', id: 'par7', universe: 1, address: 503, role: 'highlight', band: 'mid' },
    { kind: 'rgb-par', id: 'par8', universe: 1, address: 506, role: 'accent', band: 'energy' },
  ],
  lasers: [
    {
      kind: 'laser',
      id: 'main',
      universe: 2,
      address: 1,
      channels: 12,
      modeCh: 1,
      offVal: 0,
      activeVal: 128,
      patternCh: 2,
      patterns: [10, 25, 40, 60, 80],
      colorCh: 3,
      colors: [0, 32, 64, 96, 128],
      minEnergy: 0.18,
    },
  ],
  triggers: [{ kind: 'trigger', id: 'qlc-drop', universe: 2, address: 20, source: 'kick' }],
})
