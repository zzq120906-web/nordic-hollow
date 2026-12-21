import * as THREE from '../vendor/three.module.min.js';
import { SKY_GLSL } from './sky.js';
import { NOISE_GLSL } from './glsl.js';
import { terrainHeight, terrainNormal, WATER_LEVEL, WORLD_SIZE, surfaceWeights, distToPolyline } from './terrain.js';

/* =====================================================================
   体素 SDF 场景代理 + 光线追踪水体
   - 场景几何在构建世界时同步注册为解析 SDF 图元
   - 烘焙为 3D 纹理（距离 + 反照率）
   - 水面着色器逐像素执行真实光线追踪：反射光线 + 折射光线
   ===================================================================== */

const _f32 = new Float32Array(1);
const _i32 = new Int32Array(_f32.buffer);
function toHalf(val) {
  _f32[0] = val;
  const x = _i32[0];
  let bits = (x >> 16) & 0x8000;
  let m = (x >> 12) & 0x07ff;
  const e = (x >> 23) & 0xff;
  if (e < 103) return bits;
  if (e > 142) { bits |= 0x7c00; bits |= (e === 255 ? 0 : 1) && (x & 0x007fffff); return bits; }
  if (e < 113) { m |= 0x0800; bits |= (m >> (114 - e)) + ((m >> (113 - e)) & 1); return bits; }
  bits |= ((e - 112) << 10) | (m >> 1);
  bits += m & 1;
  return bits;
}

export class SDFScene {
  constructor(quality) {
    this.q = quality;
    this.prims = [];
    this.min = new THREE.Vector3(-134, -10, -134);
    this.max = new THREE.Vector3(134, 48, 134);
    this.nx = quality.sdfRes;
    this.ny = Math.round(quality.sdfRes * 0.2);
    this.nz = quality.sdfRes;
    this.baked = false;
  }

  /** 盒体（可带 yaw 旋转） */
  addBox(cx, cy, cz, hx, hy, hz, yaw = 0, color = 0x888888) {
    this.prims.push({ t: 0, c: cx, cy, cz, hx, hy, hz, yaw, col: new THREE.Color(color) });
  }
  addCyl(x1, z1, x2, z2, y1, y2, r1, r2, color = 0x777777) {
    this.prims.push({ t: 1, x1, z1, x2, z2, y1, y2, r1, r2, col: new THREE.Color(color) });
  }
  addSphere(cx, cy, cz, r, color) {
    this.prims.push({ t: 2, c: cx, cy, cz, r, col: new THREE.Color(color) });
  }

  /** 烘焙 */
  bake(onProgress) {
    const nx = this.nx, ny = this.ny, nz = this.nz;
    const min = this.min, max = this.max;
    const sx = (max.x - min.x) / nx, sy = (max.y - min.y) / ny, sz = (max.z - min.z) / nz;
    const dist = new Float32Array(nx * ny * nz).fill(4.0);

    // ---- 地形 ----
    const grad = new Float32Array(nx * nz);
    const hcol = new Float32Array(nx * nz);
    const colIdx = new Float32Array(nx * nz);
    const n3 = new THREE.Vector3();
    for (let k = 0; k < nz; k++) {
      for (let i = 0; i < nx; i++) {
        const x = min.x + (i + 0.5) * sx;
        const z = min.z + (k + 0.5) * sz;
        const h = terrainHeight(x, z);
        terrainNormal(x, z, n3);
        const g = Math.sqrt(Math.max(0, 1 - n3.y * n3.y)) / Math.max(n3.y, 0.15);
        hcol[k * nx + i] = h;
        grad[k * nx + i] = 1 / Math.sqrt(1 + g * g);
      }
    }
    for (let k = 0; k < nz; k++) {
      for (let i = 0; i < nx; i++) {
        const ci = k * nx + i;
        const h = hcol[ci], gk = grad[ci];
        for (let j = 0; j < ny; j++) {
          const y = min.y + (j + 0.5) * sy;
          let d = (y - h) * gk;
          if (d < -3.5) d = -3.5;
          dist[ci * ny + j] = d;
        }
      }
    }
    if (onProgress) onProgress(0.25);

    // ---- 图元 ----
    const ca = Math.cos, sa = Math.sin;
    for (let pi = 0; pi < this.prims.length; pi++) {
      const p = this.prims[pi];
      if (p.t === 0) {
        // OBB
        const cy = Math.cos(p.yaw), sy2 = Math.sin(p.yaw);
        const rad = Math.hypot(p.hx, p.hz) + 1.2;
        const i0 = Math.max(0, Math.floor((p.c - rad - min.x) / sx)), i1 = Math.min(nx - 1, Math.ceil((p.c + rad - min.x) / sx));
        const k0 = Math.max(0, Math.floor((p.cz - rad - min.z) / sz)), k1 = Math.min(nz - 1, Math.ceil((p.cz + rad - min.z) / sz));
        const j0 = Math.max(0, Math.floor((p.cy - p.hy - 1.2 - min.y) / sy)), j1 = Math.min(ny - 1, Math.ceil((p.cy + p.hy + 1.2 - min.y) / sy));
        for (let k = k0; k <= k1; k++) {
          const z = min.z + (k + 0.5) * sz;
          for (let i = i0; i <= i1; i++) {
            const x = min.x + (i + 0.5) * sx;
            const dx = x - p.c, dz = z - p.cz;
            const lx = dx * cy - dz * sy2;
            const lz = dx * sy2 + dz * cy;
            const qx = Math.abs(lx) - p.hx, qz = Math.abs(lz) - p.hz;
            if (qx > 1.4 || qz > 1.4) continue;
            const base = (k * nx + i) * ny;
            for (let j = j0; j <= j1; j++) {
              const y = min.y + (j + 0.5) * sy;
              const qy = Math.abs(y - p.cy) - p.hy;
              const ax = Math.max(qx, 0), ay = Math.max(qy, 0), az = Math.max(qz, 0);
              const outside = Math.sqrt(ax * ax + ay * ay + az * az);
              const inside = Math.min(Math.max(qx, Math.max(qy, qz)), 0);
              const d = outside + inside;
              if (d < dist[base + j]) dist[base + j] = d;
            }
          }
        }
      } else if (p.t === 2) {
        const i0 = Math.max(0, Math.floor((p.c - p.r - 1.2 - min.x) / sx)), i1 = Math.min(nx - 1, Math.ceil((p.c + p.r + 1.2 - min.x) / sx));
        const k0 = Math.max(0, Math.floor((p.cz - p.r - 1.2 - min.z) / sz)), k1 = Math.min(nz - 1, Math.ceil((p.cz + p.r + 1.2 - min.z) / sz));
        const j0 = Math.max(0, Math.floor((p.cy - p.r - 1.2 - min.y) / sy)), j1 = Math.min(ny - 1, Math.ceil((p.cy + p.r + 1.2 - min.y) / sy));
        for (let k = k0; k <= k1; k++) {
          const z = min.z + (k + 0.5) * sz;
          for (let i = i0; i <= i1; i++) {
            const x = min.x + (i + 0.5) * sx;
            const base = (k * nx + i) * ny;
            const dx = x - p.c, dz = z - p.cz;
            for (let j = j0; j <= j1; j++) {
              const y = min.y + (j + 0.5) * sy;
              const d = Math.sqrt(dx * dx + (y - p.cy) * (y - p.cy) + dz * dz) - p.r;
              if (d < dist[base + j]) dist[base + j] = d;
            }
          }
        }
      }
    }
    if (onProgress) onProgress(0.55);

    // ---- 编码距离 ----
    const RANGE = 14.0;
    const half = new Uint16Array(nx * ny * nz);
    for (let i = 0; i < half.length; i++) {
      let d = dist[i];
      if (d > RANGE) d = RANGE; else if (d < -RANGE) d = -RANGE;
      half[i] = toHalf(d / RANGE * 0.5 + 0.5);
    }
    const tex = new THREE.Data3DTexture(half, nx, ny, nz);
    tex.format = THREE.RedFormat;
    tex.type = THREE.HalfFloatType;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.wrapS = tex.wrapT = tex.wrapR = THREE.ClampToEdgeWrapping;
    tex.unpackAlignment = 1;
    tex.needsUpdate = true;
    if (onProgress) onProgress(0.8);

    // ---- 反照率 ----
    const ax = Math.round(nx * 0.5), ay = Math.round(ny * 0.5), az = Math.round(nz * 0.5);
    const acol = new Uint8Array(ax * ay * az * 4);
    const grassC = [0.115, 0.16, 0.075], mudC = [0.115, 0.098, 0.075], rockC = [0.26, 0.26, 0.25], snowC = [0.30, 0.32, 0.36];
    const distToPrim = new Uint8Array(ax * ay * az); // 0=terrain
    for (let k = 0; k < az; k++) {
      for (let i = 0; i < ax; i++) {
        const x = min.x + (i + 0.5) * (max.x - min.x) / ax;
        const z = min.z + (k + 0.5) * (max.z - min.z) / az;
        const h = terrainHeight(x, z);
        const w = surfaceWeights(x, z);
        const base = (k * ax + i) * ay;
        for (let j = 0; j < ay; j++) {
          const y = min.y + (j + 0.5) * (max.y - min.y) / ay;
          const o = (base + j) * 4;
          let c;
          if (y < h) {
            c = [
              grassC[0] * w.grass + mudC[0] * w.mud + rockC[0] * w.rock + snowC[0] * w.snow,
              grassC[1] * w.grass + mudC[1] * w.mud + rockC[1] * w.rock + snowC[1] * w.snow,
              grassC[2] * w.grass + mudC[2] * w.mud + rockC[2] * w.rock + snowC[2] * w.snow,
            ];
          } else {
            c = [0.12, 0.13, 0.10];
            if (y < h + 3) c = [0.09, 0.10, 0.08];
          }
          acol[o] = c[0] * 255; acol[o + 1] = c[1] * 255; acol[o + 2] = c[2] * 255; acol[o + 3] = 255;
        }
      }
    }
    // 图元反照率覆盖（按距离由近及远，近似覆盖）
    for (const p of this.prims) {
      const col = p.col;
      const rad = p.t === 0 ? Math.hypot(p.hx, p.hz) + 1 : (p.t === 2 ? p.r + 1 : Math.hypot(p.x2 - p.x1, p.z2 - p.z1) * 0.5 + Math.max(p.r1, p.r2) + 1);
      const cx = p.t === 0 || p.t === 2 ? p.c : (p.x1 + p.x2) * 0.5;
      const cz = p.t === 0 || p.t === 2 ? p.cz : (p.z1 + p.z2) * 0.5;
      const cy = p.t === 0 || p.t === 2 ? p.cy : (p.y1 + p.y2) * 0.5;
      const hy = p.t === 0 ? p.hy + 0.6 : (p.t === 2 ? p.r + 0.6 : Math.abs(p.y2 - p.y1) * 0.5 + 0.6);
      const i0 = Math.max(0, Math.floor((cx - rad - min.x) / (max.x - min.x) * ax));
      const i1 = Math.min(ax - 1, Math.ceil((cx + rad - min.x) / (max.x - min.x) * ax));
      const k0 = Math.max(0, Math.floor((cz - rad - min.z) / (max.z - min.z) * az));
      const k1 = Math.min(az - 1, Math.ceil((cz + rad - min.z) / (max.z - min.z) * az));
      const j0 = Math.max(0, Math.floor((cy - hy - min.y) / (max.y - min.y) * ay));
      const j1 = Math.min(ay - 1, Math.ceil((cy + hy - min.y) / (max.y - min.y) * ay));
      for (let k = k0; k <= k1; k++) {
        for (let i = i0; i <= i1; i++) {
          for (let j = j0; j <= j1; j++) {
            const o = ((k * ax + i) * ay + j) * 4;
            acol[o] = col.r * 255; acol[o + 1] = col.g * 255; acol[o + 2] = col.b * 255; acol[o + 3] = 255;
          }
        }
      }
    }
    const atex = new THREE.Data3DTexture(acol, ax, ay, az);
    atex.format = THREE.RGBAFormat;
    atex.type = THREE.UnsignedByteType;
    atex.minFilter = THREE.LinearFilter;
    atex.magFilter = THREE.LinearFilter;
    atex.wrapS = atex.wrapT = atex.wrapR = THREE.ClampToEdgeWrapping;
    atex.unpackAlignment = 1;
    atex.needsUpdate = true;

    this.distTex = tex;
    this.albedoTex = atex;
    this.baked = true;
    if (onProgress) onProgress(1.0);
  }
}

/* =====================================================================
   水体：反射/折射都由 SDF 光线追踪完成
   ===================================================================== */
export function createWaterMaterial(sdf, sky, heightTex, opts = {}) {
  const U = {
    uSDF: { value: sdf.distTex },
    uAlb: { value: sdf.albedoTex },
    uMin: { value: sdf.min.clone() },
    uSize: { value: new THREE.Vector3().subVectors(sdf.max, sdf.min) },
    uRange: { value: 14.0 },
    uHeight: { value: heightTex },
    uWorld: { value: WORLD_SIZE },
    uWaterY: { value: opts.waterY ?? WATER_LEVEL },
    uTime: { value: 0 },
    uWind: { value: 1 },
    uRipple: { value: opts.ripple ?? 1.0 },
    uMaxSteps: { value: opts.steps ?? 48 },
    uFogColor: { value: new THREE.Color(0.6, 0.65, 0.7) },
    uFogDensity: { value: 0.008 },
    uSunIntensity: { value: 3.0 },
    uOpacity: { value: opts.opacity ?? 1.0 },
    uPuddle: { value: opts.puddle ? 1.0 : 0.0 },
    // 水域遮罩：水塘（含 creek 由地形深度自然决定），古墓土丘不积水
    uMaskA: { value: new THREE.Vector4(43, 31, 30.0, 0) },
    uMaskB: { value: new THREE.Vector4(57, -53, 0.0, 0) },
    // 地堡基坑/坡道：地形被挖到水面以下，但不是水，必须挖掉
    uPitA: { value: new THREE.Vector4(54, -47, -0.86, 3.25) },
    uPitB: { value: new THREE.Vector4(7.3, 15.4, 25.0, 1.0) },
    uLite: { value: opts.lite ? 1.0 : 0.0 },
    // 平面镜反射（镜像相机渲到 RT，水面按屏幕空间采样）
    uReflTex: { value: null },
    uScreenRes: { value: new THREE.Vector2(1280, 720) },
    uReflOn: { value: 0.0 },
    // 共享天空 uniform
    uSunDir: sky.uniforms.uSunDir,
    uSunColor: sky.uniforms.uSunColor,
    uZenith: sky.uniforms.uZenith,
    uHorizon: sky.uniforms.uHorizon,
    uGround: sky.uniforms.uGround,
    uCloud: sky.uniforms.uCloud,
    uHaze: sky.uniforms.uHaze,
  };

  const mat = new THREE.ShaderMaterial({
    uniforms: U,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */`
      varying vec3 vWPos;
      void main(){
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }`,
    fragmentShader: SKY_GLSL + NOISE_GLSL + /* glsl */`
      precision highp sampler3D;
      uniform sampler3D uSDF, uAlb;
      uniform vec3 uMin, uSize;
      uniform int uMaxSteps;
      uniform float uRange, uWorld, uWaterY, uTime, uWind, uRipple, uOpacity, uPuddle, uFogDensity, uSunIntensity;
      uniform sampler2D uHeight;
      uniform vec3 uFogColor;
      uniform vec4 uMaskA, uMaskB, uPitA, uPitB;
      uniform float uLite;
      uniform sampler2D uReflTex;
      uniform vec2 uScreenRes;
      uniform float uReflOn;
      varying vec3 vWPos;

      vec3 sdfUV(vec3 p){ return (p - uMin) / uSize; }
      float sdfRaw(vec3 p){
        vec3 uv = sdfUV(p);
        if (any(lessThan(uv, vec3(0.001))) || any(greaterThan(uv, vec3(0.999)))) return 1.0;
        return textureLod(uSDF, uv, 0.0).r;
      }
      float sdfDist(vec3 p){ return (sdfRaw(p) * 2.0 - 1.0) * uRange; }

      vec3 sdfNormal(vec3 p){
        float e = 0.55;
        float dx = sdfDist(p + vec3(e,0,0)) - sdfDist(p - vec3(e,0,0));
        float dy = sdfDist(p + vec3(0,e,0)) - sdfDist(p - vec3(0,e,0));
        float dz = sdfDist(p + vec3(0,0,e)) - sdfDist(p - vec3(0,0,e));
        return normalize(vec3(dx, dy, dz) + vec3(0.0001));
      }
      float traceRay(vec3 ro, vec3 rd, float tmax, out vec3 hitP){
        float t = 0.12;
        hitP = ro;
        for (int i = 0; i < 96; i++) {
          if (i >= int(uMaxSteps)) break;
          vec3 p = ro + rd * t;
          float d = sdfDist(p);
          if (d < 0.03 + t * 0.006) { hitP = p; return t; }
          t += max(d * 0.85, 0.12);
          if (t > tmax) break;
        }
        return -1.0;
      }
      float sdfShadow(vec3 p){
        float res = 1.0;
        float t = 0.35;
        for (int i = 0; i < 14; i++) {
          float h = sdfDist(p + uSunDir * t);
          res = min(res, clamp(h / (0.45 * t), 0.0, 1.0));
          t += 0.9;
          if (res < 0.02) break;
        }
        return clamp(res, 0.0, 1.0);
      }
      float sdfAO(vec3 p, vec3 n){
        float occ = 0.0;
        float sca = 1.0;
        for (int i = 1; i <= 4; i++) {
          float h = 0.35 + 0.85 * float(i);
          occ += (h - sdfDist(p + n * h)) * sca;
          sca *= 0.7;
        }
        return clamp(1.0 - 0.22 * occ, 0.0, 1.0);
      }
      vec3 shadeHit(vec3 p, vec3 n, vec3 v){
        vec3 uv = sdfUV(p);
        vec3 alb = textureLod(uAlb, uv, 0.0).rgb;
        float ndl = max(dot(n, uSunDir), 0.0);
        float sh = ndl > 0.0 ? sdfShadow(p + n * 0.35) : 0.0;
        float ao = sdfAO(p, n);
        vec3 skyc = skySample(n) * 0.55;
        vec3 col = alb * (skyc + uSunColor * ndl * 1.9 * sh) * ao;
        // 视方向上的极轻衰减，避免死黑
        col += alb * 0.02;
        return col;
      }

      // 水面法线：只用平滑的正弦叠加（去掉高频噪声，避免整片水面闪烁/白噪点）
      float waveH(vec2 xz, float t){
        float w = 0.0;
        w += sin(xz.x * 1.05 + t * 0.85) * 0.016;
        w += sin(xz.y * 0.95 - t * 0.70 + 1.7) * 0.013;
        w += sin((xz.x + xz.y) * 1.65 + t * 1.05) * 0.007;
        w += sin((xz.x * 0.8 - xz.y * 1.1) * 0.62 - t * 0.55) * 0.006;
        return w;
      }

      void main(){
        vec4 hgt = texture2D(uHeight, (vWPos.xz / uWorld) + 0.5);
        float hnorm = (hgt.r * 255.0 * 256.0 + hgt.g * 255.0) / 65535.0;
        float terrainY = mix(-8.0, 24.0, hnorm);
        float depth = uWaterY - terrainY;
        // 只有真正积水（深于 3cm）才出水，低洼湿地不会糊成一层灰膜
        if (depth <= 0.030) discard;
        // 地堡基坑/坡道：挖到水面以下但坑底是干的（轻量档也必须排除）
        if (uPitB.w > 0.5) {
          vec2 dqp = vWPos.xz - uPitA.xy;
          float cpp = cos(uPitA.z), spp = sin(uPitA.z);
          float plxp = dqp.x * cpp - dqp.y * spp;
          float plzp = dqp.x * spp + dqp.y * cpp;
          if (abs(plxp) < uPitA.w + 1.1 && plzp > uPitB.x - 1.7 && plzp < uPitB.z + 1.5) discard;
        }
        // 轻量水面（手机 / 低画质）：不跑噪声、不跑 sphere tracing，省掉大头开销
        if (uLite > 0.5) {
          vec3 Vl = normalize(cameraPosition - vWPos);
          float tl = uTime * uWind;
          vec3 Nl = normalize(vec3(
            sin(vWPos.x * 0.9 + tl * 0.9) * 0.05 + sin(vWPos.x * 2.3 - tl * 1.4) * 0.02, 1.0,
            cos(vWPos.z * 1.1 - tl * 0.8) * 0.05 + cos(vWPos.z * 2.7 + tl * 1.2) * 0.02));
          float Fl = 0.02 + 0.98 * pow(1.0 - max(dot(Nl, Vl), 0.0), 5.0);
          vec3 skyL = skySample(reflect(-Vl, Nl));
          // 和高质量水面同一套「偏冷的暗镜面」处理，否则手机端掠射角会糊成一片奶白
          float skLumL = dot(skyL, vec3(0.299, 0.587, 0.114));
          skyL = mix(skyL, vec3(skLumL), 0.30) * vec3(0.58, 0.67, 0.82);
          vec3 bodyL = mix(vec3(0.042, 0.060, 0.068), skyL * 0.42, 0.38);
          vec3 colL = mix(bodyL, skyL * 0.90, clamp(Fl * 0.92, 0.0, 0.70));
          float bandL = 1.0 - smoothstep(0.02, 0.26, depth);
          colL = mix(colL, vec3(0.60, 0.64, 0.66), bandL * 0.45);
          // 浅水半透、深水才不透明：一带就透明显得"水面浮在岸上"，透出水下泥面才像真水
          float aL = smoothstep(0.03, 0.62, depth + 0.16 * (sin(vWPos.x * 0.7 + vWPos.z * 0.9) * 0.5));
          aL *= 0.76 + 0.24 * smoothstep(0.25, 1.05, depth);
          gl_FragColor = vec4(colL, aL * uOpacity);
          return;
        }
        // 带噪声的等效水深：让浅滩/岸线的等值线不再是世界空间里的直线
        float depN = depth + (tn_fbm(vWPos.xz * 0.85) - 0.5) * 0.24 + (tn_fbm(vWPos.xz * 3.1) - 0.5) * 0.06;

        vec3 V = normalize(cameraPosition - vWPos);
        // 细微波纹
        float e = 0.35;
        float t = uTime * uWind;
        float h0 = waveH(vWPos.xz, t);
        float hx = waveH(vWPos.xz + vec2(e, 0.0), t);
        float hz = waveH(vWPos.xz + vec2(0.0, e), t);
        float amp = (0.55 + 0.45 * uWind) * uRipple;
        vec3 N = normalize(vec3(-(hx - h0) / e * amp * 0.95, 1.0, -(hz - h0) / e * amp * 0.95));
        // 远处波纹衰减，避免闪烁
        float dist = length(cameraPosition - vWPos);
        N = normalize(mix(N, vec3(0.0,1.0,0.0), clamp(dist / 90.0, 0.0, 0.75)));
        // 远处补一层「静态」微波起伏：把镜面里树线/山脊的硬轮廓打散，
        // 否则掠射角会把天空缺口照成一块边缘锐利的白板。静态抖动 = 不闪。
        {
          float nA = tn_fbm(vWPos.xz * 0.72 + 7.0);
          float nB = tn_fbm(vWPos.xz * 0.72 + 31.0);
          float kd = smoothstep(4.0, 26.0, dist);
          float nC = tn_fbm(vWPos.xz * 4.3 + 17.0);
          float nD = tn_fbm(vWPos.xz * 4.3 + 53.0);
          N = normalize(N + vec3((nA - 0.5) * 0.42 + (nC - 0.5) * 0.30, 0.0, (nB - 0.5) * 0.42 + (nD - 0.5) * 0.30) * kd);
        }
        // 会动的水纹：两段不同速度的噪声法线，近处能看出水面在流动，
        // 也把"一整块平板"的假感打散（远处淡出，避免闪烁）
        {
          float nearK = 1.0 - smoothstep(8.0, 46.0, dist);
          float w1 = tn_fbm(vWPos.xz * 1.55 + vec2(uTime * 0.11, uTime * 0.075));
          float w2 = tn_fbm(vWPos.xz * 4.60 - vec2(uTime * 0.19, uTime * 0.145));
          float w3 = tn_fbm(vWPos.xz * 1.55 + vec2(37.0, -uTime * 0.10));
          float w4 = tn_fbm(vWPos.xz * 4.60 + vec2(-uTime * 0.17, 51.0));
          float w5 = tn_fbm(vWPos.xz * 9.2 + vec2(uTime * 0.26, -13.0));
          float w6 = tn_fbm(vWPos.xz * 9.2 + vec2(-21.0, uTime * 0.31));
          N = normalize(N + vec3((w1 - 0.5) * 0.72 + (w2 - 0.5) * 0.40 + (w5 - 0.5) * 0.20, 0.0, (w3 - 0.5) * 0.72 + (w4 - 0.5) * 0.40 + (w6 - 0.5) * 0.20) * nearK);
        }

        float ndv = max(dot(N, V), 0.0);
        // 菲涅尔（Schlick，水的 F0≈0.02）：正视透底、掠射近镜面
        float F = 0.02 + 0.98 * pow(1.0 - ndv, 5.0);

        vec3 refl = reflect(-V, N);
        // 体素代理是「方块地形」，镜面里会出现大块纯色平面和直边：
        // 用高频静态噪声把反射方向轻轻抖散，块面边界被揉掉，也不会闪烁
        {
          float jx = tn_fbm(vWPos.xz * 9.0 + 3.0) - 0.5;
          float jz = tn_fbm(vWPos.xz * 9.0 + 71.0) - 0.5;
          refl = normalize(refl + vec3(jx, 0.0, jz) * 0.075);
        }
        if (refl.y < 0.02) refl.y = 0.02;
        vec3 hitP;
        float th = -1.0;
        // 有平面镜反射时不再跑体素 sphere tracing：真反射更准，而且省掉整片水面的
        // 32 步 × 3D 贴图采样（这是水塘附近掉帧的主因）
        // 远处（>52 m）水面像素的 tracing 结果基本看不见，直接跳过，省掉大面积开销
        if (uReflOn < 0.5 && dist < 80.0) th = traceRay(vWPos + vec3(0.0, 0.02, 0.0), refl, 88.0, hitP);
        vec3 reflCol;
        vec3 skRaw = skySample(refl);
        float skLum = dot(skRaw, vec3(0.299, 0.587, 0.114));
        vec3 skyDim = mix(skRaw, vec3(skLum), 0.22) * vec3(0.62, 0.70, 0.84);
        if (th > 0.0) {
          // 命中真实几何（树/建筑/岸）：清晰的镜面反射
          vec3 n2 = sdfNormal(hitP);
          reflCol = shadeHit(hitP, n2, refl) * 1.00;
          // 朝上的平地/雪坡反射很弱（粗糙散射），否则岸边雪地会在水里糊成一块白板
reflCol *= 1.0 - 0.88 * smoothstep(0.40, 0.90, abs(n2.y));
          // 体素代理的「竖直面」几乎都是地形落差的假坡度，照着它渲会在地平线附近
          // 切出一块带直边的亮斑：这类不可靠命中直接淡回天空
          float vert = 1.0 - smoothstep(0.28, 0.72, abs(n2.y));
          reflCol = mix(reflCol, skyDim, vert * 0.52);
          // 粗糙水面：混一点天空，打散硬接缝
          reflCol = mix(reflCol, skyDim, 0.16);
          float f = 1.0 - exp(-pow(uFogDensity * th * 1.35, 2.0));
          reflCol = mix(reflCol, uFogColor * 0.72, clamp(f * 0.40, 0.0, 0.26));
          // 掠射角下远处命中/未命中的边界会沿体素格切出一条硬线：按命中距离软过渡到天空
          reflCol = mix(skyDim, reflCol, smoothstep(126.0, 10.0, th));
        } else {
          reflCol = skyDim;
        }
        // 高光软压缩：低亮度基本不动，亮天空/亮雪反射被压到肩部，避免出现一条亮色分界带
        {
          float rl = dot(reflCol, vec3(0.299, 0.587, 0.114));
          float knee = rl / (1.0 + rl * 1.55);
          reflCol *= rl > 1e-4 ? knee / rl : 1.0;
        }
        // 反差收拢：把"亮雪反射"与"暗林反射"都往水体中灰blue拉，消除水面上的亮色分界带
// 体素代理在掠射角会把「地平线雾白」与「暗岸」切成一块块带直边的多边形：
        // 去饱和 + 亮度上限 + 底色回拉，把这种块面压成均匀的水面
        {
          float rl2 = dot(reflCol, vec3(0.299, 0.587, 0.114));
          reflCol = mix(vec3(rl2), reflCol, 0.55);
          reflCol = reflCol / (1.0 + max(reflCol - 0.50, 0.0) * 0.32);
        }
        reflCol = mix(reflCol, vec3(0.105, 0.125, 0.146), 0.03);

        // 远处"树线/岸带"的暗反射：体素代理在掠射角命不中细树干，整片只反射天空
        // 会让水面像一块蓝板。这里按反射方向的仰角补一层带方位的暗带（完全静态，不闪）。
        {
          float az = atan(refl.z, refl.x);
          float bandN = tn_fbm(vec2(az * 1.6, 4.7)) * 0.6 + tn_fbm(vec2(az * 5.2, 19.0)) * 0.4;
          float band = smoothstep(0.30, 0.03, refl.y) * (0.45 + 0.55 * bandN);
          // 用世界坐标噪声抖动这条带，避免"命中岸 / 没命中天空"交界切出一条直线
          band *= 0.72 + 0.38 * tn_fbm(vWPos.xz * 0.85 + 5.0);
          vec3 treeRef = vec3(0.052, 0.070, 0.058) * (0.72 + 0.55 * bandN);
          reflCol = mix(reflCol, treeRef, clamp(band, 0.0, 1.0) * 0.80);
        }

        // 平面镜反射：真实场景倒影（镜像相机另渲一遍，水面按屏幕空间采样）。
        // 体素命中在掠射角切不出清楚的树线，这里用真反射补上；浅水仍以泥底为主。
        if (uReflOn > 0.5) {
          vec2 suv = gl_FragCoord.xy / max(uScreenRes, vec2(1.0));
          vec2 wob = N.xz * (0.010 + 0.008 * uRipple) + vec2(tn_fbm(vWPos.xz * 1.7 + uTime * 0.06) - 0.5) * 0.004;
          vec3 planar = texture2D(uReflTex, clamp(suv + wob, vec2(0.002), vec2(0.998))).rgb;
          float pk = smoothstep(0.30, 1.25, depth);
          // 掠射角真反射更强，正视水面向下时几乎看不到倒影
          vec3 Vd = normalize(cameraPosition - vWPos);
          float graze = smoothstep(0.04, 0.62, 1.0 - abs(Vd.y));
          reflCol = mix(reflCol, planar, clamp(pk * (0.52 + 0.72 * graze), 0.0, 0.97));
        }

        // 折射：按水深估算水底颜色（避免体素代理造成的色带）
        float dn = clamp(depth, 0.0, 6.0);
        vec3 bedMud = vec3(0.070, 0.062, 0.050);
        vec3 bedRock = vec3(0.095, 0.092, 0.085);
        float bedMix = smoothstep(0.15, 0.95, tn_fbm(vWPos.xz * 0.55));
        vec3 bedCol = mix(bedMud, bedRock, bedMix) * (0.55 + 0.75 * max(uSunDir.y, 0.0));
        // 水体吸收：红光吸收最强，深处偏青蓝
        vec3 absorb = exp(-vec3(0.55, 0.20, 0.14) * depth * 1.15);
        vec3 deepC = vec3(0.052, 0.078, 0.086);
        vec3 waterCol = mix(deepC, bedCol * absorb, clamp(exp(-depth * 0.75), 0.0, 1.0));
        waterCol = mix(waterCol, deepC, clamp(dn * 0.16, 0.0, 0.72));
        // 水体自身的天空散射（否则整片水会黑成"洞"）
        waterCol += skySample(N) * 0.17;

        // 太阳镜面高光（收窄能量 + 远处软化，避免白色噪点）
        float specSoft = 1.0 - smoothstep(18.0, 75.0, dist);
        float sd = max(dot(refl, uSunDir), 0.0);
        vec3 sunSpec = uSunColor * (pow(sd, 1500.0) * 0.55 + pow(sd, 220.0) * 0.075)
          * clamp(uSunIntensity, 0.0, 3.0) * specSoft;
        // 浅水反射弱化：岸边水浅、直接看得到泥底，镜面感本来就弱
        float shallowK = 0.42 + 0.58 * smoothstep(0.02, 0.62, depth);
        F *= shallowK;
        vec3 col = mix(waterCol, reflCol, clamp(F * 1.3, 0.0, 0.93)) + sunSpec * F * 0.9;
        // 始终保留一点水体本色，掠射角的天空反射不会切成一条亮带
        col = mix(col, waterCol, 0.10);

        // 大尺度水色斑块（风纹 / 水藻 / 云影）：破掉"一整块均匀蓝"的假水感（静态，不闪）
        {
          float mc1 = tn_fbm(vWPos.xz * 0.11 + 3.0);
          float mc2 = tn_fbm(vWPos.xz * 0.37 - 11.0);
          col *= 0.94 + 0.12 * mc1 + 0.06 * mc2;
          col = mix(col, col * vec3(0.86, 0.97, 1.05), smoothstep(0.56, 0.95, mc1) * 0.35);
        }

        // 岸边浪花：水陆交界处一圈会动的细白沫，水面不再像一块悬空的玻璃板
        {
          float fN = tn_fbm(vWPos.xz * 3.4 + vec2(uTime * 0.06, -uTime * 0.045));
          float fN2 = tn_fbm(vWPos.xz * 11.0 - vec2(uTime * 0.12, uTime * 0.08));
          float band = 1.0 - smoothstep(0.015, 0.11 + 0.04 * sin(uTime * 0.6), depN);
          float foam = band * (0.35 + 0.65 * smoothstep(0.35, 0.85, fN * 0.65 + fN2 * 0.45));
          col = mix(col, vec3(0.62, 0.66, 0.68), clamp(foam, 0.0, 1.0) * 0.24);
        }

        // 浅滩：靠近岸线时把水色混向"湿泥"，让水陆交界是一条渐变的湿痕
        float shallow = 1.0 - smoothstep(0.0, 0.55, depN);
        vec3 wetMud = vec3(0.080, 0.072, 0.058) * (0.62 + 0.5 * max(uSunDir.y, 0.0));
        col = mix(col, wetMud, shallow * 0.55);

        // 岸边湿痕（极轻），只在最浅的一圈出现
        float shore = smoothstep(0.02, 0.09, depth) * (1.0 - smoothstep(0.09, 0.40, depth));
        col = mix(col, vec3(0.26, 0.26, 0.24) * (0.5 + 0.5 * tn_fbm(vWPos.xz * 3.0)), shore * 0.08);

        // 水线压暗：最浅的一圈不能比岸还亮，否则整片水会像一块浮在地上的板
        col *= mix(0.50, 1.0, smoothstep(0.03, 0.42, depth));

        float fogF = 1.0 - exp(-pow(uFogDensity * dist, 2.0));
        col = mix(col, uFogColor, clamp(fogF, 0.0, 1.0));

        // 水深不足就完全不出水面：低洼旱地不再被水面平面覆盖。
        // 淡入区间拉长，让水/岸的交界是一条湿痕而不是硬切的分界线；
        // 浅水压低不透明度（透出水下泥面），深水才接近不透明——这样水面不会像一块"浮在草上的板子"
        float alpha = smoothstep(0.020, 0.30, depN + 0.06 * (tn_fbm(vWPos.xz * 1.3) - 0.5))
                    * (0.76 + 0.24 * smoothstep(0.25, 1.05, depth));
        // 水域遮罩：河道 + 水池（形状由地形深度自然决定，不再用圆弧硬切）
        float jitter = 1.5 * (tn_fbm(vWPos.xz * 0.33) - 0.5);
        float mK = 0.0;
        // 河道：中心线与挖槽宽度来自 terrain.js 的 creekX / creekHalfW
        float creekC = -42.0 + 7.5 * sin(vWPos.z * 0.034 + 0.9) + 2.6 * sin(vWPos.z * 0.115 + 2.1);
        float creekHW = 6.2 + 1.8 * sin(vWPos.z * 0.06 + 1.7);
        float dCreek = abs(vWPos.x - creekC) + jitter * 0.7;
        mK = max(mK, 1.0 - smoothstep(creekHW * 0.94, creekHW * 1.22, dCreek));
        mK = max(mK, 1.0 - smoothstep(uMaskA.z * 0.55, uMaskA.z, length(vWPos.xz - uMaskA.xy) + jitter * 1.6));
        if (mK <= 0.001) discard;
        // 地堡基坑 / 入口坡道：挖到水面以下但坑底是干的，用矩形精确排除
        if (uPitB.w > 0.5) {
          vec2 dq = vWPos.xz - uPitA.xy;
          float cp = cos(uPitA.z), sp = sin(uPitA.z);
          float plx = dq.x * cp - dq.y * sp;
          float plz = dq.x * sp + dq.y * cp;
          if (abs(plx) < uPitA.w + 1.1 && plz > uPitB.x - 1.7 && plz < uPitB.z + 1.5) discard;
        }
        alpha *= uOpacity * mK;
        gl_FragColor = vec4(col, alpha);
      }`,
  });
  return mat;
}














