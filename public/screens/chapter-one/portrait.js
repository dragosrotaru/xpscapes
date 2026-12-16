import { T, PI, mat, form, mesh, ball, group, texture, ease, rod, flat } from './world.js'
import { speech } from './words.js'

// Transverse sections from the chin to the crown, in metres.
const profile = [
  [-0.173, 0.003, 0.018, 0.082],
  [-0.17, 0.041, 0.048, 0.083],
  [-0.163, 0.066, 0.061, 0.074],
  [-0.151, 0.092, 0.078, 0.051],
  [-0.132, 0.117, 0.093, 0.029],
  [-0.105, 0.128, 0.113, 0.015],
  [-0.073, 0.134, 0.119, 0.008],
  [-0.051, 0.134, 0.124, 0.003],
  [-0.021, 0.14, 0.136, -0.006],
  [0.001, 0.144, 0.139, -0.007],
  [0.029, 0.14, 0.14, -0.009],
  [0.058, 0.141, 0.146, -0.008],
  [0.087, 0.145, 0.148, -0.011],
  [0.125, 0.143, 0.142, -0.012],
  [0.156, 0.133, 0.133, -0.015],
  [0.185, 0.101, 0.095, -0.021],
  [0.206, 0.052, 0.06, -0.023],
  [0.212, 0.001, 0.001, -0.019],
]
function hairline(head) {
  let seed = 19
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647
  const chestnut = mat(0x231913, { roughness: 0.79 })
  ball(head, chestnut, 0, 0.054, -0.071, 0.148, 0.168, 0.119)
  // Short curls with a receding hairline and longer locks over the forehead.
  const cap = new T.SphereGeometry(1, 96, 42, 0, PI * 2, 0, 1.58)
  const p = cap.attributes.position
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i),
      y = p.getY(i),
      z = p.getZ(i)
    const w = 0.003 * Math.sin(40 * x + 17 * z) + 0.0035 * Math.sin(23 * y + 24 * x + 18 * z)
    p.setXYZ(i, x * (0.144 + w), 0.066 + y * (0.155 + w) + 0.082 * z ** 3 * (1 - y), z * (0.15 + w) - 0.02)
  }
  cap.computeVertexNormals()
  mesh(head, cap, chestnut)
  const positions = [],
    colors = []
  // Tapered locks, combed back from a broken hairline and down over the temples.
  for (let n = 0; n < 9200; n++) {
    const angle = (rand() - 0.5) * PI * 2
    const side = Math.abs(Math.sin(angle))
    const edge = 0.936 + 0.48 * side ** 4 + 0.68 * Math.max(0, -Math.cos(angle)) + 0.07 * Math.sin(6 * angle)
    const phi = edge * Math.sqrt(rand()),
      len = 0.14 + 0.26 * rand(),
      wave = rand() * 6
    const tone = new T.Color().setHSL(0.067 + 0.015 * rand(), 0.24 + rand() * 0.24, 0.004 + rand() ** 4 * 0.043)
    let last
    for (let j = 0; j <= 7; j++) {
      const t = j / 7,
        theta = phi + t * len * (side > 0.8 ? 0.79 : -0.65) + 0.05 * Math.sin(wave + 5 * t)
      const a = angle + 0.26 * t + 0.084 * Math.sin(wave + 4 * t)
      const r = 0.153 + 0.014 * Math.sin(PI * t) + 0.006 * rand()
      const point = [
        r * Math.sin(theta) * Math.sin(a) + 0.009 * Math.cos(wave + 4 * t),
        0.053 + 0.184 * Math.cos(theta) + 0.012 * Math.sin(wave + 5 * t) + 0.008 * Math.sin(PI * t),
        -0.009 + r * Math.sin(theta) * Math.cos(a),
      ]
      if (last) {
        positions.push(...last, ...point)
        colors.push(...tone.toArray(), ...tone.toArray())
      }
      last = point
    }
  }
  const geo = new T.BufferGeometry()
  geo.setAttribute('position', new T.Float32BufferAttribute(positions, 3))
  geo.setAttribute('color', new T.Float32BufferAttribute(colors, 3))
  head.add(new T.LineSegments(geo, new T.LineBasicMaterial({ vertexColors: true })))
}
export function portrait(body) {
  const head = group(body, 0, 0.917, 0.079)
  head.scale.set(0.95, 0.96, 0.98)
  const map = texture('host.png')
  const rows = []
  for (let j = 0; j < profile.length - 1; j++) {
    const a = profile[j],
      b = profile[j + 1]
    for (let i = 0; i < 8; i++) rows.push(a.map((x, k) => x + ((b[k] - x) * i) / 8))
  }
  rows.push(profile.at(-1))
  const face = form(
    head,
    mat(0xfff8f2, {
      map,
      emissiveMap: map,
      emissive: 0xffebd9,
      emissiveIntensity: 0.23,
      roughness: 0.8,
      bumpMap: map,
      bumpScale: 0.00038,
    }),
    rows,
    0,
    144,
  )
  const geo = face.geometry,
    pos = geo.attributes.position,
    uv = geo.attributes.uv
  const mouth = pos.clone(),
    blink = pos.clone(),
    brow = pos.clone()
  for (let i = 0; i < pos.count; i++) {
    let x = pos.getX(i),
      y = pos.getY(i),
      z = pos.getZ(i)
    const ax = Math.abs(x),
      f = ease(0.005, 0.09, z)
    const relief = (cx, cy, w, h) => Math.exp(-(((ax - cx) / w) ** 2 + ((y - cy) / h) ** 2))
    // Nose bridge, tip, nostrils, sockets, brow ridge, cheeks, lips and chin.
    z +=
      f *
      (0.03 * relief(0, 0.005, 0.018, 0.061) +
        0.033 * relief(0, -0.024, 0.029, 0.021) +
        0.021 * relief(0.027, -0.034, 0.013, 0.012) -
        0.007 * relief(0.021, -0.041, 0.008, 0.007) -
        0.009 * relief(0.053, 0.032, 0.041, 0.02) +
        0.009 * relief(0.058, 0.054, 0.052, 0.013) +
        0.009 * relief(0.078, -0.002, 0.038, 0.022) +
        0.012 * relief(0, -0.075, 0.058, 0.036) +
        0.005 * relief(0, -0.078, 0.041, 0.008) +
        0.006 * relief(0, -0.096, 0.038, 0.009) -
        0.005 * relief(0, -0.113, 0.042, 0.01) +
        0.008 * relief(0, -0.145, 0.043, 0.017))
    pos.setXYZ(i, x, y, z)
    uv.setXY(i, 0.505 + x * 2.86, 0.502 + (y < 0 ? 2.86 : 2.73) * y)
    const open =
      f * ease(-0.082, -0.091, y) * (1 - ease(0.024, 0.082, ax)) * (0.55 + 0.45 * relief(0, -0.098, 0.07, 0.04))
    mouth.setXYZ(i, x, y - 0.014 * open, z - 0.006 * open)
    blink.setXYZ(i, x, y - 0.009 * f * relief(0.055, 0.041, 0.029, 0.007), z)
    brow.setXYZ(i, x, y + 0.008 * f * relief(0.054, 0.056, 0.042, 0.017), z)
  }
  geo.computeVertexNormals()
  geo.morphAttributes.position = [mouth, blink, brow]
  face.updateMorphTargets()
  hairline(head)
  for (const s of [-1, 1]) {
    const ear = group(head, 0.139 * s, -0.004, -0.01)
    ear.rotation.z = -s * 0.18
    ball(ear, mat(0xb57256), 0, 0, 0, 0.023, 0.049, 0.023)
    ball(ear, mat(0x78402c), s * 0.007, 0.005, 0.013, 0.014, 0.031, 0.012)
    ball(ear, mat(0xbf7a61), 0, -0.027, 0.011, 0.014, 0.019, 0.015)
  }
  const cigarette = group(head, 0.032, -0.087, 0.139)
  rod(cigarette, mat(0xb38146), [0, 0, 0], [0.018, -0.005, 0.019], 0.005)
  rod(cigarette, mat(0xeae1ce), [0.018, -0.005, 0.019], [0.076, -0.024, 0.072], 0.005)
  ball(cigarette, flat(0xff6921), 0.076, -0.024, 0.072, 0.0054)
  function expression(b) {
    const t = speech(b)
    const jaw = t < 0 ? 0 : Math.min(1, t * 8) * (0.5 + 0.3 * Math.sin(26 * t) + 0.2 * Math.sin(41 * t))
    face.morphTargetInfluences[0] = jaw
    face.morphTargetInfluences[1] = Math.exp(-((Math.sin(1.33 * b + 0.5 * Math.sin(b)) / 0.09) ** 2))
    face.morphTargetInfluences[2] = 0.4 + 0.31 * Math.sin(1.64 * b)
    cigarette.position.y = -0.087 - 0.004 * jaw
    cigarette.rotation.x = 0.09 * Math.sin(b * 3) + jaw * 0.15
    cigarette.visible = b < 136
    head.rotation.z = 0.045 * Math.sin(1.5 * b)
    head.rotation.y += 0.13 * Math.sin(0.8 * b) + 0.03 * Math.sin(2 * b)
    head.rotation.x += 0.031 * Math.sin(2.3 * b) + 0.03 * jaw
    head.position.y = 0.917 + 0.004 * Math.sin(b * 3.1)
  }
  return { head, expression }
}
