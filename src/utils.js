import * as THREE from '../vendor/three.module.min.js';

/** 确定性随机 */
export function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 合并多个 BufferGeometry（非索引化后拼接 position/normal/uv） */
export function mergeGeos(geos) {
  let total = 0;
  const parts = geos.map((g) => {
    const gg = g.index ? g.toNonIndexed() : g;
    const count = gg.attributes.position.count;
    total += count;
    return gg;
  });
  const pos = new Float32Array(total * 3);
  const nrm = new Float32Array(total * 3);
  const uv = new Float32Array(total * 2);
  let o3 = 0, o2 = 0;
  for (const g of parts) {
    const p = g.attributes.position.array;
    const n = g.attributes.normal ? g.attributes.normal.array : null;
    const u = g.attributes.uv ? g.attributes.uv.array : null;
    const c = g.attributes.position.count;
    pos.set(p, o3);
    if (n) nrm.set(n, o3);
    if (u) uv.set(u, o2);
    o3 += c * 3; o2 += c * 2;
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  out.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  out.computeBoundingSphere();
  return out;
}

/** 批量实例化构建器 */
export class Batch {
  constructor(geo, mat, opts = {}) {
    this.geo = geo; this.mat = mat;
    this.items = [];
    this.castShadow = opts.castShadow !== false;
    this.receiveShadow = opts.receiveShadow !== false;
    this.colored = !!opts.color;
  }
  add(m, color) { this.items.push({ m: m.clone(), c: color }); }
  addXYZ(x, y, z, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1, color) {
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz));
    m.compose(new THREE.Vector3(x, y, z), q, new THREE.Vector3(sx, sy, sz));
    this.items.push({ m, c: color });
    return this;
  }
  build(name = 'batch') {
    if (!this.items.length) return null;
    const im = new THREE.InstancedMesh(this.geo, this.mat, this.items.length);
    im.name = name;
    im.castShadow = this.castShadow;
    im.receiveShadow = this.receiveShadow;
    const hasColor = this.items.some((it) => it.c !== undefined && it.c !== null);
    const tmp = new THREE.Color();
    for (let i = 0; i < this.items.length; i++) {
      im.setMatrixAt(i, this.items[i].m);
      if (hasColor) {
        const c = this.items[i].c;
        if (c && c.isColor) tmp.copy(c);
        else if (typeof c === 'number') tmp.setHex(c);
        else tmp.setRGB(1, 1, 1);
        im.setColorAt(i, tmp);
      }
    }
    im.instanceMatrix.needsUpdate = true;
    if (im.instanceColor) im.instanceColor.needsUpdate = true;
    im.frustumCulled = false;
    return im;
  }
}

/** 带倾角的盒子矩阵 */
export function boxMatrix(x, y, z, sx, sy, sz, ry = 0, rx = 0, rz = 0) {
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz, 'YXZ'));
  m.compose(new THREE.Vector3(x, y, z), q, new THREE.Vector3(sx, sy, sz));
  return m;
}

/** 简单的悬浮尘埃/雨/雪粒子 */
export class Particles {
  constructor(scene, count, opts = {}) {
    this.count = count;
    const g = new THREE.BufferGeometry();
    const pos = new Float32Array(count * 3);
    const seed = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      pos[i * 3] = (Math.random() - 0.5) * 60;
      pos[i * 3 + 1] = Math.random() * 24;
      pos[i * 3 + 2] = (Math.random() - 0.5) * 60;
      seed[i] = Math.random();
    }
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
    this.mat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uAmount: { value: 0 },
        uCam: { value: new THREE.Vector3() },
        uWind: { value: 1 },
        uSize: { value: opts.size ?? 1.0 },
        uColor: { value: new THREE.Color(opts.color ?? 0xffffff) },
        uStreak: { value: opts.streak ?? 0.0 },
      },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      vertexShader: /* glsl */`
        attribute float aSeed;
        uniform float uTime, uAmount, uSize, uStreak, uWind;
        uniform vec3 uCam;
        varying float vA;
        void main(){
          vA = aSeed;
          vec3 p = position;
          float fall = uTime * (uStreak > 0.5 ? 14.0 : 0.5) * (0.6 + aSeed*0.8);
          p.y = mod(p.y - fall, 24.0);
          p.x += sin(uTime*0.5 + aSeed*30.0) * 0.6 + uTime*uWind*0.5*(uStreak>0.5?1.0:0.15);
          p.z += cos(uTime*0.4 + aSeed*20.0) * 0.6;
          p += uCam;
          p.xz = mod(p.xz - uCam.xz + 30.0, 60.0) - 30.0 + uCam.xz;
          vec4 mv = modelViewMatrix * vec4(p, 1.0);
          gl_Position = projectionMatrix * mv;
          float s = uSize * (uStreak > 0.5 ? 0.5 : 1.0) * (0.4 + aSeed);
          gl_PointSize = s * 200.0 / max(-mv.z, 1.0);
          gl_PointSize = clamp(gl_PointSize, 0.6, 12.0);
        }`,
      fragmentShader: /* glsl */`
        uniform float uAmount; uniform vec3 uColor;
        varying float vA;
        void main(){
          vec2 d = gl_PointCoord - 0.5;
          float a = smoothstep(0.5, 0.05, length(d));
          gl_FragColor = vec4(uColor, a * uAmount * (0.35 + vA*0.5));
        }`,
    });
    this.points = new THREE.Points(g, this.mat);
    this.points.frustumCulled = false;
    this.points.renderOrder = 900;
    scene.add(this.points);
  }
  update(dt, cam, amount, wind) {
    this.mat.uniforms.uTime.value += dt;
    this.mat.uniforms.uAmount.value += (amount - this.mat.uniforms.uAmount.value) * Math.min(1, dt * 2);
    this.mat.uniforms.uCam.value.copy(cam);
    this.mat.uniforms.uWind.value = wind;
    this.points.visible = this.mat.uniforms.uAmount.value > 0.01;
  }
}

/** 从数组随机取 */
export function pick(rng, arr) { return arr[Math.floor(rng() * arr.length) % arr.length]; }
export const lerp = (a, b, t) => a + (b - a) * t;
export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const smoothstep = (e0, e1, x) => { const t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); };
