import { callSigns, formation, droneCount, tagHeight } from './drone-tags'

// Same projection and depth range as the Mirage stage. Keep this pass on its existing context.
const preamble = `#version 300 es
precision highp float;
precision highp int;
uniform vec4 view;
uniform vec4 clock;
#define TIME clock.x
#define SIZE clock.y
#define KICK clock.z
#define FLOOD clock.w
#define TAU 6.28318530718
const vec3 acid = vec3(.735,1.,.014);
mat2 spin(float angle) {
 float c=cos(angle),s=sin(angle);
 return mat2(c,s,-s,c);
}
vec4 project(vec3 p) {
 float w=1.-p.z*.44;
 return vec4((p.xy*SIZE+view.zw*w)*2./view.xy-vec2(w),-p.z,w);
}
`

// Each instance has a fuselage, paired wings, engines and stabilisers.
// The second draw adds a lamp, a search beam and a spot where it hits.
const tagVertices = 2 * 6
const hullVertices = 7 * 36
const beamVertices = 3 * 6

const swarm = [
  preamble +
    `
out vec3 world;
out vec2 uv;
flat out int part;
flat out int fleet;
flat out float power;
const int hullCount = ${hullVertices};
const int tagStart = ${hullVertices + beamVertices};
uniform vec4 ships[${droneCount}];
uniform vec4 labels[${droneCount}];
uniform vec3 tagSize;
uniform bool fleeing;

vec3 bank(vec3 p,float roll,float turn) {
  p.yz=spin(.24)*p.yz;
  p.xz=spin(turn)*p.xz;
  p.xy=spin(roll)*p.xy;
  return p;
}

void main(){
 int i=gl_InstanceID;
 float id=float(i);
 float side=i%2==0?-1.:1.;
 fleet=(i+i/2)%2;
 float phase=id*2.41;
 float beat=TIME*(.76+.15*sin(phase))+phase;
 float dive=.5+.5*cos(beat);
 vec3 ship=ships[i].xyz;
 float roll=ships[i].w;
 float size=i<4?.071:.036+.007*cos(phase);
 float turn=ship.x*1.21;
 size*=.54+.46*FLOOD;
 vec3 lens=ship+size*bank(vec3(0.,0.,.36),roll,turn);

 int vertex=gl_VertexID;
 int k=vertex%6;
 uv=vec2(k==1||k==2||k==4?1.:-1.,k==2||k==4||k==5?1.:-1.);
 power=.6+.4*dive;
 if(vertex>=tagStart){
   vec4 tag=labels[i];
   if(tag.z<=0.){
     gl_Position=vec4(2.,2.,2.,1.);
     return;
   }
   // Tags and short leader lines live in screen pixels, independent of depth.
   vec2 unit=.5+.5*uv;
   vec2 point;
   part=7+(vertex-tagStart)/6;
   if(part==7){
     vec2 anchor=view.zw+SIZE*ship.xy/(1.-ship.z*.44);
     vec2 edge=vec2(clamp(anchor.x,tag.x+4.,tag.x+tag.z-4.),tag.y);
     if(edge.y<anchor.y)edge.y+=tagSize.y;
     vec2 dir=normalize(edge-anchor);
     point=mix(anchor,edge,unit.x)+uv.y*vec2(-dir.y,dir.x)*tagSize.z;
   }else{
     point=tag.xy+unit*vec2(tag.z,tagSize.y);
     uv=vec2(unit.x*tag.z/tagSize.x,(tag.w+1.-unit.y)/float(${droneCount}));
   }
   gl_Position=vec4(point*2./view.xy-1.,0.,1.);
   return;
 }
 if(vertex<hullCount){
   // Mirror each wing pair around the centre of the airframe.
   int piece=vertex/36;
   part=(piece+1)/2;
   float wing=piece%2==0?-1.:1.;
   int face=(vertex/6)%6;
   vec3 p=vec3(uv,face%2==0?1.:-1.);
   if(face>=4)p=p.yzx;
   else if(face>=2)p=p.zxy;
   float tip=.5+.5*p.x;
   if(part==0){
     p.x*=1.+.20*p.y-.18*p.z;
     p.y*=1.-.2*p.z;
     p*=fleet==0?vec3(.285,.23,.34):vec3(.35,.185,.34);
   }else if(fleet==0){
     // The red hunters have swept blades and two hooked lower fins.
     if(part==1)p=vec3(.18+.94*tip,.07+.34*tip+p.y*(.14-.12*tip),p.z*.19-.59*tip);
     if(part==2)p=vec3(.53,.135,-.1)+p*vec3(.088,.106,.32);
     if(part==3)p=vec3(.18+.44*tip,-.04-.35*tip+p.y*(.085-.065*tip),p.z*.12-.17*tip);
     p.x*=wing;
   }else{
     // The corporate fleet carries square white engine pods.
     if(part==1)p=vec3(.53,.05,-.05)+p*vec3(.36,.073,.16);
     if(part==2)p=vec3(.78,.043,0.)+p*vec3(.138,.215,.32);
     if(part==3)p=vec3(.78,.304,-.05)+p*vec3(.32,.033,.08);
     p.x*=wing;
   }
   world=ship+size*bank(p,roll,turn);
 }else{
   part=4+(vertex-hullCount)/6;
   vec3 aim=vec3(side*(.093+.078*sin(beat*1.44)),.07+.12*cos(beat*1.22),.376);
   if(part==4){
     world=lens+vec3(uv*size*.57,.002);
   }else{
     // Only the four leaders fire. Their targets move across the brow.
     if(i>=4||fleeing){
       gl_Position=vec4(2.,2.,2.,1.);
       return;
     }
     power=(.26+.74*smoothstep(.12,.89,dive))*(.78+.32*KICK);
     if(part==5){
       float distanceAlong=.5+.5*uv.x;
       vec2 dir=normalize(aim.xy/(1.-aim.z*.44)-lens.xy/(1.-lens.z*.44));
       world=mix(lens,aim,distanceAlong);
       world.xy+=vec2(-dir.y,dir.x)*uv.y*mix(.003,.026,distanceAlong);
     }else{
       world=aim+vec3(uv*.036,0.);
     }
   }
 }
 gl_Position=project(world);
}`,
  preamble +
    `
in vec3 world;
in vec2 uv;
flat in int part;
flat in int fleet;
flat in float power;
uniform sampler2D signs;
out vec4 outColor;
void main(){
 vec3 lamp=fleet==0?vec3(1.,.034,.076):acid;
 if(part==8){
   vec4 text=texture(signs,uv);
   outColor=vec4(text.rgb,text.a*smoothstep(.4,.95,FLOOD));
 }else if(part==7){
   outColor=vec4(lamp,.84*smoothstep(.4,.95,FLOOD));
 }else if(part<4){
   vec3 n=normalize(cross(dFdx(world),dFdy(world)));
   float sun=max(0.,dot(n,normalize(vec3(-.25,1.,.38))));
   float rim=1.-abs(n.z);
   float edge=smoothstep(.82,1.,max(abs(uv.x),abs(uv.y)));
   vec3 metal=vec3(.013,.022,.048)+vec3(.27,.53,.74)*(sun*sun+.36*rim+.32*edge);
   if(fleet==1 && part==2)metal+=vec3(.58,.63,.64)*(.78+.22*sun);
   if(part==2 && n.z>.61){
     float stripe=step(abs(uv.y),.61)*step(abs(uv.x),.75);
     if(fleet==1)stripe*=step(.44,fract(uv.y*2.5));
     metal=mix(metal,fleet==0?lamp:vec3(.008,.011,.028),stripe);
   }
   if(part==0 && n.z>.6){
     float d=fleet==0?length(uv):max(.56*abs(uv.x),abs(uv.y));
     metal=mix(metal,vec3(.004,.009,.014),1.-smoothstep(.66,.8,d));
     metal+=lamp*(1.-smoothstep(.3,.45,d)+.74*exp(-abs(d-.68)*24.));
   }
   outColor=vec4(metal,FLOOD);
 }else{
   float glow;
   if(part==5){
     float across=abs(uv.y);
     float line=1.-smoothstep(.0,.84*fwidth(uv.y)+.02,across);
     glow=.17*(1.-across)+.98*line;
   }else{
     float r=length(uv);
     glow=.71*exp(-4.*r)+1.8*exp(-19.*r);
     if(part==4)glow+=.43*exp(-33.*abs(uv.y))*(1.-abs(uv.x));
   }
   outColor=vec4(lamp+vec3(.45)*max(0.,glow-.61),FLOOD*power*glow);
 }
}`,
] as const

export function renderDrones(canvas: HTMLCanvasElement, names: readonly string[]) {
  const gl = canvas.getContext('webgl2')
  if (!gl) throw Error('This display needs WebGL 2.')
  const program = gl.createProgram()!
  try {
    for (const [index, source] of swarm.entries()) {
      const shader = gl.createShader(index === 0 ? gl.VERTEX_SHADER : gl.FRAGMENT_SHADER)!
      gl.shaderSource(shader, source)
      gl.compileShader(shader)
      gl.attachShader(program, shader)
      gl.deleteShader(shader)
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
        throw Error(gl.getShaderInfoLog(shader) ?? 'Could not compile the swarm.')
    }
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS))
      throw Error(gl.getProgramInfoLog(program) ?? 'Could not link the swarm.')
  } catch (error) {
    gl.deleteProgram(program)
    throw error
  }
  const view = gl.getUniformLocation(program, 'view')
  const clock = gl.getUniformLocation(program, 'clock')
  const positions = gl.getUniformLocation(program, 'ships[0]')
  const tags = gl.getUniformLocation(program, 'labels[0]')
  const tagSize = gl.getUniformLocation(program, 'tagSize')
  const fleeing = gl.getUniformLocation(program, 'fleeing')
  const signs = callSigns(names)
  const flight = formation(signs)
  const texture = gl.createTexture()
  gl.activeTexture(gl.TEXTURE0)
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, signs.atlas)
  gl.bindTexture(gl.TEXTURE_2D, null)
  let start: number | undefined
  return {
    draw(time: number, kick: number, portrait: boolean, still: boolean, flood: boolean, escape: number) {
      const leaving = escape >= 0
      if (leaving ? still || escape >= 1.8 || start === undefined : !flood) {
        start = undefined
        return
      }
      start ??= time
      // Complete the fade on pause without resetting the current call signs.
      if (still) start = Math.min(start, time - 1.6)
      const t = Math.min(1, (time - start) / 1.6)
      const { width: w, height: h } = canvas
      const size = portrait ? Math.min(0.97 * h, 0.95 * w) : Math.min(0.838 * h, 0.537 * w)
      const density = w / Math.max(1, canvas.clientWidth)
      const scale = flight.update(time, time - start, escape, w, h, size, density, portrait)
      gl.useProgram(program)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, texture)
      gl.uniform1i(fleeing, leaving ? 1 : 0)
      gl.uniform4fv(positions, flight.ships)
      gl.uniform4fv(tags, flight.labels)
      gl.uniform3f(tagSize, signs.widest * scale, tagHeight * scale, 0.58 * density)
      gl.uniform4f(view, w, h, w * (portrait ? 0.5 : 0.705), h * (portrait ? 0.487 : 0.51))
      gl.uniform4f(clock, time, size, kick, t * t * (3 - 2 * t))
      gl.enable(gl.DEPTH_TEST)
      gl.enable(gl.BLEND)
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
      gl.drawArraysInstanced(gl.TRIANGLES, 0, hullVertices, droneCount)
      gl.depthMask(false)
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE)
      gl.drawArraysInstanced(gl.TRIANGLES, hullVertices, beamVertices, droneCount)
      if (!leaving) {
        gl.disable(gl.DEPTH_TEST)
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
        gl.drawArraysInstanced(gl.TRIANGLES, hullVertices + beamVertices, tagVertices, droneCount)
        gl.enable(gl.DEPTH_TEST)
      }
      gl.bindTexture(gl.TEXTURE_2D, null)
      gl.depthMask(true)
      gl.disable(gl.BLEND)
    },
    close() {
      gl.deleteTexture(texture)
      gl.deleteProgram(program)
    },
  }
}
