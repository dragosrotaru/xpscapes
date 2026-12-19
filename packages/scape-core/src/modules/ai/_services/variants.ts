import {
  applyProposedEdits,
  evaluateActionBatch,
  fenceUntrustedScapeData,
  type MonitorPolicy,
  type MonitorVerdict,
  type ProposedEdit,
} from '../_domain/action-monitor.ts'
import {
  buildCachedPalSystemPrefix,
  parseEditBatchPayload,
  recommendedThinkingLevel,
} from '../_domain/prompt-prefix.ts'
import { runScapeQaSweep, type QaSweepOptions, type QaSweepReport } from '../_domain/qa-sweep.ts'
import { runModelTurn, type ModelBackend } from './helium-client.ts'

/**
 * Parallel multi-variant Scape remix runner (2..16 simultaneous side-by-side variants).
 * Shares one immutable cached system prefix across all parallel calls so Gemini Helium calls 2..N
 * hit implicit prompt caching, then gates every variant through the Action Monitor and QA Sweep.
 */

export const MIN_VARIANTS = 2
export const MAX_VARIANTS = 16
export const DEFAULT_VARIANT_COUNT = 4

export type VariantLens = {
  readonly label: string
  readonly directive: string
}

export const VARIANT_LENSES: readonly VariantLens[] = [
  {
    label: 'minimal-geometry',
    directive:
      'Focus on minimalist architectural 2D SDF geometry, crisp negative space, and restrained palette contrast.',
  },
  {
    label: 'kinetic-pulse',
    directive: 'Drive high-energy audio-reactive motion tightly coupled to kick, low, and beat transients.',
  },
  {
    label: 'atmospheric-drift',
    directive: 'Sculpt slow hypnotic atmospheric motion using bars, mist, steam, ribbons, and long breathing swells.',
  },
  {
    label: 'fractal-depth',
    directive: 'Build deep recursive visual depth using mandel, julia, bulb, or sponge with subtle hue drift.',
  },
  {
    label: 'cosmic-horizon',
    directive: 'Frame an expansive space and horizon perspective with stars, grid, and layered particle parallax.',
  },
  {
    label: 'kaleido-symmetry',
    directive: 'Create crystalline radial symmetry using kaleid, mirror, tile, and slow rotation.',
  },
  {
    label: 'typography-hud',
    directive: 'Pair procedural shaders with crisp live-performance typography cards and telemetry via the text layer.',
  },
  {
    label: 'warm-analog',
    directive: 'Emphasize warm harmonic richness with rhodes, organ, or triangle synth voicings and luminous overlays.',
  },
  {
    label: 'acid-tension',
    directive:
      'Introduce driving rhythmic tension with resonant acid or growl bass movement and warped high-contrast layers.',
  },
  {
    label: 'procedural-world',
    directive: 'Stage a 3D procedural landscape journey (field, ocean, or land) synchronized to tempo and energy.',
  },
  {
    label: 'polyrhythmic-shimmer',
    directive: 'Weave sparkling melodic motion using arp, bell, or marimba figures paired with rings and particles.',
  },
  {
    label: 'nocturne-shadow',
    directive:
      'Favor dark nocturnal cinema with deep shadows, measured oculus or columns framing, and sparse highlights.',
  },
  {
    label: 'chromatic-bloom',
    directive: 'Explore expressive palette-shifting bloom combining hue, tint, blend, and smooth smin SDF silhouettes.',
  },
  {
    label: 'glitch-quantized',
    directive: 'Use stepped quantized motion and rhythmic cuts with quant, square, pulse-wave, and pixel layers.',
  },
  {
    label: 'sculpted-monolith',
    directive: 'Anchor the frame around a monumental central SDF silhouette masking mosaic or caldarium textures.',
  },
  {
    label: 'polyphonic-swell',
    directive:
      'Build an evolving orchestral swell using reusable words/* macros, pad or brass chords, and harmonic ribbons.',
  },
]

export type VariantStatus = 'ready' | 'blocked' | 'invalid' | 'error'

export type VariantResult = {
  readonly index: number
  readonly label: string
  readonly status: VariantStatus
  readonly edits?: readonly ProposedEdit[]
  readonly texts?: Readonly<Record<string, string>>
  readonly qa?: QaSweepReport
  readonly monitor?: MonitorVerdict
  readonly summary?: string
  readonly error?: string
}

export type GenerateParallelVariantsOptions = {
  readonly count?: number
  readonly direction: string
  readonly currentTexts: Readonly<Record<string, string>>
  readonly mediaNames?: readonly string[]
  readonly backend: ModelBackend
  readonly policy?: MonitorPolicy
  readonly qaOptions?: QaSweepOptions
  readonly signal?: AbortSignal
  readonly fetch?: typeof fetch
  readonly nonce?: string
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

function buildVariantInput(
  fencedState: string,
  direction: string,
  index: number,
  count: number,
  lens: VariantLens,
): string {
  return [
    fencedState,
    '',
    `User direction: ${direction.trim()}`,
    `Variant ${index + 1} of ${count} — Creative lens "${lens.label}": ${lens.directive}`,
    'Return ONLY a valid JSON object matching { "summary": "...", "edits": [...] }.',
  ].join('\n')
}

/**
 * Fans out `count` (2..16, default 4) parallel Scape remix calls via `Promise.allSettled`,
 * sharing one immutable cached Pal v2 system prefix across every call, then deterministically
 * vetting every response through JSON parsing, the Out-of-Model Action Monitor, immutable cloning,
 * and dual-target WGSL + GLSL QA Sweep.
 */
export async function generateParallelVariants(options: GenerateParallelVariantsOptions): Promise<VariantResult[]> {
  const count = options.count ?? DEFAULT_VARIANT_COUNT
  if (!Number.isSafeInteger(count) || count < MIN_VARIANTS || count > MAX_VARIANTS) {
    throw new Error(`Variant count must be an integer between ${MIN_VARIANTS} and ${MAX_VARIANTS}.`)
  }
  if (typeof options.direction !== 'string' || options.direction.trim().length === 0) {
    throw new Error('Variant direction must be a non-empty string.')
  }

  options.signal?.throwIfAborted()

  const mediaNames = options.mediaNames ?? []
  const nonce = options.nonce ?? generateFenceNonce()
  const systemInstruction = buildCachedPalSystemPrefix()
  const fencedState = fenceUntrustedScapeData(
    'current-scape',
    serializeScapeEntries(options.currentTexts, mediaNames),
    nonce,
  )

  // Default to recommendedThinkingLevel('variant') ('low') on Gemini Helium unless explicitly overridden.
  const backendForVariants: ModelBackend =
    options.backend.kind === 'gemini-helium'
      ? {
          ...options.backend,
          thinkingLevel: options.backend.thinkingLevel ?? recommendedThinkingLevel('variant'),
        }
      : options.backend

  const lenses = VARIANT_LENSES.slice(0, count)

  const settled = await Promise.allSettled(
    lenses.map((lens, index) =>
      runModelTurn(backendForVariants, {
        input: buildVariantInput(fencedState, options.direction, index, count, lens),
        systemInstruction,
        task: 'variant',
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.fetch ? { fetch: options.fetch } : {}),
      }),
    ),
  )

  return settled.map((outcome, index): VariantResult => {
    const label = lenses[index]!.label
    if (outcome.status === 'rejected') {
      return {
        index,
        label,
        status: 'error',
        error: errorMessage(outcome.reason),
      }
    }

    let edits: ProposedEdit[]
    let summary: string | undefined
    try {
      const parsed = parseEditBatchPayload(outcome.value.text)
      edits = parsed.edits
      summary = parsed.summary
    } catch (error) {
      return {
        index,
        label,
        status: 'invalid',
        error: errorMessage(error),
      }
    }

    const monitor = evaluateActionBatch(edits, options.currentTexts, options.policy)
    if (monitor.decision === 'block') {
      return {
        index,
        label,
        status: 'blocked',
        edits,
        monitor,
        ...(summary !== undefined ? { summary } : {}),
        error: monitor.violations.map((v) => v.message).join(' '),
      }
    }

    const nextTexts = applyProposedEdits(options.currentTexts, edits)
    const qa = runScapeQaSweep(nextTexts, mediaNames, options.qaOptions)
    if (!qa.passed) {
      const qaError = qa.issues
        .filter((issue) => issue.severity === 'error')
        .map((issue) => `${issue.entry}: ${issue.message}`)
        .join('; ')
      return {
        index,
        label,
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
      index,
      label,
      status: 'ready',
      edits,
      texts: nextTexts,
      monitor,
      qa,
      ...(summary !== undefined ? { summary } : {}),
    }
  })
}
