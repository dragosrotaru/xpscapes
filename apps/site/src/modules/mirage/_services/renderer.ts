import { arkShader, renderArk } from './ark'
import { readModel } from '../../../../../player/src/modules/visual/mesh-files.ts'
import { background, marble, ocean, orbit, particles, petals } from './shaders'

type Pose = { turn: number; tilt: number; light: number; tint: number; kick: number; rms: number; tide: number }
const chapters = { stone: 0, flood: 1, ark: 1, signal: 2, bloom: 3 }
export type World = keyof typeof chapters
type Shader = readonly [string, string]

// This surface renders the model expressions in Mirage. The offline player uses the standard material.
export function renderMirage(canvas: HTMLCanvasElement, bytes: Uint8Array<ArrayBuffer>) {
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: true, powerPreference: 'low-power' })
  if (!gl) throw Error('This display needs WebGL 2.')
  const mesh = readModel(bytes.slice().buffer, 'glb')
  function link(sources: Shader) {
    const program = gl!.createProgram()!
    sources.forEach((source, index) => {
      const shader = gl!.createShader(index === 0 ? gl!.VERTEX_SHADER : gl!.FRAGMENT_SHADER)!
      gl!.shaderSource(shader, source)
      gl!.compileShader(shader)
      if (!gl!.getShaderParameter(shader, gl!.COMPILE_STATUS))
        throw Error(gl!.getShaderInfoLog(shader) ?? 'Could not compile shader.')
      gl!.attachShader(program, shader)
      gl!.deleteShader(shader)
    })
    gl!.linkProgram(program)
    if (!gl!.getProgramParameter(program, gl!.LINK_STATUS))
      throw Error(gl!.getProgramInfoLog(program) ?? 'Could not link program.')
    const at = (name: string) => gl!.getUniformLocation(program, name)
    return {
      program,
      view: at('view'),
      pose: at('pose'),
      clock: at('clock'),
      field: at('field'),
      dawn: at('dawn'),
      chapter: at('chapter'),
    }
  }
  let ark: { pass: ReturnType<typeof link>; art: ReturnType<typeof renderArk> } | undefined
  const sky = link(background),
    stone = link(marble),
    paths = link(orbit),
    stars = link(particles),
    sea = link(ocean),
    lotus = link(petals)
  function geometry(data: Float32Array) {
    const object = gl!.createVertexArray()
    const vertices = gl!.createBuffer()
    gl!.bindVertexArray(object)
    gl!.bindBuffer(gl!.ARRAY_BUFFER, vertices)
    gl!.bufferData(gl!.ARRAY_BUFFER, data, gl!.STATIC_DRAW)
    for (let i = 0; i < 3; i++) {
      gl!.enableVertexAttribArray(i)
      gl!.vertexAttribPointer(i, 3, gl!.FLOAT, false, 36, 12 * i)
    }
    return { object, vertices }
  }
  const { object, vertices } = geometry(mesh.vertices)
  const indices = gl.createBuffer()
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices)
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW)
  gl.bindVertexArray(null)
  // Apollo's ambient occlusion is monochrome. In Signal the two spare colour channels
  // give each face a shared centre. Its three corners can move together without stretching.
  let shards: ReturnType<typeof geometry> | undefined
  function fracture() {
    const { indices: corners, vertices: source } = mesh
    const data = new Float32Array(corners.length * 9)
    for (let i = 0; i < corners.length; i += 3) {
      const a = corners[i]! * 9,
        b = corners[i + 1]! * 9,
        c = corners[i + 2]! * 9
      const x = (source[a]! + source[b]! + source[c]!) / 3
      const y = (source[a + 1]! + source[b + 1]! + source[c + 1]!) / 3
      for (let j = i; j < i + 3; j++) {
        const from = corners[j]! * 9
        for (let k = 0; k < 7; k++) data[j * 9 + k] = source[from + k]!
        data[j * 9 + 7] = x
        data[j * 9 + 8] = y
      }
    }
    return geometry(data)
  }
  // Capture the current mix on a cut, including a cut during another transition.
  const mix = new Float32Array([1, 0, 0, 0])
  const from = mix.slice()
  let target = 0,
    start = -2
  function transition(time: number, world: World, still: boolean) {
    const next = chapters[world]
    if (next !== target) {
      from.set(mix)
      target = next
      start = time
    }
    if (still) start = time - 2
    const t = Math.min(1, Math.max(0, (time - start) / 1.6))
    const ease = t * t * (3 - 2 * t)
    for (let i = 0; i < 4; i++) mix[i] = from[i]! * (1 - ease) + (i === target ? ease : 0)
  }
  function resize() {
    const { clientWidth: w, clientHeight: h } = canvas
    const density = Math.min(window.devicePixelRatio || 1, Math.sqrt(2200000 / Math.max(1, w * h)), 2)
    canvas.width = Math.max(1, Math.round(w * density))
    canvas.height = Math.max(1, Math.round(h * density))
    gl!.viewport(0, 0, canvas.width, canvas.height)
  }
  const observer = new ResizeObserver(resize)
  observer.observe(canvas)
  resize()
  return {
    draw(
      time: number,
      data: Pose,
      space: number,
      yaw: number,
      pitch: number,
      portrait: boolean,
      world: World = 'stone',
      still = false,
      age = -1,
    ) {
      transition(time, world, still)
      const sunrise = Math.min(1, Math.max(0, age / 1.6))
      const { width: w, height: h } = canvas
      const size = portrait ? Math.min(0.97 * h, 0.95 * w) : Math.min(h * 0.838, w * 0.537)
      const activate = (pass: typeof sky) => {
        gl.useProgram(pass.program)
        gl.uniform4f(pass.view, w, h, w * (portrait ? 0.5 : 0.705), h * (portrait ? 0.487 : 0.51))
        gl.uniform4f(pass.clock, time, size, data.kick, data.rms)
        gl.uniform4f(pass.pose, data.turn + yaw, data.tilt + pitch, data.light, data.tint)
        gl.uniform2f(pass.field, data.tide, space)
        gl.uniform4fv(pass.chapter, mix)
        if (pass.dawn) gl.uniform1f(pass.dawn, sunrise * (0.55 + 0.45 * data.light))
      }
      gl.clear(gl.DEPTH_BUFFER_BIT)
      gl.disable(gl.DEPTH_TEST)
      activate(sky)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
      gl.enable(gl.DEPTH_TEST)
      if (mix[3]! > 0) {
        activate(lotus)
        gl.enable(gl.BLEND)
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 122, 32)
        gl.disable(gl.BLEND)
      }
      if (age >= 0) {
        if (!ark) {
          const pass = link(arkShader)
          ark = { pass, art: renderArk(gl, pass.program) }
        }
        activate(ark.pass)
        gl.uniform4f(ark.pass.clock, time, size * 0.94, data.kick, sunrise)
        ark.art.draw(age, yaw, pitch)
      } else {
        activate(stone)
        if (mix[2]! > 0) {
          shards ??= fracture()
          gl.bindVertexArray(shards.object)
          gl.drawArrays(gl.TRIANGLES, 0, mesh.indices.length)
        } else {
          gl.bindVertexArray(object)
          gl.drawElements(gl.TRIANGLES, mesh.indices.length, gl.UNSIGNED_INT, 0)
        }
        gl.bindVertexArray(null)
      }
      gl.depthMask(false)
      gl.enable(gl.BLEND)
      if (mix[1]! > 0) {
        activate(sea)
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 386, 112)
      }
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE)
      if (mix[0]! > 0) {
        activate(paths)
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 922, 3)
      }
      activate(stars)
      gl.drawArrays(gl.POINTS, 0, 3200)
      gl.disable(gl.BLEND)
      gl.depthMask(true)
    },
    close() {
      ark?.art.close()
      observer.disconnect()
      gl.deleteVertexArray(object)
      gl.deleteBuffer(vertices)
      gl.deleteBuffer(indices)
      if (shards) {
        gl.deleteVertexArray(shards.object)
        gl.deleteBuffer(shards.vertices)
      }
      for (const pass of [sky, stone, paths, stars, sea, lotus]) gl.deleteProgram(pass.program)
    },
  }
}
