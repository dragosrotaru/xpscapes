import {
  isList,
  isText,
  LispError,
  parse,
  print,
  showNumber,
  splitArguments,
  type Ast,
} from '@xpscapes/scape-core/lisp/parse'

export type MidiCurve = 'linear' | 'exp' | 'log'
export type NoteMode = 'trigger' | 'hold' | 'toggle'

export const BUILTIN_ACTIONS = [
  'strobe',
  'blackout',
  'rise',
  'tap',
  'resync',
  'next-scene',
  'prev-scene',
  'dmx-dimmer',
  'dmx-blackout',
  'dmx-strobe',
  'laser-arm',
  'input-gain',
  'onset-sens',
] as const

export type BuiltinAction = (typeof BUILTIN_ACTIONS)[number]

const CONTINUOUS_ACTIONS: ReadonlySet<string> = new Set(['dmx-dimmer', 'input-gain', 'onset-sens'])
const HOLD_ACTIONS: ReadonlySet<string> = new Set(['strobe', 'rise'])
const TOGGLE_ACTIONS: ReadonlySet<string> = new Set(['blackout', 'dmx-blackout', 'dmx-strobe', 'laser-arm'])
const BUILTIN_SET: ReadonlySet<string> = new Set(BUILTIN_ACTIONS)
const CURVES: ReadonlySet<string> = new Set(['linear', 'exp', 'log'])
const NOTE_MODES: ReadonlySet<string> = new Set(['trigger', 'hold', 'toggle'])

export type CcBinding = {
  kind: 'cc'
  /** MIDI channel 1..16, or 0 for omni (any channel). */
  channel: number
  /** CC number 0..127. */
  number: number
  /** Content entry (`look/intensity`, `tempo`), built-in action (`input-gain`), or nested control ID (`picture#/1:eye`). */
  target: string
  /** True when `target` addresses a nested control inside a form (formatted as a quoted string in Pal Lisp). */
  nested: boolean
  min: number
  max: number
  curve: MidiCurve
  invert: boolean
  pickup: boolean
  device?: string
}

export type NoteBinding = {
  kind: 'note'
  /** MIDI channel 1..16, or 0 for omni (any channel). */
  channel: number
  /** MIDI note number 0..127. */
  number: number
  scene?: string
  palette?: string
  action?: string
  mode: NoteMode
  device?: string
}

export type MidiBinding = CcBinding | NoteBinding

export type MidiMap = {
  bindings: MidiBinding[]
}

export type MidiPacket =
  | { kind: 'cc'; channel: number; number: number; value: number; norm: number }
  | { kind: 'noteon'; channel: number; number: number; velocity: number; norm: number }
  | { kind: 'noteoff'; channel: number; number: number; velocity: number; norm: number }

export type ScaleOptions = {
  min: number
  max: number
  curve?: MidiCurve
  invert?: boolean
}

export type NestedTarget = {
  entry: string
  block: string
  key: string
}

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))

export function isBuiltinAction(name: string): name is BuiltinAction {
  return BUILTIN_SET.has(name)
}

export function isContinuousAction(name: string): boolean {
  return CONTINUOUS_ACTIONS.has(name)
}

export function isNestedTarget(target: string): boolean {
  return target.includes('#')
}

export function defaultNoteModeForAction(action: string): NoteMode {
  if (HOLD_ACTIONS.has(action)) return 'hold'
  if (TOGGLE_ACTIONS.has(action)) return 'toggle'
  return 'trigger'
}

/** Parses a nested control ID such as `picture#/1:eye` or `scene/mosaic#/2/1:panels`. */
export function parseNestedTarget(target: string): NestedTarget | null {
  const hash = target.indexOf('#')
  if (hash <= 0) return null
  const colon = target.lastIndexOf(':')
  if (colon <= hash || colon === target.length - 1) return null
  const entry = target.slice(0, hash)
  const block = target.slice(hash + 1, colon)
  const key = target.slice(colon + 1)
  if (!entry || !key) return null
  return { entry, block, key }
}

/**
 * Decodes a raw 3-byte MIDI channel voice message (CC, Note On, Note Off).
 * Note On with velocity 0 is normalized to `noteoff` per the MIDI 1.0 specification.
 */
export function decodeMidiPacket(data: Uint8Array | readonly number[]): MidiPacket | null {
  if (data.length < 3) return null
  const status = data[0]!
  if (status < 0x80 || status >= 0xf0) return null
  const type = status & 0xf0
  const channel = (status & 0x0f) + 1
  const number = data[1]! & 0x7f
  const value = data[2]! & 0x7f

  if (type === 0xb0) {
    return { kind: 'cc', channel, number, value, norm: value / 127 }
  }
  if (type === 0x90) {
    if (value === 0) return { kind: 'noteoff', channel, number, velocity: 0, norm: 0 }
    return { kind: 'noteon', channel, number, velocity: value, norm: value / 127 }
  }
  if (type === 0x80) {
    return { kind: 'noteoff', channel, number, velocity: value, norm: 0 }
  }
  return null
}

/** Maps a normalized MIDI value (`0..1`) through invert, response curve, and `[min, max]`. */
export function scaleValue(norm: number, opts: ScaleOptions): number {
  let t = clamp(norm, 0, 1)
  if (opts.invert) t = 1 - t
  const curve = opts.curve ?? 'linear'
  if (curve === 'exp') t = t * t
  else if (curve === 'log') t = Math.sqrt(t)
  return opts.min + (opts.max - opts.min) * t
}

/** Inverse of `scaleValue`: maps a parameter value in `[min, max]` back to normalized `0..1` space. */
export function unscaleValue(value: number, opts: ScaleOptions): number {
  const span = opts.max - opts.min
  if (!Number.isFinite(span) || Math.abs(span) < 1e-12) return 0
  let t = clamp((value - opts.min) / span, 0, 1)
  const curve = opts.curve ?? 'linear'
  if (curve === 'exp') t = Math.sqrt(t)
  else if (curve === 'log') t = t * t
  if (opts.invert) t = 1 - t
  return clamp(t, 0, 1)
}

type PickupEntry = {
  caught: boolean
  lastNorm: number | null
  lastTargetNorm: number | null
}

/**
 * Soft-pickup (takeover) tracker for hardware knobs/faders.
 * Prevents sudden value jumps when the software parameter changed since the hardware control last moved.
 */
export class PickupTracker {
  private readonly entries = new Map<string, PickupEntry>()

  constructor(readonly tolerance = 0.03) {}

  accept(key: string, incomingNorm: number, currentTargetNorm: number): boolean {
    const incoming = clamp(incomingNorm, 0, 1)
    const target = clamp(currentTargetNorm, 0, 1)
    let entry = this.entries.get(key)
    if (!entry) {
      entry = { caught: false, lastNorm: null, lastTargetNorm: null }
      this.entries.set(key, entry)
    }

    // If the software parameter moved externally since our last write, release catch until hardware meets it again.
    if (entry.caught && entry.lastTargetNorm !== null && Math.abs(target - entry.lastTargetNorm) > this.tolerance) {
      entry.caught = false
    }

    if (!entry.caught) {
      const withinTolerance = Math.abs(incoming - target) <= this.tolerance
      const crossed =
        entry.lastNorm !== null &&
        ((entry.lastNorm <= target && incoming >= target) || (entry.lastNorm >= target && incoming <= target))
      entry.lastNorm = incoming
      if (!withinTolerance && !crossed) return false
      entry.caught = true
    } else {
      entry.lastNorm = incoming
    }

    entry.lastTargetNorm = incoming
    return true
  }

  isCaught(key: string): boolean {
    return this.entries.get(key)?.caught ?? false
  }

  reset(key?: string): void {
    if (key === undefined) this.entries.clear()
    else this.entries.delete(key)
  }
}

function readInt(ast: Ast | undefined, min: number, max: number, label: string): number {
  if (typeof ast !== 'number' || !Number.isInteger(ast) || ast < min || ast > max) {
    throw new LispError(`${label} must be an integer from ${min} to ${max}.`)
  }
  return ast
}

function readNumber(ast: Ast | undefined, fallback: number, label: string): number {
  if (ast === undefined) return fallback
  if (typeof ast !== 'number' || !Number.isFinite(ast)) {
    throw new LispError(`${label} must be a finite number.`)
  }
  return ast
}

function readFlag(ast: Ast | undefined, fallback: boolean, label: string): boolean {
  if (ast === undefined) return fallback
  if (typeof ast === 'number') return ast > 0.5
  if (ast === 'true' || ast === 'on') return true
  if (ast === 'false' || ast === 'off') return false
  throw new LispError(`${label} must be 0 or 1.`)
}

function readWordOrText(ast: Ast | undefined, label: string): string {
  if (typeof ast === 'string' && ast.length > 0) return ast
  if (ast !== undefined && isText(ast) && ast.text.length > 0) return ast.text
  throw new LispError(`${label} must be a word or text.`)
}

function readOptionalDevice(ast: Ast | undefined): string | undefined {
  if (ast === undefined) return undefined
  if (isText(ast)) return ast.text.trim() || undefined
  if (typeof ast === 'string') return ast.trim() || undefined
  throw new LispError(':device must be text in quotes.')
}

function parseCcEntry(entry: readonly Ast[]): CcBinding {
  if (entry.length < 4) throw new LispError('(cc ...) needs channel, number, and target.')
  const channel = readInt(entry[1], 0, 16, 'cc channel')
  const number = readInt(entry[2], 0, 127, 'cc number')
  const rawTarget = entry[3]
  const target = readWordOrText(rawTarget, 'cc target')
  const nested = (rawTarget !== undefined && isText(rawTarget)) || isNestedTarget(target)

  const { plain, named } = splitArguments(entry.slice(4))
  if (plain.length > 0) throw new LispError('(cc ...) has unexpected extra arguments.')

  const min = readNumber(named.get('min'), 0, ':min')
  const max = readNumber(named.get('max'), 1, ':max')
  const rawCurve = named.get('curve')
  let curve: MidiCurve = 'linear'
  if (rawCurve !== undefined) {
    if (typeof rawCurve !== 'string' || !CURVES.has(rawCurve)) {
      throw new LispError(':curve must be linear, exp, or log.')
    }
    curve = rawCurve as MidiCurve
  }
  const invert = readFlag(named.get('invert'), false, ':invert')
  const pickup = readFlag(named.get('pickup'), false, ':pickup')
  const device = readOptionalDevice(named.get('device'))

  return {
    kind: 'cc',
    channel,
    number,
    target,
    nested,
    min,
    max,
    curve,
    invert,
    pickup,
    ...(device ? { device } : {}),
  }
}

function parseNoteEntry(entry: readonly Ast[]): NoteBinding {
  if (entry.length < 5) throw new LispError('(note ...) needs channel, number, and :scene, :palette, or :action.')
  const channel = readInt(entry[1], 0, 16, 'note channel')
  const number = readInt(entry[2], 0, 127, 'note number')
  const { plain, named } = splitArguments(entry.slice(3))
  if (plain.length > 0) throw new LispError('(note ...) has unexpected extra arguments.')

  const rawScene = named.get('scene')
  const rawPalette = named.get('palette')
  const rawAction = named.get('action')
  const targetCount =
    Number(rawScene !== undefined) + Number(rawPalette !== undefined) + Number(rawAction !== undefined)
  if (targetCount !== 1) {
    throw new LispError('(note ...) must specify exactly one of :scene, :palette, or :action.')
  }

  const scene = rawScene !== undefined ? readWordOrText(rawScene, ':scene') : undefined
  const palette =
    rawPalette !== undefined ? readWordOrText(rawPalette, ':palette').replace(/^palette\//, '') : undefined
  const action = rawAction !== undefined ? readWordOrText(rawAction, ':action') : undefined

  const rawMode = named.get('mode')
  let mode: NoteMode = action ? defaultNoteModeForAction(action) : 'trigger'
  if (rawMode !== undefined) {
    if (typeof rawMode !== 'string' || !NOTE_MODES.has(rawMode)) {
      throw new LispError(':mode must be trigger, hold, or toggle.')
    }
    mode = rawMode as NoteMode
  }

  const device = readOptionalDevice(named.get('device'))
  return {
    kind: 'note',
    channel,
    number,
    ...(scene ? { scene } : {}),
    ...(palette ? { palette } : {}),
    ...(action ? { action } : {}),
    mode,
    ...(device ? { device } : {}),
  }
}

/** Parses `content/midi.pal` (either source text or pre-parsed Pal AST). */
export function parseMidiMap(input: string | Ast): MidiMap {
  const ast = typeof input === 'string' ? parse(input) : input
  if (!isList(ast) || ast[0] !== 'midi') {
    throw new LispError('content/midi.pal must start with (midi ...).')
  }
  const bindings: MidiBinding[] = []
  for (let i = 1; i < ast.length; i++) {
    const item = ast[i]!
    if (!isList(item) || typeof item[0] !== 'string') {
      throw new LispError('Each entry in (midi ...) must be (cc ...) or (note ...).')
    }
    if (item[0] === 'cc') bindings.push(parseCcEntry(item))
    else if (item[0] === 'note') bindings.push(parseNoteEntry(item))
    else throw new LispError(`Unknown MIDI binding form "${item[0]}". Expected cc or note.`)
  }
  return { bindings }
}

function formatCcTarget(binding: CcBinding): string {
  const needsQuotes =
    binding.nested || isNestedTarget(binding.target) || binding.target.includes(':') || /[\s()";]/.test(binding.target)
  return needsQuotes ? print({ text: binding.target }) : binding.target
}

/**
 * Formats a `MidiMap` into Language 2 Pal Lisp for `content/midi.pal`.
 * - Content paths (`look/intensity`, `scene/mosaic`) stay bare symbols so `inspect()` tracks real dependencies.
 * - Built-in actions (`strobe`, `input-gain`) have no `/` so `inspect()` never flags them as missing entries.
 * - Nested control IDs (`"picture#/1:eye"`) are quoted strings so `inspect()` validates with zero errors.
 */
export function formatMidiMap(map: MidiMap): string {
  if (map.bindings.length === 0) return '(midi)'
  const lines = map.bindings.map((binding) => {
    if (binding.kind === 'cc') {
      const parts = [
        'cc',
        String(binding.channel),
        String(binding.number),
        formatCcTarget(binding),
        ':min',
        showNumber(binding.min),
        ':max',
        showNumber(binding.max),
        ':curve',
        binding.curve,
        ':invert',
        binding.invert ? '1' : '0',
        ':pickup',
        binding.pickup ? '1' : '0',
      ]
      if (binding.device) parts.push(':device', print({ text: binding.device }))
      return `  (${parts.join(' ')})`
    }
    const parts = ['note', String(binding.channel), String(binding.number)]
    if (binding.scene) parts.push(':scene', binding.scene)
    else if (binding.palette) parts.push(':palette', binding.palette.replace(/^palette\//, ''))
    else if (binding.action) parts.push(':action', binding.action, ':mode', binding.mode)
    if (binding.device) parts.push(':device', print({ text: binding.device }))
    return `  (${parts.join(' ')})`
  })
  return `(midi\n${lines.join('\n')})`
}

export function bindingKey(binding: Pick<MidiBinding, 'kind' | 'channel' | 'number' | 'device'>): string {
  return `${binding.kind}:${binding.device ?? '*'}:${binding.channel}:${binding.number}`
}

/** Adds a binding or replaces any existing binding on the same (kind, channel, number, device). */
export function upsertBinding(map: MidiMap, binding: MidiBinding): MidiMap {
  const key = bindingKey(binding)
  const index = map.bindings.findIndex((item) => bindingKey(item) === key)
  if (index < 0) return { bindings: [...map.bindings, binding] }
  const next = [...map.bindings]
  next[index] = binding
  return { bindings: next }
}

export function removeBinding(map: MidiMap, index: number): MidiMap {
  if (index < 0 || index >= map.bindings.length) return map
  return { bindings: map.bindings.filter((_, i) => i !== index) }
}

export function matchBindings(map: MidiMap, packet: MidiPacket, deviceName?: string): MidiBinding[] {
  const wantKind = packet.kind === 'cc' ? 'cc' : 'note'
  return map.bindings.filter((binding) => {
    if (binding.kind !== wantKind) return false
    if (binding.channel !== 0 && binding.channel !== packet.channel) return false
    if (binding.number !== packet.number) return false
    if (binding.device && binding.device !== deviceName) return false
    return true
  })
}

export type MidiDispatchHost = {
  /** Reads the current numeric value for a CC target (for soft-pickup comparison). Return `undefined` if unknown. */
  readCcValue: (binding: CcBinding) => number | undefined
  /** Applies a scaled CC value to an entry, nested control, or continuous built-in action. */
  writeCcValue: (binding: CcBinding, value: number) => void
  /** Selects a scene entry (`scene/...`). */
  selectScene: (scene: string) => void
  /** Selects a palette leaf (`wine`). */
  selectPalette: (palette: string) => void
  /** Reads current boolean state of a toggleable action (`blackout`, `dmx-blackout`, etc.). */
  readActionState: (action: string) => boolean
  /** Runs a built-in action (`strobe`, `blackout`, `rise`, `tap`, `resync`, `next-scene`, etc.). */
  runAction: (action: string, active: boolean, mode: NoteMode) => void
}

/**
 * Pure dispatcher: matches an incoming MIDI packet against `map`, enforces soft-pickup on CC bindings,
 * scales values, handles hold/toggle/trigger note semantics, and calls `host`.
 * Returns the number of bindings that fired.
 */
export function dispatchMidiPacket(
  map: MidiMap,
  packet: MidiPacket,
  host: MidiDispatchHost,
  pickup: PickupTracker,
  deviceName?: string,
): number {
  const matched = matchBindings(map, packet, deviceName)
  let fired = 0

  for (const binding of matched) {
    if (binding.kind === 'cc' && packet.kind === 'cc') {
      if (binding.pickup) {
        const current = host.readCcValue(binding)
        if (current !== undefined) {
          const currentNorm = unscaleValue(current, binding)
          if (!pickup.accept(bindingKey(binding), packet.norm, currentNorm)) continue
        }
      }
      const value = scaleValue(packet.norm, binding)
      host.writeCcValue(binding, value)
      fired += 1
    } else if (binding.kind === 'note' && packet.kind !== 'cc') {
      if (binding.scene) {
        if (packet.kind === 'noteon') {
          host.selectScene(binding.scene)
          fired += 1
        }
      } else if (binding.palette) {
        if (packet.kind === 'noteon') {
          host.selectPalette(binding.palette)
          fired += 1
        }
      } else if (binding.action) {
        if (binding.mode === 'hold') {
          host.runAction(binding.action, packet.kind === 'noteon', 'hold')
          fired += 1
        } else if (binding.mode === 'toggle') {
          if (packet.kind === 'noteon') {
            host.runAction(binding.action, !host.readActionState(binding.action), 'toggle')
            fired += 1
          }
        } else if (packet.kind === 'noteon') {
          host.runAction(binding.action, true, 'trigger')
          fired += 1
        }
      }
    }
  }

  return fired
}
