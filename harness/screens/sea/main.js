import { renderer } from './render.js'
import { bars, cues, player } from './music.js'
const $ = (s) => document.querySelector(s)
const seek = $('#seek'),
  button = $('#play'),
  status = $('#status')
const url = new URLSearchParams(location.search)
const tv = url.has('tv'),
  still = url.has('bar')
const link = new BroadcastChannel('inner-sea')
const native = new BroadcastChannel('rave')
let bar = Number(url.get('bar') || 0),
  playing = false,
  local = false,
  following = false,
  anchor = null,
  frames = 0,
  hide,
  blackout = false
let seed = Number(url.get('seed')) || Math.random() * 80
const queue = [],
  values = { kick: 0, crack: 0, metal: 0, sub: 0, chord: 0, spark: 0 }
const hits = {
  'band/heart': 'kick',
  'band/arrival': 'kick',
  'band/fracture': 'crack',
  'band/dust': 'metal',
  'band/star': 'spark',
  'band/glass': 'spark',
  'band/vault': 'chord',
  'band/breath': 'chord',
}
const playerHere = player((message) => {
  queue.push(message)
  link.postMessage(message)
  if (document.hidden && message.type === 'step')
    link.postMessage({ type: 'levels', low: playerHere.levels()?.low ?? 0 })
})
const names = {
  inhale: 'The Breath',
  nave: 'The Cathedral',
  engine: 'The Machine',
  fall: 'The Descent',
  bloom: 'The Bloom',
  tide: 'The Ocean',
  exhale: 'The Breath',
}
function fail(e) {
  status.textContent = e.message || String(e)
  console.error(e)
}
window.addEventListener('error', (e) => fail(e.error || e.message))
function ui() {
  button.textContent = playing ? 'Ⅱ' : '▶'
  button.disabled = following
  seek.disabled = following
  if (!playing && !tv && !still) document.body.classList.remove('quiet')
}
function reveal() {
  if (tv || still) return
  clearTimeout(hide)
  document.body.classList.remove('quiet')
  hide = setTimeout(() => {
    if (playing) document.body.classList.add('quiet')
  }, 2300)
}
function reset() {
  anchor = null
  queue.length = 0
  for (const k in values) values[k] = 0
}
function transmit() {
  link.postMessage({ type: 'state', playing, bar, seed })
}
async function toggle() {
  if (following || tv || still) return
  if (playing) {
    playerHere.stop()
    local = false
    playing = false
    reset()
    transmit()
    ui()
    return
  }
  playing = local = true
  ui()
  reveal()
  transmit()
  try {
    await playerHere.start(bar)
  } catch (e) {
    local = playing = false
    ui()
    fail(e)
  }
}
function full() {
  if (document.fullscreenElement) document.exitFullscreen()
  else document.documentElement.requestFullscreen().catch(fail)
}
function go(target) {
  if (following || tv || still) return
  const resume = playing
  if (resume) playerHere.stop()
  playing = false
  reset()
  bar = (target + bars) % bars
  transmit()
  if (resume) void toggle()
  reveal()
}
seek.onchange = () => go(+seek.value)
let dragging = false
seek.oninput = () => {
  dragging = true
}
seek.addEventListener('change', () => {
  dragging = false
})
button.onclick = toggle
$('#full').onclick = full
$('canvas').onclick = () => {
  if (tv || playing || following) full()
  else void toggle()
}
addEventListener('pointermove', reveal)
addEventListener('keydown', (e) => {
  if (e.repeat) return
  if (e.code === 'Space') {
    e.preventDefault()
    void toggle()
  }
  if (e.code === 'KeyF') full()
  if (e.code === 'Home') go(0)
  if (e.code === 'ArrowRight' || e.code === 'ArrowLeft') {
    e.preventDefault()
    const stops = [0, 48, 112, 176, 224, 304, 360]
    go(
      e.code === 'ArrowRight'
        ? (stops.find((x) => x > bar + 0.1) ?? 0)
        : (stops.filter((x) => x < bar - 0.25).at(-1) ?? 360),
    )
  }
})
addEventListener('pagehide', () => {
  if (local) {
    playing = false
    transmit()
  }
})
link.onmessage = ({ data: m }) => {
  if (still) return
  if (m.type === 'hello' && !tv) transmit()
  if (!tv) return
  if (m.type === 'state') {
    playing = m.playing
    bar = m.bar
    seed = m.seed
    reset()
  } else if (m.type === 'levels') values.sub = m.low
  else queue.push(m)
}
if (tv || still) {
  document.body.classList.add('quiet')
  $('nav').hidden = true
  link.postMessage({ type: 'hello' })
}
// Follow the harness only when it is playing this score.
let same = false
if (!tv && !still)
  fetch('/live/all')
    .then((r) => r.json())
    .then(({ texts }) => {
      same = texts.song?.includes('(inhale 48)')
      if (same) native.postMessage({ type: 'hello', frames: 1, hits: 0 })
    })
    .catch(() => {})
let nativeBpm = 84
native.onmessage = ({ data: m }) => {
  if (!same || tv || still) return
  if (m.type === 'transport') {
    nativeBpm = m.bpm
    if (!m.playing && !following) return
    if (local) {
      playerHere.stop()
      local = false
      playing = false
      reset()
    }
    if (!m.playing) {
      reset()
      bar = 0
    }
    if (m.playing !== playing) {
      playing = following = m.playing
      ui()
      reveal()
      transmit()
    }
  } else if (following) {
    if (m.type === 'levels') {
      values.sub = m.low
      link.postMessage(m)
    }
    if (m.type === 'step' || m.type === 'play') {
      const note = { ...m, bpm: nativeBpm }
      queue.push(note)
      link.postMessage(note)
    }
    if (m.type === 'fx') blackout = m.blackout
  }
}
setInterval(() => {
  if (same && !local) native.postMessage({ type: 'hello', frames, hits: 0 })
  frames = 0
}, 2000)
let last = 0
async function wake() {
  if (document.visibilityState === 'visible') await navigator.wakeLock?.request('screen').catch(() => {})
}
document.addEventListener('visibilitychange', wake)
void wake()
function run() {
  const paint = renderer($('canvas'))
  function frame(now) {
    const dt = Math.min(0.2, (now - last) / 1000)
    last = now
    for (const [k, t] of Object.entries({ kick: 0.24, crack: 0.24, metal: 0.09, chord: 3, spark: 0.52 }))
      values[k] *= Math.exp(-dt / t)
    const levels = playerHere.levels()
    if (levels) {
      values.sub = levels.low
      link.postMessage({ type: 'levels', low: levels.low })
    }
    while (queue.length && queue[0].at <= Date.now()) {
      const m = queue.shift()
      if (m.type === 'step') anchor = m
      if (m.type === 'play' && hits[m.name]) values[hits[m.name]] = 1
    }
    if (playing && anchor)
      bar = (anchor.step / 16 + Math.min(0.0625, (Math.max(0, Date.now() - anchor.at) * anchor.bpm) / 240000)) % bars
    const s = cues(bar)
    if (!dragging) seek.value = bar
    const movement = Object.keys(names).find((k) => s[k])
    $('#track').textContent = bar === 0 && !playing ? 'The Inner Sea' : (names[movement] ?? '')
    const visibility = blackout ? 0 : bar < 222 ? 1 : bar < 224 ? Math.max(0, 1 - (bar - 222) * 1.8) : 1
    paint({ ...values, seed, visibility, b: bar, clockTime: now * 0.001 })
    frames++
    requestAnimationFrame(frame)
  }
  requestAnimationFrame(frame)
}
ui()
try {
  run()
} catch (e) {
  fail(e)
}
