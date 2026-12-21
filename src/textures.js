import * as THREE from '../vendor/three.module.min.js';

/* =====================================================================
   程序化 PBR 贴图库
   - 所有贴图在运行时由 Canvas / TypedArray 生成，无外部依赖、无缺失资源
   - 每套材质输出: color(sRGB) / normal / roughness
   ===================================================================== */

/* ---------------------- 噪声基础 ---------------------- */
const PERM = new Uint8Array(512);
(function seedPerm() {
  const p = new Uint8Array(256);
  for (let i = 0; i < 256; i++) p[i] = i;
  let s = 987654321;
  for (let i = 255; i > 0; i--) {
    s = (s * 1664525 + 1013904223) >>> 0;
    const j = s % (i + 1);
    const t = p[i]; p[i] = p[j]; p[j] = t;
  }
  for (let i = 0; i < 512; i++) PERM[i] = p[i & 255];
})();

const fade = (t) => t * t * t * (t * (t * 6 - 15) + 10);
function grad2(h, x, y) {
  switch (h & 7) {
    case 0: return x + y; case 1: return -x + y; case 2: return x - y; case 3: return -x - y;
    case 4: return x; case 5: return -x; case 6: return y; default: return -y;
  }
}
/** 可平铺 Perlin 噪声, per = 以格子为单位的周期 */
export function pnoise(x, y, per) {
  per |= 0; if (per < 1) per = 1;
  const xi = Math.floor(x), yi = Math.floor(y);
  const xf = x - xi, yf = y - yi;
  const x0 = ((xi % per) + per) % per, y0 = ((yi % per) + per) % per;
  const x1 = (x0 + 1) % per, y1 = (y0 + 1) % per;
  const u = fade(xf), v = fade(yf);
  const a = grad2(PERM[PERM[x0 & 255] + (y0 & 255)], xf, yf);
  const b = grad2(PERM[PERM[x1 & 255] + (y0 & 255)], xf - 1, yf);
  const c = grad2(PERM[PERM[x0 & 255] + (y1 & 255)], xf, yf - 1);
  const d = grad2(PERM[PERM[x1 & 255] + (y1 & 255)], xf - 1, yf - 1);
  const ab = a + (b - a) * u;
  const cd = c + (d - c) * u;
  return (ab + (cd - ab) * v) * 0.7071;
}
/** 可平铺 fbm，返回约 [-1,1] */
export function pfbm(x, y, oct = 4, per = 8, gain = 0.5, lac = 2) {
  let a = 1, f = 1, s = 0, n = 0;
  for (let i = 0; i < oct; i++) {
    s += a * pnoise(x * f, y * f, per * f);
    n += a; a *= gain; f *= lac;
  }
  return s / n;
}
export function pridge(x, y, oct = 4, per = 8) {
  let a = 1, f = 1, s = 0, n = 0;
  for (let i = 0; i < oct; i++) {
    const v = 1 - Math.abs(pnoise(x * f, y * f, per * f));
    s += a * v * v; n += a; a *= 0.5; f *= 2;
  }
  return s / n;
}
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const mix = (a, b, t) => a + (b - a) * t;
const smoothstep = (e0, e1, x) => { const t = clamp01((x - e0) / (e1 - e0)); return t * t * (3 - 2 * t); };

/* ---------------------- 贴图封装 ---------------------- */
const _cache = new Map();

function dataTex(data, w, h, srgb) {
  const t = new THREE.DataTexture(data, w, h, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = 8;
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.needsUpdate = true;
  return t;
}

/** 由高度场生成法线图 (RGBA packed) */
function heightToNormal(hf, w, h, strength = 2.0) {
  const out = new Uint8Array(w * h * 4);
  const H = (x, y) => hf[(((y % h) + h) % h) * w + (((x % w) + w) % w)];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = (H(x + 1, y) - H(x - 1, y)) * strength;
      const dy = (H(x, y + 1) - H(x, y - 1)) * strength;
      // normal = normalize(-dx, -dy, 1)
      let nx = -dx, ny = -dy, nz = 1.0;
      const l = Math.hypot(nx, ny, nz); nx /= l; ny /= l; nz /= l;
      const i = (y * w + x) * 4;
      out[i] = (nx * 0.5 + 0.5) * 255;
      out[i + 1] = (ny * 0.5 + 0.5) * 255;
      out[i + 2] = (nz * 0.5 + 0.5) * 255;
      out[i + 3] = 255;
    }
  }
  return out;
}

function grayTex(arr, w, h) { // arr Float32 [0..1]
  const out = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const v = clamp01(arr[i]) * 255;
    out[i * 4] = v; out[i * 4 + 1] = v; out[i * 4 + 2] = v; out[i * 4 + 3] = 255;
  }
  return out;
}

/** 主入口：给定像素生成函数，输出 map/normalMap/roughnessMap */
function build(name, size, fn, opt = {}) {
  if (_cache.has(name)) return _cache.get(name);
  const { normalStrength = 3.0, repeat = 1, roughFromHeight = 0.0, alpha = false } = opt;
  const w = size, h = size;
  const color = new Uint8Array(w * h * 4);
  const height = new Float32Array(w * h);
  const rough = new Float32Array(w * h);
  const px = { r: 0, g: 0, b: 0, a: 1, h: 0.5, rough: 0.7 };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      px.a = 1;
      fn(x / w, y / h, px, x, y);
      const i = (y * w + x) * 4;
      color[i] = clamp01(px.r) * 255;
      color[i + 1] = clamp01(px.g) * 255;
      color[i + 2] = clamp01(px.b) * 255;
      color[i + 3] = clamp01(px.a) * 255;
      height[y * w + x] = px.h;
      rough[y * w + x] = clamp01(px.rough + (px.h - 0.5) * roughFromHeight);
    }
  }
  const res = {
    map: dataTex(color, w, h, true),
    normalMap: dataTex(heightToNormal(height, w, h, normalStrength), w, h, false),
    roughnessMap: dataTex(grayTex(rough, w, h), w, h, false),
    size,
  };
  res.map.repeat.setScalar(repeat);
  res.normalMap.repeat.setScalar(repeat);
  res.roughnessMap.repeat.setScalar(repeat);
  _cache.set(name, res);
  return res;
}

/* =====================================================================
   具体材质
   ===================================================================== */

/** 北欧法鲁红木墙板：竖向木板 + 剥落红漆 + 风化灰木 */
export function texWoodRed() {
  return build('woodRed', 384, (u, v, p) => {
    const boards = 9;                 // 每张贴图 9 块板
    const bf = v * boards;
    const bi = Math.floor(bf);
    const bl = bf - bi;               // 板内 0..1
    const gap = smoothstep(0.0, 0.035, bl) * smoothstep(1.0, 0.965, bl);
    // 每块板的随机偏移
    const rnd = pnoise(bi * 7.3, 3.1, 64) * 0.5 + 0.5;
    // 木纹：沿板方向拉伸
    const grain = pfbm(u * 3.0 + rnd * 10, v * boards * 0.55, 4, 8, 0.55);
    const fine = pfbm(u * 22 + rnd * 40, v * boards * 3.0, 3, 32, 0.5);
    // 节子
    const knot = Math.exp(-Math.pow((u - 0.31 - rnd * 0.4) * 14, 2) - Math.pow((bl - 0.5) * 3.2, 2));
    // 漆面剥落遮罩
    const peel = smoothstep(0.15, 0.52, pfbm(u * 5.5 + rnd * 3, v * boards * 1.2, 5, 8, 0.55) * 0.5 + 0.5 + grain * 0.25);
    const paint = clamp01(1.0 - peel * 1.15 - knot * 0.8);
    // 底色
    const red = [0.415, 0.135, 0.108];
    const greyWood = [0.335, 0.30, 0.265];
    let r = mix(greyWood[0], red[0], paint);
    let g = mix(greyWood[1], red[1], paint);
    let b = mix(greyWood[2], red[2], paint);
    // 木纹明暗
    const sh = 1.0 + grain * 0.22 + fine * 0.10 - knot * 0.35;
    r *= sh; g *= sh; b *= sh;
    // 板缝与底部积污
    const dirt = smoothstep(0.75, 1.0, v) * 0.45 + smoothstep(0.6, 1.0, pfbm(u * 3, v * 3, 4, 8)) * 0.12;
    r *= 1 - dirt; g *= 1 - dirt; b *= 1 - dirt;
    const seam = mix(0.16, 1.0, gap);
    p.r = r * seam; p.g = g * seam; p.b = b * seam;
    p.h = 0.5 + grain * 0.10 + fine * 0.05 - (1 - gap) * 0.42 + knot * 0.12;
    p.rough = mix(0.72, 0.92, peel) * (0.85 + fine * 0.15);
  }, { normalStrength: 4.5, repeat: 1 });
}

/** 风化灰木（棚屋、栅栏、木板） */
export function texWoodGrey() {
  return build('woodGrey', 384, (u, v, p) => {
    const boards = 8;
    const bf = v * boards, bi = Math.floor(bf), bl = bf - bi;
    const gap = smoothstep(0.0, 0.03, bl) * smoothstep(1.0, 0.97, bl);
    const rnd = pnoise(bi * 3.7, 8.2, 32) * 0.5 + 0.5;
    const grain = pfbm(u * 2.2 + rnd * 8, v * boards * 0.6, 4, 8, 0.55);
    const fine = pfbm(u * 20 + rnd * 30, v * boards * 2.6, 3, 32, 0.5);
    const weather = pfbm(u * 4 + rnd, v * boards * 1.4, 5, 8, 0.6) * 0.5 + 0.5;
    const base = [0.36, 0.335, 0.305];
    const sh = 1 + grain * 0.28 + fine * 0.12;
    const dark = smoothstep(0.45, 0.95, weather) * 0.35;
    p.r = (base[0] * sh) * (1 - dark);
    p.g = (base[1] * sh) * (1 - dark);
    p.b = (base[2] * sh) * (1 - dark * 0.75);
    const seam = mix(0.2, 1, gap);
    p.r *= seam; p.g *= seam; p.b *= seam;
    p.h = 0.5 + grain * 0.10 + fine * 0.06 - (1 - gap) * 0.4;
    p.rough = 0.93 - fine * 0.05;
  }, { normalStrength: 4.0 });
}

/** 室内地板 / 老木板 */
export function texWoodFloor() {
  return build('woodFloor', 384, (u, v, p) => {
    const rows = 6;
    const rf = u * rows, ri = Math.floor(rf), rl = rf - ri;
    const seg = pnoise(ri * 5.1, 1.7, 64) * 0.5 + 0.5;
    const gap = smoothstep(0, 0.02, rl) * smoothstep(1, 0.98, rl);
    const grain = pfbm(v * 2.0 + seg * 5, u * rows * 0.7, 4, 8, 0.55);
    const fine = pfbm(v * 18, u * rows * 3, 3, 32, 0.5);
    const sh = 1 + grain * 0.3 + fine * 0.1;
    p.r = 0.30 * sh; p.g = 0.235 * sh; p.b = 0.175 * sh;
    const seam = mix(0.25, 1, gap);
    p.r *= seam; p.g *= seam; p.b *= seam;
    p.h = 0.5 + grain * 0.08 - (1 - gap) * 0.35;
    p.rough = 0.78 + fine * 0.1;
  }, { normalStrength: 3.2 });
}

/** 毛石墙（地基、井、墓室） */
export function texStoneWall() {
  return build('stoneWall', 384, (u, v, p) => {
    // 不规则石块：用域变形 + 单元格
    const wx = u * 6 + pfbm(u * 3, v * 3, 3, 8) * 0.55;
    const wy = v * 8 + pfbm(u * 3 + 11, v * 3 + 7, 3, 8) * 0.55;
    const cx = wx - Math.floor(wx), cy = wy - Math.floor(wy);
    const id = Math.floor(wx) * 13.37 + Math.floor(wy) * 7.11;
    const rnd = pnoise(id, id * 1.7, 64) * 0.5 + 0.5;
    const edge = Math.min(Math.min(cx, 1 - cx) * 1.0, Math.min(cy, 1 - cy) * 1.0);
    const mortar = smoothstep(0.015, 0.055, edge);
    const rough = pfbm(wx * 4, wy * 4, 4, 16, 0.55);
    const lichen = smoothstep(0.55, 0.9, pfbm(u * 9, v * 9, 4, 16, 0.5) * 0.5 + 0.5);
    const stoneShade = 0.42 + rnd * 0.22 + rough * 0.10;
    let r = stoneShade * (1.0 + rnd * 0.06);
    let g = stoneShade * (0.99 + rnd * 0.03);
    let b = stoneShade * (0.95 - rnd * 0.03);
    // 青苔 / 地衣
    r = mix(r, 0.30 + rough * 0.06, lichen * 0.55);
    g = mix(g, 0.36 + rough * 0.05, lichen * 0.55);
    b = mix(b, 0.20, lichen * 0.5);
    // 灰浆
    const m = 0.30 + rough * 0.05;
    r = mix(m, r, mortar); g = mix(m * 0.98, g, mortar); b = mix(m * 0.94, b, mortar);
    p.r = r; p.g = g; p.b = b;
    p.h = 0.15 + mortar * (0.55 + rough * 0.28);
    p.rough = mix(0.95, 0.72, mortar * (0.5 + lichen * 0.5));
  }, { normalStrength: 7.0 });
}

/** 灰白抹灰墙（北欧农舍） */
export function texPlaster() {
  return build('plaster', 384, (u, v, p) => {
    const n = pfbm(u * 6, v * 6, 5, 8, 0.55);
    const fine = pfbm(u * 24, v * 24, 3, 32, 0.5);
    // 修补色块 + 抹刀纹：近看墙面有起伏，不是一张纯色板
    const patch = pfbm(u * 1.7 + 5, v * 1.9 + 2, 4, 8, 0.58) * 0.5 + 0.5;
    const trowel = pfbm(u * 44 + 11, v * 5.5, 3, 64, 0.5);
    // 竖向雨痕：从檐下/窗台往下拖的水渍
    const streak = smoothstep(0.42, 0.86, pfbm(u * 26, v * 2.4, 3, 8, 0.55) * 0.5 + 0.5);
    const drip = streak * smoothstep(0.18, 0.95, v) * 0.20;
    // 墙脚返潮/泥点：越靠下越脏
    const skirt = (1 - smoothstep(0.0, 0.34, v)) * 0.34;
    // 裂缝
    const crack = Math.abs(pfbm(u * 9 + 4, v * 9 + 2, 5, 8, 0.6));
    const crackMask = smoothstep(0.022, 0.0, crack) * smoothstep(0.0, 0.25, u) * smoothstep(1.0, 0.75, u)
      * smoothstep(0.42, 0.72, pfbm(u * 1.7 + 9, v * 1.7, 3, 8, 0.55) * 0.5 + 0.5);
    // 水渍：柔和过渡，不要边缘生硬的花斑
    const stain = smoothstep(0.30, 1.0, pfbm(u * 2.4, v * 2.8, 4, 8, 0.62) * 0.5 + 0.5) * smoothstep(0.45, 1.0, v) * 0.55;
    const base = 0.615 + n * 0.115 + fine * 0.05 + trowel * 0.02 + (patch - 0.5) * 0.055;
    const dirt = (1 - stain * 0.30) * (1 - crackMask * 0.45) * (1 - drip) * (1 - skirt * 0.60);
    p.r = base * dirt;
    p.g = base * 0.972 * dirt;
    p.b = base * 0.915 * dirt * (1 - skirt * 0.10);
    p.h = 0.5 + n * 0.22 + fine * 0.11 + trowel * 0.05 - crackMask * 0.50;
    p.rough = 0.90 - n * 0.10;
  }, { normalStrength: 4.2 });
}

/** 锈蚀瓦楞铁皮屋顶 */
export function texMetalRoof() {
  return build('metalRoof', 384, (u, v, p) => {
    const ribs = 10;
    const rib = Math.abs(Math.sin(v * Math.PI * ribs));
    const rustN = pfbm(u * 5, v * 5, 6, 8, 0.55);
    const rust = smoothstep(0.05, 0.55, rustN * 0.5 + 0.5);
    const flake = pfbm(u * 26, v * 26, 3, 32, 0.5);
    const steel = [0.24, 0.25, 0.26];
    const rustC = [0.36, 0.19, 0.10];
    let r = mix(steel[0], rustC[0], rust), g = mix(steel[1], rustC[1], rust), b = mix(steel[2], rustC[2], rust);
    const sh = 0.85 + rib * 0.25 + flake * 0.22;
    p.r = r * sh; p.g = g * sh; p.b = b * sh;
    p.h = 0.35 + rib * 0.55 + flake * 0.08;
    p.rough = mix(0.55, 0.94, rust);
    p.metal = 1 - rust * 0.85;
  }, { normalStrength: 6.0, roughFromHeight: 0.0 });
}

/** 树皮（松） */
export function texBarkPine() {
  return build('barkPine', 256, (u, v, p) => {
    const plates = pfbm(u * 12, v * 4, 5, 16, 0.6);
    const deep = smoothstep(0.1, 0.45, Math.abs(plates));
    const c = 0.30 - deep * 0.13;
    p.r = c * 1.06; p.g = c * 0.93; p.b = c * 0.82;
    p.h = 0.5 + plates * 0.5;
    p.rough = 0.95;
  }, { normalStrength: 8.0 });
}

/** 白桦树皮 */
export function texBarkBirch() {
  return build('barkBirch', 256, (u, v, p) => {
    const n = pfbm(u * 6, v * 3, 4, 16, 0.5);
    const lent = smoothstep(0.62, 0.78, pfbm(u * 4, v * 10, 3, 16, 0.6) * 0.5 + 0.5);
    const dark = smoothstep(0.55, 0.9, pfbm(u * 2.5, v * 6, 4, 8, 0.6) * 0.5 + 0.5);
    let c = 0.56 + n * 0.08;
    c = mix(c, 0.20, dark * 0.85);
    c = mix(c, 0.28, lent * 0.6);
    p.r = c; p.g = c * 0.985; p.b = c * 0.94;
    p.h = 0.5 + n * 0.1 - dark * 0.2;
    p.rough = 0.85;
  }, { normalStrength: 2.5 });
}

/** 花岗岩 / 巨石 */
export function texRock() {
  return build('rock', 384, (u, v, p) => {
    const n = pfbm(u * 4, v * 4, 6, 8, 0.55);
    const cr = Math.abs(pfbm(u * 6 + 3, v * 6 + 1, 5, 8, 0.6));
    const cracks = smoothstep(0.02, 0.0, cr);
    const speck = pfbm(u * 60, v * 60, 2, 64, 0.5);
    let c = 0.40 + n * 0.12 + speck * 0.06;
    c *= 1 - cracks * 0.45;
    const moss = smoothstep(0.45, 0.85, pfbm(u * 7, v * 7, 5, 8, 0.55) * 0.5 + 0.5 + v * 0.2);
    p.r = mix(c, 0.24, moss * 0.7);
    p.g = mix(c * 1.01, 0.31, moss * 0.7);
    p.b = mix(c * 0.92, 0.17, moss * 0.7);
    p.h = 0.5 + n * 0.4 - cracks * 0.4 + speck * 0.05;
    p.rough = 0.88 - moss * 0.1;
  }, { normalStrength: 6.0 });
}

/** 湿泥地（地形层） */
export function texMud() {
  return build('mud', 384, (u, v, p) => {
    const n = pfbm(u * 3, v * 3, 6, 8, 0.6);
    const clumps = pfbm(u * 14, v * 14, 4, 16, 0.55);
    const stones = smoothstep(0.74, 0.88, pfbm(u * 46 + 5, v * 46 + 3, 3, 32, 0.5) * 0.5 + 0.5);
    const grit = pfbm(u * 90, v * 90, 2, 128, 0.5);
    let c = 0.155 + n * 0.085 + clumps * 0.05 + (grit - 0.5) * 0.05;
    p.r = c * 1.12 + stones * 0.05;
    p.g = c * 0.97 + stones * 0.048;
    p.b = c * 0.82 + stones * 0.044;
    p.h = 0.5 + n * 0.4 + clumps * 0.28 + stones * 0.14 + (grit - 0.5) * 0.35;
    p.rough = 0.78 + clumps * 0.12 - stones * 0.05;
  }, { normalStrength: 2.4 });
}

/** 草地层（贴地细节，草叶由几何体提供） */
export function texGrassGround() {
  return build('grassGround', 384, (u, v, p) => {
    const n = pfbm(u * 4, v * 4, 5, 8, 0.55);
    const blades = pfbm(u * 40, v * 40, 3, 64, 0.5);
    const dry = smoothstep(0.1, 0.75, pfbm(u * 2.5 + 7, v * 2.5 + 2, 4, 8, 0.6) * 0.5 + 0.5);
    let r = mix(0.20, 0.40, dry), g = mix(0.30, 0.35, dry), b = mix(0.115, 0.145, dry);
    const sh = 0.72 + n * 0.35 + blades * 0.22;
    p.r = r * sh; p.g = g * sh; p.b = b * sh;
    p.h = 0.5 + n * 0.4 + blades * 0.35;
    p.rough = 0.85 - blades * 0.1;
  }, { normalStrength: 5.5 });
}

/** 积雪层 */
export function texSnow() {
  return build('snow', 384, (u, v, p) => {
    const n = pfbm(u * 6, v * 6, 5, 8, 0.55);
    const fine = pfbm(u * 40, v * 40, 2, 64, 0.5);
    const dirt = smoothstep(0.6, 0.95, pfbm(u * 3 + 2, v * 3 + 9, 4, 8, 0.6) * 0.5 + 0.5);
    let c = 0.80 + n * 0.06 + fine * 0.02;
    c = mix(c, 0.52, dirt * 0.55);
    p.r = c * 1.0; p.g = c * 0.995; p.b = c * 1.02;
    p.h = 0.5 + n * 0.3 + fine * 0.15;
    p.rough = 0.62 + n * 0.15;
  }, { normalStrength: 2.0 });
}

/** 干草 / 草垛 */
export function texHay() {
  return build('hay', 256, (u, v, p) => {
    const strands = pfbm(u * 60, v * 8, 3, 64, 0.5);
    const n = pfbm(u * 5, v * 5, 4, 8, 0.55);
    const c = 0.42 + strands * 0.18 + n * 0.08;
    p.r = c * 1.12; p.g = c * 0.94; p.b = c * 0.45;
    p.h = 0.5 + strands * 0.45;
    p.rough = 0.92;
  }, { normalStrength: 4.0 });
}

/** 生锈铁件（桶、机械、门铰链） */
export function texRust() {
  return build('rust', 256, (u, v, p) => {
    const n = pfbm(u * 8, v * 8, 5, 16, 0.6);
    const rust = smoothstep(-0.1, 0.5, n);
    const c = mix(0.20, 0.42, rust);
    p.r = c * 1.02; p.g = c * 0.62; p.b = c * 0.40;
    p.h = 0.5 + n * 0.3;
    p.rough = mix(0.45, 0.95, rust);
  }, { normalStrength: 3.5 });
}

/** 脏玻璃 */
export function texGlass() {
  return build('glass', 256, (u, v, p) => {
    const n = pfbm(u * 6, v * 6, 4, 8, 0.55);
    const dirt = smoothstep(0.2, 0.9, pfbm(u * 4 + 3, v * 4 + 8, 5, 8, 0.6) * 0.5 + 0.5);
    p.r = 0.30 + n * 0.1; p.g = 0.33 + n * 0.1; p.b = 0.32 + n * 0.1;
    p.a = 1.0;
    p.h = 0.5;
    p.rough = 0.25 + dirt * 0.5;
  }, { normalStrength: 1.0 });
}

/** 针叶（alpha 贴图，用于松树） */
export function texPineNeedles() {
  if (_cache.has('pineNeedles')) return _cache.get('pineNeedles');
  const S = 512, data = new Uint8Array(S * S * 4);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const u = x / S, v = y / S;
      // 一枝云杉小枝：中轴 + 两侧密针，边缘呈细锯齿（不是稀疏的羽毛/星星）
      const dv = v;
      const axis = 0.5 + Math.sin(dv * 1.6) * 0.035;
      const dx = u - axis;
      const spread = 0.10 + dv * 0.34;
      const taper = smoothstep(0.015, 0.07, dv) * (1 - smoothstep(0.90, 1.0, dv));
      // 锯齿边：针尖把轮廓打毛
      const serr = 1 + 0.16 * Math.sin(dv * 150 + Math.sin(dv * 23) * 3.0);
      const t = Math.abs(dx) / Math.max(1e-4, spread * serr);
      let a = (1 - smoothstep(0.80, 1.0, t)) * taper;
      // 针叶纵向纹理 + 少量透空，让卡片有层次而不是一块塑料板
      const stroke = 0.5 + 0.5 * Math.sin(dx * 96 - dv * 6 + pnoise(dv * 9.0, 0.5, 16) * 3.4);
      const fine = pfbm(u * 190, v * 190, 2, 64, 0.5);
      const gaps = 0.93 + 0.07 * (pnoise(dv * 14.0, dx * 7.0, 32) * 0.5 + 0.5);
      // 针叶间的细碎透空：近看能看到一缕缕针，而不是一整片绿塑料
      const holes = 0.62 + 0.38 * smoothstep(-0.18, 0.30, pfbm(u * 74, v * 74, 2, 64, 0.5));
      a = clamp01(a * (0.84 + stroke * 0.26 + Math.abs(fine) * 0.12) * gaps * holes);
      // 明暗：向阳侧（针尖）更亮，内侧压暗，形成体积
      const shade = 0.62 + stroke * 0.30 + Math.abs(fine) * 0.12 + dv * 0.06 - t * 0.18;
      const i = (y * S + x) * 4;
      data[i] = clamp01(0.26 * shade) * 255;
      data[i + 1] = clamp01(0.44 * shade) * 255;
      data[i + 2] = clamp01(0.23 * shade) * 255;
      data[i + 3] = a * 255;
    }
  }
  const tex = dataTex(data, S, S, true);
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  _cache.set('pineNeedles', tex);
  return tex;
}

/** 秋季树叶簇（alpha 贴图，用于桦树/花楸） */
export function texAutumnLeaves() {
  if (_cache.has('autumnLeaves')) return _cache.get('autumnLeaves');
  const S = 256, data = new Uint8Array(S * S * 4);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const u = x / S, v = y / S;
      // 一簇秋叶：22 片小叶螺旋散开 + 叶间留缝
      let a = 0, sh = 0;
      for (let k = 0; k < 22; k++) {
        const ang = k * 2.39996;
        const rr = 0.05 + 0.32 * Math.sqrt((k + 0.5) / 22);
        const cx = 0.5 + Math.cos(ang) * rr, cy = 0.5 + Math.sin(ang) * rr;
        const rad = 0.045 + 0.028 * (((k * 7) % 5) / 4);
        const d = Math.hypot(u - cx, (v - cy) * 1.18);
        const jag = pnoise(u * 34 + k * 3.1, v * 34, 32) * 0.30;
        const leaf = smoothstep(rad, rad * 0.42, d + jag * rad * 0.8);
        a = Math.max(a, leaf);
        sh = Math.max(sh, leaf * (0.62 + pnoise(u * 16 + k, v * 16, 16) * 0.5));
      }
      const i = (y * S + x) * 4;
      data[i] = clamp01(0.30 + sh * 0.30) * 255;
      data[i + 1] = clamp01(0.19 + sh * 0.18) * 255;
      data[i + 2] = clamp01(0.05 + sh * 0.05) * 255;
      data[i + 3] = clamp01(a * 1.1) * 255;
    }
  }
  const tex = dataTex(data, S, S, true);
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  _cache.set('autumnLeaves', tex);
  return tex;
}

/** 绿色阔叶（白桦用）：同样的簇状小叶，但偏冷绿，避免整片树看着像枯树 */
export function texGreenLeaves() {
  if (_cache.has('greenLeaves')) return _cache.get('greenLeaves');
  const S = 256, data = new Uint8Array(S * S * 4);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const u = x / S, v = y / S;
      let a = 0, sh = 0;
      // 一簇小叶子：22 片小叶按向日葵螺旋散开，叶间留缝（近看是叶簇，不是一颗大圆斑）
      for (let k = 0; k < 22; k++) {
        const ang = k * 2.39996;
        const rr = 0.05 + 0.32 * Math.sqrt((k + 0.5) / 22);
        const cx = 0.5 + Math.cos(ang) * rr, cy = 0.5 + Math.sin(ang) * rr;
        const rad = 0.045 + 0.028 * (((k * 7) % 5) / 4);
        const d = Math.hypot(u - cx, (v - cy) * 1.18);
        const jag = pnoise(u * 34 + k * 3.1, v * 34, 32) * 0.30;
        const leaf = smoothstep(rad, rad * 0.42, d + jag * rad * 0.8);
        a = Math.max(a, leaf);
        sh = Math.max(sh, leaf * (0.62 + pnoise(u * 16 + k, v * 16, 16) * 0.5));
      }
      const i = (y * S + x) * 4;
      data[i] = clamp01(0.13 + sh * 0.20) * 255;
      data[i + 1] = clamp01(0.27 + sh * 0.30) * 255;
      data[i + 2] = clamp01(0.10 + sh * 0.13) * 255;
      data[i + 3] = clamp01(a * 1.15) * 255;
    }
  }
  const tex = dataTex(data, S, S, true);
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  _cache.set('greenLeaves', tex);
  return tex;
}

/** 芦苇（alpha 贴图） */
export function texReeds() {
  if (_cache.has('reeds')) return _cache.get('reeds');
  const S = 128, data = new Uint8Array(S * S * 4);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const u = x / S, v = y / S;
      let a = 0;
      for (let k = 0; k < 9; k++) {
        const bx = 0.08 + k * 0.105 + pnoise(k * 3.1, 1, 16) * 0.03;
        const bw = 0.012 + Math.abs(pnoise(k * 1.7, 2, 16)) * 0.012;
        const top = 0.55 + Math.abs(pnoise(k * 2.3, 5, 16)) * 0.45;
        const taper = smoothstep(0.0, top, 1 - v);
        const w = bw * (1 - (1 - v) * 0.4);
        a = Math.max(a, smoothstep(w, w * 0.35, Math.abs(u - bx)) * smoothstep(0.0, 0.05, top - (1 - v)) * taper);
      }
      const i = (y * S + x) * 4;
      const c = 0.35 + pnoise(u * 20, v * 20, 32) * 0.12;
      data[i] = clamp01(c * 1.05) * 255;
      data[i + 1] = clamp01(c * 0.92) * 255;
      data[i + 2] = clamp01(c * 0.55) * 255;
      data[i + 3] = clamp01(a * 1.25) * 255;
    }
  }
  const tex = dataTex(data, S, S, true);
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  _cache.set('reeds', tex);
  return tex;
}

/** 树根 / 土坡侧面补充（植被根部过渡） */
export function makeMat(tex, opts = {}) {
  const m = new THREE.MeshStandardMaterial({
    map: tex.map,
    normalMap: tex.normalMap,
    roughnessMap: tex.roughnessMap,
    metalness: opts.metalness ?? 0.0,
    roughness: opts.roughness ?? 1.0,
    color: opts.color ?? 0xffffff,
    side: opts.side ?? THREE.FrontSide,
    envMapIntensity: opts.envMapIntensity ?? 1.0,
  });
  if (opts.transparent) { m.transparent = true; m.opacity = opts.opacity ?? 1; }
  if (opts.alphaTest) m.alphaTest = opts.alphaTest;
  if (opts.normalScale) m.normalScale.set(opts.normalScale, opts.normalScale);
  return m;
}

/** 预热：生成所有贴图（供加载进度使用） */
export const TEXTURE_JOBS = [
  ['法鲁红木墙板', texWoodRed],
  ['风化灰木', texWoodGrey],
  ['老木地板', texWoodFloor],
  ['毛石墙体', texStoneWall],
  ['灰泥墙面', texPlaster],
  ['锈蚀铁皮', texMetalRoof],
  ['松树树皮', texBarkPine],
  ['白桦树皮', texBarkBirch],
  ['花岗岩', texRock],
  ['湿泥地表', texMud],
  ['草地细节', texGrassGround],
  ['积雪', texSnow],
  ['干草', texHay],
  ['锈铁', texRust],
  ['脏玻璃', texGlass],
  ['针叶', texPineNeedles],
  ['秋叶', texAutumnLeaves],
  ['芦苇', texReeds],
];
