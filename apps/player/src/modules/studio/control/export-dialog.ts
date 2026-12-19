import { modelFormat } from '@xpscapes/scape-core/scape/media'
import { formatBarBeat } from '../../audio/_domain/transport.ts'
import {
  CLIP_PRESETS,
  VALID_CLIP_FPS,
  encodeBinaryStl,
  exportScapeClip,
  supportsMp4Export,
  type ClipExportFormat,
  type ClipFps,
  type ClipPresetId,
} from '../../export/index.ts'
import { readModel } from '../../visual/mesh-files.ts'
import type { LiveEnv } from '../live/env.ts'
import { button, el } from './ui.ts'

const DURATIONS = [15, 30] as const
const ASPECT_ORDER: readonly ClipPresetId[] = ['16:9', '1:1', '9:16']

export type ExportDialogOptions = {
  env: LiveEnv
  hasPicture: () => boolean
  getStartStep: () => number
  getTotalBars: () => number | undefined
}

export type ExportDialogHandle = {
  readonly node: HTMLDialogElement
  open(): void
  close(): void
  isOpen(): boolean
  dispose(): void
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function formatStlFilename(name: string): string {
  const safe = name.replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'model'
  return `${safe}.stl`
}

export function createExportDialog(options: ExportDialogOptions): ExportDialogHandle {
  const { env, hasPicture, getStartStep, getTotalBars } = options

  let format: ClipExportFormat = 'mp4'
  let durationSeconds: (typeof DURATIONS)[number] = 15
  let preset: ClipPresetId = '16:9'
  let fps: ClipFps = 30
  let startFromCurrent = true
  let controller: AbortController | null = null
  const pendingUrls = new Map<string, ReturnType<typeof setTimeout>>()

  const dialog = el('dialog', 'export-dialog')
  dialog.setAttribute('aria-label', 'Export clip')

  const closeIcon = button('✕', 'export-close', 'Close export dialog', () => {
    if (controller) controller.abort()
    else closeDialog()
  })
  closeIcon.setAttribute('aria-label', 'Close export dialog')

  const heading = el('div', 'export-head', el('h2', 'export-title', 'Export clip'), closeIcon)
  const note = el('p', 'export-note hidden')

  // Format selector
  const mp4Button = button('MP4 (H.264 + AAC)', 'export-option', 'Export social-ready MP4 video and AAC audio', () => {
    if (controller || mp4Button.disabled) return
    format = 'mp4'
    paint()
  })
  const wavButton = button('WAV audio', 'export-option', 'Export lossless 16-bit 48 kHz stereo WAV audio', () => {
    if (controller) return
    format = 'wav'
    paint()
  })
  const formatRow = el(
    'div',
    'export-row',
    el('span', 'export-label', 'Format'),
    el('div', 'export-pills', mp4Button, wavButton),
  )

  // Duration selector
  const durationButtons = new Map<number, HTMLButtonElement>()
  for (const secs of DURATIONS) {
    durationButtons.set(
      secs,
      button(`${secs}s`, 'export-option', `Export a ${secs}-second clip`, () => {
        if (controller) return
        durationSeconds = secs
        paint()
      }),
    )
  }
  const durationRow = el(
    'div',
    'export-row',
    el('span', 'export-label', 'Duration'),
    el('div', 'export-pills', ...durationButtons.values()),
  )

  // Aspect selector
  const aspectButtons = new Map<ClipPresetId, HTMLButtonElement>()
  for (const id of ASPECT_ORDER) {
    const spec = CLIP_PRESETS[id]
    aspectButtons.set(
      id,
      button(spec.label, 'export-option', `Export at ${spec.width}×${spec.height}`, () => {
        if (controller) return
        preset = id
        paint()
      }),
    )
  }
  const aspectRow = el(
    'div',
    'export-row',
    el('span', 'export-label', 'Aspect'),
    el('div', 'export-pills', ...aspectButtons.values()),
  )

  // Frame rate selector
  const fpsButtons = new Map<ClipFps, HTMLButtonElement>()
  for (const rate of VALID_CLIP_FPS) {
    fpsButtons.set(
      rate,
      button(`${rate} fps`, 'export-option', `Render at ${rate} frames per second`, () => {
        if (controller) return
        fps = rate
        paint()
      }),
    )
  }
  const fpsRow = el(
    'div',
    'export-row',
    el('span', 'export-label', 'Frame rate'),
    el('div', 'export-pills', ...fpsButtons.values()),
  )

  // Start position selector
  const startCurrentButton = button('', 'export-option', 'Start clip from the current transport position', () => {
    if (controller) return
    startFromCurrent = true
    paint()
  })
  const startZeroButton = button('001.1', 'export-option', 'Start clip from bar 1', () => {
    if (controller) return
    startFromCurrent = false
    paint()
  })
  const startReadout = el('span', 'export-meta')
  const startPills = el('div', 'export-pills', startCurrentButton, startZeroButton)
  const startRow = el('div', 'export-row', el('span', 'export-label', 'Start'), startPills, startReadout)

  // 3D Models (STL) section — shown only when the active Scape includes 3D model media entries
  const modelsList = el('div', 'export-models-list')
  const modelsSection = el(
    'div',
    'export-models hidden',
    el('div', 'export-models-head', '3D Models (STL)'),
    modelsList,
  )

  // Progress bar + status
  const progressFill = el('span', 'export-progress-fill')
  const progressTrack = el('div', 'export-progress-track', progressFill)
  const statusText = el('div', 'export-status')
  statusText.setAttribute('role', 'status')
  statusText.setAttribute('aria-live', 'polite')
  const progressBox = el('div', 'export-progress hidden', progressTrack, statusText)

  // Actions
  const runButton = button('Export MP4', 'export-run on', 'Render and download the clip', () => {
    void startExport()
  })
  const cancelButton = button('Cancel', 'export-cancel', 'Cancel export or close dialog', () => {
    if (controller) controller.abort()
    else closeDialog()
  })
  const actions = el('div', 'export-actions', cancelButton, runButton)

  dialog.append(heading, note, formatRow, durationRow, aspectRow, fpsRow, startRow, modelsSection, progressBox, actions)

  function revokeUrl(url: string): void {
    const timer = pendingUrls.get(url)
    if (timer !== undefined) {
      clearTimeout(timer)
      pendingUrls.delete(url)
    }
    try {
      URL.revokeObjectURL(url)
    } catch {
      // Ignore revoke errors on constrained runtimes.
    }
  }

  function triggerDownload(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    link.style.display = 'none'
    document.body.appendChild(link)
    link.click()
    link.remove()
    const timer = setTimeout(() => revokeUrl(url), 10_000)
    pendingUrls.set(url, timer)
  }

  function setStatus(message: string, warn = false): void {
    statusText.textContent = message
    statusText.classList.toggle('warn', warn)
    progressBox.classList.toggle('hidden', message === '' && controller === null)
  }

  function setProgress(fraction: number): void {
    const clamped = Math.min(1, Math.max(0, Number.isFinite(fraction) ? fraction : 0))
    progressFill.style.transform = `scaleX(${clamped})`
  }

  function paint(): void {
    const mp4Available = supportsMp4Export() && hasPicture()
    if (format === 'mp4' && !mp4Available) format = 'wav'

    const running = controller !== null
    mp4Button.disabled = running || !mp4Available
    wavButton.disabled = running
    mp4Button.classList.toggle('on', format === 'mp4')
    wavButton.classList.toggle('on', format === 'wav')

    if (!hasPicture()) {
      note.textContent = 'This Scape has no picture layer. Lossless WAV audio export is ready.'
      note.classList.remove('hidden')
    } else if (!supportsMp4Export()) {
      note.textContent = 'MP4 requires WebCodecs (Chrome, Edge, or Safari 16.4+). Lossless WAV audio is ready.'
      note.classList.remove('hidden')
    } else {
      note.textContent = ''
      note.classList.add('hidden')
    }

    for (const [secs, btn] of durationButtons) {
      btn.disabled = running
      btn.classList.toggle('on', durationSeconds === secs)
    }
    for (const [id, btn] of aspectButtons) {
      btn.disabled = running
      btn.classList.toggle('on', preset === id)
    }
    for (const [rate, btn] of fpsButtons) {
      btn.disabled = running
      btn.classList.toggle('on', fps === rate)
    }

    const isMp4 = format === 'mp4'
    aspectRow.classList.toggle('hidden', !isMp4)
    fpsRow.classList.toggle('hidden', !isMp4)

    const currentStep = getStartStep()
    const totalBars = getTotalBars()
    const hasOffset = currentStep > 0
    startPills.classList.toggle('hidden', !hasOffset)
    startReadout.classList.toggle('hidden', hasOffset)
    if (hasOffset) {
      startCurrentButton.textContent = `Current (${formatBarBeat(currentStep, totalBars)})`
      startCurrentButton.disabled = running
      startZeroButton.disabled = running
      startCurrentButton.classList.toggle('on', startFromCurrent)
      startZeroButton.classList.toggle('on', !startFromCurrent)
    } else {
      startReadout.textContent = formatBarBeat(0, totalBars)
    }

    const modelEntries = env
      .fileNames()
      .map((name) => {
        const media = env.media(name, 'model')
        return media ? { name, media } : null
      })
      .filter((item): item is { name: string; media: NonNullable<ReturnType<LiveEnv['media']>> } => item !== null)

    modelsSection.classList.toggle('hidden', modelEntries.length === 0)
    modelsList.replaceChildren(
      ...modelEntries.map(({ name, media }) => {
        const kind = modelFormat(media.mime)
        const downloadButton = button(
          'Download .stl',
          'export-option export-stl-btn',
          `Convert ${name} (${kind.toUpperCase()}) into a 3D-printable binary STL file`,
          () => {
            void startStlExport(name, media.url, media.mime)
          },
        )
        downloadButton.disabled = running
        return el(
          'div',
          'export-model-row',
          el('span', 'export-model-name', name),
          el('span', 'export-model-kind', kind.toUpperCase()),
          downloadButton,
        )
      }),
    )

    runButton.disabled = running
    runButton.textContent = running ? 'Exporting…' : isMp4 ? 'Export MP4' : 'Export WAV'
    cancelButton.textContent = running ? 'Cancel export' : 'Close'
  }

  async function startStlExport(name: string, url: string, mime: string): Promise<void> {
    if (controller) return
    const abort = new AbortController()
    controller = abort
    setProgress(0.15)
    setStatus(`Loading 3D model ${name}…`)
    paint()

    try {
      const response = await fetch(url, { signal: abort.signal })
      if (!response.ok) throw new Error(`Could not load model ${name} (HTTP ${response.status}).`)
      const buffer = await response.arrayBuffer()
      abort.signal.throwIfAborted()

      setProgress(0.6)
      setStatus(`Encoding ${name} to binary STL…`)
      const mesh = readModel(buffer, modelFormat(mime))
      const stlBytes = encodeBinaryStl(mesh, `XP Scapes ${env.title} ${name}`)
      const filename = formatStlFilename(name)
      const blob = new Blob([stlBytes], { type: 'model/stl' })

      triggerDownload(blob, filename)
      setProgress(1)
      const triangles = mesh.indices.length / 3
      setStatus(`Saved ${filename} (${formatBytes(stlBytes.byteLength)}, ${triangles.toLocaleString()} tris)`)
    } catch (error) {
      if (isAbortError(error)) {
        setProgress(0)
        setStatus('STL export cancelled.')
      } else {
        setStatus(error instanceof Error ? error.message : String(error), true)
      }
    } finally {
      if (controller === abort) controller = null
      paint()
    }
  }

  async function startExport(): Promise<void> {
    if (controller) return
    const abort = new AbortController()
    controller = abort
    setProgress(0)
    setStatus('Preparing deterministic export…')
    paint()

    const startStep = startFromCurrent ? getStartStep() : 0
    try {
      const result = await exportScapeClip(env, {
        format,
        durationSeconds,
        preset,
        fps,
        startStep,
        signal: abort.signal,
        onProgress: (update) => {
          setProgress(update.progress)
          const pct = Math.round(update.progress * 100)
          const detail = update.detail ? `${update.detail} (${pct}%)` : `${pct}%`
          setStatus(detail)
        },
      })
      triggerDownload(result.blob, result.filename)
      setProgress(1)
      setStatus(`Saved ${result.filename} (${formatBytes(result.blob.size)})`)
    } catch (error) {
      if (isAbortError(error)) {
        setProgress(0)
        setStatus('Export cancelled.')
      } else {
        setStatus(error instanceof Error ? error.message : String(error), true)
      }
    } finally {
      if (controller === abort) controller = null
      paint()
    }
  }

  function openDialog(): void {
    if (dialog.open) return
    if (!controller) {
      setProgress(0)
      setStatus('')
    }
    paint()
    if (typeof dialog.showModal === 'function') dialog.showModal()
    else dialog.setAttribute('open', '')
  }

  function closeDialog(): void {
    if (!dialog.open) return
    if (typeof dialog.close === 'function') dialog.close()
    else dialog.removeAttribute('open')
  }

  dialog.addEventListener('cancel', (event) => {
    if (controller) {
      event.preventDefault()
      controller.abort()
    }
  })

  dialog.addEventListener('click', (event) => {
    if (event.target === dialog && !controller) closeDialog()
  })

  return {
    node: dialog,
    open: openDialog,
    close: closeDialog,
    isOpen: () => dialog.open,
    dispose() {
      controller?.abort()
      controller = null
      for (const url of Array.from(pendingUrls.keys())) revokeUrl(url)
      closeDialog()
    },
  }
}
