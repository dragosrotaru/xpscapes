import type { Mesh } from '../../visual/mesh-files.ts'

/**
 * Pure, zero-dependency IEEE-754 little-endian binary STL encoder.
 * Converts any validated player `Mesh` (9 floats/vertex: pos3, normal3, color3) into a
 * 3D-printable binary `.stl` buffer (`84 + 50 * N` bytes).
 */

export const STL_HEADER_BYTES = 80
export const STL_TRIANGLE_COUNT_BYTES = 4
export const STL_FACET_BYTES = 50
export const MAX_STL_TRIANGLES = 120_000

const DEFAULT_HEADER = 'XP Scapes Binary STL'
const SOLID_PREFIX_RE = /^solid(?:\b|$)/i

function sanitizeHeader(headerText?: string): string {
  const raw = typeof headerText === 'string' ? headerText : DEFAULT_HEADER
  const ascii = raw
    .replace(/[^\x20-\x7e]+/g, ' ')
    .trim()
    .slice(0, STL_HEADER_BYTES)
  const base = ascii.length > 0 ? ascii : DEFAULT_HEADER
  // Never begin a binary STL header with "solid" so downstream parsers never misclassify it as ASCII STL.
  const safe = SOLID_PREFIX_RE.test(base) ? `XP Scapes: ${base}` : base
  return safe.slice(0, STL_HEADER_BYTES)
}

function writeHeader(bytes: Uint8Array, headerText?: string): void {
  const text = sanitizeHeader(headerText)
  for (let i = 0; i < text.length; i += 1) {
    bytes[i] = text.charCodeAt(i)
  }
}

/**
 * Encodes a player `Mesh` into a canonical little-endian binary STL buffer (`84 + 50 * triangles` bytes).
 * Computes unit facet normals `(v1 - v0) × (v2 - v0)` per triangle (falling back to `(0, 0, 0)` for
 * degenerate triangles) and rejects empty, out-of-bounds, non-finite, or oversized meshes.
 */
export function encodeBinaryStl(mesh: Mesh, headerText?: string): Uint8Array<ArrayBuffer> {
  if (!mesh || !(mesh.vertices instanceof Float32Array) || !(mesh.indices instanceof Uint32Array)) {
    throw new TypeError('Mesh must provide Float32Array vertices and Uint32Array indices.')
  }
  if (mesh.vertices.length === 0 || mesh.vertices.length % 9 !== 0) {
    throw new RangeError('Mesh vertex buffer must contain a non-empty multiple of 9 floats.')
  }
  if (mesh.indices.length === 0 || mesh.indices.length % 3 !== 0) {
    throw new RangeError('Mesh index buffer must contain at least one complete triangle (multiple of 3 indices).')
  }

  const vertexCount = mesh.vertices.length / 9
  const triangleCount = mesh.indices.length / 3
  if (triangleCount > MAX_STL_TRIANGLES) {
    throw new RangeError(
      `Mesh has ${triangleCount} triangles, exceeding the maximum binary STL cap of ${MAX_STL_TRIANGLES}.`,
    )
  }

  const buffer = new ArrayBuffer(STL_HEADER_BYTES + STL_TRIANGLE_COUNT_BYTES + triangleCount * STL_FACET_BYTES)
  const bytes = new Uint8Array(buffer)
  const view = new DataView(buffer)

  writeHeader(bytes, headerText)
  view.setUint32(STL_HEADER_BYTES, triangleCount, true)

  const { vertices, indices } = mesh
  let offset = STL_HEADER_BYTES + STL_TRIANGLE_COUNT_BYTES

  for (let t = 0; t < triangleCount; t += 1) {
    const i0 = indices[t * 3]!
    const i1 = indices[t * 3 + 1]!
    const i2 = indices[t * 3 + 2]!

    if (i0 >= vertexCount || i1 >= vertexCount || i2 >= vertexCount) {
      throw new RangeError(`Triangle #${t} references out-of-bounds vertex index (vertexCount=${vertexCount}).`)
    }

    const p0 = i0 * 9
    const p1 = i1 * 9
    const p2 = i2 * 9

    const x0 = vertices[p0]!
    const y0 = vertices[p0 + 1]!
    const z0 = vertices[p0 + 2]!

    const x1 = vertices[p1]!
    const y1 = vertices[p1 + 1]!
    const z1 = vertices[p1 + 2]!

    const x2 = vertices[p2]!
    const y2 = vertices[p2 + 1]!
    const z2 = vertices[p2 + 2]!

    if (
      !Number.isFinite(x0) ||
      !Number.isFinite(y0) ||
      !Number.isFinite(z0) ||
      !Number.isFinite(x1) ||
      !Number.isFinite(y1) ||
      !Number.isFinite(z1) ||
      !Number.isFinite(x2) ||
      !Number.isFinite(y2) ||
      !Number.isFinite(z2)
    ) {
      throw new RangeError(`Triangle #${t} contains non-finite vertex coordinates.`)
    }

    const ux = x1 - x0
    const uy = y1 - y0
    const uz = z1 - z0
    const vx = x2 - x0
    const vy = y2 - y0
    const vz = z2 - z0

    const cx = uy * vz - uz * vy
    const cy = uz * vx - ux * vz
    const cz = ux * vy - uy * vx
    const length = Math.hypot(cx, cy, cz)

    let nx = 0
    let ny = 0
    let nz = 0
    if (length > 0 && Number.isFinite(length)) {
      nx = cx / length
      ny = cy / length
      nz = cz / length
    }

    view.setFloat32(offset, nx, true)
    view.setFloat32(offset + 4, ny, true)
    view.setFloat32(offset + 8, nz, true)

    view.setFloat32(offset + 12, x0, true)
    view.setFloat32(offset + 16, y0, true)
    view.setFloat32(offset + 20, z0, true)

    view.setFloat32(offset + 24, x1, true)
    view.setFloat32(offset + 28, y1, true)
    view.setFloat32(offset + 32, z1, true)

    view.setFloat32(offset + 36, x2, true)
    view.setFloat32(offset + 40, y2, true)
    view.setFloat32(offset + 44, z2, true)

    view.setUint16(offset + 48, 0, true)
    offset += STL_FACET_BYTES
  }

  return bytes
}
