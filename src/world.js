import * as THREE from '../vendor/three.module.min.js';
import {
  terrainHeight, terrainNormal, WATER_LEVEL, WORLD_SIZE, surfaceWeights,
  isOpenGround, POND, BARROW, BUNKER, bunkerInfo, bunkerRampY, terrainNatural,
} from './terrain.js';
import { triMaterial, plainMaterial } from './materials.js';
import { Batch, boxMatrix, mergeGeos, mulberry32, pick } from './utils.js';
import { makePine, makeBirch, makeDeadTree, makeRockGeo, GrassField, Reeds } from './vegetation.js';
import { createWaterMaterial } from './sdf.js';

/* =====================================================================
   世界构建：北欧荒村 + 破碎建筑 + 古墓 + 植被 + 水面
   ===================================================================== */

const UNIT_BOX = new THREE.BoxGeometry(1, 1, 1);

/** 局部坐标系（绕 Y 轴旋转） */
class Frame {
  constructor(x, y, z, rot = 0) {
    this.x = x; this.y = y; this.z = z; this.rot = rot;
    this.c = Math.cos(rot); this.s = Math.sin(rot);
  }
  wx(lx, lz) { return this.x + lx * this.c + lz * this.s; }
  wz(lx, lz) { return this.z - lx * this.s + lz * this.c; }
  wy(ly) { return this.y + ly; }
}

export class World {
  constructor(scene, sdf, quality, sky) {
    this.scene = scene;
    this.sdf = sdf;
    this.q = quality;
    this.sky = sky;
    this.colliders = [];
    this.footprints = [];
    this.underground = [];       // 有顶的地下空间：走廊 / 主室
    this.wireSegs = [];          // 电线在 XZ 上的投影线段，用于树木避让
    this.polePts = [];           // 电线杆位置
    this.batches = new Map();
    this.rng = mulberry32(424242);
    this.root = new THREE.Group();
    this.root.name = 'world';
    scene.add(this.root);
    this.mats = {};
    this.spawn = new THREE.Vector3(-4, 0, 1);
    this.spawnYaw = 0.86;
  }

  /* -------- 材质 -------- */
  initMaterials() {
    const M = this.mats;
    M.red = triMaterial('woodRed', 0.52, { roughness: 1.0, normalStrength: 1.0 });
    M.grey = triMaterial('woodGrey', 0.6, { roughness: 1.0 });
    M.greyDark = triMaterial('woodGrey', 0.5, { color: 0x9d968c, roughness: 1.0 });
    M.floor = new THREE.MeshStandardMaterial({ color: 0x3b342c, roughness: 1.0, metalness: 0.0 });
    M.stone = triMaterial('stone', 0.30, { roughness: 1.0, color: 0xa39d92 });
    M.plinth = triMaterial('stone', 0.42, { roughness: 1.0, color: 0x6f6a61 });
    M.stoneBig = triMaterial('stone', 0.16, { roughness: 1.0 });
    M.plaster = triMaterial('plaster', 0.34, { roughness: 0.95 });
    M.roofRust = triMaterial('roof', 0.42, { roughness: 0.85, metalness: 0.25 });
    M.roofTile = triMaterial('roof', 0.70, { roughness: 0.9, metalness: 0.15, color: 0x6d7076 });
    M.bark = triMaterial('barkPine', 0.9, { roughness: 1.0 });
    M.birch = triMaterial('barkBirch', 0.30, { roughness: 0.9 });
    M.rock = triMaterial('rock', 0.40, { roughness: 1.0 });
    M.rockBig = triMaterial('rock', 0.22, { roughness: 1.0 });
    M.hay = triMaterial('hay', 0.85, { roughness: 1.0, color: 0xd8c48a });
    M.rust = triMaterial('rust', 0.7, { roughness: 0.9, metalness: 0.4 });
    M.needles = new THREE.MeshStandardMaterial({ color: 0x2b3a24, roughness: 0.95, metalness: 0.0, side: THREE.DoubleSide, flatShading: false });
    M.pineCards = plainMaterial('needles', { side: THREE.DoubleSide, alphaTest: 0.28, roughness: 0.95, color: 0x9fbb78 });
    M.leaves = plainMaterial('leavesGreen', { side: THREE.DoubleSide, alphaTest: 0.20, roughness: 0.90, color: 0xd6e6bd });
    M.glass = new THREE.MeshStandardMaterial({
      color: 0x9db4c2, roughness: 0.10, metalness: 0.0, transparent: true, opacity: 0.50,
      side: THREE.DoubleSide, depthWrite: false, emissive: 0x22303c, emissiveIntensity: 1.0,
    });
    M.dark = new THREE.MeshStandardMaterial({ color: 0x0a0a0c, roughness: 0.9 });
    M.frameWood = triMaterial('woodGrey', 0.5, { roughness: 1.0, color: 0x7b6f60 });
    M.concrete = triMaterial('plaster', 0.22, { roughness: 0.96, color: 0x8b8c88 });
    M.concreteDark = triMaterial('plaster', 0.30, { roughness: 0.98, color: 0x63645f });
  }

  /* -------- 基础构件 -------- */
  batch(mat, name) {
    const key = name || mat.uuid;
    if (!this.batches.has(key)) this.batches.set(key, new Batch(UNIT_BOX, mat, { castShadow: true, receiveShadow: true, color: true }));
    return this.batches.get(key);
  }

  /** 立方体（局部坐标，sx/sy/sz 为完整尺寸） */
  box(f, mat, lx, ly, lz, sx, sy, sz, opts = {}) {
    const b = this.batch(mat, opts.batch);
    const wx = f.wx(lx, lz), wz = f.wz(lx, lz), wy = f.wy(ly);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(opts.rx || 0, f.rot + (opts.ry || 0), opts.rz || 0, 'YXZ'));
    m.compose(new THREE.Vector3(wx, wy, wz), q, new THREE.Vector3(sx, sy, sz));
    b.add(m, opts.color);
    if (opts.collide !== false) {
      this.colliders.push({
        cx: wx, cz: wz, yaw: f.rot + (opts.ry || 0),
        hx: sx / 2, hz: sz / 2,
        minY: wy - sy / 2, maxY: wy + sy / 2,
        step: opts.step !== false,
      });
    }
    if (opts.sdf !== false) {
      this.sdf.addBox(wx, wy, wz, sx / 2, sy / 2, sz / 2, f.rot + (opts.ry || 0), opts.sdfColor ?? 0x8a8378);
    }
    return this;
  }

  /** 只做视觉，不参与碰撞/SDF */
  vis(f, mat, lx, ly, lz, sx, sy, sz, opts = {}) {
    return this.box(f, mat, lx, ly, lz, sx, sy, sz, { ...opts, collide: false, sdf: false });
  }

  /**
   * 沿建筑外圈铺一圈"散石基础"：每块石头按所在位置的地面高度摆放，
   * 坡地上建筑底边不再露出一圈"悬空的黑缝"。
   */
  footing(f, hw, hd, opts = {}) {
    const M = this.mats;
    const mat = opts.mat || M.stone;
    const step = opts.step || 0.85;
    const outc = opts.out ?? 0.34;         // 向外突出
    const hgt = opts.h ?? 0.5;             // 露出高度
    const rng = this.rng;
    const put = (lx, lz, yaw) => {
      const wx = f.wx(lx, lz), wz = f.wz(lx, lz);
      const gy = terrainHeight(wx, wz);
      const ly = gy - f.y + hgt * 0.5 - 0.08;
      this.vis(f, mat, lx, ly, lz, step * (0.92 + rng() * 0.2), hgt, outc,
        { ry: yaw + (rng() - 0.5) * 0.12, sdfColor: 0x6f6a61 });
    };
    const nx = Math.max(2, Math.round((hw * 2) / step));
    const nz = Math.max(2, Math.round((hd * 2) / step));
    for (let i = 0; i <= nx; i++) {
      const lx = -hw + (i / nx) * hw * 2;
      put(lx, -hd - outc * 0.35, 0);
      put(lx, hd + outc * 0.35, 0);
    }
    for (let i = 1; i < nz; i++) {
      const lz = -hd + (i / nz) * hd * 2;
      put(-hw - outc * 0.35, lz, Math.PI / 2);
      put(hw + outc * 0.35, lz, Math.PI / 2);
    }
  }

  /** 碰撞体（不可见） */
  collider(cx, cy, cz, hx, hy, hz, yaw = 0) {
    this.colliders.push({ cx, cz, yaw, hx, hz, minY: cy - hy, maxY: cy + hy, step: true });
  }

  /* -------- 木板墙（横向企口板 / 带破损与开口） -------- */
  plankWall(f, o) {
    // o: {axis:'x'|'z', line, from, to, height, thick, mat, base, openings:[{u,v,w,h}], breakage}
    const { axis, line, from, to, height, thick, mat, base = 0.0 } = o;
    const openings = (o.openings || []).slice().sort((a, b) => a.u - b.u);
    const brk = o.breakage ?? 0.1;
    const rng = this.rng;
    // 每段 2.0~2.6m，段内板条连续，接缝落在世界坐标上不可见
    const n = Math.max(1, Math.round((to - from) / 2.3));
    const step = (to - from) / n;
    for (let i = 0; i < n; i++) {
      const u0 = from + i * step, u1 = u0 + step, uc = (u0 + u1) / 2;
      // 竖直方向的实体段（扣除门窗开口）
      let segs = [[base, base + height]];
      for (const op of openings) {
        const a = op.u - op.w / 2, b = op.u + op.w / 2;
        if (uc < a || uc > b) continue;
        const vb = base + op.v - op.h / 2, vt = base + op.v + op.h / 2;
        const next = [];
        for (const [s0, s1] of segs) {
          if (vt <= s0 || vb >= s1) { next.push([s0, s1]); continue; }
          if (vb > s0) next.push([s0, vb]);
          if (vt < s1) next.push([vt, s1]);
        }
        segs = next;
      }
      // 破损：整段缺失 / 顶边参差 / 中部破洞
      if (rng() < brk * 0.55) continue;
      segs = segs.map(([s0, s1]) => {
        let top = s1;
        if (top > base + height - 0.05 && rng() < brk * 3.2) top = s0 + (top - s0) * (0.45 + rng() * 0.5);
        return [s0, top];
      });
      for (const [s0, s1] of segs) {
        if (s1 - s0 < 0.14) continue;
        const shade = 0.88 + rng() * 0.24;
        const col = new THREE.Color(shade, shade * (0.97 + rng() * 0.04), shade * (0.95 + rng() * 0.06));
        const cu = uc, h = s1 - s0, cy = (s0 + s1) / 2;
        if (axis === 'x') {
          this.box(f, mat, cu, cy, line, step * 1.002, h, thick, { collide: false, sdf: false, color: col });
          // 掉落的窄条（残破感）
          if (rng() < brk * 2.0) {
            this.box(f, mat, cu + (rng() - 0.5) * step * 0.8, s1 + 0.12, line,
              step * (0.15 + rng() * 0.25), 0.26 + rng() * 0.5, thick, { collide: false, sdf: false, color: col });
          }
        } else {
          this.box(f, mat, line, cy, cu, thick, h, step * 1.002, { collide: false, sdf: false, color: col });
          if (rng() < brk * 2.0) {
            this.box(f, mat, line, s1 + 0.12, cu + (rng() - 0.5) * step * 0.8,
              thick, 0.26 + rng() * 0.5, step * (0.15 + rng() * 0.25), { collide: false, sdf: false, color: col });
          }
        }
      }
    }
    // 碰撞 + SDF：整片墙（开口处挖空）
    let cursor = from;
    const segs = [];
    if (!openings.length) segs.push([from, to]);
    else {
      for (const op of openings) {
        const a = op.u - op.w / 2, b = op.u + op.w / 2;
        if (a > cursor) segs.push([cursor, a]);
        cursor = Math.max(cursor, b);
      }
      if (cursor < to) segs.push([cursor, to]);
    }
    for (const [a, b] of segs) {
      const cu = (a + b) / 2, w = b - a;
      if (axis === 'x') {
        this.collider(f.wx(cu, line), f.wy(base + height / 2), f.wz(cu, line), w / 2, height / 2, thick / 2, f.rot);
        this.sdf.addBox(f.wx(cu, line), f.wy(base + height / 2), f.wz(cu, line), w / 2, height / 2, (thick + 0.1) / 2, f.rot, o.sdfColor ?? 0x7a5a4a);
      } else {
        this.collider(f.wx(line, cu), f.wy(base + height / 2), f.wz(line, cu), thick / 2, height / 2, w / 2, f.rot);
        this.sdf.addBox(f.wx(line, cu), f.wy(base + height / 2), f.wz(line, cu), (thick + 0.1) / 2, height / 2, w / 2, f.rot, o.sdfColor ?? 0x7a5a4a);
      }
    }
    for (const op of openings) {
      // 开口上方 / 下方的碰撞与 SDF
      const topH = base + height - (op.v + op.h / 2);
      if (topH > 0.1) {
        if (axis === 'x') {
          this.collider(f.wx(op.u, line), f.wy(op.v + op.h / 2 + topH / 2), f.wz(op.u, line), op.w / 2, topH / 2, thick / 2, f.rot);
          this.sdf.addBox(f.wx(op.u, line), f.wy(op.v + op.h / 2 + topH / 2), f.wz(op.u, line), op.w / 2, topH / 2, (thick + 0.1) / 2, f.rot, 0x7a5a4a);
        } else {
          this.collider(f.wx(line, op.u), f.wy(op.v + op.h / 2 + topH / 2), f.wz(line, op.u), thick / 2, topH / 2, op.w / 2, f.rot);
          this.sdf.addBox(f.wx(line, op.u), f.wy(op.v + op.h / 2 + topH / 2), f.wz(line, op.u), (thick + 0.1) / 2, topH / 2, op.w / 2, f.rot, 0x7a5a4a);
        }
      }
    }
  }

  /** 实心墙（抹灰、石墙） */
  solidWall(f, mat, axis, line, from, to, base, height, thick, opts = {}) {
    const cu = (from + to) / 2, w = to - from;
    if (axis === 'x') {
      this.box(f, mat, cu, base + height / 2, line, w, height, thick, { ...opts });
    } else {
      this.box(f, mat, line, base + height / 2, cu, thick, height, w, { ...opts });
    }
  }

  /** 窗框 + 玻璃 + 暗室 */
  windowUnit(f, axis, line, u, base, w, h, opts = {}) {
    const fr = 0.10;
    // 窗框/门框用深色旧木，白色灰泥框在白墙上根本看不见
    const mat = opts.frameMat || this.mats.frameWood;
    const t = opts.thick || 0.26;
    // 框：上下横档 + 左右立梃 + 中竖档
    if (axis === 'x') {
      this.vis(f, mat, u, base + h + fr / 2, line, w + fr * 2, fr, t + 0.10);
      this.vis(f, mat, u, base - fr / 2, line, w + fr * 2, fr, t + 0.10);
      this.vis(f, mat, u - w / 2 - fr / 2, base + h / 2, line, fr, h, t + 0.10);
      this.vis(f, mat, u + w / 2 + fr / 2, base + h / 2, line, fr, h, t + 0.10);
      this.vis(f, mat, u, base + h / 2, line, fr * 0.55, h, t * 0.5);
      // 窗台（外挑）
      this.vis(f, this.mats.stone, u, base - fr, line, w + fr * 3.0, 0.09, t + 0.30);
    } else {
      this.vis(f, mat, line, base + h + fr / 2, u, t + 0.10, fr, w + fr * 2);
      this.vis(f, mat, line, base - fr / 2, u, t + 0.10, fr, w + fr * 2);
      this.vis(f, mat, line, base + h / 2, u - w / 2 - fr / 2, t + 0.10, h, fr);
      this.vis(f, mat, line, base + h / 2, u + w / 2 + fr / 2, t + 0.10, h, fr);
      this.vis(f, mat, line, base + h / 2, u, t * 0.5, h, fr * 0.55);
      this.vis(f, this.mats.stone, line, base - fr, u, t + 0.30, 0.09, w + fr * 3.0);
    }
    // 玻璃（部分破损）
    if (!opts.broken) {
      const gm = this.mats.glass;
      if (axis === 'x') {
        this.vis(f, gm, u, base + h / 2, line, w, h, 0.02);
      } else {
        this.vis(f, gm, line, base + h / 2, u, 0.02, h, w);
      }
    }
  }

  /* =====================================================================
     谷仓（法鲁红木仓）
     ===================================================================== */
  buildBarn(px, pz, rot) {
    const gy = terrainHeight(px, pz);
    const f = new Frame(px, gy, pz, rot);
    const M = this.mats;
    const W = 16, D = 9, wallH = 3.95, ridgeH = 7.15;
    this.footprints.push({ x: px, z: pz, r: 12 });

    // 石基（向下加厚埋入地面，坡地上不会露出悬空空隙）
    this.box(f, M.plinth, 0, -1.05, 0, W + 0.7, 2.7, D + 0.7, { sdfColor: 0x5a5750 });
    // 外圈散石基础：跟随地形起伏，坡地上的建筑不再"悬空"
    this.footing(f, W / 2 + 0.35, D / 2 + 0.35, { h: 0.55 });
    // 地板
    this.vis(f, M.floor, 0, 0.42, 0, W - 0.2, 0.10, D - 0.2);

    // 四面墙
    const doorOpening = { u: 0, v: 1.55, w: 3.1, h: 3.0 };
    this.plankWall(f, { axis: 'x', line: -D / 2, from: -W / 2, to: W / 2, height: wallH, thick: 0.075, mat: M.red, base: 0.30, breakage: 0.09, sdfColor: 0x8a4a3c });
    this.plankWall(f, { axis: 'x', line: D / 2, from: -W / 2, to: W / 2, height: wallH, thick: 0.075, mat: M.red, base: 0.30, breakage: 0.13, sdfColor: 0x8a4a3c });
    // 东山墙（带大门）
    this.plankWall(f, { axis: 'z', line: W / 2, from: -D / 2, to: D / 2, height: wallH, thick: 0.075, mat: M.red, base: 0.30, breakage: 0.06, openings: [doorOpening], sdfColor: 0x8a4a3c });
    this.plankWall(f, { axis: 'z', line: -W / 2, from: -D / 2, to: D / 2, height: wallH, thick: 0.075, mat: M.red, base: 0.30, breakage: 0.16, sdfColor: 0x8a4a3c });

    // 山墙上部三角（跟随坡度，底部与墙顶严丝合缝）
    const gableBase = 0.30 + wallH;
    for (const sx of [-1, 1]) {
      const n = 26;
      for (let i = 0; i < n; i++) {
        const u = -D / 2 + (i + 0.5) * (D / n);
        const hh = (ridgeH - gableBase) * (1 - Math.abs(u) / (D / 2));
        if (hh < 0.06) continue;
        const col = 0.9 + this.rng() * 0.15;
        this.box(f, M.red, sx * W / 2, gableBase + hh / 2, u, 0.075, hh, (D / n) * 1.02,
          { collide: false, sdf: false, color: new THREE.Color(col, col * 0.95, col * 0.92) });
      }
      // 山墙碰撞 + SDF（三角形近似为两层盒）
      const gh = ridgeH - gableBase;
      this.collider(f.wx(sx * W / 2, 0), f.wy(gableBase + gh * 0.5), f.wz(sx * W / 2, 0), 0.06, gh * 0.5, D / 2 * 0.62, f.rot);
      this.sdf.addBox(f.wx(sx * W / 2, 0), f.wy(gableBase + gh * 0.5), f.wz(sx * W / 2, 0), 0.06, gh * 0.5, D / 2 * 0.62, f.rot, 0x8a4a3c);
    }

    // 角柱 + 上下横梁
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      this.box(f, M.greyDark, sx * W / 2, 0.30 + wallH / 2, sz * D / 2, 0.22, wallH, 0.22, { collide: false, sdf: false });
    }
    this.box(f, M.greyDark, 0, 0.42, -D / 2, W, 0.16, 0.12, { collide: false, sdf: false });
    this.box(f, M.greyDark, 0, 0.42, D / 2, W, 0.16, 0.12, { collide: false, sdf: false });

    // 屋顶：两坡瓦楞铁皮，整片铺装 + 局部塌陷缺口
    const eaveY = wallH + 0.30, eaveZ = D / 2 + 0.55;
    const slopeLen = Math.hypot(eaveZ, ridgeH - eaveY);
    const ang = Math.atan2(ridgeH - eaveY, eaveZ);
    const panels = 8;
    for (const side of [-1, 1]) {
      // 屋面板底衬（浅色旧木板，破洞处看到的是木板而不是黑洞）
      this.box(f, M.grey, 0, (eaveY + ridgeH) / 2 - 0.13, side * eaveZ / 2,
        W + 0.06, 0.06, slopeLen * 1.01, { rx: side * ang, collide: false, sdf: false });
      for (let i = 0; i < panels; i++) {
        const x = -W / 2 + (i + 0.5) * (W / panels);
        // 破洞：一处塌陷（只缺一格，保持可读）
        const holeT = side > 0 && Math.abs(x - 4.0) < 0.6;
        if (holeT && this.rng() < 0.7) continue;
        // 少量缺失的瓦楞条 + 轻微下陷（不改平面位置，避免出现悬空板材）
        if (this.rng() < 0.015) continue;
        const sag = this.rng() < 0.18 ? -0.02 - this.rng() * 0.02 : 0;
        this.box(f, M.roofRust, x, (eaveY + ridgeH) / 2 + sag, side * eaveZ / 2,
          W / panels * 1.02, 0.05, slopeLen,
          {
            rx: side * ang,
            collide: false, sdf: false,
          });
      }
      // 椽子（结构可见，从下方能看到）
      for (let i = 0; i <= 8; i++) {
        const x = -W / 2 + i * (W / 8);
        this.box(f, M.grey, x, (eaveY + ridgeH) / 2 - 0.10, side * eaveZ / 2,
          0.075, 0.15, slopeLen * 0.98, { rx: side * ang, collide: false, sdf: false });
      }
      // 屋顶碰撞（斜面用平面近似：只挡住行走）
      this.sdf.addBox(f.wx(0, side * eaveZ * 0.5), f.wy((eaveY + ridgeH) / 2), f.wz(0, side * eaveZ * 0.5),
        W / 2, 0.16, slopeLen * 0.5, f.rot, 0x4a3a30);
    }
    // 脊梁
    this.box(f, M.greyDark, 0, ridgeH, 0, W + 0.3, 0.22, 0.24, { collide: false, sdf: false });

    // 大门框 + 半开的门扇
    this.box(f, M.greyDark, W / 2, 0.30 + 1.55, -1.62, 0.30, 3.1, 0.16, { collide: false, sdf: false });
    this.box(f, M.greyDark, W / 2, 0.30 + 1.55, 1.62, 0.30, 3.1, 0.16, { collide: false, sdf: false });
    this.box(f, M.greyDark, W / 2, 0.30 + 3.06, 0, 0.30, 0.20, 3.4, { collide: false, sdf: false });
    this.box(f, M.grey, W / 2 - 1.2, 0.30 + 1.5, 2.0, 0.05, 2.9, 2.6, { ry: 1.05, collide: false, sdf: false });

    // 内部：草料楼板（半侧）
    this.vis(f, M.floor, -W / 4, 3.35, -D / 4 - 0.2, W / 2 - 0.3, 0.09, D / 2 - 0.4);
    for (let i = 0; i < 4; i++) {
      this.box(f, M.greyDark, -W / 2 + 1.6 + i * 3.6, 3.15, -D / 2 + 0.35, 0.16, 0.24, D / 2, { collide: false, sdf: false });
    }
    // 草料楼栏杆
    for (let i = 0; i < 6; i++) {
      this.box(f, M.grey, -W / 2 + 1.2 + i * 1.25, 3.9, -0.2, 0.08, 1.0, 0.08, { collide: false, sdf: false });
    }
    this.box(f, M.grey, -W / 2 + 4.5, 4.4, -0.2, 6.6, 0.08, 0.10, { collide: false, sdf: false });

    // 梯子（底端落在室内地板上，不再从楼板下面穿出来）
    for (const sx of [-0.35, 0.35]) {
      this.box(f, M.grey, -W / 2 + 1.1, 2.08, 1.4 + sx, 0.06, 3.3, 0.06, { collide: false, sdf: false });
    }
    for (let i = 0; i < 7; i++) {
      this.box(f, M.grey, -W / 2 + 1.1, 0.62 + i * 0.43, 1.4, 0.07, 0.05, 0.72, { collide: false, sdf: false });
    }
    // 梯子实体：真人不能从梯子里穿过去
    this.collider(f.wx(-W / 2 + 1.1, 1.4), f.wy(2.05), f.wz(-W / 2 + 1.1, 1.4), 0.18, 1.62, 0.42, f.rot);

    // 内部杂物
    this.hayBale(f, 3.2, 0.30, -3.0, 0.4, 1.0);
    this.hayBale(f, 4.4, 0.30, -3.4, 1.2, 1.1);
    this.hayBale(f, 3.6, 1.35, -3.2, 0.8, 0.9);
    this.crate(f, 5.6, 0.30, 2.6, 0.75, 0.5);
    this.crate(f, 5.2, 0.90, 2.2, 0.55, 0.6);
    for (let i = 0; i < 5; i++) {
      this.box(f, M.grey, -2 + this.rng() * 6, 0.36, -1 + this.rng() * 4,
        1.6 + this.rng(), 0.05, 0.18, { ry: this.rng() * 3, collide: false, sdf: false });
    }
    // 内部梁柱（真人撞不过去）
    for (const x of [-W / 2 + 2.5, 0, W / 2 - 2.5]) {
      for (const z of [-D / 2 + 0.6, D / 2 - 0.6]) {
        this.box(f, M.greyDark, x, 0.30 + wallH / 2, z, 0.20, wallH, 0.20, { collide: true, sdf: false });
      }
    }
    return f;
  }

  /* =====================================================================
     农舍（灰白抹灰）
     ===================================================================== */
  buildFarmhouse(px, pz, rot) {
    const gy = terrainHeight(px, pz);
    const f = new Frame(px, gy, pz, rot);
    const M = this.mats;
    const W = 11.5, D = 8.2, wallH = 5.9, ridgeH = 9.0;
    this.footprints.push({ x: px, z: pz, r: 10 });

    this.box(f, M.plinth, 0, -1.00, 0, W + 0.6, 2.5, D + 0.6, { sdfColor: 0x605c54 });
    this.footing(f, W / 2 + 0.30, D / 2 + 0.30, { h: 0.5 });
    this.vis(f, M.floor, 0, 0.40, 0, W - 0.5, 0.12, D - 0.5);

    const door = { u: -1.2, v: 1.30, w: 1.15, h: 2.35 };
    const winsFront = [
      { u: -3.9, v: 1.65, w: 1.0, h: 1.35 },
      { u: 1.4, v: 1.65, w: 1.0, h: 1.35 },
      { u: 3.9, v: 1.65, w: 1.0, h: 1.35 },
      { u: -3.9, v: 4.25, w: 1.0, h: 1.2 },
      { u: -1.2, v: 4.25, w: 1.0, h: 1.2 },
      { u: 1.4, v: 4.25, w: 1.0, h: 1.2 },
      { u: 3.9, v: 4.25, w: 1.0, h: 1.2 },
    ];
    // 前墙（有门窗开口）
    this.masonryWall(f, 'x', D / 2, -W / 2, W / 2, 0.30, wallH, 0.30, [door, ...winsFront]);
    // 后墙（两个假窗）
    this.masonryWall(f, 'x', -D / 2, -W / 2, W / 2, 0.30, wallH, 0.30,
      [{ u: -3.2, v: 1.7, w: 1.0, h: 1.2 }, { u: 2.6, v: 4.2, w: 1.0, h: 1.1 }]);
    // 侧墙
    this.masonryWall(f, 'z', -W / 2, -D / 2, D / 2, 0.30, wallH, 0.30, [{ u: 0.6, v: 4.2, w: 0.9, h: 1.1 }]);
    this.masonryWall(f, 'z', W / 2, -D / 2, D / 2, 0.30, wallH, 0.30, []);

    // 窗与门
    for (const w of winsFront) this.windowUnit(f, 'x', D / 2, w.u, 0.30 + w.v - w.h / 2, w.w, w.h, { broken: this.rng() < 0.35, thick: 0.30 });
    // 门框 + 破损门板
    this.box(f, M.greyDark, -1.2, 0.30 + 1.18, D / 2, 1.35, 0.10, 0.34, { collide: false, sdf: false });
    this.box(f, M.greyDark, -1.2 - 0.66, 0.30 + 1.18, D / 2, 0.10, 2.35, 0.34, { collide: false, sdf: false });
    this.box(f, M.greyDark, -1.2 + 0.66, 0.30 + 1.18, D / 2, 0.10, 2.35, 0.34, { collide: false, sdf: false });
    this.box(f, M.grey, -1.2, 0.30 + 1.2, D / 2 + 0.45, 1.12, 2.3, 0.05, { ry: 0.9, rx: 0.06, collide: false, sdf: false });

    // 山墙（三角形，底部与墙顶对齐）
    const fgBase = 0.30 + wallH;
    for (const sx of [-1, 1]) {
      const n = 30;
      for (let i = 0; i < n; i++) {
        const u = -D / 2 + (i + 0.5) * (D / n);
        const hh = (ridgeH - fgBase) * (1 - Math.abs(u) / (D / 2));
        if (hh < 0.05) continue;
        this.box(f, M.plaster, sx * W / 2, fgBase + hh / 2, u, 0.30, hh, (D / n) * 1.03,
          { collide: false, sdf: false, color: new THREE.Color(0.95, 0.95, 0.93) });
      }
      const fgh = ridgeH - fgBase;
      this.collider(f.wx(sx * W / 2, 0), f.wy(fgBase + fgh * 0.5), f.wz(sx * W / 2, 0), 0.2, fgh * 0.5, D / 2 * 0.6, f.rot);
    }

    // 屋顶
    const eaveY = wallH + 0.30, eaveZ = D / 2 + 0.75;
    const ang = Math.atan2(ridgeH - eaveY, eaveZ);
    const slopeLen = Math.hypot(eaveZ, ridgeH - eaveY);
    for (const side of [-1, 1]) {
      const sheets = 11;
      // 底衬 + 一处集中破损（而不是零散随机缺板）
      this.box(f, M.greyDark, 0, (eaveY + ridgeH) / 2 - 0.11, side * eaveZ / 2,
        W + 0.05, 0.05, slopeLen * 1.01, { rx: side * ang, collide: false, sdf: false });
      const dmg = 2 + Math.floor(this.rng() * (sheets - 4));
      for (let i = 0; i < sheets; i++) {
        const x = -W / 2 + (i + 0.5) * (W / sheets);
        if (Math.abs(i - dmg) <= 1 && this.rng() < 0.75) continue;
        this.box(f, M.roofTile, x, (eaveY + ridgeH) / 2, side * eaveZ / 2,
          W / sheets * 1.03, 0.05, slopeLen * 0.97,
          { rx: side * ang, collide: false, sdf: false });
      }
      for (let i = 0; i <= 6; i++) {
        const x = -W / 2 + i * (W / 6);
        this.box(f, M.greyDark, x, (eaveY + ridgeH) / 2 - 0.08, side * eaveZ / 2,
          0.08, 0.14, slopeLen, { rx: side * ang, collide: false, sdf: false });
      }
    }
    this.box(f, M.greyDark, 0, ridgeH, 0, W + 0.25, 0.18, 0.2, { collide: false, sdf: false });

    // 烟囱
    this.box(f, M.stone, -3.6, 0.30 + 4.6, 0.6, 0.85, 9.2, 0.85, { sdfColor: 0x5f5a52 });
    this.box(f, M.stone, -3.6, 0.30 + 9.4, 0.6, 1.05, 0.28, 1.05, { collide: false, sdf: false });

    // 门廊
    const pz2 = D / 2 + 0.9;
    this.vis(f, M.floor, -1.2, 0.30, pz2, 3.2, 0.14, 1.9);
    for (const sx of [-2.7, 0.3]) {
      this.box(f, M.grey, sx, 0.30 + 1.5, pz2 + 0.8, 0.12, 3.0, 0.12, { sdfColor: 0x6a645c });
    }
    this.box(f, M.roofTile, -1.2, 3.55, pz2 + 0.2, 3.4, 0.08, 2.1, { rx: 0.12, collide: false, sdf: false });

    // 室内：隔墙、桌子、长凳
    this.masonryWall(f, 'z', -1.6, -D / 2, 0.8, 0.30, 2.9, 0.16, [{ u: 0.0, v: 1.1, w: 0.9, h: 2.1 }]);
    this.box(f, M.floor, 2.6, 0.30 + 0.72, -1.0, 1.7, 0.08, 0.95, { sdfColor: 0x6a5a48 });
    for (const [dx, dz] of [[-0.75, -0.4], [0.75, -0.4], [-0.75, 0.4], [0.75, 0.4]]) {
      this.box(f, M.grey, 2.6 + dx, 0.30 + 0.36, -1.0 + dz, 0.08, 0.72, 0.08, { collide: false, sdf: false });
    }
    this.box(f, M.grey, 2.6, 0.30 + 0.42, 0.9, 1.6, 0.08, 0.35, { collide: false, sdf: false });
    // 室内地面阴影用暗色地板已足够；加一盏油灯
    const lamp = new THREE.PointLight(0xffb066, 0.55, 9, 2.0);
    lamp.position.set(f.wx(1.4, 1.2), f.wy(2.4), f.wz(1.4, 1.2));
    this.root.add(lamp);

    return f;
  }

  /** 抹灰墙（可开洞）：按开口边界把墙切成竖直条带，每个条带再按遮挡范围扣洞
   *  —— 旧实现「洞下方整片补墙」会在上下开口同位置时把门洞糊死（农舍进不去） */
  masonryWall(f, axis, line, from, to, base, height, thick, openings) {
    const mat = this.mats.plaster;
    const ops = openings
      .map((o) => ({ a: o.u - o.w / 2, b: o.u + o.w / 2, y0: o.v - o.h / 2, y1: o.v + o.h / 2 }))
      .filter((o) => o.b > from + 0.001 && o.a < to - 0.001);
    const xs = [from, to];
    for (const o of ops) { xs.push(Math.max(from, o.a), Math.min(to, o.b)); }
    xs.sort((p, q) => p - q);
    for (let i = 0; i < xs.length - 1; i++) {
      const x0 = xs[i], x1 = xs[i + 1];
      if (x1 - x0 < 0.02) continue;
      const cu = (x0 + x1) / 2;
      // 这个条带内被哪些开口在竖直方向切掉（按 y 排序、合并）
      const cuts = ops
        .filter((o) => o.a <= x0 + 1e-3 && o.b >= x1 - 1e-3)
        .map((o) => [Math.max(0, o.y0), Math.min(height, o.y1)])
        .filter(([c0, c1]) => c1 > c0)
        .sort((p, q) => p[0] - q[0]);
      const solids = [];
      let cur = 0;
      for (const [c0, c1] of cuts) {
        if (c1 <= cur) continue;
        if (c0 > cur) solids.push([cur, c0]);
        cur = Math.max(cur, c1);
      }
      if (cur < height) solids.push([cur, height]);
      for (const [s0, s1] of solids) {
        const hh = s1 - s0;
        if (hh < 0.03) continue;
        const cy = base + (s0 + s1) / 2;
        if (axis === 'x') {
          this.box(f, mat, cu, cy, line, x1 - x0, hh, thick, { sdfColor: 0x9a9488, color: 0xf0ece4 });
        } else {
          this.box(f, mat, line, cy, cu, thick, hh, x1 - x0, { sdfColor: 0x9a9488, color: 0xf0ece4 });
        }
      }
    }
  }

  /* =====================================================================
     塌棚
     ===================================================================== */
  buildShed(px, pz, rot) {
    const gy = terrainHeight(px, pz);
    const f = new Frame(px, gy, pz, rot);
    const M = this.mats;
    const W = 5.4, D = 3.4, H = 2.5;
    this.footprints.push({ x: px, z: pz, r: 4.5 });
    // 石基：向下埋 3 m，坡地上任何一侧都不会露出悬空的底边
    this.box(f, M.stone, 0, -1.26, 0, W + 0.3, 3.0, D + 0.3, { sdfColor: 0x5a5750 });
    this.footing(f, W / 2 + 0.15, D / 2 + 0.15, { h: 0.42, out: 0.3 });
    this.plankWall(f, { axis: 'x', line: -D / 2, from: -W / 2, to: W / 2, height: H, thick: 0.07, mat: M.grey, base: 0.25, breakage: 0.22 });
    this.plankWall(f, { axis: 'z', line: -W / 2, from: -D / 2, to: D / 2, height: H, thick: 0.07, mat: M.grey, base: 0.25, breakage: 0.25 });
    this.plankWall(f, { axis: 'z', line: W / 2, from: -D / 2, to: D / 2, height: H, thick: 0.07, mat: M.grey, base: 0.25, breakage: 0.3, openings: [{ u: 0, v: 0.9, w: 1.4, h: 1.8 }] });
    this.plankWall(f, { axis: 'x', line: D / 2, from: -W / 2, to: W / 2, height: H * 0.55, thick: 0.07, mat: M.grey, base: 0.25, breakage: 0.45 });
    // 塌陷屋顶
    this.box(f, M.roofRust, 0, H + 0.15, -0.2, W * 0.95, 0.05, D * 0.8, { rx: 0.55, rz: 0.12, collide: false, sdf: false });
    this.box(f, M.grey, -1.4, 0.9, 0.9, 0.12, 0.12, 3.0, { rx: 0.9, collide: false, sdf: false });
    this.box(f, M.grey, 1.6, 1.5, 0.6, 0.12, 0.12, 2.6, { rx: -0.7, rz: 0.4, collide: false, sdf: false });
    return f;
  }

  /* =====================================================================
     水井
     ===================================================================== */
  buildWell(px, pz) {
    const gy = terrainHeight(px, pz);
    const f = new Frame(px, gy, pz, 0);
    const M = this.mats;
    this.footprints.push({ x: px, z: pz, r: 2.2 });
    // 石圈
    const seg = 14;
    for (let i = 0; i < seg; i++) {
      const a = (i / seg) * Math.PI * 2;
      const r = 0.92;
      this.box(f, M.stone, Math.cos(a) * r, 0.42, Math.sin(a) * r,
        0.30, 0.84, 0.44, { ry: -a, sdfColor: 0x5f5b53 });
    }
    this.collider(f.wx(0, 0), f.wy(0.42), f.wz(0, 0), 1.05, 0.42, 1.05, 0);
    this.box(f, M.stone, 0, 0.02, 0, 1.9, 0.06, 1.9, { collide: false, sdf: false, color: 0x3a3835 });
    // 木架：四根立柱 + 脊梁 + 双坡小屋顶（原来只有两根柱子和一块浮空薄板）
    const postH = 2.15, postY = 0.80 + postH / 2;
    for (const sx of [-0.92, 0.92]) {
      for (const sz of [-0.58, 0.58]) {
        this.box(f, M.grey, sx, postY, sz, 0.12, postH, 0.12, { sdfColor: 0x6a645c });
      }
    }
    const postTop = 0.80 + postH;
    // 前后横梁
    for (const sz of [-0.58, 0.58]) this.box(f, M.grey, 0, postTop - 0.06, sz, 2.0, 0.10, 0.12, { collide: false });
    // 脊梁
    this.box(f, M.greyDark, 0, postTop + 0.10, 0, 2.15, 0.11, 0.13, { collide: false });
    // 双坡屋顶（跟随脊梁，两侧各一片，压住柱子不会浮空）
    for (const s of [-1, 1]) {
      this.box(f, M.roofRust, 0, postTop + 0.06, s * 0.52, 2.45, 0.07, 1.12, {
        rx: s * 0.52, collide: false, sdf: false, color: 0x8a4a3c,
      });
    }
    // 绞盘（横放的圆木）+ 摇柄 + 绳 + 吊桶
    const drum = new THREE.Mesh(new THREE.CylinderGeometry(0.085, 0.085, 1.5, 10, 1, false), M.bark);
    drum.rotation.z = Math.PI / 2;
    drum.position.set(f.wx(0, 0), f.wy(2.20), f.wz(0, 0));
    drum.castShadow = true;
    this.root.add(drum);
    this.box(f, M.rust, 0.86, 2.20, 0, 0.30, 0.05, 0.05, { collide: false, sdf: false });
    this.box(f, M.rust, 1.00, 2.08, 0, 0.05, 0.26, 0.05, { collide: false, sdf: false });
    this.box(f, M.dark, 0, 1.62, 0, 0.035, 1.2, 0.035, { collide: false, sdf: false });
    // 桶
    const bucket = new THREE.Mesh(new THREE.CylinderGeometry(0.19, 0.15, 0.3, 10, 1, false), M.rust);
    bucket.position.set(f.wx(0, 0), f.wy(0.92), f.wz(0, 0));
    bucket.castShadow = true;
    this.root.add(bucket);
    return f;
  }

  /* =====================================================================
     栅栏 / 电线杆 / 杂物
     ===================================================================== */
  /** 是否落在建筑脚印范围内（用于避免道具/栅栏/电线杆穿模进屋里） */
  insideAnyFootprint(x, z, pad = 0) {
    for (const fp of this.footprints) if (Math.hypot(x - fp.x, z - fp.z) < fp.r + pad) return true;
    return false;
  }

  /** 点到线段的距离（XZ 平面），用于避让电线 */
  static segDist(x, z, s) {
    const vx = s.bx - s.ax, vz = s.bz - s.az;
    const wx = x - s.ax, wz = z - s.az;
    const ll = vx * vx + vz * vz || 1;
    let t = (wx * vx + wz * vz) / ll;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const dx = wx - vx * t, dz = wz - vz * t;
    return Math.hypot(dx, dz);
  }

  /** 该点是否与电线 / 电线杆冲突（pad 为安全距离） */
  nearWires(x, z, pad = 2.6) {
    for (const s of this.wireSegs) if (World.segDist(x, z, s) < pad) return true;
    for (const p of this.polePts) if (Math.hypot(x - p.x, z - p.z) < pad * 0.7) return true;
    return false;
  }

  fence(x1, z1, x2, z2, opts = {}) {
    const M = this.mats;
    const dx = x2 - x1, dz = z2 - z1;
    const len = Math.hypot(dx, dz);
    const n = Math.max(2, Math.round(len / 2.4));
    const yaw = Math.atan2(-dz, dx);
    const steps = [];
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const x = x1 + dx * t, z = z1 + dz * t;
      const y = terrainHeight(x, z);
      steps.push({ x, y, z });
      // 落在建筑脚印里就直接空过去（避免栅栏从屋里穿出来）
      if (this.insideAnyFootprint(x, z, 0.8)) continue;
      const lean = (this.rng() - 0.5) * (opts.lean ?? 0.14);
      const missing = this.rng() < 0.10;
      if (missing) continue;
      const m = new THREE.Matrix4();
      const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(lean, yaw, (this.rng() - 0.5) * 0.1));
      // 立柱中心略低于地面：坡地上柱底埋进土里 0.18 m，不会悬空
      m.compose(new THREE.Vector3(x, y + 0.50, z), q, new THREE.Vector3(0.09, 1.35, 0.09));
      this.batch(M.greyDark, 'fence').add(m);
      this.collider(x, y + 0.50, z, 0.07, 0.62, 0.07, yaw);
    }
    // 横杆
    for (let i = 0; i < steps.length - 1; i++) {
      const a = steps[i], b = steps[i + 1];
      const mx = (a.x + b.x) / 2, mz = (a.z + b.z) / 2;
      if (this.insideAnyFootprint(mx, mz, 0.4)) continue;
      const my = (a.y + b.y) / 2;
      const segLen = Math.hypot(b.x - a.x, b.z - a.z);
      const segYaw = Math.atan2(-(b.z - a.z), b.x - a.x);
      const tilt = Math.atan2(b.y - a.y, segLen);
      let rails = 0;
      for (const [hy, prob] of [[0.55, 0.72], [1.02, 0.55]]) {
        if (this.rng() > prob) continue;
        rails++;
        const m = new THREE.Matrix4();
        const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, segYaw, tilt, 'YXZ'));
        m.compose(new THREE.Vector3(mx, my + hy, mz), q, new THREE.Vector3(segLen * 0.99, 0.10, 0.035));
        this.batch(M.greyDark, 'fence').add(m);
      }
      // 横杆也给实体：整段栅栏是一堵可挡人的矮墙（只在确实有横杆时才加）
      if (rails > 0) {
        this.colliders.push({
          cx: mx, cz: mz, yaw: segYaw,
          hx: segLen * 0.5, hz: 0.06,
          minY: my - 0.75, maxY: my + 1.30, step: true,
        });
      }
    }
  }

  powerLine(points) {
    const M = this.mats;
    const tops = [];
    for (let i = 0; i < points.length; i++) {
      let [x, z] = points[i];
      // 横担朝向：垂直于线路方向，电线正好压在横担两端
      const nb = points[i + 1] || points[i - 1] || [x + 1, z];
      const ndx = nb[0] - x, ndz = nb[1] - z;
      const ndl = Math.hypot(ndx, ndz) || 1;
      const npx = -ndz / ndl, npz = ndx / ndl;
      // 落在建筑脚印里就把杆子沿垂线挪开，避免穿模进屋顶
      if (this.insideAnyFootprint(x, z, 0.5)) {
        for (const off of [3.2, -3.2, 5.8, -5.8, 8.4, -8.4]) {
          const tx = x + npx * off, tz = z + npz * off;
          if (!this.insideAnyFootprint(tx, tz, 0.5)) { x = tx; z = tz; break; }
        }
      }
      const y = terrainHeight(x, z);
      const h = 7.6;
      // 埋入地面 0.5m，坡地上不会出现悬空的杆底
      const bury = 0.5;
      const m = new THREE.Matrix4();
      const q = new THREE.Quaternion().setFromEuler(new THREE.Euler((this.rng() - 0.5) * 0.02, 0, (this.rng() - 0.5) * 0.02));
      m.compose(new THREE.Vector3(x, y + h / 2 - bury, z), q, new THREE.Vector3(0.20, h + bury, 0.20));
      this.batch(M.greyDark, 'pole').add(m);
      this.collider(x, y + h / 2, z, 0.13, h / 2, 0.13, 0);
      this.sdf.addCyl(x, z, x, z, y - 0.3, y + h, 0.16, 0.12, 0x4a4038);
      const dx = ndx, dz = ndz;
      const dl = ndl;
      const px = npx, pz = npz;
      const armRot = Math.atan2(-pz, px);
      for (const hy of [h - 0.55, h - 1.15]) {
        const m2 = new THREE.Matrix4();
        const q2 = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, armRot, 0, 'YXZ'));
        m2.compose(new THREE.Vector3(x, y + hy - bury, z), q2, new THREE.Vector3(1.9, 0.09, 0.09));
        this.batch(M.greyDark, 'pole').add(m2);
        // 绝缘子
        for (const o of [-0.8, 0, 0.8]) {
          const m3 = new THREE.Matrix4();
          m3.compose(new THREE.Vector3(x + px * o, y + hy + 0.09 - bury, z + pz * o),
            new THREE.Quaternion(), new THREE.Vector3(0.10, 0.14, 0.10));
          this.batch(M.greyDark, 'pole').add(m3);
        }
      }
      tops.push({ x, y: y + h - 0.62 - bury, z, px, pz });
      this.polePts.push({ x, z });
    }
    // 记录线路走向，供树木避让（否则树干会从电线/横担中间穿过去）
    for (let i = 0; i < tops.length - 1; i++) {
      const a = tops[i], b = tops[i + 1];
      this.wireSegs.push({ ax: a.x, az: a.z, bx: b.x, bz: b.z });
    }
    // 电线：与横担同向的三根，悬链垂度随跨距变化
    for (let i = 0; i < tops.length - 1; i++) {
      const a = tops[i], b = tops[i + 1];
      const span = Math.hypot(b.x - a.x, b.z - a.z);
      const sagMax = Math.min(1.35, span * 0.085 + 0.25);
      for (const off of [-0.8, 0, 0.8]) {
        const ax = a.x + a.px * off, az = a.z + a.pz * off;
        const bx = b.x + b.px * off, bz = b.z + b.pz * off;
        const pts = [];
        for (let k = 0; k <= 10; k++) {
          const t = k / 10;
          const sag = Math.sin(t * Math.PI) * sagMax;
          pts.push(new THREE.Vector3(ax + (bx - ax) * t, a.y + (b.y - a.y) * t + 0.02 - sag, az + (bz - az) * t));
        }
        const curve = new THREE.CatmullRomCurve3(pts);
        const tube = new THREE.TubeGeometry(curve, 18, 0.020, 4, false);
        const mesh = new THREE.Mesh(tube, M.dark);
        mesh.castShadow = false;
        this.root.add(mesh);
      }
    }
  }

  hayBale(f, lx, ly, lz, ry = 0, r = 0.75) {
    const M = this.mats;
    const geo = new THREE.CylinderGeometry(r, r, 1.2, 12, 1, false);
    const mesh = new THREE.Mesh(geo, M.hay);
    mesh.position.set(f.wx(lx, lz), f.wy(ly + r), f.wz(lx, lz));
    mesh.rotation.set(Math.PI / 2, 0, ry);
    mesh.castShadow = true; mesh.receiveShadow = true;
    this.root.add(mesh);
    this.colliders.push({ cx: mesh.position.x, cz: mesh.position.z, yaw: ry, hx: 0.65, hz: 0.65, minY: mesh.position.y - r, maxY: mesh.position.y + r, step: true });
    this.sdf.addBox(mesh.position.x, mesh.position.y, mesh.position.z, 0.65, r, 0.65, ry, 0x9a8a5a);
  }

  crate(f, lx, ly, lz, s = 0.7, ry = 0) {
    const M = this.mats;
    this.box(f, M.grey, lx, ly + s / 2, lz, s, s, s, { ry, sdfColor: 0x6a6258 });
    // 板条
    for (const d of [-0.5, 0, 0.5]) {
      this.vis(f, M.greyDark, lx, ly + s / 2, lz, s * 1.01, s * 0.08, s * 1.01, { ry });
    }
  }

  barrel(x, z, tipped = false) {
    const M = this.mats;
    const y = terrainHeight(x, z);
    const g = new THREE.CylinderGeometry(0.29, 0.29, 0.86, 12, 1, false);
    const m = new THREE.Mesh(g, M.rust);
    if (tipped) {
      m.rotation.set(Math.PI / 2, 0, Math.random() * 3);
      m.position.set(x, y + 0.30, z);
    } else {
      m.position.set(x, y + 0.43, z);
    }
    m.castShadow = true; m.receiveShadow = true;
    this.root.add(m);
    this.colliders.push({ cx: x, cz: z, yaw: 0, hx: 0.32, hz: 0.32, minY: y, maxY: y + 0.9, step: true });
    this.sdf.addBox(x, y + 0.45, z, 0.32, 0.45, 0.32, 0, 0x6a3a28);
  }

  rockField(count) {
    const rng = this.rng;
    // 细分级别从 2 提到 3：石头有真正的棱面和裂痕，不再是低模"圆块"
    const variants = [0, 1, 2, 3].map(() => makeRockGeo(rng, 3));
    const mats = [this.mats.rock, this.mats.rockBig, this.mats.rock, this.mats.rockBig];
    const batches = variants.map((g, i) => new Batch(g, mats[i], { castShadow: true, receiveShadow: true, color: true }));
    const ROCK_M = { x: [2.9, 2.7, 3.1, 2.8], z: [2.6, 2.9, 2.7, 3.0] };   // 各变体在 XZ 上的实际半径（makeRockGeo 后≈1）
    for (let i = 0; i < count; i++) {
      const a = rng() * Math.PI * 2;
      const r = 20 + Math.sqrt(rng()) * 95;
      const x = Math.cos(a) * r, z = Math.sin(a) * r;
      const w = surfaceWeights(x, z);
      if (w.h < WATER_LEVEL + 0.15) continue;
      if (this.insideAnyFootprint(x, z, 0.5)) continue;
      // 水塘/古墓周围留空：以前会有一块 7 m 宽的大石头正好压在水塘北岸，把水面全挡住
      if (Math.hypot(x - POND.x, z - POND.z) < POND.r + 5.0) continue;
      if (Math.hypot(x - BARROW.x, z - BARROW.z) < BARROW.r + 4.0) continue;
      if (Math.hypot(x - this.spawn.x, z - this.spawn.z) < 4.5) continue;
      // 体型收敛：不再出现压在水边/路边的"巨石"
      const s = 0.24 + Math.pow(rng(), 2.6) * 1.35;
      const sxx = s * (0.8 + rng() * 0.6), syy = s * (0.6 + rng() * 0.4), szz = s * (0.8 + rng() * 0.6);
      // 落地：按石头覆盖范围取最低地面，再埋进去 45% 高度，坡地上也不会一端翘起悬空
      let hMin = w.h;
      for (let k = 0; k < 8; k++) {
        const aa = (k / 8) * Math.PI * 2;
        const px2 = x + Math.cos(aa) * sxx * 0.78, pz2 = z + Math.sin(aa) * szz * 0.78;
        hMin = Math.min(hMin, terrainHeight(px2, pz2));
      }
      const y = hMin + syy * 0.42;   // 模型底面 = -0.42*sy → 正好坐在最低地面上
      const m = new THREE.Matrix4();
      const q = new THREE.Quaternion().setFromEuler(new THREE.Euler((rng() - 0.5) * 0.10, rng() * 6.28, (rng() - 0.5) * 0.10));
      m.compose(new THREE.Vector3(x, y, z), q, new THREE.Vector3(sxx, syy, szz));
      const shade = 0.85 + rng() * 0.3;
      const vi = i % 4;
      batches[vi].add(m, new THREE.Color(shade, shade, shade * 0.96));
      // 碰撞体按真实椭球包裹：顶面 = 石头上表面，既能站上去也不会半身陷进石头里
      const topY = y + syy * 0.80;
      const rad = Math.max(sxx, szz) * 0.78;
      if (s > 0.70) {
        this.colliders.push({
          cx: x, cz: z, yaw: 0, hx: rad * 0.92, hz: rad * 0.92,
          minY: hMin - 0.6, maxY: topY, step: true,
        });
      }
      this.sdf.addSphere(x, y, z, Math.max(sxx, syy, szz) * 0.66, 0x6a6a62);
    }
    batches.forEach((b) => { const mesh = b.build('rocks'); if (mesh) this.root.add(mesh); });
  }

  /* =====================================================================
     地堡：土丘下的混凝土工事（下沉基坑 + 入口坡道 + 下行走廊 + 地下主室）
     约定：所有 box() 的 ly 都是相对基坑底（局部 0 = 地坪）
     ===================================================================== */
  buildBunker() {
    const M = this.mats;
    const bi = bunkerInfo();
    const fl = bi.floor;
    const px = BUNKER.x, pz = BUNKER.z, rot = BUNKER.rot;
    const f = new Frame(px, fl, pz, rot);
    const nat = (lx, lz) => terrainNatural(f.wx(lx, lz), f.wz(lx, lz)) - fl;   // 原始地面（局部）
    const W = M.concrete, WM = M.concreteDark;

    this.footprints.push({ x: px, z: pz, r: 15 });
    {
      const mid = (BUNKER.rampX0 + BUNKER.rampX1) / 2;
      this.footprints.push({ x: f.wx(mid, 21.5), z: f.wz(mid, 21.5), r: 9 });
    }

    // ---------- 封土丘 ----------
    const domeY = terrainHeight(px, pz);
    {
      const geo = new THREE.SphereGeometry(7.0, 32, 16, 0, Math.PI * 2, 0, Math.PI * 0.5);
      const pos = geo.attributes.position;
      for (let i = 0; i < pos.count; i++) {
        const v = new THREE.Vector3().fromBufferAttribute(pos, i);
        const n = Math.sin(v.x * 0.42 + 1.3) * Math.cos(v.z * 0.50 - 0.7) * 0.52
          + Math.sin(v.z * 1.35 + v.x * 0.45) * 0.20 + Math.sin(v.x * 1.1) * 0.12;
        v.y = v.y * 0.40 + n * 0.26;
        v.x *= 1 + n * 0.02;
        v.z *= 1 + n * 0.015;
        pos.setXYZ(i, v.x, v.y, v.z);
      }
      geo.computeVertexNormals();
      const dome = new THREE.Mesh(geo, M.rockBig);
      dome.position.set(px, domeY - 1.15, pz);
      dome.rotation.y = Math.atan2(Math.cos(rot), -Math.sin(rot));
      dome.castShadow = true; dome.receiveShadow = true;
      this.root.add(dome);
      this.sdf.addSphere(px, domeY - 0.2, pz, 6.2, 0x4a4a40);
    }

    // ---------- 基坑衬墙：顶面按墙外原始地面定高，返回局部墙顶 ----------
    const cWall = (lx, lz, sx, sz, outX, outZ) => {
      let top = -1e9;
      for (const a of [-0.45, 0, 0.45]) {
        const h = nat(lx + (sx > sz ? a * sx : 0) + outX, lz + (sx > sz ? 0 : a * sz) + outZ);
        if (h > top) top = h;
      }
      top = Math.max(1.1, top + 0.42);
      const yb = -0.9, yt = top + 0.35;
      this.box(f, W, lx, (yb + yt) / 2, lz, sx, yt - yb, sz, { sdfColor: 0x6c6d68 });
      return top;
    };

    // 远墙（门洞 1.25 m）
    const T1 = cWall(-1.9025, BUNKER.z0, 3.245, 0.55, 0, -0.6);
    const T2 = cWall(2.3375, BUNKER.z0, 2.735, 0.55, 0, -0.6);
    const THl = Math.max(T1, T2);
    const doorTopL = Math.min(2.3, THl - 0.4);
    this.box(f, W, 0.345, (doorTopL + THl + 0.35) / 2, BUNKER.z0, 1.25, THl + 0.35 - doorTopL, 0.55, { sdfColor: 0x6c6d68 });
    cWall(-3.55, 11.3, 0.5, 8.6, -0.6, 0);
    cWall(3.55, 11.3, 0.5, 8.6, 0.6, 0);
    cWall(1.475, BUNKER.z1 + 0.2, 4.65, 0.5, 0, 0.6);

    // ---------- 基坑地坪 + 排水槽 ----------
    this.vis(f, M.floor, 0, 0.015, 11.35, 7.0, 0.05, 8.3);
    this.vis(f, WM, 0, 0.045, 9.0, 0.40, 0.03, 7.4);
    for (let i = 0; i < 5; i++) this.vis(f, M.rust, 0, 0.055, 8.4 + i * 0.34, 0.42, 0.02, 0.05);
    // 基坑天光回弹补光：否则坑内混凝土几乎全黑，看不出材质
    {
      const L2 = new THREE.PointLight(0x9db4c9, 34.0, 17.0, 1.7);
      L2.position.set(f.wx(0, 11.2), fl + 3.0, f.wz(0, 11.2));
      this.root.add(L2);
    }

    // ---------- 入口坡道侧墙 ----------
    const rampSegs = 7;
    const rampLen = BUNKER.rampEnd - BUNKER.z1;
    for (let i = 0; i < rampSegs; i++) {
      const lz0 = BUNKER.z1 + (i / rampSegs) * rampLen;
      const lz1 = BUNKER.z1 + ((i + 1) / rampSegs) * rampLen;
      const lzc = (lz0 + lz1) / 2;
      const yb = bunkerRampY(lzc) - fl - 0.8;
      for (const lx of [BUNKER.rampX0 - 0.2, BUNKER.rampX1 + 0.2]) {
        const out = nat(lx + (lx < -2 ? -0.75 : 0.75), lzc);
        const yt = Math.max(out + 0.4, bunkerRampY(lzc) - fl + 0.5);
        this.box(f, W, lx, (yb + yt) / 2, lzc, 0.4, Math.max(0.6, yt - yb), (lz1 - lz0) + 0.03, { sdfColor: 0x66675f });
      }
    }
    for (const lx of [BUNKER.rampX0 - 0.2, BUNKER.rampX1 + 0.2]) {
      this.box(f, WM, lx, nat(lx, BUNKER.rampEnd) + 0.28, BUNKER.rampEnd, 0.64, 0.7, 0.64, { sdfColor: 0x5c5d57 });
    }

    // ---------- 门洞：钢门框 + 半开钢门 ----------
    for (const sx of [-1, 1]) {
      this.box(f, M.rust, 0.345 + sx * 0.66, doorTopL / 2, BUNKER.z0 - 0.3, 0.13, doorTopL, 0.2, { collide: false, sdf: false });
    }
    this.box(f, M.rust, 0.345, doorTopL - 0.05, BUNKER.z0 - 0.3, 1.45, 0.13, 0.22, { collide: false, sdf: false });
    this.box(f, M.rust, 1.13, doorTopL / 2 - 0.05, BUNKER.z0 - 1.02, 1.1, doorTopL - 0.12, 0.09, { ry: 1.34, collide: false, sdf: false });
    this.box(f, M.roofRust, 0.345, doorTopL + 0.42, BUNKER.z0 - 0.28, 1.85, 0.2, 0.06, { collide: false, sdf: false });

    // ---------- 地下：走廊 + 主室 ----------
    const C = { x0: -0.9, x1: 1.55, z0: -1.2, z1: BUNKER.z0 };
    const R = { x0: -3.0, x1: 2.6, z0: -8.0, z1: -1.2 };
    const minNat = (x0, x1, z0, z1) => {
      let m = 1e9;
      for (let i = 0; i <= 3; i++) {
        for (let j = 0; j <= 3; j++) {
          const h = nat(x0 + (x1 - x0) * (i / 3), z0 + (z1 - z0) * (j / 3));
          if (h < m) m = h;
        }
      }
      return m;
    };
    const corTopL = Math.max(2.2, Math.min(2.6, minNat(C.x0, C.x1, C.z0, C.z1) - 0.45));
    const romTopL = Math.max(2.35, Math.min(2.85, minNat(R.x0, R.x1, R.z0, R.z1) - 0.5));

    const wall = (lx, lz, sx, sz, top) => {
      const yb = -0.9, yt = top + 0.35;
      this.box(f, W, lx, (yb + yt) / 2, lz, sx, yt - yb, sz, { sdfColor: 0x63645e });
    };
    // 走廊
    wall(C.x0 - 0.25, (C.z0 + C.z1) / 2, 0.5, C.z1 - C.z0 + 0.3, corTopL);
    wall(C.x1 + 0.25, (C.z0 + C.z1) / 2, 0.5, C.z1 - C.z0 + 0.3, corTopL);
    this.box(f, W, (C.x0 + C.x1) / 2, corTopL + 0.55, (C.z0 + C.z1) / 2 + 0.15, C.x1 - C.x0 + 1.4, 0.4, C.z1 - C.z0 + 0.6, { sdfColor: 0x5b5c56 });
    this.vis(f, M.floor, (C.x0 + C.x1) / 2, 0.02, (C.z0 + C.z1) / 2 + 0.15, C.x1 - C.x0, 0.06, C.z1 - C.z0 + 0.3);
    // 主室
    wall((R.x0 + R.x1) / 2, R.z0 - 0.25, R.x1 - R.x0 + 1.0, 0.5, romTopL);
    wall((R.x0 + R.x1) / 2, R.z1 + 0.25, R.x1 - R.x0 + 1.0, 0.5, romTopL);
    wall(R.x0 - 0.25, (R.z0 + R.z1) / 2, 0.5, R.z1 - R.z0 + 0.5, romTopL);
    wall(R.x1 + 0.25, (R.z0 + R.z1) / 2, 0.5, R.z1 - R.z0 + 0.5, romTopL);
    this.box(f, W, (R.x0 + R.x1) / 2, romTopL + 0.55, (R.z0 + R.z1) / 2, R.x1 - R.x0 + 1.6, 0.4, R.z1 - R.z0 + 1.2, { sdfColor: 0x5b5c56 });
    this.vis(f, M.floor, (R.x0 + R.x1) / 2, 0.02, (R.z0 + R.z1) / 2, R.x1 - R.x0, 0.06, R.z1 - R.z0);
    // 走廊→主室门洞
    const dH = Math.min(2.3, romTopL - 0.35);
    this.box(f, W, -2.05, (dH + romTopL + 0.35) / 2, R.z1 + 0.25, 2.3, Math.max(0.2, romTopL + 0.35 - dH), 0.5, { sdfColor: 0x5d5e58 });
    this.box(f, W, 2.1, (dH + romTopL + 0.35) / 2, R.z1 + 0.25, 1.4, Math.max(0.2, romTopL + 0.35 - dH), 0.5, { sdfColor: 0x5d5e58 });
    for (const sx of [-1, 1]) {
      this.box(f, M.rust, 0.325 + sx * 1.34, dH / 2, R.z1 + 0.22, 0.12, dH, 0.3, { collide: false, sdf: false });
    }
    this.box(f, M.rust, 0.325, dH - 0.05, R.z1 + 0.22, 2.8, 0.12, 0.32, { collide: false, sdf: false });

    // 顶板走线管
    for (let i = 0; i < 3; i++) {
      this.box(f, M.rust, -0.35, corTopL - 0.14, 5.9 - i * 2.0, 0.08, 0.08, 1.9, { collide: false, sdf: false });
    }

    // ---------- 通风管 ----------
    {
      const lx = -2.3, lz = R.z0 - 0.15;
      const y0 = fl + romTopL - 0.1, y1 = fl + nat(lx, lz) + 0.85;
      const hh = Math.max(0.6, y1 - y0);
      const pipe = new THREE.Mesh(new THREE.CylinderGeometry(0.26, 0.26, hh, 12, 1, false), M.rust);
      pipe.position.set(f.wx(lx, lz), y0 + hh / 2, f.wz(lx, lz));
      pipe.castShadow = true; pipe.receiveShadow = true;
      this.root.add(pipe);
      const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.36, 0.36, 0.16, 12, 1, false), M.rust);
      cap.position.set(pipe.position.x, y1 - 0.04, pipe.position.z);
      cap.castShadow = true;
      this.root.add(cap);
    }

    // ---------- 室内陈设 ----------
    this.crate(f, R.x0 + 0.9, 0.02, R.z0 + 1.1, 0.9, 0.3);
    this.crate(f, R.x0 + 0.9, 0.92, R.z0 + 1.15, 0.7, -0.4);
    this.crate(f, R.x0 + 2.0, 0.02, R.z0 + 0.8, 0.75, 0.9);
    this.crate(f, R.x1 - 1.1, 0.02, R.z1 - 1.3, 0.8, 0.2);
    for (let i = 0; i < 3; i++) {
      this.box(f, M.rust, R.x1 - 0.7, 0.45 + i * 0.62, (R.z0 + R.z1) / 2 + 0.6, 0.95, 0.05, 0.5, { collide: false, sdf: false });
    }
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      this.box(f, M.rust, R.x1 - 0.7 + sx * 0.45, 0.9, (R.z0 + R.z1) / 2 + 0.6 + sz * 0.22, 0.06, 1.8, 0.06, { collide: false, sdf: false });
    }
    this.box(f, M.greyDark, 0.1, 0.36, R.z0 + 2.2, 1.7, 0.72, 0.8, { sdfColor: 0x5b544a });
    this.box(f, M.rust, 0.1, 0.78, R.z0 + 2.2, 0.55, 0.34, 0.4, { collide: false, sdf: false });

    // 吊灯
    const bulb = (lx, lz, topL, color) => {
      const y = topL - 0.42;
      this.vis(f, M.dark, lx, y - 0.02, lz, 0.02, topL - y, 0.02);
      const m = new THREE.Mesh(new THREE.SphereGeometry(0.075, 10, 8), new THREE.MeshStandardMaterial({
        color: 0xfff0c8, emissive: 0xffcb78, emissiveIntensity: 3.0, roughness: 0.6,
      }));
      m.position.set(f.wx(lx, lz), f.wy(y), f.wz(lx, lz));
      this.root.add(m);
      const L = new THREE.PointLight(color, 110.0, 16.0, 1.8);
      L.position.copy(m.position);
      this.root.add(L);
      return L;
    };
    bulb(0.3, 4.4, corTopL, 0xffc074);
    this.tombLamp = bulb(-0.2, -4.6, romTopL, 0xffb765);

    // ---------- 基坑杂物 ----------
    for (let i = 0; i < 4; i++) {
      this.box(f, M.hay, 2.85, 0.16, 13.1 + i * 0.03, 0.62, 0.3, 0.42, { ry: 0.12 * i, collide: false, sdf: false, color: 0xb9a878 });
    }
    this.barrel(f.wx(2.75, 8.4), f.wz(2.75, 8.4));

    // ---------- 登记"有顶的地下空间"，让玩家能站在地表以下 ----------
    this.underground.push({
      cx: f.wx((C.x0 + C.x1) / 2, (C.z0 + C.z1) / 2), cz: f.wz((C.x0 + C.x1) / 2, (C.z0 + C.z1) / 2),
      yaw: rot, hx: (C.x1 - C.x0) / 2 + 0.4, hz: (C.z1 - C.z0) / 2 + 0.2,
      floor: fl, ceil: fl + corTopL,
    });
    this.underground.push({
      cx: f.wx((R.x0 + R.x1) / 2, (R.z0 + R.z1) / 2), cz: f.wz((R.x0 + R.x1) / 2, (R.z0 + R.z1) / 2),
      yaw: rot, hx: (R.x1 - R.x0) / 2 + 0.3, hz: (R.z1 - R.z0) / 2 + 0.2,
      floor: fl, ceil: fl + romTopL,
    });

    return f;
  }

  /* =====================================================================
     树木
     ===================================================================== */
  buildTrees(count = 130) {
    const rng = this.rng;
    const M = this.mats;
    const pineVariants = [0, 1, 2, 3].map(() => makePine(rng, 9 + rng() * 6));
    const birchVariants = [0, 1].map(() => makeBirch(rng, 8 + rng() * 4));
    const deadTree = makeDeadTree(rng, 6.5 + rng() * 2);

    const pineBatches = pineVariants.map((v) => ({
      trunk: new Batch(v.trunk, M.bark, { castShadow: true, receiveShadow: true }),
      needles: new Batch(v.needles, M.needles, { castShadow: true, receiveShadow: true }),
      cards: new Batch(v.cards, M.pineCards, { castShadow: true, receiveShadow: true }),
    }));
    const birchBatches = birchVariants.map((v) => ({
      trunk: new Batch(v.trunk, M.birch, { castShadow: true, receiveShadow: true }),
      leaves: new Batch(v.leaves, M.leaves, { castShadow: true, receiveShadow: true }),
    }));
    const deadBatch = new Batch(deadTree, M.bark, { castShadow: true, receiveShadow: true });

    let placed = 0, guard = 0;
    while (placed < count && guard++ < count * 30) {
      const a = rng() * Math.PI * 2;
      const r = 22 + Math.pow(rng(), 0.7) * 100;
      const x = Math.cos(a) * r + (rng() - 0.5) * 8;
      const z = Math.sin(a) * r + (rng() - 0.5) * 8;
      const w = surfaceWeights(x, z);
      if (w.h < WATER_LEVEL + 0.6) continue;
      if (w.slope > 0.55) continue;
      if (w.road > 0.15) continue;
      if (this.nearWires(x, z, 3.0)) continue;      // 树干不再穿过电线/横担
      if (this.footprints.some((fp) => Math.hypot(x - fp.x, z - fp.z) < fp.r)) continue;
      const y = w.h - 0.15;
      const s = 0.7 + rng() * 0.7;
      const m = new THREE.Matrix4();
      const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, rng() * 6.28, (rng() - 0.5) * 0.05));
      m.compose(new THREE.Vector3(x, y, z), q, new THREE.Vector3(s, s * (0.9 + rng() * 0.3), s));
      const isBirch = r < 60 && rng() < 0.34;
      if (isBirch) {
        const b = birchBatches[Math.floor(rng() * birchBatches.length)];
        b.trunk.add(m); b.leaves.add(m);
      } else {
        const b = pineBatches[Math.floor(rng() * pineBatches.length)];
        b.trunk.add(m); b.needles.add(m); if (b.cards) b.cards.add(m);
      }
      this.colliders.push({ cx: x, cz: z, yaw: 0, hx: 0.30 * s, hz: 0.30 * s, minY: y, maxY: y + 12 * s, step: false });
      this.sdf.addCyl(x, z, x + 0.1, z, y, y + 11 * s, 0.28 * s, 0.12 * s, 0x4a4030);
      if (!isBirch) this.sdf.addCyl(x, z, x, z, y + 2.2 * s, y + 8.5 * s, 2.4 * s, 0.7 * s, 0x27301f);
      else this.sdf.addCyl(x, z, x, z, y + 5 * s, y + 9 * s, 2.0 * s, 0.8 * s, 0x4a3a20);
      placed++;
    }
    // 枯树：全部去掉（用户明确反馈不要"没叶子的枯树"）
    for (let i = 0; i < 0; i++) {
      const x = -24 + rng() * 10, z = 4 + rng() * 10;
      const y = terrainHeight(x, z);
      const m = new THREE.Matrix4();
      m.compose(new THREE.Vector3(x, y, z), new THREE.Quaternion().setFromEuler(new THREE.Euler(0, rng() * 6, 0)), new THREE.Vector3(1, 1, 1));
      deadBatch.add(m);
    }
    pineBatches.forEach((b) => {
      const t = b.trunk.build('pine-trunk'); if (t) this.root.add(t);
      const n = b.needles.build('pine-needles'); if (n) { n.receiveShadow = false; this.root.add(n); }
      const c = b.cards && b.cards.build('pine-cards'); if (c) { c.receiveShadow = false; this.root.add(c); }
    });
    birchBatches.forEach((b) => {
      const t = b.trunk.build('birch-trunk'); if (t) this.root.add(t);
      const n = b.leaves.build('birch-leaves'); if (n) { n.receiveShadow = false; this.root.add(n); }
    });
    const d = deadBatch.build('dead-trees'); if (d) this.root.add(d);
  }

  /* =====================================================================
     水面
     ===================================================================== */
  buildWater(sky, quality) {
    const geo = new THREE.PlaneGeometry(WORLD_SIZE, WORLD_SIZE, 1, 1);
    geo.rotateX(-Math.PI / 2);
    const mat = createWaterMaterial(this.sdf, sky, this.heightTex, {
      waterY: WATER_LEVEL, steps: quality.waterSteps, ripple: 1.0,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.y = WATER_LEVEL;
    mesh.renderOrder = 5;
    mesh.name = 'water';
    this.root.add(mesh);
    this.water = mesh;
    this.waterMat = mat;
    return mesh;
  }

  /* =====================================================================
     总装
     ===================================================================== */
  build(heightTex, onProgress) {
    this.heightTex = heightTex;
    this.initMaterials();
    const M = this.mats;

    onProgress && onProgress(0.05);
    // 主要建筑
    this.buildBarn(-19, -13, 0.21);
    onProgress && onProgress(0.16);
    this.buildFarmhouse(17, 8, -0.16);
    onProgress && onProgress(0.30);
    this.buildShed(3.5, -27, 0.42);
    this.buildWell(-3.5, 12);
    onProgress && onProgress(0.38);
    this.buildBunker();
    onProgress && onProgress(0.46);

    // 栅栏
    this.fence(-30, -22, -8, -6, { lean: 0.2 });
    this.fence(-8, -6, 2, 2);
    this.fence(6, 16, 20, 26);
    this.fence(24, 2, 24, 18, { lean: 0.24 });
    this.fence(-40, 4, -26, 16, { lean: 0.3 });

    // 电线杆
    this.powerLine([[-58, -50], [-42, -40], [-26, -30], [-12, -22], [2, -14], [16, -18], [30, -22], [44, -26]]);

    // 杂物
    this.barrel(-12.5, -7.5);
    this.barrel(-11.6, -6.4, true);
    this.barrel(12, 3.2, true);
    this.barrel(21.5, 12.5);
    this.rockField(160);
    onProgress && onProgress(0.58);

    // 树
    this.buildTrees(140);
    onProgress && onProgress(0.72);

    // 倾倒的小船（池边）
    {
      const bx = POND.x - 17, bz = POND.z - 6;
      const by = terrainHeight(bx, bz);
      const hull = new THREE.Mesh(new THREE.CylinderGeometry(0.75, 0.5, 3.4, 10, 1, false, 0, Math.PI), M.grey);
      hull.position.set(bx, by + 0.42, bz);
      hull.rotation.set(Math.PI / 2, 0.4, 0.55);
      hull.castShadow = true; hull.receiveShadow = true;
      this.root.add(hull);
      this.colliders.push({ cx: bx, cz: bz, yaw: 0.4, hx: 1.6, hz: 0.7, minY: by - 0.2, maxY: by + 0.9, step: true });
    }
    // 路牌
    {
      const sx = -34, sz = -28;
      const sy = terrainHeight(sx, sz);
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.12, 2.4, 0.12), M.grey);
      post.position.set(sx, sy + 1.2, sz);
      post.castShadow = true;
      this.root.add(post);
      for (let i = 0; i < 2; i++) {
        const board = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.26, 0.05), M.grey);
        board.position.set(sx + 0.35, sy + 2.1 - i * 0.42, sz);
        board.rotation.y = -0.5 + i * 0.9;
        board.castShadow = true;
        this.root.add(board);
      }
      this.colliders.push({ cx: sx, cz: sz, yaw: 0, hx: 0.1, hz: 0.1, minY: sy, maxY: sy + 2.4, step: false });
    }

    onProgress && onProgress(0.8);
    // 战斗/水边杂物
    this.fence(-52, -30, -44, -14, { lean: 0.35 });

    // 提交所有实例化批次
    for (const [key, b] of this.batches) {
      const mesh = b.build(key);
      if (mesh) this.root.add(mesh);
    }
    this.batches.clear();
    onProgress && onProgress(0.86);
    return this;
  }

  /** 生成草与芦苇 */
  buildVegetation(quality, onProgress) {
    this.grass = new GrassField(this.scene, {
      count: quality.grassCount,
      radius: quality.grassRadius,
      blocked: (x, z) => this.footprints.some((fp) => Math.hypot(x - fp.x, z - fp.z) < fp.r * 0.85),
      tint: 0xffffff,
      width: 0.012,
    });
    this.tallGrass = new GrassField(this.scene, {
      count: Math.floor(quality.grassCount * 0.10),
      radius: quality.grassRadius * 0.85,
      blocked: (x, z) => this.footprints.some((fp) => Math.hypot(x - fp.x, z - fp.z) < fp.r * 0.85),
      tint: 0xbfb28c,
      tall: true,
      width: 0.03,
    });
    this.reeds = new Reeds(this.scene, (x, z) => this.footprints.some((fp) => Math.hypot(x - fp.x, z - fp.z) < fp.r));
    const reedMesh = this.reeds.build(new THREE.Vector3(POND.x, 0, POND.z), 34);
    if (reedMesh) this.root.add(reedMesh);
    this.reeds2 = new Reeds(this.scene, () => false);
    const rm2 = this.reeds2.build(new THREE.Vector3(-42, 0, 0), 26);
    if (rm2) this.root.add(rm2);
    onProgress && onProgress(1.0);
  }

  /** 地面高度（含可站立物体） */
  /** 该点位于哪个有顶地下空间内（站到地面上时不算） */
  roomAt(x, z, feetY) {
    for (const r of this.underground) {
      if (feetY > r.ceil - 0.15) continue;
      const dx = x - r.cx, dz = z - r.cz;
      const cs = Math.cos(r.yaw), sn = Math.sin(r.yaw);
      const lx = dx * cs - dz * sn, lz = dx * sn + dz * cs;
      if (Math.abs(lx) < r.hx && Math.abs(lz) < r.hz) return r;
    }
    return null;
  }

  groundHeight(x, z, feetY) {
    const room = this.roomAt(x, z, feetY);
    let h = room ? room.floor : terrainHeight(x, z);
    for (const c of this.colliders) {
      if (!c.step) continue;
      if (c.maxY <= h) continue;
      if (c.maxY > feetY + 0.62) continue;
      // 点在 OBB 内？
      const dx = x - c.cx, dz = z - c.cz;
      const cs = Math.cos(c.yaw), sn = Math.sin(c.yaw);
      const lx = dx * cs - dz * sn, lz = dx * sn + dz * cs;
      if (Math.abs(lx) < c.hx + 0.05 && Math.abs(lz) < c.hz + 0.05) {
        if (c.maxY > h) h = c.maxY;
      }
    }
    return h;
  }
}










