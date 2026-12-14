import './style.css'
import { button, el } from '../control/ui'
import { BAND } from '../live/band'
import { LiveEnv } from '../live/env'
import { PLAYERS } from '../live/players'
import { fileOf } from '../live/sound'
import { showNumber } from '../lisp/parse'
import { TRACK_LABELS, TRACKS } from '../shared/state'

/**
 * The remote: a page for a phone or a second laptop on the same network.
 * It changes the show that plays on the main computer through the same entries as the control window.
 * It makes no sound and draws no picture, and it has no code box and no reset.
 */

/** The picture controls, in the order of the page. A control shows only when the show has its entry. */
const LOOKS: readonly { name: string; label: string }[] = [
  { name: 'look/intensity', label: 'Intensity' },
  { name: 'look/colour', label: 'Colour' },
  { name: 'look/speed', label: 'Speed' },
  { name: 'look/warp', label: 'Warp' },
  { name: 'look/flash', label: 'Kick flash' },
  { name: 'look/mist', label: 'Mist' },
  { name: 'look/columns', label: 'Columns' },
]

const RETRY_AFTER_MS = 3000

/** The last word of an entry name, as a label: `scene/hat-fast` gives `hat fast`. */
function label(name: string): string {
  return name.slice(name.lastIndexOf('/') + 1).replaceAll('-', ' ')
}

/**
 * The value of an entry that holds one number. An absent entry gives `fallback`.
 * `undefined` means that a form computes the entry: the song owns it, and the remote must not replace the form.
 */
function plain(env: LiveEnv, name: string, fallback: number): number | undefined {
  const form = env.form(name)
  if (form === undefined) return fallback
  return typeof form === 'number' ? form : undefined
}

type Part = { node: HTMLElement; refresh: () => void }

type DialOptions = {
  name: string
  label: string
  fallback: number
  min?: number
  max?: number
  step?: number
  format?: (value: number) => string
}

/** A large slider for one number entry. A computed entry shows as locked. */
function dial(env: LiveEnv, options: DialOptions): Part {
  const { name, fallback, min = 0, max = 1, step = 0.01, format = (v) => `${Math.round(v * 100)}` } = options
  const input = el('input')
  input.type = 'range'
  input.min = String(min)
  input.max = String(max)
  input.step = String(step)
  const value = el('span', 'dial-value')
  let held = false
  input.addEventListener('pointerdown', () => (held = true))
  for (const end of ['pointerup', 'pointercancel', 'blur']) input.addEventListener(end, () => (held = false))
  input.addEventListener('input', () => {
    env.set(name, showNumber(Number(input.value)))
    value.textContent = format(Number(input.value))
  })
  const node = el('label', 'dial', el('span', 'dial-label', options.label), input, value)
  const refresh = (): void => {
    const now = plain(env, name, fallback)
    node.classList.toggle('locked', now === undefined)
    input.disabled = now === undefined
    if (now === undefined) {
      value.textContent = 'song'
      return
    }
    // A slider that a finger holds keeps its place: a change from another device must not pull it away.
    if (held) return
    input.value = String(now)
    value.textContent = format(now)
  }
  refresh()
  return { node, refresh }
}

/** One instrument of the music: a button that mutes it and a slider for its loudness. */
function mixerRow(env: LiveEnv, name: string, text: string): Part {
  const muteName = `mute/${name}`
  const mute = button(text, 'mute', '', () => {
    const now = plain(env, muteName, 0)
    if (now !== undefined) env.set(muteName, now > 0.5 ? '0' : '1')
  })
  const level = dial(env, { name: `level/${name}`, label: '', fallback: 1 })
  const node = el('div', 'mixer-row', mute, level.node)
  const refresh = (): void => {
    const now = plain(env, muteName, 0)
    mute.disabled = now === undefined
    mute.classList.toggle('muted', now !== undefined && now > 0.5)
    level.refresh()
  }
  refresh()
  return { node, refresh }
}

/** The instruments of the show: the band, the sample players, and the seven tracks of a show with patterns. */
function mixerNames(env: LiveEnv): { name: string; text: string }[] {
  const classic = env.names('pattern').length > 0
  return [
    ...env.names(BAND).map((name) => ({ name, text: label(name) })),
    ...(classic ? TRACKS.map((track) => ({ name: fileOf(track), text: TRACK_LABELS[track] })) : []),
    ...env.names(PLAYERS).map((name) => ({ name, text: label(name) })),
  ]
}

function section(title: string, ...children: Node[]): HTMLElement {
  return el('section', '', el('h2', '', title), ...children)
}

function run(env: LiveEnv, app: HTMLElement): void {
  const linkBox = el('div', 'notice hidden', 'No link to the show. The page starts again when the link is back.')
  const sceneBox = el('div', 'scenes')
  const paletteBox = el('div', 'palettes')
  const lookBox = el('div', 'dials')
  const mixerBox = el('div', 'mixer')
  const tempo = dial(env, {
    name: 'tempo',
    label: 'Tempo',
    fallback: 126,
    min: 90,
    max: 180,
    step: 1,
    format: (v) => `${Math.round(v)}`,
  })
  const sceneSection = section('Scene', sceneBox)
  const paletteSection = section('Colours', paletteBox)
  const lookSection = section('Picture', lookBox)
  const musicSection = section('Music', el('div', 'dials', tempo.node), mixerBox)
  app.replaceChildren(
    el('header', '', el('h1', '', 'XP Scapes')),
    linkBox,
    sceneSection,
    paletteSection,
    lookSection,
    musicSection,
  )

  let parts: Part[] = []
  let shape = ''

  /** Makes the buttons and the sliders again when the show has other scenes, palettes, controls or instruments. */
  function build(): void {
    const scenes = env.names('scene')
    const palettes = env.names('palette')
    const looks = LOOKS.filter((look) => env.form(look.name) !== undefined)
    const mixer = mixerNames(env)
    const now = JSON.stringify([scenes, palettes.map((name) => [name, env.text(name)]), looks, mixer])
    if (now === shape) return
    shape = now
    parts = [tempo]

    sceneBox.replaceChildren(
      ...scenes.map((name) => {
        const node = button(label(name), 'scene', '', () => env.set('scene', name))
        parts.push({ node, refresh: () => node.classList.toggle('on', env.word('scene', '') === name) })
        return node
      }),
    )
    paletteBox.replaceChildren(
      ...palettes.map((name) => {
        const word = name.slice(name.lastIndexOf('/') + 1)
        const node = button(label(name), 'palette', '', () => env.set('look/palette', word))
        const colors = env.texts4(name)
        if (colors) {
          node.style.background = `linear-gradient(135deg, ${colors[1]} 0 50%, ${colors[2]} 50% 80%, ${colors[3]} 80%)`
        }
        parts.push({ node, refresh: () => node.classList.toggle('on', env.word('look/palette', '') === word) })
        return node
      }),
    )
    const dials = looks.map((look) => dial(env, { ...look, fallback: 0 }))
    lookBox.replaceChildren(...dials.map((part) => part.node))
    const rows = mixer.map((item) => mixerRow(env, item.name, item.text))
    mixerBox.replaceChildren(...rows.map((part) => part.node))
    parts.push(...dials, ...rows)

    sceneSection.classList.toggle('hidden', scenes.length === 0)
    paletteSection.classList.toggle('hidden', palettes.length === 0)
    lookSection.classList.toggle('hidden', looks.length === 0)
  }

  let frame = 0
  function paint(): void {
    frame = 0
    build()
    for (const part of parts) part.refresh()
  }
  // Many entries can change in one moment (a new scene of the song, a slider on another device): one paint shows all.
  env.onChange(() => {
    if (!frame) frame = requestAnimationFrame(paint)
  })

  let dropped = false
  env.onLink((up) => {
    // The changes that the page did not get while the link was down are lost, so the page reads the show again.
    if (up && dropped) location.reload()
    if (!up) dropped = true
    linkBox.classList.toggle('hidden', up)
  })

  paint()
}

async function start(): Promise<void> {
  const app = document.querySelector<HTMLElement>('#app')
  if (!app) return
  try {
    run(await LiveEnv.connect(), app)
  } catch {
    app.replaceChildren(
      el('header', '', el('h1', '', 'XP Scapes')),
      el('div', 'notice', 'The show does not answer. This page tries again each 3 seconds.'),
    )
    setTimeout(() => void start(), RETRY_AFTER_MS)
  }
}

void start()
