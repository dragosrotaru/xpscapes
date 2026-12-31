import { button, el } from '../../studio/control/ui.ts'
import {
  OUTPUT_MUST_ANSWER_MS,
  OUTPUT_STALE_AFTER_MS,
  buildOutputUrl,
  buildOutputWindowFeatures,
  buildOutputWindowName,
  formatOutputLabel,
  formatOutputsSummary,
  mergeOutputStates,
  nextOutputName,
  normalizeDetectedDisplays,
  resolutionPresetToMaxWidth,
  sanitizeOutputId,
  type DetectedDisplay,
  type LiveOutputState,
  type OutputHeartbeat,
  type OutputResolutionPreset,
  type OutputSpec,
  type ScreenDetailsLike,
} from '../_domain/outputs.ts'

declare global {
  interface Window {
    /** Window Management API (Chromium). Absent in other browsers. */
    getScreenDetails?: () => Promise<ScreenDetailsLike>
  }
}

export type OutputManagerOptions = {
  readonly onIdentify: (id: string, label: string) => void
  readonly onFullscreen: (id: string) => void
  readonly onClose: (id: string) => void
  readonly onFault: (message: string) => void
  readonly clearFaultIf: (expectedMessage: string) => void
}

export type OutputManagerHandle = {
  readonly toolbarNode: HTMLElement
  readonly drawerNode: HTMLElement
  /** Records a live `hello` heartbeat from an output window; returns true when newly connected. */
  recordHello: (heartbeat: {
    id: string
    label?: string
    frames: number
    width?: number
    height?: number
    fullscreen?: boolean
  }) => boolean
  /** Updates Scape-discovered `output/<id>.pal` entries and custom `screen/<id>.pal` pages. */
  syncScapeTargets: (
    scapeOutputs: readonly OutputSpec[],
    screens: ReadonlyArray<{ readonly title: string; readonly url: string }>,
    hasPicture: boolean,
  ) => void
  /** Opens a generic output window or custom screen URL on a selected/external display. */
  openOutput: (spec: OutputSpec) => Promise<void>
  openExternalUrl: (url: string, label: string) => Promise<void>
  paint: () => void
  dispose: () => void
}

function notLinkedMessage(): string {
  return `An output window did not connect. Make sure both windows are open in the same browser (${location.origin}) and try opening it again.`
}

export function createOutputManager(options: OutputManagerOptions): OutputManagerHandle {
  const configured = new Map<string, OutputSpec>()
  const heartbeats = new Map<string, OutputHeartbeat>()
  const handles = new Map<string, Window>()
  let scapeOutputs: readonly OutputSpec[] = []
  let detectedDisplays: DetectedDisplay[] = []
  let screenKey = ''
  let drawerOpen = false
  let hasPicture = true
  let displayDetectNote = ''

  const statusPill = button('Outputs: off', 'tv-status output-status-btn', 'Manage connected display outputs', () => {
    setDrawerOpen(!drawerOpen)
  })

  const openTrigger = button('+ Open Output', 'tv-open', 'Open a display output or manage connected outputs', () => {
    setDrawerOpen(!drawerOpen)
  })

  const screenButtons = el('div', 'tv')
  const toolbarNode = el('div', 'tv output-toolbar', openTrigger, screenButtons, statusPill)

  // --- Drawer UI ---
  const nameInput = el('input', 'output-input')
  nameInput.type = 'text'
  nameInput.placeholder = 'Output 1 (or Main Screen, Projector…)'
  nameInput.setAttribute('aria-label', 'Output name')

  const entrySelect = el('select', 'output-select')
  entrySelect.title = 'Optional Scape output/<id>.pal scene override'
  entrySelect.setAttribute('aria-label', 'Output scene override')

  const resolutionSelect = el('select', 'output-select')
  resolutionSelect.title = 'Output render resolution mode'
  resolutionSelect.setAttribute('aria-label', 'Output resolution')
  for (const [value, text] of [
    ['native', 'Native resolution'],
    ['1920', '1080p (1920px)'],
    ['1280', '720p (1280px)'],
  ] as const) {
    const opt = el('option', '', text)
    opt.value = value
    resolutionSelect.append(opt)
  }

  const displaySelect = el('select', 'output-select')
  displaySelect.title = 'Target OS display (use Detect Displays for native resolution & multi-monitor placement)'
  displaySelect.setAttribute('aria-label', 'Target display')

  const detectBtn = button(
    'Detect Displays',
    'live-btn',
    'Query connected OS displays and native resolutions via Screen Details API',
    () => void refreshDisplays(),
  )
  const detectStatus = el('span', 'output-detect-note')

  const launchBtn = el('button', 'btn-primary tv-open', 'Open Output')
  launchBtn.type = 'submit'

  const closeDrawerBtn = button('×', 'live-btn output-close-btn', 'Close Display Outputs', () => setDrawerOpen(false))
  closeDrawerBtn.setAttribute('aria-label', 'Close Display Outputs')

  const createForm = el(
    'form',
    'output-create-form',
    nameInput,
    entrySelect,
    resolutionSelect,
    displaySelect,
    launchBtn,
  )

  const presetsBox = el('div', 'output-presets hidden')
  const listBox = el('div', 'output-list')

  const drawerNode = el(
    'section',
    'panel output-manager hidden',
    el('div', 'output-manager-head', el('h2', '', 'Display Outputs'), detectBtn, detectStatus, closeDrawerBtn),
    createForm,
    presetsBox,
    listBox,
  )

  function setDrawerOpen(open: boolean): void {
    drawerOpen = open
    drawerNode.classList.toggle('hidden', !open)
    openTrigger.classList.toggle('on', open)
    if (open) {
      seedDefaultName()
      paint()
    }
  }

  function allKnownIds(): Set<string> {
    const ids = new Set<string>()
    for (const id of configured.keys()) ids.add(id)
    for (const id of heartbeats.keys()) ids.add(id)
    for (const spec of scapeOutputs) ids.add(spec.id)
    return ids
  }

  function seedDefaultName(): void {
    if (nameInput.value.trim()) return
    const suggestion = nextOutputName(allKnownIds())
    nameInput.placeholder = `${suggestion.label} (or Main Screen, Projector…)`
  }

  function rebuildEntryOptions(): void {
    const current = entrySelect.value
    const defaultOpt = el('option', '', 'View: Default (Stage)')
    defaultOpt.value = ''
    const opts = [defaultOpt]
    for (const spec of scapeOutputs) {
      const opt = el('option', '', `View: ${spec.entry ?? `output/${spec.id}`}`)
      opt.value = spec.entry ?? `output/${spec.id}`
      opts.push(opt)
    }
    entrySelect.replaceChildren(...opts)
    if (opts.some((o) => o.value === current)) entrySelect.value = current
  }

  function rebuildDisplayOptions(): void {
    const current = displaySelect.value
    const autoOpt = el('option', '', 'Display: Auto (next external)')
    autoOpt.value = 'auto'
    const opts = [autoOpt]
    for (const display of detectedDisplays) {
      const tag = display.isCurrent ? ' (current)' : display.isPrimary ? ' (primary)' : ''
      const opt = el('option', '', `${display.label} · ${display.nativeWidth}×${display.nativeHeight}${tag}`)
      opt.value = String(display.index)
      opts.push(opt)
    }
    displaySelect.replaceChildren(...opts)
    if (opts.some((o) => o.value === current)) displaySelect.value = current
    detectStatus.textContent = displayDetectNote
  }

  async function refreshDisplays(): Promise<DetectedDisplay[]> {
    if (typeof window.getScreenDetails !== 'function') {
      displayDetectNote = 'Multi-display detection unavailable in this browser (using standard popup)'
      rebuildDisplayOptions()
      return []
    }
    try {
      const details = await window.getScreenDetails()
      detectedDisplays = normalizeDetectedDisplays(details)
      const externalCount = detectedDisplays.filter((d) => !d.isCurrent).length
      displayDetectNote =
        detectedDisplays.length > 0
          ? `${detectedDisplays.length} display${detectedDisplays.length === 1 ? '' : 's'} detected (${externalCount} external)`
          : ''
    } catch {
      displayDetectNote = 'Display permission declined (using standard popup)'
    }
    rebuildDisplayOptions()
    return detectedDisplays
  }

  function pickDisplayForOutput(preferredIndex?: number): {
    display: DetectedDisplay | undefined
    fallbackOffsetIndex: number
  } {
    if (preferredIndex !== undefined && detectedDisplays[preferredIndex]) {
      return { display: detectedDisplays[preferredIndex], fallbackOffsetIndex: 0 }
    }
    const externals = detectedDisplays.filter((d) => !d.isCurrent)
    if (externals.length > 0) {
      const slotIndex = configured.size % externals.length
      const overlapCount = Math.floor(configured.size / externals.length)
      return { display: externals[slotIndex], fallbackOffsetIndex: overlapCount }
    }
    return { display: undefined, fallbackOffsetIndex: configured.size }
  }

  async function openOutput(spec: OutputSpec): Promise<void> {
    const id = sanitizeOutputId(spec.id)
    const label = spec.label.trim() || formatOutputLabel(id)
    const normalized: OutputSpec = {
      id,
      label,
      ...(spec.entry !== undefined ? { entry: spec.entry } : {}),
      ...(spec.maxWidth !== undefined ? { maxWidth: spec.maxWidth } : {}),
      ...(spec.screenIndex !== undefined ? { screenIndex: spec.screenIndex } : {}),
    }
    configured.set(id, normalized)

    if (detectedDisplays.length === 0 && typeof window.getScreenDetails === 'function') {
      await refreshDisplays()
    }
    const { display, fallbackOffsetIndex } = pickDisplayForOutput(normalized.screenIndex)
    const features = buildOutputWindowFeatures(display, fallbackOffsetIndex)
    const url = buildOutputUrl(normalized)
    const openedAt = performance.now()
    const opened = window.open(url, buildOutputWindowName(id), features)
    if (!opened) {
      options.onFault(`The browser blocked the "${label}" output window. Allow popups and try again.`)
      paint()
      return
    }
    handles.set(id, opened)
    options.onFault('')
    paint()

    window.setTimeout(() => {
      const seen = heartbeats.get(id)?.seenAt ?? -OUTPUT_STALE_AFTER_MS
      if (seen < openedAt && !opened.closed) {
        options.onFault(notLinkedMessage())
      }
    }, OUTPUT_MUST_ANSWER_MS)
  }

  async function openExternalUrl(url: string, label: string): Promise<void> {
    if (detectedDisplays.length === 0 && typeof window.getScreenDetails === 'function') {
      await refreshDisplays()
    }
    const { display, fallbackOffsetIndex } = pickDisplayForOutput()
    const features = buildOutputWindowFeatures(display, fallbackOffsetIndex)
    const slug = sanitizeOutputId(label, 'screen')
    const opened = window.open(url, buildOutputWindowName(slug), features)
    options.onFault(opened ? '' : `The browser blocked the "${label}" window. Allow popups and try again.`)
  }

  function closeOutput(id: string): void {
    options.onClose(id)
    const win = handles.get(id)
    handles.delete(id)
    if (win && !win.closed) {
      try {
        win.close()
      } catch {
        // Output window also listens for `{ type: 'close', out: id }`.
      }
    }
    configured.delete(id)
    heartbeats.delete(id)
    paint()
  }

  function focusAndFullscreen(id: string): void {
    const win = handles.get(id)
    if (win && !win.closed) {
      try {
        win.focus()
      } catch {
        // Ignore focus restriction.
      }
    }
    options.onFullscreen(id)
  }

  createForm.addEventListener('submit', (event) => {
    event.preventDefault()
    const typed = nameInput.value.trim()
    const suggestion = nextOutputName(allKnownIds())
    const label = typed || suggestion.label
    const id = typed ? sanitizeOutputId(typed, suggestion.id) : suggestion.id
    const entry = entrySelect.value || undefined
    const maxWidth = resolutionPresetToMaxWidth(resolutionSelect.value as OutputResolutionPreset)
    const screenIndex = displaySelect.value !== 'auto' ? Number(displaySelect.value) : undefined
    nameInput.value = ''
    void openOutput({
      id,
      label,
      ...(entry !== undefined ? { entry } : {}),
      ...(maxWidth !== undefined ? { maxWidth } : {}),
      ...(screenIndex !== undefined && Number.isInteger(screenIndex) ? { screenIndex } : {}),
    })
  })

  function renderOutputRow(state: LiveOutputState): HTMLElement {
    const statusText = state.connected
      ? state.fps > 0
        ? `${state.fps} fps`
        : 'hidden'
      : configured.has(state.id)
        ? 'connecting…'
        : 'ready'
    const resText =
      state.width && state.height
        ? `${state.width}×${state.height}`
        : state.maxWidth
          ? `cap ${state.maxWidth}px`
          : 'Native'
    const metaParts = [statusText, resText]
    if (state.entry) metaParts.push(state.entry)
    if (state.fullscreen) metaParts.push('fullscreen')

    const actions: HTMLElement[] = []
    if (state.connected || configured.has(state.id)) {
      actions.push(
        button('Fullscreen', 'live-btn', `Toggle fullscreen on ${state.label}`, () => focusAndFullscreen(state.id)),
        button('Identify', 'live-btn', `Flash display ID overlay on ${state.label}`, () =>
          options.onIdentify(state.id, state.label),
        ),
        button('Close', 'live-btn', `Close ${state.label}`, () => closeOutput(state.id)),
      )
    } else {
      actions.push(
        button(
          'Open',
          'live-btn',
          `Open ${state.label} at native display resolution`,
          () =>
            void openOutput({
              id: state.id,
              label: state.label,
              ...(state.entry !== undefined ? { entry: state.entry } : {}),
            }),
        ),
      )
    }

    const dot = el('span', state.connected ? 'output-dot live' : 'output-dot')
    return el(
      'div',
      'output-row',
      el(
        'div',
        'output-row-info',
        dot,
        el('strong', 'output-row-name', state.label),
        el('span', 'output-row-meta', metaParts.join(' · ')),
      ),
      el('div', 'output-row-actions', ...actions),
    )
  }

  function paint(): void {
    const now = performance.now()
    // Clean up closed popup window handles
    for (const [id, win] of handles) {
      if (win.closed) {
        handles.delete(id)
        if (!heartbeats.has(id) || now - heartbeats.get(id)!.seenAt >= OUTPUT_STALE_AFTER_MS) {
          configured.delete(id)
        }
      }
    }

    const states = mergeOutputStates({
      configured: [...configured.values()],
      scapeOutputs,
      heartbeats,
      now,
    })

    const activeCount = states.filter((s) => s.connected).length
    statusPill.textContent = formatOutputsSummary(states)
    statusPill.classList.toggle('on', activeCount > 0)

    if (!drawerOpen) return

    if (scapeOutputs.length > 0) {
      presetsBox.classList.remove('hidden')
      presetsBox.replaceChildren(
        el('span', 'output-presets-label', 'Scape outputs:'),
        ...scapeOutputs.map((spec) =>
          button(
            `Open ${spec.label}`,
            'live-btn',
            `Open ${spec.entry ?? `output/${spec.id}`} at native resolution`,
            () => void openOutput(spec),
          ),
        ),
      )
    } else {
      presetsBox.classList.add('hidden')
    }

    if (states.length === 0) {
      listBox.replaceChildren(
        el(
          'div',
          'output-empty',
          'No outputs open. Click "Open Output" above to launch a full-resolution display window on any monitor, TV, projector, or glasses.',
        ),
      )
    } else {
      listBox.replaceChildren(...states.map(renderOutputRow))
    }
    seedDefaultName()
  }

  rebuildEntryOptions()
  rebuildDisplayOptions()
  const timer = window.setInterval(paint, 1000)

  return {
    toolbarNode,
    drawerNode,
    recordHello(heartbeat) {
      const now = performance.now()
      const id = sanitizeOutputId(heartbeat.id)
      const prev = heartbeats.get(id)
      const isInitial = !prev || now - prev.seenAt >= OUTPUT_STALE_AFTER_MS
      heartbeats.set(id, {
        id,
        label: heartbeat.label || configured.get(id)?.label || formatOutputLabel(id),
        seenAt: now,
        frames: heartbeat.frames,
        ...(heartbeat.width !== undefined ? { width: heartbeat.width } : {}),
        ...(heartbeat.height !== undefined ? { height: heartbeat.height } : {}),
        ...(heartbeat.fullscreen !== undefined ? { fullscreen: heartbeat.fullscreen } : {}),
      })
      options.clearFaultIf(notLinkedMessage())
      paint()
      return isInitial
    },
    syncScapeTargets(nextScapeOutputs, screens, nextHasPicture) {
      scapeOutputs = nextScapeOutputs
      hasPicture = nextHasPicture
      rebuildEntryOptions()

      const nextScreenKey = JSON.stringify(screens)
      if (nextScreenKey !== screenKey) {
        screenKey = nextScreenKey
        screenButtons.replaceChildren(
          ...screens.map(({ title, url }) =>
            button(`Open ${title}`, 'tv-open', `Open ${title} on a display`, () => void openExternalUrl(url, title)),
          ),
        )
      }
      screenButtons.classList.toggle('hidden', screens.length === 0)
      openTrigger.classList.toggle('hidden', !hasPicture)
      statusPill.classList.toggle('hidden', !hasPicture)
      toolbarNode.classList.toggle('hidden', !hasPicture && screens.length === 0)
      if (!hasPicture && drawerOpen) setDrawerOpen(false)
      paint()
    },
    openOutput,
    openExternalUrl,
    paint,
    dispose() {
      clearInterval(timer)
      handles.clear()
    },
  }
}
