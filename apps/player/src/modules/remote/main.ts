import '../studio/control/board.css'
import './style.css'
import { button, el } from '../studio/control/ui.ts'
import { board } from '../studio/control/board.ts'
import { surfaceOf } from '../studio/control/surface.ts'
import { LiveEnv } from '../studio/live/env.ts'
import { pageSource } from '@xpscapes/scape-core/scape/source'
import { slotOf, fileOf } from '../studio/live/sound.ts'
import { showNumber } from '@xpscapes/scape-core/lisp/parse'
import { TRACK_LABELS, SLOT_NAMES } from '@xpscapes/scape-core/scape/state'

/**
 * The remote: a page for a phone or a second laptop on the same network.
 * It changes the Scape that plays on the main computer through the same entries as the control window.
 * It makes no sound and draws no picture, and it has no code box.
 */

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
  const level = dial(env, { name: `level/${name}`, label: text, fallback: name.includes('/') ? 1 : 0.6 })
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

function section(title: string, ...children: Node[]): HTMLElement {
  return el('section', '', el('h2', '', title), ...children)
}

function run(env: LiveEnv, app: HTMLElement): void {
  const linkBox = el('div', 'notice hidden', 'No link to the Scape. The page starts again when the link is back.')
  const sceneBox = el('div', 'scenes')
  const paletteBox = el('div', 'palettes')
  const controls = board(env)
  const mixerBox = el('div', 'mixer')
  const slots = el('div', 'scenes')
  const sceneSection = section('Scene', sceneBox)
  const paletteSection = section('Colours', paletteBox)
  const musicSection = section('Mixer', slots, mixerBox)
  app.replaceChildren(
    el('header', '', el('h1', '', env.title)),
    linkBox,
    controls.transport,
    sceneSection,
    paletteSection,
    musicSection,
    controls.rails,
    controls.node,
  )

  let parts: Part[] = []
  let shape = ''

  /** Makes the buttons and the sliders again when the Scape has other scenes, palettes, controls or instruments. */
  function build(): void {
    const surface = surfaceOf(env, slotOf(env, {}))
    controls.refresh(surface)
    const { scenes, palettes, tracks, band, players } = surface
    const mixer = [
      ...[...band, ...players].map((name) => ({ name, text: label(name) })),
      ...tracks.map((track) => ({ name: fileOf(track), text: TRACK_LABELS[track] })),
    ]
    const now = JSON.stringify([scenes, palettes.map((n) => env.text(n)), mixer, surface.slots, surface.picture])
    if (now === shape) return
    shape = now
    parts = []
    slots.replaceChildren(
      ...surface.slots.map((i) => {
        const node = button(SLOT_NAMES[i - 1]!, 'scene', 'Select pattern ' + i, () => env.set('slot', String(i)))
        parts.push({ node, refresh: () => node.classList.toggle('on', slotOf(env, {}) === i) })
        return node
      }),
    )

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
    const rows = mixer.map((item) => mixerRow(env, item.name, item.text))
    mixerBox.replaceChildren(...rows.map((part) => part.node))
    parts.push(...rows)

    sceneSection.classList.toggle('hidden', !surface.picture || scenes.length === 0)
    paletteSection.classList.toggle('hidden', !surface.picture || palettes.length === 0)
    musicSection.classList.toggle('hidden', !mixer.length && !surface.slots.length)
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
    // The changes that the page did not get while the link was down are lost, so the page reads the Scape again.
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
    run(await LiveEnv.connect(pageSource()), app)
  } catch {
    app.replaceChildren(
      el('header', '', el('h1', '', 'XP Scapes')),
      el('div', 'notice', 'The Scape does not answer. This page tries again each 3 seconds.'),
    )
    setTimeout(() => void start(), RETRY_AFTER_MS)
  }
}

void start()
