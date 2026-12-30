import { BARS } from "./voiceSound";
import { LIGHT_REACH } from "./threadShader";

/** Half the side of the canvas, in ball radii: the outer ring and a little air. */
export const SCENE_REACH = 2.36;
export const MOST_PARTS = 12;
/** Half the side of the glass pictures, in ball radii (see room.mjs of the design). */
export const GLASS_REACH = 1.1;

/** HOLD is like an eye: the more light is in the whole glass, the less of it is let through, so a loud moment moves the threads and doesn't bleach them. */
export const COVER_VERTEX = `#version 300 es
precision highp float;precision highp int;uniform sampler2D LIGHT;uniform float LIT;flat out float HOLD;
void main(){vec3 c=vec3(0);for(int i=0;i<4;i++)c+=textureLod(LIGHT,vec2(i%2==0?.4:.6,i<2?.4:.6),5.).rgb;HOLD=1./(1.+(c.r+c.g+c.b)*.1*LIT);
 vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);gl_Position=vec4(p*2.-1.,0,1);}`;

/** The two rings and the glass around the light. Lengths are in ball radii. */
export const SCENE_FRAGMENT = `#version 300 es
precision highp float;precision highp int;flat in float HOLD;out vec4 O;
uniform sampler2D LIGHT,BARS,CALM,LOUDER;uniform vec2 R;uniform float WRITTEN,KEEP,LIT,LOUD;uniform int PARTS;uniform vec4 PART[${MOST_PARTS}];
const float TAU=6.2831853,RING=1.4254,UNIT=1.7817,N=${BARS}.;
float px;
float line(float d,float h){return clamp((h-d)/px+.5,0.,1.);}
float bar(float i){return texelFetch(BARS,ivec2(int(mod(i,N)),0),0).r;}
vec4 over(vec4 a,vec4 b){return a+b*(1.-a.a);}
float written(float i){return smoothstep(0.,2.5,WRITTEN*N-i)*KEEP;}
vec4 inner(vec2 p){float r=length(p),off=abs(r-RING);if(off>.62)return vec4(0);float a=atan(p.x,p.y)/TAU;a=a<0.?a+1.:a;float c=floor(a*N),f=abs(fract(a*N)-.5)*TAU/N*r;
 float on=written(c),h=(.012+.115*bar(c)*on)*UNIT;
 float al=line(f,.0038*UNIT)*line(off,h)*mix(.55,1.,on);vec3 ink=mix(vec3(.72,.70,1.),vec3(1.,.985,1.),on);
 // The glow comes from many bars at once, across 12 o'clock too, so it has no edge anywhere.
 float all=0.,tall=0.;for(int i=-9;i<=9;i++){float k=mod(c+float(i),N),d=(float(i)+.5-fract(a*N))/4.;float g=exp(-d*d)*written(k);all+=g;tall+=g*bar(k);}
 all/=7.09;tall/=7.09;float reach=.03+tall*.17,air=off*off/(reach*reach);float far=smoothstep(.62,.2,off)*smoothstep(1.,1.14,r);
 return vec4(ink*al+vec3(.62,.60,.95)*(.05*all+.24*tall)*exp(-air*.8)*far*(1.-al),al);}
vec4 outer(vec2 p){float r=length(p);if(r<1.9)return vec4(0);float a=atan(p.x,p.y)/TAU;float parts=float(max(PARTS,5)),each=1./parts;a=fract(a+each*.5);
 int which=int(a*parts);float turn=fract(a*parts)*(parts>0.?72./64.:1.)-.0625;float minute=turn*60.;float k=floor(minute+.5);
 float off=abs(minute-k)/60./(72./64.)*each*TAU*r;bool here=k>=0.&&k<=60.;bool big=mod(k,5.)<.5;vec4 part=which<PARTS?PART[which]:vec4(0);
 float lit=(which<PARTS&&k<=part.a)?.95:.52;float s=2.255/2048.;vec4 c=vec4(0);
 if(here){float al=line(off,(big?4.:2.4)*s)*line(abs(r-(big?1964.:1941.)*s),(big?43.:20.)*s)*lit;c=vec4(vec3(al),al);}
 float al=line(abs(r-1955.8*s),max(2.*s,px*.5))*.25;c=over(c,vec4(vec3(al),al));
 if(which<PARTS){float from=max(0.,-turn),to=max(0.,turn-min(part.a,60.)/60.);float d=length(vec2(abs(r-1867.8*s),(from+to)*each*TAU*r/(72./64.)));float on=line(d,11.*s)*step(.01,part.a);c=over(vec4(part.rgb*on,on),c);}
 return c*mix(.85,1.,LIT);}
vec3 neutral(vec3 c){float x=min(c.r,min(c.g,c.b));c-=x<.08?x-6.25*x*x:.04;float p=max(c.r,max(c.g,c.b));if(p<.76)return c;float np=1.-.0576/(p-.52);c*=np/p;return mix(c,vec3(np),1.-1./(.15*(p-np)+1.));}
vec3 screen(vec3 c){c=neutral(c);return mix(c*12.92,1.055*pow(max(c,0.),vec3(1./2.4))-.055,step(.0031308,c));}
// The glass mirrors the ring that is written around it.
vec3 mirrored(vec3 n){vec3 d=vec3(2.*n.z*n.xy,2.*n.z*n.z-1.);if(d.z>-.02)return vec3(0);vec2 hit=n.xy-d.xy*n.z/d.z;return length(hit)<1.75?inner(hit).rgb*.8:vec3(0);}
vec3 level(vec2 u,float l){vec2 o=.55*exp2(l)/vec2(textureSize(LIGHT,0));return .25*(textureLod(LIGHT,u+o,l).rgb+textureLod(LIGHT,u-o,l).rgb+textureLod(LIGHT,u+vec2(o.x,-o.y),l).rgb+textureLod(LIGHT,u+vec2(-o.x,o.y),l).rgb);}
vec3 glowing(vec2 u){vec3 c=vec3(0);for(int l=2;l<7;l++)c+=level(u,float(l));return c;}
// While it speaks the strongest colour is bent below full and the others follow it, so a bright thread keeps its colour.
vec3 kept(vec3 c){c*=HOLD;float p=max(c.r,max(c.g,c.b)),l=dot(c,vec3(.3333));c=max(vec3(0),mix(vec3(l),c,1.+.5*LIT));return c*(p/(1.+p*1.1*LIT))/max(max(c.r,max(c.g,c.b)),1e-4);}
// The empty glass with the room bent in it is a ready picture; the light is added as a second exposure.
vec4 ball(vec2 p){float r=length(p);if(r>${LIGHT_REACH.toFixed(2)})return vec4(0);vec2 u=p/${(LIGHT_REACH * 2).toFixed(2)}+.5;vec3 glow=glowing(u);
 float in_=clamp((1.-r)/px+.5,0.,1.),fade=smoothstep(${LIGHT_REACH.toFixed(2)},1.,r);vec3 air=screen(glow*(.030*fade*fade));
 if(in_<=0.)return vec4(air,max(air.r,max(air.g,air.b)));
 float s=min(r,.9995),z=sqrt(1.-s*s);vec3 n=vec3(p/max(r,1e-4)*s,z);float f=.036+.964*pow(1.-z,5.);
 vec3 body=kept(texture(LIGHT,u).rgb*(1.-f)+glow*(.105-.035*LIT))+vec3(.56,.54,.76)*(.022+.02*LIT)*(.75+.25*exp(-r*r*3.));
 vec3 edge=vec3(.55,.57,.86)*(pow(s,40.)*(.10+.14*LIT+.06*LOUD))+kept(glow*(.23*pow(s,7.)));
 vec3 lightNow=screen((body+edge+mirrored(n)*(f*2.4+.012))*1.5);
 vec2 g=p*.5/${GLASS_REACH.toFixed(2)}+.5;vec3 glass=mix(texture(CALM,g).rgb,texture(LOUDER,g).rgb,LIT);
 vec3 o=1.-(1.-glass)*(1.-lightNow);return vec4(mix(air,o,in_),max(in_,max(air.r,max(air.g,air.b))));}
void main(){vec2 p=(gl_FragCoord.xy/R*2.-1.)*${SCENE_REACH};px=${(SCENE_REACH * 2).toFixed(2)}/R.x;vec4 b=ball(p);vec4 rings=over(inner(p),outer(p));if(length(p)<1.01)rings=vec4(0);
 vec4 c=over(rings,b);float n=fract(sin(dot(gl_FragCoord.xy,vec2(12.9898,78.233)))*43758.5453);
 // No colour may be stronger than its cover: over the light strip the sum would pass full brightness and its red would start again at zero.
 vec3 sum=clamp(c.rgb,0.,1.);float cover=max(clamp(c.a,0.,1.),max(sum.r,max(sum.g,sum.b)));O=vec4(clamp(sum+(n-.5)/255.,0.,cover),cover);}`;
