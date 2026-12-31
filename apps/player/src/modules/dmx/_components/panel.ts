import './dmx.css'
import { ARTNET_PORT, SACN_PORT, inspectLasers, type DmxBarLayout, type DmxPatch } from '@xpscapes/plugins/dmx'
import { EMPTY_DMX_PATCH, describeDmxPatch, isDmxPatchEmpty } from '../_domain/default-patch.ts'
import type { DmxRemoteProtocol } from '../_services/sender.ts'

export type DmxPanelControls = {
  enabled: boolean
  protocol: DmxRemoteProtocol
  host: string
  layout: DmxBarLayout
  dimmer: number
  dmxBlackout: boolean
  dmxStrobe: boolean
  laserArmed: boolean
}

export type DmxPanelOptions = {
  initial?: Partial<DmxPanelControls>
  onConfigChange?: (partial: { enabled?: boolean; protocol?: DmxRemoteProtocol; host?: string }) => void
  onBlackout?: (active: boolean) => void
  onControlsChange?: (controls: DmxPanelControls) => void
  onLoadSamplePatch?: () => void
}

export type DmxPanelHandle = {
  readonly node: HTMLElement
  readonly canvas: HTMLCanvasElement
  getControls: () => DmxPanelControls
  setControls: (
    partial: Partial<Pick<DmxPanelControls, 'layout' | 'dimmer' | 'dmxBlackout' | 'dmxStrobe' | 'laserArmed'>>,
  ) => void
  updateMonitor: (patch: DmxPatch, universes: ReadonlyMap<number, Uint8Array>) => void
  setStatusText: (text: string, isError?: boolean) => void
  syncFromRemote: (status: {
    enabled: boolean
    protocol: DmxRemoteProtocol
    host: string
    port: number
    blackoutActive?: boolean
    watchdogTripped?: boolean
  }) => void
  destroy: () => void
}

export type DmxMonitorState = {
  readonly laserArmed: boolean
  readonly dmxBlackout: boolean
}

const MONITOR_W = 336
const MONITOR_H = 138

const LAYOUT_BUTTONS: ReadonlyArray<{ value: DmxBarLayout; label: string; title: string }> = [
  { value: 'strip-160', label: '1×160', title: 'Continuous 160-pixel chase across all 4 bars' },
  { value: 'grid-4x40', label: '4×40', title: '2D matrix mode across 4 rows × 40 columns' },
  { value: 'zones-4', label: '4-Zone', title: '4 uniform wash zones (one band per bar)' },
]

function makeEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  ...children: Array<Node | string>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  node.append(...children)
  return node
}

function laserColorPreview(colorByte: number): string {
  if (colorByte < 24) return '#ff3b30'
  if (colorByte < 56) return '#34d399'
  if (colorByte < 88) return '#38bdf8'
  if (colorByte < 120) return '#facc15'
  return '#f472b6'
}

/**
 * Renders the live 168-zone DMX monitor onto a 2D canvas:
 * - Top: 4 × 40-pixel RGB LED Light Bars (160 pixel zones)
 * - Bottom-left: 8 Compact RGB LED PARs (8 zones)
 * - Bottom-right: Universe 2 Laser armed / pattern / color safety badge
 */
export function drawDmxMonitor(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  patch: DmxPatch,
  universes: ReadonlyMap<number, Uint8Array>,
  state: DmxMonitorState,
): void {
  ctx.fillStyle = '#080407'
  ctx.fillRect(0, 0, width, height)

  if (isDmxPatchEmpty(patch)) {
    ctx.fillStyle = '#8d7567'
    ctx.font = '11px ui-monospace, Menlo, monospace'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('Empty DMX universe', width / 2, height / 2 - 9)
    ctx.fillStyle = '#6b5649'
    ctx.font = '9px ui-monospace, Menlo, monospace'
    ctx.fillText('Add content/dmx.pal or load a sample patch', width / 2, height / 2 + 10)
    if (state.dmxBlackout) {
      ctx.fillStyle = 'rgba(18, 4, 6, 0.72)'
      ctx.fillRect(0, 0, width, height)
      ctx.fillStyle = '#ff8a80'
      ctx.font = 'bold 12px ui-monospace, Menlo, monospace'
      ctx.fillText('DMX BLACKOUT ACTIVE', width / 2, height / 2)
    }
    return
  }

  const padX = 8
  const labelW = 20
  const barsTop = 8
  const barH = 14
  const barGap = 5
  const barAreaW = width - padX * 2 - labelW

  // --- 4 x 40-pixel RGB Light Bars (160 zones) ---
  const bars = patch.pixelBars.slice(0, 4)
  ctx.font = '9px ui-monospace, Menlo, monospace'
  ctx.textBaseline = 'middle'

  for (let b = 0; b < bars.length; b++) {
    const bar = bars[b]!
    const y = barsTop + b * (barH + barGap)
    const buf = universes.get(bar.universe)
    const base = bar.address - 1
    let masterScale = 1
    let pxBase = base
    if (bar.master === 'first') {
      masterScale = (buf?.[base] ?? 0) / 255
      pxBase = base + 1
    } else if (bar.master === 'last') {
      masterScale = (buf?.[base + bar.pixels * 3] ?? 0) / 255
    }

    ctx.fillStyle = '#8d7567'
    ctx.textAlign = 'left'
    ctx.fillText(`B${b + 1}`, padX, y + barH / 2)

    ctx.fillStyle = '#140b10'
    ctx.fillRect(padX + labelW - 1, y - 1, barAreaW + 2, barH + 2)

    const cellW = barAreaW / Math.max(1, bar.pixels)
    for (let px = 0; px < bar.pixels; px++) {
      const ch = pxBase + px * 3
      const r = Math.round((buf?.[ch] ?? 0) * masterScale)
      const g = Math.round((buf?.[ch + 1] ?? 0) * masterScale)
      const bl = Math.round((buf?.[ch + 2] ?? 0) * masterScale)
      const x = padX + labelW + px * cellW
      ctx.fillStyle = r + g + bl === 0 ? '#180f14' : `rgb(${r}, ${g}, ${bl})`
      ctx.fillRect(x + 0.5, y + 1, Math.max(1.5, cellW - 1), barH - 2)
    }
  }

  // --- Bottom-left: 8 RGB LED PARs (8 zones) ---
  const bottomY = barsTop + 4 * (barH + barGap) + 8
  const parRadius = 9
  const parStep = 24
  const pars = patch.rgbPars.slice(0, 8)

  for (let p = 0; p < pars.length; p++) {
    const par = pars[p]!
    const buf = universes.get(par.universe)
    const base = par.address - 1
    const r = buf?.[base] ?? 0
    const g = buf?.[base + 1] ?? 0
    const b = buf?.[base + 2] ?? 0
    const cx = padX + 12 + p * parStep
    const cy = bottomY + 14

    if (r + g + b > 24) {
      ctx.fillStyle = `rgba(${r}, ${g}, ${b}, 0.25)`
      ctx.beginPath()
      ctx.arc(cx, cy, parRadius + 3, 0, Math.PI * 2)
      ctx.fill()
    }

    ctx.fillStyle = r + g + b === 0 ? '#1a1015' : `rgb(${r}, ${g}, ${b})`
    ctx.beginPath()
    ctx.arc(cx, cy, parRadius, 0, Math.PI * 2)
    ctx.fill()

    ctx.strokeStyle = '#533b2e'
    ctx.lineWidth = 1
    ctx.stroke()

    ctx.fillStyle = '#8d7567'
    ctx.textAlign = 'center'
    ctx.fillText(`P${p + 1}`, cx, cy + parRadius + 10)
  }

  // --- Bottom-right: Laser Safety & Pattern/Color Badge ---
  const badgeX = padX + 8 * parStep + 14
  const badgeY = bottomY + 2
  const badgeW = width - badgeX - padX
  const badgeH = 38
  const laser = inspectLasers(patch, universes)[0]
  const live = Boolean(laser?.active && state.laserArmed && !state.dmxBlackout)

  ctx.fillStyle = live ? '#3a0d16' : state.laserArmed ? '#2c190a' : '#120d10'
  ctx.fillRect(badgeX, badgeY, badgeW, badgeH)
  ctx.strokeStyle = live ? '#f43f5e' : state.laserArmed ? '#d97706' : '#3a2a23'
  ctx.lineWidth = 1
  ctx.strokeRect(badgeX + 0.5, badgeY + 0.5, badgeW - 1, badgeH - 1)

  const dotColor = live ? laserColorPreview(laser?.colorValue ?? 0) : state.laserArmed ? '#f59e0b' : '#475569'
  ctx.fillStyle = dotColor
  ctx.beginPath()
  ctx.arc(badgeX + 10, badgeY + 12, 4, 0, Math.PI * 2)
  ctx.fill()

  ctx.textAlign = 'left'
  ctx.fillStyle = live ? '#fecdd3' : state.laserArmed ? '#fde68a' : '#94a3b8'
  const headline = live ? 'LASER LIVE' : state.laserArmed ? 'LASER GATE' : 'LASER SAFE'
  ctx.fillText(headline, badgeX + 18, badgeY + 12)

  ctx.fillStyle = '#b89f8d'
  const detail = laser ? `P:${laser.patternValue} C:${laser.colorValue} M:${laser.modeValue}` : 'NO LASER'
  ctx.fillText(detail, badgeX + 8, badgeY + 27)

  // --- Blackout banner overlay ---
  if (state.dmxBlackout) {
    ctx.fillStyle = 'rgba(18, 4, 6, 0.72)'
    ctx.fillRect(0, 0, width, height)
    ctx.fillStyle = '#ff8a80'
    ctx.font = 'bold 12px ui-monospace, Menlo, monospace'
    ctx.textAlign = 'center'
    ctx.fillText('DMX BLACKOUT ACTIVE', width / 2, height / 2)
  }
}

/**
 * Creates the compact Studio DMX panel with a real-time 168-zone monitor canvas
 * (4×40-pixel RGB bars + 8 PARs + laser safety badge) and live output controls.
 */
export function createDmxPanel(options: DmxPanelOptions = {}): DmxPanelHandle {
  const controls: DmxPanelControls = {
    enabled: options.initial?.enabled ?? false,
    protocol: options.initial?.protocol ?? 'artnet',
    host: options.initial?.host ?? '127.0.0.1',
    layout: options.initial?.layout ?? EMPTY_DMX_PATCH.layout,
    dimmer: options.initial?.dimmer ?? 1,
    dmxBlackout: options.initial?.dmxBlackout ?? false,
    dmxStrobe: options.initial?.dmxStrobe ?? false,
    // Safety invariant: Laser is ALWAYS disarmed by default unless explicitly armed by operator.
    laserArmed: false,
  }

  let currentPort = controls.protocol === 'sacn' ? SACN_PORT : ARTNET_PORT
  let watchdogTripped = false
  let lastPatch: DmxPatch = EMPTY_DMX_PATCH
  let lastUniverses: ReadonlyMap<number, Uint8Array> = new Map()

  const pill = makeEl('span', 'dmx-pill', 'OFF')
  const head = makeEl('div', 'dmx-head', makeEl('h2', '', 'DMX Lighting'), pill)

  const canvas = makeEl('canvas', 'dmx-monitor')
  canvas.width = MONITOR_W
  canvas.height = MONITOR_H
  const ctx = canvas.getContext('2d')
  const monitorWrap = makeEl('div', 'dmx-monitor-wrap', canvas)

  // Output toggle + Red DMX Blackout button
  const toggleBtn = makeEl('button', 'choice', 'DMX: Off')
  toggleBtn.type = 'button'
  toggleBtn.title = 'Enable or disable Art-Net / sACN UDP output to QLC+'

  const blackoutBtn = makeEl('button', 'choice dmx-blackout', 'DMX Blackout')
  blackoutBtn.type = 'button'
  blackoutBtn.title = 'Immediately zero all LEDs and blank laser output'
  blackoutBtn.dataset.midiKind = 'action'
  blackoutBtn.dataset.midiTarget = 'dmx-blackout'

  // Protocol selector + Host input
  const protocolSelect = makeEl('select')
  protocolSelect.title = 'UDP lighting protocol'
  const optArtnet = makeEl('option', '', 'Art-Net (6454)')
  optArtnet.value = 'artnet'
  const optSacn = makeEl('option', '', 'sACN E1.31 (5568)')
  optSacn.value = 'sacn'
  protocolSelect.append(optArtnet, optSacn)
  protocolSelect.value = controls.protocol

  const hostInput = makeEl('input', 'dmx-host')
  hostInput.type = 'text'
  hostInput.value = controls.host
  hostInput.placeholder = '127.0.0.1'
  hostInput.title = 'Loopback or private LAN IPv4 address (e.g. 127.0.0.1 or 192.168.x.x)'
  hostInput.setAttribute('aria-label', 'DMX host IPv4 address')

  // Bar layout selector (1x160 / 4x40 / 4-Zone)
  const layoutButtons = new Map<DmxBarLayout, HTMLButtonElement>()
  const layoutRow = makeEl('div', 'dmx-row')
  for (const item of LAYOUT_BUTTONS) {
    const btn = makeEl('button', 'choice', item.label)
    btn.type = 'button'
    btn.title = item.title
    btn.addEventListener('click', () => {
      controls.layout = item.value
      paintState()
      options.onControlsChange?.({ ...controls })
    })
    layoutButtons.set(item.value, btn)
    layoutRow.append(btn)
  }

  // Master Dimmer slider
  const dimmerInput = makeEl('input')
  dimmerInput.type = 'range'
  dimmerInput.min = '0'
  dimmerInput.max = '1'
  dimmerInput.step = '0.01'
  dimmerInput.value = String(controls.dimmer)
  const dimmerValue = makeEl('span', 'slider-value', `${Math.round(controls.dimmer * 100)}%`)
  const dimmerRow = makeEl('label', 'slider', makeEl('span', 'slider-label', 'Dimmer'), dimmerInput, dimmerValue)
  dimmerRow.title = 'Master DMX LED dimmer (0% also blanks laser)'
  dimmerRow.dataset.midiKind = 'action'
  dimmerRow.dataset.midiTarget = 'dmx-dimmer'
  dimmerRow.dataset.midiMin = '0'
  dimmerRow.dataset.midiMax = '1'

  // DMX Strobe toggle + Arm Laser safety button (OFF by default)
  const dmxStrobeBtn = makeEl('button', 'choice', 'DMX Strobe')
  dmxStrobeBtn.type = 'button'
  dmxStrobeBtn.title = 'Toggle strobe on DMX LED bars and PARs independently of visuals'
  dmxStrobeBtn.dataset.midiKind = 'action'
  dmxStrobeBtn.dataset.midiTarget = 'dmx-strobe'

  const laserBtn = makeEl('button', 'choice dmx-laser-btn', 'Arm Laser: Off')
  laserBtn.type = 'button'
  laserBtn.title = 'Arm Universe 2 laser output (off by default; still gated by energy & blackout)'
  laserBtn.dataset.midiKind = 'action'
  laserBtn.dataset.midiTarget = 'laser-arm'

  const samplePatchBtn = makeEl('button', 'choice', 'Load Sample Patch')
  samplePatchBtn.type = 'button'
  samplePatchBtn.title = 'Write an opt-in starter DMX fixture patch into content/dmx.pal'
  samplePatchBtn.addEventListener('click', () => {
    options.onLoadSamplePatch?.()
  })

  const statusLine = makeEl('div', 'dmx-status')

  function repaintCanvas(): void {
    if (!ctx) return
    drawDmxMonitor(ctx, MONITOR_W, MONITOR_H, lastPatch, lastUniverses, {
      laserArmed: controls.laserArmed,
      dmxBlackout: controls.dmxBlackout,
    })
  }

  function paintState(): void {
    toggleBtn.textContent = controls.enabled ? 'DMX: On' : 'DMX: Off'
    toggleBtn.classList.toggle('on', controls.enabled)

    blackoutBtn.classList.toggle('on', controls.dmxBlackout)
    blackoutBtn.textContent = controls.dmxBlackout ? 'DMX Blackout: ON' : 'DMX Blackout'

    protocolSelect.value = controls.protocol
    if (document.activeElement !== hostInput) {
      hostInput.value = controls.host
    }

    for (const [value, btn] of layoutButtons) {
      btn.classList.toggle('on', controls.layout === value)
    }

    dimmerInput.value = String(controls.dimmer)
    dimmerValue.textContent = `${Math.round(controls.dimmer * 100)}%`

    dmxStrobeBtn.classList.toggle('on', controls.dmxStrobe)
    dmxStrobeBtn.textContent = controls.dmxStrobe ? 'DMX Strobe: ON' : 'DMX Strobe'

    laserBtn.classList.toggle('armed', controls.laserArmed)
    laserBtn.textContent = controls.laserArmed ? 'Laser: ARMED' : 'Arm Laser: Off'

    pill.classList.remove('live', 'danger')
    if (controls.dmxBlackout) {
      pill.textContent = 'BLACKOUT'
      pill.classList.add('danger')
    } else if (watchdogTripped) {
      pill.textContent = 'WATCHDOG'
      pill.classList.add('danger')
    } else if (controls.enabled) {
      pill.textContent = `LIVE · ${lastPatch.fps}Hz`
      pill.classList.add('live')
    } else {
      pill.textContent = 'OFF'
    }

    if (!statusLine.classList.contains('error')) {
      const protoLabel = controls.protocol === 'sacn' ? 'sACN' : 'Art-Net'
      statusLine.textContent = `${protoLabel} ${controls.host}:${currentPort} · ${describeDmxPatch(lastPatch)}`
    }

    samplePatchBtn.classList.toggle('hidden', !options.onLoadSamplePatch || !isDmxPatchEmpty(lastPatch))

    repaintCanvas()
  }

  toggleBtn.addEventListener('click', () => {
    controls.enabled = !controls.enabled
    watchdogTripped = false
    paintState()
    options.onConfigChange?.({ enabled: controls.enabled })
    options.onControlsChange?.({ ...controls })
  })

  blackoutBtn.addEventListener('click', () => {
    controls.dmxBlackout = !controls.dmxBlackout
    paintState()
    options.onBlackout?.(controls.dmxBlackout)
    options.onControlsChange?.({ ...controls })
  })

  protocolSelect.addEventListener('change', () => {
    const next: DmxRemoteProtocol = protocolSelect.value === 'sacn' ? 'sacn' : 'artnet'
    controls.protocol = next
    currentPort = next === 'sacn' ? SACN_PORT : ARTNET_PORT
    paintState()
    options.onConfigChange?.({ protocol: next })
    options.onControlsChange?.({ ...controls })
  })

  const commitHost = (): void => {
    const next = hostInput.value.trim()
    if (!next || next === controls.host) return
    controls.host = next
    paintState()
    options.onConfigChange?.({ host: next })
    options.onControlsChange?.({ ...controls })
  }
  hostInput.addEventListener('change', commitHost)
  hostInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      commitHost()
    }
  })

  dimmerInput.addEventListener('input', () => {
    controls.dimmer = Math.max(0, Math.min(1, Number(dimmerInput.value) || 0))
    paintState()
    options.onControlsChange?.({ ...controls })
  })

  dmxStrobeBtn.addEventListener('click', () => {
    controls.dmxStrobe = !controls.dmxStrobe
    paintState()
    options.onControlsChange?.({ ...controls })
  })

  laserBtn.addEventListener('click', () => {
    controls.laserArmed = !controls.laserArmed
    paintState()
    options.onControlsChange?.({ ...controls })
  })

  const node = makeEl(
    'section',
    'dmx-panel panel',
    head,
    monitorWrap,
    makeEl('div', 'dmx-row', toggleBtn, blackoutBtn),
    makeEl('div', 'dmx-row', protocolSelect, hostInput),
    layoutRow,
    dimmerRow,
    makeEl('div', 'dmx-row', dmxStrobeBtn, laserBtn),
    ...(options.onLoadSamplePatch ? [makeEl('div', 'dmx-row', samplePatchBtn)] : []),
    statusLine,
  )

  paintState()

  return {
    node,
    canvas,
    getControls: () => ({ ...controls }),
    setControls(partial) {
      if (partial.layout !== undefined) controls.layout = partial.layout
      if (partial.dimmer !== undefined && Number.isFinite(partial.dimmer)) {
        controls.dimmer = Math.max(0, Math.min(1, partial.dimmer))
      }
      if (partial.dmxBlackout !== undefined) controls.dmxBlackout = partial.dmxBlackout
      if (partial.dmxStrobe !== undefined) controls.dmxStrobe = partial.dmxStrobe
      if (partial.laserArmed !== undefined) controls.laserArmed = partial.laserArmed
      paintState()
    },
    updateMonitor(patch, universes) {
      const summaryChanged =
        patch.fps !== lastPatch.fps ||
        patch.pixelBars.length !== lastPatch.pixelBars.length ||
        patch.rgbPars.length !== lastPatch.rgbPars.length ||
        patch.lasers.length !== lastPatch.lasers.length ||
        patch.triggers.length !== lastPatch.triggers.length
      lastPatch = patch
      lastUniverses = universes
      if (summaryChanged) paintState()
      else repaintCanvas()
    },
    setStatusText(text, isError = false) {
      statusLine.textContent = text
      statusLine.classList.toggle('error', isError)
    },
    syncFromRemote(status) {
      controls.enabled = status.enabled
      controls.protocol = status.protocol
      controls.host = status.host
      currentPort = status.port
      watchdogTripped = Boolean(status.watchdogTripped)
      if (status.blackoutActive !== undefined && !controls.enabled) {
        controls.dmxBlackout = false
      }
      statusLine.classList.remove('error')
      paintState()
    },
    destroy() {
      node.remove()
    },
  }
}
