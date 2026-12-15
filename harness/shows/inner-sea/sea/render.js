import world from './world.glsl?raw'
import matter from './matter.glsl?raw'

export function renderer(canvas) {
  const g = canvas.getContext('webgl2', { alpha: false, antialias: false, powerPreference: 'high-performance' })
  if (!g) throw Error('This display needs WebGL 2.')
  function program(vs, fs) {
    const p = g.createProgram()
    for (const [type, src] of [
      [g.VERTEX_SHADER, vs],
      [g.FRAGMENT_SHADER, fs],
    ]) {
      const s = g.createShader(type)
      g.shaderSource(s, src)
      g.compileShader(s)
      if (!g.getShaderParameter(s, g.COMPILE_STATUS)) throw Error(g.getShaderInfoLog(s))
      g.attachShader(p, s)
      g.deleteShader(s)
    }
    g.linkProgram(p)
    if (!g.getProgramParameter(p, g.LINK_STATUS)) throw Error(g.getProgramInfoLog(p))
    const loc = {}
    for (let i = 0; i < g.getProgramParameter(p, g.ACTIVE_UNIFORMS); i++) {
      const name = g.getActiveUniform(p, i).name
      loc[name] = g.getUniformLocation(p, name)
    }
    return (values) => {
      g.useProgram(p)
      for (const name in loc) {
        if (name === 'resolution') g.uniform2f(loc[name], canvas.width, canvas.height)
        else if (name === 'ribbons') g.uniform1i(loc[name], values.ribbons ? 1 : 0)
        else g.uniform1f(loc[name], values[name])
      }
    }
  }
  const backdrop = program(
    `#version 300 es
 void main(){gl_Position=vec4(gl_VertexID==1?3.:-1.,gl_VertexID==2?3.:-1.,0.,1.);}`,
    world,
  )
  const flecks = program(
    matter,
    `#version 300 es
 precision highp float;
 uniform bool ribbons;in vec3 tint;
 out vec4 pixel;
 void main(){vec2 p=gl_PointCoord-.5;pixel=vec4(tint*(ribbons?1.:exp(-10.*dot(p,p))),1.);}`,
  )
  let cap = 1600,
    last = 0,
    average = 16,
    frames = 0
  return (values) => {
    const now = performance.now()
    if (last && now - last < 180) average += 0.08 * (now - last - average)
    last = now
    if (++frames % 90 === 0) {
      if (average > 32) cap = Math.max(840, cap - 160)
      if (average < 19) cap = Math.min(1920, cap + 80)
    }
    const scale = Math.min(devicePixelRatio, cap / innerWidth, 1200 / innerHeight)
    const w = Math.round(innerWidth * scale),
      h = Math.round(innerHeight * scale)
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w
      canvas.height = h
      g.viewport(0, 0, w, h)
    }
    g.disable(g.BLEND)
    backdrop(values)
    g.drawArrays(g.TRIANGLES, 0, 3)
    g.enable(g.BLEND)
    g.blendFunc(g.ONE, g.ONE)
    flecks(values)
    const b = values.b
    if (b > 224 && b < 299) {
      flecks({ ...values, ribbons: true })
      g.drawArraysInstanced(g.LINE_STRIP, 0, 640, 240)
      flecks(values)
    }
    g.drawArrays(g.POINTS, 0, 640 * (b < 54 || b > 374 || (b >= 224 && b < 308) ? 266 : 26))
  }
}
