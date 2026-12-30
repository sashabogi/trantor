import { ROW } from "./voiceSound";

export const THREADS = 5;
const STRANDS = 3;
const PIECES = 112;
/** Each thread is seen twice through the glass: directly, and folded back near the edge. */
export const THREAD_INSTANCES = THREADS * STRANDS * PIECES * 2;
/** Half the side of the light picture, in ball radii: the glow reaches past the glass. */
export const LIGHT_REACH = 1.5;

/** Every piece of a thread becomes one small rectangle that carries the exact light of that piece, so pieces join without seams and nothing is grainy. */
export const THREAD_VERTEX = `#version 300 es
precision highp float;precision highp int;
uniform float T,PX,WIDE;uniform float V[${ROW}];uniform vec4 C[${THREADS}];
out vec2 at;flat out float len;flat out vec3 col;flat out float wid;
const float TAU=6.2831853,REACH=.17;
float bend(int k,float a){float fk=float(k),way=(k%2==1)?1.:-1.;float s=.05*sin(2.*a+fk*1.7+T*.6)+.03*sin(3.*a-fk+T*.45);float loud=sqrt(V[0]);
 for(int j=0;j<${ROW - 1};j++){float f=float(j);s+=V[1+j]*loud*(.27/(1.+f*.13))*sin((f+2.)*a+fk*2.4+f*1.9+T*(1.2+f*.22)*way);}return s;}
vec3 place(int k,int strand,float u){float fk=float(k),a=u*TAU,h=bend(k,a),b=bend(k,a+2.1);
 float f=a*2.+fk*1.3+float(strand)*2.094+T*.25;float r=.60+.045*float(k%3)+h*.42+.034*sin(f)*(1.+h*3.);vec3 q=vec3(r*cos(a),r*sin(a),b*.34+.034*cos(f*1.5));
 float x=1.15+fk*1.257,y=.55+.42*fk+T*(.10+.02*fk);float ca=cos(x),sa=sin(x),cb=cos(y),sb=sin(y);
 q=q*(mat3(cb,0,-sb,0,1,0,sb,0,cb)*mat3(1,0,0,0,ca,-sa,0,sa,ca));return q*min(1.,.965/max(length(q),1e-4));}
// Where a ray that meets the glass at s is, off the axis, once it is as deep as z. Glass bends by 1.46.
float ray(float s,float z){float c=sqrt(max(0.,1.-s*s)),i=s/1.46,o=sqrt(1.-i*i);return s-(c-z)*(s*o-c*i)/(c*o+s*i);}
vec3 seen(vec3 p,bool fold){float far=length(p.xy),lo=0.,hi=1.;
 for(int i=0;i<18;i++){float a=mix(lo,hi,.382),b=mix(lo,hi,.618);if(ray(a,p.z)<ray(b,p.z))lo=a;else hi=b;}
 float top=.5*(lo+hi),most=ray(top,p.z),shown=smoothstep(-.004,.05,most-far);
 if(fold){float edge=ray(1.,p.z);shown*=smoothstep(-.02,.06,far-edge)*step(.004,most-edge);lo=1.;hi=top;}else{lo=0.;hi=top;}
 for(int i=0;i<13;i++){float m=.5*(lo+hi);if(ray(m,p.z)<far)lo=m;else hi=m;}
 return vec3(p.xy/max(far,1e-4)*.5*(lo+hi),shown);}
void main(){int half_=${THREADS * STRANDS * PIECES};int id=gl_InstanceID%half_;bool fold=gl_InstanceID>=half_;
 int k=id/${STRANDS * PIECES},rest=id%${STRANDS * PIECES},strand=rest/${PIECES},piece=rest%${PIECES};
 vec3 p=place(k,strand,float(piece)/${PIECES}.),q=place(k,strand,float(piece+1)/${PIECES}.);vec3 a=seen(p,fold),b=seen(q,fold);
 vec2 d=b.xy-a.xy;float flat_=length(d);len=max(flat_,.0015);vec2 dir=flat_>1e-5?d/flat_:vec2(1,0);
 float depth=clamp(length(q-p)/len,.6,3.);wid=max(WIDE,PX*.7);
 float light=min(a.z,b.z)*depth*(strand==0?1.5:.7)*(fold?.75:1.);col=C[k].rgb*C[k].a*light;
 vec2 corner=vec2(gl_VertexID&1,gl_VertexID>>1);at=vec2(mix(-REACH,len+REACH,corner.x),mix(-REACH,REACH,corner.y));
 vec2 o=a.xy+dir*at.x+vec2(-dir.y,dir.x)*at.y;gl_Position=light<.002?vec4(2,2,2,1):vec4(o/${LIGHT_REACH.toFixed(2)},0,1);}`;

export const THREAD_FRAGMENT = `#version 300 es
precision highp float;
in vec2 at;flat in float len;flat in vec3 col;flat in float wid;out vec4 O;
void main(){float s=sqrt(at.y*at.y+wid*wid),light=wid*(atan((len-at.x)/s)+atan(at.x/s))/s*.3183;
 float out_=max(0.,max(-at.x,at.x-len)),far=clamp(1.-(at.y*at.y+out_*out_)*34.6,0.,1.);O=vec4(col*light*far*far,1);}`;
