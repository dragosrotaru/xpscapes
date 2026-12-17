export type Point = [number, number, number]
const tau = 2 * Math.PI
const cross = ([a, b, c]: Point, [x, y, z]: Point): Point => [b * z - c * y, c * x - a * z, a * y - b * x]
function normal([x, y, z]: Point): Point {
  const length = Math.hypot(x, y, z) || 1
  return [x / length, y / length, z / length]
}

// The ark and its passengers use the same vertex layout. The surfaces are flat shaded.
export class Mesh {
  readonly data: number[] = []
  joint = 0
  private vertex([x, y, z]: Point, color: number) {
    this.data.push(x, y, z, ((color >> 16) & 255) / 255, ((color >> 8) & 255) / 255, (color & 255) / 255, this.joint)
  }
  tri(a: Point, b: Point, c: Point, color: number) {
    this.vertex(a, color)
    this.vertex(b, color)
    this.vertex(c, color)
  }
  quad(a: Point, b: Point, c: Point, d: Point, color: number) {
    this.tri(a, b, c, color)
    this.tri(c, d, a, color)
  }
  box([x, y, z]: Point, [w, h, depth]: Point, color: number) {
    const point = (i: number): Point => [
      x + (i & 1 ? w : -w) / 2,
      y + (i & 2 ? h : -h) / 2,
      z + (i & 4 ? depth : -depth) / 2,
    ]
    for (const [a, b, c, d] of [
      [0, 1, 3, 2],
      [4, 5, 7, 6],
      [0, 1, 5, 4],
      [2, 3, 7, 6],
      [0, 2, 6, 4],
      [1, 3, 7, 5],
    ] as const)
      this.quad(point(a), point(b), point(c), point(d), color)
  }
  oval([x, y, z]: Point, [w, h, depth]: Point, color: number, sides = 8) {
    const bands = Math.max(3, Math.ceil(sides / 2))
    function point(i: number, j: number): Point {
      const u = (tau * i) / sides,
        v = (Math.PI * j) / bands
      return [x + w * Math.sin(v) * Math.cos(u), y + h * Math.cos(v), z + depth * Math.sin(v) * Math.sin(u)]
    }
    for (let j = 0; j < bands; j++)
      for (let i = 0; i < sides; i++) {
        const a = point(i, j),
          b = point(i + 1, j),
          c = point(i + 1, j + 1),
          d = point(i, j + 1)
        if (j > 0) this.tri(a, b, c, color)
        if (j < bands - 1) this.tri(c, d, a, color)
      }
  }
  tube(a: Point, b: Point, ra: number, rb: number, color: number, sides = 7) {
    const axis = normal([b[0] - a[0], b[1] - a[1], b[2] - a[2]])
    const u = normal(cross(axis, Math.abs(axis[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0]))
    const v = cross(axis, u)
    function point([x, y, z]: Point, r: number, i: number): Point {
      const s = r * Math.sin((tau * i) / sides),
        c = r * Math.cos((tau * i) / sides)
      return [x + u[0] * s + v[0] * c, y + u[1] * s + v[1] * c, z + u[2] * s + v[2] * c]
    }
    for (let i = 0; i < sides; i++) {
      const p = point(a, ra, i),
        q = point(a, ra, i + 1),
        r = point(b, rb, i + 1),
        s = point(b, rb, i)
      if (ra) {
        this.tri(p, q, r, color)
        this.tri(p, q, a, color)
      }
      if (rb) {
        this.tri(r, s, p, color)
        this.tri(r, s, b, color)
      }
    }
  }
}
