#version 300 es
precision highp float;
uniform vec2 resolution;
uniform float b,kick,crack,metal,sub,chord,spark,seed,visibility;
uniform bool ribbons;
out vec3 tint;
const float tau=6.2831853;
mat2 rot(float a){return mat2(cos(a),sin(a),-sin(a),cos(a));}
float random(float n){return fract(sin(mod(n,8131.)*17.237+seed)*4723.125);}
float ramp(float x,float y){return smoothstep(x,y,b);}
void main(){
 float id=float(gl_VertexID)+(ribbons?(26.+float(gl_InstanceID))*640.:0.);
 float strand=floor(id/640.),u=fract(id/640.);
 float x=random(id+31.),y=random(id*.83),h=random(strand);
 float breath=ramp(0.,13.)*(1.-ramp(36.,54.))+ramp(374.,384.);
 float bloom=ramp(223.99,226.)*(1.-ramp(294.,308.));
 float phase=b*.29;
 float a=tau*u;
 float z=0.,size=1.,intensity=1.;
 vec3 p;
 vec3 gold=vec3(1.,.51,.145),snow=vec3(.95,.86,.7),blue=vec3(.21,.5,1.);
 if(strand<26.){
  // Suspended grains pass both sides of the lens.
  z=fract(y-.018*b-max(0.,b-175.)*.024);
  p=vec3((x-.5)*4.,(random(id*.53)-.5)*2.8,z*2.8+.06);
  p.xy+=.049*vec2(cos(phase+x*31.),sin(phase+y*25.));
  p.xy*=rot(.12*sin(b*.12)+metal*.024*(x-.5));
  p.xy*=1.+.05*sub+.035*kick;
  size=clamp(.8/p.z,.55,5.)*(.71+x);
  intensity=.32*smoothstep(0.,.22,z)*(1.-smoothstep(.68,1.,z))*(.38+x+metal*.6);
  intensity*=1.-.92*ramp(302.,360.)*(1.-ramp(369.,384.));
  tint=mix(blue,snow,x);
 }else if(bloom>.0){
  // Each filament follows a neighbouring meridian of a twisting torus.
  float k=(strand-26.)/240.;
  float phi=tau*(floor(k*12.)/12.+fract(k*12.)*.019);
  float fold=sin(phase*.62);
  float angle=a+.29*sin(phi*3.+a*2.+phase)+b*.056;
  float petal=cos(7.*a+phi*.25+phase);
  float w=phi+3.*a+phase*.71+.38*sin(5.*a-phase);
  float tube=.157+.095*fold+.054*chord;
  float r=.497+tube*cos(w)+.174*petal+.091*sin(3.*a+phase)+.057*sub;
  r+=.039*crack*tanh(6.*sin(a*9.))+.014*sin(21.*a-2.*phase);
  p=vec3(r*cos(angle),r*sin(angle),tube*sin(w)+.19*sin(7.*a+phase));
  p.xz*=rot(.94*sin(.091*b));p.yz*=rot(.77*cos(.19*b));
  p.xy*=rot(.037*b);
  p.z+=1.43+.25*cos(.16*b)-.28*ramp(267.,285.);
  p.xy*=.12+1.03*ramp(224.,226.7)-.15*ramp(226.7,230.);
  p.xy+=vec2(x-.5,y-.5)*(ribbons?0.:.004+.01*metal+.84*ramp(294.,306.));
  tint=mix(mix(vec3(.36,.13,1.),blue,h),mix(gold,snow,k),smoothstep(-.43,.78,sin(w+phase)));
  intensity=bloom*(.04+.12*pow(.5+.5*cos(16.*phi-3.*phase),5.)+.09*spark);
  if(ribbons)intensity=(1.-ramp(291.,299.))*bloom*(.028+.068*pow(.5+.5*cos(5.*a+phi+phase),6.))*(.52+.48*sin(27.*k+phase));
  size=(1.05+.73*pow(x,14.))*(1.+.14*kick);
 }else if(breath>0.){
  float phi=tau*h;
  float r=.25+.064*cos(phase*2.72)+.075*sin(3.*a+phi+phase);
  p=vec3(r*cos(a),r*sin(a),.13*sin(a*4.+phi-phase));
  p.xy*=rot(.86*sin(phi)+.13*b);
  p.xz*=rot(.65*sin(phi+.12*b));
  p.z+=1.24+.36*cos(phi);
  p.xy+=vec2(x-.5,y-.5)*(.018+.19*pow(y,8.)+.028*metal);
  p.xy*=.65+.42*breath+.09*kick+.17*sub;
  tint=mix(blue,gold,h);
  intensity=breath*(.063+.1*pow(x,9.))*(1.+spark);
  size=.96+.49*y;
 }else{gl_Position=vec4(2.,2.,0.,1.);gl_PointSize=1.;tint=vec3(0.);return;}
 tint*=intensity*visibility;
 gl_PointSize=clamp(size*resolution.y/760.,1.,10.);
 gl_Position=vec4(p.xy*vec2(resolution.y/resolution.x,1.)*2.,0.,p.z);
}
