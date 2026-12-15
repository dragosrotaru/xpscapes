import {
  T,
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
ball(body, black, 0, 0.31, 0, 0.298, 0.413, 0.168)
mesh(body, new T.CylinderGeometry(0.32, 0.236, 0.68, 32), vest, 0, 0.31, 0).scale.z = 0.69
for (const y of [0.14, 0.24]) cyl(body, tape, 0, y, 0, 0.25 + y * 0.135, 0.047).scale.z *= 0.715
box(body, black, 0, 0.33, 0.198, 0.045, 0.66, 0.026)
for (let i = 0; i < 27; i++) box(body, steel, 0, 0.041 + 0.022 * i, 0.214, 0.014, 0.006, 0.004)
box(body, vest, -0.14, 0.36, 0.175, 0.158, 0.145, 0.035)
box(body, black, -0.14, 0.41, 0.196, 0.14, 0.009, 0.005)
box(body, black, 0.138, 0.419, 0.18, 0.136, 0.072, 0.029)
label(body, 'HOST', 0.138, 0.42, 0.196, 0.122, 0.053, '#282326', '#edeadd', 'Arial')
cyl(body, black, 0, 0.684, 0, 0.159, 0.054).scale.z *= 0.87
for (const s of [-1, 1]) rod(body, tape, [s * 0.145, 0.16, 0.157], [s * 0.192, 0.65, 0.17], 0.029)
cyl(body, skin, 0, 0.72, -0.02, 0.108, 0.2)
const head = group(body, 0, 0.943, 0.044)
const geo = new T.SphereGeometry(1, 72, 52),
  pos = geo.attributes.position
for (let i = 0; i < pos.count; i++) {
  let x = pos.getX(i),
    y = pos.getY(i),
    z = pos.getZ(i)
  geo.attributes.uv.setXY(i, 0.5 + x * 0.433, 0.51 + y * 0.477)
  let nose = 0.043 * Math.exp(-x * x * 37 - (y + 0.14) ** 2 * 12)
  pos.setXYZ(i, x * 0.157 * (1 - 0.12 * Math.max(0, -y)), y * 0.194, z * 0.165 + (z > 0 ? nose : 0))
}
mesh(head, geo, mat(0xffffff, { map: texture('host.png') }))
ball(head, hair, 0, 0.032, -0.053, 0.163, 0.173, 0.147)
for (const s of [-1, 1]) ball(head, skin, s * 0.153, -0.021, 0, 0.023, 0.04, 0.02)
const smoke = group(head, 0.035, -0.07, 0.149)
rod(smoke, mat(0xeae1ce), [0, 0, 0], [0.09, -0.024, 0.081], 0.007)
ball(smoke, flat(0xff6610), 0.09, -0.024, 0.081, 0.008)
const legs = [],
  arms = []
for (const s of [-1, 1]) {
  const hip = group(host, s * 0.145, 1.04, 0),
    knee = group(hip, 0, -0.47, 0)
  cyl(hip, denim, 0, -0.22, 0, 0.124, 0.55)
  cyl(knee, denim, 0, -0.224, 0, 0.103, 0.482)
  ball(knee, black, 0, -0.49, 0.055, 0.112, 0.08, 0.185)
  legs.push({ hip, knee, s })
  const shoulder = group(body, s * 0.316, 0.565, 0)
  ball(shoulder, black, 0, -0.061, 0, 0.129, 0.188, 0.133)
  cyl(shoulder, skin, 0, -0.24, 0, 0.085, 0.24)
  const elbow = group(shoulder, 0, -0.35, 0)
  ball(elbow, skin, 0, -0.142, 0, 0.078, 0.221, 0.078)
  const palm = hand(elbow, skin, 0, -0.37, 0)
  palm.rotation.z = PI
  palm.scale.setScalar(1.23)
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
  head.rotation.x = 0.14 * (1 - seat) + 0.055 * Math.sin(b * 0.62) + 0.32 * ease(187, 188, b)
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
    shoulder.rotation.z = s * (0.15 + 0.91 * ease(108, 110, b) * (1 - ease(113, 115, b)) * (s === 1 ? 1 : 0))
    elbow.rotation.x = -0.91 * seat - 0.22
  }
  smoke.visible = b < 136
  beacon.material.color.setHex(b < 143 && Math.cos(b * 13) > 0.2 ? 0xffae38 : 0x653111)
}
