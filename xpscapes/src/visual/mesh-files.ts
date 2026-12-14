/**
 * Reads a 3D model file into one list of triangles: GLB (glTF 2 in one file), OBJ and STL.
 * Only the shape and the plain colours are read. Not read: texture pictures, bones, animation,
 * and files that are compressed with Draco or Meshopt.
 */

/** One mesh. Each vertex has 9 numbers: position (3), normal (3), colour (3). `indices` has 3 for each triangle. */
export type Mesh = { vertices: Float32Array; indices: Uint32Array }

/** The parts of a model before they become one mesh. A part with no normals gets smooth ones. */
type Part = { positions: Float32Array; normals: Float32Array | null; colors: Float32Array | null; indices: Uint32Array }

const MAX_VERTICES = 4_000_000
/** A model with more triangles is made lighter when it loads. A museum scan can have a million. */
const MAX_TRIANGLES = 120_000

type Matrix = Float32Array

function identity(): Matrix {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
}

/** Column-major 4x4, as in glTF and WebGPU. */
function multiply(a: Matrix, b: Matrix): Matrix {
  const out = new Float32Array(16)
  for (let column = 0; column < 4; column++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0
      for (let k = 0; k < 4; k++) sum += a[k * 4 + row]! * b[column * 4 + k]!
      out[column * 4 + row] = sum
    }
  }
  return out
}

// ------------------------------------------------------------------ GLB

type Gltf = {
  scene?: number
  scenes?: { nodes?: number[] }[]
  nodes?: {
    children?: number[]
    mesh?: number
    matrix?: number[]
    translation?: number[]
    rotation?: number[]
    scale?: number[]
  }[]
  meshes?: {
    primitives: {
      attributes: Record<string, number>
      indices?: number
      material?: number
      mode?: number
      extensions?: object
    }[]
  }[]
  materials?: { pbrMetallicRoughness?: { baseColorFactor?: number[] } }[]
  accessors?: {
    bufferView?: number
    byteOffset?: number
    componentType: number
    normalized?: boolean
    count: number
    type: string
  }[]
  bufferViews?: { byteOffset?: number; byteLength: number; byteStride?: number; extensions?: object }[]
  extensionsRequired?: string[]
}

const COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }

/** The transform of a node: its matrix, or its move, turn (a quaternion) and size. */
function nodeMatrix(node: NonNullable<Gltf['nodes']>[number]): Matrix {
  if (node.matrix) return new Float32Array(node.matrix)
  const [tx = 0, ty = 0, tz = 0] = node.translation ?? []
  const [x = 0, y = 0, z = 0, w = 1] = node.rotation ?? []
  const [sx = 1, sy = 1, sz = 1] = node.scale ?? []
  return new Float32Array([
    (1 - 2 * (y * y + z * z)) * sx,
    2 * (x * y + z * w) * sx,
    2 * (x * z - y * w) * sx,
    0,
    2 * (x * y - z * w) * sy,
    (1 - 2 * (x * x + z * z)) * sy,
    2 * (y * z + x * w) * sy,
    0,
    2 * (x * z + y * w) * sz,
    2 * (y * z - x * w) * sz,
    (1 - 2 * (x * x + y * y)) * sz,
    0,
    tx,
    ty,
    tz,
    1,
  ])
}

function parseGlb(buffer: ArrayBuffer): Part[] {
  const view = new DataView(buffer)
  if (view.getUint32(0, true) !== 0x46546c67) throw new Error('The file is not a GLB file.')
  const jsonLength = view.getUint32(12, true)
  const gltf = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLength))) as Gltf
  const binaryAt = 20 + jsonLength + 8
  if (binaryAt > buffer.byteLength) throw new Error('The GLB file has no data part.')
  const squeezed = gltf.extensionsRequired?.find((name) => /draco|meshopt/i.test(name))
  if (squeezed) throw new Error(`The model is compressed (${squeezed}). Save it with no compression.`)

  /** The numbers of an accessor, as floats. A whole-number type with `normalized` becomes 0 to 1. */
  const read = (index: number): { data: Float32Array; size: number } => {
    const accessor = gltf.accessors?.[index]
    const bufferView = gltf.bufferViews?.[accessor?.bufferView ?? -1]
    if (!accessor || !bufferView) throw new Error('The GLB file names data that it does not have.')
    const size = COMPONENTS[accessor.type]
    if (!size) throw new Error(`The GLB file has data of the type ${accessor.type}, which is not read.`)
    const kinds: Record<number, [number, (at: number) => number, number]> = {
      5120: [1, (at) => view.getInt8(at), 127],
      5121: [1, (at) => view.getUint8(at), 255],
      5122: [2, (at) => view.getInt16(at, true), 32767],
      5123: [2, (at) => view.getUint16(at, true), 65535],
      5125: [4, (at) => view.getUint32(at, true), 1],
      5126: [4, (at) => view.getFloat32(at, true), 1],
    }
    const kind = kinds[accessor.componentType]
    if (!kind) throw new Error('The GLB file has a number type that is not read.')
    const [bytes, get, full] = kind
    const start = binaryAt + (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0)
    const stride = bufferView.byteStride ?? bytes * size
    const scale = accessor.normalized ? 1 / full : 1
    const data = new Float32Array(accessor.count * size)
    for (let i = 0; i < accessor.count; i++) {
      for (let c = 0; c < size; c++) data[i * size + c] = get(start + i * stride + c * bytes) * scale
    }
    return { data, size }
  }

  const parts: Part[] = []
  const visit = (index: number, parent: Matrix): void => {
    const node = gltf.nodes?.[index]
    if (!node) return
    const world = multiply(parent, nodeMatrix(node))
    for (const primitive of gltf.meshes?.[node.mesh ?? -1]?.primitives ?? []) {
      // Only triangles (4, and the default). Lines and points are not drawn.
      if ((primitive.mode ?? 4) !== 4 || primitive.attributes.POSITION === undefined) continue
      if (primitive.extensions && 'KHR_draco_mesh_compression' in primitive.extensions) {
        throw new Error('The model is compressed with Draco. Save it with no compression.')
      }
      const local = read(primitive.attributes.POSITION).data
      const count = local.length / 3
      const positions = new Float32Array(count * 3)
      for (let i = 0; i < count; i++) {
        const [x, y, z] = [local[i * 3]!, local[i * 3 + 1]!, local[i * 3 + 2]!]
        positions[i * 3] = world[0]! * x + world[4]! * y + world[8]! * z + world[12]!
        positions[i * 3 + 1] = world[1]! * x + world[5]! * y + world[9]! * z + world[13]!
        positions[i * 3 + 2] = world[2]! * x + world[6]! * y + world[10]! * z + world[14]!
      }
      let normals: Float32Array | null = null
      if (primitive.attributes.NORMAL !== undefined) {
        const given = read(primitive.attributes.NORMAL).data
        normals = new Float32Array(count * 3)
        for (let i = 0; i < count; i++) {
          const [x, y, z] = [given[i * 3]!, given[i * 3 + 1]!, given[i * 3 + 2]!]
          normals[i * 3] = world[0]! * x + world[4]! * y + world[8]! * z
          normals[i * 3 + 1] = world[1]! * x + world[5]! * y + world[9]! * z
          normals[i * 3 + 2] = world[2]! * x + world[6]! * y + world[10]! * z
        }
      }
      const [r = 1, g = 1, b = 1] =
        gltf.materials?.[primitive.material ?? -1]?.pbrMetallicRoughness?.baseColorFactor ?? []
      const colors = new Float32Array(count * 3)
      const painted = primitive.attributes.COLOR_0 === undefined ? null : read(primitive.attributes.COLOR_0)
      for (let i = 0; i < count; i++) {
        colors[i * 3] = r * (painted ? painted.data[i * painted.size]! : 1)
        colors[i * 3 + 1] = g * (painted ? painted.data[i * painted.size + 1]! : 1)
        colors[i * 3 + 2] = b * (painted ? painted.data[i * painted.size + 2]! : 1)
      }
      const indices =
        primitive.indices === undefined
          ? Uint32Array.from({ length: count }, (_, i) => i)
          : Uint32Array.from(read(primitive.indices).data)
      parts.push({ positions, normals, colors, indices })
    }
    for (const child of node.children ?? []) visit(child, world)
  }
  const roots = gltf.scenes?.[gltf.scene ?? 0]?.nodes ?? (gltf.nodes ?? []).map((_, i) => i)
  for (const root of roots) visit(root, identity())
  return parts
}

// ------------------------------------------------------------------ OBJ

/** The place in a list that an OBJ number names. The first is 1. A number below 0 counts from the end. */
function objIndex(word: string | undefined, length: number): number {
  const value = Number(word)
  return value < 0 ? length + value : value - 1
}

function parseObj(text: string): Part[] {
  const points: number[] = []
  const directions: number[] = []
  const positions: number[] = []
  const normals: number[] = []
  const indices: number[] = []
  /** One vertex of the mesh for each pair of position and normal that a face uses. */
  const seen = new Map<string, number>()
  let hasNormals = true
  const corner = (token: string): number => {
    const known = seen.get(token)
    if (known !== undefined) return known
    const [v, , n] = token.split('/')
    const p = objIndex(v, points.length / 3) * 3
    positions.push(points[p] ?? 0, points[p + 1] ?? 0, points[p + 2] ?? 0)
    if (n) {
      const d = objIndex(n, directions.length / 3) * 3
      normals.push(directions[d] ?? 0, directions[d + 1] ?? 0, directions[d + 2] ?? 1)
    } else {
      hasNormals = false
      normals.push(0, 0, 0)
    }
    const index = positions.length / 3 - 1
    seen.set(token, index)
    return index
  }
  for (const line of text.split('\n')) {
    const words = line.trim().split(/\s+/)
    if (words[0] === 'v') points.push(Number(words[1]), Number(words[2]), Number(words[3]))
    else if (words[0] === 'vn') directions.push(Number(words[1]), Number(words[2]), Number(words[3]))
    else if (words[0] === 'f') {
      // A face with more than 3 corners becomes a fan of triangles.
      const corners = words.slice(1).map(corner)
      for (let i = 1; i + 1 < corners.length; i++) indices.push(corners[0]!, corners[i]!, corners[i + 1]!)
    }
  }
  return [
    {
      positions: new Float32Array(positions),
      normals: hasNormals ? new Float32Array(normals) : null,
      colors: null,
      indices: new Uint32Array(indices),
    },
  ]
}

// ------------------------------------------------------------------ STL

function parseStl(buffer: ArrayBuffer): Part[] {
  const view = new DataView(buffer)
  const count = buffer.byteLength >= 84 ? view.getUint32(80, true) : 0
  let positions: Float32Array
  if (buffer.byteLength === 84 + count * 50) {
    // The binary form: for each triangle a normal, three corners and two spare bytes.
    positions = new Float32Array(count * 9)
    for (let t = 0; t < count; t++) {
      for (let i = 0; i < 9; i++) positions[t * 9 + i] = view.getFloat32(84 + t * 50 + 12 + i * 4, true)
    }
  } else {
    const numbers = [...new TextDecoder().decode(buffer).matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/g)]
    positions = new Float32Array(numbers.flatMap((match) => [Number(match[1]), Number(match[2]), Number(match[3])]))
  }
  // An STL file has no shared corners, so each triangle is flat.
  return [
    {
      positions,
      normals: null,
      colors: null,
      indices: Uint32Array.from({ length: positions.length / 3 }, (_, i) => i),
    },
  ]
}

// ------------------------------------------------------------------ one mesh

/** A normal for each vertex: the mean of the triangles that use it, larger triangles count more. */
function smoothNormals(positions: Float32Array, indices: Uint32Array): Float32Array {
  const normals = new Float32Array(positions.length)
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const [a, b, c] = [indices[i]! * 3, indices[i + 1]! * 3, indices[i + 2]! * 3]
    const [ux, uy, uz] = [
      positions[b]! - positions[a]!,
      positions[b + 1]! - positions[a + 1]!,
      positions[b + 2]! - positions[a + 2]!,
    ]
    const [vx, vy, vz] = [
      positions[c]! - positions[a]!,
      positions[c + 1]! - positions[a + 1]!,
      positions[c + 2]! - positions[a + 2]!,
    ]
    const [nx, ny, nz] = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx]
    for (const corner of [a, b, c]) {
      normals[corner]! += nx
      normals[corner + 1]! += ny
      normals[corner + 2]! += nz
    }
  }
  return normals
}

/**
 * Makes one mesh with fewer triangles: a grid of `cells` in each direction, and all the points in one cell
 * become one point. A triangle whose corners fall in less than three cells goes away.
 */
function cluster(mesh: Mesh, cells: number): Mesh {
  const count = mesh.vertices.length / 9
  const cellOf = new Map<number, number>()
  const moved = new Uint32Array(count)
  /** For each new point: the sum of the positions (3) and of the colours (3), and how many points it holds. */
  const sums: number[] = []
  const cell = (value: number): number => Math.min(cells - 1, Math.max(0, Math.floor((value + 0.5) * cells)))
  for (let i = 0; i < count; i++) {
    const at = i * 9
    const key = cell(mesh.vertices[at]!) + cells * (cell(mesh.vertices[at + 1]!) + cells * cell(mesh.vertices[at + 2]!))
    let index = cellOf.get(key)
    if (index === undefined) {
      index = sums.length / 7
      cellOf.set(key, index)
      sums.push(0, 0, 0, 0, 0, 0, 0)
    }
    for (let k = 0; k < 3; k++) {
      sums[index * 7 + k]! += mesh.vertices[at + k]!
      sums[index * 7 + 3 + k]! += mesh.vertices[at + 6 + k]!
    }
    sums[index * 7 + 6]! += 1
    moved[i] = index
  }
  const kept: number[] = []
  for (let i = 0; i + 2 < mesh.indices.length; i += 3) {
    const [a, b, c] = [moved[mesh.indices[i]!]!, moved[mesh.indices[i + 1]!]!, moved[mesh.indices[i + 2]!]!]
    if (a !== b && b !== c && a !== c) kept.push(a, b, c)
  }
  const points = sums.length / 7
  const positions = new Float32Array(points * 3)
  for (let i = 0; i < points; i++) {
    for (let k = 0; k < 3; k++) positions[i * 3 + k] = sums[i * 7 + k]! / sums[i * 7 + 6]!
  }
  const indices = new Uint32Array(kept)
  const normals = smoothNormals(positions, indices)
  const vertices = new Float32Array(points * 9)
  for (let i = 0; i < points; i++) {
    const length = Math.hypot(normals[i * 3]!, normals[i * 3 + 1]!, normals[i * 3 + 2]!) || 1
    for (let k = 0; k < 3; k++) {
      vertices[i * 9 + k] = positions[i * 3 + k]!
      vertices[i * 9 + 3 + k] = normals[i * 3 + k]! / length
      vertices[i * 9 + 6 + k] = sums[i * 7 + 3 + k]! / sums[i * 7 + 6]!
    }
  }
  return { vertices, indices }
}

/** A mesh with `MAX_TRIANGLES` or fewer: a finer grid first, then a coarser one until it is light enough. */
function lighten(mesh: Mesh): Mesh {
  let lighter = mesh
  for (let cells = 200; lighter.indices.length / 3 > MAX_TRIANGLES && cells >= 16; cells = Math.floor(cells * 0.8)) {
    lighter = cluster(mesh, cells)
  }
  return lighter
}

/**
 * Reads a model file. `kind` is the file type: `glb`, `obj` or `stl`.
 * The mesh that comes back has its centre at (0, 0, 0), and each point is 0.5 or less from the centre.
 * So each model has the same size on the screen, and a turn never cuts it.
 * A model with more than `MAX_TRIANGLES` comes back lighter, with less fine detail.
 */
export function readModel(buffer: ArrayBuffer, kind: string): Mesh {
  const parts =
    kind === 'glb' ? parseGlb(buffer) : kind === 'obj' ? parseObj(new TextDecoder().decode(buffer)) : parseStl(buffer)
  const total = parts.reduce((sum, part) => sum + part.positions.length / 3, 0)
  if (total === 0) throw new Error('The model has no triangles.')
  if (total > MAX_VERTICES) throw new Error(`The model has ${total} points. The most is ${MAX_VERTICES}.`)

  const low = [Infinity, Infinity, Infinity]
  const high = [-Infinity, -Infinity, -Infinity]
  for (const part of parts) {
    for (let i = 0; i < part.positions.length; i++) {
      low[i % 3] = Math.min(low[i % 3]!, part.positions[i]!)
      high[i % 3] = Math.max(high[i % 3]!, part.positions[i]!)
    }
  }
  const centre = [0, 1, 2].map((axis) => (low[axis]! + high[axis]!) / 2)
  let radius = 0
  for (const part of parts) {
    for (let i = 0; i < part.positions.length; i += 3) {
      const [x, y, z] = [
        part.positions[i]! - centre[0]!,
        part.positions[i + 1]! - centre[1]!,
        part.positions[i + 2]! - centre[2]!,
      ]
      radius = Math.max(radius, Math.hypot(x, y, z))
    }
  }
  const scale = 0.5 / (radius || 1)

  const vertices = new Float32Array(total * 9)
  const indices = new Uint32Array(parts.reduce((sum, part) => sum + part.indices.length, 0))
  let vertexAt = 0
  let indexAt = 0
  for (const part of parts) {
    const normals = part.normals ?? smoothNormals(part.positions, part.indices)
    const count = part.positions.length / 3
    for (let i = 0; i < count; i++) {
      const out = (vertexAt + i) * 9
      const [nx, ny, nz] = [normals[i * 3]!, normals[i * 3 + 1]!, normals[i * 3 + 2]!]
      const length = Math.hypot(nx, ny, nz) || 1
      for (let axis = 0; axis < 3; axis++) {
        vertices[out + axis] = (part.positions[i * 3 + axis]! - centre[axis]!) * scale
        vertices[out + 6 + axis] = part.colors ? part.colors[i * 3 + axis]! : 1
      }
      vertices.set([nx / length, ny / length, nz / length], out + 3)
    }
    for (let i = 0; i < part.indices.length; i++) indices[indexAt + i] = part.indices[i]! + vertexAt
    vertexAt += count
    indexAt += part.indices.length
  }
  return lighten({ vertices, indices })
}
