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
  camera = new T.PerspectiveCamera(68, 1, 0.08, 125)
scene.add(camera)
const renderer = new T.WebGLRenderer({
  canvas: document.querySelector('canvas'),
  antialias: true,
  powerPreference: 'high-performance',
})
renderer.toneMapping = T.ACESFilmicToneMapping
renderer.shadowMap.enabled = true
renderer.shadowMap.type = T.PCFSoftShadowMap
renderer.toneMappingExposure = 1.12
function resize() {
  camera.aspect = innerWidth / innerHeight
  camera.fov = Math.max(57, (2 * Math.atan(0.91 / camera.aspect) * 180) / PI)
  camera.updateProjectionMatrix()
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1600 / innerWidth))
  renderer.setSize(innerWidth, innerHeight, false)
}
resize()
addEventListener('resize', resize)
export const draw = () => renderer.render(scene, camera)
export const mat = (color, opts = {}) => new T.MeshStandardMaterial({ color, roughness: 0.78, ...opts })
export const flat = (color) => new T.MeshBasicMaterial({ color })
export function texture(name) {
  const map = new T.TextureLoader().load(new URL(name, import.meta.url).href)
  map.colorSpace = T.SRGBColorSpace
  map.wrapS = map.wrapT = T.RepeatWrapping
  map.anisotropy = 4
  return map
}
// Ring-based body forms give clothing and faces a shaped silhouette without
// relying on high polygon counts.
export function form(parent, material, rings, folds = 0, steps = 40) {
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
  const geometry = new T.BufferGeometry()
  geometry.setAttribute('position', new T.Float32BufferAttribute(positions, 3))
  geometry.setAttribute('uv', new T.Float32BufferAttribute(uv, 2))
  geometry.setIndex(indices)
  geometry.computeVertexNormals()
  return mesh(parent, geometry, material)
}
export function contact(parent, x, y, z, w, h) {
  const shadow = art(parent, x, y, z, w, h, (ctx, W, H) => {
    ctx.scale(W, H)
    const gradient = ctx.createRadialGradient(0.5, 0.5, 0, 0.5, 0.5, 0.5)
    gradient.addColorStop(0, 'rgba(10,5,3,.88)')
    gradient.addColorStop(0.46, 'rgba(14,7,3,.55)')
    gradient.addColorStop(1, 'rgba(10,4,1,0)')
    ctx.fillStyle = gradient
    ctx.fillRect(0, 0, 1, 1)
  })
  shadow.rotation.x = -PI / 2
  return shadow
}
const marble = texture('marble.png')
export const stone = (color = 0xfff2db, roughness = 0.45) =>
  mat(color, { map: marble, bumpMap: marble, bumpScale: 0.018, roughness: Math.max(roughness, 0.7) })
export const ivory = stone(0xb9aa91, 0.82),
  gold = mat(0x9c773d, { metalness: 0.28, roughness: 0.48 }),
  steel = mat(0x59616a, { metalness: 0.26, roughness: 0.62 }),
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
  ball(a, m, 0, 0, 0, 0.051, 0.062, 0.019)
  for (let i = 0; i < 4; i++) {
    const len = [0.068, 0.085, 0.091, 0.078][i],
      u = (i - 1.5) * 0.023
    const f = mesh(a, new T.CapsuleGeometry(0.0105, len, 5, 10), m, u, 0.04 + len / 2, 0)
    f.rotation.z = -u * 3
  }
  ball(a, m, 0.055, 0.002, 0, 0.017, 0.047, 0.016).rotation.z = -0.75
  return a
}
export function light(p, color, power, x, y, z, range = 12) {
  return add(p, new T.PointLight(color, power, range, 2), x, y, z)
}
export const sun = add(scene, new T.DirectionalLight(0xffe0ac, 3))
sun.castShadow = true
sun.shadow.mapSize.set(2048, 2048)
sun.shadow.radius = 3
Object.assign(sun.shadow.camera, { left: -10, right: 10, top: 10, bottom: -10, near: 0.1, far: 48 })
sun.shadow.normalBias = 0.012
sun.shadow.bias = -0.00015
scene.add(sun.target)
export const sky = add(scene, new T.HemisphereLight(0xfff6ea, 0x966e5a, 1.4))
export function atmosphere(color, density, ambient, direct) {
  scene.background = new T.Color(color)
  scene.fog = new T.FogExp2(color, density)
  sky.intensity = ambient
  sun.intensity = direct
  sun.position.copy(camera.position).add(v(-9, 10, -7))
  sun.target.position.copy(camera.position).add(v(0, 0, -4))
}
