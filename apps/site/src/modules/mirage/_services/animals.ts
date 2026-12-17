import type { Mesh, Point } from './solid'

const sides = [-1, 1]
const ink = 0x291b36
const ivory = 0xfff3ce

// Fold a triangle along three seams. A ridge gives the ears, feathers and mane a silhouette in profile and from above.
function facet(m: Mesh, a: Point, b: Point, tip: Point, ridge: Point, face: number, edge = face) {
  m.tri(a, tip, ridge, face)
  m.tri(ridge, tip, b, edge)
  m.tri(b, a, ridge, edge)
  m.tri(a, b, tip, edge)
}

function eyes(m: Mesh, x: number, y: number, z: number, r = 0.032) {
  for (const side of sides) {
    m.oval([x, y, side * z], [r, r * 1.16, r * 0.86], ink, 5)
    m.tri(
      [x, y + r, side * z],
      [x + r, y + r * 0.33, side * (z + r * 0.55)],
      [x, y + r * 0.26, side * (z + r)],
      0xffffff,
    )
  }
}

// Front and opposite hind legs move together. Leave a small bend at the hock and the wrist.
function legs(
  m: Mesh,
  hip: number,
  shoulder: number,
  width: number,
  height: number,
  radius: number,
  coat: number,
  sock: number,
  foot: number,
) {
  for (const side of sides) {
    for (const front of sides) {
      m.joint = front === side ? 1 : -1
      const x = front > 0 ? shoulder : hip
      const z = side * width
      const knee: Point = [x + front * 0.024, height * 0.52, z]
      const ankle: Point = [x + 0.026 * front, radius * 0.46, z]
      m.tube([x, height, z], knee, radius, radius * 0.64, coat, 6)
      m.tube(knee, ankle, radius * 0.66, radius * 0.5, sock, 6)
      m.oval([ankle[0] + 0.018, ankle[1], z], [radius * 0.87, ankle[1], radius * 0.7], foot, 6)
    }
  }
  m.joint = 0
}

function eagle(m: Mesh) {
  const plum = 0x57478a,
    blue = 0x368ed7,
    gold = 0xffb126
  m.oval([0, 0.43, 0], [0.4, 0.205, 0.205], plum, 8)
  m.tube([0.13, 0.46, 0], [0.29, 0.62, 0], 0.192, 0.15, ivory, 7)
  m.oval([0.32, 0.61, 0], [0.19, 0.171, 0.171], 0xfffbed, 8)
  m.tube([0.445, 0.6, 0], [0.595, 0.57, 0], 0.087, 0.047, gold, 6)
  m.tube([0.588, 0.59, 0], [0.58, 0.478, 0], 0.049, 0.003, 0xff8327, 5)
  for (const s of sides) {
    // Tail fan and swept brow.
    facet(m, [-0.19, 0.36, 0], [-0.24, 0.48, 0.1 * s], [-0.69, 0.36, 0.235 * s], [-0.65, 0.32, 0], 0xfffef4, 0xbce5ff)
    m.tube([0.31, 0.694, s * 0.145], [0.463, 0.637, s * 0.1], 0.041, 0.026, ivory, 5)
    m.joint = s === 1 ? 1 : -1
    m.tube([-0.03, 0.34, s * 0.091], [-0.085, 0.096, s * 0.099], 0.072, 0.032, gold, 5)
    m.tube([-0.123, 0.074, s * 0.099], [0.036, 0.035, s * 0.099], 0.047, 0.033, gold, 5)
    m.tube([0.025, 0.041, s * 0.099], [0.066, 0, s * 0.102], 0.026, 0.003, ink, 5)
    m.joint = 2
    const shoulder: Point = [0.17, 0.5, 0.075 * s]
    const elbow: Point = [0.12, 0.73, 0.49 * s]
    const wrist: Point = [-0.07, 0.9, 0.86 * s]
    const back: Point = [-0.315, 0.45, 0.11 * s]
    const fold: Point = [-0.19, 0.62, 0.54 * s]
    facet(m, shoulder, back, elbow, fold, blue, plum)
    facet(m, elbow, fold, wrist, [-0.32, 0.78, 0.82 * s], 0x6fe0f5, blue)
    // Five primary feathers. The long fingers are separate all the way to the tips.
    for (let i = 0; i < 5; i++) {
      const t = i / 4
      facet(
        m,
        [-0.06 - 0.13 * t, 0.9 - 0.3 * t, (0.84 - 0.42 * t) * s],
        [-0.26 - 0.03 * t, 0.77 - 0.24 * t, (0.79 - 0.45 * t) * s],
        [-0.34 - 0.29 * t, 1.09 - 0.51 * t, (1.15 - 0.73 * t) * s],
        [-0.28 - 0.07 * t, 0.89 - 0.27 * t, (0.88 - 0.5 * t) * s],
        i % 2 ? 0x665dc9 : 0x3b459b,
        0x312d6e,
      )
    }
    m.joint = 0
  }
  eyes(m, 0.41, 0.642, 0.132)
}

function fox(m: Mesh) {
  const red = 0xff6025,
    orange = 0xff903c,
    brown = 0x532444
  legs(m, -0.19, 0.207, 0.101, 0.435, 0.082, red, brown, ink)
  m.oval([0.023, 0.439, 0], [0.36, 0.167, 0.164], red, 8)
  m.tube([0.17, 0.4, 0], [0.336, 0.648, 0], 0.14, 0.16, orange, 7)
  m.oval([0.3, 0.513, 0], [0.093, 0.175, 0.135], ivory, 6)
  // The brush doubles back. Its white point clears the line of the back.
  m.tube([-0.215, 0.44, 0], [-0.475, 0.42, 0], 0.064, 0.145, red, 7)
  m.oval([-0.46, 0.441, 0], [0.146, 0.149, 0.148], red, 7)
  m.tube([-0.464, 0.414, 0], [-0.59, 0.664, 0], 0.144, 0.123, orange, 7)
  m.tube([-0.585, 0.646, 0], [-0.54, 0.885, 0], 0.134, 0.003, ivory, 7)
  m.oval([0.35, 0.689, 0], [0.205, 0.177, 0.192], red, 8)
  m.tube([0.424, 0.646, 0], [0.631, 0.607, 0], 0.108, 0.037, ivory, 6)
  m.oval([0.629, 0.63, 0], [0.048, 0.039, 0.052], ink, 5)
  for (const s of sides) {
    facet(
      m,
      [0.21, 0.753, 0.05 * s],
      [0.397, 0.78, 0.105 * s],
      [0.23, 1.05, 0.181 * s],
      [0.287, 0.803, 0.195 * s],
      orange,
      brown,
    )
    m.tri([0.314, 0.833, 0.182 * s], [0.365, 0.811, 0.133 * s], [0.26, 0.975, 0.174 * s], 0xffb8ba)
    facet(
      m,
      [0.35, 0.513, 0.094 * s],
      [0.489, 0.632, 0.12 * s],
      [0.124, 0.665, 0.19 * s],
      [0.332, 0.638, 0.199 * s],
      ivory,
      0xffdeaa,
    )
  }
  eyes(m, 0.462, 0.703, 0.151)
}

function elephant(m: Mesh) {
  const sky = 0x79bfff,
    blue = 0x6990eb,
    indigo = 0x6666bf
  legs(m, -0.32, 0.126, 0.135, 0.54, 0.145, blue, sky, 0xc6e3ff)
  m.tube([-0.426, 0.67, 0], [-0.57, 0.296, 0], 0.024, 0.015, blue, 5)
  m.tube([-0.565, 0.347, 0], [-0.593, 0.21, 0], 0.041, 0.005, indigo, 5)
  m.oval([-0.128, 0.58, 0], [0.428, 0.349, 0.308], blue, 9)
  m.oval([0.302, 0.671, 0], [0.247, 0.269, 0.254], sky, 8)
  // The upturned trunk sits between two ivory tusks.
  m.tube([0.43, 0.666, 0], [0.494, 0.26, 0], 0.113, 0.068, sky, 7)
  m.tube([0.485, 0.285, 0], [0.595, 0.219, 0], 0.074, 0.06, blue, 7)
  m.tube([0.56, 0.217, 0], [0.718, 0.321, 0], 0.063, 0.046, sky, 7)
  m.tube([0.699, 0.301, 0], [0.71, 0.554, 0], 0.047, 0.06, sky, 7)
  m.oval([0.71, 0.555, 0], [0.041, 0.009, 0.041], indigo, 6)
  for (const s of sides) {
    m.oval([0.138, 0.694, s * 0.22], [0.219, 0.275, 0.081], indigo, 8)
    m.oval([0.116, 0.72, s * 0.257], [0.181, 0.21, 0.061], 0xca9cff, 7)
    facet(
      m,
      [0.26, 0.8, s * 0.283],
      [0.228, 0.57, s * 0.283],
      [0.019, 0.705, s * 0.317],
      [0.21, 0.695, s * 0.333],
      0xffa6bc,
      0xee91c8,
    )
    m.tube([0.364, 0.553, s * 0.136], [0.507, 0.454, s * 0.153], 0.048, 0.032, ivory, 6)
    m.tube([0.49, 0.451, s * 0.153], [0.623, 0.498, s * 0.176], 0.035, 0.003, ivory, 6)
  }
  eyes(m, 0.423, 0.696, 0.211, 0.035)
}

function giraffe(m: Mesh) {
  const sun = 0xffbc32,
    umber = 0x8d3c39,
    tan = 0xffdd87
  legs(m, -0.219, 0.15, 0.092, 0.681, 0.067, sun, tan, umber)
  m.oval([-0.055, 0.71, 0], [0.359, 0.194, 0.165], sun, 8)
  m.tube([-0.37, 0.75, 0], [-0.47, 0.431, 0], 0.018, 0.012, sun, 5)
  m.tube([-0.466, 0.453, 0], [-0.515, 0.32, 0], 0.042, 0.003, umber, 5)
  m.tube([0.117, 0.789, 0], [0.345, 1.371, 0], 0.154, 0.078, sun, 8)
  m.tube([0.012, 0.808, 0], [0.271, 1.372, 0], 0.055, 0.03, umber, 5)
  m.oval([0.396, 1.388, 0], [0.169, 0.13, 0.124], sun, 7)
  m.oval([0.53, 1.334, 0], [0.127, 0.084, 0.097], tan, 7)
  for (const s of sides) {
    m.tube([0.373, 1.446, s * 0.052], [0.352, 1.581, s * 0.085], 0.029, 0.021, sun, 5)
    m.oval([0.352, 1.58, s * 0.085], [0.037, 0.038, 0.036], umber, 5)
    facet(
      m,
      [0.332, 1.372, 0.077 * s],
      [0.369, 1.452, 0.075 * s],
      [0.18, 1.472, 0.196 * s],
      [0.274, 1.415, 0.157 * s],
      sun,
      0xff9261,
    )
    m.oval([0.609, 1.352, 0.066 * s], [0.018, 0.016, 0.013], umber, 5)
    // Uneven chestnut patches follow the flank and tapered neck.
    for (const [x, y, z, r] of [
      [-0.29, 0.746, 0.116, 0.062],
      [-0.157, 0.659, 0.143, 0.067],
      [-0.071, 0.816, 0.132, 0.064],
      [0.027, 0.692, 0.151, 0.049],
      [0.145, 0.807, 0.131, 0.062],
      [0.148, 0.949, 0.123, 0.051],
      [0.26, 1.034, 0.109, 0.05],
      [0.24, 1.154, 0.103, 0.047],
      [0.337, 1.25, 0.084, 0.038],
    ] as const) {
      facet(
        m,
        [x - r, y + r * 0.54, z * s],
        [x + r * 0.63, y + r, z * s],
        [x + r * 0.64, y - r, z * s],
        [x - r * 0.68, y - r * 0.73, (z + 0.019) * s],
        umber,
      )
    }
  }
  eyes(m, 0.449, 1.415, 0.104, 0.027)
}

function rhino(m: Mesh) {
  const jade = 0x39bcad,
    sage = 0x72e3c4,
    pine = 0x28657b
  legs(m, -0.297, 0.133, 0.133, 0.427, 0.135, jade, 0x3aa0ac, pine)
  m.tube([-0.426, 0.539, 0], [-0.609, 0.32, 0], 0.027, 0.011, jade, 5)
  m.tube([-0.598, 0.335, 0], [-0.668, 0.257, 0], 0.037, 0.002, pine, 5)
  m.oval([-0.142, 0.488, 0], [0.437, 0.29, 0.27], jade, 8)
  m.oval([0.081, 0.527, 0], [0.246, 0.319, 0.297], 0x51cdbc, 8)
  m.tube([0.177, 0.579, 0], [0.53, 0.38, 0], 0.228, 0.151, jade, 7)
  m.oval([0.544, 0.364, 0], [0.15, 0.132, 0.169], sage, 7)
  m.tube([0.402, 0.55, 0], [0.445, 0.748, 0], 0.082, 0.003, 0xffcf85, 6)
  m.tube([0.553, 0.444, 0], [0.57, 0.651, 0], 0.106, 0.059, ivory, 7)
  m.tube([0.568, 0.64, 0], [0.677, 0.877, 0], 0.062, 0.002, ivory, 7)
  for (const s of sides) {
    facet(
      m,
      [0.279, 0.658, 0.12 * s],
      [0.166, 0.655, 0.127 * s],
      [0.193, 0.861, 0.213 * s],
      [0.25, 0.753, 0.208 * s],
      pine,
      sage,
    )
    m.oval([0.631, 0.389, 0.132 * s], [0.033, 0.022, 0.016], pine, 5)
    m.tube([0.262, 0.622, s * 0.182], [0.392, 0.551, s * 0.193], 0.039, 0.022, sage, 5)
  }
  eyes(m, 0.374, 0.506, 0.19, 0.031)
}

function lion(m: Mesh) {
  const gold = 0xffad2b,
    bronze = 0xbd3a31,
    scarlet = 0xff592e
  legs(m, -0.274, 0.209, 0.112, 0.468, 0.106, gold, 0xf58c32, 0xffcc62)
  m.oval([-0.066, 0.488, 0], [0.387, 0.208, 0.195], gold, 8)
  m.tube([-0.38, 0.527, 0], [-0.544, 0.396, 0], 0.032, 0.024, gold, 6)
  m.tube([-0.524, 0.397, 0], [-0.665, 0.505, 0], 0.027, 0.024, gold, 6)
  m.tube([-0.655, 0.491, 0], [-0.663, 0.702, 0], 0.025, 0.021, gold, 6)
  m.tube([-0.666, 0.643, 0], [-0.605, 0.78, 0], 0.059, 0.003, bronze, 6)
  // Radial locks surround the face. Stagger the two planes so the tips catch different light.
  m.oval([0.215, 0.687, 0], [0.31, 0.321, 0.3], bronze, 8)
  for (const s of sides) {
    for (let i = 0; i < 11; i++) {
      const angle = (i * 2 * Math.PI) / 11
      const lock = (offset: number, r: number, z: number): Point => [
        0.211 + r * Math.cos(angle + offset),
        0.689 + r * Math.sin(angle + offset),
        z * s,
      ]
      facet(
        m,
        lock(-0.35, 0.224, 0.17),
        lock(0.35, 0.224, 0.17),
        lock(0.15, i % 2 ? 0.386 : 0.349, 0.102),
        lock(0, 0.174, 0.286),
        i % 2 ? scarlet : 0xe84025,
        bronze,
      )
    }
    m.oval([0.382, 0.904, s * 0.164], [0.091, 0.084, 0.069], gold, 6)
    m.oval([0.388, 0.912, s * 0.208], [0.056, 0.05, 0.039], bronze, 5)
  }
  m.oval([0.473, 0.71, 0], [0.192, 0.195, 0.212], gold, 8)
  m.oval([0.59, 0.64, 0], [0.109, 0.091, 0.16], ivory, 7)
  m.oval([0.67, 0.687, 0], [0.048, 0.039, 0.078], ink, 6)
  eyes(m, 0.578, 0.746, 0.165, 0.034)
}

const animals = [eagle, fox, elephant, giraffe, rhino, lion]

export function animal(mesh: Mesh, index: number) {
  mesh.joint = 0
  animals[index]?.(mesh)
}
