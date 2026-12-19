import {
  fenceUntrustedScapeData,
  type MonitorVerdict,
  type ProposedEdit,
  type SessionField,
} from '@xpscapes/scape-core/ai/monitor'
import { buildCachedPalSystemPrefix } from '@xpscapes/scape-core/ai/prompt'
import type { QaSweepReport } from '@xpscapes/scape-core/ai/qa'
import type { MediaKind } from '@xpscapes/scape-core/scape/media'

/**
 * Pure, zero-I/O prompt construction and status formatting for the Live AI Scape Director.
 */

export type DirectorMode = 'gemini-helium' | 'local-openai' | 'manual'

export const DIRECTOR_MODES: readonly DirectorMode[] = ['gemini-helium', 'local-openai', 'manual']

export const DIRECTOR_QUICK_PROMPTS: readonly string[] = [
  'Darker neon palette + faster hats',
  'Double the mist swell and add a glowing ring',
  'Strip back to minimal pulse',
  'Switch to cosmic starfield with harmonic ribbons',
]

export const DIRECTOR_SESSION_FIELDS: readonly SessionField[] = ['scene', 'look/palette', 'look/change']

export type DirectorScapeSnapshot = {
  readonly title: string
  readonly texts: Readonly<Record<string, string>>
  readonly mediaNames: readonly string[]
  readonly mediaKinds: Readonly<Record<string, MediaKind>>
  readonly session: Readonly<Record<SessionField, string | null>>
}

export type ManualPromptBundle = {
  readonly systemPrefix: string
  readonly userPrompt: string
  readonly combinedPrompt: string
  readonly nonce: string
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Deterministically serializes the current Scape state as clean JSON with sorted entry keys
 * so it can be wrapped in a nonce-authenticated `<scape-data>` prompt-injection fence.
 */
export function serializeDirectorSnapshot(state: DirectorScapeSnapshot): string {
  const sortedTexts: Record<string, string> = {}
  for (const key of Object.keys(state.texts).toSorted(compareAscii)) {
    sortedTexts[key] = state.texts[key]!
  }

  const activeSession: Partial<Record<SessionField, string>> = {}
  for (const field of DIRECTOR_SESSION_FIELDS) {
    const value = state.session[field]
    if (value !== null) activeSession[field] = value
  }

  const media = [...state.mediaNames].toSorted(compareAscii).map((name) => ({
    name,
    kind: state.mediaKinds[name] ?? 'unknown',
  }))

  return JSON.stringify(
    {
      title: state.title,
      texts: sortedTexts,
      ...(Object.keys(activeSession).length > 0 ? { session: activeSession } : {}),
      ...(media.length > 0 ? { media } : {}),
    },
    null,
    2,
  )
}

/**
 * Builds the live Director user-turn prompt with the current Scape snapshot safely wrapped
 * inside `fenceUntrustedScapeData('current-scape', ..., nonce)`.
 * Keeps the static `buildCachedPalSystemPrefix()` untouched so Gemini Helium hits its implicit prompt cache.
 */
export function buildDirectorUserPrompt(
  direction: string,
  state: DirectorScapeSnapshot,
  nonce: string,
  options: { readonly allowSvgWrites?: boolean } = {},
): string {
  const trimmedDirection = direction.trim()
  if (trimmedDirection.length === 0) {
    throw new Error('Live direction prompt must be a non-empty string.')
  }

  const fencedState = fenceUntrustedScapeData('current-scape', serializeDirectorSnapshot(state), nonce)
  const assetHint = options.allowSvgWrites
    ? 'You may write .pal entries, safe inline .svg assets, delete unused .pal entries, or update session words (scene, look/palette, look/change).'
    : 'Emit .pal writes, .pal deletes, and session updates (scene, look/palette, look/change). Prefer zero-asset procedural GPU layers and 2D SDFs rather than creating new .svg files in live Studio.'

  return [
    fencedState,
    '',
    `Live Director request: ${trimmedDirection}`,
    'Apply a clean, surgical live edit while music and visuals keep running uninterrupted.',
    assetHint,
    'Return ONLY a valid JSON object matching { "summary": "...", "edits": [...] }.',
  ].join('\n')
}

/**
 * Builds a complete Copy-Paste / MCP prompt bundle combining the cached Pal v2 system prefix
 * and the nonce-fenced user turn prompt for any external AI tool.
 */
export function buildManualPromptBundle(
  direction: string,
  state: DirectorScapeSnapshot,
  nonce: string,
  options: { readonly allowSvgWrites?: boolean } = {},
): ManualPromptBundle {
  const systemPrefix = buildCachedPalSystemPrefix()
  const userPrompt = buildDirectorUserPrompt(direction, state, nonce, options)
  const combinedPrompt = [systemPrefix, '', '---', '', userPrompt].join('\n')
  return { systemPrefix, userPrompt, combinedPrompt, nonce }
}

/** Formats an Action Monitor block verdict into a clear human-readable halt message. */
export function formatMonitorBlockMessage(verdict: MonitorVerdict): string {
  const details = verdict.violations.map((v) => `[${v.code}] ${v.message}`).join(' ')
  const halt = verdict.stop ? ' Halted (stop: true).' : ''
  return `Blocked by Action Monitor:${details ? ` ${details}` : ''}${halt}`
}

/** Formats error-level QA Sweep faults into a clear preflight rejection message. */
export function formatQaFailureMessage(report: QaSweepReport): string {
  const fatal = report.issues
    .filter((issue) => issue.severity === 'error')
    .map((issue) => `${issue.entry} [${issue.code}]: ${issue.message}`)
  return fatal.length > 0 ? `Preflight QA rejected edits: ${fatal.join(' · ')}` : 'Preflight QA Sweep failed.'
}

/** Formats the compact success badge label summarizing Action Monitor + dual-target shader QA. */
export function formatQaSuccessBadge(report: QaSweepReport): string {
  if (report.scenesChecked > 0) {
    return `Allowed · WGSL+GLSL OK (${report.wgslCompiled}/${report.scenesChecked})`
  }
  return `Allowed · QA OK (${report.controlsSwept} controls)`
}

/** Formats concise per-edit labels for the Studio Director turn log. */
export function summarizeAppliedEdits(edits: readonly ProposedEdit[]): string[] {
  return edits.map((edit) => {
    if (edit.kind === 'write') return edit.name
    if (edit.kind === 'delete') return `-${edit.name}`
    return `${edit.name}=${edit.value ?? 'auto'}`
  })
}
