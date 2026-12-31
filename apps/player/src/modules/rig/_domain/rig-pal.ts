/**
 * Pure declarative `content/rig.pal` parser, canonical serializer, immutable patch helpers,
 * built-in live source catalogue, and CHOP processor metadata.
 *
 * Strictly pure TypeScript: zero DOM, zero I/O, zero `localStorage`.
 */

import { SIGNAL_OPS, type SignalOpId } from '@xpscapes/plugins/signals'
import { isList, isText, parse, print, splitArguments, type Ast } from '@xpscapes/scape-core/lisp/parse'

export type RigOpParamValue = number | boolean | string | readonly (number | string)[]

export type RigOpSpec = {
  readonly op: SignalOpId
  readonly params: Readonly<Record<string, RigOpParamValue>>
}

export type RigPatch = {
  readonly id: string
  readonly from: string
  readonly to: string
  readonly enabled: boolean
  /** Optional weighting multiplier when routing into a target (defaults to `1`). */
  readonly weight?: number
  readonly ops: readonly RigOpSpec[]
}

export type RigPatchInput = {
  readonly id?: string
  readonly from: string
  readonly to: string
  readonly enabled?: boolean
  readonly weight?: number
  readonly ops?: readonly RigOpSpec[]
}

export type RigDocument = {
  readonly patches: readonly RigPatch[]
  readonly errors?: readonly string[]
}

export type RigSourceGroupId = 'audio' | 'clock' | 'midi'

export type RigSourceGroup = {
  readonly id: RigSourceGroupId
  readonly label: string
}

export type RigSourceDescriptor = {
  readonly id: string
  readonly label: string
  readonly group: RigSourceGroupId
  readonly groupLabel: string
  readonly dynamic?: boolean
}

export type RigChopParamMeta = {
  readonly key: string
  readonly label: string
  readonly kind: 'number' | 'boolean' | 'enum'
  readonly default: number | boolean | string
  readonly min?: number
  readonly max?: number
  readonly step?: number
  readonly unit?: string
  readonly options?: readonly string[]
}

export type RigChopPreset = {
  readonly op: SignalOpId
  readonly label: string
  readonly shortLabel: string
  readonly description: string
  readonly defaults: Readonly<Record<string, RigOpParamValue>>
  readonly params: readonly RigChopParamMeta[]
}

export const EMPTY_RIG: RigDocument = { patches: [] }

export const RIG_SOURCE_GROUPS: readonly RigSourceGroup[] = [
  { id: 'audio', label: 'Audio Input' },
  { id: 'clock', label: 'Clock & Tempo' },
  { id: 'midi', label: 'MIDI Input' },
]

const GROUP_LABELS: Readonly<Record<RigSourceGroupId, string>> = {
  audio: 'Audio Input',
  clock: 'Clock & Tempo',
  midi: 'MIDI Input',
}

const BUILTIN_SOURCES: readonly RigSourceDescriptor[] = [
  // Audio Input
  { id: 'audio/rms', label: 'Overall Volume', group: 'audio', groupLabel: GROUP_LABELS.audio },
  { id: 'audio/low', label: 'Bass / Kick', group: 'audio', groupLabel: GROUP_LABELS.audio },
  { id: 'audio/mid', label: 'Mids', group: 'audio', groupLabel: GROUP_LABELS.audio },
  { id: 'audio/high', label: 'Highs', group: 'audio', groupLabel: GROUP_LABELS.audio },
  { id: 'audio/kick', label: 'Kick Hit', group: 'audio', groupLabel: GROUP_LABELS.audio },
  { id: 'audio/clap', label: 'Snare / Clap', group: 'audio', groupLabel: GROUP_LABELS.audio },
  { id: 'audio/hat', label: 'Hi-Hat', group: 'audio', groupLabel: GROUP_LABELS.audio },
  // Clock & Tempo
  { id: 'clock/beat', label: 'Beat Pulse', group: 'clock', groupLabel: GROUP_LABELS.clock },
  { id: 'clock/bar', label: 'Bar Sweep', group: 'clock', groupLabel: GROUP_LABELS.clock },
  { id: 'clock/bpm', label: 'Tempo BPM', group: 'clock', groupLabel: GROUP_LABELS.clock },
  // MIDI Input
  { id: 'midi/note', label: 'Note Pitch', group: 'midi', groupLabel: GROUP_LABELS.midi },
  { id: 'midi/vel', label: 'Note Velocity', group: 'midi', groupLabel: GROUP_LABELS.midi },
  { id: 'midi/cc-1', label: 'Mod Wheel (CC 1)', group: 'midi', groupLabel: GROUP_LABELS.midi },
  { id: 'midi/cc-74', label: 'Filter / Brightness (CC 74)', group: 'midi', groupLabel: GROUP_LABELS.midi },
  { id: 'midi/bend', label: 'Pitch Bend', group: 'midi', groupLabel: GROUP_LABELS.midi },
]

const BUILTIN_SOURCE_MAP: ReadonlyMap<string, RigSourceDescriptor> = new Map(BUILTIN_SOURCES.map((s) => [s.id, s]))

/** Curated human-friendly CHOP processors exposed in the Patchbay Cable Inspector. */
export const RIG_CHOP_PRESETS: readonly RigChopPreset[] = [
  {
    op: 'sig/smooth',
    label: 'Smooth',
    shortLabel: 'Smooth',
    description: 'Softens rapid jumps with separate rise and fall times.',
    defaults: { attack: 0.02, release: 0.18 },
    params: [
      { key: 'attack', label: 'Attack', kind: 'number', default: 0.02, min: 0, max: 1.5, step: 0.005, unit: 's' },
      { key: 'release', label: 'Release', kind: 'number', default: 0.18, min: 0, max: 3, step: 0.01, unit: 's' },
    ],
  },
  {
    op: 'sig/range',
    label: 'Range',
    shortLabel: 'Range',
    description: 'Maps input range onto an exact output minimum and maximum.',
    defaults: { inMin: 0, inMax: 1, outMin: 0, outMax: 1, clamp: true },
    params: [
      { key: 'outMin', label: 'Min', kind: 'number', default: 0, min: -2, max: 2, step: 0.01 },
      { key: 'outMax', label: 'Max', kind: 'number', default: 1, min: -2, max: 2, step: 0.01 },
      { key: 'inMin', label: 'In Min', kind: 'number', default: 0, min: -2, max: 2, step: 0.01 },
      { key: 'inMax', label: 'In Max', kind: 'number', default: 1, min: -2, max: 2, step: 0.01 },
      { key: 'clamp', label: 'Clamp', kind: 'boolean', default: true },
    ],
  },
  {
    op: 'sig/curve',
    label: 'Curve',
    shortLabel: 'Curve',
    description: 'Shapes response with an exponential curve or inversion.',
    defaults: { exp: 1.5, invert: false },
    params: [
      { key: 'exp', label: 'Curve', kind: 'number', default: 1.5, min: 0.1, max: 5, step: 0.05 },
      { key: 'invert', label: 'Invert', kind: 'boolean', default: false },
    ],
  },
  {
    op: 'sig/env-follow',
    label: 'Envelope Follower',
    shortLabel: 'Env Follow',
    description: 'Tracks signal amplitude with punchy attack and smooth decay.',
    defaults: { attack: 0.005, release: 0.15, gain: 1 },
    params: [
      { key: 'attack', label: 'Attack', kind: 'number', default: 0.005, min: 0, max: 0.5, step: 0.005, unit: 's' },
      { key: 'release', label: 'Release', kind: 'number', default: 0.15, min: 0, max: 2, step: 0.01, unit: 's' },
      { key: 'gain', label: 'Gain', kind: 'number', default: 1, min: 0.1, max: 4, step: 0.05 },
    ],
  },
  {
    op: 'sig/onset',
    label: 'Onset Gate',
    shortLabel: 'Onset',
    description: 'Fires a clean pulse whenever signal energy crosses a threshold.',
    defaults: { threshold: 0.35, hold: 0.05, cooldown: 0.18 },
    params: [
      { key: 'threshold', label: 'Threshold', kind: 'number', default: 0.35, min: 0.05, max: 1, step: 0.01 },
      { key: 'hold', label: 'Hold', kind: 'number', default: 0.05, min: 0, max: 0.5, step: 0.01, unit: 's' },
      { key: 'cooldown', label: 'Cooldown', kind: 'number', default: 0.18, min: 0.02, max: 1, step: 0.01, unit: 's' },
    ],
  },
  {
    op: 'sig/clamp',
    label: 'Clamp',
    shortLabel: 'Clamp',
    description: 'Limits signal output within safe lower and upper bounds.',
    defaults: { min: 0, max: 1, soft: 0 },
    params: [
      { key: 'min', label: 'Min', kind: 'number', default: 0, min: -2, max: 2, step: 0.01 },
      { key: 'max', label: 'Max', kind: 'number', default: 1, min: -2, max: 2, step: 0.01 },
      { key: 'soft', label: 'Soft Knee', kind: 'number', default: 0, min: 0, max: 1, step: 0.05 },
    ],
  },
  {
    op: 'sig/lfo',
    label: 'LFO',
    shortLabel: 'LFO',
    description: 'Generates a tempo-synced or free-running modulation wave.',
    defaults: { shape: 'sine', rate: 1, sync: true, depth: 0.5, offset: 0.5 },
    params: [
      {
        key: 'shape',
        label: 'Shape',
        kind: 'enum',
        default: 'sine',
        options: ['sine', 'tri', 'saw', 'square', 'step'],
      },
      { key: 'rate', label: 'Rate', kind: 'number', default: 1, min: 0.0625, max: 8, step: 0.0625 },
      { key: 'depth', label: 'Depth', kind: 'number', default: 0.5, min: 0, max: 1, step: 0.01 },
      { key: 'offset', label: 'Offset', kind: 'number', default: 0.5, min: 0, max: 1, step: 0.01 },
      { key: 'sync', label: 'Tempo Sync', kind: 'boolean', default: true },
    ],
  },
]

const CHOP_PRESET_MAP: ReadonlyMap<SignalOpId, RigChopPreset> = new Map(RIG_CHOP_PRESETS.map((p) => [p.op, p]))

/** Looks up the curated UI metadata for a `sig/*` processor, if available. */
export function getChopPreset(op: SignalOpId): RigChopPreset | undefined {
  return CHOP_PRESET_MAP.get(op)
}

const PARAM_KEY_ALIASES: Readonly<Record<string, string>> = {
  'in-min': 'inMin',
  'in-max': 'inMax',
  'out-min': 'outMin',
  'out-max': 'outMax',
  'min-hz': 'minHz',
  'max-hz': 'maxHz',
}

const BARE_WORD = /^[a-zA-Z][a-zA-Z0-9_/-]*$/

function isSignalOpId(name: string): name is SignalOpId {
  return Object.hasOwn(SIGNAL_OPS, name)
}

function normalizeParamKey(key: string): string {
  return PARAM_KEY_ALIASES[key] ?? key
}

function describeDynamicSource(id: string): RigSourceDescriptor | undefined {
  const existing = BUILTIN_SOURCE_MAP.get(id)
  if (existing) return existing

  if (id.startsWith('audio/ch-')) {
    const suffix = id.slice('audio/ch-'.length).replaceAll('-', '–')
    return {
      id,
      label: `Channel ${suffix}`,
      group: 'audio',
      groupLabel: GROUP_LABELS.audio,
      dynamic: true,
    }
  }
  if (id.startsWith('audio/')) {
    const suffix = titleCaseSlug(id.slice('audio/'.length))
    return {
      id,
      label: suffix,
      group: 'audio',
      groupLabel: GROUP_LABELS.audio,
      dynamic: true,
    }
  }
  if (id.startsWith('midi/cc-')) {
    const ccNum = id.slice('midi/cc-'.length)
    return {
      id,
      label: `MIDI CC ${ccNum}`,
      group: 'midi',
      groupLabel: GROUP_LABELS.midi,
      dynamic: true,
    }
  }
  if (id.startsWith('midi/')) {
    const suffix = titleCaseSlug(id.slice('midi/'.length))
    return {
      id,
      label: `MIDI ${suffix}`,
      group: 'midi',
      groupLabel: GROUP_LABELS.midi,
      dynamic: true,
    }
  }
  if (id.startsWith('clock/')) {
    const suffix = titleCaseSlug(id.slice('clock/'.length))
    return {
      id,
      label: suffix,
      group: 'clock',
      groupLabel: GROUP_LABELS.clock,
      dynamic: true,
    }
  }
  return undefined
}

function titleCaseSlug(raw: string): string {
  return raw
    .split(/[-_/]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

/**
 * Lists all built-in live sources across Audio Input, Clock & Tempo, and MIDI Input,
 * optionally merged with dynamically discovered channels (e.g. `audio/ch-1-2`, `midi/cc-16`).
 */
export function listBuiltInSources(dynamicChannels: readonly string[] = []): RigSourceDescriptor[] {
  const audio: RigSourceDescriptor[] = []
  const clock: RigSourceDescriptor[] = []
  const midi: RigSourceDescriptor[] = []
  const seen = new Set<string>()

  const push = (desc: RigSourceDescriptor) => {
    if (seen.has(desc.id)) return
    seen.add(desc.id)
    if (desc.group === 'audio') audio.push(desc)
    else if (desc.group === 'clock') clock.push(desc)
    else midi.push(desc)
  }

  for (const source of BUILTIN_SOURCES) push(source)

  for (const id of [...dynamicChannels].toSorted()) {
    if (seen.has(id)) continue
    const desc = describeDynamicSource(id)
    if (desc) push(desc)
  }

  return [...audio, ...clock, ...midi]
}

/** Returns a human-friendly display label for any source channel ID. */
export function describeSource(id: string): string {
  const desc = describeDynamicSource(id)
  if (desc) return desc.label
  return titleCaseSlug(id)
}

/** Returns a human-friendly display label and category for a Scape target entry. */
export function describeTarget(target: string): { label: string; group: string } {
  if (target === 'tempo') return { label: 'Tempo', group: 'Tempo' }
  const slash = target.indexOf('/')
  if (slash < 0) return { label: titleCaseSlug(target), group: 'Control' }
  const prefix = target.slice(0, slash)
  const leaf = target.slice(slash + 1)
  const group =
    prefix === 'control' ? 'Control' : prefix === 'look' ? 'Look' : prefix === 'sound' ? 'Sound' : titleCaseSlug(prefix)
  return { label: titleCaseSlug(leaf), group }
}

function readStringValue(ast: Ast | undefined): string | undefined {
  if (ast === undefined) return undefined
  if (isText(ast)) return ast.text.trim()
  if (typeof ast === 'string') return ast.trim()
  return undefined
}

function readBooleanValue(ast: Ast | undefined, fallback: boolean): boolean {
  if (ast === undefined) return fallback
  if (typeof ast === 'number') return ast > 0.5
  if (ast === 'true' || ast === 'on') return true
  if (ast === 'false' || ast === 'off') return false
  return fallback
}

function readParamValue(ast: Ast): RigOpParamValue | undefined {
  if (typeof ast === 'number') return Number.isFinite(ast) ? ast : undefined
  if (isText(ast)) return ast.text
  if (typeof ast === 'string') {
    if (ast === 'true') return true
    if (ast === 'false') return false
    return ast
  }
  if (isList(ast)) {
    const out: (number | string)[] = []
    for (const item of ast) {
      if (typeof item === 'number' && Number.isFinite(item)) out.push(item)
      else if (isText(item)) out.push(item.text)
      else if (typeof item === 'string') out.push(item)
      else return undefined
    }
    return out
  }
  return undefined
}

function parseOpAst(ast: Ast, errors: string[], patchLabel: string): RigOpSpec | undefined {
  if (!isList(ast) || ast.length === 0 || typeof ast[0] !== 'string') {
    errors.push(`Patch "${patchLabel}" contains a malformed operator form.`)
    return undefined
  }
  const opName = ast[0]
  if (!isSignalOpId(opName)) {
    errors.push(`Patch "${patchLabel}" references unknown operator "${opName}".`)
    return undefined
  }
  let named: Map<string, Ast>
  try {
    const split = splitArguments(ast.slice(1))
    if (split.plain.length > 0) {
      errors.push(`Operator "${opName}" in patch "${patchLabel}" has unexpected positional arguments.`)
    }
    named = split.named
  } catch (err) {
    errors.push(`Operator "${opName}" in patch "${patchLabel}": ${err instanceof Error ? err.message : String(err)}`)
    return undefined
  }

  const params: Record<string, RigOpParamValue> = {}
  for (const [rawKey, rawValue] of named) {
    const key = normalizeParamKey(rawKey)
    const parsed = readParamValue(rawValue)
    if (parsed === undefined) {
      errors.push(`Operator "${opName}" parameter ":${rawKey}" in patch "${patchLabel}" has an invalid value.`)
      continue
    }
    params[key] = parsed
  }

  return { op: opName, params }
}

function sanitizeSlug(raw: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug || 'patch'
}

/** Generates a deterministic unique patch ID from `from` and `to` channels. */
export function makePatchId(from: string, to: string, existingIds: ReadonlySet<string>): string {
  const fromLeaf = from.includes('/') ? from.slice(from.lastIndexOf('/') + 1) : from
  const toLeaf = to.includes('/') ? to.slice(to.lastIndexOf('/') + 1) : to
  const base = sanitizeSlug(`${fromLeaf}-${toLeaf}`)
  if (!existingIds.has(base)) return base
  let index = 2
  while (existingIds.has(`${base}-${index}`)) index += 1
  return `${base}-${index}`
}

function parsePatchAst(ast: Ast, seenIds: Set<string>, errors: string[], index: number): RigPatch | undefined {
  if (!isList(ast) || ast[0] !== 'patch') {
    errors.push(`Entry #${index + 1} in (rig ...) must be a (patch ...) form.`)
    return undefined
  }

  let named: Map<string, Ast>
  try {
    const split = splitArguments(ast.slice(1))
    if (split.plain.length > 0) {
      errors.push(`Patch #${index + 1} has unexpected positional arguments.`)
    }
    named = split.named
  } catch (err) {
    errors.push(`Patch #${index + 1}: ${err instanceof Error ? err.message : String(err)}`)
    return undefined
  }

  const from = readStringValue(named.get('from'))
  const to = readStringValue(named.get('to'))
  if (!from || !to) {
    errors.push(`Patch #${index + 1} requires non-empty :from and :to channels.`)
    return undefined
  }

  const rawId = readStringValue(named.get('id'))
  let id: string
  if (rawId && !seenIds.has(rawId)) {
    id = rawId
  } else if (rawId) {
    id = makePatchId(rawId, String(index + 1), seenIds)
    errors.push(`Duplicate patch :id "${rawId}" renamed to "${id}".`)
  } else {
    id = makePatchId(from, to, seenIds)
  }
  seenIds.add(id)

  const enabled = readBooleanValue(named.get('enabled'), true)

  const rawWeight = named.get('weight')
  let weight: number | undefined
  if (rawWeight !== undefined) {
    if (typeof rawWeight === 'number' && Number.isFinite(rawWeight)) {
      if (rawWeight !== 1) weight = rawWeight
    } else {
      errors.push(`Patch "${id}" :weight must be a finite number.`)
    }
  }

  const ops: RigOpSpec[] = []
  const rawOps = named.get('ops')
  if (rawOps !== undefined) {
    if (!isList(rawOps)) {
      errors.push(`Patch "${id}" :ops must be a list of (sig/... ...) forms.`)
    } else {
      for (const item of rawOps) {
        const parsedOp = parseOpAst(item, errors, id)
        if (parsedOp) ops.push(parsedOp)
      }
    }
  }

  return {
    id,
    from,
    to,
    enabled,
    ...(weight !== undefined ? { weight } : {}),
    ops,
  }
}

/**
 * Parses `content/rig.pal` into a structured `RigDocument`.
 * Never throws on empty or invalid Pal text: collects human-readable diagnostics in `errors`
 * while preserving every valid patch.
 */
export function parseRigPal(text: string): RigDocument {
  const trimmed = text.trim()
  if (trimmed === '') return EMPTY_RIG

  let ast: Ast
  try {
    ast = parse(trimmed)
  } catch (err) {
    return {
      patches: [],
      errors: [err instanceof Error ? err.message : String(err)],
    }
  }

  if (!isList(ast) || ast[0] !== 'rig') {
    return {
      patches: [],
      errors: ['content/rig.pal must start with (rig ...).'],
    }
  }

  const patches: RigPatch[] = []
  const seenIds = new Set<string>()
  const errors: string[] = []

  for (let i = 1; i < ast.length; i++) {
    const patch = parsePatchAst(ast[i]!, seenIds, errors, i - 1)
    if (patch) patches.push(patch)
  }

  return errors.length > 0 ? { patches, errors } : { patches }
}

function serializeScalar(value: number | boolean | string): string {
  if (typeof value === 'number') {
    const rounded = Math.round(value * 100000) / 100000
    return print(rounded)
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (value !== 'true' && value !== 'false' && BARE_WORD.test(value)) return value
  return print({ text: value })
}

function serializeParamValue(value: RigOpParamValue): string {
  if (Array.isArray(value)) {
    return `(${value.map((item) => serializeScalar(item)).join(' ')})`
  }
  return serializeScalar(value as number | boolean | string)
}

function serializeOp(op: RigOpSpec): string {
  const entries = Object.entries(op.params).filter(([, v]) => v !== undefined)
  if (entries.length === 0) return `(${op.op})`
  const parts: string[] = [op.op]
  for (const [key, value] of entries) {
    parts.push(`:${key}`, serializeParamValue(value))
  }
  return `(${parts.join(' ')})`
}

function serializePatch(patch: RigPatch): string {
  const lines = [
    '  (patch',
    `    :id ${print({ text: patch.id })}`,
    `    :from ${print({ text: patch.from })}`,
    `    :to ${print({ text: patch.to })}`,
  ]
  if (!patch.enabled) {
    lines.push('    :enabled false')
  }
  if (patch.weight !== undefined && Number.isFinite(patch.weight) && patch.weight !== 1) {
    lines.push(`    :weight ${serializeScalar(patch.weight)}`)
  }
  if (patch.ops.length > 0) {
    const opStrings = patch.ops.map(serializeOp)
    if (opStrings.length === 1) {
      lines.push(`    :ops (${opStrings[0]!})`)
    } else {
      lines.push(`    :ops (${opStrings[0]!}`)
      for (let i = 1; i < opStrings.length; i++) {
        const suffix = i === opStrings.length - 1 ? ')' : ''
        lines.push(`          ${opStrings[i]!}${suffix}`)
      }
    }
  }
  lines[lines.length - 1] = `${lines[lines.length - 1]!})`
  return lines.join('\n')
}

/** Canonically serializes a `RigDocument` into clean, human-readable Pal S-expression text. */
export function serializeRigPal(rig: RigDocument): string {
  if (rig.patches.length === 0) return '(rig)'
  const body = rig.patches.map(serializePatch).join('\n')
  return `(rig\n${body})`
}

/** Immutably appends a new patch to a `RigDocument`, auto-generating a unique ID when omitted. */
export function addPatch(rig: RigDocument, patch: RigPatchInput): RigDocument {
  const existingIds = new Set(rig.patches.map((p) => p.id))
  const id =
    patch.id && patch.id.trim().length > 0 && !existingIds.has(patch.id.trim())
      ? patch.id.trim()
      : makePatchId(patch.id?.trim() || patch.from, patch.to, existingIds)
  const nextPatch: RigPatch = {
    id,
    from: patch.from,
    to: patch.to,
    enabled: patch.enabled ?? true,
    ...(patch.weight !== undefined && Number.isFinite(patch.weight) && patch.weight !== 1
      ? { weight: patch.weight }
      : {}),
    ops: patch.ops ? patch.ops.map((op) => ({ op: op.op, params: { ...op.params } })) : [],
  }
  return { patches: [...rig.patches, nextPatch] }
}

/** Immutably removes a patch by `id`. Returns the same document when `id` is not present. */
export function removePatch(rig: RigDocument, id: string): RigDocument {
  const next = rig.patches.filter((p) => p.id !== id)
  return next.length === rig.patches.length ? rig : { patches: next }
}

/** Immutably updates an existing patch by `id`. Returns the same document when `id` is not found. */
export function updatePatch(rig: RigDocument, id: string, patch: Partial<Omit<RigPatch, 'id'>>): RigDocument {
  let changed = false
  const next = rig.patches.map((existing) => {
    if (existing.id !== id) return existing
    changed = true
    const weight = patch.weight !== undefined ? patch.weight : existing.weight
    const hasCustomWeight = weight !== undefined && Number.isFinite(weight) && weight !== 1
    return {
      id: existing.id,
      from: patch.from ?? existing.from,
      to: patch.to ?? existing.to,
      enabled: patch.enabled ?? existing.enabled,
      ...(hasCustomWeight ? { weight } : {}),
      ops: patch.ops ? patch.ops.map((op) => ({ op: op.op, params: { ...op.params } })) : existing.ops,
    }
  })
  return changed ? { patches: next } : rig
}
