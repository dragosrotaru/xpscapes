#version 300 es
precision highp float;
out vec4 pixel;
uniform vec2 resolution;
uniform float b,clockTime,kick,crack,metal,sub,chord,spark,seed,visibility;
const float tau=6.2831853;
const vec3 gold=vec3(1.,.52,.16), pearl=vec3(1.,.92,.74), dusk=vec3(.185,.21,.55),ice=vec3(.32,.7,1.);
mat2 rot(float a){return mat2(cos(a),sin(a),-sin(a),cos(a));}
float hash(vec2 p){
 vec3 q=fract(vec3(p.xyx)*vec3(.1031,.103,.0973));
 q+=dot(q,q.yzx+33.33);
 return fract((q.x+q.y)*q.z);
}
float noise(vec2 p){
 vec2 f=fract(p),i=floor(p);
 f=f*f*(3.-2.*f);
 return mix(mix(hash(i),hash(i+vec2(1,0)),f.x),mix(hash(i+vec2(0,1)),hash(i+1.),f.x),f.y);
}
float cloud(vec2 p){
 float n=0.,amp=.55;
 for(int i=0;i<5;i++){
  n+=amp*noise(p);
  p=mat2(1.65,1.24,-1.24,1.65)*p+4.5;
  amp*=.49;
 }
 return n;
}
float glint(float x,float k){return 1./(1.+x*x*k*k);}
float ramp(float x,float y){return smoothstep(x,y,b);}
vec3 halo(vec2 uv,float radius,float fire){
 float r=length(uv),a=atan(uv.y,uv.x),d=r-radius;
 float rim=glint(d,420.);
 float gas=cloud(uv*6.+.054*b);
 float rays=noise(vec2(24.*sin(a),24.*cos(a))+.04*b);
 float h=exp(-abs(d)*14.)*(.24+.65*gas+.16*rays);
 vec3 color=gold*(h+.07*glint(d,3.))*(1.+.4*chord)+pearl*rim*(.7+.4*fire);
 color*=smoothstep(-.004,.004,d);
 color+=dusk*.12*gas*glint(d,5.);
 color+=vec3(1.,.81,.5)*glint(d,80.)*pow(max(0.,cos(a+1.+.086*b)),32.)*2.;
 return color;
}
// Repeated cross sections, viewed through the open centre of each vault.
vec3 nave(vec2 p){
 float travel=(b-42.)*.39;
 vec3 col=vec3(.007,.012,.026);
 float lift=.28*sin(b*.145);
 p.y+=.055+lift*.23;
 p*=rot(.047*sin(.14*b));
 float x=.48*sin(b*.11);
 float floorZ=1.75/max(.001,-p.y);
 float beam=0.;
 for(int j=17;j>=0;j--){
  float z=(float(j)+1.-fract(travel))*3.8;
  if(z>floorZ)continue;
  float id=floor(travel)+float(j);
  vec2 w=p*z+vec2(x,lift);
  w.x=abs(w.x);
  float vault=length(vec2(w.x,max(0.,w.y-1.6)));
  float d=vault-2.64+.16*sub;
  float fog=exp(-.046*z);
  float lev=.12+.88*pow(.5+.5*cos(id*1.74-b*.7),4.);
  float edge=glint(d,32.)+glint(d-.51,42.)*.4;
  float ribs=.5+.5*cos(49.*d);
  float band=glint(w.y+1.42,24.)+glint(w.y-1.57,18.);
  float material=.07+.32*ribs*ribs+.3*band;
  float flare=pow(max(0.,1.-abs(fract(travel-id*.125)*2.-1.)),4.);
  float light=lev*(.55+.43*kick)+.55*flare;
  float arch=smoothstep(-.008,.008,d)*(1.-smoothstep(.65,.67,d));
  vec3 stone=vec3(.018,.021,.04)*material+gold*material*(.28*light+.06)*exp(-2.2*d);
  col=mix(col,stone,arch);
  col+=fog*gold*(light+.18)*(.46*edge+.11*glint(d,3.)+.13*band*arch);
  if(w.y>1.6)col+=pearl*.23*arch*glint(sin(atan(w.y-1.6,w.x)*40.),15.)*fog;
  beam+=fog*glint(d-.94,2.8)*light*max(0.,w.y+.34)*.017;
 }
 vec2 tile=vec2(p.x*floorZ+x,floorZ+travel*3.8);
 if(p.y<0.){
  vec2 joint=abs(fract(tile*vec2(.46,.35))-.5);
  float line=max(smoothstep(.491,.5,joint.x),smoothstep(.491,.5,joint.y));
  float ripple=noise(tile*vec2(4.,25.));
  col+=gold*(.08+.19*ripple)*glint(p.x+.04*(ripple-.5),9.)*exp(-floorZ*.02);
  col+=dusk*.1*line;
 }
 col+=gold*beam+pearl*glint(length(p),13.)*(.45+.27*kick);
 col+=halo(p,.049+.013*chord,.5)*.51;
 return col;
}
vec3 gears(vec2 p){
 float dive=ramp(172.,211.);
 float speed=(b-105.)*.31+max(0.,b-176.)*max(0.,b-176.)*.023;
 float phi=.2*sin(.19*b)+.019*b+dive*(b-174.)*.13;
 vec2 drift=.135*vec2(sin(.153*b),cos(.22*b));
 p*=rot(phi);
 vec3 col=vec3(.004,.007,.018);
 for(int i=16;i>=0;i--){
  float id=floor(speed)+float(i),z=float(i)+1.-fract(speed);
  vec2 w=p*z+drift+.29*vec2(sin(.47*id),cos(.28*id))*(1.-dive);
  float h=hash(vec2(id,seed)),sgn=mod(id,2.)*2.-1.;
  float a=atan(w.y,w.x)+sgn*(.093*b+.48*crack)+id*.242+dive*.18*z;
  float r=length(w);
  float teeth=12.+floor(h*11.);
  float slot=abs(fract(a/tau*teeth)-.5);
  float spoke=abs(fract(a/tau*6.)-.5);
  float rd=r-(1.04+.51*h+.1*sub+.1*sin(b*.34+id));
  rd+=.11*smoothstep(.28,.32,slot)+dive*.19*sin(6.*a+id*.73);
  float face=smoothstep(-.02,.01,rd)*(1.-smoothstep(.29,.32,rd));
  float lines=glint(rd,49.)+.52*glint(rd-.285,85.)+.16*glint(rd-.11,114.);
  float mark=glint(rd-.18,23.)*glint(sin(13.*teeth*a),2.1);
  float hole=glint(slot,19.)*glint(rd-.145,29.);
  float fog=exp(-z*.135);
  float glimmer=pow(.5+.5*cos(a*3.+b*.21),5.);
  vec3 hue=mix(gold,ice,smoothstep(.55,.96,h)+.08*dive);
  vec3 body=vec3(.017,.018,.043)+hue*(.035+.15*glimmer)*(.7+.3*sin(rd*155.));
  col=mix(col,body*max(.15,fog),face);
  col+=hue*fog*((.24+.68*glimmer+.23*kick)*lines+mark*.6+hole);
  col+=hue*fog*glint(rd,5.)*.081;
  col+=pearl*fog*glint(spoke,88.)*smoothstep(.01,.19,rd)*.34;
  if(dive>.01){
   for(int j=0;j<3;j++){
    w=abs(w)*1.57-vec2(.81,.61);
    w*=rot(.74+.071*id);
    col+=mix(dusk,ice,.45)*dive*fog*.22*glint(length(w)-.44,56.);
   }
  }
 }
 return col+halo(p,.033+.05*sub,1.)*.68;
}
float waves(vec2 p){
 float h=0.,a=.55;
 vec2 dir=vec2(.81,.58);
 for(int i=0;i<7;i++){
  float f=dot(p,dir)+b*(.55+.21*float(i));
  float y=exp(sin(f)-1.);
  h+=a*y;p+=dir*y*cos(f)*.24;
  p*=1.81;a*=.54;dir=rot(2.31)*dir;
 }
 return h;
}
vec3 sea(vec2 uv){
 float sunset=ramp(342.,370.);
 float height=.225-.187*sunset;
 float size=.196*(1.-sunset)+.008;
 uv.y+=.122-.09*sunset+.014*sin(.29*b);
 vec2 sky=uv-vec2(.062*sin(.064*b),height);
 float clouds=cloud(uv*vec2(3.,8.)+vec2(b*.054,3.));
 vec3 sun=halo(sky,size,1.);
 vec3 col=dusk*(.07+.41*clouds)*exp(-1.9*abs(uv.y));
 col+=sun+gold*.27*exp(-abs(uv.y)*9.)*(.4+clouds);
 col+=pearl*glint(uv.y,500.)*.3;
 if(uv.y<0.){
  float depth=1./(-uv.y+.0004);
  vec2 q=vec2(uv.x*depth,depth+b*.36)*2.4;
  float n=waves(q);
  vec2 slope=vec2(waves(q+vec2(.04,0.)),waves(q+vec2(0.,.04)))-n;
  float sx=sky.x+3.2*slope.x;
  float sy=-uv.y-height+5.2*slope.y;
  float m=glint(sx,5.)*(.12+pow(max(0.,n),3.));
  col=mix(vec3(.006,.011,.032),dusk*.32,n*n);
  col+=gold*m*(.11+glint(sy,4.)*.55)+pearl*glint(length(vec2(sx,sy))-size,73.)*m*2.;
  col+=ice*pow(n,7.)*.4*(1.+sub);
  col=mix(col,vec3(.42,.27,.19),exp(67.*uv.y)*.72);
 }
 return col;
}
void main(){
 vec2 p=(gl_FragCoord.xy-.5*resolution)/resolution.y;
 float r=length(p);
 vec3 color=vec3(.003,.005,.016);
 float clouds=cloud(p*3.+vec2(.021*b,seed));
 color+=mix(dusk,ice,clouds)*pow(clouds,3.)*.24;
 float a=atan(p.y,p.x);
 float breath=.5+.5*sin(b*.785398);
 float radius=.105+.038*breath+.018*sub;
 color+=halo(p,radius,breath)*(.43+.24*breath)*(1.-ramp(39.,52.));
 if(b>40.&&b<119.)color=mix(color,nave(p),ramp(40.,55.));
 if(b>103.&&b<224.)color=mix(color,gears(p),ramp(103.,117.));
 if(b>=224.&&b<311.){
  float petal=cos(7.*a+b*.29+sin(3.*a-b*.3));
  float d=r-.138-.039*petal-.029*sub;
  color+=mix(dusk,vec3(.61,.19,.93),.5)*(.24+clouds)*glint(d,5.);
  color+=gold*glint(r,14.)*(.57+kick)+pearl*glint(r,70.);
 }
 if(b>295.&&b<370.)color=mix(color,sea(p),ramp(295.,309.)*(1.-ramp(355.,370.)));
 if(b>=360.)color+=halo(p,.007+.117*ramp(366.,384.),.4)*.55;
 color+=pearl*glint(r-.05-.5*(b-224.),14.)*ramp(224.,224.1)*(1.-ramp(224.2,225.6));
 color+=gold*glint(r-.23-.24*(1.-kick),46.)*kick*.12;
 color*=1.-.57*smoothstep(.3,1.,r);
 color=1.-exp(-color*1.42);
 color=pow(max(color,vec3(0.)),vec3(.76));
 color+=(hash(gl_FragCoord.xy+fract(clockTime))-.5)*.026;
 pixel=vec4(color*visibility,1.);
}
