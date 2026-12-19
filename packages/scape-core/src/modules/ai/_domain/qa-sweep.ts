import {
  compilePicture,
  compilePictureGlsl,
  MAX_IMAGES,
  MAX_SLOTS,
  type GlslPicture,
  type Picture,
  type Scape,
} from '../../lisp/_domain/compile.ts'
import { evalNumber, type Scope } from '../../lisp/_domain/eval.ts'
import { PLACES } from '../../lisp/_domain/ops.ts'
import { parse, type Ast } from '../../lisp/_domain/parse.ts'
import { usage } from '../../scape/_domain/capabilities.ts'
import { readDefinition } from '../../scape/_domain/forms.ts'
import { inspect } from '../../scape/_domain/inspect.ts'
import { FILE_TYPES, mediaKind, NAME, type MediaKind } from '../../scape/_domain/media.ts'
import { songWords } from '../../scape/_domain/resolve.ts'

/**
 * Deterministic Scape QA sweep engine.
 * Pure, zero I/O fault finder that validates parsing, references, capabilities, dual-target
 * WGSL (WebGPU) + GLSL ES 3.00 (WebGL 2) shader compilation & parity, shader resource budgets,
 * media naming safety, and numeric control finiteness across extreme signal vectors.
 */

export const DEFAULT_QA_MAX_IMAGES = MAX_IMAGES
export const DEFAULT_QA_MAX_SLOTS = 8

export type QaSeverity = 'error' | 'warning'

export type QaIssueCode =
  | 'parse_fault'
  | 'missing_reference'
  | 'wgsl_compile_error'
  | 'glsl_compile_error'
  | 'shader_parity_mismatch'
  | 'texture_budget_exceeded'
  | 'slot_budget_exceeded'
  | 'non_finite_control'
  | 'control_eval_error'
  | 'invalid_media_name'

export type QaIssue = {
  readonly severity: QaSeverity
  readonly entry: string
  readonly code: QaIssueCode
  readonly message: string
}

export type QaSweepOptions = {
  readonly maxImages?: number
  readonly maxSlots?: number
  readonly mediaKinds?: Readonly<Record<string, MediaKind>>
}

export type QaSweepReport = {
  readonly passed: boolean
  readonly scenesChecked: number
  readonly wgslCompiled: number
  readonly glslCompiled: number
  readonly controlsSwept: number
  readonly requiredCapabilities: readonly string[]
  readonly issues: readonly QaIssue[]
}

const SYMBOLIC_LOOK_ENTRIES = new Set(['look/palette', 'look/change'])
const MEDIA_EXTENSIONS = Object.keys(FILE_TYPES).toSorted((a, b) => b.length - a.length)

type SignalVector = {
  readonly label: 'zero' | 'mid' | 'peak'
  readonly signals: Readonly<Record<string, number>>
  readonly places: Readonly<Record<string, number>>
}

const EXTREME_SIGNAL_VECTORS: readonly SignalVector[] = [
  {
    label: 'zero',
    signals: {
      energy: 0,
      onset: 0,
      kick: 0,
      clap: 0,
      hat: 0,
      cymbala: 0,
      bass: 0,
      lyre: 0,
      bassnote: 0,
      lyrenote: 0,
      level: 0,
      low: 0,
      mid: 0,
      high: 0,
      beat: 0,
      bar: 0,
      playing: 0,
      bars: 0,
      time: 0,
      real: 0,
      rise: 0,
      drop: 0,
      step: 0,
      bpm: 120,
      part: 0,
      partbar: 0,
      song: 0,
      songbar: 0,
    },
    places: { x: 0, y: 0, r: 0, a: 0 },
  },
  {
    label: 'mid',
    signals: {
      energy: 0.5,
      onset: 0.5,
      kick: 0.5,
      clap: 0.5,
      hat: 0.5,
      cymbala: 0.5,
      bass: 0.5,
      lyre: 0.5,
      bassnote: 0.5,
      lyrenote: 0.5,
      level: 0.5,
      low: 0.5,
      mid: 0.5,
      high: 0.5,
      beat: 0.5,
      bar: 0.5,
      playing: 1,
      bars: 16,
      time: 16,
      real: 16,
      rise: 0.5,
      drop: 0.5,
      step: 7,
      bpm: 140,
      part: 0.5,
      partbar: 4,
      song: 0.5,
      songbar: 16,
    },
    places: { x: 0.5, y: 0.5, r: 0.5, a: 0.5 },
  },
  {
    label: 'peak',
    signals: {
      energy: 1,
      onset: 1,
      kick: 1,
      clap: 1,
      hat: 1,
      cymbala: 1,
      bass: 1,
      lyre: 1,
      bassnote: 1,
      lyrenote: 1,
      level: 1,
      low: 1,
      mid: 1,
      high: 1,
      beat: 1,
      bar: 1,
      playing: 1,
      bars: 64,
      time: 64,
      real: 64,
      rise: 1,
      drop: 1,
      step: 15,
      bpm: 180,
      part: 1,
      partbar: 16,
      song: 1,
      songbar: 64,
    },
    places: { x: 1, y: 1, r: 1, a: 1 },
  },
]

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function parseMediaName(
  raw: string,
  explicitKinds?: Readonly<Record<string, MediaKind>>,
):
  | { readonly valid: true; readonly stem: string; readonly kind?: MediaKind }
  | { readonly valid: false; readonly reason: string } {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 256) {
    return { valid: false, reason: 'Media filename must be a non-empty string up to 256 characters.' }
  }
  if (/[\p{Cc}\s]/u.test(raw)) {
    return { valid: false, reason: `Media filename "${raw}" contains whitespace or control characters.` }
  }
  if (raw.includes('..') || raw.includes('\\') || raw.startsWith('/') || raw.endsWith('/')) {
    return { valid: false, reason: `Media filename "${raw}" contains unsafe path traversal or slashes.` }
  }
  if (/[A-Z]/.test(raw)) {
    return { valid: false, reason: `Media filename "${raw}" must be strictly lowercase.` }
  }
  if (NAME.test(raw)) {
    const kind = explicitKinds && Object.hasOwn(explicitKinds, raw) ? explicitKinds[raw] : undefined
    return { valid: true, stem: raw, ...(kind ? { kind } : {}) }
  }
  for (const ext of MEDIA_EXTENSIONS) {
    if (raw.endsWith(ext)) {
      const stem = raw.slice(0, -ext.length)
      if (NAME.test(stem)) {
        const mime = FILE_TYPES[ext]!
        return { valid: true, stem, kind: mediaKind(mime) }
      }
    }
  }
  return {
    valid: false,
    reason: `Media filename "${raw}" is not a valid lowercase Scape asset name or supported media extension.`,
  }
}

function isNumericControlEntry(name: string): boolean {
  if (name === 'tempo' || name === 'swing') return true
  if (name.startsWith('control/')) return true
  if (name.startsWith('words/')) return true
  if (name.startsWith('look/') && !SYMBOLIC_LOOK_ENTRIES.has(name)) return true
  return false
}

function classifyCompileBudgetError(message: string): 'texture_budget_exceeded' | 'slot_budget_exceeded' | null {
  if (message.includes(`more than ${MAX_IMAGES} images`)) return 'texture_budget_exceeded'
  if (message.includes(`more than ${MAX_SLOTS} entries`)) return 'slot_budget_exceeded'
  return null
}

function arrayEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function compareParity(wgsl: Picture, glsl: GlslPicture): string[] {
  const diffs: string[] = []
  if (wgsl.slots.length !== glsl.slots.length || !arrayEqual(wgsl.slots, glsl.slots)) {
    diffs.push(`slots (${wgsl.slots.length} WGSL vs ${glsl.slots.length} GLSL)`)
  }
  if (wgsl.images.length !== glsl.images.length || !arrayEqual(wgsl.images, glsl.images)) {
    diffs.push(`images (${wgsl.images.length} WGSL vs ${glsl.images.length} GLSL)`)
  }
  if (wgsl.models.length !== glsl.models.length) {
    diffs.push(`models (${wgsl.models.length} WGSL vs ${glsl.models.length} GLSL)`)
  }
  if (wgsl.videos.length !== glsl.videos.length) {
    diffs.push(`videos (${wgsl.videos.length} WGSL vs ${glsl.videos.length} GLSL)`)
  }
  if (wgsl.texts.length !== glsl.texts.length) {
    diffs.push(`texts (${wgsl.texts.length} WGSL vs ${glsl.texts.length} GLSL)`)
  }
  return diffs
}

function astUsesPlace(ast: Ast): boolean {
  if (typeof ast === 'string') return ast in PLACES
  if (Array.isArray(ast)) return ast.some((item) => astUsesPlace(item))
  return false
}

/**
 * Runs a complete deterministic QA sweep across a Scape's entries and media filenames:
 * 1. Validates media filenames (lowercase and path-safe).
 * 2. Runs `inspect()` to collect all parse faults and missing references.
 * 3. Computes required capabilities via `usage()`.
 * 4. Compiles `'picture'` and every `'scene/*'` entry (swapping each into `scene`) to both
 *    WGSL (`compilePicture`) and GLSL ES 3.00 (`compilePictureGlsl`), verifying parity and budgets.
 * 5. Sweeps numeric controls (`tempo`, `swing`, `look/*`, `control/*`, `words/*`) across zero,
 *    mid, and peak signal vectors via `evalNumber` to catch `NaN` / `±Infinity` / eval faults.
 */
export function runScapeQaSweep(
  texts: Readonly<Record<string, string>>,
  mediaNames: readonly string[] = [],
  options: QaSweepOptions = {},
): QaSweepReport {
  const maxImages = options.maxImages ?? DEFAULT_QA_MAX_IMAGES
  const maxSlots = options.maxSlots ?? DEFAULT_QA_MAX_SLOTS
  const issues: QaIssue[] = []
  const seenIssueKeys = new Set<string>()

  const addIssue = (issue: QaIssue): void => {
    const key = `${issue.severity}\0${issue.entry}\0${issue.code}\0${issue.message}`
    if (seenIssueKeys.has(key)) return
    seenIssueKeys.add(key)
    issues.push(issue)
  }

  // Partition .pal entries from inline .svg image entries (if present in texts).
  const palTexts: Record<string, string> = Object.create(null)
  const validMediaStems = new Set<string>()
  const mediaKindByStem = new Map<string, MediaKind>()

  for (const key of Object.keys(texts).toSorted(compareAscii)) {
    if (key.endsWith('.svg')) {
      const parsed = parseMediaName(key, options.mediaKinds)
      if (!parsed.valid) {
        addIssue({ severity: 'error', entry: key, code: 'invalid_media_name', message: parsed.reason })
      } else {
        validMediaStems.add(parsed.stem)
        mediaKindByStem.set(parsed.stem, 'image')
      }
    } else {
      palTexts[key] = texts[key]!
    }
  }

  // 1. Validate caller-provided media filenames.
  for (const mediaName of mediaNames) {
    const parsed = parseMediaName(mediaName, options.mediaKinds)
    if (!parsed.valid) {
      addIssue({
        severity: 'error',
        entry: typeof mediaName === 'string' ? mediaName : String(mediaName),
        code: 'invalid_media_name',
        message: parsed.reason,
      })
      continue
    }
    validMediaStems.add(parsed.stem)
    if (parsed.kind) mediaKindByStem.set(parsed.stem, parsed.kind)
  }

  const assetStems = [...validMediaStems].toSorted(compareAscii)
  const mediaListForUsage = [...mediaKindByStem.values()].map((kind) => ({ kind }))

  // 2. Inspect all .pal entries for parse faults and unresolved references.
  const inventory = inspect(palTexts, {}, assetStems)
  for (const entryName of Object.keys(inventory.entries).toSorted(compareAscii)) {
    const desc = inventory.entries[entryName]!
    if (desc.fault) {
      addIssue({
        severity: 'error',
        entry: entryName,
        code: 'parse_fault',
        message: desc.fault,
      })
    }
    for (const ref of desc.missing) {
      addIssue({
        severity: 'error',
        entry: entryName,
        code: 'missing_reference',
        message: `Unresolved reference "${ref}".`,
      })
    }
  }

  // 3. Report required capabilities via usage().
  const requiredCapabilities = usage(palTexts, mediaListForUsage)

  // Parse all valid .pal entries into ASTs once for compilation & control sweeps.
  const baseForms = new Map<string, Ast>()
  for (const name of Object.keys(palTexts).toSorted(compareAscii)) {
    try {
      baseForms.set(name, parse(palTexts[name]!))
    } catch {
      /* Already reported as parse_fault by inspect(). */
    }
  }

  const knownSongWords = songWords((n) => baseForms.get(n))

  // 4. Discover visual scenes: 'picture' + every 'scene/*' entry, swapping each scene into 'scene'.
  const discoveredScenes: string[] = []
  if (Object.hasOwn(palTexts, 'picture')) discoveredScenes.push('picture')
  for (const name of Object.keys(palTexts).toSorted(compareAscii)) {
    if (name.startsWith('scene/')) discoveredScenes.push(name)
  }

  const pictureUsesScene = inventory.entries['picture']?.reads.includes('scene') ?? false
  let scenesChecked = 0
  let wgslCompiled = 0
  let glslCompiled = 0

  for (const sceneName of discoveredScenes) {
    scenesChecked += 1
    const sceneAst = baseForms.get(sceneName)
    if (sceneAst === undefined) continue

    const formsForScene = new Map(baseForms)
    let rootAst = sceneAst
    if (sceneName.startsWith('scene/')) {
      formsForScene.set('scene', sceneAst)
      if (pictureUsesScene && baseForms.has('picture')) {
        rootAst = baseForms.get('picture')!
      }
    }

    const scape: Scape = {
      lookup: (name) => formsForScene.get(name),
      isImage: (name) => {
        if (!validMediaStems.has(name)) return false
        const kind = mediaKindByStem.get(name)
        return kind === undefined || kind === 'image'
      },
      isModel: (name) => {
        if (!validMediaStems.has(name)) return false
        const kind = mediaKindByStem.get(name)
        return kind === undefined || kind === 'model'
      },
      isVideo: (name) => {
        if (!validMediaStems.has(name)) return false
        const kind = mediaKindByStem.get(name)
        return kind === undefined || kind === 'video'
      },
      isWord: (name) => knownSongWords.has(name),
    }

    let wgslResult: Picture | undefined
    let glslResult: GlslPicture | undefined

    try {
      wgslResult = compilePicture(rootAst, scape, [], [])
      wgslCompiled += 1
    } catch (error) {
      const msg = errorMessage(error)
      const budgetCode = classifyCompileBudgetError(msg)
      addIssue({
        severity: 'error',
        entry: sceneName,
        code: budgetCode ?? 'wgsl_compile_error',
        message: msg,
      })
    }

    try {
      glslResult = compilePictureGlsl(rootAst, scape, [], [])
      glslCompiled += 1
    } catch (error) {
      const msg = errorMessage(error)
      const budgetCode = classifyCompileBudgetError(msg)
      addIssue({
        severity: 'error',
        entry: sceneName,
        code: budgetCode ?? 'glsl_compile_error',
        message: msg,
      })
    }

    if (wgslResult && glslResult) {
      const parityDiffs = compareParity(wgslResult, glslResult)
      if (parityDiffs.length > 0) {
        addIssue({
          severity: 'error',
          entry: sceneName,
          code: 'shader_parity_mismatch',
          message: `WGSL/GLSL parity mismatch on ${parityDiffs.join(', ')}.`,
        })
      }
    }

    const compiled = wgslResult ?? glslResult
    if (compiled) {
      if (compiled.images.length > maxImages) {
        addIssue({
          severity: 'error',
          entry: sceneName,
          code: 'texture_budget_exceeded',
          message: `Scene uses ${compiled.images.length} texture bindings, exceeding budget of ${maxImages}.`,
        })
      }
      if (compiled.slots.length > maxSlots) {
        addIssue({
          severity: 'error',
          entry: sceneName,
          code: 'slot_budget_exceeded',
          message: `Scene reads ${compiled.slots.length} uniform slots, exceeding budget of ${maxSlots}.`,
        })
      }
    }
  }

  // 5. Sweep numeric controls across extreme signal vectors (zero, mid, peak).
  const controlEntries = Object.keys(palTexts).filter(isNumericControlEntry).toSorted(compareAscii)
  let controlsSwept = 0

  for (const name of controlEntries) {
    const ast = baseForms.get(name)
    if (ast === undefined) continue
    const desc = inventory.entries[name]

    let targetAst: Ast = ast
    let includePlaces = false
    if (name.startsWith('words/')) {
      try {
        const def = readDefinition(name, ast)
        targetAst = [def.name]
        includePlaces = astUsesPlace(def.body)
      } catch (error) {
        if (!desc?.fault) {
          addIssue({
            severity: 'error',
            entry: name,
            code: 'parse_fault',
            message: errorMessage(error),
          })
        }
        continue
      }
    }

    controlsSwept += 1
    let reportedNonFinite = false
    let reportedEvalError = false

    for (const vector of EXTREME_SIGNAL_VECTORS) {
      const signals: Record<string, number> = { ...vector.signals }
      for (const word of knownSongWords) {
        if (!Object.hasOwn(signals, word)) {
          signals[word] = vector.label === 'zero' ? 0 : vector.label === 'mid' ? 0.5 : 1
        }
      }
      if (includePlaces) {
        Object.assign(signals, vector.places)
      }
      const scope: Scope = {
        signals,
        lookup: (key) => baseForms.get(key),
      }
      try {
        const value = evalNumber(targetAst, scope)
        if (!Number.isFinite(value) && !reportedNonFinite) {
          reportedNonFinite = true
          addIssue({
            severity: 'error',
            entry: name,
            code: 'non_finite_control',
            message: `Control "${name}" evaluated to non-finite value (${String(value)}) under ${vector.label} signal vector.`,
          })
        }
      } catch (error) {
        if (!reportedEvalError && (!desc || desc.missing.length === 0)) {
          reportedEvalError = true
          addIssue({
            severity: 'error',
            entry: name,
            code: 'control_eval_error',
            message: `Control "${name}" failed evaluation under ${vector.label} signal vector: ${errorMessage(error)}`,
          })
        }
      }
    }
  }

  // Deterministic ordering by (severity, entry, code, message).
  const sortedIssues = issues.toSorted(
    (a, b) =>
      compareAscii(a.severity, b.severity) ||
      compareAscii(a.entry, b.entry) ||
      compareAscii(a.code, b.code) ||
      compareAscii(a.message, b.message),
  )

  return {
    passed: sortedIssues.every((issue) => issue.severity !== 'error'),
    scenesChecked,
    wgslCompiled,
    glslCompiled,
    controlsSwept,
    requiredCapabilities,
    issues: sortedIssues,
  }
}
