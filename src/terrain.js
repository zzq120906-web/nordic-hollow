import * as THREE from '../vendor/three.module.min.js';
import { pfbm, texMud, texGrassGround, texRock, texSnow } from './textures.js';
import { NOISE_GLSL } from './glsl.js';

/* =====================================================================
   地形：解析高度场 + 多层材质混合 + 遮罩烘焙
   ===================================================================== */

export const WORLD_SIZE = 260;
export const WATER_LEVEL = -0.38;
const HALF = WORLD_SIZE / 2;

/* 道路网：主路 / 次路（碎石） / 小径（土径）
   三种等级只影响宽度与下陷程度，其余（自动清草、贴合地形、无 z-fighting）一致 */
export const ROADS = [
  { // 0 主路：贯穿全图的老土路（原版）
    kind: 'main', w: 2.60,
    pts: [[-118, -96], [-96, -72], [-70, -52], [-46, -34], [-26, -16], [-12, -1],
      [2, 12], [18, 27], [40, 44], [66, 62], [92, 80]],
  },
  { // 1 次路：南环 —— 从主路分出，进废弃村庄（村庄街）
    kind: 'secondary', w: 1.95,
    pts: [[18, 27], [28, 38], [33, 48], [31, 58], [26, 66], [22, 72]],
  },
  { // 2 次路：东支 —— 主路向东，绕过水塘北岸去工业废弃区，同时接村庄北缘
    kind: 'secondary', w: 1.85,
    pts: [[40, 44], [62, 46], [70, 36], [70, 22], [66, 14], [64, 10]],
  },
  { // 3 次路：北支 —— 从主路拐向北面的地堡与森林营地
    kind: 'secondary', w: 1.85,
    pts: [[2, 12], [8, 4], [16, -6], [24, -18], [30, -28], [33.7, -31.2],
      [36, -42], [32, -52], [30, -58]],
  },
  { // 4 小径：农舍背后的小路，抄近道插进南环
    kind: 'trail', w: 1.15,
    pts: [[21, 13], [24.5, 22], [27, 30], [28, 38]],
  },
  { // 5 小径：营地 → 古墓外围
    kind: 'trail', w: 1.10,
    pts: [[30, -58], [40, -60], [46, -62]],
  },
  { // 6 次路：村庄第二条出入线（东侧），绕村一圈
    kind: 'secondary', w: 1.75,
    pts: [[40, 44], [46, 50], [42, 56], [34, 58], [29, 62]],
  },
  { // 7 小径：村庄后巷，把东侧路线和村庄街连成环
    kind: 'trail', w: 1.10,
    pts: [[22, 72], [32, 66], [40, 58], [46, 50]],
  },
];

const sstep = (e0, e1, x) => { const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

/** 到折线的距离 */
export function distToPolyline(x, z, pts) {
  let best = 1e9;
  for (let i = 0; i < pts.length - 1; i++) {
    const ax = pts[i][0], az = pts[i][1], bx = pts[i + 1][0], bz = pts[i + 1][1];
    const vx = bx - ax, vz = bz - az, wx = x - ax, wz = z - az;
    const L = vx * vx + vz * vz;
    let t = L > 0 ? (wx * vx + wz * vz) / L : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const dx = x - (ax + vx * t), dz = z - (az + vz * t);
    const d2 = dx * dx + dz * dz;
    if (d2 < best) best = d2;
  }
  return Math.sqrt(best);
}

/* 每条道路的包围盒（带宽度余量），避免每次调用都遍历全部线段 */
const ROAD_BOX = ROADS.map((r) => {
  let x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9;
  for (const p of r.pts) {
    if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0];
    if (p[1] < z0) z0 = p[1]; if (p[1] > z1) z1 = p[1];
  }
  const pad = r.w * 3.4;
  return { x0: x0 - pad, x1: x1 + pad, z0: z0 - pad, z1: z1 + pad };
});

/** 最近道路信息：{ d 距离, w 路面半宽尺度, kind 等级 } */
export function roadInfo(x, z) {
  let best = 1e9, bw = 2.6, kind = 'main';
  for (let i = 0; i < ROADS.length; i++) {
    const b = ROAD_BOX[i];
    if (x < b.x0 || x > b.x1 || z < b.z0 || z > b.z1) continue;
    const d = distToPolyline(x, z, ROADS[i].pts);
    if (d < best) { best = d; bw = ROADS[i].w; kind = ROADS[i].kind; }
  }
  return { d: best, w: bw, kind };
}

/** 溪流中心线 */export function creekX(z) {
  return -42 + 7.5 * Math.sin(z * 0.034 + 0.9) + 2.6 * Math.sin(z * 0.115 + 2.1);
}

/** 水池中心 */
export const POND = { x: 43, z: 31, r: 15.5 };
// 真正会积水的范围（与水面 shader 里的 mask 保持一致）：
// 溪流河道 + 水池 + 古墓边的小水洼；地堡基坑/坡道不算水（坑底是干的）。
export const WET_ZONES = [{ x: 43, z: 31, r: 19.5 }];
/** 溪流半宽（与 terrainBase 的挖槽宽度同源） */
export function creekHalfW(z) { return 6.2 + 1.8 * Math.sin(z * 0.06 + 1.7); }
export function inWaterZone(x, z) {
  // 地堡基坑 / 坡道：低于水面但是干坑，永远不算水（否则会套上水下滤镜）
  const bc = Math.cos(BUNKER.rot), bs = Math.sin(BUNKER.rot);
  const bdx = x - BUNKER.x, bdz = z - BUNKER.z;
  const blx = bdx * bc - bdz * bs, blz = bdx * bs + bdz * bc;
  if (Math.abs(blx) < BUNKER.hx + 1.2 && blz > BUNKER.z0 - 1.8 && blz < BUNKER.rampEnd + 1.5) return false;
  // 河道：中心线两侧一个半宽以内都算水域
  if (Math.abs(x - creekX(z)) < creekHalfW(z) * 1.05) return true;
  for (const w of WET_ZONES) if (Math.hypot(x - w.x, z - w.z) < w.r) return true;
  return false;
}

/** 古墓土丘中心 */
export const BARROW = { x: 57, z: -53, r: 10.5 };

/** 地堡（含下沉基坑 + 入口坡道沟）位置与朝向，terrain 与 world 共用 */
export const BUNKER = {
  x: 54, z: -47, rot: -0.86,
  hx: 3.25,            // 基坑半宽（局部 x）
  z0: 7.3, z1: 15.4,   // 基坑局部 z 范围
  depth: 3.45,         // 开挖深度
  rampX0: -3.35, rampX1: -0.75, rampEnd: 25.0,   // 入口坡道沟
};

/** 地面高度（米）：地形本体 + 地堡基坑开挖 */
export function terrainHeight(x, z) {
  let h = terrainBase(x, z);
  const c = Math.cos(BUNKER.rot), s = Math.sin(BUNKER.rot);
  const dx = x - BUNKER.x, dz = z - BUNKER.z;
  const lx = dx * c - dz * s;
  const lz = dx * s + dz * c;
  const bi = bunkerInfo();

  // 主基坑：平底
  if (Math.abs(lx) < BUNKER.hx + 1.0 && lz > BUNKER.z0 - 1.6 && lz < BUNKER.z1 + 0.4) {
    const kx = 1 - sstep(BUNKER.hx, BUNKER.hx + 0.9, Math.abs(lx));
    const kz = sstep(BUNKER.z0 - 1.05, BUNKER.z0 - 0.7, lz) * (1 - sstep(BUNKER.z1 - 0.1, BUNKER.z1 + 0.4, lz));
    const k = kx * kz;
    if (k > 0.001) h = h * (1 - k) + bi.floor * k;
  }
  // 入口坡道沟：从地面缓坡下到坑底
  if (lx > BUNKER.rampX0 - 0.9 && lx < BUNKER.rampX1 + 0.9 && lz > BUNKER.z1 - 1.2 && lz < BUNKER.rampEnd + 1.2) {
    const t = sstep(BUNKER.z1 - 0.6, BUNKER.rampEnd, lz);
    const target = bi.floor + (bi.out - bi.floor) * t;
    const mid = (BUNKER.rampX0 + BUNKER.rampX1) / 2;
    const kx = 1 - sstep((BUNKER.rampX1 - BUNKER.rampX0) / 2, (BUNKER.rampX1 - BUNKER.rampX0) / 2 + 0.8, Math.abs(lx - mid));
    const kt = 1 - sstep(BUNKER.rampEnd - 1.4, BUNKER.rampEnd, lz);
    const k = kx * kt;
    if (k > 0.001) h = h * (1 - k) + Math.min(h, target) * k;
  }
  // 村舍地坪：把房基周围抹平，门口不再被土坡埋住/堵住
  if (!padLevels) padInit();
  for (let i = 0; i < PADS.length; i++) {
    const p = PADS[i];
    const pc = Math.cos(p.rot), ps = Math.sin(p.rot);
    const px = x - p.x, pz = z - p.z;
    const lx2 = px * pc - pz * ps, lz2 = px * ps + pz * pc;
    const out = Math.max(Math.abs(lx2) - p.hw, Math.abs(lz2) - p.hd, 0);
    if (out > PAD_FEATHER) continue;
    const k = 1 - sstep(0.4, PAD_FEATHER, out);
    if (k > 0.001) h = h * (1 - k) + padLevels[i] * k;
  }
  return h;
}

/** 村舍地坪（用于把房基周围抹平） */
const PADS = [
  { x: 20.2, z: 60.0, rot: 1.32, hw: 3.4, hd: 2.8 },
  { x: 28.6, z: 68.6, rot: 2.52, hw: 3.1, hd: 2.6 },
  { x: 18.4, z: 73.4, rot: 2.24, hw: 3.2, hd: 2.7 },
];
const PAD_FEATHER = 2.9;
let padLevels = null;
function padInit() { padLevels = PADS.map((p) => terrainBase(p.x, p.z)); }

/** 未开挖的原始地面高度（用于把墙顶拉到地表） */
export function terrainNatural(x, z) { return terrainBase(x, z); }

/** 坡道处地表标高（world 用来摆侧墙） */
export function bunkerRampY(lz) {
  const bi = bunkerInfo();
  const t = sstep(BUNKER.z1 - 0.6, BUNKER.rampEnd, lz);
  return bi.floor + (bi.out - bi.floor) * t;
}

/** 基坑底 / 坡道外端地面标高 —— 取基坑范围地形最高点下挖，保证整坑平整，只算一次 */
let _bInfo = null;
export function bunkerInfo() {
  if (_bInfo) return _bInfo;
  const c = Math.cos(BUNKER.rot), s = Math.sin(BUNKER.rot);
  const toW = (lx, lz) => [BUNKER.x + lx * c + lz * s, BUNKER.z - lx * s + lz * c];
  let m = -1e9;
  for (let i = 0; i <= 4; i++) {
    for (let j = 0; j <= 4; j++) {
      const lx = -BUNKER.hx + (i / 4) * BUNKER.hx * 2;
      const lz = BUNKER.z0 - 0.4 + (j / 4) * (BUNKER.z1 - BUNKER.z0 + 0.5);
      const [wx, wz] = toW(lx, lz);
      const hh = terrainBase(wx, wz);
      if (hh > m) m = hh;
    }
  }
  // 坡道外端：取中线两点的自然地面
  let out = 0;
  const mid = (BUNKER.rampX0 + BUNKER.rampX1) / 2;
  for (const lz of [BUNKER.rampEnd - 3.0, BUNKER.rampEnd]) {
    const [wx, wz] = toW(mid, lz);
    out += terrainBase(wx, wz) / 2;
  }
  _bInfo = { floor: m - BUNKER.depth, out: Math.max(m - BUNKER.depth + 0.6, out + 0.1) };
  return _bInfo;
}

function terrainBase(x, z) {  // 大尺度丘陵
  let h = 7.9 * pfbm(x * 0.0125 + 13.7, z * 0.0125 - 4.2, 4, 4096, 0.5);
  h += 2.35 * pfbm(x * 0.041 - 7.1, z * 0.041 + 2.9, 3, 4096, 0.5);
  h += 0.5 * pfbm(x * 0.155 + 3.3, z * 0.155 - 8.8, 2, 4096, 0.5);

  // 外围山体（自然封闭地图，不出现方形边界）
  const ring = Math.max(Math.abs(x), Math.abs(z)) * 1.0 + Math.hypot(x, z) * 0.25;
  h += 16.0 * sstep(74, 132, ring);
  h += 3.0 * sstep(60, 100, ring) * pfbm(x * 0.03, z * 0.03, 3, 4096, 0.5);

  // 村庄台地
  const dV = Math.hypot(x, z + 2);
  const plateau = 1 - sstep(23, 45, dV);
  const flat = 1.25 + 0.30 * pfbm(x * 0.07 + 5, z * 0.07 - 3, 2, 4096, 0.5)
    - 0.05 * dV * 0.02;
  h = h * (1 - plateau * 0.94) + flat * (plateau * 0.94);

  // 溪流河道
  const cx = creekX(z);
  const halfW = 6.2 + 1.8 * Math.sin(z * 0.06 + 1.7);
  const dc = Math.abs(x - cx);
  const kc = sstep(0.0, 1.0, 1 - dc / halfW);
  if (kc > 0.001) {
    const bed = -1.75 + 0.30 * pfbm(x * 0.18, z * 0.18, 2, 4096, 0.5);
    h = h * (1 - kc * kc) + Math.min(h, bed) * (kc * kc);
    // 河岸轻微堆高（自然堤）
    h += 0.22 * Math.exp(-Math.pow((dc - halfW * 1.35) / 3.2, 2)) * (1 - kc);
  }

  // 水池
  const aP = Math.atan2(z - POND.z, x - POND.x);
  const pR = POND.r + 2.2 * Math.sin(aP * 2.7 + 1.1) + 1.4 * Math.sin(aP * 5.3);
  const dp = Math.hypot(x - POND.x, z - POND.z) / pR;
  const kp = 1 - sstep(0.30, 1.02, dp);
  if (kp > 0.001) {
    const bed = -2.15 + 0.35 * pfbm(x * 0.16 + 9, z * 0.16 + 4, 2, 4096, 0.5);
    h = h * (1 - kp * kp) + Math.min(h, bed) * (kp * kp);
    // 岸边浅滩
    h = h * (1 - (1 - sstep(0.85, 1.02, dp)) * 0.0);
  }

  // 古墓土丘
  const dB = Math.hypot(x - BARROW.x, z - BARROW.z);
  h += 4.6 * Math.exp(-Math.pow(dB / 9.5, 2.2)) * (1 - sstep(0.55, 0.95, dB / BARROW.r));

  // 道路：轻微下陷 + 平整（主路/次路/小径按各自宽度）
  const ri = roadInfo(x, z);
  if (ri.d < ri.w * 3.1) {
    const rw = 1 - sstep(ri.w * 0.80, ri.w * 2.7, ri.d);
    h -= 0.13 * rw;
    h += 0.05 * rw * pfbm(x * 0.9, z * 0.9, 2, 4096, 0.5);
  }

  /* 干燥岸线保护 —— 修"水悬在半空"的根因：
     西侧洼地的自然地面本来就低于水面（-1.0 左右），而水面遮罩只覆盖河道和池塘，
     于是水在遮罩边界被硬切一刀，看起来就是一张浮在干地上方的板子。
     这里把**水域范围以外**、低于水面的地面平滑抬到水面稍上方（只抬不削），
     水就真正贴着岸走；河道内侧（wet≈1）完全不动，河床还是 -1.75。 */
  {
    const wetC = 1 - sstep(0.86, 1.14, dc / Math.max(halfW, 0.001));
    const wetP = 1 - sstep(0.96, 1.30, dp);
    const wet = Math.max(wetC, wetP);
    const dry = WATER_LEVEL + 0.20;
    if (h < dry && wet < 0.999) {
      h += (dry - h) * (1 - wet) * 0.95;
    }
  }

  return h;
}

/** 解析法线（有限差分） */
export function terrainNormal(x, z, out = new THREE.Vector3()) {
  const e = 0.42;
  const hL = terrainHeight(x - e, z), hR = terrainHeight(x + e, z);
  const hD = terrainHeight(x, z - e), hU = terrainHeight(x, z + e);
  out.set(hL - hR, 2 * e, hD - hU).normalize();
  return out;
}

/* -------- 高度/坡度缓存网格（生成期加速） -------- */
let GRID = null;

/** 预采样高度与坡度：一次性算 N² 个高度，法线用邻点差分 */
export function buildTerrainGrid(N = 385) {
  const n = N + 1;
  const step = WORLD_SIZE / N;
  const h = new Float32Array(n * n);
  const slope = new Float32Array(n * n);
  for (let j = 0; j < n; j++) {
    const z = -HALF + j * step;
    for (let i = 0; i < n; i++) h[j * n + i] = terrainHeight(-HALF + i * step, z);
  }
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const i0 = i > 0 ? i - 1 : i, i1 = i < n - 1 ? i + 1 : i;
      const j0 = j > 0 ? j - 1 : j, j1 = j < n - 1 ? j + 1 : j;
      const dx = (h[j * n + i1] - h[j * n + i0]) / ((i1 - i0) * step || 1);
      const dz = (h[j1 * n + i] - h[j0 * n + i]) / ((j1 - j0) * step || 1);
      slope[j * n + i] = 1 - 1 / Math.hypot(dx, 1, dz);
    }
  }
  GRID = { n, N, step, h, slope };
  return GRID;
}

/** 网格插值取高度与坡度 */
export function gridHeight(x, z) {
  if (!GRID) return { h: terrainHeight(x, z), slope: 0 };
  const g = GRID;
  let fx = (x + HALF) / g.step, fz = (z + HALF) / g.step;
  fx = fx < 0 ? 0 : fx > g.N ? g.N : fx;
  fz = fz < 0 ? 0 : fz > g.N ? g.N : fz;
  const i = Math.min(g.N - 1, Math.floor(fx)), j = Math.min(g.N - 1, Math.floor(fz));
  const tx = fx - i, tz = fz - j;
  const o = j * g.n + i;
  const h = (g.h[o] * (1 - tx) + g.h[o + 1] * tx) * (1 - tz)
    + (g.h[o + g.n] * (1 - tx) + g.h[o + g.n + 1] * tx) * tz;
  const s = (g.slope[o] * (1 - tx) + g.slope[o + 1] * tx) * (1 - tz)
    + (g.slope[o + g.n] * (1 - tx) + g.slope[o + g.n + 1] * tx) * tz;
  return { h, slope: s };
}

/** 材质权重（JS 侧，用于遮罩烘焙与植被散布） */
export function surfaceWeights(x, z) {
  const gs = gridHeight(x, z);
  const h = gs.h;
  const slope = gs.slope;
  const _ri = roadInfo(x, z);
  const dRoad = _ri.d, dRoadW = _ri.w;

  // 泥：低洼、平缓、噪声斑块
  const lowWet = 1 - sstep(0.10, 1.55, h - WATER_LEVEL);
  let mud = (0.05 + 0.95 * sstep(0.60, 0.84, pfbm(x * 0.048 + 3, z * 0.048 - 2, 4, 4096) * 0.5 + 0.5))
    * (1 - sstep(0.16, 0.55, slope));
  mud = Math.max(mud * 0.85, lowWet * 0.9);
  const roadW = 1 - sstep(dRoadW * 0.55, dRoadW * 1.35, dRoad);
  mud = Math.max(mud, roadW);

  // 岩石：陡坡
  let rock = sstep(0.20, 0.52, slope) * (0.65 + 0.35 * pfbm(x * 0.12, z * 0.12, 2, 4096) * 0.5 + 0.175);

  // 积雪：高处、缓坡、北向
  let snow = sstep(9.5, 16.0, h) * (1 - sstep(0.22, 0.55, slope))
    * sstep(0.25, 0.75, pfbm(x * 0.028 + 11, z * 0.028 - 6, 3, 4096) * 0.5 + 0.5);
  snow = clamp(snow * 1.15, 0, 1);
  // 水边无雪
  snow *= sstep(0.4, 1.6, h - WATER_LEVEL);

  mud = clamp(mud, 0, 1); rock = clamp(rock, 0, 1); snow = clamp(snow, 0, 1);
  const sum = mud + rock + snow;
  if (sum > 0.92) { const k = 0.92 / sum; mud *= k; rock *= k; snow *= k; }
  const grass = clamp(1 - mud - rock - snow, 0, 1);
  return { h, slope, mud, rock, snow, grass, road: roadW, wet: clamp(lowWet * 0.8 + roadW * 0.10, 0, 1) };
}
const _tmpN = new THREE.Vector3();

/** 是否可放置植被/道具 */
export function isOpenGround(x, z, minH = 0.35) {
  const w = surfaceWeights(x, z);
  if (w.h < WATER_LEVEL + minH) return false;
  if (w.road > 0.25) return false;
  if (w.slope > 0.42) return false;
  return true;
}

/* =====================================================================
   地形网格 + 材质
   ===================================================================== */
export function createTerrain() {
  const N = 260;
  const verts = (N + 1) * (N + 1);
  const pos = new Float32Array(verts * 3);
  const nrm = new Float32Array(verts * 3);
  const uv = new Float32Array(verts * 2);
  const step = WORLD_SIZE / N;
  const ys = new Float32Array(verts);

  // 顶点高度：优先用预采样网格插值（无缓存时退回解析高度）
  for (let j = 0; j <= N; j++) {
    for (let i = 0; i <= N; i++) {
      const idx = j * (N + 1) + i;
      const x = -HALF + i * step;
      const z = -HALF + j * step;
      const y = GRID ? gridHeight(x, z).h : terrainHeight(x, z);
      ys[idx] = y;
      pos[idx * 3] = x; pos[idx * 3 + 1] = y; pos[idx * 3 + 2] = z;
      uv[idx * 2] = x / 8; uv[idx * 2 + 1] = z / 8;
    }
  }
  // 法线：高度数组差分（不重复采样地形函数）
  for (let j = 0; j <= N; j++) {
    for (let i = 0; i <= N; i++) {
      const idx = j * (N + 1) + i;
      const i0 = i > 0 ? i - 1 : i, i1 = i < N ? i + 1 : i;
      const j0 = j > 0 ? j - 1 : j, j1 = j < N ? j + 1 : j;
      const dx = (ys[j * (N + 1) + i1] - ys[j * (N + 1) + i0]) / ((i1 - i0) * step || 1);
      const dz = (ys[j1 * (N + 1) + i] - ys[j0 * (N + 1) + i]) / ((j1 - j0) * step || 1);
      const L = Math.hypot(dx, 1, dz) || 1;
      nrm[idx * 3] = -dx / L; nrm[idx * 3 + 1] = 1 / L; nrm[idx * 3 + 2] = -dz / L;
    }
  }
  const idxArr = new Uint32Array(N * N * 6);
  let p = 0;
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const a = j * (N + 1) + i, b = a + 1, c = a + (N + 1), d = c + 1;
      idxArr[p++] = a; idxArr[p++] = c; idxArr[p++] = b;
      idxArr[p++] = b; idxArr[p++] = c; idxArr[p++] = d;
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.setIndex(new THREE.BufferAttribute(idxArr, 1));
  geo.computeBoundingSphere();

  // ---- 遮罩贴图（R=mud G=rock B=snow A=road）----
  const MS = 256;
  const maskData = new Uint8Array(MS * MS * 4);
  for (let j = 0; j < MS; j++) {
    for (let i = 0; i < MS; i++) {
      const x = -HALF + (i + 0.5) / MS * WORLD_SIZE;
      const z = -HALF + (j + 0.5) / MS * WORLD_SIZE;
      const w = surfaceWeights(x, z);
      const k = (j * MS + i) * 4;
      maskData[k] = w.mud * 255;
      maskData[k + 1] = w.rock * 255;
      maskData[k + 2] = w.snow * 255;
      maskData[k + 3] = w.road * 255;
    }
  }
  const maskTex = new THREE.DataTexture(maskData, MS, MS, THREE.RGBAFormat, THREE.UnsignedByteType);
  maskTex.wrapS = maskTex.wrapT = THREE.ClampToEdgeWrapping;
  maskTex.magFilter = THREE.LinearFilter;
  maskTex.minFilter = THREE.LinearMipmapLinearFilter;
  maskTex.generateMipmaps = true;
  maskTex.needsUpdate = true;

  const mat = createTerrainMaterial(maskTex);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  mesh.castShadow = true;
  mesh.name = 'terrain';

  return { mesh, material: mat, maskTexture: maskTex, geometry: geo };
}

export function createTerrainMaterial(maskTex) {
  const tMud = texMud(), tGrass = texGrassGround(), tRock = texRock(), tSnow = texSnow();
  const mat = new THREE.MeshPhysicalMaterial({
    color: 0xffffff,
    roughness: 1.0,
    metalness: 0.0,
    dithering: true,
    envMapIntensity: 0.5,
    specularIntensity: 0.35,
  });
  mat.userData.uniforms = {
    uMask: { value: maskTex },
    uMud: { value: tMud.map },
    uMudN: { value: tMud.normalMap },
    uMudR: { value: tMud.roughnessMap },
    uGrass: { value: tGrass.map },
    uGrassN: { value: tGrass.normalMap },
    uGrassR: { value: tGrass.roughnessMap },
    uRock: { value: tRock.map },
    uRockN: { value: tRock.normalMap },
    uRockR: { value: tRock.roughnessMap },
    uSnow: { value: tSnow.map },
    uSnowN: { value: tSnow.normalMap },
    uSnowR: { value: tSnow.roughnessMap },
    uWaterY: { value: WATER_LEVEL },
    uWetness: { value: 0.6 },
    uDetailN: { value: 1.0 },
    uDbg: { value: 0.0 },
    uTime: { value: 0 },
  };
  const U = mat.userData.uniforms;

  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, U);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        varying vec3 vWPos; varying vec3 vWNrm;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
        vWNrm = normalize(mat3(modelMatrix) * objectNormal);`);

    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        varying vec3 vWPos; varying vec3 vWNrm;
        uniform sampler2D uMask, uMud, uMudN, uMudR, uGrass, uGrassN, uGrassR;
        uniform sampler2D uRock, uRockN, uRockR, uSnow, uSnowN, uSnowR;
        uniform float uWaterY, uWetness, uTime, uDetailN, uDbg;
        vec3 gAlb = vec3(1.0);
        ${NOISE_GLSL}
        vec4 terrainSplat(vec2 wxz, out float rough, out vec2 nxy, out vec4 wts){
          vec4 m = texture2D(uMask, wxz / ${WORLD_SIZE.toFixed(1)} + 0.5);
          // 细节扰动，打散贴图边界
          float d1 = tn_fbm(wxz * 0.55) - 0.5;
          float d2 = tn_fbm(wxz * 2.1 + 7.0) - 0.5;
          float mud   = clamp(m.r + d1 * 0.22 + d2 * 0.10, 0.0, 1.0);
          float rock  = clamp(m.g + d1 * 0.18 - d2 * 0.08, 0.0, 1.0);
          float snow  = clamp(m.b + d1 * 0.16, 0.0, 1.0);
          float grass = clamp(1.0 - mud - rock - snow, 0.0, 1.0);
          float sum = max(mud + rock + snow + grass, 0.0001);
          mud /= sum; rock /= sum; snow /= sum; grass /= sum;

          vec4 cMud   = texture2D(uMud,   wxz * 0.62);
          vec4 cGrass = texture2D(uGrass, wxz * 0.85);
          vec4 cRock  = texture2D(uRock,  wxz * 0.22);
          vec4 cSnow  = texture2D(uSnow,  wxz * 0.42);
          // 第二尺度的细节叠加（避免单层平铺感）
          cGrass.rgb *= 0.82 + 0.36 * texture2D(uGrass, wxz * 0.17).rgb;
          cMud.rgb   *= 0.85 + 0.30 * texture2D(uMud,   wxz * 0.06).rgb;
          cRock.rgb  *= 0.86 + 0.28 * texture2D(uRock,  wxz * 0.05).rgb;

          vec4 albedo = cMud * mud + cGrass * grass + cRock * rock + cSnow * snow;
          // 泥地被太阳直射时容易曝成白片：压暗一档，并让车辙/路面更沉
          albedo.rgb *= mix(1.0, 0.86, mud * 0.85);
          // 土路：在泥地贴图上做"被踩实的干土"提亮，保持贴图连续性，不再刷一条平滑色带
          float roadW = clamp(m.a, 0.0, 1.0);
          vec3 roadTint = albedo.rgb * vec3(1.22, 1.12, 1.02)
            * (0.85 + 0.42 * texture2D(uMud, wxz * 2.6).r);
          albedo.rgb = mix(albedo.rgb, roadTint, roadW * 0.85);
          vec2 nMud = texture2D(uMudN, wxz * 0.62).xy * 2.0 - 1.0;
          vec2 nGr  = texture2D(uGrassN, wxz * 0.85).xy * 2.0 - 1.0;
          vec2 nRk  = texture2D(uRockN, wxz * 0.22).xy * 2.0 - 1.0;
          vec2 nSn  = texture2D(uSnowN, wxz * 0.42).xy * 2.0 - 1.0;
          nxy = nMud * mud + nGr * grass + nRk * rock + nSn * snow;
          // 高频细节法线：近处地面出现细碎起伏（泥壳、砾石、草根）
          vec2 nMud2 = texture2D(uMudN, wxz * 3.15).xy * 2.0 - 1.0;
          vec2 nRk2 = texture2D(uRockN, wxz * 1.35 + 11.0).xy * 2.0 - 1.0;
          vec2 nGr2 = texture2D(uGrassN, wxz * 2.45 + 23.0).xy * 2.0 - 1.0;
          nxy += (nMud2 * mud + nRk2 * rock + nGr2 * grass) * 0.55;
          float rMud = texture2D(uMudR, wxz * 0.62).g;
          float rGr  = texture2D(uGrassR, wxz * 0.85).g;
          float rRk  = texture2D(uRockR, wxz * 0.22).g;
          float rSn  = texture2D(uSnowR, wxz * 0.42).g;
          rough = rMud * mud + rGr * grass + rRk * rock + rSn * snow;
          wts = vec4(mud, grass, rock, snow);

          // 潮湿：靠近水面/水坑的位置变光滑，局部积水
          float wet = smoothstep(2.30, 0.05, vWPos.y - uWaterY) * uWetness;
          // 水线附近一条明显的"湿泥圈"：把岸线压暗，水面才不会看着像浮在草皮上的板子
          float wetEdge = smoothstep(0.75, 0.02, vWPos.y - uWaterY) * uWetness;
          float puddle = smoothstep(0.62, 0.78, tn_fbm(wxz * 0.42 + 3.1) * 0.8 + 0.1)
                       * smoothstep(0.9, 0.25, vWPos.y - uWaterY) * uWetness;
          wet = max(wet, puddle * 0.85);
          albedo.rgb *= mix(1.0, 0.82, wet * 0.80);
          albedo.rgb *= mix(1.0, 0.60, wetEdge * 0.90);
          rough = mix(rough, 0.80, clamp(wet, 0.0, 1.0));
          return vec4(albedo.rgb, clamp(wet, 0.0, 1.0));
        }`)
      .replace('#include <map_fragment>', `
        float tRough; vec2 tN; vec4 tW;
        float tWet0;
        {
          vec4 sp = terrainSplat(vWPos.xz, tRough, tN, tW);
          diffuseColor.rgb *= sp.rgb;
          gAlb = diffuseColor.rgb;
          tWet0 = sp.a;
          if (uDbg > 0.5 && uDbg < 1.5) diffuseColor.rgb = vec3(tW.r);
          else if (uDbg > 1.5 && uDbg < 2.5) diffuseColor.rgb = vec3(tW.g);
          else if (uDbg > 2.5 && uDbg < 3.5) diffuseColor.rgb = vec3(tW.b);
          else if (uDbg > 3.5 && uDbg < 4.5) diffuseColor.rgb = vec3(1.0 - tW.r - tW.g - tW.b);
          else if (uDbg > 4.5 && uDbg < 5.5) diffuseColor.rgb = sp.rgb;
          else if (uDbg > 5.5) diffuseColor.rgb = vec3(tRough);
        }`)
      .replace('#include <roughnessmap_fragment>', `
        float roughnessFactor = clamp(tRough, 0.80, 1.0);`)
      .replace('#include <normal_fragment_maps>', `
        {
          vec3 geoN = normalize(vWNrm);
          vec3 T = normalize(vec3(1.0, 0.0, 0.0) - geoN * geoN.x + vec3(0.0001));
          vec3 B = normalize(cross(geoN, T));
          // 远处高频细节法线会在像素间剧烈跳变 => 屏幕颗粒闪烁，按距离淡出
          float dNfade = 1.0 - smoothstep(14.0, 62.0, length(vViewPosition));
          vec3 wn = normalize(geoN + (T * tN.x + B * tN.y) * 0.85 * uDetailN * dNfade);
          normal = normalize((viewMatrix * vec4(wn, 0.0)).xyz);
        }`)
      .replace('#include <dithering_fragment>', `
        #include <dithering_fragment>
        if (uDbg > 6.5 && uDbg < 7.5) gl_FragColor = vec4(gAlb, 1.0);`);
  };
  mat.customProgramCacheKey = () => 'terrain-splat-v1';
  return mat;
}

