import * as T from './vendor/three.module.min.js'

// One depth pass for contact shading and a short, depth-aware lens blur.
export function lens(renderer, camera, scene) {
  const target = new T.WebGLRenderTarget(1, 1, { type: T.HalfFloatType, depthTexture: new T.DepthTexture(1, 1) })
  const pass = new T.Scene(),
    screen = new T.OrthographicCamera(-1, 1, 1, -1, 0, 1)
  const uniforms = {
    colorBuffer: { value: target.texture },
    depthBuffer: { value: target.depthTexture },
    planes: { value: new T.Vector2(camera.near, camera.far) },
    pixel: { value: new T.Vector2() },
    focus: { value: 2 },
    grain: { value: 0 },
  }
  const material = new T.ShaderMaterial({
    uniforms,
    depthTest: false,
    depthWrite: false,
    vertexShader: 'varying vec2 st;void main(){st=uv; gl_Position=vec4(position.xy,0.,1.);}',
    fragmentShader: `
 varying vec2 st;
 uniform sampler2D colorBuffer,depthBuffer;
 uniform vec2 planes,pixel;
 uniform float focus,grain;
 float distanceAt(vec2 uv){
  float z=texture2D(depthBuffer,uv).x;
  return planes.x*planes.y/(planes.y-z*(planes.y-planes.x));
 }
 float hash(vec2 p){return fract(52.982*fract(dot(p,vec2(.06711,.005837))));}
 void main(){
  vec2 uv=st;
  float d=distanceAt(uv);
  float blur=smoothstep(0.13,1.1,abs(1.-focus/d))*min(5.,4.0/max(focus,.7));
  float angle=hash(gl_FragCoord.xy)*6.283;
  vec2 dir=vec2(cos(angle),sin(angle));
  vec3 c=texture2D(colorBuffer,uv).rgb;
  float shade=0.,weight=1.;
  for(int i=0;i<12;i++){
   float r=(float(i)+.5)/12.;
   vec2 off=vec2(pixel.x,pixel.y)*dir*sqrt(r)*(.0023/pixel.y);
   vec2 q=uv+off*blur;
   float w=smoothstep(-.3,.0,(distanceAt(q)-d)/max(.1,d));
   c+=texture2D(colorBuffer,q).rgb*w;
   weight+=w;
   float delta=(d-distanceAt(uv+off*6.))/max(.12,d);
   shade+=smoothstep(.009,.06,delta)*(1.-smoothstep(.09,.35,delta));
   dir=mat2(-.7374,.67549,-.67549,-.7374)*dir;
  }
  c/=weight;
  c*=1.-shade*.078;
  float l=dot(c,vec3(.2126,.7152,.0722));
  c=mix(vec3(l),c,.83);
  c*=mix(vec3(.75,.91,1.15),vec3(1.06,1.,.92),smoothstep(.06,1.2,l));
  c*=1.-.35*dot(uv-.5,uv-.5);
  gl_FragColor=vec4(c,1.);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.rgb+=(hash(gl_FragCoord.xy+grain)-.5)*.028;
 }`,
  })
  pass.add(new T.Mesh(new T.PlaneGeometry(2, 2), material))
  return function draw(focus) {
    let { width, height } = renderer.domElement
    target.setSize(width, height)
    uniforms.pixel.value.set(1 / width, 1 / height)
    uniforms.focus.value = focus
    uniforms.grain.value = performance.now() % 200
    renderer.setRenderTarget(target)
    renderer.render(scene, camera)
    renderer.setRenderTarget(null)
    renderer.render(pass, screen)
  }
}
