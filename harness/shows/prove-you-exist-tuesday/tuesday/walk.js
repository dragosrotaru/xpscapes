import { T, PI, scene, camera, draw, atmosphere, ease, path } from './world.js'
import { lift, host, actor } from './host.js'
import { temple, templeTime } from './temple.js'
import { hall, abyss, corridor } from './passage.js'
import { room, morning } from './morning.js'
import { subtitles } from './words.js'

// Each cue gives the bar, Mara's eyes, and the point she looks at.
const cues = [
  [0, -0.73, 1.57, 1.8, -1.1, 1.72, -9],
  [5, -0.36, 1.6, -0.7, 1.2, 1.92, -6.5],
  [6, -0.32, 1.6, -1, 2.3, 3.04, -5.4],
  [8, -0.26, 1.59, -1.3, -3.5, 4, -6],
  [10, -0.12, 1.55, -1.91, 0.08, 0, -2.65],
  [12, 0.28, 1.27, -2.98, 0.67, 0.9, -3.57],
  [14, 0.13, 1.58, -2.88, -2.24, 3.1, -5.11],
  [15.6, -0.25, 1.56, -2.72, -5.8, 2, -4.4],
  [17, 0.88, 1.28, -2.89, 1.36, 0.9, -3.63],
  [18.4, 0.82, 1.45, -2.67, 1.12, 1.99, -6.48],
  [23, 0.34, 1.58, -2.63, 1.1, 1.98, -6.48],
  [25, -0.08, 1.62, -2.53, -0.42, 1.99, -5.93],
  [29, -0.47, 1.57, -2.81, -0.29, 2.35, -4.16],
  [31, -0.52, 1.63, -3.28, -0.29, 2.39, -4.16],
  [36, -0.53, 1.62, -3.27, -0.29, 2.39, -4.16],
  [39, -0.26, 1.35, -3.09, 0.53, 0.99, -3.57],
  [42, -0.38, 1.49, -3.14, -0.04, 1.9, -5.41],
  [46, -0.45, 1.51, -3.17, 1.04, 1.9, -6.49],
  [49, 0.095, 1.29, -3.38, 0.78, 0.94, -4.03],
  [52, 0.143, 1.18, -3.44, 0.78, 1.02, -4.03],
  [54, -0.18, 1.5, -3.11, 0.83, 2.48, -4.22],
  [58, -0.42, 1.54, -3.07, 1.12, 1.97, -6.48],
  [63, -0.56, 1.58, -3.48, 1.1, 1.93, -6.48],
  [65, -0.58, 1.52, -6, 0.2, 1.7, -10],
  [68, 0.03, 1.63, -9.3, 0.2, 1.95, -13],
  [72, 0.16, 1.63, -9.53, 0.2, 2, -13],
  [75, -0.42, 1.59, -9.61, -5.8, 2, -11],
  [77, -0.39, 1.6, -9.5, -5.8, 2, -11],
  [79, 0.05, 1.59, -9.24, 0.2, 1.85, -13],
  [89, 0.08, 1.6, -9.68, 0.2, 2, -13],
  [92, 0.06, 1.61, -13, 0.05, 1.74, -16.8],
  [94, 0.02, 1.55, -18.8, 0, 0, -19.13],
  [96, 0, 1.59, -18.8, 0, 0, -19.13],
  [97, 0, 1.58, -19.22, -1.7, 2.1, -21.8],
  [99, -0.14, 1.59, -20, 0.15, 1.9, -24],
  [102, 0.24, 1.59, -21.9, 0, 2.74, -24],
  [104, 0.06, 1.5, -22.92, 0, 0.03, -25],
  [107, -0.21, 1.57, -24.71, 0.35, 1.75, -27.7],
  [110, 0.12, 1.59, -26, 2.3, 1.86, -27.6],
  [112, 0.77, 1.67, -28.17, 1.71, 1.89, -28.8],
  [115, -0.15, 1.6, -30.61, -1.78, 1.5, -31.8],
  [117, 0.37, 1.6, -30.88, 1.81, 1.8, -31.25],
  [120, 0.6, 1.45, -33.69, 1.81, 1.18, -34.58],
  [121, 0.19, 1.54, -33.85, -1.46, 2, -34.36],
  [123, -0.32, 1.71, -33.87, -1.46, 2, -34.36],
  [125, 0, 1.6, -34.47, 0, 1.97, -36.5],
  [127, 0, 1.53, -35.18, 0, 0, -36.74],
  [130, 0.07, 1.58, -37.1, 0, 1.8, -41],
  [132, 0.22, 1.36, -38.39, 1.25, 0.72, -39],
  [134, 0.77, 0.85, -38.84, 1.25, 0.72, -39],
  [136, 0.77, 0.85, -38.84, 1.25, 0.72, -39],
  [137.8, 0.3, 1.45, -39.13, 0, 1.99, -43],
  [140, 0.22, 1.55, -39.65, 0, 1.9, -44],
  [142, 0.67, 1.48, -39.19, 1.25, 1.33, -39],
  [144, 0, 1.6, -40.23, 0, 2, -44],
  [146, 0, 1.6, -40.55, 0, 2, -44],
  [148, 0, 1.59, -40.64, -1.26, 1.5, -40.64],
  [150, 0, 1.56, -40.92, 0, 1.5, -38],
  [154, 0, 1.58, -41.6, 0, 1.44, -38],
  [157, 0.32, 1.54, -41.74, -0.88, 1.76, -42.8],
  [160, 0.54, 1.56, -41.65, -0.8, 1.76, -39.2],
  [165, 0.3, 1.57, -40.68, -0.63, 1.77, -38.55],
  [169, 0.26, 1.58, -40.57, -1.11, 1.76, -39.14],
  [171, 0.04, 1.58, -40, 0, 1, -38],
  [175, 0, 1.52, -38.43, 0, 0.53, -37],
  [176, 0, 1.49, -37.6, 0, 0.6, -35],
  [181, 0, 0.39, -34.3, 0.04, -0.44, -31],
  [186, 0.16, -1.47, -30.58, 0.25, -1.9, -28],
  [187, 0.15, -2.62, -30, 0.44, -4.38, -28],
  [188, 0, 0.46, -38.49, 0.19, 1.73, -40.24],
  [191, 0, 0.54, -38.49, 0.19, 1.73, -40.24],
  [192, 0, 1, 0.51, -0.67, 2, -1.86],
  [194, 0.28, 1.13, 0.61, -0.76, 2, -1.86],
  [196, 0.87, 1.14, 0.588, 0.956, 1.02, 0.35],
  [197, 0.87, 1.14, 0.588, 0.956, 1.02, 0.35],
  [199, 1.02, 1.01, 0.544, 1.04, 0.7, 0.36],
  [205, 1.02, 1.01, 0.544, 1.04, 0.7, 0.36],
  [206, 1.01, 1.09, 0.56, 1.194, 0.67, 0.09],
  [208, 0.946, 1.118, 0.55, 0.956, 1.02, 0.35],
  [216, 0.946, 1.118, 0.55, 0.956, 1.02, 0.35],
]
const blink = document.querySelector('#blink')
const params = new URLSearchParams(location.search)
let paused = params.has('bar'),
  bar = Number(params.get('bar') || 0),
  frames = 0,
  playing = false,
  tempo = 104,
  anchor = 0,
  at = 0,
  blackout = false
const queue = []
const channel = new BroadcastChannel('rave')
channel.onmessage = ({ data: m }) => {
  if (paused) return
  if (m.type === 'fx') blackout = m.blackout
  if (m.type === 'transport') {
    playing = m.playing
    tempo = m.bpm
    if (!playing) {
      bar = 0
      at = 0
      queue.length = 0
    }
  }
  if (m.type === 'step') queue.push(m)
}
function hello() {
  if (!paused) channel.postMessage({ type: 'hello', frames, hits: 0 })
  frames = 0
}
hello()
setInterval(hello, 2000)
async function wake() {
  if (document.visibilityState === 'visible') await navigator.wakeLock?.request('screen').catch(() => {})
}
document.addEventListener('visibilitychange', wake)
void wake()
const cut = (b, t, w) => 1 - ease(0, w, Math.abs(b - t))
function render(b) {
  let [x, y, z, tx, ty, tz] = path(b, cues)
  const stride = Math.min(1, Math.abs(path(b + 0.03, cues)[2] - z) * 30)
  const sway = b < 192 ? 0.006 + 0.036 * stride : 0
  camera.position.set(x + sway * Math.sin(b * PI * 2), y + sway * Math.sin(b * PI * 4), z)
  const close =
    ease(25, 30, b) * (1 - ease(36, 39, b)) +
    0.75 * ease(156, 159, b) * (1 - ease(166, 169, b)) +
    0.9 * ease(187, 188, b) * (1 - ease(191, 192, b))
  camera.zoom = 1 + 0.31 * close
  camera.updateProjectionMatrix()
  camera.lookAt(tx, ty, tz)
  camera.rotateZ(0.007 * Math.sin(b * 3) + 0.26 * cut(b, 187, 0.8))
  const descent = b >= 176 && b < 188
  temple.visible = b < 146
  hall.visible = b >= 82 && b < 192 && !descent
  room.visible = b >= 192
  host.visible = b < 176 || (b >= 188 && b < 192)
  lift.visible = b < 176
  if (b < 192) {
    actor(b, camera.position)
    templeTime(b)
    corridor(b)
    if (descent) atmosphere(0x010105, 0.065, 0.04, 0)
    else if (b >= 146) atmosphere(0x171825, 0.06, 0.38, 0.5)
    else if (b >= 101) atmosphere(0x413939, 0.06, 0.49, 0.75)
    else atmosphere(0xb69c79, 0.048, 0.8, 4.8)
  } else {
    abyss.visible = false
    morning(b)
    atmosphere(0xffedd2, 0.07, 1.24, 1.8)
  }
  blink.style.opacity = blackout
    ? 1
    : Math.max(cut(b, 187.5, 0.63), cut(b, 176, 0.72), cut(b, 191.66, 0.61), ease(215, 216, b), 0) * (b === 0 ? 0 : 1)
  subtitles(b)
  draw(Math.hypot(x - tx, y - ty, z - tz))
  frames++
}
window.seekDream = (n) => {
  paused = true
  bar = n
  render(n)
}
function frame() {
  while (queue.length && queue[0].at <= Date.now()) {
    const tick = queue.shift()
    anchor = tick.step / 16
    at = tick.at
  }
  if (!paused && playing && at) bar = (anchor + Math.min(1 / 16, (Math.max(0, Date.now() - at) * tempo) / 240000)) % 216
  render(bar)
  requestAnimationFrame(frame)
}
frame()
addEventListener('click', () =>
  document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen(),
)
addEventListener('keydown', (e) => {
  if (e.key === 'f') document.body.click()
  if (e.key === 'c') document.querySelector('#words').hidden = !document.querySelector('#words').hidden
})
