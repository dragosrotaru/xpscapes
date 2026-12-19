import {
  evaluateActionBatch,
  type MonitorPolicy,
} from '../../../../../../packages/scape-core/src/modules/ai/_domain/action-monitor.ts'
import {
  runScapeQaSweep,
  type QaIssue,
  type QaSweepOptions,
  type QaSweepReport,
} from '../../../../../../packages/scape-core/src/modules/ai/_domain/qa-sweep.ts'
import type { VariantResult } from '../../../../../../packages/scape-core/src/modules/ai/_services/variants.ts'
import {
  MAX_BYTES,
  fileRole,
  pack,
  unpack,
} from '../../../../../../packages/scape-core/src/modules/package/_domain/package.ts'
import { usage } from '../../../../../../packages/scape-core/src/modules/scape/_domain/capabilities.ts'
import { header } from '../../../../../../packages/scape-core/src/modules/scape/_domain/header.ts'
import { inspect, type Control } from '../../../../../../packages/scape-core/src/modules/scape/_domain/inspect.ts'
import {
  FILE_TYPES,
  NAME,
  mediaKind,
  type MediaKind,
} from '../../../../../../packages/scape-core/src/modules/scape/_domain/media.ts'

export const MAX_ENTRY_BYTES = 64 * 1024
export const MAX_WORKSPACE_FILES = 256
const MAX_PATH_LENGTH = 512

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

export type StarterId = 'first-light' | 'blank'

export interface StarterPreset {
  readonly id: StarterId
  readonly name: string
  readonly summary: string
  readonly files: Readonly<Record<string, string>>
}

export interface ReadonlyBinaryFile {
  readonly path: string
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly role: 'media' | 'statement' | 'program'
  readonly entryName?: string
  readonly mime?: string
  readonly kind?: MediaKind
}

export interface SandboxWorkspace {
  readonly starterId: StarterId | 'imported'
  readonly files: Readonly<Record<string, string>>
  readonly media: Readonly<Record<string, ReadonlyBinaryFile>>
}

export interface EntryAnalysis {
  readonly path: string
  readonly name: string
  readonly reads: readonly string[]
  readonly usedBy: readonly string[]
  readonly missing: readonly string[]
  readonly signals: readonly string[]
  readonly controls: readonly Control[]
  readonly bytes: number
  readonly fault?: string
}

export interface WorkspaceAnalysis {
  readonly title: string
  readonly language: number
  readonly headerFault?: string
  readonly entries: readonly EntryAnalysis[]
  readonly entriesByPath: Readonly<Record<string, EntryAnalysis>>
  readonly faultCount: number
  readonly missingCount: number
  readonly requiredCapabilities: readonly string[]
  readonly mediaNames: readonly string[]
}

export type { MonitorPolicy, QaIssue, QaSweepOptions, QaSweepReport, VariantResult }

export interface WorkspaceContentSnapshot {
  readonly texts: Readonly<Record<string, string>>
  readonly mediaNames: readonly string[]
  readonly mediaKinds: Readonly<Record<string, MediaKind>>
}

export interface ExportedArchive {
  readonly data: Uint8Array<ArrayBuffer>
  readonly id: string
  readonly fileName: string
  readonly fileCount: number
}

export const STARTERS: Readonly<Record<StarterId, StarterPreset>> = Object.freeze({
  'first-light': Object.freeze({
    id: 'first-light',
    name: 'First Light',
    summary: 'Canonical starter: swelling word, dawn synth, keys pattern, oculus, rings and mist.',
    files: Object.freeze({
      'scape.pal': '(scape "First Light" :language 2)',
      'content/tempo.pal': '96',
      'content/words/swell.pal': [
        '(define swell',
        '  :length (bars 4)',
        '  :depth (range 0 0.5 0.35 0.01)',
        '  (- 0.5 (* depth (cos (* 2 pi (/ bars length))))))',
      ].join('\n'),
      'content/control/glow.pal': '(swell)',
      'content/synth/dawn.pal': [
        '(synth',
        '  (osc triangle :level 0.8)',
        '  (osc sine :octave 1 :level control/glow)',
        '  (env :attack 0.04 :decay 0.18 :sustain 0.45 :release 0.7))',
      ].join('\n'),
      'content/band/keys.pal': '(synth/dawn :notes (0 . . . 4 . . . 7 . . . 2 . . .) :gate 3 :hall 0.35 :level 0.45)',
      'content/picture.pal':
        '(stack (oculus :panels 18 :eye (+ 0.1 (* 0.2 control/glow))) (rings :glow control/glow) (mist control/glow))',
    }),
  }),
  blank: Object.freeze({
    id: 'blank',
    name: 'Blank Scape',
    summary: 'Minimal Pal v2 canvas with tempo, active scene selector, sky scene and stacked picture.',
    files: Object.freeze({
      'scape.pal': '(scape "Blank Scape" :language 2)',
      'content/tempo.pal': '112',
      'content/scene/sky.pal': '(stack (stars :density 0.9 :speed 0.35 :twinkle 0.65) (mist 0.25))',
      'content/scene.pal': 'scene/sky',
      'content/picture.pal': '(stack scene (rings :glow 0.35))',
    }),
  }),
})

export function utf8ByteLength(text: string): number {
  return encoder.encode(text).byteLength
}

function cloneBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy
}

function assertByteLimit(text: string, path: string): Uint8Array<ArrayBuffer> {
  const encoded = encoder.encode(text)
  if (encoded.byteLength > MAX_ENTRY_BYTES) {
    throw new Error(
      `Entry "${path}" is ${encoded.byteLength} bytes, which exceeds the ${MAX_ENTRY_BYTES} byte (64 KiB) limit.`,
    )
  }
  return cloneBytes(encoded)
}

function totalFileCount(ws: SandboxWorkspace): number {
  return Object.keys(ws.files).length + Object.keys(ws.media).length
}

function entryNameFromPalPath(path: string): string {
  return path.slice('content/'.length, -'.pal'.length)
}

function hasMediaEntryNameInRecord(
  media: Readonly<Record<string, ReadonlyBinaryFile>>,
  name: string,
  ignorePath?: string,
): boolean {
  for (const item of Object.values(media)) {
    if (ignorePath && item.path === ignorePath) continue
    if (item.role === 'media' && item.entryName === name) return true
  }
  return false
}

function hasMediaEntryName(ws: SandboxWorkspace, name: string): boolean {
  return hasMediaEntryNameInRecord(ws.media, name)
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function hasControlOrBackslash(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f || code === 0x5c) return true
  }
  return false
}

/**
 * Validates an editable `.pal` workspace path: `'scape.pal'` or `'content/<segments>.pal'`
 * where every segment matches lowercase `[a-z0-9][a-z0-9_-]*`.
 */
export function validateWorkspacePath(path: string): string {
  if (typeof path !== 'string' || path.length === 0 || path.length > MAX_PATH_LENGTH) {
    throw new Error('Workspace path must be a non-empty string up to 512 characters.')
  }
  if (hasControlOrBackslash(path)) {
    throw new Error('Workspace path contains forbidden control characters or backslashes.')
  }
  if (path.startsWith('/') || path.endsWith('/') || path.includes('..') || path.includes('//')) {
    throw new Error(`Invalid workspace path "${path}".`)
  }
  if (path === 'scape.pal') return path
  if (!path.startsWith('content/') || !path.endsWith('.pal')) {
    throw new Error(`Editable path "${path}" must be "scape.pal" or "content/<name>.pal".`)
  }
  const entry = path.slice('content/'.length, -'.pal'.length)
  if (!NAME.test(entry)) {
    throw new Error(
      `Invalid entry name "${entry}". Use lowercase letters, digits, hyphens or underscores separated by "/".`,
    )
  }
  return path
}

/**
 * Normalizes a user-supplied entry name (e.g. `scene/dusk`, `scene/dusk.pal`, or `content/scene/dusk.pal`)
 * into a validated `content/<name>.pal` path. Rejects `scape.pal`, traversal, uppercase, and non-`.pal` extensions.
 */
export function normalizePalEntryPath(entryName: string): string {
  if (typeof entryName !== 'string') throw new Error('Entry name must be a string.')
  const raw = entryName.trim()
  if (!raw) throw new Error('Enter a name such as scene/dusk or words/drift.')
  if (hasControlOrBackslash(raw) || raw.startsWith('/') || raw.includes('..') || raw.includes('//')) {
    throw new Error(`Invalid entry name "${entryName}".`)
  }
  if (raw === 'scape.pal') throw new Error('Cannot use "scape.pal" as a content entry name.')

  const withPrefix = raw.startsWith('content/') ? raw : `content/${raw}`
  const lastSlash = withPrefix.lastIndexOf('/')
  const leaf = withPrefix.slice(lastSlash + 1)
  const candidate = leaf.includes('.') ? withPrefix : `${withPrefix}.pal`
  const validated = validateWorkspacePath(candidate)
  if (validated === 'scape.pal') throw new Error('Cannot use "scape.pal" as a content entry name.')
  return validated
}

export function defaultEntrySource(entryName: string): string {
  if (entryName.startsWith('scene/')) {
    return '(stack (stars :density 0.8 :speed 0.4) (mist 0.25))'
  }
  if (entryName.startsWith('control/')) {
    return '0.5'
  }
  if (entryName.startsWith('words/')) {
    const word = entryName.slice('words/'.length)
    return [
      `(define ${word}`,
      '  :length (bars 4)',
      '  :depth (range 0 0.5 0.3 0.01)',
      '  (- 0.5 (* depth (cos (* 2 pi (/ bars length))))))',
    ].join('\n')
  }
  if (entryName.startsWith('synth/')) {
    return [
      '(synth',
      '  (osc triangle :level 0.7)',
      '  (env :attack 0.02 :decay 0.2 :sustain 0.45 :release 0.5))',
    ].join('\n')
  }
  if (entryName.startsWith('band/')) {
    return '(pluck :notes (0 . . . 4 . . . 7 . . . 2 . . .) :level 0.4)'
  }
  return '0'
}

export function sanitizeArchiveFileName(title: string): string {
  const slug = title
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '')
  return `${slug || 'scape'}.scape`
}

export function sortedWorkspacePaths(ws: SandboxWorkspace): string[] {
  const rest = Object.keys(ws.files)
    .filter((path) => path !== 'scape.pal')
    .toSorted()
  return Object.hasOwn(ws.files, 'scape.pal') ? ['scape.pal', ...rest] : rest
}

export function createWorkspace(starterId: StarterId): SandboxWorkspace {
  const preset = STARTERS[starterId]
  if (!preset) throw new Error(`Unknown starter "${String(starterId)}".`)
  const files: Record<string, string> = {}
  for (const [path, text] of Object.entries(preset.files)) {
    validateWorkspacePath(path)
    assertByteLimit(text, path)
    files[path] = text
  }
  return Object.freeze({
    starterId,
    files: Object.freeze(files),
    media: Object.freeze({}),
  })
}

export function updateTextFile(ws: SandboxWorkspace, path: string, text: string): SandboxWorkspace {
  const validPath = validateWorkspacePath(path)
  if (typeof text !== 'string') throw new Error('File content must be text.')
  assertByteLimit(text, validPath)
  if (!Object.hasOwn(ws.files, validPath)) {
    throw new Error(`Entry "${validPath}" does not exist in this workspace.`)
  }
  return Object.freeze({
    starterId: ws.starterId,
    files: Object.freeze({ ...ws.files, [validPath]: text }),
    media: ws.media,
  })
}

export function addPalEntry(ws: SandboxWorkspace, entryName: string, initialText?: string): SandboxWorkspace {
  const path = normalizePalEntryPath(entryName)
  if (Object.hasOwn(ws.files, path)) {
    throw new Error(`Entry "${path}" already exists.`)
  }
  const name = entryNameFromPalPath(path)
  if (hasMediaEntryName(ws, name)) {
    throw new Error(`A binary media asset already uses the entry name "${name}".`)
  }
  if (totalFileCount(ws) >= MAX_WORKSPACE_FILES) {
    throw new Error(`Workspace cannot contain more than ${MAX_WORKSPACE_FILES} files.`)
  }
  const text = initialText ?? defaultEntrySource(name)
  assertByteLimit(text, path)
  return Object.freeze({
    starterId: ws.starterId,
    files: Object.freeze({ ...ws.files, [path]: text }),
    media: ws.media,
  })
}

export function renamePalEntry(ws: SandboxWorkspace, fromPath: string, toEntryName: string): SandboxWorkspace {
  const sourcePath = validateWorkspacePath(fromPath)
  if (sourcePath === 'scape.pal') {
    throw new Error('Cannot rename scape.pal.')
  }
  if (!Object.hasOwn(ws.files, sourcePath)) {
    throw new Error(`Entry "${sourcePath}" does not exist.`)
  }
  const targetPath = normalizePalEntryPath(toEntryName)
  if (targetPath === sourcePath) {
    throw new Error(`Entry is already named "${sourcePath}".`)
  }
  if (Object.hasOwn(ws.files, targetPath)) {
    throw new Error(`Entry "${targetPath}" already exists.`)
  }
  const targetName = entryNameFromPalPath(targetPath)
  if (hasMediaEntryName(ws, targetName)) {
    throw new Error(`A binary media asset already uses the entry name "${targetName}".`)
  }
  const nextFiles: Record<string, string> = {}
  for (const [key, value] of Object.entries(ws.files)) {
    if (key !== sourcePath) nextFiles[key] = value
  }
  nextFiles[targetPath] = ws.files[sourcePath]!
  return Object.freeze({
    starterId: ws.starterId,
    files: Object.freeze(nextFiles),
    media: ws.media,
  })
}

export function deletePalEntry(ws: SandboxWorkspace, path: string): SandboxWorkspace {
  const validPath = validateWorkspacePath(path)
  if (validPath === 'scape.pal') {
    throw new Error('Cannot delete scape.pal.')
  }
  if (!Object.hasOwn(ws.files, validPath)) {
    throw new Error(`Entry "${validPath}" does not exist.`)
  }
  const nextFiles: Record<string, string> = {}
  for (const [key, value] of Object.entries(ws.files)) {
    if (key !== validPath) nextFiles[key] = value
  }
  return Object.freeze({
    starterId: ws.starterId,
    files: Object.freeze(nextFiles),
    media: ws.media,
  })
}

export async function importScapeArchive(bytes: Uint8Array, expectedId?: string): Promise<SandboxWorkspace> {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new Error('Choose a non-empty .scape archive.')
  }
  if (bytes.byteLength > MAX_BYTES) {
    throw new Error('Archive exceeds the 256 MiB package limit.')
  }
  const unpacked = await unpack(cloneBytes(bytes), expectedId)
  if (unpacked.book !== undefined || !unpacked.files.has('scape.pal')) {
    throw new Error('This archive is a page package rather than a Pal Scape (missing scape.pal).')
  }
  if (unpacked.files.size > MAX_WORKSPACE_FILES) {
    throw new Error(`Archive contains ${unpacked.files.size} files, exceeding the ${MAX_WORKSPACE_FILES} file limit.`)
  }

  const files: Record<string, string> = {}
  const media: Record<string, ReadonlyBinaryFile> = {}

  for (const [path, body] of unpacked.files) {
    const role = fileRole(path)
    if (role === 'header' || role === 'entry') {
      const validPath = validateWorkspacePath(path)
      if (body.byteLength > MAX_ENTRY_BYTES) {
        throw new Error(`Entry "${validPath}" exceeds the ${MAX_ENTRY_BYTES} byte (64 KiB) limit.`)
      }
      files[validPath] = decoder.decode(body)
    } else if (role === 'media' || role === 'statement' || role === 'program') {
      const copy = cloneBytes(body)
      if (role === 'media') {
        const dot = path.lastIndexOf('.')
        const entryName = path.slice('content/'.length, dot)
        const ext = path.slice(dot)
        const mime = FILE_TYPES[ext]
        const kind = mime ? mediaKind(mime) : undefined
        media[path] = Object.freeze({ path, bytes: copy, role, entryName, mime, kind })
      } else {
        media[path] = Object.freeze({ path, bytes: copy, role })
      }
    }
  }

  if (!Object.hasOwn(files, 'scape.pal')) {
    throw new Error('Archive is missing scape.pal.')
  }

  return Object.freeze({
    starterId: 'imported',
    files: Object.freeze(files),
    media: Object.freeze(media),
  })
}

export async function exportScapeArchive(ws: SandboxWorkspace): Promise<ExportedArchive> {
  if (!Object.hasOwn(ws.files, 'scape.pal')) {
    throw new Error('Workspace must include scape.pal.')
  }
  if (totalFileCount(ws) > MAX_WORKSPACE_FILES) {
    throw new Error(`Workspace exceeds the ${MAX_WORKSPACE_FILES} file limit.`)
  }

  const fileMap = new Map<string, Uint8Array<ArrayBuffer>>()
  for (const [path, text] of Object.entries(ws.files)) {
    const validPath = validateWorkspacePath(path)
    fileMap.set(validPath, assertByteLimit(text, validPath))
  }
  for (const [path, item] of Object.entries(ws.media)) {
    fileRole(path)
    if (fileMap.has(path)) {
      throw new Error(`Duplicate archive path "${path}".`)
    }
    fileMap.set(path, cloneBytes(item.bytes))
  }

  const { data, id } = await pack(fileMap)

  let title = 'scape'
  try {
    title = header(ws.files['scape.pal']!).title
  } catch {
    title = 'scape'
  }

  return {
    data,
    id,
    fileName: sanitizeArchiveFileName(title),
    fileCount: fileMap.size,
  }
}

export function analyzeWorkspace(ws: SandboxWorkspace): WorkspaceAnalysis {
  let title = 'Untitled Scape'
  let language = 2
  let headerFault: string | undefined

  const rawHeader = ws.files['scape.pal']
  if (rawHeader === undefined) {
    headerFault = 'Missing scape.pal header.'
  } else {
    try {
      const parsed = header(rawHeader)
      title = parsed.title
      language = parsed.language
    } catch (cause) {
      headerFault = cause instanceof Error ? cause.message : String(cause)
    }
  }

  const texts: Record<string, string> = Object.create(null)
  const pathByName = new Map<string, string>()
  for (const [path, text] of Object.entries(ws.files)) {
    if (path === 'scape.pal') continue
    if (!path.startsWith('content/') || !path.endsWith('.pal')) continue
    const name = entryNameFromPalPath(path)
    texts[name] = text
    pathByName.set(name, path)
  }

  const mediaNames: string[] = []
  const mediaKinds: Array<{ kind: MediaKind }> = []
  for (const item of Object.values(ws.media)) {
    if (item.role === 'media' && item.entryName) {
      mediaNames.push(item.entryName)
      if (item.kind) mediaKinds.push({ kind: item.kind })
    }
  }
  mediaNames.sort()

  const entries: EntryAnalysis[] = []
  const entriesByPath: Record<string, EntryAnalysis> = {}
  let faultCount = headerFault ? 1 : 0
  let missingCount = 0

  try {
    const inventory = inspect(texts, {}, mediaNames)
    for (const name of Object.keys(inventory.entries).toSorted()) {
      const desc = inventory.entries[name]!
      const path = pathByName.get(name) ?? `content/${name}.pal`
      const sourceText = texts[name] ?? ''
      const analysis: EntryAnalysis = Object.freeze({
        path,
        name,
        reads: Object.freeze([...desc.reads]),
        usedBy: Object.freeze([...desc.usedBy]),
        missing: Object.freeze([...desc.missing]),
        signals: Object.freeze([...desc.signals]),
        controls: Object.freeze([...desc.controls]),
        bytes: utf8ByteLength(sourceText),
        ...(desc.fault !== undefined ? { fault: desc.fault } : {}),
      })
      entries.push(analysis)
      entriesByPath[path] = analysis
      if (analysis.fault) faultCount++
      missingCount += analysis.missing.length
    }
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    faultCount++
    for (const [name, path] of pathByName) {
      const analysis: EntryAnalysis = Object.freeze({
        path,
        name,
        reads: Object.freeze([]),
        usedBy: Object.freeze([]),
        missing: Object.freeze([]),
        signals: Object.freeze([]),
        controls: Object.freeze([]),
        bytes: utf8ByteLength(texts[name] ?? ''),
        fault: message,
      })
      entries.push(analysis)
      entriesByPath[path] = analysis
    }
    entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  }

  let requiredCapabilities: string[] = []
  try {
    requiredCapabilities = usage(texts, mediaKinds)
  } catch {
    requiredCapabilities = []
  }

  return Object.freeze({
    title,
    language,
    ...(headerFault !== undefined ? { headerFault } : {}),
    entries: Object.freeze(entries),
    entriesByPath: Object.freeze(entriesByPath),
    faultCount,
    missingCount,
    requiredCapabilities: Object.freeze(requiredCapabilities),
    mediaNames: Object.freeze(mediaNames),
  })
}

export function extractWorkspaceContent(ws: SandboxWorkspace): WorkspaceContentSnapshot {
  const texts: Record<string, string> = Object.create(null)
  for (const path of Object.keys(ws.files).toSorted(compareAscii)) {
    if (path === 'scape.pal') continue
    if (!path.startsWith('content/') || !path.endsWith('.pal')) continue
    texts[entryNameFromPalPath(path)] = ws.files[path]!
  }

  const mediaNamesSet = new Set<string>()
  const mediaKinds: Record<string, MediaKind> = Object.create(null)
  for (const item of Object.values(ws.media)) {
    if (item.role !== 'media' || !item.entryName) continue
    mediaNamesSet.add(item.entryName)
    if (item.kind) mediaKinds[item.entryName] = item.kind
  }

  return Object.freeze({
    texts: Object.freeze(texts),
    mediaNames: Object.freeze([...mediaNamesSet].toSorted(compareAscii)),
    mediaKinds: Object.freeze(mediaKinds),
  })
}

/**
 * Maps a QA sweep issue `entry` name back to an editable path in `ws.files`, if present.
 */
export function workspacePathForQaEntry(ws: SandboxWorkspace, entry: string): string | null {
  if (entry === 'scape.pal' && Object.hasOwn(ws.files, 'scape.pal')) return 'scape.pal'
  if (Object.hasOwn(ws.files, entry)) return entry
  const palPath = `content/${entry}.pal`
  if (Object.hasOwn(ws.files, palPath)) return palPath
  return null
}

/**
 * Runs a deterministic dual-target WGSL + GLSL QA sweep across the entire SandboxWorkspace,
 * including scape.pal header validation, reference integrity, shader parity, budgets, and control finiteness.
 */
export function runWorkspaceQaSweep(ws: SandboxWorkspace, options: QaSweepOptions = {}): QaSweepReport {
  const { texts, mediaNames, mediaKinds } = extractWorkspaceContent(ws)
  const mergedMediaKinds: Record<string, MediaKind> = Object.create(null)
  for (const [name, kind] of Object.entries(mediaKinds)) {
    mergedMediaKinds[name] = kind
  }
  if (options.mediaKinds) {
    for (const [name, kind] of Object.entries(options.mediaKinds)) {
      mergedMediaKinds[name] = kind
    }
  }

  const report = runScapeQaSweep(texts, mediaNames, {
    ...options,
    mediaKinds: mergedMediaKinds,
  })

  let headerError: string | undefined
  const rawHeader = ws.files['scape.pal']
  if (rawHeader === undefined) {
    headerError = 'Missing scape.pal header.'
  } else {
    try {
      header(rawHeader)
    } catch (cause) {
      headerError = cause instanceof Error ? cause.message : String(cause)
    }
  }

  if (!headerError) return report

  const headerIssue: QaIssue = {
    severity: 'error',
    entry: 'scape.pal',
    code: 'parse_fault',
    message: headerError,
  }
  const issues: QaIssue[] = [...report.issues, headerIssue].toSorted(
    (a, b) =>
      compareAscii(a.severity, b.severity) ||
      compareAscii(a.entry, b.entry) ||
      compareAscii(a.code, b.code) ||
      compareAscii(a.message, b.message),
  )

  return {
    ...report,
    passed: false,
    issues,
  }
}

export interface ApplyVariantOptions {
  readonly policy?: MonitorPolicy
  readonly qaOptions?: QaSweepOptions
}

/**
 * Immutably applies a validated AI VariantResult to a SandboxWorkspace.
 * Refuses blocked, errored, or QA-failing variants, re-verifies every edit through the Out-of-Model
 * Action Monitor and WGSL+GLSL QA Sweep against the current workspace, and preserves all binary media
 * and read-only statements verbatim.
 */
export function applyVariantToWorkspace(
  ws: SandboxWorkspace,
  variant: VariantResult,
  options: ApplyVariantOptions = {},
): SandboxWorkspace {
  if (!variant || typeof variant !== 'object') {
    throw new Error('Variant result must be an object.')
  }
  if (variant.status === 'blocked') {
    throw new Error(`Refused blocked variant "${variant.label}": ${variant.error ?? 'blocked by Action Monitor.'}`)
  }
  if (variant.status === 'invalid') {
    throw new Error(`Refused variant "${variant.label}" with QA faults: ${variant.error ?? 'failed QA sweep.'}`)
  }
  if (variant.status !== 'ready') {
    throw new Error(`Refused variant "${variant.label}" (status: ${String(variant.status)}).`)
  }
  if (variant.monitor && (variant.monitor.decision !== 'allow' || variant.monitor.stop)) {
    throw new Error(`Refused variant "${variant.label}" blocked by Action Monitor.`)
  }
  if (variant.qa && !variant.qa.passed) {
    throw new Error(`Refused variant "${variant.label}" that failed QA sweep.`)
  }
  if (!Array.isArray(variant.edits) || variant.edits.length === 0) {
    throw new Error(`Variant "${variant.label}" contains no edits to apply.`)
  }

  const { texts: currentTexts } = extractWorkspaceContent(ws)
  const verdict = evaluateActionBatch(variant.edits, currentTexts, options.policy)
  if (verdict.decision !== 'allow' || verdict.stop) {
    throw new Error(
      `Action Monitor blocked variant "${variant.label}": ${verdict.violations.map((v) => v.message).join(' ')}`,
    )
  }

  const nextFiles: Record<string, string> = { ...ws.files }
  const nextMedia: Record<string, ReadonlyBinaryFile> = { ...ws.media }

  for (const edit of variant.edits) {
    if (edit.kind === 'write') {
      if (edit.name.endsWith('.svg')) {
        const svgPath = `content/${edit.name}`
        if (fileRole(svgPath) !== 'media') {
          throw new Error(`Invalid SVG asset path "${svgPath}".`)
        }
        const entryName = edit.name.slice(0, -'.svg'.length)
        if (Object.hasOwn(nextFiles, `content/${entryName}.pal`)) {
          throw new Error(`A .pal entry already uses the entry name "${entryName}".`)
        }
        if (hasMediaEntryNameInRecord(nextMedia, entryName, svgPath)) {
          throw new Error(`A binary media asset already uses the entry name "${entryName}".`)
        }
        const bytes = assertByteLimit(edit.text, svgPath)
        nextMedia[svgPath] = Object.freeze({
          path: svgPath,
          bytes,
          role: 'media',
          entryName,
          mime: 'image/svg+xml',
          kind: 'image',
        })
      } else {
        const palPath = validateWorkspacePath(`content/${edit.name}.pal`)
        if (hasMediaEntryNameInRecord(nextMedia, edit.name)) {
          throw new Error(`A binary media asset already uses the entry name "${edit.name}".`)
        }
        assertByteLimit(edit.text, palPath)
        nextFiles[palPath] = edit.text
      }
    } else if (edit.kind === 'delete') {
      if (edit.name.endsWith('.svg')) {
        delete nextMedia[`content/${edit.name}`]
      } else {
        const palPath = validateWorkspacePath(`content/${edit.name}.pal`)
        delete nextFiles[palPath]
      }
    }
  }

  if (Object.keys(nextFiles).length + Object.keys(nextMedia).length > MAX_WORKSPACE_FILES) {
    throw new Error(`Workspace cannot contain more than ${MAX_WORKSPACE_FILES} files.`)
  }

  const candidate: SandboxWorkspace = Object.freeze({
    starterId: ws.starterId,
    files: Object.freeze(nextFiles),
    media: Object.freeze(nextMedia),
  })

  const qa = runWorkspaceQaSweep(candidate, options.qaOptions)
  if (!qa.passed) {
    const detail = qa.issues
      .filter((issue) => issue.severity === 'error')
      .map((issue) => `${issue.entry}: ${issue.message}`)
      .join('; ')
    throw new Error(`Variant "${variant.label}" failed QA sweep: ${detail || 'QA errors detected.'}`)
  }

  return candidate
}
