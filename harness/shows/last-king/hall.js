import * as T from './vendor/three.module.min.js'
export function hall(canvas) {
  const r = new T.WebGLRenderer({ canvas, antialias: true }),
    world = new T.Scene(),
    cam = new T.PerspectiveCamera(68, 1, 0.05, 62)
  world.background = new T.Color(0x162230)
  world.fog = new T.FogExp2(0x1b2a35, 0.039)
  const groups = new Map(),
    cube = new T.BoxGeometry(),
    shaft = new T.CylinderGeometry(0.48, 0.5, 1, 12),
    obj = new T.Object3D()
  function put(shape, color, x, y, z, w, h, d, a = 0) {
    const key = shape.uuid + color
    if (!groups.has(key)) groups.set(key, { shape, color, items: [] })
    obj.position.set(x, y, z)
    obj.scale.set(w, h, d)
    obj.rotation.z = a
    obj.updateMatrix()
    groups.get(key).items.push(obj.matrix.clone())
  }
  const block = (...args) => put(cube, ...args),
    column = (...args) => put(shaft, ...args)
  const brass = 0xc69a53,
    stone = 0x655f59,
    black = 0x25252a,
    ruby = 0x731627,
    fire = -1,
    glass = -2
  const glows = []
  function candles(x, y, z, n) {
    for (let i = 0; i < n; i++) {
      const X = x + Math.random() * 0.68 - 0.34,
        Z = z + Math.random() * 0.7 - 0.35,
        h = 0.09 + Math.random() * 0.39
      column(0xffdea4, X, y + h / 2, Z, 0.054, h, 0.054)
      column(fire, X, y + h + 0.045, Z, 0.035, 0.09, 0.035)
    }
    glows.push([x, y + 0.34, z])
  }
  for (let i = -8; i < 8; i++)
    for (let j = -19; j < 16; j++)
      block([0x67615c, 0x555358, 0x55514e][Math.floor(Math.random() * 3)], i + 0.5, -0.063, j + 0.5, 0.994, 0.12, 0.994)
  block(ruby, 0, 0, -2, 3, 0.015, 33)
  for (const s of [-1, 1]) {
    for (const x of [1.27, 1.38]) block(brass, x * s, 0.01, -2, 0.024, 0.013, 33)
    for (let j = -18; j < 14; j++) block(brass, s * 1.32, 0.019, j, 0.09, 0.009, 0.09)
    block(stone, 8 * s, 7, -2, 0.5, 15, 35)
    for (let j = -17; j <= 13; j += 5) {
      const x = 5 * s
      for (let i = 0; i < 8; i++) {
        const a = (Math.PI * i) / 8
        block(black, 7.62 * s, 5 + 1.32 * Math.sin(a), j + 2.5 + 1.32 * Math.cos(a), 0.24, 0.62, 0.23)
      }
      for (let i = -3; i <= 3; i++) {
        const height = 3.5 + Math.sqrt(1.68 - i * i * 0.16)
        block(i % 2 ? black : glass, 7.65 * s, 1.5 + height * 0.5, j + 2.5 + i * 0.38, 0.16, height, 0.25)
      }
      block(brass, 7.5 * s, 1.43, j + 2.5, 0.34, 0.12, 3)

      for (const [h, w, y, c] of [
        [0.42, 1.8, 0.21, black],
        [0.14, 1.6, 0.46, brass],
        [0.65, 1.48, 0.84, stone],
        [0.22, 1.55, 1.23, black],
        [9, 1, 5, stone],
        [0.28, 1.41, 6, brass],
        [0.4, 1.62, 6.25, stone],
      ])
        column(c, x, y, j, w, h, w)
      for (let i = 0; i < 8; i++)
        column(
          i % 2 ? black : stone,
          x + 0.51 * Math.cos(i * 0.785),
          3.65,
          j + 0.51 * Math.sin(i * 0.785),
          0.29,
          4.62,
          0.29,
        )
      for (let i = 0; i < 18; i++) {
        const t = ((i + 0.5) * 1.11) / 18
        for (const [rad, w, d, c] of [
          [9, 0.56, 0.7, stone],
          [8.66, 0.13, 0.74, brass],
          [9.45, 0.17, 0.82, black],
        ])
          block(c, s * (rad * Math.cos(t) - 4), 6.35 + rad * Math.sin(t), j, w, 0.59, d, s * t)
      }
      block(ruby, x * 0.78, 6.7, j, 1.27, 5.6, 0.07)
      for (const side of [-1, 1]) {
        block(brass, x * 0.78 + side * 0.57, 6.7, j + 0.045, 0.024, 5.54, 0.02)
        for (const b of [-1, 1])
          block(brass, x * 0.78 + side * 0.19, 5.25 + b * 0.32, j + 0.048, 0.044, 0.78, 0.024, side * b * 0.55)
      }
      for (const dz of [-0.65, 0.65]) {
        block(black, s * 3.95, 0.35, j + dz, 0.95, 0.7, 1)
        block(brass, s * 3.95, 0.72, j + dz, 0.98, 0.055, 1)
        candles(s * 3.95, 0.76, j + dz, 10)
      }
      for (let k = 0; k < 4; k++) candles(2.35 * s, 0, j + k, 4)
    }
  }
  for (const j of [-18, 15]) {
    block(stone, 0, 7, j, 17, 15, 0.55)
    const z = j - Math.sign(j) * 0.4
    block(black, 0, 2.6, z, 5, 5.2, 0.18)
    for (let i = -10; i <= 10; i++) block(i % 5 ? 0x45261e : brass, i * 0.22, 2.5, z + 0.11, 0.185, 5, 0.09)
    for (let i = 0; i < 32; i++) {
      const t = (i * Math.PI) / 16
      block(i % 2 ? glass : fire, 1.47 * Math.sin(t), 8 + 1.47 * Math.cos(t), z, 0.18, 2.48, 0.09, -t)
      for (const radius of [0.66, 1.45, 2.66])
        block(
          black,
          radius * Math.sin(t),
          8 + radius * Math.cos(t),
          z + 0.08,
          0.11,
          radius * 0.21,
          0.13,
          Math.PI / 2 - t,
        )
      block(brass, 2.85 * Math.sin(t), 8 + 2.85 * Math.cos(t), z, 0.17, 0.59, 0.13, Math.PI / 2 - t)
    }
    for (const s of [-1, 1]) for (let i = 0; i < 4; i++) candles(s * (2.6 + i * 0.8), 0, z - Math.sign(j), 12)
  }
  block(black, 0, 14, -2, 17, 0.7, 36)
  const grain = document.createElement('canvas')
  grain.width = grain.height = 512
  const gc = grain.getContext('2d')
  gc.fillStyle = '#aaa'
  gc.fillRect(0, 0, 512, 512)
  for (let size = 64; size >= 1; size /= 2) {
    for (let x = 0; x < 512; x += size)
      for (let y = 0; y < 512; y += size) {
        gc.fillStyle = Math.random() < 0.5 ? '#fff' : '#000'
        gc.globalAlpha = Math.random() * 0.31
        gc.fillRect(x, y, size, size)
      }
  }
  const map = new T.CanvasTexture(grain)
  for (const { shape, color, items } of groups.values()) {
    const mat =
      color < 0
        ? new T.MeshBasicMaterial({ color: color === fire ? 0xffefb4 : 0xc4f5ff, fog: color !== glass })
        : new T.MeshLambertMaterial({ color, map })
    const mesh = new T.InstancedMesh(shape, mat, items.length)
    items.forEach((m, i) => mesh.setMatrixAt(i, m))
    world.add(mesh)
  }
  world.add(new T.HemisphereLight(0xa3c7ff, 0x977058, 0.66))
  const moon = new T.DirectionalLight(0xaadfff, 1.1)
  moon.position.set(-4, 9, -8)
  world.add(moon)
  const lights = []
  for (let j = -17; j <= 13; j += 5) {
    const l = new T.PointLight(0xff8c36, 36, 8, 1.8)
    l.position.set(0, 2, j)
    world.add(l)
    lights.push(l)
  }
  const c = document.createElement('canvas')
  c.width = c.height = 128
  const g = c.getContext('2d'),
    grad = g.createRadialGradient(64, 64, 0, 64, 64, 64)
  for (const [p, a] of [
    [0, 1],
    [0.1, 0.45],
    [0.4, 0.1],
    [1, 0],
  ])
    grad.addColorStop(p, 'rgba(255,140,48,' + a + ')')
  g.fillStyle = grad
  g.fillRect(0, 0, 128, 128)
  const points = new T.BufferGeometry()
  points.setAttribute('position', new T.Float32BufferAttribute(glows.flat(), 3))
  world.add(
    new T.Points(
      points,
      new T.PointsMaterial({
        map: new T.CanvasTexture(c),
        size: 3,
        transparent: true,
        blending: T.AdditiveBlending,
        depthWrite: false,
      }),
    ),
  )
  let width, height
  return (p, t, bob) => {
    if (width !== innerWidth || height !== innerHeight) {
      width = innerWidth
      height = innerHeight
      r.setPixelRatio(Math.min(devicePixelRatio, 1.5, 1600 / width))
      r.setSize(width, height, false)
      cam.aspect = width / height
      cam.updateProjectionMatrix()
    }
    cam.position.set(p.x, 1.62 + bob + 0.009 * Math.sin(t), p.z)
    cam.rotation.set(0.09 + p.pitch, p.yaw, 0, 'YXZ')
    lights.forEach((l, i) => (l.intensity = 60 + 2 * Math.sin(t * 4 + i) + Math.sin(13 * t + i)))
    r.render(world, cam)
  }
}
