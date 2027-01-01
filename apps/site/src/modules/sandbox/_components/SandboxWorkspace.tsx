'use client'

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react'
import { Icon, Star } from '@/app/Icons'
import { Player } from '@/modules/player/_components/Player'
import { parseTryPromptParams, type TryPromptPayload } from '@/modules/prompts/_domain/prompts'
import {
  MAX_ENTRY_BYTES,
  STARTERS,
  addPalEntry,
  analyzeWorkspace,
  applyVariantToWorkspace,
  createWorkspace,
  deletePalEntry,
  exportScapeArchive,
  importScapeArchive,
  renamePalEntry,
  runWorkspaceQaSweep,
  sortedWorkspacePaths,
  updateTextFile,
  utf8ByteLength,
  workspacePathForQaEntry,
  type QaSweepReport,
  type SandboxWorkspace as WorkspaceState,
  type StarterId,
  type VariantResult,
} from '../_domain/workspace'
import {
  THINKING_LEVELS,
  VARIANT_COUNTS,
  cachedPrefixStats,
  generateWorkspaceSingleEdit,
  generateWorkspaceVariants,
  recommendedThinkingLevel,
  type ModelBackend,
  type ThinkingLevel,
  type VariantCount,
} from '../_services/remix'

interface PackedPreview {
  readonly file: File
  readonly id: string
  readonly fileName: string
  readonly fileCount: number
  readonly byteLength: number
  readonly nonce: number
}

interface ExportRecord {
  readonly id: string
  readonly fileName: string
  readonly fileCount: number
  readonly byteLength: number
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

function triggerDownload(file: File): void {
  const url = URL.createObjectURL(file)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = file.name
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 30000)
}

function capabilityKind(capability: string): 'layer' | 'voice' | 'media' | 'other' {
  if (capability.startsWith('layer/')) return 'layer'
  if (capability.startsWith('voice/')) return 'voice'
  if (capability.startsWith('media/')) return 'media'
  return 'other'
}

function preferredEntry(ws: WorkspaceState): string {
  if (Object.hasOwn(ws.files, 'content/picture.pal')) return 'content/picture.pal'
  return 'scape.pal'
}

function labelForPath(path: string): string {
  if (path === 'scape.pal') return 'scape.pal'
  return path.slice('content/'.length, -'.pal'.length)
}

interface VariantPackedPreview extends PackedPreview {
  readonly label: string
}

type AiBackendKind = 'gemini-helium' | 'local-openai'
type AiRunMode = 'variants' | 'single'

function variantStatusLabel(status: VariantResult['status']): string {
  switch (status) {
    case 'ready':
      return 'Ready · WGSL+GLSL OK'
    case 'blocked':
      return 'Blocked by Monitor'
    case 'invalid':
      return 'QA Fault'
    case 'error':
      return 'Error'
  }
}

function preferredVariantEntry(ws: WorkspaceState, variant: VariantResult): string {
  const writtenPaths: string[] = []
  for (const edit of variant.edits ?? []) {
    if (edit.kind === 'write' && !edit.name.endsWith('.svg')) {
      const candidate = `content/${edit.name}.pal`
      if (Object.hasOwn(ws.files, candidate)) writtenPaths.push(candidate)
    }
  }
  if (writtenPaths.includes('content/picture.pal')) return 'content/picture.pal'
  if (writtenPaths.length > 0) return writtenPaths[0]!
  return preferredEntry(ws)
}

function handleDragOver(event: DragEvent<HTMLDivElement>) {
  event.preventDefault()
  event.dataTransfer.dropEffect = 'copy'
}

export function SandboxWorkspace() {
  const [ws, setWs] = useState<WorkspaceState>(() => createWorkspace('first-light'))
  const [lastStarter, setLastStarter] = useState<StarterId>('first-light')
  const [selectedPath, setSelectedPath] = useState<string>('content/picture.pal')

  const [newEntryName, setNewEntryName] = useState('')
  const [addError, setAddError] = useState('')

  const [renaming, setRenaming] = useState(false)
  const [renameValue, setRenameValue] = useState('')
  const [editorError, setEditorError] = useState('')

  const [notice, setNotice] = useState('')
  const [globalError, setGlobalError] = useState('')

  const [busy, setBusy] = useState<'preview' | 'download' | 'import' | 'variant-preview' | null>(null)
  const [preview, setPreview] = useState<PackedPreview | null>(null)
  const [variantPreview, setVariantPreview] = useState<VariantPackedPreview | null>(null)
  const [editsPending, setEditsPending] = useState(false)
  const [playerOpen, setPlayerOpen] = useState(false)

  const [qaReport, setQaReport] = useState<QaSweepReport | null>(null)
  const [qaStale, setQaStale] = useState(false)

  const [aiOpen, setAiOpen] = useState(false)
  const [aiBackend, setAiBackend] = useState<AiBackendKind>('gemini-helium')
  const [aiMode, setAiMode] = useState<AiRunMode>('variants')
  const [variantCount, setVariantCount] = useState<VariantCount>(4)
  // BYOK API key is kept strictly in React memory — NEVER persisted to localStorage or sessionStorage.
  const [geminiApiKey, setGeminiApiKey] = useState('')
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel>(() => recommendedThinkingLevel('variant'))
  const [localPort, setLocalPort] = useState('11434')
  const [localModel, setLocalModel] = useState('')
  const [aiPrompt, setAiPrompt] = useState('')
  const [aiBusy, setAiBusy] = useState(false)
  const [aiError, setAiError] = useState('')
  const [tryPromptBanner, setTryPromptBanner] = useState<TryPromptPayload | null>(null)
  const [variants, setVariants] = useState<VariantResult[]>([])
  const [appliedVariantKey, setAppliedVariantKey] = useState<string | null>(null)

  const [lastExport, setLastExport] = useState<ExportRecord | null>(null)
  const [copiedId, setCopiedId] = useState(false)
  const [dragActive, setDragActive] = useState(false)

  const fileInputRef = useRef<HTMLInputElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const dragDepthRef = useRef(0)
  const previewNonceRef = useRef(0)
  const opIdRef = useRef(0)
  const aiAbortRef = useRef<AbortController | null>(null)

  const prefixStats = useMemo(() => cachedPrefixStats(), [])

  const analysis = useMemo(() => analyzeWorkspace(ws), [ws])
  const paths = useMemo(() => sortedWorkspacePaths(ws), [ws])
  const mediaFiles = useMemo(() => Object.values(ws.media).toSorted((a, b) => a.path.localeCompare(b.path)), [ws.media])

  const activePath = Object.hasOwn(ws.files, selectedPath) ? selectedPath : (paths[0] ?? 'scape.pal')
  const activeText = ws.files[activePath] ?? ''
  const activeBytes = useMemo(() => utf8ByteLength(activeText), [activeText])
  const activeEntry = activePath === 'scape.pal' ? undefined : analysis.entriesByPath[activePath]

  const faultyEntries = useMemo(
    () => analysis.entries.filter((entry) => Boolean(entry.fault) || entry.missing.length > 0),
    [analysis.entries],
  )

  useEffect(() => {
    if (!copiedId) return
    const timer = setTimeout(() => setCopiedId(false), 2000)
    return () => clearTimeout(timer)
  }, [copiedId])

  useEffect(() => () => aiAbortRef.current?.abort(), [])

  // Detect 1-click "Try" prompt handoff (?prompt=...&title=...&skills=...) on mount:
  // starts a brand-new Blank Scape from scratch and pre-loads the AI composer.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const payload = parseTryPromptParams(window.location.search)
    if (!payload) return
    const blankWs = createWorkspace('blank')
    setWs(blankWs)
    setLastStarter('blank')
    setSelectedPath(preferredEntry(blankWs))
    setAiOpen(true)
    setAiPrompt(payload.prompt)
    setTryPromptBanner(payload)
  }, [])

  function commitWorkspace(next: WorkspaceState, nextSelected?: string) {
    setWs(next)
    if (nextSelected !== undefined) setSelectedPath(nextSelected)
    if (preview !== null) setEditsPending(true)
    if (qaReport !== null) setQaStale(true)
    setAppliedVariantKey(null)
    setLastExport(null)
    setEditorError('')
    setGlobalError('')
  }

  function loadStarter(starterId: StarterId) {
    opIdRef.current++
    aiAbortRef.current?.abort()
    aiAbortRef.current = null
    const next = createWorkspace(starterId)
    setWs(next)
    setLastStarter(starterId)
    setSelectedPath(preferredEntry(next))
    setRenaming(false)
    setAddError('')
    setEditorError('')
    setGlobalError('')
    setAiError('')
    setAiBusy(false)
    setVariants([])
    setAppliedVariantKey(null)
    setQaReport(null)
    setQaStale(false)
    setNotice(`Loaded ${STARTERS[starterId].name} starter.`)
    setLastExport(null)
    setPreview(null)
    setVariantPreview(null)
    setEditsPending(false)
    setPlayerOpen(false)
  }

  function handleReset() {
    loadStarter(lastStarter)
    setNotice(`Reset workspace to ${STARTERS[lastStarter].name}.`)
  }

  async function importFile(file: File) {
    const op = ++opIdRef.current
    setBusy('import')
    setGlobalError('')
    setNotice('')
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      const imported = await importScapeArchive(bytes)
      if (op !== opIdRef.current) return
      setWs(imported)
      setSelectedPath(preferredEntry(imported))
      setRenaming(false)
      setAddError('')
      setEditorError('')
      setPreview(null)
      setVariantPreview(null)
      setEditsPending(false)
      setLastExport(null)
      setPlayerOpen(false)
      setQaReport(null)
      setQaStale(false)
      setVariants([])
      setAppliedVariantKey(null)
      const count = Object.keys(imported.files).length + Object.keys(imported.media).length
      setNotice(`Opened ${file.name} (${count} files).`)
    } catch (cause) {
      if (op !== opIdRef.current) return
      setGlobalError(cause instanceof Error ? cause.message : 'Could not open this .scape archive.')
    } finally {
      if (op === opIdRef.current) setBusy(null)
    }
  }

  function handleFileInput(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file) void importFile(file)
  }

  function handleDragEnter(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    dragDepthRef.current++
    setDragActive(true)
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setDragActive(false)
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    dragDepthRef.current = 0
    setDragActive(false)
    const file = event.dataTransfer.files?.[0]
    if (file) void importFile(file)
  }

  function handleTextChange(nextText: string) {
    try {
      const next = updateTextFile(ws, activePath, nextText)
      commitWorkspace(next)
    } catch (cause) {
      setEditorError(cause instanceof Error ? cause.message : 'Edit exceeds workspace limits.')
    }
  }

  function handleEditorKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      const el = event.currentTarget
      const start = el.selectionStart
      const end = el.selectionEnd
      const inserted = activeText.slice(0, start) + '  ' + activeText.slice(end)
      handleTextChange(inserted)
      requestAnimationFrame(() => {
        const target = textareaRef.current
        if (!target) return
        target.selectionStart = start + 2
        target.selectionEnd = start + 2
      })
      return
    }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      if (!busy && !analysis.headerFault) void runPreview()
    }
  }

  function handleAddEntry(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setAddError('')
    try {
      const next = addPalEntry(ws, newEntryName)
      const addedPath = Object.keys(next.files).find((path) => !Object.hasOwn(ws.files, path))
      commitWorkspace(next, addedPath)
      setNewEntryName('')
      setRenaming(false)
      if (addedPath) setNotice(`Added ${addedPath}.`)
    } catch (cause) {
      setAddError(cause instanceof Error ? cause.message : 'Invalid entry name.')
    }
  }

  function beginRename() {
    if (activePath === 'scape.pal') return
    setRenameValue(labelForPath(activePath))
    setEditorError('')
    setRenaming(true)
  }

  function submitRename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (activePath === 'scape.pal') return
    try {
      const next = renamePalEntry(ws, activePath, renameValue)
      const targetPath = Object.keys(next.files).find((path) => !Object.hasOwn(ws.files, path))
      commitWorkspace(next, targetPath ?? 'scape.pal')
      setRenaming(false)
      if (targetPath) setNotice(`Renamed to ${targetPath}.`)
    } catch (cause) {
      setEditorError(cause instanceof Error ? cause.message : 'Could not rename entry.')
    }
  }

  function handleDeleteEntry() {
    if (activePath === 'scape.pal') return
    try {
      const removed = activePath
      const next = deletePalEntry(ws, activePath)
      const nextPaths = sortedWorkspacePaths(next)
      const fallback = nextPaths.includes('content/picture.pal') ? 'content/picture.pal' : (nextPaths[0] ?? 'scape.pal')
      commitWorkspace(next, fallback)
      setRenaming(false)
      setNotice(`Removed ${removed}.`)
    } catch (cause) {
      setEditorError(cause instanceof Error ? cause.message : 'Could not delete entry.')
    }
  }

  async function runPreview() {
    if (analysis.headerFault) {
      setGlobalError(`Fix scape.pal before previewing: ${analysis.headerFault}`)
      return
    }
    const op = ++opIdRef.current
    setBusy('preview')
    setGlobalError('')
    try {
      const exported = await exportScapeArchive(ws)
      if (op !== opIdRef.current) return
      const file = new File([exported.data], exported.fileName, { type: 'application/octet-stream' })
      const nonce = ++previewNonceRef.current
      setPreview({
        file,
        id: exported.id,
        fileName: exported.fileName,
        fileCount: exported.fileCount,
        byteLength: exported.data.byteLength,
        nonce,
      })
      setEditsPending(false)
      setPlayerOpen(true)
      setNotice(`Packed ${exported.fileName} for isolated preview.`)
    } catch (cause) {
      if (op !== opIdRef.current) return
      setGlobalError(cause instanceof Error ? cause.message : 'Could not pack Scape for preview.')
    } finally {
      if (op === opIdRef.current) setBusy(null)
    }
  }

  async function handleDownload() {
    const op = ++opIdRef.current
    setBusy('download')
    setGlobalError('')
    try {
      const exported = await exportScapeArchive(ws)
      if (op !== opIdRef.current) return
      const file = new File([exported.data], exported.fileName, { type: 'application/octet-stream' })
      triggerDownload(file)
      setLastExport({
        id: exported.id,
        fileName: exported.fileName,
        fileCount: exported.fileCount,
        byteLength: exported.data.byteLength,
      })
      setNotice(`Downloaded ${exported.fileName} (${formatBytes(exported.data.byteLength)}).`)
    } catch (cause) {
      if (op !== opIdRef.current) return
      setGlobalError(cause instanceof Error ? cause.message : 'Could not export .scape archive.')
    } finally {
      if (op === opIdRef.current) setBusy(null)
    }
  }

  async function copyManifestId(id: string) {
    try {
      await navigator.clipboard.writeText(id)
      setCopiedId(true)
    } catch {
      setCopiedId(false)
    }
  }

  function handleRunQaSweep() {
    const report = runWorkspaceQaSweep(ws)
    setQaReport(report)
    setQaStale(false)
    setGlobalError('')
    setNotice(
      report.passed
        ? `QA sweep passed: ${report.scenesChecked} scene${report.scenesChecked === 1 ? '' : 's'} compiled to WGSL (${report.wgslCompiled}) and GLSL (${report.glslCompiled}), ${report.controlsSwept} control${report.controlsSwept === 1 ? '' : 's'} finite.`
        : `QA sweep found ${report.issues.length} issue${report.issues.length === 1 ? '' : 's'}. Click any issue to jump to its file.`,
    )
  }

  function jumpToPath(path: string) {
    setSelectedPath(path)
    setRenaming(false)
    setEditorError('')
    requestAnimationFrame(() => textareaRef.current?.focus())
  }

  function switchAiMode(nextMode: AiRunMode) {
    setAiMode(nextMode)
    setThinkingLevel(recommendedThinkingLevel(nextMode === 'variants' ? 'variant' : 'edit'))
    setAiError('')
  }

  async function handleRunAiRemix(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const direction = aiPrompt.trim()
    if (!direction) {
      setAiError('Enter a remix direction first.')
      return
    }

    let backend: ModelBackend
    if (aiBackend === 'gemini-helium') {
      const apiKey = geminiApiKey.trim()
      if (!apiKey) {
        setAiError('Enter your Gemini API key (kept strictly in page memory).')
        return
      }
      backend = {
        kind: 'gemini-helium',
        apiKey,
        thinkingLevel,
        thinkingSummaries: 'auto',
      }
    } else {
      const trimmedPort = localPort.trim()
      const trimmedModel = localModel.trim()
      if (!/^\d{1,5}$/.test(trimmedPort) || Number(trimmedPort) < 1 || Number(trimmedPort) > 65535 || !trimmedModel) {
        setAiError('Enter a valid local port (1–65535) and model name.')
        return
      }
      backend = {
        kind: 'local-openai',
        port: Number(trimmedPort),
        model: trimmedModel,
      }
    }

    aiAbortRef.current?.abort()
    const controller = new AbortController()
    aiAbortRef.current = controller
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)])

    setAiBusy(true)
    setAiError('')
    setAppliedVariantKey(null)

    try {
      const results =
        aiMode === 'variants'
          ? await generateWorkspaceVariants(ws, { count: variantCount, direction, backend, signal })
          : [await generateWorkspaceSingleEdit(ws, { direction, backend, signal })]
      if (aiAbortRef.current !== controller || controller.signal.aborted) return
      setVariants(results)
      const readyCount = results.filter((item) => item.status === 'ready').length
      const blockedCount = results.filter((item) => item.status === 'blocked').length
      setNotice(
        aiMode === 'variants'
          ? `Generated ${results.length} parallel variants: ${readyCount} ready (WGSL+GLSL OK)${blockedCount > 0 ? `, ${blockedCount} blocked by Monitor` : ''}.`
          : readyCount > 0
            ? 'Focused AI edit passed Monitor and WGSL+GLSL QA. Review and apply or preview it.'
            : `Focused AI edit status: ${variantStatusLabel(results[0]!.status)}.`,
      )
    } catch (cause) {
      if (controller.signal.aborted) return
      setAiError(
        signal.aborted
          ? 'AI request timed out. Try a shorter prompt or lower thinking level.'
          : cause instanceof TypeError
            ? aiBackend === 'gemini-helium'
              ? 'Could not reach Google Gemini API. Check your network connection.'
              : 'Could not reach local AI on 127.0.0.1. Check the port and CORS settings on your local server.'
            : cause instanceof Error
              ? cause.message
              : 'AI remix request failed.',
      )
    } finally {
      if (aiAbortRef.current === controller) {
        aiAbortRef.current = null
        setAiBusy(false)
      }
    }
  }

  function handleApplyVariant(variant: VariantResult) {
    try {
      const next = applyVariantToWorkspace(ws, variant)
      const nextSelected = preferredVariantEntry(next, variant)
      commitWorkspace(next, nextSelected)
      const freshQa = runWorkspaceQaSweep(next)
      setQaReport(freshQa)
      setQaStale(false)
      setVariantPreview(null)
      setAppliedVariantKey(`${variant.index}:${variant.label}`)
      const count = variant.edits?.length ?? 0
      setNotice(`Applied variant "${variant.label}" (${count} edit${count === 1 ? '' : 's'}) · WGSL+GLSL QA passed.`)
    } catch (cause) {
      setAiError(cause instanceof Error ? cause.message : 'Could not apply this variant.')
    }
  }

  async function handlePreviewVariant(variant: VariantResult) {
    const op = ++opIdRef.current
    setBusy('variant-preview')
    setAiError('')
    setGlobalError('')
    try {
      const candidate = applyVariantToWorkspace(ws, variant)
      const exported = await exportScapeArchive(candidate)
      if (op !== opIdRef.current) return
      const file = new File([exported.data], exported.fileName, { type: 'application/octet-stream' })
      const nonce = ++previewNonceRef.current
      setPlayerOpen(false)
      setVariantPreview({
        file,
        id: exported.id,
        fileName: exported.fileName,
        fileCount: exported.fileCount,
        byteLength: exported.data.byteLength,
        nonce,
        label: variant.label,
      })
      setNotice(`Previewing variant "${variant.label}" in isolated player. Click Apply Variant to keep it.`)
    } catch (cause) {
      if (op !== opIdRef.current) return
      setAiError(cause instanceof Error ? cause.message : 'Could not pack variant for preview.')
    } finally {
      if (op === opIdRef.current) setBusy(null)
    }
  }

  const displayedManifest = lastExport ?? preview
  const isClean = analysis.faultCount === 0 && analysis.missingCount === 0
  const readyVariantsCount = variants.filter((item) => item.status === 'ready').length
  const blockedVariantsCount = variants.filter((item) => item.status === 'blocked').length
  const qaFaultVariantsCount = variants.filter((item) => item.status === 'invalid').length
  const errorVariantsCount = variants.filter((item) => item.status === 'error').length

  return (
    <div
      className={'sandbox-shell' + (dragActive ? ' sandbox-drop-active' : '')}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {dragActive && (
        <div className="sandbox-drop-overlay" aria-live="polite">
          <p className="eyebrow">Drop .scape archive</p>
          <p>Release to unpack and edit locally in your browser.</p>
        </div>
      )}

      <div className="sandbox-toolbar" role="toolbar" aria-label="Sandbox workspace actions">
        <div className="sandbox-starters" role="group" aria-label="Starter Scapes">
          <span className="sandbox-starters-label">Starter</span>
          {(['first-light', 'blank'] as const).map((starterId) => {
            const preset = STARTERS[starterId]
            const active = ws.starterId === starterId
            return (
              <button
                key={starterId}
                type="button"
                className={'sandbox-pill' + (active ? ' sandbox-pill-active' : '')}
                aria-pressed={active}
                disabled={busy !== null}
                onClick={() => loadStarter(starterId)}
              >
                {preset.name}
              </button>
            )
          })}
        </div>

        <div className="sandbox-toolbar-actions">
          <input
            ref={fileInputRef}
            type="file"
            accept=".scape"
            hidden
            aria-label="Open a local .scape archive"
            onChange={handleFileInput}
          />
          <button
            type="button"
            className="sandbox-btn sandbox-btn-glass"
            disabled={busy !== null}
            onClick={() => fileInputRef.current?.click()}
          >
            <Icon name="folder" size={16} />
            {busy === 'import' ? 'Opening…' : 'Open .scape'}
          </button>

          <button
            type="button"
            className={
              'sandbox-btn sandbox-btn-glass' +
              (qaReport
                ? qaReport.passed && !qaStale
                  ? ' sandbox-qa-btn-ok'
                  : !qaReport.passed
                    ? ' sandbox-qa-btn-fail'
                    : ''
                : '')
            }
            title="Run deterministic WGSL + GLSL shader and control check"
            disabled={busy !== null}
            onClick={handleRunQaSweep}
          >
            <Icon name="tick" size={15} />
            Check Shaders
          </button>

          <button
            type="button"
            className={'sandbox-btn ' + (aiOpen ? 'sandbox-ai-toggle-open' : 'sandbox-btn-glass')}
            aria-expanded={aiOpen}
            disabled={busy !== null}
            onClick={() => setAiOpen((open) => !open)}
          >
            <Star />
            Remix with AI
          </button>

          <button
            type="button"
            className="sandbox-btn sandbox-btn-primary"
            disabled={busy !== null || Boolean(analysis.headerFault)}
            onClick={() => void runPreview()}
          >
            <Icon name="enter" size={15} />
            {busy === 'preview' ? 'Opening…' : 'Play Preview'}
          </button>

          <button
            type="button"
            className="sandbox-btn sandbox-btn-glass"
            disabled={busy !== null}
            onClick={() => void handleDownload()}
          >
            <Icon name="download" size={16} />
            {busy === 'download' ? 'Saving…' : 'Save .scape'}
          </button>

          <button
            type="button"
            className="sandbox-btn sandbox-btn-subtle"
            disabled={busy !== null}
            onClick={handleReset}
          >
            Reset
          </button>
        </div>
      </div>

      <div className="sandbox-meta-bar">
        <div className="sandbox-meta-summary">
          <span className="sandbox-meta-title">{analysis.title}</span>
          <span className="sandbox-meta-chip">Pal v{analysis.language}</span>
          <span className="sandbox-meta-chip">
            {paths.length} .pal{mediaFiles.length > 0 ? ` · ${mediaFiles.length} binary` : ''}
          </span>
          <span className={'sandbox-meta-status' + (isClean ? ' sandbox-meta-ok' : ' sandbox-meta-bad')}>
            {isClean
              ? 'Ready to play'
              : `${analysis.faultCount} issue${analysis.faultCount === 1 ? '' : 's'} · ${analysis.missingCount} missing`}
          </span>
        </div>

        {displayedManifest && (
          <div className="sandbox-manifest-badge">
            <span className="sandbox-manifest-label">
              {lastExport ? `Exported ${lastExport.fileName}` : `Preview ${displayedManifest.fileName}`}
            </span>
            <code className="sandbox-manifest-id" title={displayedManifest.id}>
              {displayedManifest.id}
            </code>
            <button
              type="button"
              className="sandbox-copy-btn"
              onClick={() => void copyManifestId(displayedManifest.id)}
              aria-label="Copy manifest SHA-256 ID"
            >
              <Icon name={copiedId ? 'tick' : 'copy'} size={14} />
              {copiedId ? 'Copied' : 'Copy ID'}
            </button>
          </div>
        )}
      </div>

      {tryPromptBanner && (
        <section className="sandbox-try-banner" aria-label="Trying prompt from scratch">
          <div className="sandbox-try-copy">
            <span className="sandbox-try-eyebrow">
              Trying prompt from scratch{tryPromptBanner.title ? ` · ${tryPromptBanner.title}` : ''}
            </span>
            <p>Trying prompt from scratch — pick your AI or edit and generate your own original Scape.</p>
            {tryPromptBanner.skills.length > 0 && (
              <div className="sandbox-try-skills">
                {tryPromptBanner.skills.map((skill) => (
                  <span key={skill} className="sandbox-meta-chip">
                    {skill}
                  </span>
                ))}
              </div>
            )}
          </div>
          <button
            type="button"
            className="sandbox-btn sandbox-btn-small sandbox-btn-subtle"
            onClick={() => setTryPromptBanner(null)}
          >
            Dismiss
          </button>
        </section>
      )}

      {globalError && (
        <p className="sandbox-banner sandbox-banner-error" role="alert">
          {globalError}
        </p>
      )}
      {!globalError && notice && (
        <p className="sandbox-banner sandbox-banner-info" role="status">
          {notice}
        </p>
      )}

      {qaReport && (
        <section className="sandbox-qa-panel" aria-label="Deterministic WGSL and GLSL QA sweep report">
          <div className="sandbox-qa-head">
            <div className="sandbox-qa-title-wrap">
              <h2 className="sandbox-pane-title">QA Sweep · WGSL + GLSL</h2>
              <span className={'sandbox-qa-badge ' + (qaReport.passed ? 'sandbox-qa-pass' : 'sandbox-qa-fail')}>
                {qaReport.passed
                  ? 'Passed · WGSL+GLSL OK'
                  : `Failed · ${qaReport.issues.length} issue${qaReport.issues.length === 1 ? '' : 's'}`}
              </span>
              {qaStale && <span className="sandbox-qa-stale">Edits made since last sweep</span>}
            </div>

            <div className="sandbox-qa-actions">
              <button type="button" className="sandbox-btn sandbox-btn-small" onClick={handleRunQaSweep}>
                Re-run sweep
              </button>
              <button
                type="button"
                className="sandbox-btn sandbox-btn-small sandbox-btn-subtle"
                onClick={() => setQaReport(null)}
                aria-label="Close QA sweep report"
              >
                <Icon name="close" size={14} />
              </button>
            </div>
          </div>

          <dl className="sandbox-qa-metrics">
            <div className="sandbox-qa-metric">
              <dt>Scenes checked</dt>
              <dd>{qaReport.scenesChecked}</dd>
            </div>
            <div className="sandbox-qa-metric">
              <dt>WGSL compiled</dt>
              <dd>{qaReport.wgslCompiled}</dd>
            </div>
            <div className="sandbox-qa-metric">
              <dt>GLSL compiled</dt>
              <dd>{qaReport.glslCompiled}</dd>
            </div>
            <div className="sandbox-qa-metric">
              <dt>Controls swept</dt>
              <dd>{qaReport.controlsSwept}</dd>
            </div>
            <div className="sandbox-qa-metric">
              <dt>Capabilities</dt>
              <dd>{qaReport.requiredCapabilities.length}</dd>
            </div>
          </dl>

          {qaReport.issues.length === 0 ? (
            <p className="sandbox-qa-clean">
              <Icon name="tick" size={15} />
              Every scene compiles identically to WebGPU (WGSL) and WebGL 2 (GLSL ES 3.00), within texture/slot budgets,
              and all numeric controls stay finite across zero, mid, and peak signal vectors.
            </p>
          ) : (
            <ul className="sandbox-qa-issues">
              {qaReport.issues.map((issue, idx) => {
                const targetPath = workspacePathForQaEntry(ws, issue.entry)
                return (
                  <li key={`${issue.entry}:${issue.code}:${idx}`} className="sandbox-qa-issue">
                    <span className="sandbox-qa-code">{issue.code}</span>
                    {targetPath ? (
                      <button
                        type="button"
                        className="sandbox-qa-jump"
                        onClick={() => jumpToPath(targetPath)}
                        title={`Jump to ${targetPath}`}
                      >
                        {issue.entry}
                      </button>
                    ) : (
                      <code className="sandbox-qa-entry">{issue.entry}</code>
                    )}
                    <span className="sandbox-qa-msg">{issue.message}</span>
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      )}

      {aiOpen && (
        <section className="sandbox-ai-panel" aria-label="AI Remix and Parallel Variants">
          <div className="sandbox-ai-head">
            <div className="sandbox-ai-title-wrap">
              <h2 className="sandbox-pane-title">AI Remix &amp; Parallel Variants</h2>
              <span className="sandbox-ai-cache-chip">
                Cached Pal v2 prefix · ~{prefixStats.approxTokens.toLocaleString()} tok (≥ 4,096 tok Helium cache)
              </span>
            </div>
            <button
              type="button"
              className="sandbox-btn sandbox-btn-small sandbox-btn-subtle"
              onClick={() => setAiOpen(false)}
              aria-label="Close AI Remix drawer"
            >
              <Icon name="close" size={14} />
              Close
            </button>
          </div>

          <form className="sandbox-ai-form" onSubmit={(event) => void handleRunAiRemix(event)}>
            <div className="sandbox-ai-bar">
              <div className="sandbox-ai-group" role="group" aria-label="AI backend">
                <span className="sandbox-ai-label">Backend</span>
                <div className="sandbox-ai-pills">
                  <button
                    type="button"
                    className={'sandbox-pill' + (aiBackend === 'gemini-helium' ? ' sandbox-pill-active' : '')}
                    aria-pressed={aiBackend === 'gemini-helium'}
                    disabled={aiBusy}
                    onClick={() => {
                      setAiBackend('gemini-helium')
                      setAiError('')
                    }}
                  >
                    Gemini Helium (gemini-helium)
                  </button>
                  <button
                    type="button"
                    className={'sandbox-pill' + (aiBackend === 'local-openai' ? ' sandbox-pill-active' : '')}
                    aria-pressed={aiBackend === 'local-openai'}
                    disabled={aiBusy}
                    onClick={() => {
                      setAiBackend('local-openai')
                      setAiError('')
                    }}
                  >
                    Local AI (127.0.0.1)
                  </button>
                </div>
              </div>

              <div className="sandbox-ai-group" role="group" aria-label="Generation mode">
                <span className="sandbox-ai-label">Mode</span>
                <div className="sandbox-ai-pills">
                  <button
                    type="button"
                    className={'sandbox-pill' + (aiMode === 'variants' ? ' sandbox-pill-active' : '')}
                    aria-pressed={aiMode === 'variants'}
                    disabled={aiBusy}
                    onClick={() => switchAiMode('variants')}
                  >
                    Parallel Variants
                  </button>
                  <button
                    type="button"
                    className={'sandbox-pill' + (aiMode === 'single' ? ' sandbox-pill-active' : '')}
                    aria-pressed={aiMode === 'single'}
                    disabled={aiBusy}
                    onClick={() => switchAiMode('single')}
                  >
                    Single Edit
                  </button>
                </div>
              </div>

              {aiMode === 'variants' && (
                <div className="sandbox-ai-group" role="group" aria-label="Variant count">
                  <span className="sandbox-ai-label">Variant count</span>
                  <div className="sandbox-ai-pills">
                    {VARIANT_COUNTS.map((count) => (
                      <button
                        key={count}
                        type="button"
                        className={'sandbox-pill' + (variantCount === count ? ' sandbox-pill-active' : '')}
                        aria-pressed={variantCount === count}
                        disabled={aiBusy}
                        onClick={() => setVariantCount(count)}
                      >
                        {count}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {aiBackend === 'gemini-helium' ? (
              <div className="sandbox-ai-fields">
                <label className="sandbox-ai-field" htmlFor="sandbox-gemini-key">
                  <span className="sandbox-ai-label">Gemini API key (BYOK · memory only)</span>
                  <input
                    id="sandbox-gemini-key"
                    className="sandbox-input"
                    type="password"
                    value={geminiApiKey}
                    disabled={aiBusy}
                    placeholder="AIza…"
                    maxLength={256}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => {
                      setGeminiApiKey(event.target.value)
                      if (aiError) setAiError('')
                    }}
                  />
                </label>

                <label className="sandbox-ai-field sandbox-ai-field-narrow" htmlFor="sandbox-thinking-level">
                  <span className="sandbox-ai-label">thinking_level</span>
                  <select
                    id="sandbox-thinking-level"
                    className="sandbox-input sandbox-ai-select"
                    value={thinkingLevel}
                    disabled={aiBusy}
                    onChange={(event) => setThinkingLevel(event.target.value as ThinkingLevel)}
                  >
                    {THINKING_LEVELS.map((level) => (
                      <option key={level} value={level}>
                        {level}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            ) : (
              <div className="sandbox-ai-fields">
                <label className="sandbox-ai-field" htmlFor="sandbox-local-model">
                  <span className="sandbox-ai-label">Local model name</span>
                  <input
                    id="sandbox-local-model"
                    className="sandbox-input"
                    type="text"
                    value={localModel}
                    disabled={aiBusy}
                    placeholder="e.g. qwen3"
                    maxLength={128}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => {
                      setLocalModel(event.target.value)
                      if (aiError) setAiError('')
                    }}
                  />
                </label>

                <label className="sandbox-ai-field sandbox-ai-field-narrow" htmlFor="sandbox-local-port">
                  <span className="sandbox-ai-label">127.0.0.1 port</span>
                  <input
                    id="sandbox-local-port"
                    className="sandbox-input"
                    type="text"
                    inputMode="numeric"
                    value={localPort}
                    disabled={aiBusy}
                    maxLength={5}
                    onChange={(event) => {
                      setLocalPort(event.target.value)
                      if (aiError) setAiError('')
                    }}
                  />
                </label>
              </div>
            )}

            <p className="sandbox-ai-privacy">
              {aiBackend === 'gemini-helium'
                ? "Sent only from your browser directly to Google's Gemini API (Interactions API). Your BYOK key stays strictly in memory and is never saved to localStorage, sessionStorage, or XP Scapes."
                : `Sent only to http://127.0.0.1:${localPort.trim() || '11434'}/v1/chat/completions on this device. Every proposal is checked by the out-of-model Action Monitor and WGSL+GLSL QA sweep before apply.`}
            </p>

            <div className="sandbox-ai-prompt-row">
              <label className="sandbox-sr-only" htmlFor="sandbox-ai-prompt">
                Remix direction
              </label>
              <textarea
                id="sandbox-ai-prompt"
                className="sandbox-input sandbox-ai-prompt"
                rows={2}
                value={aiPrompt}
                disabled={aiBusy}
                maxLength={2000}
                placeholder="Describe the remix (e.g. Nocturnal synthwave horizon with pulsing SDF rings and warm rhodes chords)."
                onChange={(event) => {
                  setAiPrompt(event.target.value)
                  if (aiError) setAiError('')
                }}
              />
              <div className="sandbox-ai-submit-col">
                {aiBusy ? (
                  <button
                    type="button"
                    className="sandbox-btn sandbox-btn-glass"
                    onClick={() => aiAbortRef.current?.abort()}
                  >
                    Cancel
                  </button>
                ) : (
                  <button
                    type="submit"
                    className="sandbox-btn sandbox-btn-primary"
                    disabled={
                      !aiPrompt.trim() ||
                      (aiBackend === 'gemini-helium' ? !geminiApiKey.trim() : !localModel.trim() || !localPort.trim())
                    }
                  >
                    <Star />
                    {aiMode === 'variants' ? `Generate ${variantCount} Variants` : 'Run Single Edit'}
                  </button>
                )}
              </div>
            </div>

            {aiError && (
              <p className="sandbox-inline-error" role="alert">
                {aiError}
              </p>
            )}
          </form>

          {variants.length > 0 && (
            <div className="sandbox-ai-results">
              <div className="sandbox-ai-results-head">
                <div className="sandbox-ai-summary">
                  <span>
                    {variants.length} result{variants.length === 1 ? '' : 's'}
                  </span>
                  {readyVariantsCount > 0 && (
                    <span className="sandbox-ai-stat sandbox-ai-stat-ready">{readyVariantsCount} ready</span>
                  )}
                  {blockedVariantsCount > 0 && (
                    <span className="sandbox-ai-stat sandbox-ai-stat-blocked">{blockedVariantsCount} blocked</span>
                  )}
                  {qaFaultVariantsCount > 0 && (
                    <span className="sandbox-ai-stat sandbox-ai-stat-invalid">{qaFaultVariantsCount} QA fault</span>
                  )}
                  {errorVariantsCount > 0 && (
                    <span className="sandbox-ai-stat sandbox-ai-stat-error">{errorVariantsCount} error</span>
                  )}
                </div>

                <button
                  type="button"
                  className="sandbox-btn sandbox-btn-small sandbox-btn-subtle"
                  disabled={aiBusy}
                  onClick={() => {
                    setVariants([])
                    setAppliedVariantKey(null)
                  }}
                >
                  Clear results
                </button>
              </div>

              <div className="sandbox-ai-grid">
                {variants.map((variant) => {
                  const key = `${variant.index}:${variant.label}`
                  const isReady = variant.status === 'ready'
                  const isApplied = appliedVariantKey === key
                  const editCount = variant.edits?.length ?? 0
                  const touchedEntries = Array.from(
                    new Set(
                      (variant.edits ?? [])
                        .filter((edit) => edit.kind === 'write' || edit.kind === 'delete')
                        .map((edit) => edit.name),
                    ),
                  )
                  const caps = variant.qa?.requiredCapabilities ?? []

                  return (
                    <article key={key} className={`sandbox-ai-card sandbox-ai-card-${variant.status}`}>
                      <div className="sandbox-ai-card-head">
                        <div className="sandbox-ai-card-title">
                          <span className="sandbox-ai-card-index">#{variant.index + 1}</span>
                          <code className="sandbox-ai-lens">{variant.label}</code>
                        </div>
                        <span className={`sandbox-ai-status sandbox-ai-status-${variant.status}`}>
                          {variantStatusLabel(variant.status)}
                        </span>
                      </div>

                      {variant.summary && <p className="sandbox-ai-card-summary">{variant.summary}</p>}

                      <div className="sandbox-ai-card-meta">
                        <span>
                          {editCount} edit{editCount === 1 ? '' : 's'}
                        </span>
                        {variant.qa && (
                          <span>
                            {variant.qa.scenesChecked} scene{variant.qa.scenesChecked === 1 ? '' : 's'} ·{' '}
                            {variant.qa.wgslCompiled} WGSL · {variant.qa.glslCompiled} GLSL · {variant.qa.controlsSwept}{' '}
                            ctl
                          </span>
                        )}
                      </div>

                      {touchedEntries.length > 0 && (
                        <div className="sandbox-ai-entries">
                          {touchedEntries.slice(0, 6).map((entry) => (
                            <code key={entry} className="sandbox-ai-entry-chip">
                              {entry}
                            </code>
                          ))}
                          {touchedEntries.length > 6 && (
                            <span className="sandbox-muted">+{touchedEntries.length - 6} more</span>
                          )}
                        </div>
                      )}

                      {caps.length > 0 && (
                        <ul className="sandbox-caps-list sandbox-ai-caps">
                          {caps.map((cap) => (
                            <li key={cap} className={`sandbox-cap sandbox-cap-${capabilityKind(cap)}`}>
                              <code>{cap}</code>
                            </li>
                          ))}
                        </ul>
                      )}

                      {variant.status === 'blocked' && variant.monitor && (
                        <div className="sandbox-ai-diag" role="alert">
                          <strong>Monitor halted batch (stop: true):</strong>
                          <ul>
                            {variant.monitor.violations.slice(0, 4).map((violation, i) => (
                              <li key={`${violation.code}:${i}`}>
                                <code>{violation.code}</code> · {violation.message}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {(variant.status === 'invalid' || variant.status === 'error') && variant.error && (
                        <p className="sandbox-ai-diag" role="alert">
                          {variant.error}
                        </p>
                      )}

                      <div className="sandbox-ai-card-actions">
                        <button
                          type="button"
                          className="sandbox-btn sandbox-btn-small sandbox-btn-primary"
                          disabled={!isReady || busy !== null || aiBusy}
                          onClick={() => handleApplyVariant(variant)}
                        >
                          {isApplied ? (
                            <>
                              <Icon name="tick" size={14} />
                              Applied
                            </>
                          ) : (
                            'Apply Variant'
                          )}
                        </button>
                        <button
                          type="button"
                          className="sandbox-btn sandbox-btn-small sandbox-btn-glass"
                          disabled={!isReady || busy !== null || aiBusy}
                          onClick={() => void handlePreviewVariant(variant)}
                        >
                          <Icon name="enter" size={13} />
                          {busy === 'variant-preview' ? 'Packing…' : 'Preview'}
                        </button>
                      </div>
                    </article>
                  )
                })}
              </div>
            </div>
          )}
        </section>
      )}

      <div className="sandbox-grid">
        {/* Left Pane: Files & Capabilities */}
        <section className="sandbox-pane sandbox-files" aria-label="Workspace files and capabilities">
          <div className="sandbox-pane-head">
            <h2 className="sandbox-pane-title">Files</h2>
            <span className="sandbox-pane-count">{paths.length}</span>
          </div>

          <ul className="sandbox-file-list">
            {paths.map((path) => {
              const isHeader = path === 'scape.pal'
              const entry = isHeader ? undefined : analysis.entriesByPath[path]
              const hasIssue = isHeader
                ? Boolean(analysis.headerFault)
                : Boolean(entry?.fault) || (entry?.missing.length ?? 0) > 0
              const isSelected = path === activePath
              return (
                <li key={path}>
                  <button
                    type="button"
                    className={'sandbox-file-item' + (isSelected ? ' sandbox-file-selected' : '')}
                    aria-current={isSelected ? 'true' : undefined}
                    title={path}
                    onClick={() => {
                      setSelectedPath(path)
                      setRenaming(false)
                      setEditorError('')
                    }}
                  >
                    <span className="sandbox-file-name">
                      {hasIssue && (
                        <span
                          className="sandbox-dot-fault"
                          role="img"
                          aria-label={isHeader ? 'Header fault' : 'Entry has faults or missing references'}
                        />
                      )}
                      <span>{labelForPath(path)}</span>
                    </span>
                    <span className="sandbox-file-tag">
                      {isHeader ? 'header' : entry?.controls.length ? `${entry.controls.length} ctl` : '.pal'}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>

          <form className="sandbox-new-form" onSubmit={handleAddEntry}>
            <label className="sandbox-label" htmlFor="sandbox-new-entry">
              + New .pal entry
            </label>
            <div className="sandbox-new-row">
              <input
                id="sandbox-new-entry"
                className="sandbox-input"
                type="text"
                value={newEntryName}
                placeholder="scene/dusk"
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => {
                  setNewEntryName(event.target.value)
                  if (addError) setAddError('')
                }}
              />
              <button type="submit" className="sandbox-btn sandbox-btn-small">
                Add
              </button>
            </div>
            {addError && (
              <p className="sandbox-inline-error" role="alert">
                {addError}
              </p>
            )}
          </form>

          {mediaFiles.length > 0 && (
            <div className="sandbox-subsection">
              <div className="sandbox-pane-head">
                <h3 className="sandbox-subhead">Media &amp; assets</h3>
                <span className="sandbox-pane-count">read-only</span>
              </div>
              <ul className="sandbox-media-list">
                {mediaFiles.map((item) => (
                  <li key={item.path} className="sandbox-media-item" title={item.path}>
                    <span className="sandbox-media-name">{item.entryName ?? item.path}</span>
                    <span className="sandbox-media-meta">
                      {item.kind ?? item.role} · {formatBytes(item.bytes.byteLength)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="sandbox-subsection">
            <div className="sandbox-pane-head">
              <h3 className="sandbox-subhead">Features used</h3>
              <span className="sandbox-pane-count">{analysis.requiredCapabilities.length}</span>
            </div>
            {analysis.requiredCapabilities.length > 0 ? (
              <ul className="sandbox-caps-list">
                {analysis.requiredCapabilities.map((cap) => (
                  <li key={cap} className={`sandbox-cap sandbox-cap-${capabilityKind(cap)}`}>
                    <code>{cap}</code>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="sandbox-muted">Edit any file to see which visual and audio features this Scape uses.</p>
            )}
          </div>
        </section>

        {/* Center Pane: Live .pal Editor */}
        <section className="sandbox-pane sandbox-editor" aria-label="Pal source editor">
          <div className="sandbox-editor-head">
            <div className="sandbox-editor-path-wrap">
              <code className="sandbox-editor-path">{activePath}</code>
              <span
                className={
                  'sandbox-byte-counter' + (activeBytes > MAX_ENTRY_BYTES * 0.9 ? ' sandbox-byte-counter-warn' : '')
                }
              >
                {activeText.length.toLocaleString()} chars · {activeBytes.toLocaleString()} /{' '}
                {MAX_ENTRY_BYTES.toLocaleString()} B
              </span>
            </div>

            <div className="sandbox-editor-actions">
              <button
                type="button"
                className="sandbox-btn sandbox-btn-small"
                disabled={activePath === 'scape.pal'}
                onClick={beginRename}
              >
                Rename
              </button>
              <button
                type="button"
                className="sandbox-btn sandbox-btn-small sandbox-btn-danger"
                disabled={activePath === 'scape.pal'}
                onClick={handleDeleteEntry}
              >
                Delete
              </button>
            </div>
          </div>

          {renaming && activePath !== 'scape.pal' && (
            <form className="sandbox-rename-bar" onSubmit={submitRename}>
              <label className="sandbox-sr-only" htmlFor="sandbox-rename-input">
                New entry name
              </label>
              <input
                id="sandbox-rename-input"
                className="sandbox-input"
                type="text"
                value={renameValue}
                spellCheck={false}
                autoFocus
                onChange={(event) => {
                  setRenameValue(event.target.value)
                  if (editorError) setEditorError('')
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    setRenaming(false)
                    setEditorError('')
                  }
                }}
              />
              <button type="submit" className="sandbox-btn sandbox-btn-small sandbox-btn-primary">
                Save name
              </button>
              <button
                type="button"
                className="sandbox-btn sandbox-btn-small"
                onClick={() => {
                  setRenaming(false)
                  setEditorError('')
                }}
              >
                Cancel
              </button>
            </form>
          )}

          {editorError && (
            <p className="sandbox-inline-error sandbox-editor-alert" role="alert">
              {editorError}
            </p>
          )}

          <textarea
            ref={textareaRef}
            className="sandbox-textarea"
            value={activeText}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            aria-label={`Source editor for ${activePath}`}
            onChange={(event) => handleTextChange(event.target.value)}
            onKeyDown={handleEditorKeyDown}
          />

          <div
            className={
              'sandbox-diagnostics' +
              (isClean
                ? ' sandbox-diag-ok'
                : (activePath === 'scape.pal' && analysis.headerFault) ||
                    activeEntry?.fault ||
                    (activeEntry?.missing.length ?? 0) > 0
                  ? ' sandbox-diag-error'
                  : ' sandbox-diag-warn')
            }
            aria-live="polite"
          >
            {isClean ? (
              <p className="sandbox-diag-line">
                <Icon name="tick" size={15} />
                Everything looks good — ready to play or save
              </p>
            ) : (
              <div className="sandbox-diag-body">
                {activePath === 'scape.pal' && analysis.headerFault && (
                  <p className="sandbox-diag-line sandbox-diag-fault" role="alert">
                    Header fault: {analysis.headerFault}
                  </p>
                )}
                {activeEntry?.fault && (
                  <p className="sandbox-diag-line sandbox-diag-fault" role="alert">
                    Fault in {activeEntry.name}: {activeEntry.fault}
                  </p>
                )}
                {activeEntry && activeEntry.missing.length > 0 && (
                  <p className="sandbox-diag-line sandbox-diag-fault" role="alert">
                    Missing references in {activeEntry.name}: {activeEntry.missing.join(', ')}
                  </p>
                )}
                {activePath !== 'scape.pal' && !activeEntry?.fault && (activeEntry?.missing.length ?? 0) === 0 && (
                  <p className="sandbox-diag-line">
                    <Icon name="tick" size={15} />
                    {activeEntry?.name ?? activePath} is valid · {analysis.faultCount} fault
                    {analysis.faultCount === 1 ? '' : 's'}, {analysis.missingCount} missing elsewhere
                  </p>
                )}

                {(analysis.headerFault || faultyEntries.length > 0) && (
                  <div className="sandbox-diag-jumps">
                    {analysis.headerFault && activePath !== 'scape.pal' && (
                      <button type="button" className="sandbox-jump-chip" onClick={() => setSelectedPath('scape.pal')}>
                        scape.pal
                      </button>
                    )}
                    {faultyEntries
                      .filter((entry) => entry.path !== activePath)
                      .map((entry) => (
                        <button
                          key={entry.path}
                          type="button"
                          className="sandbox-jump-chip"
                          onClick={() => setSelectedPath(entry.path)}
                        >
                          {entry.name}
                        </button>
                      ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </section>

        {/* Right Pane: Isolated Live Preview */}
        <section className="sandbox-pane sandbox-preview" aria-label="Isolated live preview">
          <div className="sandbox-pane-head">
            <h2 className="sandbox-pane-title">Live Preview</h2>
            <span
              className={
                'sandbox-preview-badge' +
                (analysis.headerFault
                  ? ' sandbox-badge-error'
                  : editsPending
                    ? ' sandbox-badge-pending'
                    : preview
                      ? ' sandbox-badge-synced'
                      : '')
              }
            >
              {analysis.headerFault
                ? 'Fix header first'
                : editsPending
                  ? 'Changes ready — click Update Preview'
                  : preview
                    ? 'Up to date'
                    : 'Ready'}
            </span>
          </div>

          <div className="sandbox-preview-stage">
            <p className="eyebrow">
              <Icon name="bars" size={14} />
              Live Player
            </p>
            <h3 className="sandbox-preview-title">{analysis.title}</h3>
            <p className="sandbox-preview-desc">
              Hear and see your edits right away inside a safe, isolated player. Everything stays in your browser —
              nothing is uploaded or run on a server.
            </p>

            <div className="sandbox-preview-cta">
              <button
                type="button"
                className="button green sandbox-launch-btn"
                disabled={busy !== null || Boolean(analysis.headerFault)}
                onClick={() => void runPreview()}
              >
                <Icon name="enter" size={16} />
                {busy === 'preview' ? 'Opening…' : preview ? 'Update Preview' : 'Play Preview'}
              </button>
              {preview && !editsPending && (
                <button
                  type="button"
                  className="sandbox-btn sandbox-btn-glass"
                  disabled={busy !== null}
                  onClick={() => setPlayerOpen(true)}
                >
                  <Icon name="launch" size={15} />
                  Reopen Player
                </button>
              )}
            </div>

            {preview && (
              <dl className="sandbox-preview-meta">
                <div>
                  <dt>Last build</dt>
                  <dd>
                    {preview.fileName} · {preview.fileCount} files · {formatBytes(preview.byteLength)}
                  </dd>
                </div>
                <div>
                  <dt>Package ID</dt>
                  <dd>
                    <code>{preview.id}</code>
                  </dd>
                </div>
              </dl>
            )}

            <p className="sandbox-isolation-note">
              Runs locally in your browser · Full screen · Export video or audio clips
            </p>
          </div>

          {activeEntry && (
            <div className="sandbox-subsection sandbox-inspector">
              <div className="sandbox-pane-head">
                <h3 className="sandbox-subhead">Selected file · {activeEntry.name}</h3>
              </div>

              <div className="sandbox-links-group">
                <span className="sandbox-links-label">Reads</span>
                {activeEntry.reads.length > 0 ? (
                  <div className="sandbox-link-chips">
                    {activeEntry.reads.map((ref) => {
                      const targetPath = `content/${ref}.pal`
                      const exists = Object.hasOwn(ws.files, targetPath)
                      return exists ? (
                        <button
                          key={ref}
                          type="button"
                          className="sandbox-ref-chip"
                          onClick={() => setSelectedPath(targetPath)}
                        >
                          {ref}
                        </button>
                      ) : (
                        <span
                          key={ref}
                          className={
                            'sandbox-ref-chip' +
                            (activeEntry.missing.includes(ref) ? ' sandbox-ref-missing' : ' sandbox-ref-media')
                          }
                        >
                          {ref}
                        </span>
                      )
                    })}
                  </div>
                ) : (
                  <span className="sandbox-muted">None</span>
                )}
              </div>

              <div className="sandbox-links-group">
                <span className="sandbox-links-label">Used by</span>
                {activeEntry.usedBy.length > 0 ? (
                  <div className="sandbox-link-chips">
                    {activeEntry.usedBy.map((ref) => (
                      <button
                        key={ref}
                        type="button"
                        className="sandbox-ref-chip"
                        onClick={() => setSelectedPath(`content/${ref}.pal`)}
                      >
                        {ref}
                      </button>
                    ))}
                  </div>
                ) : (
                  <span className="sandbox-muted">None</span>
                )}
              </div>

              <div className="sandbox-links-group">
                <span className="sandbox-links-label">Controls ({activeEntry.controls.length})</span>
                {activeEntry.controls.length > 0 ? (
                  <ul className="sandbox-controls-list">
                    {activeEntry.controls.slice(0, 12).map((ctl) => (
                      <li key={ctl.id} className="sandbox-control-row">
                        <span className="sandbox-control-name">
                          <code>{ctl.key}</code>
                          <span className="sandbox-control-group">{ctl.group}</span>
                        </span>
                        <span className="sandbox-control-val">
                          {ctl.current !== undefined
                            ? `${Number(ctl.current.toFixed(3))}${ctl.unit ? ' ' + ctl.unit : ''}`
                            : 'live'}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <span className="sandbox-muted">No scalar controls</span>
                )}
              </div>
            </div>
          )}
        </section>
      </div>

      {variantPreview ? (
        <Player
          key={variantPreview.nonce}
          source={{ file: variantPreview.file, pin: variantPreview.id }}
          close={() => setVariantPreview(null)}
        />
      ) : (
        playerOpen &&
        preview && (
          <Player
            key={preview.nonce}
            source={{ file: preview.file, pin: preview.id }}
            close={() => setPlayerOpen(false)}
          />
        )
      )}
    </div>
  )
}
