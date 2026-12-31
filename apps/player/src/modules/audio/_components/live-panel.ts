import type { AudioAnalysis } from '../_domain/analysis.ts'
import type { BpmMode } from '../_domain/bpm.ts'
import { AudioInput, MAX_INPUT_GAIN, MIN_INPUT_GAIN, type AudioInputStatus } from '../input.ts'
import { button, el, slider } from '../../studio/control/ui.ts'

export type LiveAudioPanelCallbacks = {
  onToggleActive: (active: boolean) => void
  onSelectDevice: (deviceId: string) => void
  onGainChange: (gain: number) => void
  onSensitivityChange: (sensitivity: number) => void
  onTap: () => void
  onResync: () => void
  onModeChange: (mode: BpmMode) => void
  onToggleSynthMuted: () => void
  onTogglePausePreview: () => void
}

export type LiveAudioPanel = {
  node: HTMLElement
  updateStatus: (status: AudioInputStatus) => void
  updateMeters: (analysis: AudioAnalysis, bpm: number, confidence: number, mode: BpmMode, nowMs: number) => void
  syncGain: (gain: number) => void
  syncSensitivity: (sensitivity: number) => void
  syncSynthMuted: (muted: boolean) => void
  syncPreviewPaused: (paused: boolean) => void
  syncTempo: (bpm: number, mode: BpmMode, confidence?: number) => void
}

function makeMeter(label: string): { node: HTMLElement; fill: HTMLElement } {
  const fill = el('span', 'live-meter-fill')
  const track = el('span', 'live-meter-track', fill)
  const node = el('div', 'live-meter', el('span', 'live-meter-label', label), track)
  return { node, fill }
}

function setFill(fill: HTMLElement, level: number): void {
  const pct = Math.min(100, Math.max(0, level * 100))
  fill.style.transform = `scaleX(${(pct / 100).toFixed(3)})`
}

/**
 * VJ-Only / Live Audio input strip:
 * device picker, input gain, onset sensitivity, LOW/MID/HIGH/RMS/KICK/CLIP meters,
 * BPM readout + Tap (T) + Downbeat (Shift+T) + Auto-BPM toggle, SYNTH MUTED badge, and Pause Preview toggle.
 */
export function createLiveAudioPanel(audioInput: AudioInput, callbacks: LiveAudioPanelCallbacks): LiveAudioPanel {
  let gainValue = audioInput.getGain()
  let sensValue = audioInput.getSensitivity()
  let lastActive = false
  let kickHoldUntil = 0
  let clipHoldUntil = 0
  let deviceKey = ''

  const toggleBtn = button('Audio Input: Off', 'live-toggle', 'Enable external line or microphone audio input', () => {
    callbacks.onToggleActive(!lastActive)
  })

  const deviceSelect = el('select', 'live-device')
  deviceSelect.title = 'Audio input device (USB mixer / line-in)'
  deviceSelect.setAttribute('aria-label', 'Audio input device')
  deviceSelect.addEventListener('change', () => {
    callbacks.onSelectDevice(deviceSelect.value)
  })

  const synthBadge = button(
    'Internal Synth: On',
    'synth-badge',
    'Turn the built-in synth on or off (turns off automatically when Audio Input is active)',
    () => callbacks.onToggleSynthMuted(),
  )

  const pausePreviewBtn = button(
    'Pause Preview',
    'live-btn',
    'Pause the studio preview canvas to save GPU for external outputs',
    () => callbacks.onTogglePausePreview(),
  )

  const gainSlider = slider({
    label: 'Gain',
    title: 'Live audio input gain (0.25x - 4.0x)',
    min: MIN_INPUT_GAIN,
    max: MAX_INPUT_GAIN,
    step: 0.05,
    get: () => gainValue,
    set: (v) => {
      gainValue = v
      callbacks.onGainChange(v)
    },
    format: (v) => `${v.toFixed(2)}×`,
    midiKind: 'action',
    midiTarget: 'input-gain',
  })

  const sensSlider = slider({
    label: 'Sensitivity',
    title: 'Beat and transient onset sensitivity (kick / clap / hat)',
    min: 0,
    max: 1,
    step: 0.01,
    get: () => sensValue,
    set: (v) => {
      sensValue = v
      callbacks.onSensitivityChange(v)
    },
    midiKind: 'action',
    midiTarget: 'onset-sens',
  })

  const lowMeter = makeMeter('LOW')
  const midMeter = makeMeter('MID')
  const highMeter = makeMeter('HIGH')
  const rmsMeter = makeMeter('RMS')
  const kickLed = el('span', 'live-led', 'KICK')
  const clipLed = el('span', 'live-led clip', 'CLIP')

  const bpmReadout = el('span', 'live-bpm', '120.0 BPM')
  const tapBtn = button('Tap (T)', 'live-btn', 'Tap Tempo (key T)', () => callbacks.onTap())
  tapBtn.dataset.midiKind = 'action'
  tapBtn.dataset.midiTarget = 'tap'

  const resyncBtn = button('Downbeat', 'live-btn', 'Snap bar 1 beat 1 (Shift+T)', () => callbacks.onResync())
  resyncBtn.dataset.midiKind = 'action'
  resyncBtn.dataset.midiTarget = 'resync'

  let currentMode: BpmMode = 'tap'
  const autoBpmBtn = button(
    'Auto-BPM',
    'live-btn',
    'Toggle automatic 8 s low-band autocorrelation BPM detection',
    () => {
      callbacks.onModeChange(currentMode === 'auto' ? 'tap' : 'auto')
    },
  )
  const lockBpmBtn = button('Lock', 'live-btn', 'Lock BPM against drift and PLL', () => {
    callbacks.onModeChange(currentMode === 'lock' ? 'tap' : 'lock')
  })

  const statusLine = el('div', 'live-status hidden')

  const topRow = el('div', 'live-row', toggleBtn, deviceSelect, synthBadge, pausePreviewBtn)
  const knobRow = el('div', 'live-knobs', gainSlider.node, sensSlider.node)
  const meterRow = el(
    'div',
    'live-meters',
    lowMeter.node,
    midMeter.node,
    highMeter.node,
    rmsMeter.node,
    kickLed,
    clipLed,
  )
  const tempoRow = el('div', 'live-row live-tempo', bpmReadout, tapBtn, resyncBtn, autoBpmBtn, lockBpmBtn)

  const node = el(
    'section',
    'panel live-audio',
    el('h2', '', 'Audio Input'),
    topRow,
    knobRow,
    meterRow,
    tempoRow,
    statusLine,
  )

  function syncTempo(bpm: number, mode: BpmMode, confidence = 0): void {
    currentMode = mode
    const conf = mode === 'auto' ? ` · ${Math.round(confidence * 100)}%` : ''
    bpmReadout.textContent = `${bpm.toFixed(1)} BPM${conf}`
    autoBpmBtn.classList.toggle('on', mode === 'auto')
    lockBpmBtn.classList.toggle('on', mode === 'lock')
  }

  function updateStatus(status: AudioInputStatus): void {
    lastActive = status.state === 'active' || status.state === 'starting' || status.state === 'reconnecting'
    toggleBtn.textContent =
      status.state === 'active'
        ? 'Audio Input: On'
        : status.state === 'starting'
          ? 'Audio Input: Starting…'
          : status.state === 'reconnecting'
            ? 'Audio Input: Reconnecting…'
            : 'Audio Input: Off'
    toggleBtn.classList.toggle('on', status.state === 'active')

    const nextKey = status.devices.map((d) => `${d.deviceId}:${d.label}`).join('|')
    if (nextKey !== deviceKey) {
      deviceKey = nextKey
      const defaultOpt = el('option', '', 'Default audio input')
      defaultOpt.value = ''
      deviceSelect.replaceChildren(
        defaultOpt,
        ...status.devices.map((d) => {
          const opt = el('option', '', d.label)
          opt.value = d.deviceId
          return opt
        }),
      )
    }
    if (status.deviceId && [...deviceSelect.options].some((o) => o.value === status.deviceId)) {
      deviceSelect.value = status.deviceId
    }

    const msg =
      status.error || (status.state === 'active' && status.deviceLabel ? `Listening: ${status.deviceLabel}` : '')
    statusLine.textContent = msg
    statusLine.classList.toggle('hidden', msg === '')
    statusLine.classList.toggle('warn', status.state === 'error' || status.state === 'reconnecting')
  }

  function updateMeters(analysis: AudioAnalysis, bpm: number, confidence: number, mode: BpmMode, nowMs: number): void {
    setFill(lowMeter.fill, analysis.low)
    setFill(midMeter.fill, analysis.mid)
    setFill(highMeter.fill, analysis.high)
    setFill(rmsMeter.fill, analysis.rms)
    if (analysis.kickHit) kickHoldUntil = nowMs + 110
    if (analysis.clip) clipHoldUntil = nowMs + 300
    kickLed.classList.toggle('lit', nowMs < kickHoldUntil)
    clipLed.classList.toggle('lit', nowMs < clipHoldUntil)
    syncTempo(bpm, mode, confidence)
  }

  function syncSynthMuted(muted: boolean): void {
    synthBadge.textContent = muted ? 'Internal Synth: Off' : 'Internal Synth: On'
    synthBadge.classList.toggle('muted', muted)
  }

  function syncPreviewPaused(paused: boolean): void {
    pausePreviewBtn.textContent = paused ? 'Resume Preview' : 'Pause Preview'
    pausePreviewBtn.classList.toggle('on', paused)
  }

  return {
    node,
    updateStatus,
    updateMeters,
    syncGain: (gain: number) => {
      gainValue = gain
      gainSlider.refresh()
    },
    syncSensitivity: (sensitivity: number) => {
      sensValue = sensitivity
      sensSlider.refresh()
    },
    syncSynthMuted,
    syncPreviewPaused,
    syncTempo,
  }
}
