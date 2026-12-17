import { Mesh, type Point } from './solid.ts'
import { animal } from './animals.ts'

const iron = 0x29334b,
  obsidian = 0x122038,
  brass = 0xe59e56,
  ivory = 0xffe6af,
  mint = 0x3affef

// Stations down the keel. Each one sets the beam, the sheer line and the depth.
function hull(m: Mesh) {
  const lines = [
    [-0.322, 0.093, 0.015, -0.16],
    [-0.26, 0.138, 0, -0.235],
    [-0.1, 0.15, 0, -0.27],
    [0.21, 0.142, 0, -0.27],
    [0.298, 0.111, 0.018, -0.226],
    [0.35, 0.072, 0.056, -0.197],
    [0.412, 0.026, 0.105, -0.16],
    [0.448, 0.002, 0.121, -0.13],
  ] as const
  const materials = [brass, 0x151e32, 0x4affe9, 0x384768, brass, 0x202e4a, 0x7e412c, 0x121d31]
  for (const side of [-1, 1]) {
    const stations = lines.map(([x, r, y, floor]): Point[] => [
      [x, y, r * side],
      [x, y - 0.009, r * side],
      [x, y - 0.024, r * side],
      [x, y - 0.028, r * side],
      [x - 0.009, y - 0.055, r * 0.988 * side],
      [x - 0.011, y - 0.062, r * 0.997 * side],
      [x - 0.033, y - 0.136, r * 0.91 * side],
      [x - 0.063, floor, r * 0.55 * side],
      [x - 0.074, floor, 0],
    ])
    for (let i = 1; i < stations.length; i++) {
      const a = stations[i - 1]!,
        b = stations[i]!
      for (let j = 0; j < materials.length; j++) {
        m.quad(a[j]!, a[j + 1]!, b[j + 1]!, b[j]!, materials[j]!)
      }
      const l = lines[i - 1]!,
        r = lines[i]!
      m.quad(a[0]!, b[0]!, [r[0], r[2], 0], [l[0], l[2], 0], 0x6e483d)
      for (const band of [1, 5]) m.tube(a[band]!, b[band]!, 0.002, 0.002, ivory, 5)
      if (i > 3) {
        const railA: Point = [l[0], l[2] + 0.032, l[1] * side]
        const railB: Point = [r[0], r[2] + 0.032, r[1] * side]
        m.tube(a[0]!, railA, 0.002, 0.002, brass)
        m.tube(railA, railB, 0.002, 0.002, brass)
      }
    }
    // A brass armature reinforces the prow.
    m.tube([0.365, -0.14, 0.01 * side], [0.46, 0.16, 0.006 * side], 0.014, 0.008, brass)
    m.tube([0.46, 0.16, 0.006 * side], [0.47, 0.215, 0], 0.009, 0, ivory)
    for (let j = 0; j < 5; j++) {
      m.tube(
        [0.44 - 0.012 * j, 0.114 - 0.015 * j, side * 0.021],
        [0.347 - 0.01 * j, 0.163 - 0.023 * j, side * 0.057],
        0.011,
        0.001,
        j % 2 ? brass : ivory,
      )
    }
    for (let i = 0; i < 20; i++) {
      const x = -0.251 + i * 0.0266
      const width =
        x < -0.1 ? 0.14 + 0.074 * (x + 0.26) : x > 0.21 ? 0.142 - (x - 0.21) * 0.35 : 0.15 - (x + 0.1) * 0.026
      const z = width * side
      m.tube([x, -0.09, z], [x, -0.09, z + side * 0.004], 0.009, 0.009, brass, 10)
      m.tube([x, -0.09, z + side * 0.004], [x, -0.09, z + side * 0.005], 0.005, 0.005, i % 4 === 0 ? ivory : mint, 10)
      if (i % 2 === 0) m.tube([x - 0.016, -0.177, z * 0.85], [x + 0.011, -0.037, z], 0.003, 0.004, 0x946146)
    }
    for (let j = 0; j < 17; j++) {
      const x = -0.268 + 0.034 * j
      const z = 0.136 * side
      m.tube([x, 0, z], [x, 0.024, z], 0.0014, 0.0014, brass, 5)
    }
    m.tube([-0.268, 0.024, 0.136 * side], [0.277, 0.024, 0.136 * side], 0.0016, 0.0016, ivory)
    for (const x of [-0.265, 0.276])
      m.tube([x, 0.022, 0.136 * side], [-0.13, 0.293, -0.035], 0.00115, 0.00115, 0xe8bc83, 4)
  }
  // Deckhouse, wraparound windows, exhaust and a brass mast.
  for (let i = 0; i < 3; i++) {
    const center = -0.105 - i * 0.018
    const width = 0.31 - 0.052 * i
    m.box([center, 0.032 + 0.045 * i, -0.064], [width, 0.05, 0.112], iron)
    m.box([center, 0.048 + 0.045 * i, -0.063], [width + 0.01, 0.016, 0.117], obsidian)
    m.box([center, 0.058 + 0.045 * i, -0.063], [width + 0.018, 0.005, 0.126], brass)
    for (let j = 0; j < 10 - i * 2; j++)
      m.box(
        [center - width / 2 + 0.022 + j * 0.027, 0.044 + 0.045 * i, -0.003],
        [0.02, 0.01, 0.004],
        j % 3 ? 0x5befff : ivory,
      )
  }
  for (const x of [-0.22, -0.047]) {
    m.tube([x, 0.103, -0.074], [x - 0.014, 0.213, -0.074], 0.024, 0.017, iron, 10)
    m.tube([x - 0.013, 0.196, -0.074], [x - 0.014, 0.21, -0.074], 0.018, 0.018, brass, 10)
    m.tube([x - 0.014, 0.21, -0.074], [x - 0.015, 0.219, -0.074], 0.017, 0.017, obsidian, 10)
  }
  m.tube([-0.13, 0.098, -0.035], [-0.13, 0.459, -0.035], 0.009, 0.004, brass, 10)
  m.oval([-0.13, 0.461, -0.035], [0.008, 0.011, 0.008], ivory)
  for (let i = 0; i < 5; i++) {
    m.tube([-0.13, 0.166 + i * 0.024, -0.035], [-0.304, 0.015 + 0.013 * i, 0.051], 0.0008, 0.0008, 0xaf855c, 4)
  }
  // Boarding ramp, with transverse treads and edge lights.
  for (let j = 0; j <= 20; j++) {
    const t = j / 20
    m.box([-0.481 + 0.265 * t, -0.106 + 0.109 * t, 0.107], [0.0145, 0.009, 0.096], j % 2 ? 0xa2643a : 0x673a27)
  }
  for (const z of [0.059, 0.155]) m.tube([-0.485, -0.1, z], [-0.216, 0.01, z], 0.003, 0.003, mint)
}

// Texture coordinates for the flag come from the undeformed cloth.
const point = (x: number, y: number): Point => [-0.127 + x * 0.36, 0.446 - y * 0.143, -0.035]
function flag(m: Mesh) {
  const n = 40
  m.joint = 3
  for (let i = 0; i < n; i++)
    for (let j = 0; j < 10; j++) {
      m.quad(
        point(i / n, j / 10),
        point((i + 1) / n, j / 10),
        point((i + 1) / n, (j + 1) / 10),
        point(i / n, (j + 1) / 10),
        0xc1ff00,
      )
    }
}

const vertex = `#version 300 es
precision highp float;
layout(location=0) in vec3 position;
layout(location=1) in vec3 color;
layout(location=2) in float joint;
uniform vec4 view;
uniform vec4 clock;
uniform vec4 movement;
uniform vec4 locationScale;
out vec3 surface;
out vec3 base;
out vec2 uv;
mat2 spin(float a){return mat2(cos(a),sin(a),-sin(a),cos(a));}
void main(){
  float time=clock.x;
  vec3 p=position;
  base=color;
  uv=vec2(-1.);
  if(joint==3.){
    uv=vec2((p.x+.127)/.36,(.446-p.y)/.143);
    float wave=uv.x*10.-time*4.+uv.y*.67;
    p.z+=uv.x*(.049*sin(wave)+.013*cos(1.8*wave));
    p.y+=uv.x*(.015*sin(wave*.84)+.008*cos(2.*wave)-.009);
  }else if(locationScale.w!=1.){
    float cycle=time*15.+movement.x;
    if(abs(joint)==1.){
      vec2 hip=vec2(0.,.41);
      float w=max(0.,hip.y-p.y);
      p.x+=joint*sin(cycle)*w*.73*movement.y;
      p.y+=max(0.,cos(cycle)*joint)*w*.38*movement.y;
    }
    if(joint==2.)p.y+=abs(p.z)*sin(time*7.2)*.57;
    p.y+=abs(sin(cycle))*.055*movement.y;
    p.xz=spin(.07*sin(time+movement.x))*p.xz;
  }
  p=locationScale.xyz+p*locationScale.w;
  p.xz=spin(.19+.075*sin(time*.54)+movement.z*.38)*p.xz;
  p.yz=spin(.105+.031*cos(time*.71)+movement.w*.25)*p.yz;
  p.xy=spin(.024*sin(time*1.21))*p.xy;
  p.y+=.013*sin(time*1.57)-.53*pow(1.-clock.w,3.);
  surface=p;
  float w=1.-p.z*.44;
  gl_Position=vec4((p.xy*clock.y+view.zw*w)*2./view.xy-vec2(w),-p.z,w);
}`
const fragment = `#version 300 es
precision highp float;
in vec3 surface;
in vec3 base;
in vec2 uv;
uniform sampler2D banner;
uniform vec4 clock;
out vec4 outColor;
void main(){
  vec3 n=normalize(cross(dFdx(surface),dFdy(surface)));
  vec3 eye=normalize(vec3(0.,0.,2.27)-surface);
  vec3 key=normalize(vec3(-.47,.77,.65));
  vec3 sun=normalize(vec3(.68,.52,-.47));
  float rim=pow(1.-clamp(dot(n,eye),0.,1.),2.7);
  float highlight=pow(max(0.,dot(n,normalize(key+eye))),28.);
  float top=max(dot(n,key),0.);
  vec3 col=base*(.52+top*.74)+vec3(1.,.55,.23)*.54*max(0.,dot(n,sun));
  col+=vec3(.42,.85,.96)*(.36*rim+.48*highlight);
  if(base.g>.81 && base.b>.7)col+=base*(.25+.11*clock.z);
  if(uv.x>=-.001)col=texture(banner,uv).rgb*(.83+.19*top+.08*n.z);
  outColor=vec4(col,1.);
}`

export const arkShader = [vertex, fragment] as const
const boardingTime = 1.68
const crossing = (age: number) => (age - 1.27) / boardingTime
export const arrival = (age: number) => Math.min(6, Math.max(0, Math.floor(crossing(age))))

function banner(gl: WebGL2RenderingContext) {
  const canvas = document.createElement('canvas')
  canvas.width = 768
  canvas.height = 304
  const c = canvas.getContext('2d')!
  c.fillStyle = '#c1ff00'
  c.fillRect(0, 0, 768, 304)
  c.fillStyle = '#091522'
  c.font = 'italic 1000 100px system-ui,sans-serif'
  c.textAlign = 'center'
  c.fillText('XP SCAPES', 384, 190, 633)
  for (const y of [16, 278]) c.fillRect(0, y, 768, 9)
  const texture = gl.createTexture()
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.generateMipmap(gl.TEXTURE_2D)
  return texture
}

export function renderArk(gl: WebGL2RenderingContext, program: WebGLProgram) {
  const movement = gl.getUniformLocation(program, 'movement')
  const placement = gl.getUniformLocation(program, 'locationScale')
  const texture = banner(gl)
  const mesh = new Mesh()
  const spans: { start: number; count: number }[] = []
  function add(part: () => void) {
    mesh.joint = 0
    const start = mesh.data.length / 7
    part()
    spans.push({ start, count: mesh.data.length / 7 - start })
  }
  add(() => {
    hull(mesh)
    flag(mesh)
  })
  for (let i = 0; i < 6; i++) add(() => animal(mesh, i))
  const vao = gl.createVertexArray(),
    vertices = gl.createBuffer()
  gl.bindVertexArray(vao)
  gl.bindBuffer(gl.ARRAY_BUFFER, vertices)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(mesh.data), gl.STATIC_DRAW)
  for (let i = 0; i < 3; i++) {
    gl.enableVertexAttribArray(i)
    gl.vertexAttribPointer(i, i === 2 ? 1 : 3, gl.FLOAT, false, 28, i * 12)
  }
  gl.bindVertexArray(null)
  return {
    draw(age: number, yaw: number, tilt: number) {
      gl.bindVertexArray(vao)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, texture)
      gl.uniform4f(movement, 0, 0, yaw, tilt)
      gl.uniform4f(placement, 0, 0, 0, 1)
      gl.drawArrays(gl.TRIANGLES, 0, spans[0]!.count)
      for (let i = 0; i < 6; i++) {
        const t = crossing(age) - i
        if (t <= 0) continue
        const ramp = Math.min(1, t)
        const end = 0.244 - i * 0.089
        const walk = Math.min(1, Math.max(0, ((t - 1) * 0.265) / (end + 0.216)))
        const x = -0.481 + 0.265 * ramp + (end + 0.216) * walk
        const y = -0.096 + 0.104 * ramp + (i === 0 ? 0.039 + 0.017 * Math.sin(5 * t) : 0)
        const scale = ([0.061, 0.061, 0.065, 0.058, 0.062, 0.065][i]! + 0.024 * (1 - ramp)) * Math.min(1, t * 6)
        gl.uniform4f(placement, x, y, 0.108 - 0.026 * walk, scale)
        gl.uniform4f(movement, i * 1.61, 1 - walk ** 8, yaw, tilt)
        const { start, count } = spans[i + 1]!
        gl.drawArrays(gl.TRIANGLES, start, count)
      }
      gl.bindVertexArray(null)
    },
    close() {
      gl.deleteTexture(texture)
      gl.deleteVertexArray(vao)
      gl.deleteBuffer(vertices)
      gl.deleteProgram(program)
    },
  }
}
