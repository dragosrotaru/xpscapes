import {
  T,
  form,
  PI,
  scene,
  camera,
  v,
  mat,
  flat,
  stone,
  ivory,
  black,
  wood,
  skin,
  gold,
  steel,
  group,
  mesh,
  box,
  ball,
  cyl,
  rod,
  line,
  hand,
  light,
  label,
  art,
  ease,
  clamp,
} from './world.js'
import { rand } from './temple.js'
export const hall = group(scene),
  abyss = group(scene)
const plaster = mat(0xe8dfce, { roughness: 0.95 }),
  dust = stone(0xa9947e),
  pink = stone(0xc17a7b)
box(hall, plaster, 0, 4, -36, 7, 0.26, 29)
box(hall, dust, 0, -0.11, -39.5, 6, 0.21, 13)
box(hall, plaster, 0, 2, -46, 6, 4, 0.2)
box(hall, pink, 0, 0.022, -25, 4, 0.044, 1.28)
for (let s of [-1, 1]) {
  box(hall, plaster, 2.48 * s, 2, -26, 0.26, 5, 9)
  box(hall, plaster, 1.96 * s, 2, -33, 0.26, 4.5, 5)
  box(hall, plaster, 1.43 * s, 2, -40.8, 0.34, 4.5, 11)
  box(hall, ivory, 1.94 * s, 1.16, -24, 0.5, 2.32, 0.46)
  cyl(hall, ivory, 2.01 * s, 1.95, -30, 0.366, 4)
}
mesh(hall, new T.TorusGeometry(1.95, 0.24, 16, 64, PI), ivory, 0, 2.31, -24)
for (let z = -34; z >= -43; z--) box(hall, wood, 0, 0.001, z, 3, 0.002, 0.017)
const flowers = art(hall, 2.339, 1.95, -27.74, 5.3, 3.9, (g, W, H) => {
  g.fillStyle = '#dcc49c'
  g.fillRect(0, 0, W, H)
  for (let j = 0; j < 12; j++)
    for (let i = 0; i < 14; i++) {
      let x = i * 80 + (j % 2) * 40,
        y = j * 68
      for (let k = 0; k < 5; k++) {
        let a = k * PI * 0.4
        g.fillStyle = '#567396'
        g.beginPath()
        g.ellipse(x + Math.cos(a) * 9, y + Math.sin(a) * 9, 8, 5, a, 0, 7)
        g.fill()
      }
      g.fillStyle = '#a3783a'
      g.fillRect(x - 3, y - 3, 6, 6)
    }
  for (let i = 0; i < 6; i++) {
    g.fillStyle = '#88591975'
    g.fillRect(i * 210, 0, 5, H)
  }
})
flowers.rotation.y = -PI / 2
box(hall, ivory, 1.98, 0.91, -28.8, 0.75, 1.82, 0.77)
const clip = mat(0x8b4390)
for (let s of [-1, 1]) ball(hall, clip, 1.71, 1.89, -28.8 + s * 0.055, 0.035, 0.056, 0.062).rotation.x = -s * 0.53
cyl(hall, gold, 1.71, 1.89, -28.8, 0.017, 0.11)
box(hall, wood, -1.785, 1.29, -31.82, 0.12, 2.58, 1.38)
for (let i = 0; i < 2; i++) box(hall, stone(0x844b34), -1.705, 0.67 + 1.24 * i, -31.82, 0.051, 1.05, 1.13)
ball(hall, gold, -1.59, 1.12, -31.31, 0.066)
for (let z of [-30.86, -32.78]) cyl(hall, ivory, -1.65, 2, z, 0.23, 4)
for (let i = 0; i < 4; i++) {
  const sign = label(
    hall,
    ['Mara', 'Mara  ♡', 'M A R A', 'MARA  MARA  MARA'][i],
    1.81,
    1.82 - i * 0.21,
    -30.98 - i * 1.19,
    1.12,
    0.34,
    null,
    '#523523',
    i < 2 ? 'cursive' : 'Arial',
  )
  sign.rotation.y = -PI / 2
}
box(hall, wood, -1.55, 0.96, -34.36, 0.6, 1.9, 1.05)
ball(hall, mat(0x5d1126), -1.48, 1.93, -34.36, 0.44, 0.115, 0.57)
const garment = group(hall, -1.37, 2.04, -34.36),
  cotton = mat(0xf8e6dc)
for (let s of [-1, 1]) {
  ball(garment, cotton, 0, 0, s * 0.098, 0.105, 0.049, 0.098)
  line(
    garment,
    cotton,
    [
      [0, 0, s * 0.15],
      [-0.17, 0.027, s * 0.19],
      [-0.26, 0.01, s * 0.108],
    ],
    0.009,
  )
}
box(garment, cotton, 0.047, 0, 0, 0.046, 0.015, 0.56)
for (let z of [-24, -29, -34, -39, -43]) light(hall, 0xffca8a, 4.7, 0, 3.1, z, 6)
const prints = []
for (let i = 0; i < 8; i++) {
  let o = hand(hall, dust, 1.25, 0.72 + 0.07 * Math.sin(i * 3), -36.6 - 0.48 * i)
  o.rotation.y = -PI / 2
  o.scale.setScalar(0.76)
  prints.push(o)
}
const arm = group(hall, 1.198, 0.72, -39)
const palm = hand(arm, skin, 0, 0, 0)
palm.rotation.y = -PI / 2
form(arm, skin, [
  [-0.39, 0.065, 0.069, 0.21, -0.38],
  [-0.23, 0.059, 0.06, 0.132, -0.203],
  [-0.13, 0.04, 0.043, 0.065, -0.096],
  [-0.09, 0.031, 0.035, 0.03, -0.052],
  [-0.065, 0.025, 0.03, 0.013, -0.02],
  [-0.045, 0.019, 0.029, 0, -0.008],
])
palm.rotation.z = -0.18
const basalt = stone(0x181920, 0.23),
  dark = flat(0x010103)
const pillars = []
for (let s of [-1, 1]) {
  box(abyss, basalt, s * 1.1, 1.69, -37.8, 0.58, 3.38, 0.73)
  pillars.push(box(abyss, plaster, s * 0.73, 1.85, -38.23, 1.48, 3.7, 0.087))
}
box(abyss, basalt, 0, 3.22, -37.8, 2.78, 0.47, 0.73)
box(abyss, dark, 0, 1.5, -37.41, 1.76, 3, 0.04)
const beam = light(abyss, 0xffd8ab, 5, 0, 1.1, -39.12, 3.1)
const stars = new T.BufferGeometry(),
  points = []
for (let i = 0; i < 2000; i++) points.push((rand() - 0.5) * 9, (rand() - 0.5) * 10, -37 + rand() * 13)
stars.setAttribute('position', new T.Float32BufferAttribute(points, 3))
const dusts = new T.Points(stars, new T.PointsMaterial({ size: 0.016, color: 0xe1eaff, transparent: true }))
abyss.add(dusts)
export function corridor(b) {
  flowers.visible = b > 106
  flowers.scale.x = 0.001 + 0.999 * ease(106, 110, b)
  garment.visible = b > 121
  arm.visible = (b > 132 && b < 137) || (b > 140 && b < 143)
  arm.position.x = 0.79 + 0.432 * (ease(132, 134, b) - ease(136, 137, b) + ease(140, 142, b))
  arm.position.y = 0.7655 + 0.61 * ease(138, 140, b)
  arm.scale.setScalar(1 - 0.24 * ease(132, 134, b))
  prints.forEach((o) => (o.visible = b < 140))
  const pulse = b > 137 && b < 143 ? Math.sin(b * 5) * 0.14 : 0
  plaster.color.setRGB(0.79, 0.734 + pulse, 0.63 + pulse)
  abyss.visible = b >= 146
  pillars.forEach((o, i) => (o.position.x = (2 * i - 1) * (0.73 + 1.35 * ease(148, 153, b))))
  beam.intensity = 6 * ease(149, 153, b)
  dusts.visible = b > 176 && b < 187
  dusts.material.opacity = ease(176, 181, b) * (1 - ease(185, 187, b))
  dusts.rotation.z = 0.15 * (b - 181)
  dusts.scale.x = 1 - 0.84 * ease(181, 186, b)
}
