import {
  T,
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
export const temple = group(scene)
let seed = 471
export const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647
const floor = stone(0x9e9182, 0.9)
floor.map = floor.map.clone()
floor.map.repeat.set(5, 26)
box(temple, floor, 0, -0.1, -13, 15, 0.2, 40)
const grout = mat(0x514a43, { roughness: 1 })
for (let i = -7; i < 8; i++) box(temple, grout, i, 0.002, -13, 0.025, 0.007, 40)
for (let i = -32; i < 6; i++) box(temple, grout, 0, 0.002, i, 15, 0.007, 0.025)
const pillar = new T.CylinderGeometry(0.416, 0.495, 6.15, 128)
let p = pillar.attributes.position
for (let i = 0; i < p.count; i++) {
  let x = p.getX(i),
    z = p.getZ(i),
    f = 1 + 0.031 * Math.cos(24 * Math.atan2(x, z))
  p.setXYZ(i, x * f, p.getY(i), z * f)
}
pillar.computeVertexNormals()
function column(x, z) {
  const g = group(temple, x, 0, z)
  mesh(g, pillar, ivory, 0, 3.51, 0)
  for (let y of [0.21, 6.78]) {
    box(g, ivory, 0, y, 0, 1.32, 0.32, 1.32)
    cyl(g, ivory, 0, y < 1 ? 0.41 : 6.55, 0, 0.607, 0.2)
    cyl(g, gold, 0, y < 1 ? 0.535 : 6.412, 0, 0.511, 0.058)
  }
}
for (let s of [-1, 1]) {
  for (let i = 0; i < 8; i++) column(s * (i < 5 ? 3.48 : 3.48 - (i - 4) * 0.58), 3 - 4 * i)
  box(temple, ivory, s * 3.52, 7.12, -10, 1.6, 0.53, 30)
  box(temple, gold, s * 2.715, 7, -10, 0.04, 0.089, 30)
  box(temple, ivory, s * 6, 3.5, -10, 0.36, 7, 31)
  for (let y of [0.38, 0.55, 2.7, 5.7]) box(temple, y === 0.55 ? gold : ivory, s * 5.73, y, -10, 0.3, 0.11, 31)
}
for (let z = 4; z > -25; z -= 4) box(temple, ivory, 0, 7.55, z, 12, 0.5, 0.86)
for (let z = 4; z > -29; z -= 4) {
  box(temple, mat(0x807463, { roughness: 0.95 }), 0, 7.22, z - 1.9, 11.2, 0.08, 0.08)
  for (const x of [-5.2, -2.6, 0, 2.6, 5.2]) {
    box(temple, mat(0x786a59, { roughness: 0.92 }), x, 7.24, z, 0.075, 0.065, 3.6)
  }
}
// Broad side-wall bays, shallow mouldings and socket blocks make the colonnade read as built architecture.
for (const side of [-1, 1]) {
  for (let z = 2; z >= -26; z -= 8) {
    box(temple, mat(0x8a7e6c, { roughness: 0.94 }), side * 5.74, 3.65, z - 2, 0.13, 6.55, 0.11)
    box(temple, mat(0x73695e, { roughness: 0.96 }), side * 5.68, 3.4, z - 2, 0.12, 4.8, 0.08)
    box(temple, mat(0xb6a58a, { roughness: 0.86 }), side * 5.58, 3.4, z - 2, 0.08, 4.45, 0.055)
    box(temple, mat(0x756858, { roughness: 0.95 }), side * 5.48, 0.34, z - 2, 0.28, 0.16, 7.2)
  }
}

for (let i = 0; i < 6; i++) {
  let shaft = box(
    temple,
    mat(0xffecbc, { transparent: true, opacity: 0.045, depthWrite: false }),
    -1,
    4,
    2 - 4 * i,
    0.1,
    11,
    1.6,
  )
  shaft.rotation.z = 0.54
  shaft.castShadow = false
}
const altar = group(temple, 0.91, 0, -3.68)
box(altar, ivory, 0, 0.42, 0, 1.08, 0.84, 0.61)
box(altar, gold, 0, 0.78, 0, 1.24, 0.049, 0.77)
box(altar, ivory, 0, 0.85, 0, 1.45, 0.1, 0.83)
const lighter = group(altar, -0.317, 0.924, 0.18)
box(lighter, mat(0xbd3220), 0, 0, 0, 0.046, 0.035, 0.136)
box(lighter, steel, 0, 0.005, -0.068, 0.047, 0.037, 0.032)
lighter.rotation.y = 0.47
for (let j = 0; j < 5; j++) {
  const a = group(altar, 0.43, 0.906 + j * 0.003, 0.085)
  a.rotation.y = 0.22 * j
  box(a, gold, 0, 0, 0, 0.155, 0.002, 0.245)
  box(a, mat(0x21152f), 0, 0.002, 0, 0.141, 0.002, 0.23)
  ball(a, gold, 0, 0.004, 0, 0.041, 0.003, 0.041)
}
const pearl = mat(0xffedd5, { roughness: 0.16, metalness: 0.16 })
const pair = [-1, 1].map((s) => ball(altar, pearl, -0.13 + s * 0.034, 0.927, 0.01, 0.027))
const cloud = new T.InstancedMesh(new T.SphereGeometry(0.026, 12, 8), pearl, 350)
temple.add(cloud)
cloud.frustumCulled = false
const pieces = Array.from({ length: 350 }, () => [rand() * 2 * PI, rand() * 4, 1 + rand() * 6, rand()])
const warning = label(temple, 'NO SMOKING', 2.3, 3.04, -5.4, 1.63, 0.36, '#f5e5c9', '#ae2512', 'Arial')
const statue = group(temple, -2.24, 0, -5.11)
statue.rotation.y = 1.15
box(statue, ivory, 0, 0.45, 0, 1.48, 0.9, 1.32)
box(statue, gold, 0, 0.89, 0, 1.52, 0.046, 1.38)
fetch('/live/file/assets/goddess.stl')
  .then((r) => r.arrayBuffer())
  .then((data) => {
    const dv = new DataView(data),
      n = dv.getUint32(80, true),
      a = new Float32Array(n * 9)
    for (let i = 0; i < n; i++) for (let j = 0; j < 9; j++) a[i * 9 + j] = dv.getFloat32(96 + 50 * i + 4 * j, true)
    const g = new T.BufferGeometry()
    g.setAttribute('position', new T.BufferAttribute(a, 3))
    g.center()
    g.computeVertexNormals()
    mesh(statue, g, ivory, 0, 2.41, 0).scale.setScalar(0.006)
    const again = statue.clone()
    again.position.set(-1.66, 0, -21.8)
    temple.add(again)
  })
light(temple, 0xffd59a, 7, -1.7, 4, -3)
light(temple, 0xffbd78, 2.4, 0.6, 2.7, -3.65)
const motes = new T.BufferGeometry(),
  dust = []
for (let i = 0; i < 720; i++) dust.push(rand() * 10 - 5, rand() * 6, rand() * 28 - 25)
motes.setAttribute('position', new T.Float32BufferAttribute(dust, 3))
const air = new T.Points(
  motes,
  new T.PointsMaterial({ color: 0xffe4b4, size: 0.018, transparent: true, opacity: 0.2, depthWrite: false }),
)
temple.add(air)
const scribbles = art(temple, -5.79, 2.1, -4.4, 4, 2.3, (g, W, H) => {
  g.strokeStyle = '#554132'
  g.lineWidth = 3
  for (let i = 0; i < 42; i++) {
    let x = rand() * W,
      y = rand() * H
    g.beginPath()
    for (let j = 0; j < 11; j++) {
      let a = (4 * PI * j) / 5
      g.lineTo(x + Math.sin(a) * 39, y + Math.cos(a) * 39)
    }
    g.stroke()
  }
})
scribbles.rotation.y = PI / 2
const cracks = group(temple, -5.78, 2, -11)
for (let i = 0; i < 7; i++) {
  let points = [[0, 0, 0]]
  for (let j = 1; j < 13; j++)
    points.push([0, j * 0.15 * Math.cos(i) + rand() * 0.25, j * 0.32 * Math.sin(i) + rand() * 0.26])
  line(cracks, black, points, 0.018)
}
const smoke = group(temple)
for (let i = 0; i < 34; i++) {
  const o = ball(
    smoke,
    mat(0xfffaf6, { transparent: true, opacity: 0.049, depthWrite: false }),
    rand() * 3 - 1.5,
    1.86 + rand() * 0.25,
    -10.8 + rand(),
    0.56,
    0.115,
    0.28,
  )
  o.castShadow = false
}
const shoes = group(temple)
for (const s of [-1, 1]) {
  ball(shoes, wood, s * 0.139, 0.086, -19.12, 0.12, 0.093, 0.225)
  ball(shoes, black, s * 0.139, 0.037, -19.12, 0.119, 0.037, 0.236)
  for (let i = 0; i < 4; i++) box(shoes, ivory, s * 0.139, 0.174 - i * 0.005, -19.12 - 0.026 * i, 0.13, 0.007, 0.007)
}
export function templeTime(b) {
  air.position.y = 0.16 * Math.sin(0.64 * b)
  air.position.x = 0.23 * Math.cos(0.37 * b)
  warning.visible = b > 3.6
  lighter.visible = b < 39.4
  pair.forEach((o, i) => {
    o.visible = b < 52.6
    o.position.z = 0.01 - 0.39 * ease(50, 52, b)
    o.position.y = 0.927 + 0.19 * ease(51, 53, b)
    o.position.x = -0.13 + (i - 0.5) * 0.057
  })
  cloud.visible = b > 52.4 && b < 61
  if (cloud.visible) {
    let m = new T.Matrix4()
    pieces.forEach(([a, r, h, d], i) => {
      const t = clamp((b - 52.4 - d * 0.4) / 7.7)
      cloud.setMatrixAt(
        i,
        m.makeTranslation(0.78 + Math.sin(a) * r * t, 1.05 + h * (4 * t - 4.6 * t * t), -4.07 + Math.cos(a) * r * t),
      )
    })
    cloud.instanceMatrix.needsUpdate = true
  }
  cracks.scale.setScalar(Math.max(0.0001, ease(73, 76, b)))
  smoke.visible = b >= 78 && b < 90
  smoke.scale.x = ease(78, 80, b)
  shoes.visible = b > 94.2 && b < 96.7
}
