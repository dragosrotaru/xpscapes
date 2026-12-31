import './style.css'
import './board.css'
import { wordEntry, starterWord } from './word.ts'
import { board } from './board.ts'
import { expressionView, literalRow } from './editor.ts'
import { surfaceOf } from './surface.ts'
import { readPatch } from '../live/synth.ts'
import { Engine, RISE_SECONDS, type Tick } from '../../audio/engine.ts'
import { AudioInput } from '../../audio/input.ts'
import { BeatClock } from '../../audio/_domain/bpm.ts'
import {
  STEPS_PER_BAR,
  clampStep,
  formatBarBeat,
  initialTransportState,
  scrubberRange,
  stepSignals,
  totalStepsForBars,
  transportPause,
  transportPlay,
  transportSeek,
  transportStop,
  transportTick,
  type TransportState,
} from '../../audio/_domain/transport.ts'
import { createLiveAudioPanel } from '../../audio/_components/live-panel.ts'
import { SampleBank } from '../../audio/samples.ts'
import { createDmxPanel, DmxSender, EMPTY_DMX_PATCH, type DmxPanelHandle } from '../../dmx/index.ts'
import { createMidiPanel } from '../../midi/_components/panel.ts'
import { createOutputManager } from '../../output/_components/output-manager.ts'
import { buildHelloHandshakeMessages, discoverScapeOutputs } from '../../output/_domain/outputs.ts'
import { mountRigPatchbay, RigRuntime, type RigLevelsInput } from '../../rig/index.ts'
import {
  CHRISTIAAN_NYE_PATCH,
  formatDmxPatch,
  getLaserSafetyChannels,
  parseDmxPatch,
  type DmxPatch,
} from '@xpscapes/plugins/dmx'
import { REST } from '@xpscapes/scape-core/lisp/eval'
import { isList, showNumber } from '@xpscapes/scape-core/lisp/parse'
import { LiveEnv } from '../live/env.ts'
import type { ContentSource } from '@xpscapes/scape-core/scape/source'
import { BAND, hitAt, inPart, noteOf, numberOf, readInstrument, TRACK_OF } from '../live/band.ts'
import { PLAYERS, playerNumber, playerStarts, playerSteps, readPlayer, voiceOf, withSteps } from '../live/players.ts'
import { followJourney, readSong, songNumbers } from '../live/song.ts'
import { barOf, fileOf, isDrum, patternName, readSound, rowText, slotOf, stepOf } from '../live/sound.ts'
import { openBus, wallNow, type Message } from '../../../lib/bus.ts'
import {
  KEYS,
  ROLL_ROWS,
  SCALES,
  SLOT_NAMES,
  STEPS,
  TRACK_LABELS,
  TRACKS,
  type Drum,
  type Roll,
  type Track,
} from '@xpscapes/scape-core/scape/state'
import { VisualDriver } from '../../visual/driver.ts'
import { runPicture } from '../../visual/picture.ts'
import { rollDrum, rollNotes } from './dice.ts'
import { createDirectorDialog } from './director-dialog.ts'
import { createExportDialog } from './export-dialog.ts'
import { canFullScreen, isFullScreen, toggleFullScreen } from './fullscreen.ts'
import { button, el } from './ui.ts'
import { createWorkspaceLayout, type WorkspaceLayoutController } from './workspace-layout.ts'

/**
 * The control window: it makes the sound, and it is one editor of the Scape.
 * The Scape is the folder `content/` ([[../live/env.ts]]). Each control here reads one entry and writes one entry,
 * so a control, the code box and a file on disk always agree.
 */

const CODE_APPLIES_AFTER_MS = 250
/** A control that a form computes shows its value this often. */
const COMPUTED_SHOWS_EVERY_MS = 150
const POINTER_HIDES_MS = 2000
const ENTRY_NAME = /^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/

const app = document.querySelector<HTMLDivElement>('#app')!

/** The last word of an entry name, for a button: `scene/mosaic` gives `mosaic`. */
function leaf(name: string): string {
  return name.slice(name.lastIndexOf('/') + 1)
}

function dispatchExternalMidiAction(action: string, active: boolean, value?: number): void {
  window.dispatchEvent(new CustomEvent('xpscapes:midi-action', { detail: { action, active, value } }))
}

export async function start(source: ContentSource): Promise<void> {
  const env = await LiveEnv.connect(source)
  const driver = new VisualDriver(env)
  const signals = driver.signals

  let engine: Engine | null = null
  /** The sound files of the Scape, ready to play. It needs the sound engine, so it starts with the first Play. */
  let bank: SampleBank | null = null
  let engineStarting: Promise<Engine> | null = null
  let transportState: TransportState = initialTransportState()
  let playGeneration = 0
  let scrubbing = false
  let sound = readSound(env, signals)
  let soundKey = JSON.stringify(sound)
  let queuedSlot: number | null = null
  /** `performance.now()` at the start of the rise, while the Rise button is down. */
  let riseSince: number | null = null
  /** The Rise button came up: the drop plays on the next step. */
  let dropNext = false
  /** The part of the song whose scene the journey showed last. */
  let journeyPart: string | undefined
  const fx = { strobe: false, blackout: false }
  let lastRiseLevel = 0
  let lastLevels: Extract<Message, { type: 'levels' }> | null = null
  let liveAudioActive = false
  let synthMuted = false
  let previewPaused = false
  const actionStates = new Map<string, boolean>()
  const actionValues = new Map<string, number>()
  let dmxPanel: DmxPanelHandle | null = null
  let dmxSender: DmxSender | null = null
  let reloadDmxPatch: (() => void) | null = null
  let workspace: WorkspaceLayoutController | null = null

  const audioInput = new AudioInput(() => engine?.ctx ?? null)
  const beatClock = new BeatClock({ bpm: sound.bpm, mode: 'tap' })

  const faultBox = el('div', 'fault hidden')
  function showFault(text: string): void {
    faultBox.textContent = text
    faultBox.classList.toggle('hidden', text === '')
  }

  const isPlaying = (): boolean => transportState.status === 'playing'
  const isPaused = (): boolean => transportState.status === 'paused'
  const activeBpm = (): number => (liveAudioActive ? beatClock.bpm : sound.bpm)
  const broadcastStep = (): number => (liveAudioActive ? beatClock.step : transportState.step)
  function songTotalBars(): number | undefined {
    const total = readSong(env).reduce((sum, part) => sum + part.bars, 0)
    return total > 0 ? total : undefined
  }

  const outputManager = createOutputManager({
    onIdentify: (id, label) => bus.send({ type: 'identify', out: id, label }),
    onFullscreen: (id) => bus.send({ type: 'fullscreen', out: id }),
    onClose: (id) => bus.send({ type: 'close', out: id }),
    onFault: showFault,
    clearFaultIf: (expected) => {
      if (faultBox.textContent === expected) showFault('')
    },
  })

  const bus = env.viewer
    ? { send: (_message: Message) => {}, close: () => {} }
    : openBus((message) => {
        if (message.type !== 'hello') return
        const isInitial = outputManager.recordHello({
          id: message.out || 'main',
          ...(message.label !== undefined ? { label: message.label } : {}),
          frames: message.frames,
          ...(message.width !== undefined ? { width: message.width } : {}),
          ...(message.height !== undefined ? { height: message.height } : {}),
          ...(message.fullscreen !== undefined ? { fullscreen: message.fullscreen } : {}),
        })
        const handshake = buildHelloHandshakeMessages({
          fx,
          transport: {
            playing: isPlaying() || liveAudioActive,
            paused: isPaused() && !liveAudioActive,
            bpm: activeBpm(),
            step: broadcastStep(),
          },
          isInitial,
          riseLevel: lastRiseLevel,
          ...(lastLevels
            ? {
                levels: {
                  rms: lastLevels.rms,
                  low: lastLevels.low,
                  mid: lastLevels.mid,
                  high: lastLevels.high,
                  ...(lastLevels.bass !== undefined ? { bass: lastLevels.bass } : {}),
                  ...(lastLevels.onset !== undefined ? { onset: lastLevels.onset } : {}),
                  ...(lastLevels.bpm !== undefined ? { bpm: lastLevels.bpm } : {}),
                },
              }
            : {}),
          session: [
            { name: 'scene', value: env.word('scene', '') || null },
            { name: 'look/palette', value: env.word('look/palette', '') || null },
            { name: 'look/change', value: env.word('look/change', '') || null },
          ],
          liveSignals: env.liveSignals(),
        })
        for (const reply of handshake) bus.send(reply)
      })

  env.onFast((name, text, meta) => bus.send({ type: 'entry', name, text, version: meta.version, at: meta.at }))

  // Batch high-rate 60 Hz in-memory signal overrides per microtask and broadcast over BroadcastChannel (<1 ms).
  let pendingSignals: Record<string, number> | null = null
  let signalClearPending = false
  let signalFlushScheduled = false
  env.onSignal((name, value) => {
    if (value === undefined) {
      signalClearPending = true
    } else {
      pendingSignals ??= {}
      pendingSignals[name] = value
    }
    if (signalFlushScheduled) return
    signalFlushScheduled = true
    queueMicrotask(() => {
      signalFlushScheduled = false
      if (signalClearPending) {
        signalClearPending = false
        pendingSignals = null
        bus.send({ type: 'signals', values: env.liveSignals(), replace: true })
        return
      }
      if (!pendingSignals) return
      const batch = pendingSignals
      pendingSignals = null
      bus.send({ type: 'signals', values: batch })
    })
  })

  /** Sends a message to all output windows and to the preview in this window. */
  function emit(message: Message): void {
    if (message.type === 'levels') lastLevels = message
    else if (message.type === 'rise') lastRiseLevel = message.level
    else if (message.type === 'drop' || (message.type === 'transport' && !message.playing)) lastRiseLevel = 0
    bus.send(message)
    driver.handle(message)
  }

  /** Reads the sound settings from the Scape and gives them to the engine when one changed. */
  function applySound(scope: Readonly<Record<string, number>>): void {
    const next = readSound(env, scope)
    const key = JSON.stringify(next)
    if (key === soundKey) return
    const tempoChanged = next.bpm !== sound.bpm
    sound = next
    soundKey = key
    engine?.setSound(sound)
    if (tempoChanged) {
      emit({
        type: 'transport',
        playing: isPlaying() || liveAudioActive,
        paused: isPaused() && !liveAudioActive,
        bpm: activeBpm(),
        step: broadcastStep(),
      })
    }
  }

  const slot = (): number => slotOf(env, signals)
  let surface = surfaceOf(env, slot())
  const controls = board(env, openEntry, signals)

  // ------------------------------------------------------------------ transport

  function onTick(tick: Tick): void {
    if (!engine || !isPlaying()) return
    // The step clock is exact. The numbers of the last frame are a little old, so the clock words come from here.
    const pos = stepSignals(tick.step)
    const index = pos.step
    const scope: Record<string, number> = {
      ...signals,
      ...pos,
    }
    // The part of the song at this exact step.
    const song = readSong(env)
    songNumbers(song, tick.step / STEPS, scope)
    if (index === 0) {
      if (queuedSlot !== null) {
        env.set('slot', String(queuedSlot))
        queuedSlot = null
      }
      const every = Math.round(env.number('look/auto', scope, 0))
      const bar = tick.step / STEPS
      if (every > 0 && bar > 0 && bar % every === 0) nextScene()
    }
    applySound(scope)
    const at = engine.toWall(tick.time)
    emit({ type: 'step', step: tick.step, at })
    if (dropNext) {
      dropNext = false
      engine.endRise(tick.time, true)
      emit({ type: 'drop', at })
      if (env.number('look/auto', scope, 0) > 0) nextScene()
    }
    const rising = riseSince !== null
    if (riseSince !== null) {
      // The roll: 8th notes, then 16th notes, then 32nd notes.
      const progress = Math.min(1, (performance.now() - riseSince) / 1000 / RISE_SECONDS)
      emit({ type: 'rise', level: progress })
      if (progress > 0.35 || index % 2 === 0) {
        engine.roll(tick.time, progress)
        emit({ type: 'hit', track: 'clap', at, note: 0 })
      }
      if (progress > 0.7) engine.roll(tick.time + tick.stepSeconds / 2, progress)
    }
    const current = slotOf(env, scope)
    for (const track of TRACKS) {
      // In a rise the kick and the bass wait for the drop.
      if (rising && (track === 'kick' || track === 'bass')) continue
      if (sound.mutes[track]) continue
      const value = stepOf(env, current, track, index, scope)
      if (value === REST) continue
      // A track with a voice plays that sound file. While the file loads, the track plays its own sound.
      const voice = voiceOf(env, track)
      engine.trigger(track, tick.time, tick.stepSeconds, value, voice ? bank?.get(voice) : undefined)
      emit({ type: 'hit', track, at, note: isDrum(track) ? 0 : value / (ROLL_ROWS - 1) })
    }
    const bar = Math.floor(tick.step / STEPS)
    const here = { signals: scope, lookup: env.form }
    for (const name of env.names(PLAYERS)) {
      const player = readPlayer(env, name)
      if (!player || env.number(`mute/${name}`, scope, 0) > 0.5) continue
      try {
        if (!playerStarts(player, index, bar, here)) continue
        const buffer = bank?.get(player.sound)
        if (!buffer) continue
        const number = (key: string, fallback: number): number => playerNumber(player, key, fallback, here)
        const unit = (key: string, fallback: number): number => Math.min(1, Math.max(0, number(key, fallback)))
        const loop = number('loop', 0)
        // A loop plays at the speed that makes it as long as its bars.
        const fit = loop > 0 ? buffer.duration / (loop * STEPS * tick.stepSeconds) : 1
        engine.playSample(buffer, tick.time, {
          level: unit('level', 0.8) * env.number(`level/${name}`, scope, 1),
          rate: fit * 2 ** (number('pitch', 0) / 12),
          hall: unit('hall', 0.2),
          echo: unit('echo', 0),
          from: unit('from', 0),
          pump: number('pump', 0) > 0.5,
          choke: loop > 0 ? name : undefined,
        })
        emit({ type: 'play', name, at })
        env.clear(name)
      } catch (error) {
        env.fault(name, error)
      }
    }
    // The journey: when a new part of the song starts, the picture goes to the scene of that part.
    const part = song.find((item) => (scope[item.name] ?? 0) > 0.5)?.name
    if (part !== undefined && part !== journeyPart) {
      journeyPart = part
      followJourney(env, part)
    }
    // The band. A row counts from the start of the part of the song, so it can be many bars long.
    const place = song.length > 0 ? Math.round((scope.partbar ?? 0) * STEPS) : tick.step
    for (const name of env.names(BAND)) {
      const instrument = readInstrument(env, name)
      if (!instrument || !inPart(instrument, scope) || env.number(`mute/${name}`, scope, 0) > 0.5) continue
      try {
        const hit = hitAt(instrument, place, here)
        if (!hit) continue
        const number = (key: string, fallback: number): number =>
          Math.min(1, Math.max(0, numberOf(instrument, key, fallback, here)))
        engine.setTrim(name, env.number('level/' + name, scope, 1))
        engine.setStrip(
          name,
          {
            level: number('level', 0.8),
            pan: numberOf(instrument, 'pan', 0, here),
            hall: number('hall', 0),
            echo: number('echo', 0),
            pump: number('pump', 0),
          },
          tick.time,
        )
        const note = noteOf(instrument, hit, sound, tick.stepSeconds, here)
        if (instrument.kind.startsWith('synth/')) {
          const patch = readPatch(env, instrument.kind, here)
          if (!patch) continue
          engine.playSynth(name, tick.time, note, patch, (key) => bank?.get(key))
        } else if (instrument.kind === 'sample') {
          const buffer = bank?.get(instrument.sound ?? '')
          // The file is at the pitch of the first note of the scale, in the octave of middle C.
          const rate = 2 ** ((note.midi - 60 - sound.root) / 12)
          if (buffer)
            engine.playSample(
              buffer,
              tick.time,
              { level: 1, rate, hall: 0, echo: 0, from: number('from', 0), pump: false },
              name,
            )
        } else {
          engine.playVoice(instrument.kind, name, tick.time, note)
        }
        emit({ type: 'play', name, at })
        const track = TRACK_OF[instrument.kind]
        if (track) emit({ type: 'hit', track, at, note: Math.min(1, Math.max(0, hit.degree / 7)) })
        env.clear(name)
      } catch (error) {
        env.fault(name, error)
      }
    }
    // A pattern that is a rule can change from bar to bar, so show the grid again on each bar.
    if (index === 0) {
      paintGrid()
      paintPlayers()
      paintBand()
    }
  }

  async function play(): Promise<void> {
    if (isPlaying()) return
    const requestId = ++playGeneration
    engineStarting ??= Engine.create(sound, onTick)
    try {
      engine = await engineStarting
      bank ??= new SampleBank(engine.ctx, env)
    } catch (error) {
      engineStarting = null
      showFault(`The sound did not start: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    if (requestId !== playGeneration || isPlaying()) return
    showFault('')
    const startStep = transportState.step
    transportState = transportPlay(transportState)
    emit({
      type: 'transport',
      playing: true,
      paused: false,
      bpm: activeBpm(),
      step: startStep,
    })
    engine.setSynthMuted(synthMuted)
    engine.setSound(sound)
    if (engine.currentStep() !== startStep) engine.seek(startStep)
    engine.start()
    paintTransport()
  }

  function pause(): void {
    if (!isPlaying()) return
    playGeneration += 1
    const held = engine ? engine.currentStep() : transportState.step
    engine?.pause()
    transportState = transportPause({ status: 'playing', step: held })
    if (!liveAudioActive) {
      riseSince = null
      dropNext = false
      paintRise()
    }
    emit({
      type: 'transport',
      playing: liveAudioActive,
      paused: !liveAudioActive,
      bpm: activeBpm(),
      step: liveAudioActive ? beatClock.step : held,
    })
    showPlayhead(held % STEPS)
    paintTransport()
    paintBand()
    paintSlots()
  }

  function stop(): void {
    playGeneration += 1
    const wasActive = transportState.status !== 'stopped' || transportState.step !== 0
    engine?.stop()
    transportState = transportStop()
    journeyPart = undefined
    env.endJourney()
    queuedSlot = null
    if (!liveAudioActive) {
      riseSince = null
      dropNext = false
      paintRise()
    }
    if (wasActive) {
      emit({
        type: 'transport',
        playing: liveAudioActive,
        paused: false,
        bpm: activeBpm(),
        step: liveAudioActive ? beatClock.step : 0,
        seek: !liveAudioActive,
      })
    }
    showPlayhead(-1)
    paintTransport()
    paintGrid()
    paintPlayers()
    paintBand()
    paintSlots()
  }

  function seek(targetStep: number): void {
    const totalBars = songTotalBars()
    const next = clampStep(targetStep, totalBars)
    transportState = transportSeek(transportState, next, totalBars)
    if (!liveAudioActive && riseSince !== null) {
      riseSince = null
      dropNext = false
      paintRise()
    }
    const pos = stepSignals(next)
    const scope: Record<string, number> = { ...signals, ...pos }
    const song = readSong(env)
    songNumbers(song, pos.bars, scope)
    const part = song.find((item) => (scope[item.name] ?? 0) > 0.5)?.name
    if (part !== undefined && part !== journeyPart) {
      journeyPart = part
      followJourney(env, part)
    }
    applySound(scope)
    emit({
      type: 'transport',
      playing: isPlaying() || liveAudioActive,
      paused: isPaused() && !liveAudioActive,
      bpm: activeBpm(),
      step: next,
      seek: true,
    })
    engine?.seek(next)
    showPlayhead(transportState.status === 'stopped' && next === 0 ? -1 : next % STEPS)
    paintTransport()
    paintGrid()
    paintPlayers()
    paintBand()
  }

  function nudgeBars(deltaBars: number): void {
    const totalBars = songTotalBars()
    const totalSteps = totalStepsForBars(totalBars)
    const baseStep =
      totalSteps !== undefined && transportState.step >= totalSteps
        ? transportState.step % totalSteps
        : transportState.step
    seek(baseStep + deltaBars * STEPS_PER_BAR)
  }

  function togglePlay(): void {
    if (isPlaying()) pause()
    else void play()
  }

  // ------------------------------------------------------------------ header

  const riseButton = el('button', 'rise', 'Rise')
  riseButton.type = 'button'
  riseButton.title = 'Hold for a build-up. Let go for the drop (hold key R).'
  riseButton.dataset.midiKind = 'action'
  riseButton.dataset.midiTarget = 'rise'
  function setRise(on: boolean): void {
    const active = (isPlaying() && engine !== null) || liveAudioActive
    if (!active || on === (riseSince !== null)) return
    if (on) {
      riseSince = performance.now()
      if (engine && !synthMuted) engine.startRise()
    } else {
      riseSince = null
      dropNext = true
    }
    paintRise()
    midiPanel.syncLeds()
  }
  function paintRise(): void {
    riseButton.classList.toggle('on', riseSince !== null)
  }
  riseButton.addEventListener('pointerdown', () => setRise(true))
  for (const name of ['pointerup', 'pointerleave', 'pointercancel'] as const) {
    riseButton.addEventListener(name, () => setRise(false))
  }

  const rewindButton = button('|<<', 'rewind', 'Stop and rewind to 001.1 (Home or 0)', stop)
  rewindButton.setAttribute('aria-label', 'Stop and rewind to start')
  const playButton = button('', 'play', 'Play or pause the music (Space)', togglePlay)
  const backBarsButton = button('-4', 'transport-nudge', 'Jump back 4 bars', () => nudgeBars(-4))
  backBarsButton.setAttribute('aria-label', 'Jump back 4 bars')
  const forwardBarsButton = button('+4', 'transport-nudge', 'Jump forward 4 bars', () => nudgeBars(4))
  forwardBarsButton.setAttribute('aria-label', 'Jump forward 4 bars')
  const scrubInput = el('input', 'transport-range')
  scrubInput.type = 'range'
  scrubInput.min = '0'
  scrubInput.max = '511'
  scrubInput.step = '1'
  scrubInput.value = '0'
  scrubInput.title = 'Scrub bar and beat position'
  scrubInput.setAttribute('aria-label', 'Transport position')
  scrubInput.addEventListener('pointerdown', () => {
    scrubbing = true
  })
  for (const name of ['pointerup', 'pointercancel', 'blur'] as const) {
    scrubInput.addEventListener(name, () => {
      scrubbing = false
    })
  }
  scrubInput.addEventListener('input', () => {
    seek(Number(scrubInput.value))
  })
  const readout = el('span', 'transport-readout', '001.1')
  readout.title = 'Current bar.beat position'
  const scrubber = el('div', 'transport-scrub', backBarsButton, scrubInput, forwardBarsButton, readout)

  function paintScrubber(): void {
    const totalBars = songTotalBars()
    const range = scrubberRange(transportState.step, totalBars)
    scrubInput.min = String(range.min)
    scrubInput.max = String(range.max)
    if (!scrubbing) scrubInput.value = String(range.value)
    const pct = range.max > range.min ? ((range.value - range.min) / (range.max - range.min)) * 100 : 0
    scrubInput.style.setProperty('--fill', `${pct}%`)
    readout.textContent = formatBarBeat(range.value, totalBars)
    readout.classList.toggle('paused', isPaused())
  }

  function paintTransport(): void {
    playButton.textContent = isPlaying() ? 'Pause' : 'Play'
    playButton.classList.toggle('on', isPlaying())
    playButton.classList.toggle('paused', isPaused())
    paintScrubber()
  }

  const exportDialog = createExportDialog({
    env,
    hasPicture: () => surface.picture,
    getStartStep: () => transportState.step,
    getTotalBars: songTotalBars,
  })
  const directorDialog = createDirectorDialog({ env })
  const exportAudioButton = button('Export', 'export-open', 'Export deterministic MP4 clip or lossless WAV audio', () =>
    exportDialog.open(),
  )
  const directorAudioButton = button(
    'Director',
    'director-open',
    'Open Live AI Scape Director (Gemini Helium, Local AI, or Copy/Paste JSON)',
    () => directorDialog.open(),
  )
  const transport = el(
    'div',
    'transport',
    rewindButton,
    playButton,
    scrubber,
    riseButton,
    exportAudioButton,
    directorAudioButton,
    controls.transport,
  )
  const slots = el('div', 'slots')
  const slotButtons = new Map<number, HTMLButtonElement>()
  function syncSlots() {
    if ([...slotButtons.keys()].join() === surface.slots.join()) return
    slotButtons.clear()
    slots.replaceChildren(el('span', 'slider-label', 'Pattern'))
    for (const index of surface.slots) {
      const node = button(
        SLOT_NAMES[index - 1]!,
        'slot',
        'Select on the next bar. Shift-click to copy the current pattern.',
        (event) => chooseSlot(index, event.shiftKey),
      )
      slotButtons.set(index, node)
      slots.append(node)
    }
    if (queuedSlot !== null && !slotButtons.has(queuedSlot)) queuedSlot = null
  }
  function chooseSlot(target: number, copy: boolean): void {
    const current = slot()
    if (copy && target !== current) {
      for (const track of TRACKS) {
        const text = env.text(patternName(current, track))
        if (text !== undefined || env.text(patternName(target, track)) !== undefined)
          env.set(patternName(target, track), text ?? '()')
      }
    }
    if (isPlaying()) queuedSlot = target === current ? null : target
    else env.set('slot', String(target))
    paintSlots()
  }
  function paintSlots(): void {
    const current = slot()
    slotButtons.forEach((node, i) => {
      node.classList.toggle('on', i === current)
      node.classList.toggle('queued', i === queuedSlot)
    })
  }

  // The server knows the addresses on the local network.
  const remoteBox = el('div', 'remote-link hidden')
  remoteBox.title = 'Open this address on a phone or a second laptop on the same network.'
  if (env.addresses.length > 0) {
    remoteBox.textContent = `Remote: ${env.addresses.join(' · ').replaceAll('http://', '')}`
    remoteBox.classList.remove('hidden')
  }

  const brandMark = el(
    'div',
    'studio-brand',
    el('span', 'brand-mark', 'XP SCAPES'),
    el('span', 'brand-sep', '/'),
    el('h1', 'scape-title', env.title),
  )
  const header = el('header', 'top', brandMark, transport, slots, outputManager.toolbarNode)
  if (env.unsupported.length) header.append(el('span', 'notice', 'Unavailable here: ' + env.unsupported.join(', ')))
  if (env.viewer) header.append(el('span', 'notice', 'Changes last for this session.'))

  // ------------------------------------------------------------------ sequencer

  const drumCells = new Map<Drum, HTMLButtonElement[]>()
  /** For each roll: one list of step cells for each scale degree. */
  const rollCells = new Map<Roll, HTMLButtonElement[][]>()
  const columns: HTMLButtonElement[][] = Array.from({ length: STEPS }, () => [])
  const trackMix = new Map<Track, { mute: HTMLButtonElement; level: HTMLInputElement }>()
  const noteNames = new Map<Roll, HTMLElement[]>()

  /** What a drag over the grid does. It starts on a press and stops when the button comes up. */
  let paint: { track: Track; on: boolean } | null = null
  window.addEventListener('pointerup', () => (paint = null))

  /** A click on a rule opens its source. Only literal rows support painting. */
  function setStep(track: Track, step: number, value: number): void {
    const name = patternName(slot(), track)
    const form = env.form(name)
    if (form === undefined || (!literalRow(form) && !(isList(form) && !form.length))) {
      openEntry(name)
      return
    }
    const steps = barOf(env, slot(), track, signals)
    if (steps[step] === value) return
    steps[step] = value
    env.set(patternName(slot(), track), rowText(track, steps))
  }

  function setNote(roll: Roll, step: number, degree: number, on: boolean): void {
    if (on) setStep(roll, step, degree)
    else if (barOf(env, slot(), roll, signals)[step] === degree) setStep(roll, step, REST)
  }

  function stepCell(step: number, onPress: () => void, onDrag: () => void): HTMLButtonElement {
    const cell = el('button', step % 4 === 0 ? 'cell beat' : 'cell')
    cell.type = 'button'
    cell.tabIndex = -1
    cell.addEventListener('pointerdown', (event) => {
      event.preventDefault()
      onPress()
    })
    cell.addEventListener('pointerenter', onDrag)
    columns[step]!.push(cell)
    return cell
  }

  function trackHead(track: Track): HTMLElement {
    const muteName = `mute/${fileOf(track)}`
    const mute = button(TRACK_LABELS[track], 'track-name', 'Click to mute or unmute this track', () =>
      env.set(muteName, env.number(muteName, signals, 0) > 0.5 ? '0' : '1'),
    )
    const levelName = `level/${fileOf(track)}`
    const level = el('input', 'level')
    level.type = 'range'
    level.min = '0'
    level.max = '1'
    level.step = '0.01'
    level.title = `Loudness of ${TRACK_LABELS[track]}\nEntry: ${levelName}`
    level.dataset.midiKind = 'cc'
    level.dataset.midiTarget = levelName
    level.dataset.midiMin = '0'
    level.dataset.midiMax = '1'
    level.addEventListener('input', () => env.set(levelName, showNumber(Number(level.value))))
    trackMix.set(track, { mute, level })
    return el('div', 'track-head', mute, level)
  }

  function trackTools(track: Track, dice: () => number[]): HTMLElement {
    const write = (steps: number[]): void => env.set(patternName(slot(), track), rowText(track, steps))
    return el(
      'div',
      'track-tools',
      button('⚄', 'tool', 'A new random row', () => write(dice())),
      button('✕', 'tool', 'Clear this row', () => write(Array.from({ length: STEPS }, () => REST))),
    )
  }

  function drumRow(drum: Drum): HTMLElement {
    const isOn = (step: number): boolean => barOf(env, slot(), drum, signals)[step] !== REST
    const cells = Array.from({ length: STEPS }, (_, step) =>
      stepCell(
        step,
        () => {
          paint = { track: drum, on: !isOn(step) }
          setStep(drum, step, paint.on ? 1 : REST)
        },
        () => {
          if (paint?.track === drum) setStep(drum, step, paint.on ? 1 : REST)
        },
      ),
    )
    drumCells.set(drum, cells)
    return el(
      'div',
      'row',
      trackHead(drum),
      el('div', 'steps', ...cells),
      trackTools(drum, () => rollDrum(drum).map((on) => (on ? 1 : REST))),
    )
  }

  function rollBlock(roll: Roll): HTMLElement {
    const byDegree: HTMLButtonElement[][] = []
    const names: HTMLElement[] = []
    const lines: HTMLElement[] = []
    // The highest note is the top line.
    for (let degree = ROLL_ROWS - 1; degree >= 0; degree--) {
      const cells = Array.from({ length: STEPS }, (_, step) =>
        stepCell(
          step,
          () => {
            paint = { track: roll, on: barOf(env, slot(), roll, signals)[step] !== degree }
            setNote(roll, step, degree, paint.on)
          },
          () => {
            if (paint?.track === roll) setNote(roll, step, degree, paint.on)
          },
        ),
      )
      byDegree[degree] = cells
      const name = el('span', 'note-name')
      names[degree] = name
      lines.push(el('div', 'roll-line', name, el('div', 'steps', ...cells)))
    }
    rollCells.set(roll, byDegree)
    noteNames.set(roll, names)
    return el(
      'div',
      'row roll',
      trackHead(roll),
      el('div', 'roll-lines', ...lines),
      trackTools(roll, () => rollNotes(roll)),
    )
  }

  function paintNoteNames(): void {
    const scale = SCALES[sound.scale].semitones
    for (const names of noteNames.values()) {
      names.forEach((node, degree) => {
        node.textContent = (KEYS[(sound.root + (scale[degree] ?? 0)) % 12] ?? '').toUpperCase()
      })
    }
  }

  function paintGrid(): void {
    const current = slot()
    for (const [drum, cells] of drumCells) {
      const steps = barOf(env, current, drum, signals)
      cells.forEach((cell, step) => cell.classList.toggle('on', steps[step] !== REST))
    }
    for (const [roll, byDegree] of rollCells) {
      const steps = barOf(env, current, roll, signals)
      byDegree.forEach((cells, degree) => {
        cells.forEach((cell, step) => cell.classList.toggle('on', steps[step] === degree))
      })
    }
    for (const [track, row] of trackMix) {
      row.mute.classList.toggle('muted', sound.mutes[track])
      row.level.value = String(sound.levels[track])
      lockMix(fileOf(track), row)
    }
    paintSlots()
  }

  let playhead = -1
  function showPlayhead(step: number): void {
    if (playhead >= 0) for (const cell of columns[playhead]!) cell.classList.remove('now')
    for (const row of bandRows.values()) {
      row.cells[playhead]?.classList.remove('now')
      row.cells[step]?.classList.add('now')
    }
    playhead = step
    if (playhead >= 0) for (const cell of columns[playhead]!) cell.classList.add('now')
  }
  driver.onStep = (step) => {
    if (isPlaying()) {
      transportState = transportTick(transportState, step)
      showPlayhead(step % STEPS)
      paintScrubber()
    }
  }

  // One row for each sample player: an entry under `play/`. A new file gives a new row.
  const playerBox = el('div', 'players')
  const soundSelect = el('select', 'code-file')
  soundSelect.title = 'A sound file of the Scape'
  const addPlayer = button(
    'Add sample',
    'tool wide',
    'Make a player for this sound file, with its own row of steps',
    () => {
      const file = soundSelect.value
      if (!file) return
      let name = `${PLAYERS}/${leaf(file)}`
      for (let n = 2; env.text(name) !== undefined; n++) name = `${PLAYERS}/${leaf(file)}-${n}`
      env.set(name, `(sample ${file} :when (x . . . . . . . . . . . . . . .))`)
    },
  )
  const addBar = el('div', 'code-bar', soundSelect, addPlayer)
  const noSounds = el(
    'div',
    'code-help',
    'To use a sample, put a .wav, .mp3, .ogg, .flac or .m4a file in the folder content/assets.',
  )
  let playerRows = new Map<string, { cells: HTMLButtonElement[]; mute: HTMLButtonElement; level: HTMLInputElement }>()
  let playersKey = ''
  let paintPlayer: { name: string; on: boolean } | null = null
  window.addEventListener('pointerup', () => (paintPlayer = null))

  const stepsOf = (name: string): boolean[] => {
    const player = readPlayer(env, name)
    return player ? playerSteps(player, { signals, lookup: env.form }) : []
  }

  function setPlayerStep(name: string, step: number, on: boolean): void {
    const pattern = readPlayer(env, name)?.options.get('when')
    if (pattern !== undefined && !literalRow(pattern)) {
      openEntry(name)
      return
    }
    const steps = stepsOf(name)
    if (steps.length === 0 || steps[step] === on) return
    steps[step] = on
    env.set(name, withSteps(env, name, steps))
  }

  function playerRow(name: string): HTMLElement {
    const muteName = `mute/${name}`
    const levelName = `level/${name}`
    const mute = button(leaf(name), 'track-name', `Click to mute or unmute this sample\nEntry: ${name}`, () =>
      env.set(muteName, env.number(muteName, signals, 0) > 0.5 ? '0' : '1'),
    )
    const level = el('input', 'level')
    level.type = 'range'
    level.min = '0'
    level.max = '1'
    level.step = '0.01'
    level.title = `Mixer trim for ${leaf(name)}\nEntry: ${levelName}`
    level.dataset.midiKind = 'cc'
    level.dataset.midiTarget = levelName
    level.dataset.midiMin = '0'
    level.dataset.midiMax = '1'
    level.addEventListener('input', () => env.set(levelName, showNumber(Number(level.value))))
    const cells = Array.from({ length: STEPS }, (_, step) =>
      stepCell(
        step,
        () => {
          paintPlayer = { name, on: !stepsOf(name)[step] }
          setPlayerStep(name, step, paintPlayer.on)
        },
        () => {
          if (paintPlayer?.name === name) setPlayerStep(name, step, paintPlayer.on)
        },
      ),
    )
    playerRows.set(name, { cells, mute, level })
    const clear = button('✕', 'tool', 'Clear this row', () =>
      env.set(
        name,
        withSteps(
          env,
          name,
          Array.from({ length: STEPS }, () => false),
        ),
      ),
    )
    return el(
      'div',
      'row',
      el('div', 'track-head', mute, level),
      el('div', 'steps', ...cells),
      el('div', 'track-tools', clear),
    )
  }

  function paintPlayers(): void {
    const names = env.names(PLAYERS)
    const sounds = env.soundNames()
    const key = `${names.join('|')}#${sounds.join('|')}`
    if (key !== playersKey) {
      playersKey = key
      // The cells of the old rows leave the columns of the playhead.
      for (const row of playerRows.values()) {
        row.cells.forEach((cell, step) => columns[step]!.splice(columns[step]!.indexOf(cell), 1))
      }
      playerRows = new Map()
      playerBox.replaceChildren(...names.map(playerRow))
      soundSelect.replaceChildren(
        ...sounds.map((file) => {
          const option = el('option', '', leaf(file))
          option.value = file
          return option
        }),
      )
      addBar.classList.toggle('hidden', sounds.length === 0)
      noSounds.classList.toggle('hidden', sounds.length > 0)
    }
    for (const [name, row] of playerRows) {
      const steps = stepsOf(name)
      row.cells.forEach((cell, step) => cell.classList.toggle('on', steps[step] === true))
      row.mute.classList.toggle('muted', env.number(`mute/${name}`, signals, 0) > 0.5)
      row.level.value = String(env.number(`level/${name}`, signals, 1))
      lockMix(name, row)
    }
  }

  // One row for each instrument of the band: an entry under `band/`. The steps show the bar that plays.
  const bandBox = el('div', 'players')
  const bandTitle = el('h2', '', 'Band')
  const songLine = el('span', 'song-line')
  bandTitle.append(songLine)
  let bandRows = new Map<string, { cells: HTMLElement[]; mute: HTMLButtonElement; level: HTMLInputElement }>()
  let bandKey = ''

  function bandRow(name: string): HTMLElement {
    const muteName = `mute/${name}`
    const levelName = `level/${name}`
    const mute = button(leaf(name), 'track-name', `Click to mute or unmute this instrument\nEntry: ${name}`, () =>
      env.set(muteName, env.number(muteName, signals, 0) > 0.5 ? '0' : '1'),
    )
    const level = el('input', 'level')
    level.type = 'range'
    level.min = '0'
    level.max = '1'
    level.step = '0.01'
    level.title = `Mixer trim for ${leaf(name)}\nEntry: ${levelName}`
    level.dataset.midiKind = 'cc'
    level.dataset.midiTarget = levelName
    level.dataset.midiMin = '0'
    level.dataset.midiMax = '1'
    level.addEventListener('input', () => env.set(levelName, showNumber(Number(level.value))))
    const cells = Array.from({ length: STEPS }, (_, step) =>
      el('span', step % 4 === 0 ? 'cell beat show' : 'cell show'),
    )
    bandRows.set(name, { cells, mute, level })
    const open = button('✎', 'tool', 'Open this instrument in the code box', () => openEntry(name))
    const settings = button('≡', 'tool', 'Show settings for ' + name, () => {
      workspace?.openPanel('controls')
      controls.reveal(name)
    })
    settings.setAttribute('aria-label', 'Show settings for ' + name)
    return el(
      'div',
      'row',
      el('div', 'track-head', mute, level),
      el('div', 'steps', ...cells),
      el('div', 'track-tools', settings, open),
    )
  }

  function paintBand(): void {
    const names = env.names(BAND)
    if (names.join('|') !== bandKey) {
      bandKey = names.join('|')
      bandRows = new Map()
      bandBox.replaceChildren(...names.map(bandRow))
    }
    bandTitle.classList.toggle('hidden', names.length === 0)
    // The numbers of the song now, and the first step of the bar that plays, counted from the start of its part.
    const song = readSong(env)
    const part = song.find((item) => (signals[item.name] ?? 0) > 0.5)
    const barStart = song.length > 0 ? Math.floor(signals.partbar ?? 0) * STEPS : 0
    songLine.textContent = part ? ` · ${part.name}, bar ${Math.floor(signals.partbar ?? 0) + 1} of ${part.bars}` : ''
    const here = { signals, lookup: env.form }
    for (const [name, row] of bandRows) {
      const instrument = readInstrument(env, name)
      const plays = instrument !== undefined && inPart(instrument, signals)
      row.cells.forEach((cell, step) => {
        let on = false
        try {
          on = plays && hitAt(instrument, barStart + step, { ...here, signals: { ...signals, step } }) !== undefined
        } catch {
          // The fault shows in the code box.
        }
        cell.classList.toggle('on', on)
        cell.classList.toggle('now', (isPlaying() || isPaused()) && step === playhead)
      })
      row.mute.classList.toggle('muted', env.number(`mute/${name}`, signals, 0) > 0.5)
      row.mute.classList.toggle('resting', !plays)
      row.level.value = String(env.number(`level/${name}`, signals, 1))
      lockMix(name, row)
    }
  }

  function lockMix(name: string, row: { mute: HTMLButtonElement; level: HTMLInputElement }) {
    row.level.disabled = env.text('level/' + name) !== undefined && !env.isPlain('level/' + name)
    row.mute.disabled = env.text('mute/' + name) !== undefined && !env.isPlain('mute/' + name)
  }
  const classic = el('div', 'classic')
  let drawnTracks = ''
  function syncTracks() {
    if (drawnTracks === surface.tracks.join()) return
    drawnTracks = surface.tracks.join()
    for (const cells of [...drumCells.values(), ...[...rollCells.values()].flat()]) {
      cells.forEach((cell, i) => {
        const col = columns[i]!
        col.splice(col.indexOf(cell), 1)
      })
    }
    trackMix.clear()
    noteNames.clear()
    drumCells.clear()
    rollCells.clear()
    classic.replaceChildren()
    const drums = surface.tracks.filter(isDrum)
    if (drums.length) classic.append(el('h2', '', 'Drums'), ...drums.map(drumRow))
    for (const track of surface.tracks)
      if (!isDrum(track)) classic.append(el('h2', '', TRACK_LABELS[track]), rollBlock(track))
  }
  const samples = el('div', '', el('h2', '', 'Samples'), playerBox, addBar, noSounds)
  const sequencer = el('section', 'sequencer panel', bandTitle, bandBox, classic, samples)

  // ------------------------------------------------------------------ picture

  const preview = el('canvas', 'preview')
  const previewFault = el('div', 'preview-fault')
  const previewPausedBadge = el('div', 'preview-paused hidden', 'Preview paused · outputs live')
  const previewBox = el('div', 'preview-box', preview, previewFault, previewPausedBadge)
  const fullScreenSupported = canFullScreen(previewBox)
  preview.title = fullScreenSupported ? 'Double-click or press F for full screen' : ''
  preview.addEventListener('dblclick', () => {
    void toggleFullScreen(previewBox)
  })

  function nextScene(): void {
    const scenes = surface.scenes
    if (scenes.length === 0) return
    env.playWord('scene', scenes[(scenes.indexOf(env.word('scene', '')) + 1) % scenes.length]!)
  }

  function prevScene(): void {
    const scenes = surface.scenes
    if (scenes.length === 0) return
    const idx = scenes.indexOf(env.word('scene', ''))
    env.playWord('scene', scenes[idx <= 0 ? scenes.length - 1 : idx - 1]!)
  }

  // One button for each entry under `scene/` and one for each under `palette/`. A new file gives a new button.
  const sceneBox = el('div', 'choices')
  const paletteBox = el('div', 'choices swatches')
  let choicesKey = ''
  function paintChoices(): void {
    const { scenes, palettes } = surface
    const key = [...scenes, ...palettes.map((name) => name + env.text(name))].join('|')
    if (key !== choicesKey) {
      choicesKey = key
      sceneBox.replaceChildren(
        ...scenes.map((name, i) => {
          const node = button(
            leaf(name),
            'choice',
            `Show the scene ${leaf(name)}${i < 9 ? ` (key ${i + 1})` : ''}`,
            () => env.set('scene', name),
          )
          node.dataset.midiKind = 'scene'
          node.dataset.midiTarget = name
          return node
        }),
      )
      paletteBox.replaceChildren(
        ...palettes.map((name) => {
          const node = button('', 'swatch', leaf(name), () => env.set('look/palette', leaf(name)))
          node.dataset.midiKind = 'palette'
          node.dataset.midiTarget = leaf(name)
          const colors = env.texts4(name)
          if (colors) {
            node.style.background = `linear-gradient(135deg, ${colors[1]} 0 50%, ${colors[2]} 50% 80%, ${colors[3]} 80%)`
          }
          return node
        }),
      )
    }
    scenes.forEach((name, i) => sceneBox.children[i]?.classList.toggle('on', env.word('scene', '') === name))
    palettes.forEach((name, i) =>
      paletteBox.children[i]?.classList.toggle('on', env.word('look/palette', '') === leaf(name)),
    )
  }

  function setFx(change: Partial<typeof fx>): void {
    Object.assign(fx, change)
    emit({ type: 'fx', ...fx })
    blackoutButton.classList.toggle('on', fx.blackout)
    strobeButton.classList.toggle('on', fx.strobe)
    dmxSender?.tick()
    midiPanel.syncLeds()
  }
  const blackoutButton = button('Blackout', 'choice', 'Fade outputs to black, and back (key B)', () =>
    setFx({ blackout: !fx.blackout }),
  )
  blackoutButton.dataset.midiKind = 'action'
  blackoutButton.dataset.midiTarget = 'blackout'
  const strobeButton = el('button', 'choice', 'Strobe')
  strobeButton.type = 'button'
  strobeButton.title = 'Hold for a strobe light (hold key S)'
  strobeButton.dataset.midiKind = 'action'
  strobeButton.dataset.midiTarget = 'strobe'
  strobeButton.addEventListener('pointerdown', () => setFx({ strobe: true }))
  for (const name of ['pointerup', 'pointerleave', 'pointercancel'] as const) {
    strobeButton.addEventListener(name, () => fx.strobe && setFx({ strobe: false }))
  }

  const fullScreenButton = button(
    'Full screen',
    'choice',
    'Toggle full-screen picture (key F or double-click)',
    () => void toggleFullScreen(previewBox),
  )
  fullScreenButton.classList.toggle('hidden', !fullScreenSupported)
  const exportButton = button(
    'Export',
    'choice export-open',
    'Export deterministic MP4 clip, lossless WAV audio, or 3D STL models',
    () => exportDialog.open(),
  )
  const directorButton = button(
    'Director',
    'choice director-open',
    'Open Live AI Scape Director (Gemini Helium, Local AI, or Copy/Paste JSON)',
    () => directorDialog.open(),
  )

  let previewIdleTimer = 0
  function clearPreviewIdle(): void {
    clearTimeout(previewIdleTimer)
    previewIdleTimer = 0
    previewBox.classList.remove('idle')
  }
  function schedulePreviewIdle(): void {
    clearTimeout(previewIdleTimer)
    previewIdleTimer = window.setTimeout(() => {
      if (isFullScreen(previewBox)) previewBox.classList.add('idle')
    }, POINTER_HIDES_MS)
  }
  previewBox.addEventListener('pointermove', () => {
    if (!isFullScreen(previewBox)) return
    previewBox.classList.remove('idle')
    schedulePreviewIdle()
  })

  // Keeps the display on while the preview is full screen. The browser drops the lock when the window hides.
  let wakeLock: WakeLockSentinel | null = null
  let wakeLockWanted = false
  async function syncWakeLock(active: boolean): Promise<void> {
    wakeLockWanted = active
    if (!active) {
      const sentinel = wakeLock
      wakeLock = null
      try {
        await sentinel?.release()
      } catch {
        // The browser already released the lock.
      }
      return
    }
    if ((wakeLock && !wakeLock.released) || document.visibilityState !== 'visible') return
    try {
      const sentinel = await navigator.wakeLock?.request('screen')
      if (!sentinel) return
      if (!wakeLockWanted) {
        await sentinel.release().catch(() => {})
        return
      }
      wakeLock = sentinel
      sentinel.addEventListener(
        'release',
        () => {
          if (wakeLock === sentinel) wakeLock = null
        },
        { once: true },
      )
    } catch {
      // The lock is refused on battery saver or unsupported browsers. The picture works without it.
    }
  }

  function syncFullScreen(): void {
    const active = isFullScreen(previewBox)
    fullScreenButton.classList.toggle('on', active)
    fullScreenButton.textContent = active ? 'Exit full screen' : 'Full screen'
    preview.title = active
      ? 'Double-click or press F to exit full screen'
      : fullScreenSupported
        ? 'Double-click or press F for full screen'
        : ''
    if (!active) clearPreviewIdle()
    else schedulePreviewIdle()
    void syncWakeLock(active)
  }

  document.addEventListener('fullscreenchange', syncFullScreen)
  document.addEventListener('webkitfullscreenchange', syncFullScreen)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && isFullScreen(previewBox)) void syncWakeLock(true)
  })

  const previewStatsPill = el('span', 'preview-stats-pill', '—')
  const picture = el(
    'section',
    'visuals panel',
    previewBox,
    sceneBox,
    paletteBox,
    el('div', 'choices', strobeButton, blackoutButton, fullScreenButton, exportButton, directorButton),
  )
  // ------------------------------------------------------------------ code

  const expression = expressionView(env, openEntry)
  let openName = 'picture'
  const fileSelect = el('select', 'code-file')
  fileSelect.title = 'The entry of the Scape that the box below shows'
  const codeText = el('textarea', 'code-text')
  codeText.spellcheck = false
  const codeFault = el('div', 'code-fault')
  const faultList = el('div', 'fault-list')
  let namesKey = ''
  let codeTimer = 0

  function paintCode(): void {
    const names = env.names()
    if (names.join('|') !== namesKey) {
      namesKey = names.join('|')
      fileSelect.replaceChildren(
        ...names.map((name) => {
          const option = el('option', '', name)
          option.value = name
          return option
        }),
      )
    }
    if (!names.includes(openName)) openName = names.includes('picture') ? 'picture' : (names[0] ?? '')
    fileSelect.value = openName
    expression.refresh(openName)
    // What the person types stays. A change from the disk shows when the box does not have the focus.
    if (document.activeElement !== codeText) codeText.value = env.text(openName) ?? ''
    codeFault.textContent = env.faults.get(openName) ?? ''
    faultList.replaceChildren(
      ...[...env.faults]
        .filter(([name]) => name !== openName)
        .map(([name, message]) =>
          button(`${name}: ${message}`, 'fault-item', `Open the entry ${name}`, () => openEntry(name)),
        ),
    )
  }
  function openEntry(name: string): void {
    codeText.blur()
    openName = name
    workspace?.openPanel('code')
    paintCode()
    codeText.scrollIntoView({ block: 'nearest' })
  }
  fileSelect.addEventListener('change', () => openEntry(fileSelect.value))
  codeText.addEventListener('input', () => {
    clearTimeout(codeTimer)
    const name = openName
    const text = codeText.value
    codeTimer = window.setTimeout(() => {
      codeTimer = 0
      env.set(name, text)
    }, CODE_APPLIES_AFTER_MS)
  })
  codeText.addEventListener('blur', () => {
    if (codeTimer) {
      clearTimeout(codeTimer)
      codeTimer = 0
      env.set(openName, codeText.value)
    }
    paintCode()
  })

  const wordFile = el('input')
  wordFile.type = 'file'
  wordFile.hidden = true
  wordFile.accept = '.pal'
  const wordStatus = el('div', 'word-status')
  wordStatus.setAttribute('role', 'status')
  const wordName = el('input', 'word-name')
  wordName.placeholder = 'Modulator name, e.g. swell'
  wordName.setAttribute('aria-label', 'Modulator name')
  wordName.autocomplete = 'off'
  const addWord = el('button', 'tool wide', 'Create modulator')
  addWord.type = 'submit'
  const wordForm = el(
    'form',
    'code-bar',
    wordName,
    addWord,
    button('Cancel', 'tool wide', 'Close the new modulator form', () => {
      wordForm.hidden = true
      wordStatus.textContent = ''
    }),
  )
  wordForm.hidden = true
  wordForm.addEventListener('submit', (e) => {
    e.preventDefault()
    void createWord(() => starterWord(wordName.value.trim().toLowerCase()))
  })
  async function createWord(make: () => string | Promise<string>) {
    try {
      const text = await make()
      const entry = wordEntry(text)
      await env.create(entry, text)
      wordForm.hidden = true
      wordName.value = ''
      openEntry(entry)
      wordStatus.textContent = 'Use (' + entry.slice(6) + ') in any number field. Change its defaults in Modulators.'
      requestAnimationFrame(() => {
        workspace?.openPanel('controls')
        controls.reveal(entry)
      })
    } catch (e) {
      wordStatus.textContent = e instanceof Error ? e.message : String(e)
    }
  }
  wordFile.addEventListener('change', () => {
    const file = wordFile.files?.[0]
    if (file)
      void createWord(() => {
        if (file.size > 65536) throw new Error('A modulator file can contain up to 64 KB.')
        return file.text()
      })
    wordFile.value = ''
  })
  const code = el(
    'section',
    'code panel',
    el(
      'div',
      'code-bar',
      fileSelect,
      button('New', 'tool wide', 'Make a new file in this Scape', () => {
        const name = prompt('The name of the new file, for example: scene/temple')?.trim().toLowerCase()
        if (!name) return
        if (!ENTRY_NAME.test(name))
          return showFault(`"${name}" is not a name. Use small letters, numbers, "-" and "/".`)
        if (env.text(name) === undefined) env.set(name, name.startsWith('scene/') ? '(garden)' : '0')
        openEntry(name)
      }),
      button('New modulator', 'tool wide', 'Create a reusable modulator', () => {
        wordStatus.textContent = ''
        wordForm.hidden = false
        wordName.focus()
      }),
      button('Import modulator', 'tool wide', 'Add a .pal modulator definition to this Scape', () => wordFile.click()),
      button('Delete', 'tool wide', 'Delete the file shown below', () => {
        if (openName && confirm(`Delete "${openName}"?`)) env.remove(openName)
      }),
    ),
    wordFile,
    wordForm,
    wordStatus,
    codeText,
    expression.node,
    codeFault,
    faultList,
  )

  // ------------------------------------------------------------------ live audio & midi

  function setSynthMuted(muted: boolean): void {
    synthMuted = muted
    engine?.setSynthMuted(muted)
    livePanel.syncSynthMuted(muted)
  }

  function setPreviewPaused(paused: boolean): void {
    previewPaused = paused
    previewPausedBadge.classList.toggle('hidden', !paused)
    livePanel.syncPreviewPaused(paused)
  }

  function tapTempo(): void {
    const res = beatClock.tap(wallNow())
    livePanel.syncTempo(res.bpm, beatClock.mode, beatClock.confidence)
    if (liveAudioActive) {
      emit({ type: 'transport', playing: true, paused: false, bpm: res.bpm, step: res.step.step })
      emit({ type: 'step', step: res.step.step, at: res.step.at })
    } else if (env.text('tempo') !== undefined && env.isPlain('tempo')) {
      env.setFast('tempo', showNumber(res.bpm))
    }
  }

  function resyncDownbeat(): void {
    const ev = beatClock.resyncDownbeat(wallNow())
    emit({
      type: 'transport',
      playing: liveAudioActive || isPlaying(),
      paused: !liveAudioActive && isPaused(),
      bpm: activeBpm(),
      step: ev.step,
    })
    emit({ type: 'step', step: ev.step, at: ev.at })
  }

  async function setLiveAudio(active: boolean, deviceId?: string): Promise<void> {
    if (!active) {
      audioInput.stop()
      liveAudioActive = false
      beatClock.stop()
      if (!isPlaying()) {
        riseSince = null
        dropNext = false
        paintRise()
        emit({
          type: 'transport',
          playing: false,
          paused: isPaused(),
          bpm: sound.bpm,
          step: transportState.step,
        })
      }
      refreshAll()
      return
    }
    // VJ-Only safety: automatically mute internal synths whenever live external DJ audio is enabled.
    setSynthMuted(true)
    const ok = await audioInput.start(deviceId)
    if (!ok) {
      liveAudioActive = false
      refreshAll()
      return
    }
    liveAudioActive = true
    const startStep = beatClock.start(wallNow())
    emit({ type: 'transport', playing: true, paused: false, bpm: beatClock.bpm, step: startStep.step })
    emit({ type: 'step', step: startStep.step, at: startStep.at })
    refreshAll()
  }

  const livePanel = createLiveAudioPanel(audioInput, {
    onToggleActive: (active) => void setLiveAudio(active),
    onSelectDevice: (deviceId) => {
      if (liveAudioActive) void setLiveAudio(true, deviceId)
    },
    onGainChange: (gain) => audioInput.setGain(gain),
    onSensitivityChange: (sensitivity) => audioInput.setSensitivity(sensitivity),
    onTap: tapTempo,
    onResync: resyncDownbeat,
    onModeChange: (mode) => {
      beatClock.setMode(mode)
      livePanel.syncTempo(beatClock.bpm, beatClock.mode, beatClock.confidence)
    },
    onToggleSynthMuted: () => setSynthMuted(!synthMuted),
    onTogglePausePreview: () => setPreviewPaused(!previewPaused),
  })
  audioInput.onStatus((status) => livePanel.updateStatus(status))
  void audioInput.listDevices()
  livePanel.syncSynthMuted(synthMuted)
  livePanel.syncPreviewPaused(previewPaused)
  livePanel.syncTempo(beatClock.bpm, beatClock.mode)

  const midiPanel = createMidiPanel({
    env,
    root: app,
    openEntry,
    readContinuousAction: (action) => {
      if (action === 'input-gain') return audioInput.getGain()
      if (action === 'onset-sens') return audioInput.getSensitivity()
      if (action === 'dmx-dimmer') return dmxPanel ? dmxPanel.getControls().dimmer : actionValues.get(action)
      return actionValues.get(action)
    },
    writeContinuousAction: (action, value) => {
      if (action === 'input-gain') {
        audioInput.setGain(value)
        livePanel.syncGain(audioInput.getGain())
        return
      }
      if (action === 'onset-sens') {
        audioInput.setSensitivity(value)
        livePanel.syncSensitivity(audioInput.getSensitivity())
        return
      }
      if (action === 'dmx-dimmer') {
        const clamped = Math.max(0, Math.min(1, value))
        actionValues.set(action, clamped)
        dmxPanel?.setControls({ dimmer: clamped })
        return
      }
      actionValues.set(action, value)
      dispatchExternalMidiAction(action, value > 0, value)
    },
    readActionState: (action) => {
      if (action === 'strobe') return fx.strobe
      if (action === 'blackout') return fx.blackout
      if (action === 'rise') return riseSince !== null
      if (action === 'dmx-blackout')
        return dmxPanel ? dmxPanel.getControls().dmxBlackout : (actionStates.get(action) ?? false)
      if (action === 'dmx-strobe')
        return dmxPanel ? dmxPanel.getControls().dmxStrobe : (actionStates.get(action) ?? false)
      if (action === 'laser-arm')
        return dmxPanel ? dmxPanel.getControls().laserArmed : (actionStates.get(action) ?? false)
      return actionStates.get(action) ?? false
    },
    runAction: (action, active) => {
      if (action === 'strobe') return setFx({ strobe: active })
      if (action === 'blackout') return setFx({ blackout: active })
      if (action === 'rise') return setRise(active)
      if (action === 'tap') return tapTempo()
      if (action === 'resync') return resyncDownbeat()
      if (action === 'next-scene') return nextScene()
      if (action === 'prev-scene') return prevScene()
      if (action === 'dmx-blackout') {
        actionStates.set(action, active)
        dmxPanel?.setControls({ dmxBlackout: active })
        if (active) void dmxSender?.sendBlackout()
        else dmxSender?.tick()
        midiPanel.syncLeds()
        return
      }
      if (action === 'dmx-strobe') {
        actionStates.set(action, active)
        dmxPanel?.setControls({ dmxStrobe: active })
        dmxSender?.tick()
        midiPanel.syncLeds()
        return
      }
      if (action === 'laser-arm') {
        actionStates.set(action, active)
        dmxPanel?.setControls({ laserArmed: active })
        dmxSender?.tick()
        midiPanel.syncLeds()
        return
      }
      actionStates.set(action, active)
      dispatchExternalMidiAction(action, active)
    },
  })

  // ------------------------------------------------------------------ dmx lighting (studio only)

  if (!env.viewer) {
    let dmxPatch: DmxPatch = EMPTY_DMX_PATCH
    let dmxPatchText: string | undefined

    const loadDmxPatch = (syncSafety: boolean): void => {
      const raw = env.text('dmx')
      if (raw === dmxPatchText) return
      dmxPatchText = raw
      if (raw === undefined || raw.trim() === '') {
        dmxPatch = EMPTY_DMX_PATCH
        env.clear('dmx')
        dmxPanel?.setStatusText('', false)
        dmxPanel?.setControls({ layout: dmxPatch.layout })
        if (syncSafety && dmxSender) {
          void dmxSender.updateRemoteConfig({ laserSafetyChannels: getLaserSafetyChannels(dmxPatch) })
        }
        return
      }
      try {
        const parsed = parseDmxPatch(raw)
        dmxPatch = parsed
        env.clear('dmx')
        dmxPanel?.setStatusText('', false)
        dmxPanel?.setControls({ layout: parsed.layout })
        if (syncSafety && dmxSender) {
          void dmxSender.updateRemoteConfig({ laserSafetyChannels: getLaserSafetyChannels(parsed) })
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        env.fault('dmx', message)
        dmxPanel?.setStatusText(`dmx.pal error: ${message}`, true)
      }
    }

    reloadDmxPatch = () => loadDmxPatch(true)

    const panel = createDmxPanel({
      onConfigChange: (partial) => {
        if (!dmxSender) return
        const sender = dmxSender
        void (async () => {
          const payload = partial.enabled
            ? { ...partial, laserSafetyChannels: getLaserSafetyChannels(dmxPatch) }
            : partial
          const status = await sender.updateRemoteConfig(payload)
          if (status) {
            sender.setStreaming(status.config.enabled)
            panel.syncFromRemote({
              enabled: status.config.enabled,
              protocol: status.config.protocol,
              host: status.config.host,
              port: status.config.port,
              blackoutActive: status.blackoutActive,
              watchdogTripped: status.watchdogTripped,
            })
            return
          }
          const current = await sender.fetchStatus()
          if (current) {
            sender.setStreaming(current.config.enabled)
            const err = panel.node.querySelector('.dmx-status.error')?.textContent ?? ''
            panel.syncFromRemote({
              enabled: current.config.enabled,
              protocol: current.config.protocol,
              host: current.config.host,
              port: current.config.port,
              blackoutActive: current.blackoutActive,
              watchdogTripped: current.watchdogTripped,
            })
            if (err) panel.setStatusText(err, true)
          }
        })()
      },
      onBlackout: (active) => {
        if (active) void dmxSender?.sendBlackout()
        else dmxSender?.tick()
      },
      onControlsChange: () => {
        midiPanel.syncLeds()
      },
      onLoadSamplePatch: () => {
        env.set('dmx', formatDmxPatch(CHRISTIAAN_NYE_PATCH))
        openEntry('dmx')
      },
    })
    dmxPanel = panel

    const sender = new DmxSender({
      getPatch: () => dmxPatch,
      getFrameInput: () => {
        const dmxControls = panel.getControls()
        const sceneIdx = surface.scenes.indexOf(env.word('scene', ''))
        const sceneValue =
          sceneIdx >= 0 && surface.scenes.length > 0
            ? Math.round(((sceneIdx + 1) / surface.scenes.length) * 255)
            : undefined
        return {
          signals: {
            low: signals.low ?? 0,
            mid: signals.mid ?? 0,
            high: signals.high ?? 0,
            rms: signals.level ?? 0,
            kick: signals.kick ?? 0,
            clap: signals.clap ?? 0,
            hat: signals.hat ?? 0,
            beat: signals.beat ?? 0,
            bar: signals.bar ?? 0,
            energy: signals.energy ?? signals.level ?? 0,
            onset: signals.onset ?? 0,
          },
          palette: driver.palette(),
          fx: {
            strobe: fx.strobe || dmxControls.dmxStrobe,
            blackout: fx.blackout,
            rise: signals.rise ?? 0,
            drop: signals.drop ?? 0,
          },
          controls: {
            dimmer: dmxControls.dimmer,
            dmxBlackout: dmxControls.dmxBlackout,
            layoutOverride: dmxControls.layout,
            laserArmed: dmxControls.laserArmed,
          },
          timeSec: signals.real ?? performance.now() / 1000,
          ...(sceneValue === undefined ? {} : { sceneValue }),
        }
      },
      onFrame: (universes, patch) => {
        panel.updateMonitor(patch, universes)
      },
      onError: (message) => {
        if (message) {
          panel.setStatusText(message, true)
        } else if (panel.node.querySelector('.dmx-status.error') && !env.faults.has('dmx')) {
          panel.setStatusText('', false)
          panel.setControls({})
        }
      },
    })
    dmxSender = sender

    loadDmxPatch(false)
    sender.start()
    void sender.fetchStatus().then((status) => {
      if (!status) return
      sender.setStreaming(status.config.enabled)
      panel.syncFromRemote({
        enabled: status.config.enabled,
        protocol: status.config.protocol,
        host: status.config.host,
        port: status.config.port,
        blackoutActive: status.blackoutActive,
        watchdogTripped: status.watchdogTripped,
      })
      const desiredSafety = getLaserSafetyChannels(dmxPatch)
      if (JSON.stringify(desiredSafety) !== JSON.stringify(status.config.laserSafetyChannels)) {
        void sender.updateRemoteConfig({ laserSafetyChannels: desiredSafety })
      }
    })
  }

  // ------------------------------------------------------------------ page

  if (dmxPanel) {
    const dmxHeading = dmxPanel.node.querySelector('h2')
    if (dmxHeading) dmxHeading.textContent = 'Lighting'
  }

  const rigPatchbaySlot = el('div', 'rig-patchbay-slot')
  rigPatchbaySlot.id = 'rig-patchbay-slot'
  const rigRuntime = new RigRuntime(env)
  const rigPatchbay = mountRigPatchbay({ container: rigPatchbaySlot, env, runtime: rigRuntime })

  const controlsBody = el('div', 'controls-pane-stack', controls.rails, controls.node, midiPanel.node)

  const workspaceMounts = [
    {
      id: 'preview' as const,
      content: picture,
      headerExtra: previewStatsPill,
      canHide: () => !isFullScreen(previewBox),
    },
    { id: 'rig' as const, content: rigPatchbaySlot },
    { id: 'controls' as const, content: controlsBody },
    { id: 'audio' as const, content: livePanel.node },
    { id: 'sequencer' as const, content: sequencer },
    ...(env.viewer ? [] : [{ id: 'code' as const, content: code }]),
    ...(dmxPanel ? [{ id: 'lighting' as const, content: dmxPanel.node }] : []),
  ]
  workspace = createWorkspaceLayout({ panels: workspaceMounts })

  const help = el('footer', 'help')
  app.append(
    header,
    workspace.switcherNode,
    faultBox,
    outputManager.drawerNode,
    workspace.gridNode,
    help,
    remoteBox,
    exportDialog.node,
    directorDialog.node,
  )
  if (env.viewer) {
    outputManager.toolbarNode.remove()
    outputManager.drawerNode.remove()
  }
  let previewStarted = false
  function refreshAll(): void {
    surface = surfaceOf(env, slot())
    const { clock, audio, tracks, slots: available, band, players, picture: visual } = surface
    const hasSamples = !!(players.length || (audio && env.soundNames().length))
    const hasSequencer = tracks.length > 0 || band.length > 0 || hasSamples
    if (!clock && (transportState.status !== 'stopped' || transportState.step !== 0)) stop()
    rewindButton.classList.toggle('hidden', !clock)
    playButton.classList.toggle('hidden', !clock)
    scrubber.classList.toggle('hidden', !clock)
    riseButton.classList.toggle('hidden', !audio && !liveAudioActive)
    exportAudioButton.classList.toggle('hidden', visual || !audio)
    directorAudioButton.classList.toggle('hidden', visual || !audio)
    directorButton.classList.toggle('hidden', !visual && !audio)
    slots.classList.toggle('hidden', !available.length)
    samples.classList.toggle('hidden', !hasSamples)
    sequencer.classList.toggle('hidden', !hasSequencer)
    if (!env.viewer) {
      outputManager.syncScapeTargets(discoverScapeOutputs(env.names()), surface.screens, visual)
    }
    rigPatchbay.refreshTargets()
    // Never apply display:none (.hidden) to an ancestor of an active fullscreen preview during transient edits.
    const previewFullscreen = isFullScreen(previewBox)
    picture.classList.toggle('hidden', !visual && !previewFullscreen)
    workspace?.setAvailability({
      preview: visual || previewFullscreen,
      rig: true,
      controls: true,
      audio: true,
      sequencer: hasSequencer,
      code: !env.viewer,
      lighting: Boolean(dmxPanel),
    })
    if (visual && !previewStarted) {
      previewStarted = true
      void runPicture(preview, env, driver, (message) => (previewFault.textContent = message), {
        isPaused: () => previewPaused,
      })
    }
    help.textContent = [
      clock ? 'Space · play or pause     Home / 0 · rewind' : '',
      surface.scenes.length ? '1–9 · scene' : '',
      visual ? 'B · blackout     S · hold for strobe' : '',
      visual && fullScreenSupported ? 'F · full screen' : '',
      audio || liveAudioActive ? 'R · hold for rise' : '',
      'T · tap     Shift+T · downbeat     M · MIDI learn',
    ]
      .filter(Boolean)
      .join('     ')
    applySound(signals)
    syncSlots()
    syncTracks()
    paintGrid()
    paintPlayers()
    paintBand()
    controls.refresh(surface)
    paintNoteNames()
    paintChoices()
    paintTransport()
    outputManager.paint()
    paintCode()
    midiPanel.refresh()
  }
  refreshAll()

  // One repaint for a group of changes: several files can change together.
  let repaint = false
  env.onChange((key) => {
    if (key === 'dmx') reloadDmxPatch?.()
    if (engine && (key.startsWith('level/band/') || key.startsWith('mute/band/'))) {
      const name = key.slice(key.indexOf('/') + 1)
      engine.setTrim(name, env.number('mute/' + name, signals, 0) > 0.5 ? 0 : env.number('level/' + name, signals, 1))
    }
    if (repaint) return
    repaint = true
    requestAnimationFrame(() => {
      repaint = false
      refreshAll()
    })
  })
  setInterval(() => {
    if (!repaint) controls.tick()
  }, COMPUTED_SHOWS_EVERY_MS)

  window.addEventListener('keydown', (event) => {
    if (exportDialog.isOpen() || directorDialog.isOpen()) return
    if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return
    if (event.key === 'Escape' && midiPanel.isLearning()) {
      event.preventDefault()
      midiPanel.cancelLearn()
      return
    }
    const target = event.target
    if (surface.clock && target === scrubInput) {
      if (event.code === 'Space') {
        event.preventDefault()
        scrubInput.blur()
        togglePlay()
        return
      }
      if (event.key === 'Home' || event.key === '0') {
        event.preventDefault()
        stop()
        return
      }
    }
    if (
      target instanceof HTMLInputElement ||
      target instanceof HTMLSelectElement ||
      target instanceof HTMLTextAreaElement
    )
      return
    if (event.code === 'Space' && target instanceof HTMLElement && target.tagName === 'SUMMARY') return
    if (surface.clock && event.code === 'Space') {
      event.preventDefault()
      // A button with focus would also fire on Space. Take the focus away first.
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      togglePlay()
    } else if (surface.clock && (event.key === 'Home' || event.key === '0')) {
      event.preventDefault()
      stop()
    } else if (event.key.length === 1 && event.key >= '1' && event.key <= '9') {
      const name = env.names('scene')[Number(event.key) - 1]
      if (name && surface.picture) env.set('scene', name)
    } else if (surface.picture && (event.key === 'b' || event.key === 'B')) {
      setFx({ blackout: !fx.blackout })
    } else if (surface.picture && (event.key === 's' || event.key === 'S')) {
      setFx({ strobe: true })
    } else if (surface.picture && (event.key === 'f' || event.key === 'F')) {
      if (isFullScreen(previewBox) || canFullScreen(previewBox)) {
        event.preventDefault()
        void toggleFullScreen(previewBox)
      }
    } else if ((surface.audio || liveAudioActive) && (event.key === 'r' || event.key === 'R')) {
      setRise(true)
    } else if (event.key === 't' || event.key === 'T') {
      if (event.shiftKey) resyncDownbeat()
      else tapTempo()
    } else if (event.key === 'm' || event.key === 'M') {
      workspace?.openPanel('controls')
      midiPanel.toggleLearn()
    }
  })
  window.addEventListener('keyup', (event) => {
    if (exportDialog.isOpen() || directorDialog.isOpen()) return
    if ((event.key === 's' || event.key === 'S') && fx.strobe) setFx({ strobe: false })
    if (event.key === 'r' || event.key === 'R') setRise(false)
  })

  // The loudness of the mix (or live external audio feed), for the picture. It runs on each frame of this window.
  let lastFrame = performance.now()
  let fpsFrames = 0
  let fpsSince = lastFrame
  function updatePreviewStats(now: number): void {
    if (!previewStarted) {
      previewStatsPill.textContent = '—'
      return
    }
    if (!previewPaused) fpsFrames += 1
    const elapsed = now - fpsSince
    if (elapsed < 500) return
    const fps = previewPaused ? 0 : Math.round((fpsFrames * 1000) / elapsed)
    fpsFrames = 0
    fpsSince = now
    const dpr = window.devicePixelRatio || 1
    const width = preview.width || Math.round(preview.clientWidth * dpr)
    const height = preview.height || Math.round(preview.clientHeight * dpr)
    const res = width > 0 && height > 0 ? `${width}×${height}` : ''
    if (previewPaused) {
      previewStatsPill.textContent = res ? `Paused · ${res}` : 'Paused'
    } else {
      previewStatsPill.textContent = res ? `${fps} fps · ${res}` : `${fps} fps`
    }
  }
  function sendLevels(): void {
    const now = performance.now()
    const dt = Math.min(0.1, Math.max(0.001, (now - lastFrame) / 1000))
    updatePreviewStats(now)
    if (!previewStarted || previewFault.textContent) driver.frame(1, 1, dt)
    lastFrame = now
    let rigLevels: RigLevelsInput | null = null
    if (liveAudioActive && audioInput.active) {
      const wall = wallNow()
      const analysis = audioInput.sample(now)
      const clockUpdate = beatClock.update(wall, analysis.lowFlux, analysis.kickHit)
      if (clockUpdate.bpmChanged)
        emit({ type: 'transport', playing: true, paused: false, bpm: clockUpdate.bpm, step: beatClock.step })
      for (const ev of clockUpdate.steps) {
        emit({ type: 'step', step: ev.step, at: ev.at })
        if (dropNext) {
          dropNext = false
          emit({ type: 'drop', at: ev.at })
          if (env.number('look/auto', signals, 0) > 0) nextScene()
        }
        if (riseSince !== null) {
          const progress = Math.min(1, (now - riseSince) / 1000 / RISE_SECONDS)
          emit({ type: 'rise', level: progress })
        }
        if (ev.step % STEPS === 0 && ev.step > 0) {
          const every = Math.round(env.number('look/auto', signals, 0))
          const bar = ev.step / STEPS
          if (every > 0 && bar % every === 0) nextScene()
        }
      }
      if (analysis.kickHit) emit({ type: 'hit', track: 'kick', at: wall, note: 0 })
      if (analysis.clapHit) emit({ type: 'hit', track: 'clap', at: wall, note: 0 })
      if (analysis.hatHit) emit({ type: 'hit', track: 'hat', at: wall, note: 0 })
      emit({
        type: 'levels',
        rms: analysis.rms,
        low: analysis.low,
        mid: analysis.mid,
        high: analysis.high,
        bass: analysis.bass,
        onset: analysis.onset,
        bpm: beatClock.bpm,
      })
      livePanel.updateMeters(analysis, beatClock.bpm, beatClock.confidence, beatClock.mode, now)
      rigLevels = {
        rms: analysis.rms,
        low: analysis.low,
        mid: analysis.mid,
        high: analysis.high,
        kickHit: analysis.kickHit,
        clapHit: analysis.clapHit,
        hatHit: analysis.hatHit,
        onset: analysis.onset,
      }
    } else if (engine) {
      const levels = engine.levels()
      emit({ type: 'levels', ...levels })
      rigLevels = levels
    }
    const stepIdx = broadcastStep()
    const beatPhase = ((stepIdx % 4) + 0) / 4
    const barPhase = ((stepIdx % STEPS_PER_BAR) + 0) / STEPS_PER_BAR
    rigRuntime.step({
      dt,
      levels: rigLevels,
      beatPhase,
      barPhase,
      bpm: activeBpm(),
      playing: transportState.status === 'playing' || liveAudioActive,
      nowMs: now,
    })
    rigPatchbay.updateMeters()
    requestAnimationFrame(sendLevels)
  }
  requestAnimationFrame(sendLevels)

  // Clean up hardware streams and notify output windows when the control window closes.
  window.addEventListener('pagehide', () => {
    clearPreviewIdle()
    void syncWakeLock(false)
    exportDialog.dispose()
    directorDialog.dispose()
    audioInput.dispose()
    midiPanel.dispose()
    rigPatchbay.destroy()
    rigRuntime.dispose()
    if (dmxSender) {
      const wasStreaming = dmxSender.getStats().streaming
      dmxSender.stop()
      if (wasStreaming) void fetch('/live/dmx/blackout', { method: 'PUT', keepalive: true }).catch(() => {})
    }
    outputManager.dispose()
    dmxPanel?.destroy()
    bus.send({ type: 'transport', playing: false, paused: false, bpm: sound.bpm, step: 0 })
    bus.close()
  })
}
