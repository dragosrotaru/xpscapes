import * as T from './vendor/three.module.min.js'

const pi = Math.PI,
  scene = new T.Scene(),
  cam = new T.PerspectiveCamera(31.048, 1, 0.1, 100)
cam.position.set(0, 3, 18)
const renderer = new T.WebGLRenderer({ canvas: document.querySelector('canvas'), alpha: true, antialias: true })
renderer.setClearColor(0, 0)
renderer.setPixelRatio(Math.min(2, devicePixelRatio))
const add = (parent, obj, x = 0, y = 0, z = 0) => {
  parent.add(obj)
  obj.position.set(x, y, z)
  return obj
}
const group = (p, ...a) => add(p, new T.Group(), ...a)
const paint = (color, metalness = 0.07, roughness = 0.47) => new T.MeshStandardMaterial({ color, metalness, roughness })
const gold = paint(0xf5ac35, 0.54, 0.26),
  ink = paint(0x20121d),
  ivory = paint(0xffebbf),
  white = paint(0xfffbed),
  rouge = paint(0xdc3c40),
  lip = paint(0x510e24),
  leather = paint(0x321722)
const sphere = new T.SphereGeometry(1, 32, 22)
const mesh = (p, m, g, ...a) => add(p, new T.Mesh(g, m), ...a)
function oval(p, m, x, y, z, w, h = w, d = w) {
  const o = mesh(p, m, sphere, x, y, z)
  o.scale.set(w, h, d)
  return o
}
function ring(p, m, x, y, z, r, w) {
  const o = mesh(p, m, new T.TorusGeometry(r, w, 8, 36), x, y, z)
  o.rotation.x = pi / 2
  return o
}
function arc(p, m, points, r) {
  const curve = new T.CatmullRomCurve3(points.map((q) => new T.Vector3(...q)))
  return mesh(p, m, new T.TubeGeometry(curve, 16, r, 8), 0, 0, 0)
}
// A curved, tapered cloth horn. Transport the local ring around the centreline.
function taper(p, m, points, radii) {
  const curve = new T.CatmullRomCurve3(points.map((q) => new T.Vector3(...q)))
  const n = 32,
    sides = 18,
    frames = curve.computeFrenetFrames(n, false),
    verts = [],
    idx = []
  for (let j = 0; j <= n; j++) {
    const t = j / n,
      c = curve.getPointAt(t),
      f = t * (radii.length - 1),
      l = Math.min(radii.length - 2, Math.floor(f))
    const r = radii[l] + (radii[l + 1] - radii[l]) * (f - l)
    for (let i = 0; i < sides; i++) {
      const a = (2 * pi * i) / sides
      const pt = c
        .clone()
        .addScaledVector(frames.normals[j], r * Math.cos(a))
        .addScaledVector(frames.binormals[j], r * Math.sin(a))
      verts.push(...pt.toArray())
      if (j) {
        const a = j * sides + i,
          b = j * sides + ((i + 1) % sides)
        idx.push(a - sides, b - sides, a, b - sides, b, a)
      }
    }
  }
  const g = new T.BufferGeometry()
  g.setAttribute('position', new T.Float32BufferAttribute(verts, 3))
  g.setIndex(idx)
  g.computeVertexNormals()
  return mesh(p, m, g, 0, 0, 0)
}
function textile(c1, c2) {
  const c = document.createElement('canvas')
  c.width = 512
  c.height = 256
  const g = c.getContext('2d')
  g.fillStyle = c1
  g.fillRect(0, 0, 512, 256)
  for (let j = -1; j < 10; j++)
    for (let i = -1; i < 9; i++) {
      const x = i * 64 + (j % 2) * 32,
        y = j * 32
      g.beginPath()
      g.moveTo(x, y - 32)
      g.lineTo(x + 32, y)
      g.lineTo(x, y + 32)
      g.lineTo(x - 32, y)
      g.closePath()
      g.fillStyle = j % 2 === 0 ? c1 : c2
      g.fill()
      g.lineWidth = 1.6
      g.strokeStyle = '#d8a558'
      g.stroke()
    }
  const map = new T.CanvasTexture(c)
  map.colorSpace = T.SRGBColorSpace
  map.wrapS = map.wrapT = T.RepeatWrapping
  return new T.MeshStandardMaterial({ map, roughness: 0.69 })
}
function glow(p, color, size, opacity) {
  const c = document.createElement('canvas')
  c.width = c.height = 128
  const g = c.getContext('2d'),
    grad = g.createRadialGradient(64, 64, 1, 64, 64, 64)
  grad.addColorStop(0, '#fff')
  grad.addColorStop(0.42, '#ffffff90')
  grad.addColorStop(1, '#ffffff00')
  g.fillStyle = grad
  g.fillRect(0, 0, 128, 128)
  const o = add(
    p,
    new T.Sprite(
      new T.SpriteMaterial({ color, map: new T.CanvasTexture(c), opacity, transparent: true, depthWrite: false }),
    ),
  )
  o.scale.set(size, size, 1)
  return o
}
const palettes = [
  ['#ce1538', '#650e28', '#fff2cb'],
  ['#008e82', '#00455a', '#f2b13b'],
  ['#8041ba', '#371c66', '#f58071'],
]
function puppet(k) {
  const [a, b, c] = palettes[k],
    velvet = paint(a),
    dark = paint(b),
    silk = paint(c),
    cloth = textile(a, b)
  const node = group(scene),
    base = group(node),
    body = group(base, 0, 1.1, 0),
    head = group(body, 0, 1.19, 0)
  const shadow = glow(node, 0x10060a, 3, 0.78)
  shadow.scale.y = 0.39
  shadow.position.set(0, 0.05, -0.19)
  const aura = glow(node, 0xffb743, 5.2, 0)
  aura.position.set(0, 2.05, -0.93)
  const light = add(node, new T.PointLight(0xffdfa5, 0, 6), -0.75, 3.5, 2.3)
  const width = [0.59, 0.79, 0.54][k]
  oval(body, cloth, 0, 0.36, 0, width, 0.77, 0.49)
  oval(body, dark, 0, -0.035, 0, width * 0.94, 0.17, 0.49)
  ring(body, gold, 0, 0.018, 0, width * 0.86, 0.027).scale.y = 0.49 / (width * 0.86)
  for (let j = 0; j < 3; j++) oval(body, gold, 0, 0.23 + 0.223 * j, 0.492 - 0.026 * j, 0.065)
  const limbs = [],
    eyes = [],
    bells = []
  for (let s of [-1, 1]) {
    const leg = group(base, s * 0.292, 0.93, 0)
    oval(leg, s === -1 ? dark : velvet, 0, -0.33, 0, 0.155, 0.47, 0.164)
    ring(leg, gold, 0, -0.625, 0, 0.141, 0.038)
    oval(leg, leather, s * 0.053, -0.78, 0.074, 0.213, 0.17, 0.32)
    taper(
      leg,
      dark,
      [
        [s * 0.02, -0.77, 0.1],
        [s * 0.24, -0.8, 0.23],
        [s * 0.47, -0.746, 0.3],
        [s * 0.52, -0.58, 0.29],
      ],
      [0.17, 0.14, 0.073, 0.01],
    )
    oval(leg, gold, s * 0.52, -0.58, 0.29, 0.074)
    const arm = group(body, s * width * 0.88, 0.695, 0)
    oval(arm, velvet, 0, -0.14, 0, 0.225, 0.29, 0.23)
    ring(arm, gold, 0, -0.318, 0, 0.175, 0.033)
    const elbow = group(arm, 0, -0.36, 0)
    oval(elbow, dark, 0, -0.2, 0, 0.124, 0.287, 0.124)
    for (let j = 0; j < 3; j++) ring(elbow, j === 2 ? gold : ivory, 0, -0.363 - 0.064 * j, 0, 0.149 - 0.014 * j, 0.044)
    oval(elbow, ivory, 0, -0.616, 0, 0.157, 0.191, 0.14)
    oval(elbow, ivory, -s * 0.125, -0.56, 0.04, 0.071, 0.117, 0.079).rotation.z = -s * 0.51
    limbs.push({ s, arm, elbow, leg })
  }
  // Pleated ruff and the carved porcelain mask.
  for (let j = 0; j < 28; j++) {
    const a = (j * pi) / 14
    const pleat = oval(
      body,
      j % 2 ? white : ivory,
      Math.cos(a) * 0.58,
      0.94 + 0.02 * Math.cos(14 * a),
      Math.sin(a) * 0.51,
      0.248,
      0.088,
      0.105,
    )
    pleat.rotation.y = -a
    pleat.rotation.z = -0.28
  }
  oval(head, dark, 0, 0.55, -0.07, 0.854, 0.876, 0.674)
  const face = group(head, 0, 0.466, 0.11)
  face.scale.set(k === 1 ? 1.06 : 0.95, k === 2 ? 1.09 : 1, 1)
  oval(face, ivory, 0, 0, 0, 0.761, 0.723, 0.655)
  for (let s of [-1, 1]) {
    const eye = group(face, s * 0.269, 0.057, 0.611)
    eye.rotation.y = s * 0.29
    const size = k === 2 ? 0.178 : 0.145
    oval(eye, ink, 0, 0, 0, 0.093, size, 0.049)
    oval(eye, white, -0.026, 0.051, 0.046, 0.029)
    oval(eye, gold, 0, -0.006 - size, 0.006, 0.029, 0.049, 0.013)
    const brow = group(face, s * 0.269, 0.26, 0.568)
    arc(
      brow,
      ink,
      [
        [-0.133, 0, 0],
        [0, 0.05, 0.015],
        [0.133, 0, 0],
      ],
      0.03,
    )
    eyes.push({ s, eye, brow })
    const blush = oval(face, rouge, s * 0.493, -0.125, 0.483, 0.131, 0.103, 0.018)
    blush.rotation.y = s * 0.606
    blush.rotation.x = 0.18
    if (k === 2)
      for (let j = 0; j < 3; j++)
        arc(
          eye,
          ink,
          [
            [s * 0.054, 0.077, 0],
            [s * (0.107 + 0.024 * j), 0.11 + 0.044 * j, 0],
          ],
          0.012,
        )
  }
  const nose = oval(
    face,
    k === 2 ? gold : rouge,
    0,
    -0.061,
    0.681,
    k === 1 ? 0.167 : 0.113,
    0.105,
    k === 1 ? 0.24 : 0.125,
  )
  const mouth = group(face, 0, -0.272, 0.606)
  oval(mouth, lip, 0, 0, 0, 0.138, 0.112, 0.046)
  oval(mouth, rouge, 0, -0.057, 0.033, 0.072, 0.034, 0.019)
  if (k === 0)
    arc(
      face,
      lip,
      [
        [-0.204, -0.202, 0.602],
        [0, -0.275, 0.615],
        [0.214, -0.18, 0.602],
      ],
      0.022,
    )
  const whiskers = []
  if (k === 1)
    for (const s of [-1, 1]) {
      let half = group(face, 0, -0.168, 0.71)
      taper(
        half,
        ink,
        [
          [0, 0, 0],
          [s * 0.19, -0.037, 0.015],
          [s * 0.392, 0.013, 0],
          [s * 0.46, 0.105, 0],
          [s * 0.413, 0.14, 0],
        ],
        [0.044, 0.086, 0.048, 0.027, 0.002],
      )
      whiskers.push({ s, half })
    }
  const cap = group(head, 0, 1.01, 0)
  oval(cap, velvet, 0, 0.098, -0.004, 0.795, 0.393, 0.61)
  ring(cap, gold, 0, 0.012, 0, 0.775, 0.051).scale.y = 0.8
  for (let j = 0; j < 12; j++) {
    const t = (j * pi) / 6
    oval(cap, silk, 0.717 * Math.sin(t), 0.108, 0.562 * Math.cos(t), 0.065)
  }
  for (let s of [-1, 1]) {
    const horn = group(cap, s * 0.335, 0.185, 0)
    const tall = k === 0 && s === -1 ? 0.38 : k === 2 ? 0.27 : 0
    const points = [
      [0, 0, 0],
      [s * 0.27, 0.26 + tall * 0.44, 0.01],
      [s * 0.609, 0.317 + tall, 0.03],
      [s * 0.849, 0.162 + tall, 0.085],
      [s * 0.945, -0.115 + tall, 0.183],
    ]
    taper(horn, s > 0 ? dark : velvet, points, [0.361, 0.298, 0.205, 0.113, 0.012])
    const bell = group(horn, ...points.at(-1))
    oval(bell, gold, 0, -0.077, 0, 0.119)
    ring(bell, leather, 0, -0.084, 0, 0.116, 0.008)
    bells.push({ s, horn, bell })
  }
  if (k === 1) {
    mesh(cap, gold, new T.CylinderGeometry(0.26, 0.186, 0.24, 12), 0, 0.523, 0)
    for (let i = 0; i < 6; i++) {
      const t = (i * pi) / 3
      mesh(cap, gold, new T.ConeGeometry(0.123, 0.26, 5), 0.218 * Math.cos(t), 0.72, 0.218 * Math.sin(t))
      oval(cap, rouge, 0.218 * Math.cos(t), 0.851, 0.218 * Math.sin(t), 0.037)
    }
  } else {
    oval(cap, gold, 0, 0.18, 0.62, 0.093, 0.158, 0.047)
  }
  return {
    node,
    base,
    body,
    head,
    shadow,
    aura,
    light,
    limbs,
    eyes,
    bells,
    nose,
    mouth,
    whiskers,
    k,
    hit: -10,
    mood: 'idle',
    hover: false,
  }
}
const dolls = [0, 1, 2].map(puppet)
scene.add(new T.HemisphereLight(0xfff0d8, 0xc2766c, 1.34))
add(scene, new T.DirectionalLight(0xffdeb6, 2.14), -4, 8, 6)
add(scene, new T.DirectionalLight(0xffaa39, 3.3), 2, 4, -4)
add(scene, new T.DirectionalLight(0xabcfff, 0.74), 5, 1, 3)
function layout() {
  cam.aspect = innerWidth / innerHeight
  cam.updateProjectionMatrix()
  renderer.setSize(innerWidth, innerHeight, false)
  const narrow = cam.aspect <= 1.2,
    gap = Math.min(innerWidth * (narrow ? 0.32 : 0.215), innerHeight * 0.44)
  document.documentElement.style.setProperty('--gap', gap + 'px')
  for (const doll of dolls) {
    const scale = Math.min(0.98, (gap / innerHeight) * 3.03)
    doll.node.position.set(((doll.k - 1) * 10 * gap) / innerHeight, narrow ? 0.47 : 0.32, 0)
    doll.node.scale.setScalar(scale * (doll.k === 1 ? 1.01 : 0.95))
  }
}
layout()
addEventListener('resize', layout)
const bits = new T.InstancedMesh(
  new T.BoxGeometry(0.079, 0.147, 0.016),
  new T.MeshStandardMaterial({ metalness: 0.24 }),
  230,
)
bits.frustumCulled = false
scene.add(bits)
let shower = -10
const temp = new T.Object3D()
const confetti = Array.from({ length: 230 }, (_, i) => {
  bits.setColorAt(i, new T.Color(['#ffdc55', '#ff4757', '#77f4d7', '#ffabe7'][i % 4]))
  return [Math.random() * 16 - 8, Math.random() * 6, Math.random() * 3, Math.random() * 7]
})
export function celebrate() {
  shower = performance.now() / 1000
}
export function strike(i, mood) {
  const d = dolls[i]
  d.hit = performance.now() / 1000
  d.mood = mood
}
export function hover(i, on) {
  dolls[i].hover = on
}
export function frame(sec, beat, ending) {
  for (const d of dolls) {
    const { k, base, body, head } = d,
      t = sec - d.hit,
      wrong = d.mood === 'wrong',
      fake = d.mood === 'fake'
    const e = t < 0.68 ? Math.sin(Math.min(1, t / 0.115) * 1.57) * Math.exp(-Math.max(0, t - 0.116) * 6) : 0
    const bop = Math.sin(beat * pi * 2 + k * 0.27),
      sway = Math.sin(beat * pi + k * 0.55)
    const jump = wrong ? 0 : Math.max(0, 1 - ((t - 0.196) / 0.196) ** 2)
    base.position.y = 0.024 * bop + jump * (fake ? 0.14 : 0.51) + 0.043
    base.position.z = e * (wrong ? -0.14 : 0.88) + (d.hover ? 0.22 : 0)
    base.rotation.y = (1 - k) * 0.13 + sway * 0.061 + (wrong ? e * 0.32 * Math.sin(t * 34) : 0)
    body.rotation.z = sway * 0.055 + e * (k === 0 ? -0.18 : 0.155)
    body.rotation.x = ending ? 0.65 : wrong ? e * 0.59 : -0.08 * e
    head.rotation.z = -body.rotation.z * 0.55 + 0.05 * Math.sin(sec * 1.5 + k) + e * (fake ? -0.52 : 0.13)
    head.rotation.x = 0.03 * bop + (wrong ? 0.35 * e : -e * 0.12)
    d.mouth.scale.y = 0.24 + e * (fake ? 0.32 : 1.76) + 0.061 * bop
    d.nose.scale.z = (k === 1 ? 0.24 : 0.125) * (1 + 0.46 * e)
    d.shadow.material.opacity = 0.76 - jump * 0.34
    d.aura.material.opacity = wrong ? 0 : fake ? 0.008 : 0.05 + (d.hover ? 0.12 : 0) + e * 0.99
    d.light.intensity = wrong || fake ? 0 : e * 10
    for (const { s, eye, brow } of d.eyes) {
      eye.scale.y = wrong && e > 0.35 ? 0.08 : 0.1 + 0.9 * Math.min(1, Math.abs(Math.sin(sec * 0.96 + k * 1.6)) * 14)
      brow.rotation.z = s * ((k - 1) * 0.19 + (wrong ? -0.52 : 0.24) * e)
      brow.position.y = 0.26 + 0.082 * e
    }
    for (const { s, half } of d.whiskers) half.rotation.z = s * (0.05 * bop + 0.28 * Math.sin(t * 32) * e)
    for (const { s, arm, elbow, leg } of d.limbs) {
      arm.rotation.z = s * (0.54 + 0.17 * sway * s + e * (fake ? 0.43 : 1.67))
      arm.rotation.x = -0.31 - 0.61 * e
      elbow.rotation.x = -0.59 + 0.16 * bop - 0.46 * e
      leg.rotation.x = 0.1 * s * sway - jump * (s === 1 ? 0.9 : -0.53)
      leg.rotation.z = s * (0.047 + jump * 0.32)
    }
    for (const { s, horn, bell } of d.bells) {
      horn.rotation.z = s * (0.055 * bop + 0.31 * Math.sin(t * 16) * Math.exp(-t * 4))
      bell.rotation.z = s * (0.11 * sway + 0.49 * Math.sin(t * 21) * Math.exp(-t * 3))
    }
  }
  const elapsed = sec - shower
  bits.visible = elapsed < 3
  if (bits.visible) {
    confetti.forEach(([x, y, z, a], i) => {
      temp.position.set(x + 0.62 * Math.sin(a + elapsed * 4), 8 + y - elapsed * (4 + z), z + 1)
      temp.rotation.set(a + elapsed * 5, a * elapsed, elapsed * 3 + a)
      temp.updateMatrix()
      bits.setMatrixAt(i, temp.matrix)
    })
    bits.instanceMatrix.needsUpdate = true
  }
  renderer.render(scene, cam)
}
