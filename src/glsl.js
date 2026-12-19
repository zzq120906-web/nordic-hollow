/* 共享 GLSL 噪声与工具 */
export const NOISE_GLSL = /* glsl */`
#ifndef NOISE_LIB
#define NOISE_LIB
float tn_hash(vec2 p){ p = fract(p*vec2(127.1,311.7)); p += dot(p,p+34.5); return fract(p.x*p.y); }
float tn_noise(vec2 p){
  vec2 i = floor(p), f = fract(p);
  vec2 u = f*f*(3.0-2.0*f);
  float a = tn_hash(i), b = tn_hash(i+vec2(1.0,0.0)), c = tn_hash(i+vec2(0.0,1.0)), d = tn_hash(i+vec2(1.0,1.0));
  return mix(mix(a,b,u.x), mix(c,d,u.x), u.y);
}
float tn_fbm(vec2 p){
  float s=0.0, a=0.5;
  mat2 m = mat2(1.6,1.2,-1.2,1.6);
  for(int i=0;i<5;i++){ s += a*tn_noise(p); p = m*p; a *= 0.5; }
  return s;
}
float tn_fbm3(vec2 p){
  float s=0.0, a=0.5;
  mat2 m = mat2(1.6,1.2,-1.2,1.6);
  for(int i=0;i<3;i++){ s += a*tn_noise(p); p = m*p; a *= 0.5; }
  return s;
}
vec3 tn_hash3(vec3 p){ p = fract(p*vec3(127.1,311.7,74.7)); p += dot(p,p.yzx+19.19); return fract((p.xxy+p.yzz)*p.zyx); }
#endif
`;
