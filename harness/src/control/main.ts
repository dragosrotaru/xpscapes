import './style.css'
import { Engine, RISE_SECONDS, type Tick } from '../audio/engine'
import { SampleBank } from '../audio/samples'
import { LAYER_NAMES } from '../lisp/compile'
import { REST } from '../lisp/eval'
import { SIGNALS } from '../lisp/ops'
import { showNumber } from '../lisp/parse'
import { LiveEnv } from '../live/env'
import { BAND, hitAt, inPart, noteOf, numberOf, readInstrument, TRACK_OF } from '../live/band'
import { PLAYERS, playerNumber, playerStarts, playerSteps, readPlayer, voiceOf, withSteps } from '../live/players'
import { readSong, sceneOfPart, songNumbers } from '../live/song'
import { barOf, fileOf, isDrum, patternName, readSound, rowText, slotOf, stepOf } from '../live/sound'
import { openBus, type Message } from '../shared/bus'
import {
  DRUMS,
  KEYS,
  ROLL_ROWS,
  SCALES,
  SLOT_NAMES,
  STEPS,
  TRACK_LABELS,
  TRACKS,
  type Drum,
  type Roll,
  type ScaleName,
  type Track,
} from '../shared/state'
import { VisualDriver } from '../visual/driver'
import { runPicture } from '../visual/picture'
import { rollDrum, rollNotes } from './dice'
import { button, el, select, slider } from './ui'

/**
 * The control window: it makes the sound, and it is one editor of the show.
 * The show is the folder `live/` ([[../live/env.ts]]). Each control here reads one entry and writes one entry,
 * so a control, the code box and a file on disk always agree.
 */

type ScreenDetailed = Screen & { availLeft: number; availTop: number }
declare global {
  interface Window {
    /** Window Management API (Chrome). Absent in other browsers. */
    getScreenDetails?: () => Promise<{ screens: ScreenDetailed[]; currentScreen: ScreenDetailed }>
  }
}

const TV_GONE_AFTER_MS = 5000
const TV_MUST_ANSWER_MS = 5000
const TV_NOT_LINKED =
  'The TV window did not connect. The two windows must be in the same browser. ' +
  'Close the TV window, open http://localhost:5181 in Google Chrome, and click "Open TV window" there.'
const CODE_APPLIES_AFTER_MS = 250
/** A control that a form computes shows its value this often. */
const COMPUTED_SHOWS_EVERY_MS = 150
const ENTRY_NAME = /^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/

const app = document.querySelector<HTMLDivElement>('#app')!

/** The last word of an entry name, for a button: `scene/mosaic` gives `mosaic`. */
function leaf(name: string): string {
  return name.slice(name.lastIndexOf('/') + 1)
}

async function start(): Promise<void> {
  const env = await LiveEnv.connect()
  const driver = new VisualDriver(env)
  const signals = driver.signals

  let engine: Engine | null = null
  /** The sound files of the show, ready to play. It needs the sound engine, so it starts with the first Play. */
  let bank: SampleBank | null = null
  let engineStarting: Promise<Engine> | null = null
  let playing = false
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
  let tvSeenAt = -TV_GONE_AFTER_MS
  /** The frames that the TV window drew in its last two seconds. 0 means that it is open but shows nothing new. */
  let tvFrames = 0
  /** Each function shows one part of the show again. All run after a change. */
  const refreshers: (() => void)[] = []

  const faultBox = el('div', 'fault hidden')
  function showFault(text: string): void {
    faultBox.textContent = text
    faultBox.classList.toggle('hidden', text === '')
  }

  const bus = openBus((message) => {
    if (message.type !== 'hello') return
    tvSeenAt = performance.now()
    tvFrames = message.frames
    if (faultBox.textContent === TV_NOT_LINKED) showFault('')
    bus.send({ type: 'fx', ...fx })
    bus.send({ type: 'transport', playing, bpm: sound.bpm })
  })

  /** Sends a message to the TV window and to the preview in this window. */
  function emit(message: Message): void {
    bus.send(message)
    driver.handle(message)
  }

  /** Reads the sound settings from the show and gives them to the engine when one changed. */
  function applySound(scope: Readonly<Record<string, number>>): void {
    const next = readSound(env, scope)
    const key = JSON.stringify(next)
    if (key === soundKey) return
    const tempoChanged = next.bpm !== sound.bpm
    sound = next
    soundKey = key
    engine?.setSound(sound)
    if (tempoChanged) emit({ type: 'transport', playing, bpm: sound.bpm })
  }

  const slot = (): number => slotOf(env, signals)

  // ------------------------------------------------------------------ transport

  function onTick(tick: Tick): void {
    if (!engine || !playing) return
    const index = tick.step % STEPS
    // The step clock is exact. The numbers of the last frame are a little old, so the clock words come from here.
    const scope: Record<string, number> = {
      ...signals,
      step: index,
      bars: tick.step / STEPS,
      bar: index / STEPS,
      beat: (index % 4) / 4,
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
      const next = sceneOfPart(env, part)
      if (next && env.word('scene', '') !== next.scene) {
        if (next.change) env.set('look/change', next.change)
        env.set('scene', next.scene)
      }
      if (next?.palette && env.word('look/palette', '') !== next.palette) env.set('look/palette', next.palette)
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
        engine.setStrip(
          name,
          {
            level: number('level', 0.8) * env.number(`level/${name}`, scope, 1),
            pan: numberOf(instrument, 'pan', 0, here),
            hall: number('hall', 0),
            echo: number('echo', 0),
            pump: number('pump', 0),
          },
          tick.time,
        )
        const note = noteOf(instrument, hit, sound, tick.stepSeconds, here)
        if (instrument.kind === 'sample') {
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
    if (playing) return
    engineStarting ??= Engine.create(sound, onTick)
    try {
      engine = await engineStarting
      bank ??= new SampleBank(engine.ctx, env)
    } catch (error) {
      engineStarting = null
      showFault(`The sound did not start: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    showFault('')
    engine.setSound(sound)
    engine.start()
    playing = true
    emit({ type: 'transport', playing, bpm: sound.bpm })
    paintTransport()
  }

  function stop(): void {
    if (!playing) return
    engine?.stop()
    playing = false
    journeyPart = undefined
    queuedSlot = null
    riseSince = null
    dropNext = false
    paintRise()
    emit({ type: 'transport', playing, bpm: sound.bpm })
    showPlayhead(-1)
    paintTransport()
    paintSlots()
  }

  function togglePlay(): void {
    if (playing) stop()
    else void play()
  }

  // ------------------------------------------------------------------ controls that own one entry

  /** A slider for one number entry. When a form computes the entry, the slider follows and a move replaces the form. */
  function bound(
    parent: HTMLElement,
    name: string,
    label: string,
    title: string,
    range: { min?: number; max?: number; step?: number; format?: (value: number) => string } = {},
  ): void {
    const made = slider({
      label,
      title: `${title}\nEntry: ${name}`,
      ...range,
      get: () => env.number(name, signals, 0),
      set: (value) => env.set(name, showNumber(value)),
    })
    refreshers.push(() => {
      made.node.classList.toggle('computed', !env.isPlain(name))
      made.refresh()
    })
    parent.append(made.node)
  }

  // ------------------------------------------------------------------ header

  const riseButton = el('button', 'rise', 'Rise')
  riseButton.type = 'button'
  riseButton.title = 'Hold for a build-up. Let go for the drop (hold key R).'
  function setRise(on: boolean): void {
    if (!playing || !engine || on === (riseSince !== null)) return
    if (on) {
      riseSince = performance.now()
      engine.startRise()
    } else {
      riseSince = null
      dropNext = true
    }
    paintRise()
  }
  function paintRise(): void {
    riseButton.classList.toggle('on', riseSince !== null)
  }
  riseButton.addEventListener('pointerdown', () => setRise(true))
  for (const name of ['pointerup', 'pointerleave', 'pointercancel'] as const) {
    riseButton.addEventListener(name, () => setRise(false))
  }

  const playButton = button('', 'play', 'Start or stop the music (Space)', togglePlay)
  function paintTransport(): void {
    playButton.textContent = playing ? '■ Stop' : '▶ Play'
    playButton.classList.toggle('on', playing)
  }

  const transport = el('div', 'transport', playButton, riseButton)
  bound(transport, 'tempo', 'Tempo', 'Beats in one minute', {
    min: 90,
    max: 180,
    step: 1,
    format: (v) => `${Math.round(v)}`,
  })
  bound(transport, 'swing', 'Swing', 'Moves each second 16th note later, for a looser groove', {
    max: 0.6,
  })
  const keySelect = select(
    'The key of the bass and the lyre. Entry: key',
    KEYS.map((value) => ({ value, label: value.toUpperCase() })),
    () => env.word('key', 'a'),
    (value) => env.set('key', value),
  )
  const scaleSelect = select<string>(
    'The scale of the bass and the lyre. Entry: scale',
    (Object.keys(SCALES) as ScaleName[]).map((value) => ({ value, label: SCALES[value].label })),
    () => env.word('scale', 'phrygian'),
    (value) => env.set('scale', value),
  )
  refreshers.push(keySelect.refresh, scaleSelect.refresh)
  transport.append(el('label', 'pick', el('span', 'slider-label', 'Key'), keySelect.node, scaleSelect.node))

  const slotButtons = SLOT_NAMES.map((name, i) =>
    button(name, 'slot', 'Go to this pattern at the next bar. Shift-click: copy the current pattern here.', (event) =>
      chooseSlot(i + 1, event.shiftKey),
    ),
  )
  function chooseSlot(target: number, copy: boolean): void {
    const current = slot()
    if (copy && target !== current) {
      for (const track of TRACKS) {
        env.set(patternName(target, track), env.text(patternName(current, track)) ?? '()')
      }
    }
    if (playing) queuedSlot = target === current ? null : target
    else env.set('slot', String(target))
    paintSlots()
  }
  function paintSlots(): void {
    const current = slot()
    slotButtons.forEach((node, i) => {
      node.classList.toggle('on', i + 1 === current)
      node.classList.toggle('queued', i + 1 === queuedSlot)
    })
  }

  const tvStatus = el('span', 'tv-status')
  function paintTvStatus(): void {
    const on = performance.now() - tvSeenAt < TV_GONE_AFTER_MS
    const fps = Math.round(tvFrames / 2)
    tvStatus.textContent = !on ? 'TV window: off' : fps > 0 ? `TV window: on, ${fps} fps` : 'TV window: on, but hidden'
    tvStatus.classList.toggle('on', on)
  }
  setInterval(paintTvStatus, 1000)

  async function openTv(): Promise<void> {
    let features = 'popup,width=1280,height=720'
    try {
      // With permission, Chrome tells us where the second display is, and the window opens there.
      const details = await window.getScreenDetails?.()
      const other = details?.screens.find((screen) => screen !== details.currentScreen)
      if (other) {
        features = `popup,left=${other.availLeft},top=${other.availTop},width=${other.availWidth},height=${other.availHeight}`
      }
    } catch {
      // Permission refused: the window opens on this display, and the user moves it.
    }
    const openedAt = performance.now()
    const opened = window.open('/output.html', 'rave-output', features)
    showFault(opened ? '' : 'The browser blocked the TV window. Click "Open TV window" again.')
    // A window that opened in another browser cannot hear this one. This happens when this page is not in Chrome.
    window.setTimeout(() => {
      if (tvSeenAt < openedAt) showFault(TV_NOT_LINKED)
    }, TV_MUST_ANSWER_MS)
  }

  async function openChapterOne(): Promise<void> {
    let features = 'popup,width=1280,height=720'
    try {
      const details = await window.getScreenDetails?.()
      const other = details?.screens.find((screen) => screen !== details.currentScreen)
      if (other)
        features = `popup,left=${other.availLeft},top=${other.availTop},width=${other.availWidth},height=${other.availHeight}`
    } catch {
      // Permission refused: the window opens on this display, and the user moves it.
    }
    const opened = window.open('/shows/prove-you-exist-tuesday/chapter-one/index.html', 'rave-output', features)
    showFault(opened ? '' : 'The browser blocked the dream walkthrough. Click "Open Chapter One on TV" again.')
  }

  // The address of the remote page, for a phone on the same network. The server knows the address of this computer.
  const remoteBox = el('div', 'remote-link hidden')
  remoteBox.title = 'Open this address on a phone or a second laptop on the same network.'
  void fetch('/live/address')
    .then((response) => response.json() as Promise<string[]>)
    .then((addresses) => {
      if (addresses.length === 0) return
      remoteBox.textContent = `Remote: ${addresses.join(' · ').replaceAll('http://', '')}`
      remoteBox.classList.remove('hidden')
    })
    .catch(() => undefined)

  const header = el(
    'header',
    'top',
    el('h1', '', 'XP Scapes'),
    transport,
    el('div', 'slots', el('span', 'slider-label', 'Pattern'), ...slotButtons),
    el(
      'div',
      'tv',
      button(
        'Open TV window',
        'tv-open',
        'Opens the window for the TV. Click in it for full screen.',
        () => void openTv(),
      ),
      button(
        'Open Chapter One on TV',
        'tv-open',
        'Opens Mara’s dream walkthrough on the TV display.',
        () => void openChapterOne(),
      ),
      tvStatus,
    ),
    remoteBox,
  )

  // ------------------------------------------------------------------ sequencer

  const drumCells = new Map<Drum, HTMLButtonElement[]>()
  /** For each roll: one list of step cells for each scale degree. */
  const rollCells = new Map<Roll, HTMLButtonElement[][]>()
  const columns: HTMLButtonElement[][] = Array.from({ length: STEPS }, () => [])
  const muteButtons = new Map<Track, HTMLButtonElement>()
  const noteNames = new Map<Roll, HTMLElement[]>()

  /** What a drag over the grid does. It starts on a press and stops when the button comes up. */
  let paint: { track: Track; on: boolean } | null = null
  window.addEventListener('pointerup', () => (paint = null))

  /** Writes the row of a track to the show, with one step changed. A rule becomes a row of steps. */
  function setStep(track: Track, step: number, value: number): void {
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
    muteButtons.set(track, mute)
    const levelName = `level/${fileOf(track)}`
    const level = el('input', 'level')
    level.type = 'range'
    level.min = '0'
    level.max = '1'
    level.step = '0.01'
    level.title = `Loudness of ${TRACK_LABELS[track]}\nEntry: ${levelName}`
    level.addEventListener('input', () => env.set(levelName, showNumber(Number(level.value))))
    refreshers.push(() => {
      level.value = String(env.number(levelName, signals, 0))
    })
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
    for (const [track, node] of muteButtons) node.classList.toggle('muted', sound.mutes[track])
    paintSlots()
  }

  let playhead = -1
  function showPlayhead(step: number): void {
    if (playhead >= 0) for (const cell of columns[playhead]!) cell.classList.remove('now')
    playhead = step
    if (playhead >= 0) for (const cell of columns[playhead]!) cell.classList.add('now')
  }
  driver.onStep = (step) => {
    if (playing) showPlayhead(step % STEPS)
  }

  // One row for each sample player: an entry under `play/`. A new file gives a new row.
  const playerBox = el('div', 'players')
  const soundSelect = el('select', 'code-file')
  soundSelect.title = 'A sound file of the show'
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
    'To use a sample, put a .wav, .mp3, .ogg, .flac or .m4a file in the folder live/assets.',
  )
  let playerRows = new Map<string, { cells: HTMLButtonElement[]; mute: HTMLButtonElement; level: HTMLInputElement }>()
  let playersKey = ''
  let paintPlayer: { name: string; on: boolean } | null = null
  window.addEventListener('pointerup', () => (paintPlayer = null))

  const stepsOf = (name: string): boolean[] => {
    const player = readPlayer(env, name)
    return player ? playerSteps(player, { signals, lookup: env.form }) : []
  }

  /** Writes the row of a player to the show, with one step changed. A rule becomes a row of steps. */
  function setPlayerStep(name: string, step: number, on: boolean): void {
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
    level.title = `Loudness of ${leaf(name)}\nEntry: ${levelName}`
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
    level.title = `Loudness of ${leaf(name)}\nEntry: ${levelName}`
    level.addEventListener('input', () => env.set(levelName, showNumber(Number(level.value))))
    const cells = Array.from({ length: STEPS }, (_, step) =>
      el('span', step % 4 === 0 ? 'cell beat show' : 'cell show'),
    )
    bandRows.set(name, { cells, mute, level })
    const open = button('✎', 'tool', 'Open this instrument in the code box', () => openEntry(name))
    return el(
      'div',
      'row',
      el('div', 'track-head', mute, level),
      el('div', 'steps', ...cells),
      el('div', 'track-tools', open),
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
        cell.classList.toggle('now', playing && step === playhead)
      })
      row.mute.classList.toggle('muted', env.number(`mute/${name}`, signals, 0) > 0.5)
      row.mute.classList.toggle('resting', !plays)
      row.level.value = String(env.number(`level/${name}`, signals, 1))
    }
  }

  // The seven fixed tracks of the first shows. A show with no entry under `pattern/` does not show them.
  const classic = el(
    'div',
    'classic',
    el('h2', '', 'Drums'),
    ...DRUMS.map(drumRow),
    el('h2', '', 'Bass'),
    rollBlock('bass'),
    el('h2', '', 'Lyre'),
    rollBlock('lyre'),
  )

  const sequencer = el(
    'section',
    'sequencer panel',
    bandTitle,
    bandBox,
    classic,
    el('h2', '', 'Samples'),
    playerBox,
    addBar,
    noSounds,
  )

  // ------------------------------------------------------------------ picture

  const preview = el('canvas', 'preview')
  const previewFault = el('div', 'preview-fault')

  function nextScene(): void {
    const scenes = env.names('scene')
    if (scenes.length === 0) return
    env.set('scene', scenes[(scenes.indexOf(env.word('scene', '')) + 1) % scenes.length]!)
  }

  // One button for each entry under `scene/` and one for each under `palette/`. A new file gives a new button.
  const sceneBox = el('div', 'choices')
  const paletteBox = el('div', 'choices swatches')
  let choicesKey = ''
  function paintChoices(): void {
    const scenes = env.names('scene')
    const palettes = env.names('palette')
    const key = [...scenes, ...palettes.map((name) => name + env.text(name))].join('|')
    if (key !== choicesKey) {
      choicesKey = key
      sceneBox.replaceChildren(
        ...scenes.map((name, i) =>
          button(leaf(name), 'choice', `Show the scene ${leaf(name)}${i < 9 ? ` (key ${i + 1})` : ''}`, () =>
            env.set('scene', name),
          ),
        ),
      )
      paletteBox.replaceChildren(
        ...palettes.map((name) => {
          const node = button('', 'swatch', leaf(name), () => env.set('look/palette', leaf(name)))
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
  }
  const blackoutButton = button('Blackout', 'choice', 'Fade the TV to black, and back (key B)', () =>
    setFx({ blackout: !fx.blackout }),
  )
  const strobeButton = el('button', 'choice', 'Strobe')
  strobeButton.type = 'button'
  strobeButton.title = 'Hold for a strobe light (hold key S)'
  strobeButton.addEventListener('pointerdown', () => setFx({ strobe: true }))
  for (const name of ['pointerup', 'pointerleave', 'pointercancel'] as const) {
    strobeButton.addEventListener(name, () => fx.strobe && setFx({ strobe: false }))
  }

  const autoSelect = select(
    'Go to the next scene after this many bars. Entry: look/auto',
    [0, 4, 8, 16, 32].map((value) => ({ value, label: value === 0 ? 'Off' : `${value} bars` })),
    () => Math.round(env.number('look/auto', signals, 0)),
    (value) => env.set('look/auto', String(value)),
  )
  refreshers.push(autoSelect.refresh)

  const lookSliders = el('div', 'sliders')
  bound(lookSliders, 'look/intensity', 'Intensity', 'How bright and strong the picture is')
  bound(lookSliders, 'look/mist', 'Mist', 'How much mist lies over the floor, and how much steam is in the air')
  bound(lookSliders, 'look/columns', 'Columns', 'Marble columns at the sides of the picture. Fully left is none.')
  bound(lookSliders, 'look/warp', 'Warp', 'How much the bass bends the picture')
  bound(lookSliders, 'look/speed', 'Speed', 'How fast the picture moves')
  bound(lookSliders, 'look/flash', 'Kick flash', 'How much each kick lights the picture')
  bound(
    lookSliders,
    'look/delay',
    'Sync delay',
    'Makes the picture wait, when the sound gets to the speakers late (AirPlay, Bluetooth)',
    { max: 2500, step: 10, format: (v) => `${Math.round(v)} ms` },
  )

  const picture = el(
    'section',
    'visuals panel',
    el('h2', '', 'Picture'),
    el('div', 'preview-box', preview, previewFault),
    sceneBox,
    paletteBox,
    lookSliders,
    el(
      'div',
      'choices',
      strobeButton,
      blackoutButton,
      el('label', 'pick', el('span', 'slider-label', 'Auto scene'), autoSelect.node),
    ),
  )

  // ------------------------------------------------------------------ sound

  const soundSliders = el('div', 'sliders')
  bound(soundSliders, 'sound/filter', 'Filter', 'Closes the sound down to the low frequencies. Fully right is open.')
  bound(soundSliders, 'sound/reverb', 'Bath hall', 'The echo of the stone room')
  bound(soundSliders, 'sound/echo', 'Echo', 'Repeats of the lyre, the cymbala and the clap')
  bound(soundSliders, 'sound/drive', 'Drive', 'Makes the mix louder and rougher')
  bound(soundSliders, 'sound/pump', 'Pump', 'How much the bass and the room get quiet on each kick')
  bound(soundSliders, 'sound/pad', 'Air', 'The slow chord under the music')
  bound(soundSliders, 'sound/basstone', 'Bass tone', 'Dark and round on the left, bright and sharp on the right')
  bound(soundSliders, 'sound/kickdepth', 'Kick depth', 'A longer and lower kick')
  bound(soundSliders, 'sound/volume', 'Volume', 'The loudness of everything')

  const soundPanel = el(
    'section',
    'sound panel',
    el('h2', '', 'Sound'),
    soundSliders,
    button('Reset all', 'tool wide', 'Puts the starter show back: each pattern, each control and the picture', () => {
      if (confirm('Put the starter show back? This removes each change in the folder "live".')) void env.reset()
    }),
  )

  // ------------------------------------------------------------------ code

  let openName = 'picture'
  const fileSelect = el('select', 'code-file')
  fileSelect.title = 'The entry of the show that the box below shows'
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
    openName = name
    codeText.blur()
    paintCode()
  }
  fileSelect.addEventListener('change', () => openEntry(fileSelect.value))
  codeText.addEventListener('input', () => {
    clearTimeout(codeTimer)
    const name = openName
    codeTimer = window.setTimeout(() => env.set(name, codeText.value), CODE_APPLIES_AFTER_MS)
  })
  codeText.addEventListener('blur', paintCode)

  const code = el(
    'section',
    'code panel',
    el('h2', '', 'Code'),
    el(
      'div',
      'code-bar',
      fileSelect,
      button('New', 'tool wide', 'Make a new entry of the show', () => {
        const name = prompt('The name of the new entry, for example: scene/temple')?.trim().toLowerCase()
        if (!name) return
        if (!ENTRY_NAME.test(name))
          return showFault(`"${name}" is not a name. Use small letters, numbers, "-" and "/".`)
        if (env.text(name) === undefined) env.set(name, name.startsWith('scene/') ? '(garden)' : '0')
        openEntry(name)
      }),
      button('Delete', 'tool wide', 'Delete the entry that shows', () => {
        if (openName && confirm(`Delete the entry "${openName}"?`)) env.remove(openName)
      }),
    ),
    codeText,
    codeFault,
    faultList,
    el(
      'div',
      'code-help',
      `Layers: ${LAYER_NAMES.join(' ')}`,
      el('br'),
      `Music: ${Object.keys(SIGNALS).join(' ')}`,
      el('br'),
      'Place in a layer: x y r a · In a pattern: step · Any entry by its name: look/mist',
    ),
  )

  // ------------------------------------------------------------------ page

  function refreshAll(): void {
    applySound(signals)
    for (const refresh of refreshers) refresh()
    paintGrid()
    paintPlayers()
    paintBand()
    classic.classList.toggle('hidden', env.names('pattern').length === 0)
    paintNoteNames()
    paintChoices()
    paintTransport()
    paintTvStatus()
    paintCode()
  }

  app.append(
    header,
    faultBox,
    el('main', '', el('div', 'side', sequencer, code), el('div', 'side', picture, soundPanel)),
    el(
      'footer',
      'help',
      'Space: play or stop · 1 to 9: scene · B: blackout · hold S: strobe · hold R: rise, let go for the drop · drag over the grid to draw',
    ),
  )
  refreshAll()

  // One repaint for a group of changes: a reset sends each entry.
  let repaint = false
  env.onChange(() => {
    if (repaint) return
    repaint = true
    requestAnimationFrame(() => {
      repaint = false
      refreshAll()
    })
  })
  setInterval(() => {
    if (!repaint) for (const refresh of refreshers) refresh()
  }, COMPUTED_SHOWS_EVERY_MS)

  void runPicture(preview, env, driver, (message) => (previewFault.textContent = message))

  window.addEventListener('keydown', (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return
    const target = event.target
    if (target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement) return
    if (event.code === 'Space') {
      event.preventDefault()
      // A button with focus would also fire on Space. Take the focus away first.
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      togglePlay()
    } else if (event.key.length === 1 && event.key >= '1' && event.key <= '9') {
      const name = env.names('scene')[Number(event.key) - 1]
      if (name) env.set('scene', name)
    } else if (event.key === 'b' || event.key === 'B') {
      setFx({ blackout: !fx.blackout })
    } else if (event.key === 's' || event.key === 'S') {
      setFx({ strobe: true })
    } else if (event.key === 'r' || event.key === 'R') {
      setRise(true)
    }
  })
  window.addEventListener('keyup', (event) => {
    if ((event.key === 's' || event.key === 'S') && fx.strobe) setFx({ strobe: false })
    if (event.key === 'r' || event.key === 'R') setRise(false)
  })

  // The loudness of the mix, for the picture. It runs on each frame of this window.
  function sendLevels(): void {
    if (engine) emit({ type: 'levels', ...engine.levels() })
    requestAnimationFrame(sendLevels)
  }
  requestAnimationFrame(sendLevels)

  // The music stops when the control window closes, so the TV must know.
  window.addEventListener('pagehide', () => bus.send({ type: 'transport', playing: false, bpm: sound.bpm }))
}

start().catch((error: unknown) => {
  app.append(el('div', 'fault', error instanceof Error ? error.message : String(error)))
})
