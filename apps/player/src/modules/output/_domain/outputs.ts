import type { Message } from '../../../lib/bus.ts'

export const OUTPUT_ID_RE = /^[a-z0-9][a-z0-9_-]*$/
export const ENTRY_NAME_RE = /^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/
export const DEFAULT_OUTPUT_ID = 'main'
export const OUTPUT_STALE_AFTER_MS = 5000
export const OUTPUT_MUST_ANSWER_MS = 5000

export type OutputResolutionPreset = 'native' | '1920' | '1280'

export type OutputSpec = {
  readonly id: string
  readonly label: string
  /** Optional Scape entry override (e.g. `output/projector`). Falls back to `picture` when absent. */
  readonly entry?: string
  /** Optional pixel width cap. Undefined = Native (Auto 4K / full DPR). */
  readonly maxWidth?: number
  /** Optional preferred OS display index from Screen Details API. */
  readonly screenIndex?: number
}

export type ParsedOutputParams = {
  readonly id: string
  readonly label: string
  readonly entry?: string
  readonly maxWidth?: number
}

export type DetectedDisplay = {
  readonly index: number
  readonly label: string
  readonly width: number
  readonly height: number
  readonly nativeWidth: number
  readonly nativeHeight: number
  readonly devicePixelRatio: number
  readonly availLeft: number
  readonly availTop: number
  readonly availWidth: number
  readonly availHeight: number
  readonly isPrimary: boolean
  readonly isCurrent: boolean
}

export type ScreenDetailsLike = {
  readonly screens: ReadonlyArray<{
    readonly label?: string
    readonly width: number
    readonly height: number
    readonly availLeft: number
    readonly availTop: number
    readonly availWidth: number
    readonly availHeight: number
    readonly devicePixelRatio?: number
    readonly isPrimary?: boolean
  }>
  readonly currentScreen?: unknown
}

export type OutputHeartbeat = {
  readonly id: string
  readonly label?: string
  readonly seenAt: number
  readonly frames: number
  readonly width?: number
  readonly height?: number
  readonly fullscreen?: boolean
}

export type LiveOutputState = {
  readonly id: string
  readonly label: string
  readonly entry?: string
  readonly maxWidth?: number
  readonly connected: boolean
  readonly seenAt: number
  readonly frames: number
  readonly fps: number
  readonly width?: number
  readonly height?: number
  readonly fullscreen?: boolean
  readonly fromScape: boolean
}

export type OutputHandshakeSnapshot = {
  readonly fx: { readonly strobe: boolean; readonly blackout: boolean }
  readonly transport: {
    readonly playing: boolean
    readonly paused: boolean
    readonly bpm: number
    readonly step: number
  }
  readonly isInitial: boolean
  readonly riseLevel: number
  readonly levels?: {
    readonly rms: number
    readonly low: number
    readonly mid: number
    readonly high: number
    readonly bass?: number
    readonly onset?: number
    readonly bpm?: number
  }
  readonly session?: ReadonlyArray<{
    readonly name: 'scene' | 'look/change' | 'look/palette'
    readonly value: string | null
  }>
  readonly liveSignals?: Readonly<Record<string, number>>
}

/** Converts arbitrary user-typed output names (e.g. `"Main Screen"`, `"Output 1"`) into a clean slug ID. */
export function sanitizeOutputId(input: string, fallback = DEFAULT_OUTPUT_ID): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
  return OUTPUT_ID_RE.test(cleaned) ? cleaned : fallback
}

/** Formats an output slug ID into a readable generic label (e.g. `"main-screen"` -> `"Main Screen"`). */
export function formatOutputLabel(id: string): string {
  const trimmed = id.trim()
  if (!trimmed) return 'Main'
  return trimmed
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

/** Resolves a resolution mode selector value into an optional `maxWidth` pixel cap (`undefined` = Native 4K / DPR). */
export function resolutionPresetToMaxWidth(preset: OutputResolutionPreset): number | undefined {
  if (preset === '1920') return 1920
  if (preset === '1280') return 1280
  return undefined
}

/**
 * Builds the `/output.html` URL for an output target.
 * Native resolution mode omits `maxw` completely so 4K/HiDPI displays render at full native pixel resolution.
 */
export function buildOutputUrl(spec: {
  readonly id: string
  readonly label?: string
  readonly entry?: string
  readonly maxWidth?: number
}): string {
  const id = sanitizeOutputId(spec.id)
  const params = new URLSearchParams()
  params.set('out', id)
  const label = spec.label?.trim()
  if (label && label !== formatOutputLabel(id)) {
    params.set('label', label)
  }
  const entry = spec.entry?.trim()
  if (entry && ENTRY_NAME_RE.test(entry) && entry !== `output/${id}`) {
    params.set('entry', entry)
  }
  if (spec.maxWidth !== undefined && Number.isFinite(spec.maxWidth) && spec.maxWidth >= 160) {
    params.set('maxw', String(Math.round(spec.maxWidth)))
  }
  return `/output.html?${params.toString()}`
}

/** Parses `/output.html` query string parameters with Native (no `maxw`) and `main` defaults. */
export function parseOutputParams(search: string): ParsedOutputParams {
  const params = new URLSearchParams(search)
  const rawOut = params.get('out')?.trim().toLowerCase() ?? ''
  const hasExplicitOut = OUTPUT_ID_RE.test(rawOut)
  const id = hasExplicitOut ? rawOut : DEFAULT_OUTPUT_ID

  const rawLabel = params.get('label')?.trim() ?? ''
  const label = rawLabel || formatOutputLabel(id)

  const rawEntry = params.get('entry')?.trim().toLowerCase() ?? ''
  const entry = rawEntry && ENTRY_NAME_RE.test(rawEntry) ? rawEntry : hasExplicitOut ? `output/${id}` : undefined

  const rawMaxW = params.get('maxw')
  const parsedMaxW = rawMaxW !== null && rawMaxW.trim() !== '' ? Number(rawMaxW) : NaN
  const maxWidth = Number.isFinite(parsedMaxW) && parsedMaxW >= 160 ? Math.round(parsedMaxW) : undefined

  return {
    id,
    label,
    ...(entry !== undefined ? { entry } : {}),
    ...(maxWidth !== undefined ? { maxWidth } : {}),
  }
}

/** Returns a stable browser popup target name for an output ID. */
export function buildOutputWindowName(id: string): string {
  return `xpscapes-output-${sanitizeOutputId(id)}`
}

/** Discovers any `output/<id>.pal` scene override entries defined in the current Scape. */
export function discoverScapeOutputs(entryNames: readonly string[]): OutputSpec[] {
  const found: OutputSpec[] = []
  const seen = new Set<string>()
  for (const name of entryNames) {
    if (!name.startsWith('output/')) continue
    const id = name.slice('output/'.length)
    if (!OUTPUT_ID_RE.test(id) || seen.has(id)) continue
    seen.add(id)
    found.push({
      id,
      label: formatOutputLabel(id),
      entry: name,
    })
  }
  return found.toSorted((a, b) => a.id.localeCompare(b.id))
}

/** Normalizes Window Management API (`getScreenDetails()`) screens into display metadata with true native pixel size. */
export function normalizeDetectedDisplays(details: ScreenDetailsLike | null | undefined): DetectedDisplay[] {
  if (!details?.screens?.length) return []
  return details.screens.map((screen, index) => {
    const dpr =
      typeof screen.devicePixelRatio === 'number' &&
      Number.isFinite(screen.devicePixelRatio) &&
      screen.devicePixelRatio > 0
        ? screen.devicePixelRatio
        : 1
    const nativeWidth = Math.max(1, Math.round(screen.width * dpr))
    const nativeHeight = Math.max(1, Math.round(screen.height * dpr))
    const rawLabel = typeof screen.label === 'string' ? screen.label.trim() : ''
    return {
      index,
      label: rawLabel || `Display ${index + 1}`,
      width: Math.round(screen.width),
      height: Math.round(screen.height),
      nativeWidth,
      nativeHeight,
      devicePixelRatio: dpr,
      availLeft: Math.round(screen.availLeft),
      availTop: Math.round(screen.availTop),
      availWidth: Math.round(screen.availWidth),
      availHeight: Math.round(screen.availHeight),
      isPrimary: Boolean(screen.isPrimary),
      isCurrent: screen === details.currentScreen,
    }
  })
}

/** Picks an appropriate popup window geometry string for a chosen display or standard fallback placement. */
export function buildOutputWindowFeatures(display: DetectedDisplay | undefined, fallbackOffsetIndex = 0): string {
  if (display) {
    const offset = fallbackOffsetIndex > 0 ? 32 * fallbackOffsetIndex : 0
    return `popup,left=${display.availLeft + offset},top=${display.availTop + offset},width=${display.availWidth},height=${display.availHeight}`
  }
  if (fallbackOffsetIndex > 0) {
    const offset = 64 * fallbackOffsetIndex
    return `popup,left=${offset},top=${offset},width=1280,height=720`
  }
  return 'popup,width=1280,height=720'
}

/** Generates the next clean generic output name (`Output 1`, `Output 2`, ...) not already in `existingIds`. */
export function nextOutputName(existingIds: ReadonlySet<string>): { id: string; label: string } {
  for (let n = 1; n <= 99; n++) {
    const id = `output-${n}`
    if (!existingIds.has(id)) return { id, label: `Output ${n}` }
  }
  return { id: `output-${Date.now()}`, label: 'Output' }
}

/** Merges configured outputs, Scape `output/<id>` entries, and live heartbeats into one unified list. */
export function mergeOutputStates(params: {
  readonly configured: readonly OutputSpec[]
  readonly scapeOutputs: readonly OutputSpec[]
  readonly heartbeats: ReadonlyMap<string, OutputHeartbeat>
  readonly now: number
  readonly staleAfterMs?: number
}): LiveOutputState[] {
  const staleMs = params.staleAfterMs ?? OUTPUT_STALE_AFTER_MS
  const scapeIds = new Set(params.scapeOutputs.map((o) => o.id))
  const byId = new Map<string, OutputSpec>()
  for (const spec of params.scapeOutputs) byId.set(spec.id, spec)
  for (const spec of params.configured) byId.set(spec.id, spec)

  const allIds = new Set<string>([...byId.keys(), ...params.heartbeats.keys()])
  const states: LiveOutputState[] = []
  for (const id of allIds) {
    const spec = byId.get(id)
    const beat = params.heartbeats.get(id)
    const connected = beat !== undefined && params.now - beat.seenAt < staleMs
    const frames = beat?.frames ?? 0
    states.push({
      id,
      label: spec?.label || beat?.label || formatOutputLabel(id),
      ...(spec?.entry !== undefined ? { entry: spec.entry } : {}),
      ...(spec?.maxWidth !== undefined ? { maxWidth: spec.maxWidth } : {}),
      connected,
      seenAt: beat?.seenAt ?? 0,
      frames,
      fps: connected ? Math.round(frames / 2) : 0,
      ...(beat?.width !== undefined ? { width: beat.width } : {}),
      ...(beat?.height !== undefined ? { height: beat.height } : {}),
      ...(beat?.fullscreen !== undefined ? { fullscreen: beat.fullscreen } : {}),
      fromScape: scapeIds.has(id),
    })
  }
  return states.toSorted((a, b) => {
    if (a.connected !== b.connected) return a.connected ? -1 : 1
    return a.label.localeCompare(b.label)
  })
}

/** Formats the compact toolbar status summary across all connected outputs. */
export function formatOutputsSummary(states: readonly LiveOutputState[]): string {
  const active = states.filter((s) => s.connected)
  if (active.length === 0) return 'Outputs: off'
  return active
    .map((s) => {
      const rate = s.fps > 0 ? `${s.fps} fps` : 'hidden'
      return `${s.label}: ${rate}`
    })
    .join(' · ')
}

/**
 * Builds the complete state-synchronization message sequence sent by Studio when an output window says `hello`.
 * Ensures newly connected outputs receive fx, phase-locked transport (`seek: true` on initial connect),
 * rise, levels, active playback session words (`scene`/`look/*`), and all live signal overrides.
 */
export function buildHelloHandshakeMessages(snapshot: OutputHandshakeSnapshot): Message[] {
  const messages: Message[] = [
    { type: 'fx', strobe: snapshot.fx.strobe, blackout: snapshot.fx.blackout },
    {
      type: 'transport',
      playing: snapshot.transport.playing,
      paused: snapshot.transport.paused,
      bpm: snapshot.transport.bpm,
      step: snapshot.transport.step,
      ...(snapshot.isInitial ? { seek: true } : {}),
    },
    { type: 'rise', level: snapshot.riseLevel },
  ]

  if (snapshot.levels) {
    messages.push({
      type: 'levels',
      rms: snapshot.levels.rms,
      low: snapshot.levels.low,
      mid: snapshot.levels.mid,
      high: snapshot.levels.high,
      ...(snapshot.levels.bass !== undefined ? { bass: snapshot.levels.bass } : {}),
      ...(snapshot.levels.onset !== undefined ? { onset: snapshot.levels.onset } : {}),
      ...(snapshot.levels.bpm !== undefined ? { bpm: snapshot.levels.bpm } : {}),
    })
  }

  if (snapshot.isInitial && snapshot.session) {
    for (const item of snapshot.session) {
      if (item.value !== null) {
        messages.push({ type: 'session', name: item.name, value: item.value })
      }
    }
  }

  if (snapshot.liveSignals && Object.keys(snapshot.liveSignals).length > 0) {
    messages.push({
      type: 'signals',
      values: { ...snapshot.liveSignals },
      replace: snapshot.isInitial,
    })
  }

  return messages
}
