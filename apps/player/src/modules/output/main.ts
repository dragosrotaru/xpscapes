import { LiveEnv } from '../studio/live/env.ts'
import { pageSource } from '@xpscapes/scape-core/scape/source'
import { openBus } from '../../lib/bus.ts'
import { canFullScreen, isFullScreen, toggleFullScreen } from '../studio/control/fullscreen.ts'
import { VisualDriver } from '../visual/driver.ts'
import { runPicture } from '../visual/picture.ts'
import { parseOutputParams } from './_domain/outputs.ts'

/** External display output window. Renders the active Scape at native display DPI (or optional ?maxw cap). */

const HELLO_EVERY_MS = 2000
const HINT_SHOWS_MS = 6000
const POINTER_HIDES_MS = 2000
const IDENTIFY_DEFAULT_MS = 3000

const outputConfig = parseOutputParams(location.search)
const outId = outputConfig.id
const outLabel = outputConfig.label
const entryName = outputConfig.entry
const maxWidth = outputConfig.maxWidth
document.title = `XP Scapes · ${outLabel}`

const canvas = document.querySelector<HTMLCanvasElement>('#stage')!
const note = document.querySelector<HTMLDivElement>('#note')!
const identifyBadge = document.querySelector<HTMLDivElement>('#identify')
const fsButton = document.querySelector<HTMLButtonElement>('#fs-btn')

const fullScreenRoot = document.documentElement
const fullScreenSupported = canFullScreen(fullScreenRoot)

let fault = ''
let heardControl = false
let hintUntil = performance.now() + HINT_SHOWS_MS
let identifyTimer = 0
let sendHelloNow: (() => void) | null = null

function updateFullScreenButton(): void {
  if (!fsButton) return
  if (!fullScreenSupported) {
    fsButton.classList.add('hidden')
    return
  }
  fsButton.classList.remove('hidden')
  const active = isFullScreen(fullScreenRoot)
  fsButton.textContent = active ? 'Exit full screen' : 'Full screen'
}

function showNote(): void {
  let text = ''
  if (fault) text = fault
  else if (!heardControl) {
    text = `No studio control window found. Open "${outLabel}" from the Studio in the same browser.`
  } else if (fullScreenSupported && !isFullScreen(fullScreenRoot) && performance.now() < hintUntil) {
    text = 'Double-click or press F for full screen'
  }
  note.textContent = text
  note.classList.toggle('hidden', text === '')
  updateFullScreenButton()
}

function flashIdentify(label = outLabel, durationMs = IDENTIFY_DEFAULT_MS): void {
  if (!identifyBadge) return
  const dpr = window.devicePixelRatio || 1
  const nativeW = Math.round(window.innerWidth * dpr)
  const nativeH = Math.round(window.innerHeight * dpr)
  const renderW = canvas.width || nativeW
  const renderH = canvas.height || nativeH
  const resInfo =
    renderW === nativeW && renderH === nativeH
      ? `${nativeW}×${nativeH}`
      : `${renderW}×${renderH} (display ${nativeW}×${nativeH})`
  identifyBadge.textContent = `${label} · ${resInfo}`
  identifyBadge.classList.remove('hidden')
  clearTimeout(identifyTimer)
  identifyTimer = window.setTimeout(
    () => {
      identifyBadge.classList.add('hidden')
    },
    Math.max(500, durationMs),
  )
}

setInterval(showNote, 500)
showNote()

async function start(): Promise<void> {
  const env = await LiveEnv.connect(pageSource())
  const driver = new VisualDriver(env)
  const bus = openBus((message) => {
    if (message.type !== 'hello') heardControl = true
    if (message.type === 'entry') {
      env.applyTransient(message.name, message.text, { version: message.version, at: message.at })
      return
    }
    if (message.type === 'session') {
      env.applySessionTransient(message.name, message.value)
      return
    }
    if (message.type === 'signals') {
      env.applyLiveSignals(message.values, message.replace)
      return
    }
    if (message.type === 'identify') {
      if (!message.out || message.out === outId) {
        flashIdentify(message.label || outLabel, message.durationMs)
      }
      return
    }
    if (message.type === 'fullscreen') {
      if (!message.out || message.out === outId) {
        void toggleFullScreen(fullScreenRoot).then((ok) => {
          if (!ok) {
            hintUntil = performance.now() + HINT_SHOWS_MS
            document.body.classList.remove('idle')
            showNote()
          }
        })
      }
      return
    }
    if (message.type === 'close') {
      if (message.out === outId) window.close()
      return
    }
    driver.handle(message)
  })
  // The control window answers each hello with complete state, and tracks live FPS and native pixel dimensions.
  const hello = (): void => {
    const dpr = window.devicePixelRatio || 1
    bus.send({
      type: 'hello',
      frames: driver.frames,
      hits: driver.hits,
      out: outId,
      label: outLabel,
      width: canvas.width || Math.round(window.innerWidth * dpr),
      height: canvas.height || Math.round(window.innerHeight * dpr),
      fullscreen: isFullScreen(fullScreenRoot),
    })
    driver.frames = 0
    driver.hits = 0
  }
  sendHelloNow = hello
  hello()
  setInterval(hello, HELLO_EVERY_MS)
  await runPicture(
    canvas,
    env,
    driver,
    (message) => {
      fault = message
      showNote()
    },
    { maxWidth, entry: entryName },
  )
}
start().catch((error: unknown) => {
  fault = error instanceof Error ? error.message : String(error)
  showNote()
})

// Never toggle fullscreen on single click (focusing an external monitor window must never drop fullscreen).
canvas.addEventListener('dblclick', () => {
  void toggleFullScreen(fullScreenRoot)
})
fsButton?.addEventListener('click', (event) => {
  event.stopPropagation()
  void toggleFullScreen(fullScreenRoot)
})
window.addEventListener('keydown', (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return
  if (event.key === 'f' || event.key === 'F') {
    event.preventDefault()
    void toggleFullScreen(fullScreenRoot)
  }
})
const onFullScreenChange = (): void => {
  showNote()
  sendHelloNow?.()
}
document.addEventListener('fullscreenchange', onFullScreenChange)
document.addEventListener('webkitfullscreenchange', onFullScreenChange)

let pointerTimer = 0
function wakePointer(): void {
  document.body.classList.remove('idle')
  clearTimeout(pointerTimer)
  pointerTimer = window.setTimeout(() => document.body.classList.add('idle'), POINTER_HIDES_MS)
}
window.addEventListener('pointermove', wakePointer)
wakePointer()

// Keeps the display on. The browser drops the lock when the window hides, so ask again when it shows.
async function keepAwake(): Promise<void> {
  try {
    if (document.visibilityState === 'visible') await navigator.wakeLock?.request('screen')
  } catch {
    // The lock is refused on battery saver. The picture works without it.
  }
}
document.addEventListener('visibilitychange', () => void keepAwake())
void keepAwake()
