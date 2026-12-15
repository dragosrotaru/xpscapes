import { stations, scene, journal } from './story.js'
import { hall } from './hall.js'
import { music } from './audio.js'
const $ = (id) => document.getElementById(id),
  game = $('game'),
  book = $('book'),
  canvas = $('nave')
const tv = new URLSearchParams(location.search).has('tv'),
  key = 'last-king-v1',
  channel = new BroadcastChannel(key)
const start = () => ({ id: 'gate', flags: {}, pos: { x: 0, z: 10, yaw: 0, pitch: 0 } })
let state = { ...start(), id: 'title' },
  save,
  score,
  muted = false,
  locked = false,
  draw,
  target,
  drag,
  last = 0,
  walk = 0,
  sync = 0
const keys = new Set()
try {
  save = JSON.parse(localStorage.getItem(key))
} catch {}
function sound() {
  if (tv) return
  try {
    score ??= music()
    score.level(muted)
  } catch {
    $('issue').textContent = 'Audio unavailable'
  }
}
function button(parent, label, fn, n) {
  const b = document.createElement('button')
  if (n) {
    const num = document.createElement('b')
    num.textContent = n
    b.append(num)
  }
  b.append(label)
  b.onclick = fn
  $(parent).append(b)
  return b
}
function publish() {
  if (tv) return
  channel.postMessage(state)
  if (state.id !== 'title')
    try {
      localStorage.setItem(key, JSON.stringify(state))
    } catch {}
}
function stop() {
  target = null
  drag = null
  keys.clear()
  game.classList.remove('moving')
}
function go(next) {
  if (locked || tv) return
  sound()
  stop()
  locked = true
  const art = next.id === 'hall' ? 'hall' : scene(next.id, next.flags).art
  const change = art !== game.dataset.art
  if (change) {
    game.classList.add('crossing')
    if (art !== 'hall') new Image().src = './art/' + art + '.png'
  }
  setTimeout(
    () => {
      state = next
      render()
      publish()
      score?.change(art)
      requestAnimationFrame(() => {
        game.classList.remove('crossing')
        locked = false
      })
    },
    change ? 350 : 0,
  )
}
function choose(opt) {
  if (opt.id === 'new') return go(start())
  if (opt.id === 'rewind') return go({ ...state, id: 'hall', flags: { ...state.flags, dinner: false } })
  go({ ...state, id: opt.id, flags: { ...state.flags, ...opt.changes } })
}
function visit(st) {
  book.close()
  if (tv || locked) return
  if (!draw || distance(st) < 1) return enter(st)
  target = st
  game.classList.add('moving')
}
function enter(st) {
  go({
    id: st.id,
    pos: { ...state.pos, yaw: st.id === 'doors' ? Math.PI : st.x > 0 ? 0.86 : -0.86, pitch: 0 },
    flags: { ...state.flags, [st.id]: true },
  })
}
function render() {
  const { id, flags } = state,
    roam = id === 'hall',
    title = id === 'title'
  const page = roam || title ? null : scene(id, flags)
  game.className =
    (tv ? 'tv ' : '') +
    (locked ? 'crossing ' : '') +
    (title ? 'title' : roam ? 'hall' : page.wide ? 'wide' : 'portrait')
  game.dataset.art = title ? 'crown' : roam ? 'hall' : page.art
  $('cover').hidden = !title
  $('story').hidden = !page
  $('roam').hidden = !roam
  $('journal').hidden = title
  if (roam && !draw)
    try {
      draw = hall(canvas)
    } catch (e) {
      console.error(e)
      $('directions').textContent = 'Choose a destination'
    }
  canvas.hidden = !roam || !draw
  $('still').hidden = !canvas.hidden
  $('still').style.backgroundImage = 'url("./art/' + (roam ? 'line' : game.dataset.art) + '.png")'
  if (page) {
    $('speaker').textContent = page.speaker
    $('heading').textContent = page.title
    $('passage').textContent = page.text
    $('options').replaceChildren()
    page.options.forEach((o, i) => button('options', o.label, () => choose(o), i + 1))
    $('story').scrollTop = 0
  }
  if (roam) {
    $('objective').textContent = flags.sister ? 'Join Linnet at supper' : 'Explore the nave or take your seat'
    $('locations').replaceChildren()
    stations.forEach((st) => button('locations', st.name, () => visit(st)).classList.toggle('visited', !!flags[st.id]))
  }
}
if (save) button('entry', 'Continue', () => go(save))
button('entry', save ? 'New game' : 'Enter the court', () => go(start()))
render()
channel.onmessage = ({ data }) => {
  if (!tv) {
    if (data === 'hello') publish()
    return
  }
  if (data === 'hello') return
  const changed = data.id !== state.id
  state = data
  if (changed) render()
}
if (tv) channel.postMessage('hello')
$('volume').onclick = () => {
  muted = !muted
  sound()
  $('volume').classList.toggle('off', muted)
  $('volume').ariaLabel = muted ? 'Enable sound' : 'Mute sound'
}
$('fullscreen').onclick = () => (document.fullscreenElement ? document.exitFullscreen() : game.requestFullscreen())
if (tv) game.onclick = $('fullscreen').onclick
$('close').onclick = $('return').onclick = () => book.close()
$('journal').onclick = () => {
  stop()
  const notes = journal(state.flags)
  $('notes').replaceChildren()
  $('travel').replaceChildren()
  for (const note of notes.length ? notes : ['I have been invited to the end of a funeral.']) {
    const p = document.createElement('p')
    p.textContent = note
    $('notes').append(p)
  }
  if (state.id === 'hall') stations.forEach((st, i) => button('travel', st.name, () => visit(st), i + 1))
  book.showModal()
}
addEventListener('keydown', (e) => {
  const k = e.key.toLowerCase()
  if (k === 'f' && !e.repeat) $('fullscreen').click()
  if (tv || locked || e.metaKey || e.ctrlKey || e.altKey) return
  if (book.open) {
    if (k === 'j') book.close()
    return
  }
  if (state.id === 'hall' && ['w', 'a', 's', 'd', 'arrowleft', 'arrowright', 'arrowdown', 'arrowup'].includes(k)) {
    target = null
    game.classList.remove('moving')
    keys.add(k)
    e.preventDefault()
    return
  }
  if (e.repeat) return
  if (k === 'm') $('volume').click()
  if (k === 'j' && !$('journal').hidden) $('journal').click()
  if (k === 'escape') stop()
  if (k === 'e' && !$('action').hidden && state.id === 'hall') $('action').click()
  if ((k === ' ' || k === 'enter') && e.target.tagName === 'BUTTON') return
  const list = $(state.id === 'hall' ? 'locations' : state.id === 'title' ? 'entry' : 'options')
  if (/^[1-9]$/.test(k)) list.children[Number(k) - 1]?.click()
  if ((k === ' ' || k === 'enter') && (state.id === 'title' || list.children.length === 1)) {
    e.preventDefault()
    list.firstChild.click()
  }
})
addEventListener('keyup', (e) => keys.delete(e.key.toLowerCase()))
addEventListener('blur', () => keys.clear())
canvas.onpointerdown = (e) => {
  if (tv) return
  stop()
  canvas.setPointerCapture(e.pointerId)
  drag = [e.clientX, e.clientY]
}
canvas.onpointermove = (e) => {
  if (!drag) return
  const p = state.pos
  p.yaw -= (e.clientX - drag[0]) * 0.005
  p.pitch = Math.max(-0.9, Math.min(1, p.pitch - (e.clientY - drag[1]) * 0.005))
  drag = [e.clientX, e.clientY]
}
canvas.onlostpointercapture = () => (drag = null)
function distance(st) {
  return Math.hypot(st.x - state.pos.x, st.z - state.pos.z)
}
function move(dt, t) {
  const p = state.pos,
    x = p.x,
    z = p.z
  if (target) {
    const dx = target.x - x,
      dz = target.z - z,
      d = distance(target),
      a = Math.atan2(-dx, -dz) - p.yaw
    p.yaw += Math.atan2(Math.sin(a), Math.cos(a)) * Math.min(dt * 6, 1)
    p.pitch *= 1 - dt * 5
    if (d < 0.75) return enter(target)
    p.x += (dx / d) * dt * 4.3
    p.z += (dz / d) * dt * 4.3
  } else {
    const f = Number(keys.has('w') || keys.has('arrowup')) - Number(keys.has('s') || keys.has('arrowdown')),
      side = keys.has('d') - keys.has('a')
    p.yaw += (keys.has('arrowleft') - keys.has('arrowright')) * dt * 1.8
    p.x = Math.max(-3.35, Math.min(3.35, x + dt * 3 * (side * Math.cos(p.yaw) - f * Math.sin(p.yaw))))
    p.z = Math.max(-15, Math.min(12, z + dt * 3 * (-side * Math.sin(p.yaw) - f * Math.cos(p.yaw))))
  }
  const delta = Math.hypot(p.x - x, p.z - z)
  const near = stations.find((st) => distance(st) < 2)
  $('action').hidden = !near || !!target
  if (near) {
    $('action').textContent = 'E · ' + near.name
    $('action').onclick = () => enter(near)
  }
  if (delta) {
    if (Math.floor((walk + delta) / 1.4) !== Math.floor(walk / 1.4))
      score?.step(stations.find((st) => distance(st) < 4)?.id)
    walk += delta
  }
  if (t - sync > 0.08) {
    sync = t
    channel.postMessage(state)
  }
  return delta ? 0.035 * Math.sin(walk * 4.49) : 0
}
const air = $('air'),
  g = air.getContext('2d'),
  dust = Array.from({ length: 165 }, () => [Math.random(), Math.random(), Math.random()])
function frame(ms) {
  requestAnimationFrame(frame)
  const t = ms / 1000,
    dt = Math.min(0.09, t - last)
  last = t
  if (draw && state.id === 'hall') draw(state.pos, t, tv || locked ? 0 : move(dt, t))
  if (air.width !== innerWidth || air.height !== innerHeight) {
    air.width = innerWidth
    air.height = innerHeight
  }
  const w = air.width,
    h = air.height,
    rain = game.dataset.art === 'gate'
  g.clearRect(0, 0, w, h)
  g.fillStyle = rain ? '#bad5e9' : '#ffd692'
  for (const [x, y, a] of dust) {
    g.globalAlpha = a * (rain ? 0.22 : 0.47) * (0.63 + 0.37 * Math.sin(t + a * 50))
    g.fillRect(
      x * w + Math.sin(t * 0.4 + y * 32) * 17,
      (y * h + (((rain ? 520 : -12) * t * (0.4 + a)) % h) + h) % h,
      rain ? 1 : a * 2,
      rain ? 22 : a * 2,
    )
  }
}
requestAnimationFrame(frame)
