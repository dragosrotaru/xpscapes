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
import { Icon } from '@/app/Icons'
import { Player } from '@/modules/player/_components/Player'
import {
  MAX_ENTRY_BYTES,
  STARTERS,
  addPalEntry,
  analyzeWorkspace,
  createWorkspace,
  deletePalEntry,
  exportScapeArchive,
  importScapeArchive,
  renamePalEntry,
  sortedWorkspacePaths,
  updateTextFile,
  utf8ByteLength,
  type SandboxWorkspace as WorkspaceState,
  type StarterId,
} from '../_domain/workspace'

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

  const [busy, setBusy] = useState<'preview' | 'download' | 'import' | null>(null)
  const [preview, setPreview] = useState<PackedPreview | null>(null)
  const [editsPending, setEditsPending] = useState(false)
  const [playerOpen, setPlayerOpen] = useState(false)

  const [lastExport, setLastExport] = useState<ExportRecord | null>(null)
  const [copiedId, setCopiedId] = useState(false)
  const [dragActive, setDragActive] = useState(false)

  const fileInputRef = useRef<HTMLInputElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const dragDepthRef = useRef(0)
  const previewNonceRef = useRef(0)
  const opIdRef = useRef(0)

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

  function commitWorkspace(next: WorkspaceState, nextSelected?: string) {
    setWs(next)
    if (nextSelected !== undefined) setSelectedPath(nextSelected)
    if (preview !== null) setEditsPending(true)
    setLastExport(null)
    setEditorError('')
    setGlobalError('')
  }

  function loadStarter(starterId: StarterId) {
    opIdRef.current++
    const next = createWorkspace(starterId)
    setWs(next)
    setLastStarter(starterId)
    setSelectedPath(preferredEntry(next))
    setRenaming(false)
    setAddError('')
    setEditorError('')
    setGlobalError('')
    setNotice(`Loaded ${STARTERS[starterId].name} starter.`)
    setLastExport(null)
    setPreview(null)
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
      setEditsPending(false)
      setLastExport(null)
      setPlayerOpen(false)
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

  const displayedManifest = lastExport ?? preview
  const isClean = analysis.faultCount === 0 && analysis.missingCount === 0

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
            className="sandbox-btn sandbox-btn-primary"
            disabled={busy !== null || Boolean(analysis.headerFault)}
            onClick={() => void runPreview()}
          >
            <Icon name="enter" size={15} />
            {busy === 'preview' ? 'Packing…' : 'Run in Preview'}
          </button>

          <button
            type="button"
            className="sandbox-btn sandbox-btn-glass"
            disabled={busy !== null}
            onClick={() => void handleDownload()}
          >
            <Icon name="download" size={16} />
            {busy === 'download' ? 'Exporting…' : 'Download .scape'}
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
              ? 'No faults'
              : `${analysis.faultCount} fault${analysis.faultCount === 1 ? '' : 's'} · ${analysis.missingCount} missing`}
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
              <h3 className="sandbox-subhead">Capabilities</h3>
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
              <p className="sandbox-muted">No recognized plugin operations detected yet.</p>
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
                No faults · ready to pack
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
                ? 'Header fault'
                : editsPending
                  ? 'Edits pending — click Update Preview'
                  : preview
                    ? 'Preview synced'
                    : 'Not launched'}
            </span>
          </div>

          <div className="sandbox-preview-stage">
            <p className="eyebrow">
              <Icon name="bars" size={14} />
              Isolated Player Sandbox
            </p>
            <h3 className="sandbox-preview-title">{analysis.title}</h3>
            <p className="sandbox-preview-desc">
              Packs your edits into a deterministic <code>.scape</code> file and hands it over a one-use{' '}
              <code>MessageChannel</code> into an opaque <code>sandbox=&quot;allow-scripts&quot;</code> iframe.
            </p>

            <div className="sandbox-preview-cta">
              <button
                type="button"
                className="button green sandbox-launch-btn"
                disabled={busy !== null || Boolean(analysis.headerFault)}
                onClick={() => void runPreview()}
              >
                <Icon name="enter" size={16} />
                {busy === 'preview' ? 'Packing…' : preview ? 'Update Preview' : 'Launch Preview'}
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
                  <dt>Last pack</dt>
                  <dd>
                    {preview.fileName} · {preview.fileCount} files · {formatBytes(preview.byteLength)}
                  </dd>
                </div>
                <div>
                  <dt>Manifest ID</dt>
                  <dd>
                    <code>{preview.id}</code>
                  </dd>
                </div>
              </dl>
            )}

            <p className="sandbox-isolation-note">
              WebGPU &amp; WebGL 2 · Full Screen · MP4/WAV Clip Export · Zero server execution
            </p>
          </div>

          {activeEntry && (
            <div className="sandbox-subsection sandbox-inspector">
              <div className="sandbox-pane-head">
                <h3 className="sandbox-subhead">Entry inspector · {activeEntry.name}</h3>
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

      {playerOpen && preview && (
        <Player
          key={preview.nonce}
          source={{ file: preview.file, pin: preview.id }}
          close={() => setPlayerOpen(false)}
        />
      )}
    </div>
  )
}
