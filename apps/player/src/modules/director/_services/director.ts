import {
  applyProposedEdits,
  evaluateActionBatch,
  type MonitorPolicy,
  type MonitorVerdict,
  type ProposedEdit,
  type SessionField,
} from '@xpscapes/scape-core/ai/monitor'
import {
  buildCachedPalSystemPrefix,
  parseEditBatchPayload,
  recommendedThinkingLevel,
  type ThinkingLevel,
} from '@xpscapes/scape-core/ai/prompt'
import { runScapeQaSweep, type QaSweepOptions, type QaSweepReport } from '@xpscapes/scape-core/ai/qa'
import { GEMINI_HELIUM_MODEL, runModelTurn, type ModelBackend } from '@xpscapes/scape-core/ai/helium'
import { parse, type Ast } from '@xpscapes/scape-core/lisp/parse'
import { svgImage, type Media, type MediaKind } from '@xpscapes/scape-core/scape/media'
import {
  DIRECTOR_SESSION_FIELDS,
  buildDirectorUserPrompt,
  buildManualPromptBundle,
  formatMonitorBlockMessage,
  formatQaFailureMessage,
  type DirectorScapeSnapshot,
  type ManualPromptBundle,
} from '../_domain/prompt.ts'

/**
 * Live AI Scape Director service:
 * Streams live `.pal` edits into a running `LiveEnv` across 3 interoperable backends
 * (`gemini-helium`, `local-openai`, and offline `manual` JSON paste), gated by the
 * Out-of-Model Action Monitor, dual-target WGSL+GLSL preflight QA Sweep, and 1-click Undo.
 */

const MEDIA_KINDS: readonly MediaKind[] = ['image', 'model', 'sound', 'video']
const MAX_UNDO_STACK = 20
const MAX_TURN_LOG = 20
const UTF8_ENCODER = new TextEncoder()

/**
 * Structural subset of `LiveEnv` needed by the Live AI Scape Director.
 * Real `LiveEnv` satisfies this directly without modification.
 */
export type DirectorEnv = {
  readonly title: string
  readonly viewer: boolean
  snapshot(): Record<string, string>
  text(name: string): string | undefined
  form?: (name: string) => Ast | undefined
  word(name: string, fallback: string): string
  fileNames(): string[]
  media(name: string, kind: MediaKind): Media | undefined
  set(name: string, text: string): void
  remove(name: string): void
  playWord(name: SessionField, value: string): void
  endJourney(): void
  /** Optional media writer for hosts that support live inline SVG creation/removal. */
  setMedia?: (name: string, media: Media | null) => void
}

export type DirectorBackend =
  | {
      readonly kind: 'gemini-helium'
      readonly apiKey: string
      readonly model?: string
      readonly thinkingLevel?: ThinkingLevel
      readonly thinkingSummaries?: 'auto' | 'none'
      readonly endpoint?: string
      readonly maxResponseBytes?: number
      readonly fetch?: typeof fetch
    }
  | {
      readonly kind: 'local-openai'
      readonly port: number | string
      readonly model: string
      readonly maxResponseBytes?: number
      readonly fetch?: typeof fetch
    }
  | {
      readonly kind: 'manual'
      readonly rawJson: string
    }

export type DirectorUndoEntry = {
  readonly turnNumber: number
  readonly direction: string
  readonly summary?: string
  readonly appliedEdits: readonly ProposedEdit[]
  readonly previousTexts: Readonly<Record<string, string | null>>
  readonly previousMedia: Readonly<Record<string, Media | null>>
  readonly previousSession: Readonly<Record<SessionField, string | null>>
  readonly timestamp: number
}

export type DirectLiveScapeOptions = {
  readonly env: DirectorEnv
  readonly direction: string
  readonly backend: DirectorBackend
  readonly previousInteractionId?: string
  readonly turnNumber?: number
  readonly policy?: MonitorPolicy
  readonly qaOptions?: QaSweepOptions
  readonly signal?: AbortSignal
  readonly fetch?: typeof fetch
  readonly nonce?: string
}

export type DirectorTurnResult = {
  readonly applied: boolean
  readonly blocked?: boolean
  readonly qaFailed?: boolean
  readonly parseFailed?: boolean
  readonly unsupportedMedia?: boolean
  readonly edits?: readonly ProposedEdit[]
  readonly summary?: string
  readonly thinkingSummary?: string
  readonly interactionId?: string
  readonly monitor?: MonitorVerdict
  readonly qa?: QaSweepReport
  readonly undo?: DirectorUndoEntry
  readonly nonce: string
  readonly error?: string
}

export type DirectorTurnLogStatus = 'applied' | 'blocked' | 'qa-failed' | 'error' | 'undone'

export type DirectorTurnLogEntry = {
  readonly turnNumber: number
  readonly status: DirectorTurnLogStatus
  readonly direction: string
  readonly summary?: string
  readonly edits: readonly ProposedEdit[]
  readonly error?: string
  readonly timestamp: number
}

export function generateDirectorNonce(): string {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function formatBackendError(error: unknown, isViewer: boolean): string {
  const raw = errorMessage(error)
  if (isViewer && (error instanceof TypeError || /failed to fetch|networkerror|load failed|csp/i.test(raw))) {
    return 'Network requests are blocked by standalone offline Viewer CSP. Switch to Copy / Paste JSON mode for 100% offline direction, or open Studio via pnpm work:open.'
  }
  return raw
}

function readAuthoredWord(text: string | undefined): string | null {
  if (text === undefined) return null
  try {
    const parsed = parse(text)
    return typeof parsed === 'string' ? parsed : null
  } catch {
    return null
  }
}

export function snapshotSessionOverrides(env: DirectorEnv): Record<SessionField, string | null> {
  const out: Record<SessionField, string | null> = {
    scene: null,
    'look/palette': null,
    'look/change': null,
  }
  for (const field of DIRECTOR_SESSION_FIELDS) {
    const active = env.word(field, '')
    const authored = readAuthoredWord(env.text(field))
    if (active !== '' && active !== authored) {
      out[field] = active
    }
  }
  return out
}

export function snapshotDirectorState(env: DirectorEnv): DirectorScapeSnapshot {
  const rawTexts = env.snapshot()
  const texts: Record<string, string> = Object.create(null)
  for (const key of Object.keys(rawTexts)) {
    texts[key] = rawTexts[key]!
  }

  const mediaNames = env.fileNames()
  const mediaKinds: Record<string, MediaKind> = Object.create(null)
  for (const name of mediaNames) {
    for (const kind of MEDIA_KINDS) {
      if (env.media(name, kind) !== undefined) {
        mediaKinds[name] = kind
        break
      }
    }
  }

  return {
    title: env.title,
    texts,
    mediaNames,
    mediaKinds,
    session: snapshotSessionOverrides(env),
  }
}

function clearSessionField(env: DirectorEnv, field: SessionField): void {
  const current = snapshotSessionOverrides(env)
  if (current[field] === null) return
  env.endJourney()
  for (const other of DIRECTOR_SESSION_FIELDS) {
    if (other !== field && current[other] !== null) {
      env.playWord(other, current[other]!)
    }
  }
}

/**
 * Restores every entry text, media asset, and session override captured before a Director turn.
 */
export function restoreDirectorUndo(env: DirectorEnv, entry: DirectorUndoEntry): void {
  for (const [name, previousText] of Object.entries(entry.previousTexts)) {
    if (previousText === null) env.remove(name)
    else env.set(name, previousText)
  }

  if (env.setMedia) {
    for (const [stem, previousMedia] of Object.entries(entry.previousMedia)) {
      env.setMedia(stem, previousMedia)
    }
  }

  const currentSession = snapshotSessionOverrides(env)
  const needsClear = DIRECTOR_SESSION_FIELDS.some(
    (field) => currentSession[field] !== null && entry.previousSession[field] === null,
  )
  if (needsClear) {
    env.endJourney()
    for (const field of DIRECTOR_SESSION_FIELDS) {
      const value = entry.previousSession[field]
      if (value !== null) env.playWord(field, value)
    }
  } else {
    for (const field of DIRECTOR_SESSION_FIELDS) {
      const value = entry.previousSession[field]
      if (value !== null && currentSession[field] !== value) {
        env.playWord(field, value)
      }
    }
  }
}

/**
 * Executes a single Live AI Scape Director turn against `env`:
 * 1. Snapshots `.pal` texts, media assets, and session overrides; generates a 128-bit hex fence nonce.
 * 2. Runs the selected backend (`gemini-helium` with cached Pal prefix + `thinking_level: 'minimal'`
 *    default, `local-openai` loopback, or `manual` pasted JSON).
 * 3. Parses the bounded `ProposedEdit[]` JSON batch (`parseEditBatchPayload`).
 * 4. Gates edits through the Out-of-Model Action Monitor (`evaluateActionBatch`) — writes ZERO files on block.
 * 5. Runs the dual-target WGSL + GLSL preflight QA Sweep (`runScapeQaSweep`) on an immutable preview —
 *    writes ZERO files if any error-level fault exists.
 * 6. Captures a deterministic Undo snapshot (`previousTexts`, `previousMedia`, `previousSession`).
 * 7. Applies edits live to `env` while music and visuals continue uninterrupted.
 */
export async function directLiveScape(options: DirectLiveScapeOptions): Promise<DirectorTurnResult> {
  const { env, backend, policy, qaOptions, signal } = options
  const nonce = options.nonce ?? generateDirectorNonce()
  const state = snapshotDirectorState(env)

  signal?.throwIfAborted()

  let rawText: string
  let thinkingSummary: string | undefined
  let interactionId: string | undefined

  if (backend.kind === 'manual') {
    rawText = backend.rawJson
  } else {
    if (typeof options.direction !== 'string' || options.direction.trim().length === 0) {
      return { applied: false, nonce, error: 'Enter a live direction before running the Director.' }
    }

    const userPrompt = buildDirectorUserPrompt(options.direction, state, nonce, {
      allowSvgWrites: typeof env.setMedia === 'function',
    })
    const systemInstruction = buildCachedPalSystemPrefix()

    const modelBackend: ModelBackend =
      backend.kind === 'gemini-helium'
        ? {
            kind: 'gemini-helium',
            apiKey: backend.apiKey,
            model: backend.model ?? GEMINI_HELIUM_MODEL,
            thinkingLevel: backend.thinkingLevel ?? recommendedThinkingLevel('live-direct'),
            thinkingSummaries: backend.thinkingSummaries ?? 'auto',
            ...(options.previousInteractionId !== undefined
              ? { previousInteractionId: options.previousInteractionId }
              : {}),
            ...(backend.endpoint !== undefined ? { endpoint: backend.endpoint } : {}),
            ...(backend.maxResponseBytes !== undefined ? { maxResponseBytes: backend.maxResponseBytes } : {}),
            ...(backend.fetch !== undefined ? { fetch: backend.fetch } : {}),
          }
        : {
            kind: 'local-openai',
            port: backend.port,
            model: backend.model,
            ...(backend.maxResponseBytes !== undefined ? { maxResponseBytes: backend.maxResponseBytes } : {}),
            ...(backend.fetch !== undefined ? { fetch: backend.fetch } : {}),
          }

    try {
      const turn = await runModelTurn(modelBackend, {
        input: userPrompt,
        systemInstruction,
        task: 'live-direct',
        ...(signal !== undefined ? { signal } : {}),
        ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      })
      rawText = turn.text
      thinkingSummary = turn.thinkingSummary
      interactionId = turn.interactionId
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error
      return {
        applied: false,
        nonce,
        error: formatBackendError(error, env.viewer),
      }
    }
  }

  let parsed: { readonly edits: ProposedEdit[]; readonly summary?: string }
  try {
    parsed = parseEditBatchPayload(rawText)
  } catch (error) {
    return {
      applied: false,
      parseFailed: true,
      nonce,
      ...(thinkingSummary !== undefined ? { thinkingSummary } : {}),
      ...(interactionId !== undefined ? { interactionId } : {}),
      error: errorMessage(error),
    }
  }

  const monitor = evaluateActionBatch(parsed.edits, state.texts, policy)
  if (monitor.decision === 'block') {
    return {
      applied: false,
      blocked: true,
      edits: parsed.edits,
      monitor,
      nonce,
      ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}),
      ...(thinkingSummary !== undefined ? { thinkingSummary } : {}),
      ...(interactionId !== undefined ? { interactionId } : {}),
      error: formatMonitorBlockMessage(monitor),
    }
  }

  const previewTexts = applyProposedEdits(state.texts, parsed.edits)
  const mergedMediaKinds: Record<string, MediaKind> = { ...state.mediaKinds, ...qaOptions?.mediaKinds }
  const qa = runScapeQaSweep(previewTexts, state.mediaNames, {
    ...qaOptions,
    mediaKinds: mergedMediaKinds,
  })
  const hasFatalQa = qa.issues.some((issue) => issue.severity === 'error')
  if (hasFatalQa) {
    return {
      applied: false,
      qaFailed: true,
      edits: parsed.edits,
      monitor,
      qa,
      nonce,
      ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}),
      ...(thinkingSummary !== undefined ? { thinkingSummary } : {}),
      ...(interactionId !== undefined ? { interactionId } : {}),
      error: formatQaFailureMessage(qa),
    }
  }

  // Atomic pre-apply check: ensure live env supports every target entry without partial writes.
  const mediaNameSet = new Set(state.mediaNames)
  const unsupportedSvgEntries: string[] = []
  const collidingMediaEntries: string[] = []
  for (const edit of parsed.edits) {
    if (edit.kind === 'write' || edit.kind === 'delete') {
      if (edit.name.endsWith('.svg')) {
        if (!env.setMedia) unsupportedSvgEntries.push(edit.name)
      } else if (edit.kind === 'write' && mediaNameSet.has(edit.name)) {
        collidingMediaEntries.push(edit.name)
      }
    }
  }

  if (unsupportedSvgEntries.length > 0) {
    return {
      applied: false,
      unsupportedMedia: true,
      edits: parsed.edits,
      monitor,
      qa,
      nonce,
      ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}),
      ...(thinkingSummary !== undefined ? { thinkingSummary } : {}),
      ...(interactionId !== undefined ? { interactionId } : {}),
      error: `Live Studio cannot write or delete .svg media files directly (${unsupportedSvgEntries.join(', ')}). Save SVG assets under content/ or use procedural GPU layers and 2D SDFs.`,
    }
  }

  if (collidingMediaEntries.length > 0) {
    return {
      applied: false,
      unsupportedMedia: true,
      edits: parsed.edits,
      monitor,
      qa,
      nonce,
      ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}),
      ...(thinkingSummary !== undefined ? { thinkingSummary } : {}),
      ...(interactionId !== undefined ? { interactionId } : {}),
      error: `Cannot write .pal entry because a media file already uses the name: ${collidingMediaEntries.join(', ')}.`,
    }
  }

  // Capture exact pre-edit state for deterministic 1-click Undo.
  const previousTexts: Record<string, string | null> = Object.create(null)
  const previousMedia: Record<string, Media | null> = Object.create(null)
  const previousSession: Record<SessionField, string | null> = { ...state.session }

  for (const edit of parsed.edits) {
    if (edit.kind === 'write' || edit.kind === 'delete') {
      if (edit.name.endsWith('.svg')) {
        const stem = edit.name.slice(0, -4)
        if (!Object.hasOwn(previousMedia, stem)) {
          previousMedia[stem] = env.media(stem, 'image') ?? null
        }
      } else if (!Object.hasOwn(previousTexts, edit.name)) {
        previousTexts[edit.name] = Object.hasOwn(state.texts, edit.name) ? state.texts[edit.name]! : null
      }
    }
  }

  // Apply edits live to LiveEnv (never stops playback).
  for (const edit of parsed.edits) {
    if (edit.kind === 'write') {
      if (edit.name.endsWith('.svg')) {
        const stem = edit.name.slice(0, -4)
        const url = svgImage(UTF8_ENCODER.encode(edit.text))
        env.setMedia!(stem, { kind: 'image', mime: 'image/svg+xml', url })
      } else {
        env.set(edit.name, edit.text)
      }
    } else if (edit.kind === 'delete') {
      if (edit.name.endsWith('.svg')) {
        const stem = edit.name.slice(0, -4)
        env.setMedia!(stem, null)
      } else {
        env.remove(edit.name)
      }
    } else if (edit.kind === 'session') {
      if (edit.value === null) {
        clearSessionField(env, edit.name)
      } else {
        env.playWord(edit.name, edit.value)
      }
    }
  }

  const undo: DirectorUndoEntry = {
    turnNumber: options.turnNumber ?? 1,
    direction: options.direction.trim() || 'Manual JSON edit',
    ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}),
    appliedEdits: parsed.edits,
    previousTexts,
    previousMedia,
    previousSession,
    timestamp: Date.now(),
  }

  return {
    applied: true,
    edits: parsed.edits,
    monitor,
    qa,
    undo,
    nonce,
    ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}),
    ...(thinkingSummary !== undefined ? { thinkingSummary } : {}),
    ...(interactionId !== undefined ? { interactionId } : {}),
  }
}

export type DirectorSessionTurnOptions = {
  readonly policy?: MonitorPolicy
  readonly qaOptions?: QaSweepOptions
  readonly signal?: AbortSignal
  readonly fetch?: typeof fetch
  readonly nonce?: string
}

/**
 * Stateful in-memory session controller for the Live AI Scape Director.
 * Tracks Gemini Helium `previousInteractionId` across multi-turn sessions,
 * maintains a bounded LIFO Undo stack, and records a compact turn history.
 * Never persists keys or session data to `localStorage` or `sessionStorage`.
 */
export class DirectorSession {
  private currentInteractionId: string | undefined
  private readonly undoStack: DirectorUndoEntry[] = []
  private readonly log: DirectorTurnLogEntry[] = []
  private turnSeq = 0

  constructor(private readonly env: DirectorEnv) {}

  get interactionId(): string | undefined {
    return this.currentInteractionId
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0
  }

  get undoDepth(): number {
    return this.undoStack.length
  }

  get lastUndo(): DirectorUndoEntry | undefined {
    return this.undoStack.at(-1)
  }

  get turns(): readonly DirectorTurnLogEntry[] {
    return this.log
  }

  /** Clears the chained Gemini Helium `previous_interaction_id` so the next turn starts a fresh session. */
  resetSession(): void {
    this.currentInteractionId = undefined
  }

  /** Builds a nonce-fenced prompt bundle for Copy-Paste / MCP mode from the live Scape snapshot. */
  buildManualPrompt(direction: string, nonce = generateDirectorNonce()): ManualPromptBundle {
    const state = snapshotDirectorState(this.env)
    return buildManualPromptBundle(direction, state, nonce, {
      allowSvgWrites: typeof this.env.setMedia === 'function',
    })
  }

  private pushLog(entry: DirectorTurnLogEntry): void {
    this.log.unshift(entry)
    if (this.log.length > MAX_TURN_LOG) this.log.length = MAX_TURN_LOG
  }

  async direct(
    direction: string,
    backend: DirectorBackend,
    options: DirectorSessionTurnOptions = {},
  ): Promise<DirectorTurnResult> {
    const turnNumber = this.turnSeq + 1
    const result = await directLiveScape({
      env: this.env,
      direction,
      backend,
      turnNumber,
      ...(this.currentInteractionId !== undefined ? { previousInteractionId: this.currentInteractionId } : {}),
      ...(options.policy !== undefined ? { policy: options.policy } : {}),
      ...(options.qaOptions !== undefined ? { qaOptions: options.qaOptions } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      ...(options.nonce !== undefined ? { nonce: options.nonce } : {}),
    })

    this.turnSeq = turnNumber
    const label = direction.trim() || (backend.kind === 'manual' ? 'Manual JSON paste' : 'Live direction')

    if (result.applied && result.undo) {
      if (result.interactionId) this.currentInteractionId = result.interactionId
      this.undoStack.push(result.undo)
      if (this.undoStack.length > MAX_UNDO_STACK) this.undoStack.shift()
      this.pushLog({
        turnNumber,
        status: 'applied',
        direction: label,
        ...(result.summary !== undefined ? { summary: result.summary } : {}),
        edits: result.edits ?? [],
        timestamp: result.undo.timestamp,
      })
    } else if (result.blocked) {
      this.pushLog({
        turnNumber,
        status: 'blocked',
        direction: label,
        ...(result.summary !== undefined ? { summary: result.summary } : {}),
        edits: result.edits ?? [],
        ...(result.error !== undefined ? { error: result.error } : {}),
        timestamp: Date.now(),
      })
    } else if (result.qaFailed) {
      this.pushLog({
        turnNumber,
        status: 'qa-failed',
        direction: label,
        ...(result.summary !== undefined ? { summary: result.summary } : {}),
        edits: result.edits ?? [],
        ...(result.error !== undefined ? { error: result.error } : {}),
        timestamp: Date.now(),
      })
    } else {
      this.pushLog({
        turnNumber,
        status: 'error',
        direction: label,
        edits: result.edits ?? [],
        ...(result.error !== undefined ? { error: result.error } : {}),
        timestamp: Date.now(),
      })
    }

    return result
  }

  /** Restores the most recent applied turn in 1 click, returning the restored entry or `null` if empty. */
  undoLastTurn(): DirectorUndoEntry | null {
    const entry = this.undoStack.pop()
    if (!entry) return null
    restoreDirectorUndo(this.env, entry)
    this.pushLog({
      turnNumber: entry.turnNumber,
      status: 'undone',
      direction: entry.direction,
      summary: `Undid turn #${entry.turnNumber}`,
      edits: entry.appliedEdits,
      timestamp: Date.now(),
    })
    return entry
  }
}
