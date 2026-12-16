import {
  T,
  form,
  contact,
  PI,
  scene,
  v,
  mat,
  flat,
  texture,
  steel,
  black,
  skin,
  group,
  mesh,
  box,
  ball,
  cyl,
  rod,
  hand,
  light,
  label,
  ease,
  path,
} from './world.js'
const amber = mat(0xe49311),
  vest = mat(0xff6410),
  tape = mat(0xdbefb2, { emissive: 0x393917 }),
  denim = mat(0x263344),
  hair = mat(0x34211a)
export const lift = group(scene),
  host = group(scene)
box(lift, amber, 0, 0.58, 0, 1.36, 0.63, 2.05)
box(lift, black, 0, 0.38, 0, 1.39, 0.18, 2.1)
box(lift, amber, 0, 1, -0.7, 1.37, 0.4, 0.78)
box(lift, black, 0, 1, -0.21, 0.74, 0.22, 0.55)
box(lift, black, 0, 1.29, -0.45, 0.76, 0.66, 0.12)
contact(lift, 0, 0.008, 0, 2.6, 3.65)
const wheels = []
for (const s of [-1, 1]) {
  for (const z of [-0.72, 0.76]) {
    let wheel = group(lift, s * 0.636, 0.36, z)
    wheels.push(wheel)
    for (const [m, x, r, d] of [
      [black, 0, 0.36, 0.24],
      [steel, 0.123, 0.23, 0.04],
      [amber, 0.15, 0.14, 0.05],
    ]) {
      cyl(wheel, m, s * x, 0, 0, r, d).rotation.z = PI / 2
    }
    for (let j = 0; j < 6; j++)
      ball(wheel, black, s * 0.18, 0.105 * Math.cos((j * PI) / 3), 0.105 * Math.sin((j * PI) / 3), 0.018)
  }
  for (const z of [-0.56, 0.61]) box(lift, black, s * 0.596, 1.68, z, 0.072, 1.8, 0.09)
  box(lift, black, s * 0.51, 1.55, 0.99, 0.126, 2.99, 0.16)
  cyl(lift, steel, s * 0.399, 1.5, 1, 0.04, 2.71)
  box(lift, flat(0xfff2c0), s * 0.598, 2.44, 0.68, 0.19, 0.115, 0.11)
  light(lift, 0xffe1a4, 2, s * 0.59, 2.44, 0.83, 4)
}
const forks = group(lift)
box(forks, black, 0, 0.17, 1.12, 1.25, 0.52, 0.11)
for (const s of [-1, 1]) {
  box(forks, steel, s * 0.34, 0, 1.8, 0.156, 0.05, 1.44)
  box(forks, steel, s * 0.34, 0.22, 1.15, 0.156, 0.46, 0.09)
}
for (const y of [0.2, 2.91]) box(lift, black, 0, y, 0.99, 1.13, 0.12, 0.16)
for (let j = -3; j <= 3; j++) box(lift, black, j * 0.2, 2.57, 0, 0.09, 0.085, 1.43)
rod(lift, black, [0, 0.91, 0.55], [0, 1.36, 0.34], 0.043)
mesh(lift, new T.TorusGeometry(0.201, 0.019, 8, 28), black, 0, 1.36, 0.34).rotation.x = 1.15
label(lift, '07', -0.696, 0.67, -0.42, 0.41, 0.26, null, '#252120', 'Arial').rotation.y = -PI / 2
const beacon = cyl(lift, flat(0xff9223), -0.49, 2.74, -0.45, 0.09, 0.23)
const body = group(host, 0, 1.04, 0)
const cloth = texture('vest.png')
const jacket = mat(0xfffdfa, { map: cloth, bumpMap: cloth, bumpScale: 0.007, roughness: 0.86 })
const neck = mat(0x995a41, { roughness: 0.8 })
form(body, neck, [
  [0.55, 0.144, 0.108],
  [0.674, 0.135, 0.102],
  [0.741, 0.105, 0.083, -0.002],
  [0.796, 0.093, 0.083, 0.006],
  [0.85, 0.102, 0.09, 0.017],
])
const coat = form(
  body,
  jacket,
  [
    [-0.089, 0.293, 0.196],
    [-0.06, 0.301, 0.197],
    [0.005, 0.282, 0.189],
    [0.07, 0.263, 0.188],
    [0.115, 0.269, 0.194],
    [0.149, 0.255, 0.189],
    [0.193, 0.26, 0.195],
    [0.24, 0.251, 0.186],
    [0.278, 0.252, 0.19],
    [0.307, 0.243, 0.188],
    [0.354, 0.251, 0.19],
    [0.396, 0.267, 0.192],
    [0.425, 0.284, 0.201],
    [0.46, 0.289, 0.2],
    [0.52, 0.307, 0.194],
    [0.578, 0.322, 0.177],
    [0.617, 0.312, 0.154],
    [0.636, 0.271, 0.143],
    [0.666, 0.212, 0.121],
    [0.687, 0.143, 0.106],
    [0.691, 0.097, 0.092],
  ],
  0.006,
  72,
)
form(
  body,
  black,
  [
    [0.651, 0.155, 0.128],
    [0.679, 0.141, 0.121],
    [0.699, 0.114, 0.112],
    [0.697, 0.097, 0.093],
  ],
  0.002,
)

import { portrait } from './portrait.js'
const { head, expression } = portrait(body)
const bounce = light(body, 0xffeddc, 0.33, 0.32, 1.08, 0.49, 1.08)
const legs = [],
  arms = []
for (const s of [-1, 1]) {
  const hip = group(host, s * 0.126, 1.04, 0),
    knee = group(hip, 0, -0.47, 0)
  form(
    hip,
    denim,
    [
      [-0.54, 0.099, 0.105],
      [-0.49, 0.118, 0.129],
      [-0.432, 0.107, 0.114],
      [-0.31, 0.116, 0.125],
      [-0.218, 0.128, 0.146],
      [-0.1, 0.13, 0.141],
      [0.038, 0.133, 0.135],
    ],
    0.006,
  )
  form(
    knee,
    denim,
    [
      [-0.49, 0.095, 0.099],
      [-0.435, 0.114, 0.114],
      [-0.4, 0.103, 0.098],
      [-0.37, 0.115, 0.106],
      [-0.3, 0.1, 0.11],
      [-0.15, 0.11, 0.126],
      [-0.06, 0.104, 0.12],
      [0, 0.11, 0.113],
    ],
    0.006,
  )
  ball(knee, black, 0, -0.49, 0.055, 0.112, 0.08, 0.185)
  legs.push({ hip, knee, s })
  const shoulder = group(body, s * 0.278, 0.57, 0)
  form(
    shoulder,
    black,
    [
      [-0.225, 0.105, 0.11],
      [-0.219, 0.108, 0.115],
      [-0.205, 0.11, 0.114],
      [-0.18, 0.105, 0.119],
      [-0.12, 0.117, 0.121],
      [-0.06, 0.119, 0.124],
      [0.012, 0.102, 0.115],
      [0.062, 0.081, 0.096, 0, -s * 0.028],
      [0.091, 0.048, 0.065, 0, -s * 0.062],
      [0.105, 0.006, 0.022, 0, -s * 0.105],
    ],
    0.004,
  )
  form(shoulder, neck, [
    [-0.38, 0.052, 0.054],
    [-0.34, 0.063, 0.069],
    [-0.28, 0.079, 0.086],
    [-0.21, 0.093, 0.102],
    [-0.15, 0.105, 0.105],
  ])
  const elbow = group(shoulder, 0, -0.35, 0)
  form(elbow, neck, [
    [-0.358, 0.038, 0.042],
    [-0.29, 0.042, 0.047],
    [-0.22, 0.052, 0.05],
    [-0.13, 0.068, 0.064],
    [-0.085, 0.072, 0.071],
    [-0.04, 0.068, 0.069],
    [0.015, 0.06, 0.066],
    [0.062, 0.043, 0.055],
  ])

  const palm = hand(elbow, neck, 0, -0.38, 0)
  palm.rotation.z = PI
  palm.scale.set(s * 1.19, 1.19, 1.19)
  palm.rotation.y = s * 0.76
  arms.push({ shoulder, elbow, s })
}
export function actor(b, cam) {
  const [x, z] = path(b, [
    [0, -1.4, -10],
    [5, 1.12, -6.48],
    [49, 1.12, -6.48],
    [54, 1.12, -6.62],
    [62, 1.12, -6.62],
    [67, 0.2, -13],
    [74, 0.2, -13],
    [90, 0.2, -13],
    [94, 0.26, -22.8],
    [98, 0.3, -24.2],
    [105, -0.33, -28],
    [112, 0.17, -32.6],
    [119, -0.22, -37.4],
    [124, 0.08, -38.5],
    [133, 0, -43],
    [143, 0, -44],
    [174, 0, -44],
  ])
  lift.position.set(x, 0, z)
  lift.rotation.y = 0.44 * (1 - ease(0, 5, b)) + 0.11 * Math.sin(b * 1.4) * ease(94, 99, b) * (1 - ease(116, 122, b))
  for (const w of wheels) w.rotation.x = z / 0.36
  forks.position.y =
    0.47 + 0.5 * ease(44, 48, b) - 0.103 * ease(49, 51, b) + 0.19 * ease(51, 53, b) - 0.81 * ease(61, 65, b)
  const seat = 1 - ease(23, 25, b) + ease(42, 45, b) - ease(155, 157, b)
  const [hx, hy, hz] = path(b, [
    [23, x, 0, z],
    [24, -0.06, 0.42, -6.3],
    [25, -0.42, 0, -5.93],
    [29, -0.29, 0, -4.16],
    [36, -0.29, 0, -4.16],
    [39, 0.23, 0, -4.34],
    [40, 0.23, 0, -4.34],
    [43, -0.1, 0.35, -6.22],
    [45, x, 0, z],
    [155, x, 0, z],
    [157, -0.88, 0, -43],
    [160, -0.8, 0, -39.2],
    [165, -0.63, 0, -38.55],
    [169, -1.18, 0, -39.1],
    [186, -1.18, 0, -39.1],
    [188, 0.19, 0, -40.24],
  ])
  host.position.set(hx + (x - hx) * seat, hy + (0.09 - hy) * seat, hz + (z - hz) * seat)
  host.scale.setScalar(1 + 0.22 * ease(24, 29, b) * (1 - ease(39, 44, b)) - 0.09 * ease(154, 159, b))
  host.rotation.y =
    seat * lift.rotation.y +
    (1 - seat) *
      (Math.atan2(cam.x - host.position.x, cam.z - host.position.z) + 1.1 * ease(36, 39, b) * (1 - ease(40, 43, b)))
  head.rotation.y =
    seat * (-0.36 + 0.23 * Math.sin(0.51 * b)) +
    0.56 * ease(73, 76, b) * (1 - ease(78, 80, b)) -
    0.7 * ease(159, 161, b) * (1 - ease(164, 166, b))
  coat.scale.z = 1 + 0.023 * Math.sin(b * 3.1)
  head.rotation.x =
    0.14 * (1 - seat) +
    0.31 * ease(26, 29, b) * (1 - ease(36, 40, b)) +
    0.055 * Math.sin(b * 0.62) +
    0.52 * ease(187, 188, b)
  body.rotation.x = 0.29 * ease(36, 39, b) * (1 - ease(40, 42, b)) + 0.23 * ease(159, 161, b) * (1 - ease(164, 166, b))
  for (const { hip, knee, s } of legs) {
    const a =
      0.41 *
      s *
      Math.sin(5 * b) *
      (1 - seat) *
      ((b > 24 && b < 29) || (b > 40 && b < 44) || (b > 156 && b < 160) ? 1 : 0)
    hip.rotation.x = -seat * 1.51 + a
    knee.rotation.x = seat * 1.32 + Math.max(0, -a)
  }
  for (const { shoulder, elbow, s } of arms) {
    const reach = s === 1 ? ease(36, 39, b) * (1 - ease(40, 42, b)) + ease(160, 162, b) * (1 - ease(164, 166, b)) : 0
    shoulder.rotation.x = -0.52 * seat - 0.83 * reach
    shoulder.rotation.z = s * (0.13 + 0.91 * ease(108, 110, b) * (1 - ease(113, 115, b)) * (s === 1 ? 1 : 0))
    elbow.rotation.x = -0.78 * seat - 0.34 + 0.064 * Math.sin(2 * b + s)
  }
  expression(b)
  bounce.intensity = b > 140 ? 0.22 : 0.33
  beacon.material.color.setHex(b < 143 && Math.cos(b * 13) > 0.2 ? 0xffae38 : 0x653111)
}
