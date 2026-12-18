import { groupsOf, layersOf, sourceOf, wordGroups } from '@xpscapes/scape-core/scape/forms'
import { showNumber } from '@xpscapes/scape-core/lisp/parse'
import type { LiveEnv } from '../../studio/live/env.ts'
import { button, el } from '../../studio/control/ui.ts'
import {
  PickupTracker,
  defaultNoteModeForAction,
  dispatchMidiPacket,
  formatMidiMap,
  isContinuousAction,
  isNestedTarget,
  parseMidiMap,
  parseNestedTarget,
  removeBinding,
  upsertBinding,
  type CcBinding,
  type MidiBinding,
  type MidiDispatchHost,
  type MidiMap,
  type MidiPacket,
  type NoteBinding,
  type NoteMode,
} from '../_domain/map.ts'
import { MidiService, type MidiSnapshot } from '../_services/midi.ts'

export type MidiStudioHost = {
  env: LiveEnv
  root: HTMLElement
  openEntry: (name: string) => void
  readContinuousAction: (action: string) => number | undefined
  writeContinuousAction: (action: string, value: number) => void
  readActionState: (action: string) => boolean
  runAction: (action: string, active: boolean, mode: NoteMode) => void
}

export type MidiPanelController = {
  node: HTMLElement
  toggleLearn: () => void
  cancelLearn: () => void
  isLearning: () => boolean
  refresh: () => void
  syncLeds: () => void
  dispose: () => void
}

type ArmedTarget = {
  kind: string
  target: string
  min: number
  max: number
  element: HTMLElement
}

function findNestedField(env: LiveEnv, target: string) {
  const parsed = parseNestedTarget(target)
  if (!parsed) return null
  const text = env.text(parsed.entry)
  if (text === undefined) return null
  try {
    const source = sourceOf(text)
    const { entry, block, key } = parsed
    for (const g of wordGroups(entry, source.form, env.form)) {
      if (`${g.path}@${g.word}` !== block) continue
      const field = g.fields.find((f) => f.key === key)
      if (field) return { entry, source, field }
    }
    const groups = groupsOf(entry, source.form)
    for (const g of groups.length ? groups : layersOf(source.form)) {
      if (g.path !== block) continue
      const field = [...g.fields, ...(g.harmonics ?? [])].find((f) => f.key === key)
      if (field) return { entry, source, field }
    }
  } catch {
    return null
  }
  return null
}

function readNestedValue(env: LiveEnv, target: string): number | undefined {
  const found = findNestedField(env, target)
  if (!found) return undefined
  return typeof found.field.value === 'number' ? found.field.value : found.field.fallback
}

function writeNestedValue(env: LiveEnv, target: string, value: number): void {
  const found = findNestedField(env, target)
  if (!found) return
  const rounded = Math.round(value * 1000) / 1000
  const next = found.source.change(found.field.path, rounded, found.field.insert)
  env.setFast(found.entry, next)
}

function describeBinding(binding: MidiBinding): { source: string; target: string; detail: string } {
  const ch = binding.channel === 0 ? 'All' : `Ch ${binding.channel}`
  if (binding.kind === 'cc') {
    const opts = [`${showNumber(binding.min)}..${showNumber(binding.max)}`]
    if (binding.curve !== 'linear') opts.push(binding.curve)
    if (binding.invert) opts.push('inv')
    if (binding.pickup) opts.push('pickup')
    return {
      source: `${ch} CC ${binding.number}`,
      target: binding.target,
      detail: opts.join(' · '),
    }
  }
  const target = binding.scene ?? (binding.palette ? `palette/${binding.palette}` : (binding.action ?? ''))
  return {
    source: `${ch} Note ${binding.number}`,
    target,
    detail: binding.action ? binding.mode : 'trigger',
  }
}

function formatPacket(packet: MidiPacket, device: string): string {
  const head =
    packet.kind === 'cc'
      ? `Ch ${packet.channel} CC ${packet.number} = ${packet.value}`
      : `Ch ${packet.channel} Note ${packet.number} ${packet.kind === 'noteon' ? `ON (${packet.velocity})` : 'OFF'}`
  return device ? `${head} · ${device}` : head
}

/**
 * Web MIDI panel, live packet dispatcher, optional LED pad feedback, and interactive MIDI Learn controller.
 * Persists bindings cleanly into `content/midi.pal` via `env.set('midi', ...)`.
 */
export function createMidiPanel(studio: MidiStudioHost): MidiPanelController {
  const { env, root } = studio
  const service = new MidiService()
  const pickup = new PickupTracker()

  let map: MidiMap = { bindings: [] }
  let parsedText: string | undefined
  let parseError = ''
  let learnMode = false
  let armed: ArmedTarget | null = null
  let ledFeedback = true

  const statusPill = el('span', 'midi-status')
  const activityLine = el('span', 'midi-activity', 'No MIDI activity yet')
  const learnBanner = el('div', 'midi-learn-banner hidden')
  const errorLine = el('div', 'midi-error hidden')
  const listBox = el('div', 'midi-bindings')

  const connectBtn = button('Connect MIDI', 'live-btn', 'Request Web MIDI access for hardware controllers', () => {
    void service.connect()
  })
  const learnBtn = button(
    'MIDI Learn (M)',
    'live-btn',
    'Click any slider, scene, palette, or FX control, then move a knob/pad (key M)',
    () => {
      toggleLearn()
    },
  )
  const ledBtn = button(
    'LEDs: On',
    'live-btn on',
    'Send active scene / palette / FX LED feedback to MIDI outputs',
    () => {
      ledFeedback = !ledFeedback
      ledBtn.textContent = ledFeedback ? 'LEDs: On' : 'LEDs: Off'
      ledBtn.classList.toggle('on', ledFeedback)
      if (ledFeedback) {
        service.clearLedCache()
        syncLeds()
      }
    },
  )
  const editBtn = button('Edit midi.pal', 'live-btn', 'Open content/midi.pal in the code editor', () => {
    if (env.text('midi') === undefined) env.set('midi', '(midi)')
    studio.openEntry('midi')
  })
  editBtn.classList.toggle('hidden', env.viewer)

  const node = el(
    'section',
    'panel midi-panel',
    el('h2', '', 'MIDI'),
    el('div', 'live-row', statusPill, connectBtn, learnBtn, ledBtn, editBtn),
    el('div', 'midi-meta', activityLine),
    learnBanner,
    errorLine,
    listBox,
  )

  function clearArmed(): void {
    if (armed) {
      armed.element.classList.remove('midi-armed')
      armed = null
    }
    paintLearnBanner()
  }

  function paintLearnBanner(): void {
    if (!learnMode) {
      learnBanner.classList.add('hidden')
      learnBanner.textContent = ''
      return
    }
    learnBanner.classList.remove('hidden')
    learnBanner.textContent = armed
      ? `Armed: ${armed.target} — move a MIDI knob or press a pad to bind (Esc to cancel)`
      : 'MIDI Learn active: click any highlighted slider, scene, palette, or FX button to arm it.'
  }

  function setLearnMode(on: boolean): void {
    if (learnMode === on) return
    learnMode = on
    root.classList.toggle('midi-learning', learnMode)
    learnBtn.classList.toggle('on', learnMode)
    if (learnMode && service.getSnapshot().status === 'disconnected') {
      void service.connect()
    }
    if (!learnMode) clearArmed()
    else paintLearnBanner()
  }

  function toggleLearn(): void {
    setLearnMode(!learnMode)
  }

  function cancelLearn(): void {
    if (armed) clearArmed()
    else setLearnMode(false)
  }

  // Intercept clicks on any tagged control while MIDI Learn mode is active.
  const onCaptureClick = (event: MouseEvent): void => {
    if (!learnMode) return
    const origin = event.target
    if (!(origin instanceof HTMLElement)) return
    // Allow clicking inside the MIDI panel itself (e.g. toggling Learn off, deleting a row).
    if (node.contains(origin)) return
    const tagged = origin.closest<HTMLElement>('[data-midi-target]')
    if (!tagged) return
    event.preventDefault()
    event.stopPropagation()
    clearArmed()
    const target = tagged.dataset.midiTarget ?? ''
    if (!target) return
    const kind = tagged.dataset.midiKind ?? 'cc'
    const min = Number(tagged.dataset.midiMin ?? '0')
    const max = Number(tagged.dataset.midiMax ?? '1')
    tagged.classList.add('midi-armed')
    armed = {
      kind,
      target,
      min: Number.isFinite(min) ? min : 0,
      max: Number.isFinite(max) ? max : 1,
      element: tagged,
    }
    paintLearnBanner()
  }
  root.addEventListener('click', onCaptureClick, true)

  function saveMap(next: MidiMap): void {
    map = next
    const text = formatMidiMap(next)
    parsedText = text
    parseError = ''
    env.set('midi', text)
    renderBindings()
    syncLeds()
  }

  function loadMapFromEnv(): void {
    const raw = env.text('midi')
    if (raw === parsedText) return
    parsedText = raw
    if (raw === undefined || raw.trim() === '') {
      map = { bindings: [] }
      parseError = ''
      renderBindings()
      return
    }
    try {
      map = parseMidiMap(raw)
      parseError = ''
      env.clear('midi')
    } catch (err) {
      parseError = err instanceof Error ? err.message : String(err)
      env.fault('midi', parseError)
    }
    renderBindings()
  }

  function renderBindings(): void {
    errorLine.textContent = parseError
    errorLine.classList.toggle('hidden', parseError === '')
    if (map.bindings.length === 0) {
      listBox.replaceChildren(
        el('div', 'midi-empty', 'No MIDI bindings yet. Press M or click MIDI Learn to map controls.'),
      )
      return
    }
    listBox.replaceChildren(
      ...map.bindings.map((binding, index) => {
        const info = describeBinding(binding)
        const actions: HTMLElement[] = []
        if (binding.kind === 'cc') {
          const pickupBtn = button(
            binding.pickup ? 'Pickup: On' : 'Pickup',
            binding.pickup ? 'midi-row-btn on' : 'midi-row-btn',
            'Toggle soft-pickup takeover for this knob/fader',
            () => {
              const nextBindings = map.bindings.map((item, i) =>
                i === index && item.kind === 'cc' ? { ...item, pickup: !item.pickup } : item,
              )
              pickup.reset()
              saveMap({ bindings: nextBindings })
            },
          )
          actions.push(pickupBtn)
        }
        const delBtn = button('✕', 'midi-row-btn', 'Remove this MIDI binding', () => {
          saveMap(removeBinding(map, index))
        })
        actions.push(delBtn)
        return el(
          'div',
          'midi-row',
          el('span', 'midi-col-src', info.source),
          el('span', 'midi-col-dst', info.target),
          el('span', 'midi-col-opt', info.detail),
          el('span', 'midi-col-act', ...actions),
        )
      }),
    )
  }

  const dispatchHost: MidiDispatchHost = {
    readCcValue(binding: CcBinding): number | undefined {
      if (isContinuousAction(binding.target)) return studio.readContinuousAction(binding.target)
      if (binding.nested || isNestedTarget(binding.target)) return readNestedValue(env, binding.target)
      const form = env.form(binding.target)
      return typeof form === 'number' ? form : undefined
    },
    writeCcValue(binding: CcBinding, value: number): void {
      if (isContinuousAction(binding.target)) {
        studio.writeContinuousAction(binding.target, value)
        return
      }
      if (binding.nested || isNestedTarget(binding.target)) {
        writeNestedValue(env, binding.target, value)
        return
      }
      env.setFast(binding.target, showNumber(value))
    },
    selectScene(scene: string): void {
      env.setFast('scene', scene)
    },
    selectPalette(palette: string): void {
      env.setFast('look/palette', palette)
    },
    readActionState(action: string): boolean {
      return studio.readActionState(action)
    },
    runAction(action: string, active: boolean, mode: NoteMode): void {
      studio.runAction(action, active, mode)
    },
  }

  function learnFromPacket(packet: MidiPacket, deviceName: string): boolean {
    if (!learnMode || !armed) return false
    const wantsContinuous = armed.kind === 'cc' || (armed.kind === 'action' && isContinuousAction(armed.target))

    if (wantsContinuous) {
      if (packet.kind !== 'cc') return true
      const binding: CcBinding = {
        kind: 'cc',
        channel: packet.channel,
        number: packet.number,
        target: armed.target,
        nested: isNestedTarget(armed.target),
        min: armed.min,
        max: armed.max,
        curve: 'linear',
        invert: false,
        pickup: false,
        ...(deviceName ? { device: deviceName } : {}),
      }
      saveMap(upsertBinding(map, binding))
      activityLine.textContent = `Mapped Ch ${packet.channel} CC ${packet.number} → ${armed.target}`
      clearArmed()
      return true
    }

    // Discrete control (scene, palette, or discrete action): bind on Note On.
    if (packet.kind !== 'noteon') return true
    let binding: NoteBinding
    if (armed.kind === 'scene') {
      binding = {
        kind: 'note',
        channel: packet.channel,
        number: packet.number,
        scene: armed.target,
        mode: 'trigger',
        ...(deviceName ? { device: deviceName } : {}),
      }
    } else if (armed.kind === 'palette') {
      binding = {
        kind: 'note',
        channel: packet.channel,
        number: packet.number,
        palette: armed.target.replace(/^palette\//, ''),
        mode: 'trigger',
        ...(deviceName ? { device: deviceName } : {}),
      }
    } else {
      binding = {
        kind: 'note',
        channel: packet.channel,
        number: packet.number,
        action: armed.target,
        mode: defaultNoteModeForAction(armed.target),
        ...(deviceName ? { device: deviceName } : {}),
      }
    }
    saveMap(upsertBinding(map, binding))
    activityLine.textContent = `Mapped Ch ${packet.channel} Note ${packet.number} → ${armed.target}`
    clearArmed()
    return true
  }

  function syncLeds(): void {
    if (!ledFeedback) return
    const activeScene = env.word('scene', '')
    const activePalette = env.word('look/palette', '')
    for (const binding of map.bindings) {
      if (binding.kind !== 'note' || binding.channel === 0) continue
      let lit = false
      if (binding.scene) lit = activeScene === binding.scene
      else if (binding.palette) lit = activePalette === binding.palette
      else if (binding.action) lit = studio.readActionState(binding.action)
      service.sendLedFeedback(binding.channel, binding.number, lit ? 127 : 0, binding.device)
    }
  }

  function renderState(snapshot: MidiSnapshot): void {
    const connectedNames = snapshot.inputs.map((p) => p.name)
    if (snapshot.status === 'unavailable') {
      statusPill.textContent = 'Web MIDI unavailable'
      connectBtn.classList.add('hidden')
    } else if (snapshot.status === 'denied' || snapshot.status === 'error') {
      statusPill.textContent = snapshot.status === 'denied' ? 'MIDI permission denied' : 'MIDI error'
      connectBtn.classList.remove('hidden')
    } else if (snapshot.status === 'ready') {
      statusPill.textContent =
        connectedNames.length > 0 ? `MIDI: ${connectedNames.join(', ')}` : 'MIDI ready (no device plugged in)'
      connectBtn.classList.add('hidden')
    } else {
      statusPill.textContent = 'MIDI: Disconnected'
      connectBtn.classList.remove('hidden')
    }
    statusPill.classList.toggle('on', snapshot.status === 'ready' && connectedNames.length > 0)
    if (snapshot.status === 'ready' && ledFeedback) syncLeds()
  }

  const unsubState = service.onState(renderState)
  const unsubPacket = service.onPacket((packet, deviceName) => {
    activityLine.textContent = formatPacket(packet, deviceName)
    if (learnFromPacket(packet, deviceName)) return
    loadMapFromEnv()
    const fired = dispatchMidiPacket(map, packet, dispatchHost, pickup, deviceName)
    if (fired > 0) syncLeds()
  })

  loadMapFromEnv()
  // Proactively attach Web MIDI on supported browsers so plugged-in USB controllers work immediately.
  if (MidiService.isSupported()) {
    void service.connect()
  }

  return {
    node,
    toggleLearn,
    cancelLearn,
    isLearning: () => learnMode,
    refresh: () => {
      loadMapFromEnv()
      syncLeds()
    },
    syncLeds,
    dispose: () => {
      setLearnMode(false)
      root.removeEventListener('click', onCaptureClick, true)
      unsubPacket()
      unsubState()
      service.dispose()
    },
  }
}
