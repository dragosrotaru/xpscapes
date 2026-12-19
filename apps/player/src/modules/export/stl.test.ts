import { describe, expect, it } from 'vitest'
import { readModel, type Mesh } from '../visual/mesh-files.ts'
import { MAX_STL_TRIANGLES, STL_FACET_BYTES, STL_HEADER_BYTES, encodeBinaryStl } from './_domain/stl.ts'

function makeMesh(positions: readonly [number, number, number][], indices: readonly number[]): Mesh {
  const vertices = new Float32Array(positions.length * 9)
  for (let i = 0; i < positions.length; i += 1) {
    const [x, y, z] = positions[i]!
    const base = i * 9
    vertices[base] = x
    vertices[base + 1] = y
    vertices[base + 2] = z
    vertices[base + 3] = 0
    vertices[base + 4] = 0
    vertices[base + 5] = 1
    vertices[base + 6] = 1
    vertices[base + 7] = 1
    vertices[base + 8] = 1
  }
  return { vertices, indices: new Uint32Array(indices) }
}

function decodeHeader(bytes: Uint8Array): string {
  return new TextDecoder('ascii').decode(bytes.subarray(0, STL_HEADER_BYTES))
}

describe('encodeBinaryStl', () => {
  it('encodes exact 84 + 50*N binary STL layout with unit facet normals and zero attributes', () => {
    // Two triangles forming a right-angled corner: one facing +Z, one facing +X.
    const mesh = makeMesh(
      [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
        [1, 1, 0],
        [1, 0, 1],
      ],
      [0, 1, 2, 1, 3, 4],
    )

    const bytes = encodeBinaryStl(mesh, 'XP Scapes Test Cube')
    expect(bytes.byteLength).toBe(84 + 2 * STL_FACET_BYTES)

    const header = decodeHeader(bytes)
    expect(header.startsWith('XP Scapes Test Cube')).toBe(true)
    expect(header.toLowerCase().startsWith('solid ')).toBe(false)
    // Remaining header bytes are NUL-padded
    expect(bytes[79]).toBe(0)

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    expect(view.getUint32(80, true)).toBe(2)

    // Triangle 0: (0,0,0) -> (1,0,0) -> (0,1,0) => normal (0, 0, +1)
    expect(view.getFloat32(84, true)).toBeCloseTo(0, 6)
    expect(view.getFloat32(88, true)).toBeCloseTo(0, 6)
    expect(view.getFloat32(92, true)).toBeCloseTo(1, 6)
    expect(view.getFloat32(96, true)).toBeCloseTo(0, 6)
    expect(view.getFloat32(108, true)).toBeCloseTo(1, 6)
    expect(view.getFloat32(124, true)).toBeCloseTo(1, 6)
    expect(view.getUint16(132, true)).toBe(0)

    // Triangle 1: (1,0,0) -> (1,1,0) -> (1,0,1) => u=(0,1,0), v=(0,0,1) => u×v=(1,0,0)
    const t1 = 84 + 50
    expect(view.getFloat32(t1, true)).toBeCloseTo(1, 6)
    expect(view.getFloat32(t1 + 4, true)).toBeCloseTo(0, 6)
    expect(view.getFloat32(t1 + 8, true)).toBeCloseTo(0, 6)
    expect(view.getUint16(t1 + 48, true)).toBe(0)
  })

  it('never starts the 80-byte header with "solid" even if caller passes "solid ..."', () => {
    const mesh = makeMesh(
      [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
      ],
      [0, 1, 2],
    )

    for (const candidate of ['solid mymodel', 'SOLID cube', '  solid\tmesh', 'solid']) {
      const bytes = encodeBinaryStl(mesh, candidate)
      const header = decodeHeader(bytes).replace(/\0+$/, '')
      expect(/^\s*solid\b/i.test(header)).toBe(false)
      expect(header.length).toBeLessThanOrEqual(STL_HEADER_BYTES)
    }

    // Truncates headers longer than 80 characters cleanly.
    const longBytes = encodeBinaryStl(mesh, 'A'.repeat(120))
    expect(longBytes.byteLength).toBe(84 + 50)
    expect(decodeHeader(longBytes)).toBe('A'.repeat(80))
  })

  it('writes a (0, 0, 0) normal for degenerate zero-area triangles', () => {
    const mesh = makeMesh(
      [
        [0, 0, 0],
        [1, 0, 0],
        [2, 0, 0],
      ],
      [0, 1, 2],
    )
    const bytes = encodeBinaryStl(mesh)
    const view = new DataView(bytes.buffer)
    expect(view.getFloat32(84, true)).toBe(0)
    expect(view.getFloat32(88, true)).toBe(0)
    expect(view.getFloat32(92, true)).toBe(0)
  })

  it('round-trips cleanly through readModel(bytes, "stl") preserving triangle count and coordinates', () => {
    // Symmetric tetrahedron centered at origin with radius 0.5 so readModel normalization preserves coordinates.
    const objSource = [
      'v 0.5 0 0',
      'v -0.5 0 0',
      'v 0 0.5 0',
      'v 0 -0.5 0',
      'v 0 0 0.5',
      'v 0 0 -0.5',
      'f 1 3 5',
      'f 3 2 5',
      'f 2 4 5',
      'f 4 1 5',
      'f 3 1 6',
      'f 2 3 6',
      'f 4 2 6',
      'f 1 4 6',
    ].join('\n')
    const original = readModel(new TextEncoder().encode(objSource).buffer as ArrayBuffer, 'obj')
    const stlBytes = encodeBinaryStl(original, 'Octahedron Roundtrip')
    expect(stlBytes.byteLength).toBe(84 + 8 * 50)

    const reloaded = readModel(stlBytes.buffer, 'stl')
    expect(reloaded.indices.length / 3).toBe(original.indices.length / 3)
    expect(reloaded.indices.length / 3).toBe(8)

    // Compare every triangle vertex coordinate between original and round-tripped STL mesh.
    const triCount = original.indices.length / 3
    for (let t = 0; t < triCount; t += 1) {
      for (let corner = 0; corner < 3; corner += 1) {
        const origIdx = original.indices[t * 3 + corner]! * 9
        const nextIdx = reloaded.indices[t * 3 + corner]! * 9
        for (let axis = 0; axis < 3; axis += 1) {
          expect(reloaded.vertices[nextIdx + axis]!).toBeCloseTo(original.vertices[origIdx + axis]!, 5)
        }
      }
    }
  })

  it('rejects empty, non-multiple, out-of-bounds, non-finite, and oversized meshes', () => {
    expect(() => encodeBinaryStl({ vertices: new Float32Array(0), indices: new Uint32Array(0) })).toThrow(RangeError)
    expect(() => encodeBinaryStl({ vertices: new Float32Array(10), indices: new Uint32Array([0, 1, 2]) })).toThrow(
      RangeError,
    )
    expect(() => encodeBinaryStl({ vertices: new Float32Array(27), indices: new Uint32Array([0, 1]) })).toThrow(
      RangeError,
    )
    expect(() => encodeBinaryStl({ vertices: new Float32Array(27), indices: new Uint32Array(0) })).toThrow(RangeError)

    // Out-of-bounds vertex index
    const oobMesh = makeMesh(
      [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
      ],
      [0, 1, 3],
    )
    expect(() => encodeBinaryStl(oobMesh)).toThrow(/out-of-bounds/)

    // Non-finite coordinates (NaN and Infinity)
    const nanMesh = makeMesh(
      [
        [0, Number.NaN, 0],
        [1, 0, 0],
        [0, 1, 0],
      ],
      [0, 1, 2],
    )
    expect(() => encodeBinaryStl(nanMesh)).toThrow(/non-finite/)

    const infMesh = makeMesh(
      [
        [0, 0, 0],
        [Number.POSITIVE_INFINITY, 0, 0],
        [0, 1, 0],
      ],
      [0, 1, 2],
    )
    expect(() => encodeBinaryStl(infMesh)).toThrow(/non-finite/)

    // Exceeding MAX_STL_TRIANGLES cap
    const oversizedIndices = new Uint32Array((MAX_STL_TRIANGLES + 1) * 3)
    const tinyVerts = new Float32Array(27)
    expect(() => encodeBinaryStl({ vertices: tinyVerts, indices: oversizedIndices })).toThrow(/exceeding/)
  })
})
