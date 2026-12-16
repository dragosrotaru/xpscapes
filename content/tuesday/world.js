import * as T from './vendor/three.module.min.js'
export { T }
export const PI = Math.PI,
  v = (...a) => new T.Vector3(...a)
export const clamp = (x) => Math.min(1, Math.max(0, x))
export function ease(a, b, t) {
  let x = clamp((t - a) / (b - a))
  return x * x * (3 - 2 * x)
}
export function path(t, keys) {
  let i = keys.findIndex((k) => k[0] > t)
  if (i <= 0) return (i === 0 ? keys[0] : keys.at(-1)).slice(1)
  const a = keys[i - 1],
    b = keys[i],
    u = ease(a[0], b[0], t)
  return a.slice(1).map((n, j) => n + (b[j + 1] - n) * u)
}
export const scene = new T.Scene(),
  camera = new T.PerspectiveCamera(62, 1, 0.018, 110)
scene.add(camera)
const renderer = new T.WebGLRenderer({
  canvas: document.querySelector('canvas'),
  antialias: true,
  powerPreference: 'high-performance',
})
renderer.toneMapping = T.ACESFilmicToneMapping
renderer.shadowMap.enabled = true
renderer.shadowMap.type = T.PCFShadowMap
function resize() {
  camera.aspect = innerWidth / innerHeight
  camera.fov = Math.max(57, (2 * Math.atan(0.91 / camera.aspect) * 180) / PI)
  camera.updateProjectionMatrix()
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1920 / innerWidth))
  renderer.setSize(innerWidth, innerHeight, false)
}
resize()
addEventListener('resize', resize)
import { lens } from './optics.js'
export const draw = lens(renderer, camera, scene)
export const mat = (color, opts = {}) => new T.MeshStandardMaterial({ color, roughness: 0.62, ...opts })
export const flat = (color) => new T.MeshBasicMaterial({ color })
export function texture(name) {
  const map = new T.TextureLoader().load(new URL(name, import.meta.url).href)
  map.colorSpace = T.SRGBColorSpace
  map.wrapS = map.wrapT = T.RepeatWrapping
  map.anisotropy = 4
  return map
}
// Rings from the soles to the crown. Each row is height, half-width, depth and center offset.
export function form(parent, m, rings, folds = 0, steps = 40) {
  const positions = [],
    uv = [],
    indices = []
  for (let j = 0; j < rings.length; j++) {
    const [y, w, d, z = 0, x = 0] = rings[j]
    const h = (y - rings[0][0]) / (rings.at(-1)[0] - rings[0][0])
    for (let i = 0; i <= steps; i++) {
      const a = (i / steps - 0.5) * 2 * PI,
        s = Math.sin(a),
        c = Math.cos(a)
      const ripple =
        folds * (Math.sin(a * 9 + 3 * h) + 0.6 * Math.sin(31 * h + 4 * s) + 0.28 * Math.cos(71 * h - 7 * s))
      positions.push(x + (w + ripple) * s, y, z + (d + ripple) * c)
      uv.push(0.5 + s * 0.484, h)
      if (i && j) {
        const k = positions.length / 3 - 1
        indices.push(k - steps - 2, k - steps - 1, k, k - steps - 2, k, k - 1)
      }
    }
  }
  const g = new T.BufferGeometry()
  g.setAttribute('position', new T.Float32BufferAttribute(positions, 3))
  g.setAttribute('uv', new T.Float32BufferAttribute(uv, 2))
  g.setIndex(indices)
  g.computeVertexNormals()
  return mesh(parent, g, m)
}
export function contact(parent, x, y, z, w, h) {
  const o = art(parent, x, y, z, w, h, (ctx, W, H) => {
    ctx.scale(W, H)
    const grad = ctx.createRadialGradient(0.5, 0.5, 0, 0.5, 0.5, 0.5)
    grad.addColorStop(0, 'rgba(10,5,3,.88)')
    grad.addColorStop(0.46, 'rgba(14,7,3,.55)')
    grad.addColorStop(1, 'rgba(10,4,1,0)')
    ctx.fillStyle = grad
    ctx.fillRect(0, 0, 1, 1)
  })
  o.rotation.x = -PI / 2
  return o
}
const marble = texture('marble.png')
export const stone = (color = 0xfff2db, roughness = 0.45) =>
  mat(color, { map: marble, bumpMap: marble, bumpScale: 0.012, roughness })
export const ivory = stone(),
  gold = mat(0xba8436, { metalness: 0.48, roughness: 0.27 }),
  steel = mat(0x65727c, { metalness: 0.42 }),
  black = mat(0x151419),
  wood = stone(0x60311e),
  skin = mat(0xc18a6b)
export function add(parent, obj, x = 0, y = 0, z = 0) {
  parent.add(obj)
  obj.position.set(x, y, z)
  return obj
}
export const group = (p, ...a) => add(p, new T.Group(), ...a)
export function mesh(p, geo, m, ...a) {
  const o = add(p, new T.Mesh(geo, m), ...a)
  o.castShadow = !m.transparent
  o.receiveShadow = true
  return o
}
const cube = new T.BoxGeometry(),
  sphere = new T.SphereGeometry(1, 24, 16),
  tube = new T.CylinderGeometry(1, 1, 1, 32)
export function box(p, m, x, y, z, w, h, d) {
  let o = mesh(p, cube, m, x, y, z)
  o.scale.set(w, h, d)
  return o
}
export function ball(p, m, x, y, z, w, h = w, d = w) {
  let o = mesh(p, sphere, m, x, y, z)
  o.scale.set(w, h, d)
  return o
}
export function cyl(p, m, x, y, z, r, h) {
  let o = mesh(p, tube, m, x, y, z)
  o.scale.set(r, h, r)
  return o
}
export function rod(p, m, a, b, r) {
  let A = v(...a),
    B = v(...b),
    o = cyl(p, m, ...A.clone().lerp(B, 0.5).toArray(), r, A.distanceTo(B))
  o.quaternion.setFromUnitVectors(v(0, 1, 0), B.sub(A).normalize())
  return o
}
export function line(p, m, points, r = 0.009) {
  return mesh(p, new T.TubeGeometry(new T.CatmullRomCurve3(points.map((q) => v(...q))), points.length * 3, r, 6), m)
}
export function art(p, x, y, z, w, h, paint, glow = false) {
  let c = document.createElement('canvas')
  c.width = 1024
  c.height = Math.round((c.width * h) / w)
  let g = c.getContext('2d')
  function update(fn) {
    g.clearRect(0, 0, c.width, c.height)
    fn(g, c.width, c.height)
    map.needsUpdate = true
  }
  const map = new T.CanvasTexture(c)
  map.colorSpace = T.SRGBColorSpace
  map.anisotropy = 4
  update(paint)
  let opts = { map, transparent: true, side: T.DoubleSide, depthWrite: false }
  const o = mesh(p, new T.PlaneGeometry(w, h), glow ? new T.MeshBasicMaterial(opts) : mat(0xffffff, opts), x, y, z)
  o.update = update
  return o
}
export function label(p, text, x, y, z, w, h, bg, ink, font = 'Georgia') {
  return art(p, x, y, z, w, h, (g, W, H) => {
    if (bg) {
      g.fillStyle = bg
      g.fillRect(0, 0, W, H)
    }
    g.fillStyle = ink
    g.font = 'bold ' + Math.min(H * 0.7, 1600 / text.length) + 'px ' + font
    g.textAlign = 'center'
    g.textBaseline = 'middle'
    g.fillText(text, W / 2, H / 2, W * 0.93)
  })
}
export function hand(p, m, x, y, z) {
  const a = group(p, x, y, z)
  form(a, m, [
    [-0.067, 0.026, 0.017],
    [-0.048, 0.032, 0.018],
    [-0.029, 0.038, 0.019],
    [-0.003, 0.043, 0.02],
    [0.027, 0.044, 0.017],
    [0.041, 0.04, 0.015],
    [0.05, 0.029, 0.009],
    [0.053, 0.006, 0.006],
  ])
  const nail = m === skin ? mat(0xcc9480, { roughness: 0.32 }) : m
  for (let i = 0; i < 4; i++) {
    const len = [0.058, 0.076, 0.086, 0.078][i],
      u = (i - 1.5) * 0.021
    const f = group(a, u, i === 0 ? 0.029 : 0.04, 0)
    f.rotation.z = -u * 3.1
    const finger = form(f, m, [
      [0, 0.011, 0.012],
      [0.024, 0.0098, 0.01],
      [0.037, 0.01, 0.009],
      [0.04, 0.009, 0.0095],
      [0.051, 0.0087, 0.008],
      [0.064, 0.0083, 0.008],
      [0.073, 0.008, 0.008],
      [0.078, 0.007, 0.006],
      [0.081, 0.003, 0.003],
      [0.082, 0.001, 0.001],
    ])
    finger.scale.y = len / 0.082
    ball(f, nail, 0, len * 0.89, 0.007, 0.0057, 0.0076, 0.0015)
    if (m === skin) for (const t of [0.46, 0.77]) ball(f, mat(0x99634d), 0, len * t, 0.008, 0.006, 0.00052, 0.0009)
  }
  const thumb = group(a, 0.028, -0.023, -0.003)
  thumb.rotation.z = -0.87
  form(thumb, m, [
    [0, 0.02, 0.016],
    [0.028, 0.015, 0.015],
    [0.046, 0.012, 0.012],
    [0.058, 0.011, 0.01],
    [0.069, 0.01, 0.009],
    [0.076, 0.002, 0.002],
  ])
  ball(thumb, nail, 0, 0.062, 0.009, 0.007, 0.009, 0.0015)

  return a
}
export function light(p, color, power, x, y, z, range = 12) {
  return add(p, new T.PointLight(color, power, range, 2), x, y, z)
}
export const sun = add(scene, new T.DirectionalLight(0xffe6bf, 3))
sun.castShadow = true
sun.shadow.mapSize.set(2048, 2048)
Object.assign(sun.shadow.camera, { left: -10, right: 10, top: 10, bottom: -10, near: 0.1, far: 48 })
sun.shadow.normalBias = 0.004
sun.shadow.bias = -0.00015
scene.add(sun.target)
export const sky = add(scene, new T.HemisphereLight(0xc1d6ec, 0x916750, 1.4))
export function atmosphere(color, density, ambient, direct) {
  scene.background = new T.Color(color)
  scene.fog = new T.FogExp2(color, density)
  sky.intensity = ambient
  sun.intensity = direct
  sun.position.copy(camera.position).add(v(-9, 10, -7))
  sun.target.position.copy(camera.position).add(v(0, 0, -4))
}
