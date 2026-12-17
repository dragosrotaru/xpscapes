// The face, orbit paths and the point field share one camera and a depth buffer.
const preamble = `#version 300 es
precision highp float;
uniform vec4 view; // Resolution, optical centre in pixels
uniform vec4 clock; // Seconds, scale, kick, music level
uniform vec4 pose; // Turn, tilt, light, tint from picture.pal
uniform vec4 chapter; // Stone, flood, signal and bloom
uniform float dawn;
uniform vec2 field; // Tide, space
#define TIME clock.x
#define SIZE clock.y
#define KICK clock.z
#define LEVEL clock.w
#define PI 3.14159265359
#define TAU 6.28318530718
const vec3 pink = vec3(1.0,.032,.42);
const vec3 acid = vec3(.735,1.,.014);
const vec3 blue = vec3(.10,.18,1.);
float hash(vec2 p) {
 vec3 q = fract(vec3(p.xyx)*vec3(.1031,.103,.0973));
 q += dot(q, q.yzx + 33.33);
 return fract((q.x + q.y) * q.z);
}
float noise(vec2 p) {
 vec2 i=floor(p),f=fract(p);
 f=f*f*(3.-2.*f);
 return mix(mix(hash(i),hash(i+vec2(1,0)),f.x),
  mix(hash(i+vec2(0,1)),hash(i+vec2(1,1)),f.x),f.y);
}
mat2 spin(float theta) {
 float c=cos(theta),s=sin(theta);
 return mat2(c,s,-s,c);
}
vec4 project(vec3 p) {
 float w=1.-p.z*.44;
 vec2 pos=(p.xy*SIZE+view.zw*w)*2./view.xy-vec2(w);
 return vec4(pos,-p.z,w);
}
`

export const background = [
  preamble +
    `
void main(){
 vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);
 gl_Position=vec4(p*2.-1.,0.,1.);
}`,
  preamble +
    `
out vec4 outColor;
float line(float d,float thickness) {
 return 1.-smoothstep(0.,1.3,abs(d)*SIZE-thickness);
}
vec3 storm(vec2 p) {
 vec2 q=p*vec2(4.,10.)+vec2(TIME*.19,TIME*.06);
 float cloud=noise(q)*.55+noise(q*2.4)*.28+noise(q*5.1)*.17;
 float mist=exp(-abs(p.y-.04)*3.6);
 vec3 col=vec3(.007,.028,.068)+vec3(.0,.11,.19)*mist;
 col+=vec3(.07,.61,.77)*pow(max(.0,cloud+.32*mist-.25),2.)*exp(-abs(p.y-.16)*2.);
 // Cold light filters through a bank of clouds.
 float ray=noise(vec2((p.x-.31*p.y)*17.-TIME*.24,.2));
 col+=vec3(.21,.78,1.)*(ray*ray+.3)*.58*exp(-length(p-vec2(-.07,.45))*3.);
 col*=mix(.24,1.,smoothstep(-.19,-.09,p.y));
 return col;
}
vec3 surveillance(vec2 p) {
 vec2 q=abs(p);
 vec2 grid=abs(fract(p*10.+.5)-.5)*.1;
 float tick=line(min(grid.x,grid.y),.0);
 float crosshair=step(max(grid.x,grid.y),.007)*tick;
 float scope=max(q.x-.348,q.y-.393);
 vec3 col=vec3(.058,.005,.019)+vec3(.53,.018,.008)*exp(-abs(scope)*7.);
 col+=vec3(.98,.065,.014)*(.16*tick+.62*crosshair);
 col+=vec3(.99,.17,.05)*line(scope,.07)*.47;
 col+=vec3(1.,.69,.29)*line(scope-.014,1.1)*step(.31,q.x)*step(.349,q.y);
 // Registration marks, horizontal scan and the reader at the right edge.
 float edge=abs(q.x-.382);
 float tickSize=.005+.012*step(.78,fract(p.y*12.5+.1));
 col+=vec3(1.,.37,.11)*step(edge,tickSize)*line(abs(fract(p.y*62.5+.5)-.5)*.016,.12);
 float scan=p.y-.35*sin(TIME*.61);
 col+=vec3(1.,.12,.016)*(.85*line(scan,.28)+.22*exp(-abs(scan)*52.));
 float barcode=step(.52,hash(vec2(floor(p.x*245.),2.)));
 col+=vec3(.94,.37,.09)*barcode*step(q.x,.24)*step(abs(p.y+.439),.012);
 return col;
}
vec3 aurora(vec2 p) {
 vec2 q=p+vec2(.12*sin(p.y*6.+TIME*.3),.08*sin(p.x*7.-TIME*.32));
 float veil=noise(q*vec2(8.,3.)+TIME*.06);
 float arc=p.y-.33-.12*sin(5.*p.x+TIME*.21)-.18*veil;
 float plume=exp(-abs(arc)*7.)*(.24+.8*noise(vec2(q.x*31.,q.y-TIME*.21)));
 vec3 col=vec3(.006,.043,.049)+vec3(.012,.21,.16)*veil;
 col+=mix(vec3(.29,.99,.48),vec3(.22,.45,1.),veil)*.66*plume;
 col+=vec3(.93,.57,.13)*exp(-abs(length(q)-.38)*6.)*.28;
 return col;
}
void main(){
 vec2 at=gl_FragCoord.xy;
 vec2 p=(at-view.zw)/SIZE;

 vec3 col=vec3(0.);
 if(chapter.x>0.){
   float r=length(p);
   float theta=atan(p.y,p.x);
   float k=field.x;
   col=vec3(.038,.036,.057);
   // An emissive disc with a dark centre. Light bends near the inner rim.
   float radius=.375+.013*k+.006*KICK;
   float d=r-radius;
   float flux=exp(-abs(d)*12.);
   float swirl=theta-TIME*.075+.16/(.07+abs(d));
   float arc=pow(.5+.5*cos(swirl*2.),3.);
   col+=vec3(.085,.04,.13)*exp(-r*r*3.);
   col+=mix(blue,pink,.54+.46*cos(theta+2.5))*flux*(.29+.36*arc+.24*LEVEL);
   col+=pink*exp(-abs(d)*56.)*(.14+.38*arc);
   col+=mix(pink,vec3(1.,.61,.82),arc)*line(d,.22)*(.44+.47*arc);
   col+=vec3(.4,.32,.62)*line(r-.468,.01)*.32;
   float marks=abs(fract((theta+TIME*.014)*160./TAU)-.5);
   col+=vec3(.58,.44,.8)*(1.-smoothstep(.04,.12,marks))*step(abs(r-.461),.004);
   vec2 lattice=abs(mod(at-view.zw+44.,88.)-44.);
   float diamond=step(min(lattice.x,lattice.y),.7)*step(max(lattice.x,lattice.y),3.);
   col+=vec3(.22,.21,.24)*diamond;
   vec2 cell=floor(p*66.);
   vec2 dotAt=fract(p*66.)-.5;
   float star=hash(cell);
   col+=vec3(.8,.77,1.)*(1.-smoothstep(.0,.08,length(dotAt)))*step(.94,star)*(.5+.4*sin(TIME*1.2+star*395.));
   col*=chapter.x;
 }
 float mask=1.-.91*smoothstep(.34,.84,abs(p.x));
 if(chapter.y>0.){
   vec3 rain=storm(p);
   if(dawn>0.){
     vec2 d=p-vec2(.199,.163);
     float sun=length(d);
     float haze=noise(p*vec2(5.,23.)-vec2(.13*TIME,0.));
     float blaze=exp(-sun*4.8)*(.77+haze*.6);
     vec3 horizon=vec3(1.,.31,.089)*blaze+vec3(.57,.093,.23)*exp(-abs(d.y)*5.);
     vec3 disc=vec3(1.,.82,.46)*(1.-smoothstep(.17,.172,sun))*(.8+.2*smoothstep(.0,.3,fract(d.y*72.)));
     rain+=dawn*(horizon+disc+vec3(.8,.34,.11)*pow(max(0.,1.-sun),14.));
   }
   col+=chapter.y*mask*rain;
 }
 if(chapter.z>0.)col+=chapter.z*mask*surveillance(p);
 if(chapter.w>0.)col+=chapter.w*mask*aurora(p);
 col+=(hash(at)-.5)*.038;
 outColor=vec4(col,1.);
}`,
] as const

export const marble = [
  preamble +
    `
layout(location=0) in vec3 point;
layout(location=1) in vec3 normal;
layout(location=2) in vec3 color;
out vec3 n;
out vec3 world;
out vec3 surface;
out float occlusion;
vec3 rotate(vec3 p){
 p.xz=spin(-pose.x)*p.xz;
 p.yz=spin(pose.y)*p.yz;
 p.xy=spin(-.085)*p.xy;
 return p;
}
void main(){
 n=rotate(normal);
 surface=point;
 occlusion=color.r;
 vec3 p=rotate(point);
 p.y+=.018*sin(TIME*.74)+.006*KICK;
 // Submerge the jaw. The swell follows the same long musical phrase as the sky.
 p.yz=spin(-.17*chapter.y-.095*chapter.w)*p.yz;
 n.yz=spin(-.17*chapter.y-.095*chapter.w)*n.yz;
 p.y-=chapter.y*(.047+.037*field.x);
 p.y+=chapter.w*.021;
 if(chapter.z>0.){
   vec2 centre=color.gb;
   float row=floor(centre.y*46.);
   float seed=hash(vec2(row,23.));
   float turn=sin(1.35*TIME+seed*41.);
   float offset=step(.68,seed)*(.50+.50*turn);
   float dust=hash(centre*173.);
   float split=smoothstep(.15,.32,length(centre))*.19;
   float flake=smoothstep(.986-split,1.,dust);
   float gust=.6+.27*sin(.88*TIME+dust*49.)+.2*field.y;
   p.x+=chapter.z*((seed-.78)*.54*offset+flake*gust*(.37+.09*KICK));
   p.yz+=chapter.z*(vec2(.013,-.08)*offset+vec2(turn*.12,seed*.34)*flake);
 }
 world=p;
 gl_Position=project(p);
}`,
  preamble +
    `
in vec3 n;
in vec3 world;
in vec3 surface;
in float occlusion;
out vec4 outColor;

vec3 rainGlass(vec3 N,vec3 eye,float edge,float ao,float dif,vec2 uv) {
 vec2 waves=uv*vec2(18.,8.)+vec2(TIME*.39,TIME*.84);
 float flow=noise(waves)*.68+noise(waves*2.2)*.32;
 vec3 wet=normalize(N+vec3(.17,-.21,.09)*(flow-.5));
 vec3 ray=reflect(-eye,wet);
 float glint=pow(max(0.,dot(ray,normalize(vec3(-.35,.95,.52)))),9.);
 float reflection=smoothstep(-.06,.16,ray.y+.36*flow);
 float streak=pow(.5+.5*cos((ray.y+.18*flow)*32.+TIME),8.);
 vec3 col=mix(vec3(.005,.021,.06),vec3(.07,.52,.73),dif*ao);
 col+=vec3(.22,.8,1.)*(.23+.62*flow)*ao*(reflection*(.58+.34*streak)+edge);
 col+=vec3(.76,.96,1.)*(glint+.47*pow(edge,2.))*(.75+.5*pose.w);
 col+=vec3(.04,.23,.87)*smoothstep(.36,.84,ray.x)*ao;
 col+=vec3(.09,.92,1.)*exp(-abs(world.y+.14+.07*(flow-.5))*39.)*.65;
 return col;
}
vec3 ruby(vec3 N,float edge,float dif,float ao,float luster,float chips){
 float k=clamp(dif*ao+chips-.13,0.,1.);
 vec3 col=mix(vec3(.072,.003,.012),vec3(.93,.014,.028),smoothstep(.06,.51,k));
 col=mix(col,vec3(1.,.51,.061),smoothstep(.48,.95,k));
 col+=vec3(1.,.59,.22)*(luster+.7*edge)*ao;
 col+=vec3(1.,.026,.016)*smoothstep(.36,.98,N.x)*.67;
 vec2 grid=gl_FragCoord.xy;
 col*=.78+.22*step(.28,fract(grid.y*.333));
 col+=vec3(.95,.36,.07)*pow(.5+.5*cos(surface.y*199.-TIME*1.4),12.)*.28;
 float cut=abs(surface.y+.023+.016*surface.x);
 if(cut<.018 && surface.z>-.11){
   float bars=step(.43,hash(vec2(floor(surface.x*201.),19.)));
   col=vec3(.032,.008,.025)+vec3(1.,.56,.16)*bars*step(cut,.008)*.72;
 }
 col+=vec3(1.,.32,.072)*exp(-abs(cut-.018)*1050.);
 return col;
}
vec3 livingLight(vec3 N,float edge,float dif,float ao,float luster,vec2 uv){
 float cells=noise(uv*12.+vec2(.21*TIME,.08*TIME));
 float fold=surface.y*7.+surface.x*4.+1.34*cells+.7*N.x-.32*TIME;
 float vein=abs(sin(fold*3.));
 float pearly=pow(.5+.5*cos(fold*1.7),2.);
 vec3 col=mix(vec3(.008,.053,.071),vec3(.018,.56,.23),pow(dif,1.44)*ao);
 col+=vec3(.16,.88,.76)*.38*ao*(pearly+edge+max(0.,N.x));
 col+=vec3(.77,.98,.58)*ao*(.7*smoothstep(.59,1.,dif)+.66*luster);
 vec3 pollen=vec3(1.,.74,.21);
 col+=pollen*(.29+.71*ao)*(.94*edge+.93*pow(max(0.,N.x),3.));
 col=mix(col,pollen*1.27,exp(-vein*23.)*(.53+.56*cells)*(.31+pose.w));
 col+=vec3(.04,.12,.07)*(.4+field.y)*exp(-vein*4.);
 return col;
}
void main(){
 vec3 N=normalize(n);
 vec3 eye=normalize(vec3(0.,0.,2.27)-world);
 float edge=pow(1.-clamp(dot(eye,N),0.,1.),2.5);
 float l=pose.z;
 vec3 key=normalize(vec3(sin(l),.84,cos(l)));
 float dif=clamp(dot(N,key)*.82+.18,0.,1.);
 float ao=mix(.08,1.,smoothstep(.12,1.,occlusion));
 float luster=pow(max(0.,dot(normalize(key+eye),N)),36.);
 float rim=pow(max(0.,dot(N,normalize(vec3(1.,.1,-.4)))),2.);
 float under=pow(max(0.,dot(N,normalize(vec3(-.7,-.8,-.45)))),1.5);
 vec2 uv=surface.xy+surface.z*vec2(.71,-.2);
 float chips=0.;
 if(chapter.x+chapter.z>0.)chips=noise(uv*270.)*.13+noise(uv*150.)*.07+noise(uv*65.)*.045;
 float k=clamp(dif*ao+(chips-.12),0.,1.);
 vec3 stone=vec3(0.);
 if(chapter.x>0.){
   vec3 arctic=vec3(.90,.88,1.);
   stone=mix(vec3(.035,.019,.07),mix(arctic,pink,pose.w),smoothstep(.02,.86,k));
   stone+=vec3(1.,.73,.77)*(.46*smoothstep(.64,1.,k)+.43*luster)*ao;
   stone+=blue*(1.12*rim+.35*max(0.,-N.y))*ao;
   stone+=mix(blue,vec3(.69,.74,1.),edge)*edge*(.39+1.2*rim)*ao;
   stone+=vec3(1.,.16,.55)*under*.85;
   // Screen-printed dots and moving contour lines follow the actual stone.
   vec2 screen=spin(.56)*gl_FragCoord.xy/4.;
   float ink=smoothstep(.14,.36,length(fract(screen)-.5));
   stone*=.75+ink*.32;
   float sweep=surface.y-.4*sin(.63*TIME+.4);
   float band=exp(-abs(sweep)*12.);
   float stripe=1.-smoothstep(.015,.16,abs(fract(surface.y*105.)-.5));
   stone+=(.052+.13*band)*stripe*vec3(.95,.53,.84)*ao;
   stone+=(.26+.21*LEVEL)*exp(-abs(sweep)*340.)*pink;
   // A bright gap across the eyes follows the head as it turns.
   float cut=abs(surface.y+.029+.064*surface.x);
   if(cut<.009 && surface.z>-.08) {
     stone=vec3(.03,.014,.05)+pink*.13;
     stone+=acid*(.85+.3*KICK)*exp(-abs(cut-.005)*890.);
   }
   stone+=pink*exp(-cut*124.)*.65;
   stone*=chapter.x;
 }
 if(chapter.y>0.)stone+=chapter.y*rainGlass(N,eye,edge,ao,dif,uv);
 if(chapter.z>0.)stone+=chapter.z*ruby(N,edge,dif,ao,luster,chips);
 if(chapter.w>0.)stone+=chapter.w*livingLight(N,edge,dif,ao,luster,uv);
 stone+=(hash(gl_FragCoord.xy)-.5)*.066;
 outColor=vec4(stone,1.);
}`,
] as const

// Instanced luminous paths. Perspective and depth testing carry the far side behind the face.
export const orbit = [
  preamble +
    `
out vec3 tone;
out float widthAt;
out float direction;
void main(){
 float a=float(gl_VertexID/2)*TAU/460.;
 float side=float(gl_VertexID%2)*2.-1.;
 float id=float(gl_InstanceID);
 float radius=.492+id*.014;
 float thick=id==0.?1.5:.38;
 vec3 p=vec3(cos(a),0.,sin(a))*radius;
 p.yz=spin(.18+.077*sin(TIME*.43)+.019*id)*p.yz;
 p.xy=spin(.32+.09*sin(TIME*.35)+.012*id)*p.xy;
 p.y-=.086;
 p.y+=side*(thick+1.)/SIZE;
 widthAt=side;
 direction=cos(a-TIME*(.62+.04*id));
 tone=(id==0.?acid:vec3(.79,.76,.99)*.64)*(.59+.35*direction);
 gl_Position=project(p);
}`,
  preamble +
    `
in vec3 tone;
in float widthAt;
in float direction;
out vec4 outColor;
void main(){
 outColor=vec4(tone+pow(max(0.,direction),80.)*.63, chapter.x*(1.-smoothstep(.03,1.,abs(widthAt))));
}`,
] as const

export const particles = [
  preamble +
    `
out vec3 tone;
out float beacon;
void main(){
 float id=float(gl_VertexID);
 float a=hash(vec2(id,37.)),b=hash(vec2(367.,id)),c=hash(vec2(id+11.,234.));
 float t=TIME*(.03+.16*b);
 float u=(a+t*.25)*TAU;
 float r=.44+.51*pow(c,2.)*(.51+.64*field.y);
 vec3 p=vec3(cos(u)*r,.35*(b-.5)*c,sin(u)*r);
 p.yz=spin(.25+.1*sin(TIME*.4)+.18*b)*p.yz;
 p.xy=spin(.38-.23*c)*p.xy;
 p.y-=.08;
 tone=mix(acid,vec3(1.,.41,.77),step(.48,a))*(.16+.75*b)*(.48+.33*cos(id+t*6.)+.54*KICK);
 beacon=step(.998,b);
 gl_PointSize=clamp((1.+1.4*b)*SIZE/740.,1.,4.)+beacon*17.;
 if(chapter.y>0.){
   // Perspective rain. A long exposure draws each drop as an angled stroke.
   float fall=fract(a-TIME*(.34+.36*b));
   vec3 rain=vec3((c-.5)*1.75+(fall-.5)*.43,(fall-.5)*1.8,b-.62);
   p=mix(p,rain,chapter.y);
   tone=mix(tone,vec3(.3,.81,1.)*(.11+.5*pow(b,4.)),chapter.y);
   gl_PointSize=mix(gl_PointSize,clamp((.009+.03*b)*SIZE,4.,39.),chapter.y);
 }
 if(chapter.z>0.){
   float stream=fract(c+TIME*(.036+.082*b));
   p=mix(p,vec3((stream-.5)*1.67,(floor(a*56.)-28.)*.017,b-.55),chapter.z);
   tone=mix(tone,vec3(1.,.13+.55*c,.025)*(.09+.47*b)*step(.34,a+c*.65),chapter.z);
   gl_PointSize=mix(gl_PointSize,1.+12.*pow(b,6.),chapter.z);
 }
 if(chapter.w>0.){
   float radius=.29+.44*c+.065*sin(TIME*.74+u*3.);
   vec3 pollen=vec3(spin(u*.74+7.*c)*vec2(radius,0.),.81*(b-.38));
   pollen.y+=.047*sin(TIME*.68+id);
   p=mix(p,pollen,chapter.w);
   tone=mix(tone,mix(vec3(.18,1.,.81),vec3(1.,.79,.27),a)*(.38+.31*cos(id+TIME)),chapter.w);
   gl_PointSize=mix(gl_PointSize,1.+4.*pow(b,4.)+beacon*28.,chapter.w);
 }
 float fade=1.-smoothstep(.34,.64,abs(p.x));
 tone*=mix(1.,fade,1.-chapter.x);

 gl_Position=project(p);
}`,
  preamble +
    `
in vec3 tone;
in float beacon;
out vec4 outColor;
void main(){
 vec2 p=abs(gl_PointCoord-.5);
 float light=1.-smoothstep(.1,.5,length(p));
 if(beacon>.5)light=exp(-90.*min(p.x,p.y))*light+.9*exp(-22.*length(p));
 vec2 q=gl_PointCoord-.5;
 if(chapter.y>0.){
   float rain=exp(-34.*abs(q.x+.24*q.y))*(1.-smoothstep(.0,.48,abs(q.y)));
   light=mix(light,rain,chapter.y);
 }
 light=mix(light,step(abs(q.y),.074),chapter.z);
 outColor=vec4(tone*light,1.);
}`,
] as const

// A perspective grid moving away from the viewer. Draw the far strips first,
// so a wave can hide the submerged jaw while leaving the crests translucent.
export const ocean = [
  preamble +
    `
out vec3 water;
out float crest;
out vec3 slope;
float swell(float x,float z) {
 float t=TIME;
 float u=sin(x*9.+z*5.-t*1.44);
 float v=cos(z*16.-x*5.+t*1.25+u);
 float chop=sin(z*41.+x*25.-t*1.62+.9*v);
 float curl=cos(length(vec2(x*.9,z)) *31.-t*2.6+chop*.32);
 return .49*u+.32*v+.17*chop+.22*curl;
}
void main(){
 float depth=float(gl_InstanceID+gl_VertexID%2)/112.;
 float z=mix(-1.4,1.95,depth);
 float x=(float(gl_VertexID/2)/192.-.5)*2.8;
 float amplitude=.059*(.72+.55*field.y);
 crest=swell(x,z);
 float y=-.193+.032*field.x+.012*KICK+amplitude*crest;
 slope=vec3(crest-swell(x+.008,z),.008/amplitude,crest-swell(x,z+.008));
 water=vec3(x,y,z);
 gl_Position=project(water);
 // Keep the near swell inside the depth range as it fills the foreground.
 gl_Position.z=max(gl_Position.z,-.99*gl_Position.w);
}`,
  preamble +
    `
in vec3 water;
in float crest;
in vec3 slope;
out vec4 outColor;
void main(){
 vec2 uv=water.xz;
 float chop=noise(uv*vec2(24.,43.)-vec2(.63,.86)*TIME);
 float foam=noise(uv*83.+vec2(.21,-.64)*TIME);
 vec3 n=normalize(slope);
 n=normalize(n+vec3(chop-.5,0.,foam-.5)*.63);
 vec3 ray=reflect(normalize(water-vec3(0.,0.,2.27)),n);
 float horizon=smoothstep(-.18,.52,ray.y+.3*chop);
 float shine=pow(max(0.,dot(ray,normalize(vec3(-.22,.46,-.9)))),13.);
 float froth=smoothstep(.69,1.15,crest+.27*chop+.29*foam);
 vec3 ink=mix(vec3(.006,.035,.082),vec3(.022,.22,.31),horizon);
 ink+=vec3(.11,.73,1.)*horizon*(.18+.27*chop);
 ink+=vec3(.6,.95,1.)*(shine+.86*froth)*(.45+.65*foam);
 vec2 at=(gl_FragCoord.xy-view.zw)/SIZE;
 if(dawn>0.){
    float trail=exp(-abs(at.x-.21+.096*(chop-.5))*6.);
    ink=mix(ink,vec3(.032,.06,.13)+trail*vec3(1.,.37,.13)*(.16+.77*chop)+vec3(1.,.78,.49)*(.9*froth+shine),.86*dawn);
 }
 ink*=exp(-max(0.,-at.y-.18)*8.)*(1.-.9*smoothstep(.39,.83,abs(at.x)));
 float coverage=smoothstep(-1.4,-.87,water.z)*(1.-smoothstep(.76,1.25,abs(at.x)));
 outColor=vec4(ink,chapter.y*coverage*(.95+.05*froth));
}`,
] as const

// Two whorls of folded, veined petals open behind the face.
export const petals = [
  preamble +
    `
out vec2 leaf;
out float sheen;
void main(){
 float id=float(gl_InstanceID);
 float u=float(gl_VertexID/2)/60.;
 float side=float(gl_VertexID%2)*2.-1.;
 float row=floor(id/16.);
 float seed=hash(vec2(id,57.));
 float theta=id*TAU/16.+.181*row+TIME*(.029-.049*row);
 float bend=sin(theta*3.+TIME*.56+seed);
 float len=(.475+.116*seed-.079*row+.027*bend+.06*field.y)*(.58+.42*chapter.w);
 float guide=pow(max(0.,sin(PI*u)),.85);
 float width=guide*(.071+.047*seed)*(.58+.75*u);
 float sway=.095*bend*u*u;
 vec3 p=vec3(spin(theta)*vec2(.13+len*u,side*width+sway+.13*guide),-.51+.077*row+.098*guide);
 p.z+=.063*u*bend;
 leaf=vec2(side,u);
 sheen=.46+.42*seed+.12*bend;
 gl_Position=project(p);
}`,
  preamble +
    `
in vec2 leaf;
in float sheen;
out vec4 outColor;
void main(){
 float v=abs(leaf.x);
 float tip=leaf.y;
 float edge=pow(v,6.);
 float spine=exp(-v*39.);
 float veins=pow(.5+.5*cos(leaf.y*167.-18.*v-1.3*TIME),12.);
 float fibre=pow(.5+.5*cos(leaf.x*53.+3.*sin(leaf.y*12.)),5.);
 float f=clamp((.37+.23*leaf.x+.65*pow(tip,4.))*sheen,0.,1.);
 vec3 col=mix(vec3(.012,.074,.103),vec3(.062,.87,.52),f);
 col+=vec3(.14,.88,.64)*(.41*edge+.21*veins+.13*fibre)*sheen;
 col+=vec3(1.,.63,.16)*(spine*.94+edge*.58+pow(tip,5.)*.81)*sheen;
 float opacity=smoothstep(.12,.6,tip)*(.57+.39*edge);
 outColor=vec4(col,chapter.w*opacity);
}`,
] as const
