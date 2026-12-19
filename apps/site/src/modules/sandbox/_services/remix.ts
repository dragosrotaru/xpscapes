import {
  applyProposedEdits,
  evaluateActionBatch,
  fenceUntrustedScapeData,
  type MonitorPolicy,
  type ProposedEdit,
} from '../../../../../../packages/scape-core/src/modules/ai/_domain/action-monitor.ts'
import {
  buildCachedPalSystemPrefix,
  parseEditBatchPayload,
  recommendedThinkingLevel,
  THINKING_LEVELS,
  type ThinkingLevel,
} from '../../../../../../packages/scape-core/src/modules/ai/_domain/prompt-prefix.ts'
import {
  runScapeQaSweep,
  type QaSweepOptions,
} from '../../../../../../packages/scape-core/src/modules/ai/_domain/qa-sweep.ts'
import {
  runModelTurn,
  type ModelBackend,
} from '../../../../../../packages/scape-core/src/modules/ai/_services/helium-client.ts'
import {
  generateParallelVariants,
  type VariantResult,
} from '../../../../../../packages/scape-core/src/modules/ai/_services/variants.ts'
import { extractWorkspaceContent, type SandboxWorkspace } from '../_domain/workspace.ts'

export { recommendedThinkingLevel, THINKING_LEVELS, type ModelBackend, type ThinkingLevel, type VariantResult }

export const VARIANT_COUNTS = [2, 4, 6, 8] as const
export type VariantCount = (typeof VARIANT_COUNTS)[number]

export interface WorkspaceVariantsRequest {
  readonly count: VariantCount
  readonly direction: string
  readonly backend: ModelBackend
  readonly policy?: MonitorPolicy
  readonly qaOptions?: QaSweepOptions
  readonly signal?: AbortSignal
  readonly fetch?: typeof fetch
}

export interface WorkspaceSingleEditRequest {
  readonly direction: string
  readonly backend: ModelBackend
  readonly policy?: MonitorPolicy
  readonly qaOptions?: QaSweepOptions
  readonly signal?: AbortSignal
  readonly fetch?: typeof fetch
}

function generateFenceNonce(): string {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function serializeScapeEntries(texts: Readonly<Record<string, string>>, mediaNames: readonly string[]): string {
  const lines: string[] = []
  for (const name of Object.keys(texts).toSorted()) {
    lines.push(`=== ${name} ===`)
    lines.push(texts[name]!)
    lines.push('')
  }
  if (mediaNames.length > 0) {
    lines.push('=== available-media ===')
    lines.push([...mediaNames].toSorted().join('\n'))
  }
  return lines.join('\n').trim()
}

export function cachedPrefixStats(): { readonly chars: number; readonly approxTokens: number } {
  const prefix = buildCachedPalSystemPrefix()
  return {
    chars: prefix.length,
    approxTokens: Math.floor(prefix.length / 4),
  }
}

/**
 * Fans out 2, 4, 6, or 8 parallel Scape remix calls sharing one immutable cached Pal v2 system prefix.
 */
export async function generateWorkspaceVariants(
  ws: SandboxWorkspace,
  request: WorkspaceVariantsRequest,
): Promise<VariantResult[]> {
  const { texts, mediaNames, mediaKinds } = extractWorkspaceContent(ws)
  const mergedQaOptions: QaSweepOptions = {
    ...request.qaOptions,
    mediaKinds: {
      ...mediaKinds,
      ...request.qaOptions?.mediaKinds,
    },
  }

  return generateParallelVariants({
    count: request.count,
    direction: request.direction,
    currentTexts: texts,
    mediaNames,
    backend: request.backend,
    ...(request.policy ? { policy: request.policy } : {}),
    qaOptions: mergedQaOptions,
    ...(request.signal ? { signal: request.signal } : {}),
    ...(request.fetch ? { fetch: request.fetch } : {}),
  })
}

/**
 * Runs a single focused AI edit turn (defaulting Gemini Helium to `thinking_level: 'medium'`)
 * gated through the exact same nonce fence, Action Monitor, and dual-target WGSL + GLSL QA Sweep.
 */
export async function generateWorkspaceSingleEdit(
  ws: SandboxWorkspace,
  request: WorkspaceSingleEditRequest,
): Promise<VariantResult> {
  if (typeof request.direction !== 'string' || request.direction.trim().length === 0) {
    throw new Error('Describe the edit direction before running AI Remix.')
  }

  request.signal?.throwIfAborted()

  const { texts, mediaNames, mediaKinds } = extractWorkspaceContent(ws)
  const systemInstruction = buildCachedPalSystemPrefix()
  const fencedState = fenceUntrustedScapeData(
    'current-scape',
    serializeScapeEntries(texts, mediaNames),
    generateFenceNonce(),
  )

  const backendForEdit: ModelBackend =
    request.backend.kind === 'gemini-helium'
      ? {
          ...request.backend,
          thinkingLevel: request.backend.thinkingLevel ?? recommendedThinkingLevel('edit'),
        }
      : request.backend

  const input = [
    fencedState,
    '',
    `User direction: ${request.direction.trim()}`,
    'Make a focused, clean Pal Lisp v2 edit that fulfills the direction while keeping every scene compiling to both WGSL and GLSL.',
    'Return ONLY a valid JSON object matching { "summary": "...", "edits": [...] }.',
  ].join('\n')

  let rawReply: string
  try {
    const turn = await runModelTurn(backendForEdit, {
      input,
      systemInstruction,
      task: 'edit',
      ...(request.signal ? { signal: request.signal } : {}),
      ...(request.fetch ? { fetch: request.fetch } : {}),
    })
    rawReply = turn.text
  } catch (error) {
    return {
      index: 0,
      label: 'focused-edit',
      status: 'error',
      error: errorMessage(error),
    }
  }

  let edits: ProposedEdit[]
  let summary: string | undefined
  try {
    const parsed = parseEditBatchPayload(rawReply)
    edits = parsed.edits
    summary = parsed.summary
  } catch (error) {
    return {
      index: 0,
      label: 'focused-edit',
      status: 'invalid',
      error: errorMessage(error),
    }
  }

  const monitor = evaluateActionBatch(edits, texts, request.policy)
  if (monitor.decision === 'block') {
    return {
      index: 0,
      label: 'focused-edit',
      status: 'blocked',
      edits,
      monitor,
      ...(summary !== undefined ? { summary } : {}),
      error: monitor.violations.map((v) => v.message).join(' '),
    }
  }

  const nextTexts = applyProposedEdits(texts, edits)
  const qa = runScapeQaSweep(nextTexts, mediaNames, {
    ...request.qaOptions,
    mediaKinds: {
      ...mediaKinds,
      ...request.qaOptions?.mediaKinds,
    },
  })

  if (!qa.passed) {
    const qaError = qa.issues
      .filter((issue) => issue.severity === 'error')
      .map((issue) => `${issue.entry}: ${issue.message}`)
      .join('; ')
    return {
      index: 0,
      label: 'focused-edit',
      status: 'invalid',
      edits,
      texts: nextTexts,
      monitor,
      qa,
      ...(summary !== undefined ? { summary } : {}),
      error: qaError || 'Scape QA sweep failed.',
    }
  }

  return {
    index: 0,
    label: 'focused-edit',
    status: 'ready',
    edits,
    texts: nextTexts,
    monitor,
    qa,
    ...(summary !== undefined ? { summary } : {}),
  }
}
