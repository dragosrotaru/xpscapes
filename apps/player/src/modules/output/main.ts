import { LiveEnv } from '../studio/live/env.ts'
import { pageSource } from '@xpscapes/scape-core/scape/source'
import { openBus } from '../../lib/bus.ts'
import { VisualDriver } from '../visual/driver.ts'
import { runPicture } from '../visual/picture.ts'

/** The TV window. It draws the picture of the Scape, moved by what the control window sends. It has no controls. */

const HELLO_EVERY_MS = 2000
const HINT_SHOWS_MS = 6000
const POINTER_HIDES_MS = 2000
const OUTPUT_ID = /^[a-z0-9][a-z0-9_-]*$/

const params = new URLSearchParams(location.search)
const rawOut = params.get('out')?.trim().toLowerCase() ?? ''
const outId = OUTPUT_ID.test(rawOut) ? rawOut : 'tv'
const entryName = rawOut && OUTPUT_ID.test(rawOut) ? `output/${rawOut}` : undefined
const rawMaxW = Number(params.get('maxw'))
const maxWidth = Number.isFinite(rawMaxW) && rawMaxW >= 160 ? Math.round(rawMaxW) : undefined
if (rawOut && OUTPUT_ID.test(rawOut)) document.title = `XP Scapes: ${rawOut.toUpperCase()}`

const canvas = document.querySelector<HTMLCanvasElement>('#stage')!
const note = document.querySelector<HTMLDivElement>('#note')!

let fault = ''
let heardControl = false
const hintUntil = performance.now() + HINT_SHOWS_MS

function showNote(): void {
  let text = ''
  if (fault) text = fault
  else if (!heardControl) {
    text = `No control window found. Open this ${outId.toUpperCase()} window from the studio in the same browser (Chrome).`
  } else if (!document.fullscreenElement && performance.now() < hintUntil) text = 'Click or press F for full screen'
  note.textContent = text
  note.classList.toggle('hidden', text === '')
}
setInterval(showNote, 500)
showNote()

async function start(): Promise<void> {
  const env = await LiveEnv.connect(pageSource())
  const driver = new VisualDriver(env)
  const bus = openBus((message) => {
    if (message.type !== 'hello') heardControl = true
    if (message.type === 'entry') {
      env.applyTransient(message.name, message.text)
      return
    }
    driver.handle(message)
  })
  // The control window answers each hello with the transport, and uses it to show that each output works.
  const hello = (): void => {
    bus.send({ type: 'hello', frames: driver.frames, hits: driver.hits, out: outId })
    driver.frames = 0
    driver.hits = 0
  }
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

function toggleFullScreen(): void {
  if (document.fullscreenElement) void document.exitFullscreen()
  else void document.documentElement.requestFullscreen()
}
window.addEventListener('click', toggleFullScreen)
window.addEventListener('keydown', (event) => {
  if (event.key === 'f' || event.key === 'F') toggleFullScreen()
})
document.addEventListener('fullscreenchange', showNote)

let pointerTimer = 0
window.addEventListener('pointermove', () => {
  document.body.classList.remove('idle')
  clearTimeout(pointerTimer)
  pointerTimer = window.setTimeout(() => document.body.classList.add('idle'), POINTER_HIDES_MS)
})

// Keeps the display on. The browser drops the lock when the window hides, so ask again when it shows.
async function keepAwake(): Promise<void> {
  try {
    if (document.visibilityState === 'visible') await navigator.wakeLock.request('screen')
  } catch {
    // The lock is refused on battery saver. The picture works without it.
  }
}
document.addEventListener('visibilitychange', () => void keepAwake())
void keepAwake()
