import {
  T,
  PI,
  scene,
  mat,
  flat,
  stone,
  ivory,
  black,
  wood,
  skin,
  gold,
  group,
  mesh,
  box,
  ball,
  rod,
  hand,
  light,
  label,
  art,
  ease,
  clamp,
} from './world.js'
export const room = group(scene)
const linen = mat(0xf4ede7),
  blue = mat(0x858e9c)
box(room, blue, 0, 1, -2, 8, 5, 0.18)
box(room, flat(0xfff4d7), -0.77, 1.93, -1.86, 2.32, 2.65, 0.03)
for (let i = 0; i < 23; i++) box(room, linen, -0.77, 0.67 + i * 0.115, -1.83, 2.39, 0.09, 0.043).rotation.x = 0.29
for (let i = 0; i < 3; i++) box(room, wood, -1.9 + i * 1.13, 1.93, -1.79, 0.024, 2.7, 0.05)
box(room, linen, -0.47, 0.33, 0.12, 2.31, 0.54, 2.96)
for (let i = 0; i < 10; i++)
  ball(room, linen, -1.57 + 0.185 * i, 0.58 + 0.035 * Math.sin(i * 8), 0.2, 0.23, 0.135, 1.33)
box(room, wood, 1.12, 0.57, 0.23, 0.93, 0.17, 1.18)
const journal = group(room, 1.04, 0.688, 0.365)
journal.rotation.y = -0.19
box(journal, mat(0x4c2720), 0, 0, 0, 0.433, 0.046, 0.286)
for (let s of [-1, 1]) box(journal, mat(0xfff9e7), s * 0.104, 0.023, 0, 0.202, 0.022, 0.27)
const notes = ['FORKLIFT.', 'TEMPLE.', 'HOST.', 'PASSAGE.', 'THURSDAY.']
const pen = group(journal)
rod(pen, black, [0, 0, 0], [0.082, 0.095, 0.073], 0.005)
ball(pen, skin, 0.109, 0.078, 0.102, 0.052, 0.046, 0.068)
rod(pen, skin, [0.039, 0.05, 0.053], [0.097, 0.084, 0.093], 0.016)
const writing = notes.map((t, i) => {
  let a = label(journal, t, 0.105, 0.035, -0.091 + i * 0.042, 0.163, 0.024, null, '#2b2531', 'cursive')
  a.rotation.x = -PI / 2
  return a
})
const marks = [0, 1].map((i) => box(journal, black, 0.11, 0.036, 0.094 + i * 0.006, 0.168, 0.001, 0.0014))
const phone = group(room, 1.196, 0.67, 0.09)
box(phone, black, 0, 0, 0, 0.083, 0.166, 0.009)
const screen = art(phone, 0, 0, 0.005, 0.079, 0.159, () => {}, true)
const left = hand(phone, skin, -0.029, -0.048, -0.018)
left.rotation.z = -0.35
left.scale.setScalar(0.72)
rod(left, skin, [0, -0.048, 0], [0.012, -0.35, -0.07], 0.037)
let state = -1
const photograph = new Image()
photograph.onload = () => {
  state = -1
}
photograph.src = new URL('threshold.png', import.meta.url).href
function display(n) {
  return (g, w, h) => {
    g.fillStyle = '#12141b'
    g.fillRect(0, 0, w, h)
    g.fillStyle = '#fff'
    g.textAlign = 'center'
    if (n === 0) {
      g.font = '200 353px Arial'
      g.fillText('6:14', w / 2, 680)
      return
    }
    g.font = '50px Arial'
    g.fillText('6:14', 110, 100)
    g.font = 'bold 71px Arial'
    g.fillText('Unknown number', w / 2, 315)
    if (n < 2) return
    const grad = g.createLinearGradient(0, 454, 0, 1560)
    grad.addColorStop(0, '#ede4c8')
    grad.addColorStop(0.32, '#625d52')
    grad.addColorStop(0.75, '#0b0b0d')
    g.fillStyle = grad
    g.fillRect(52, 454, 920, 1090)
    g.fillStyle = '#111216'
    for (const s of [-1, 1]) {
      g.beginPath()
      g.moveTo(510 + 458 * s, 454)
      g.lineTo(510 + 127 * s, 454)
      g.lineTo(510 + 345 * s, 1544)
      g.lineTo(510 + 458 * s, 1544)
      g.fill()
    }
    for (let j = 0; j < 10; j++) {
      g.fillStyle = '#ffffff20'
      g.fillRect(510 - 141 - j * 16, 730 + 8 * j * j, 282 + 32 * j, 7)
    }
    g.fillStyle = 'white'
    g.font = 'italic bold 119px Georgia'
    g.fillText('0/6', 802, 970)
    if (photograph.naturalWidth) g.drawImage(photograph, 52, 454, 920, 920)
    if (n === 3) {
      g.fillStyle = '#30323b'
      g.beginPath()
      g.roundRect(55, 1610, 633, 161, 71)
      g.fill()
      g.fillStyle = '#fff'
      g.font = '74px Arial'
      g.fillText('THURSDAY.', 369, 1715)
    }
  }
}
light(room, 0xffe5bc, 1.3, 0.5, 1.62, -0.62, 4)
export function morning(b) {
  let raised = ease(194, 196, b) - ease(197, 199, b) + ease(206, 208, b)
  phone.position.set(
    1.196 - 0.24 * raised + 0.004 * Math.sin(65 * b) * ease(205, 206, b) * (1 - ease(207, 208, b)),
    0.67 + 0.353 * raised,
    0.09 + 0.264 * raised,
  )
  phone.rotation.x = -PI / 2 + 0.965 * raised - PI * (1 - ease(194, 196, b))
  phone.rotation.z = 0.04 + 0.07 * Math.sin(b)
  left.visible = raised > 0.33
  let n = b < 205.7 ? 0 : b < 208 ? 1 : b < 212 ? 2 : 3
  if (state !== n) {
    screen.update(display(n))
    state = n
  }
  writing.forEach((o, i) => (o.visible = b > 199.6 + i))
  marks.forEach((o, i) => (o.visible = b > 204.37 + i * 0.42))
  pen.visible = b >= 199 && b < 205.3
  pen.position.set(0.033 + 0.15 * (b % 1), 0.036, -0.09 + 0.042 * Math.min(4, Math.floor(b - 199)))
}
