import { describe, expect, it } from 'vitest'
import { readModel } from './mesh-files.ts'

const text = (source: string): ArrayBuffer => new TextEncoder().encode(source).buffer as ArrayBuffer

/** The largest distance of a vertex from (0, 0, 0). */
function reach(vertices: Float32Array): number {
  let most = 0
  for (let i = 0; i < vertices.length; i += 9)
    most = Math.max(most, Math.hypot(vertices[i]!, vertices[i + 1]!, vertices[i + 2]!))
  return most
}

describe('readModel', () => {
  it('reads an OBJ file, cuts a face of four corners in two, and makes normals', () => {
    const mesh = readModel(text('v 0 0 0\nv 4 0 0\nv 4 4 0\nv 0 4 0\nf 1 2 3 4\n'), 'obj')
    expect(Array.from(mesh.indices)).toEqual([0, 1, 2, 0, 2, 3])
    expect(mesh.vertices.length).toBe(4 * 9)
    // The face is in the plane z = 0 and goes around against the clock, so its normal is +z.
    expect(Array.from(mesh.vertices.slice(3, 6))).toEqual([0, 0, 1])
    expect(reach(mesh.vertices)).toBeCloseTo(0.5)
  })

  it('reads the normals of an OBJ file and numbers that count from the end', () => {
    const mesh = readModel(text('v 0 0 0\nv 1 0 0\nv 0 1 0\nvn 0 0 -1\nf -3//-1 -2//-1 -1//-1\n'), 'obj')
    expect(Array.from(mesh.vertices.slice(3, 6))).toEqual([0, 0, -1])
  })

  it('reads a binary STL file', () => {
    const buffer = new ArrayBuffer(84 + 50)
    const view = new DataView(buffer)
    view.setUint32(80, 1, true)
    ;[0, 0, 0, 2, 0, 0, 0, 2, 0].forEach((value, i) => view.setFloat32(84 + 12 + i * 4, value, true))
    const mesh = readModel(buffer, 'stl')
    expect(Array.from(mesh.indices)).toEqual([0, 1, 2])
    expect(Array.from(mesh.vertices.slice(3, 6))).toEqual([0, 0, 1])
  })

  it('reads a text STL file', () => {
    const mesh = readModel(
      text(
        'solid a\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid',
      ),
      'stl',
    )
    expect(mesh.indices.length).toBe(3)
  })

  it('reads a GLB file with a node that moves the mesh and a colour', () => {
    const json = JSON.stringify({
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0, translation: [10, 0, 0], scale: [2, 2, 2] }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
      materials: [{ pbrMetallicRoughness: { baseColorFactor: [1, 0.5, 0.25, 1] } }],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
        { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
      ],
      bufferViews: [
        { byteOffset: 0, byteLength: 36 },
        { byteOffset: 36, byteLength: 6 },
      ],
    })
    const jsonBytes = new TextEncoder().encode(json.padEnd(Math.ceil(json.length / 4) * 4, ' '))
    const buffer = new ArrayBuffer(12 + 8 + jsonBytes.length + 8 + 44)
    const view = new DataView(buffer)
    view.setUint32(0, 0x46546c67, true)
    view.setUint32(4, 2, true)
    view.setUint32(8, buffer.byteLength, true)
    view.setUint32(12, jsonBytes.length, true)
    view.setUint32(16, 0x4e4f534a, true)
    new Uint8Array(buffer, 20, jsonBytes.length).set(jsonBytes)
    const data = 20 + jsonBytes.length + 8
    view.setUint32(data - 8, 44, true)
    view.setUint32(data - 4, 0x004e4942, true)
    ;[0, 0, 0, 1, 0, 0, 0, 1, 0].forEach((value, i) => view.setFloat32(data + i * 4, value, true))
    ;[0, 1, 2].forEach((value, i) => view.setUint16(data + 36 + i * 2, value, true))
    const mesh = readModel(buffer, 'glb')
    expect(Array.from(mesh.indices)).toEqual([0, 1, 2])
    expect(Array.from(mesh.vertices.slice(6, 9))).toEqual([1, 0.5, 0.25])
    expect(reach(mesh.vertices)).toBeCloseTo(0.5)
  })

  it('makes a model with very many triangles lighter', () => {
    // A flat sheet of 300 by 300 squares: 180,000 triangles.
    const side = 300
    const lines: string[] = []
    for (let y = 0; y <= side; y++) for (let x = 0; x <= side; x++) lines.push(`v ${x} ${y} 0`)
    for (let y = 0; y < side; y++) {
      for (let x = 0; x < side; x++) {
        const a = y * (side + 1) + x + 1
        lines.push(`f ${a} ${a + 1} ${a + side + 2} ${a + side + 1}`)
      }
    }
    const mesh = readModel(text(lines.join('\n')), 'obj')
    expect(mesh.indices.length / 3).toBeLessThanOrEqual(120_000)
    expect(mesh.indices.length / 3).toBeGreaterThan(20_000)
    expect(reach(mesh.vertices)).toBeLessThanOrEqual(0.5)
  })

  it('names the fault', () => {
    expect(() => readModel(text('# nothing'), 'obj')).toThrow('no triangles')
    expect(() => readModel(text('not a glb file at all'), 'glb')).toThrow('not a GLB file')
  })
})

/** A GLB file from a description and a data part. */
function glb(gltf: object, data: Uint8Array = new Uint8Array(0)): ArrayBuffer {
  const json = JSON.stringify(gltf)
  const jsonBytes = new TextEncoder().encode(json.padEnd(Math.ceil(json.length / 4) * 4, ' '))
  const dataLength = Math.ceil(data.length / 4) * 4
  const buffer = new ArrayBuffer(12 + 8 + jsonBytes.length + 8 + dataLength)
  const view = new DataView(buffer)
  view.setUint32(0, 0x46546c67, true)
  view.setUint32(4, 2, true)
  view.setUint32(8, buffer.byteLength, true)
  view.setUint32(12, jsonBytes.length, true)
  view.setUint32(16, 0x4e4f534a, true)
  new Uint8Array(buffer, 20, jsonBytes.length).set(jsonBytes)
  const at = 20 + jsonBytes.length + 8
  view.setUint32(at - 8, dataLength, true)
  view.setUint32(at - 4, 0x004e4942, true)
  new Uint8Array(buffer, at, data.length).set(data)
  return buffer
}

/** The data part of one triangle: 3 corners as floats. */
const triangle = new Uint8Array(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer)

/** One triangle mesh, and the nodes that the test gives. */
const withNodes = (nodes: object[], roots: number[] = [0]): object => ({
  scenes: [{ nodes: roots }],
  nodes,
  meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
  accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }],
  bufferViews: [{ byteOffset: 0, byteLength: 36 }],
})

/** A hostile file must fail with a clear message, and fast. */
function failsFast(run: () => unknown, message: RegExp): void {
  const start = performance.now()
  expect(run).toThrow(message)
  expect(performance.now() - start).toBeLessThan(200)
}

describe('readModel with a hostile file', () => {
  // A short time limit, so that a hang shows as a failure.
  const quick = { timeout: 5_000 }

  it('stops at a GLB node that is its own child', quick, () => {
    failsFast(() => readModel(glb(withNodes([{ mesh: 0, children: [0] }]), triangle), 'glb'), /inside itself/)
  })

  it('stops at a GLB node chain that is too deep', quick, () => {
    const nodes = Array.from({ length: 100_000 }, (_, i) => (i + 1 < 100_000 ? { children: [i + 1] } : { mesh: 0 }))
    failsFast(() => readModel(glb(withNodes(nodes), triangle), 'glb'), /levels deep/)
  })

  it('stops at GLB nodes that share a child many times', quick, () => {
    // Each of 30 levels names the next level twice: 2^30 walks if each path is followed.
    const nodes = Array.from({ length: 31 }, (_, i) => (i < 30 ? { children: [i + 1, i + 1] } : { mesh: 0 }))
    failsFast(() => readModel(glb(withNodes(nodes), triangle), 'glb'), /too many nodes/)
  })

  it('stops at a GLB accessor that declares 10^9 elements', quick, () => {
    const gltf = withNodes([{ mesh: 0 }]) as { accessors: { count: number }[] }
    gltf.accessors[0]!.count = 1_000_000_000
    failsFast(() => readModel(glb(gltf, triangle), 'glb'), /more than 4000000 points/)
  })

  it('stops at a GLB bufferView outside the data part', quick, () => {
    for (const bufferView of [
      { byteOffset: 1000, byteLength: 36 },
      { byteOffset: 0, byteLength: 100_000 },
    ]) {
      const gltf = { ...withNodes([{ mesh: 0 }]), bufferViews: [bufferView] }
      failsFast(() => readModel(glb(gltf, triangle), 'glb'), /outside its data part/)
    }
  })

  it('stops at a GLB offset that is negative, fractional, not a number or a string', quick, () => {
    for (const byteOffset of [-4, 1.5, 'NaN', '4', 1e300]) {
      const gltf = { ...withNodes([{ mesh: 0 }]), bufferViews: [{ byteOffset, byteLength: 36 }] }
      failsFast(() => readModel(glb(gltf, triangle), 'glb'), /bad value for byteOffset/)
      const other = withNodes([{ mesh: 0 }]) as { accessors: object[] }
      other.accessors[0] = { ...other.accessors[0], byteOffset }
      failsFast(() => readModel(glb(other, triangle), 'glb'), /bad value for byteOffset/)
    }
  })

  it('stops at a binary STL whose header declares more triangles than the file holds', quick, () => {
    const buffer = new ArrayBuffer(84 + 50)
    new DataView(buffer).setUint32(80, 1_000_000_000, true)
    failsFast(() => readModel(buffer, 'stl'), /says it has 1000000000 triangles/)
  })

  it('reads a binary STL with spare bytes at the end as binary', quick, () => {
    const buffer = new ArrayBuffer(84 + 50 + 7)
    const view = new DataView(buffer)
    view.setUint32(80, 1, true)
    ;[0, 0, 0, 2, 0, 0, 0, 2, 0].forEach((value, i) => view.setFloat32(84 + 12 + i * 4, value, true))
    const mesh = readModel(buffer, 'stl')
    expect(Array.from(mesh.indices)).toEqual([0, 1, 2])
    expect(Array.from(mesh.vertices.slice(3, 6))).toEqual([0, 0, 1])
  })

  it('stops at an OBJ file with more points than the limit', { timeout: 20_000 }, () => {
    const buffer = text('v 0 0 0\n'.repeat(4_000_001))
    const start = performance.now()
    expect(() => readModel(buffer, 'obj')).toThrow(/more than 4000000 points/)
    // The file is 32 MB, so this case reads each line once before it stops.
    expect(performance.now() - start).toBeLessThan(5_000)
  })

  it('stops at an OBJ face that names a point that does not exist', quick, () => {
    for (const face of ['f 1 2 9', 'f 1 2 0', 'f 1 2 -9', 'f 1 2 x', 'f 1 2 1.5']) {
      failsFast(() => readModel(text(`v 0 0 0\nv 1 0 0\nv 0 1 0\n${face}\n`), 'obj'), /point that it does not have/)
    }
  })

  it('rejects binary and ASCII STL files with NaN or Infinity vertex coordinates', quick, () => {
    for (const badFloat of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const buffer = new ArrayBuffer(84 + 50)
      const view = new DataView(buffer)
      view.setUint32(80, 1, true)
      ;[badFloat, 0, 0, 1, 0, 0, 0, 1, 0].forEach((value, i) => view.setFloat32(84 + 12 + i * 4, value, true))
      failsFast(() => readModel(buffer, 'stl'), /non-finite coordinates/)
    }
    failsFast(
      () => readModel(text('solid s\nvertex NaN 0 0\nvertex 1 0 0\nvertex 0 1 0\nendsolid'), 'stl'),
      /non-finite coordinates/,
    )
  })

  it('rejects ASCII STL files with an incomplete triangle (vertex count not divisible by 3)', quick, () => {
    failsFast(() => readModel(text('solid s\nvertex 0 0 0\nendsolid'), 'stl'), /incomplete triangle/)
    failsFast(() => readModel(text('solid s\nvertex 0 0 0\nvertex 1 0 0\nendsolid'), 'stl'), /incomplete triangle/)
  })
})
