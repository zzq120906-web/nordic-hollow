import * as THREE from '../vendor/three.module.min.js';
import {
  terrainHeight, terrainNormal, WATER_LEVEL, WORLD_SIZE, surfaceWeights, creekX, creekHalfW,
  isOpenGround, POND, BARROW, BUNKER, bunkerInfo, bunkerRampY, terrainNatural,
} from './terrain.js';
import { triMaterial, plainMaterial } from './materials.js';
import { Batch, boxMatrix, mergeGeos, mulberry32, pick, clamp } from './utils.js';
import { makePine, makeBirch, makeDeadTree, makeRockGeo, GrassField, Reeds } from './vegetation.js';
import { createWaterMaterial } from './sdf.js';
import { ContainerManager, TYPES } from './containers.js';

/* =====================================================================
   世界构建：北欧荒村 + 破碎建筑 + 古墓 + 植被 + 水面
   ===================================================================== */

const UNIT_BOX = new THREE.BoxGeometry(1, 1, 1);

/* 体检开关：?va=1 时把每一个"只画不撞"的方块记进 window.__visAudit，
   给审计脚本比对世界里的实体碰撞，专门抓"看着是实心、其实能穿过去"的假道具。 */
const VIS_AUDIT = (typeof location !== 'undefined' && /[?&]va=1\b/.test(location.search))
  ? (typeof window !== 'undefined' ? (window.__visAudit = []) : [])
  : null;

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
    this.ramps = [];               // 连续坡道（楼梯用）：可走，但不产生"墙"式推挤
    this.doorZones = [];           // 门洞禁区：容器靠墙摆放时必须绕开，否则会堵门
    this.footprints = [];
    this.underground = [];       // 有顶的地下空间：走廊 / 主室
    this.wireSegs = [];          // 电线在 XZ 上的投影线段，用于树木避让
    this.polePts = [];           // 电线杆位置
    this.containerSpots = [];    // 容器点位（第五批）
    this.containers = null;      // 容器管理器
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
    M.floor = new THREE.MeshStandardMaterial({ color: 0x4b3f32, roughness: 0.95, metalness: 0.0, emissive: new THREE.Color(0x15100c), emissiveIntensity: 1.0 });
    M.stone = triMaterial('stone', 0.30, { roughness: 1.0, color: 0xa39d92 });
    M.plinth = triMaterial('stone', 0.42, { roughness: 1.0, color: 0x6f6a61 });
    M.stoneBig = triMaterial('stone', 0.16, { roughness: 1.0 });
    M.plaster = triMaterial('plaster', 0.55, { roughness: 0.95 });
    // 檐底望板：带一点自发光，仰视时不至于纯黑
    M.soffit = new THREE.MeshStandardMaterial({
      color: 0x6b5a46, roughness: 0.96, metalness: 0.0,
      emissive: new THREE.Color(0x574634), emissiveIntensity: 1.5,
    });
    M.roofRust = triMaterial('roof', 0.42, { roughness: 0.85, metalness: 0.25 });
    M.roofTile = triMaterial('roof', 0.70, { roughness: 0.9, metalness: 0.15, color: 0x6d7076 });
    // 村舍的板岩/水泥瓦屋顶：哑光、偏冷灰，不会渲成一片死黑
    M.roofSlate = triMaterial('stone', 0.52, { roughness: 0.94, color: 0x7b8085 });
    M.bark = triMaterial('barkPine', 0.9, { roughness: 1.0 });
    M.birch = triMaterial('barkBirch', 0.30, { roughness: 0.9 });
    M.rock = triMaterial('rock', 0.85, { roughness: 1.0 });
    M.rockBig = triMaterial('rock', 0.22, { roughness: 1.0 });
    M.rockDark = triMaterial('rock', 0.55, { roughness: 1.0, color: 0x8b8a81 });
    M.hay = triMaterial('hay', 0.85, { roughness: 1.0, color: 0xd8c48a });
    M.rust = triMaterial('rust', 0.7, { roughness: 0.9, metalness: 0.4 });
    M.needles = new THREE.MeshStandardMaterial({ color: 0x2b3a24, roughness: 0.95, metalness: 0.0, side: THREE.DoubleSide, flatShading: false });
    M.pineCards = plainMaterial('needles', { side: THREE.DoubleSide, alphaTest: 0.19, roughness: 0.95, color: 0x93b06d });
    M.leaves = plainMaterial('leavesGreen', { side: THREE.DoubleSide, alphaTest: 0.20, roughness: 0.90, color: 0xd6e6bd });
    M.glass = new THREE.MeshStandardMaterial({
      color: 0x9db4c2, roughness: 0.10, metalness: 0.0, transparent: true, opacity: 0.50,
      side: THREE.DoubleSide, depthWrite: false, emissive: 0x22303c, emissiveIntensity: 1.0,
    });
    M.dark = new THREE.MeshStandardMaterial({ color: 0x0a0a0c, roughness: 0.9 });
    M.frameWood = triMaterial('woodGrey', 0.5, { roughness: 1.0, color: 0x7b6f60 });
    M.concrete = triMaterial('plaster', 0.22, { roughness: 0.96, color: 0x8b8c88 });
    M.concreteDark = triMaterial('plaster', 0.30, { roughness: 0.98, color: 0x63645f });
    // 帐篷帆布 / 彩钢
    M.canvas = new THREE.MeshStandardMaterial({ color: 0x50563f, roughness: 0.96, metalness: 0.0, side: THREE.DoubleSide });
    M.steel = new THREE.MeshStandardMaterial({ color: 0x6b737a, roughness: 0.48, metalness: 0.70 });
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
    } else if (VIS_AUDIT) {
      // ?va=1 体检：记下"只有视觉、没有碰撞"的方块，供审计脚本挑出假实体
      VIS_AUDIT.push({
        x: +wx.toFixed(2), y: +wy.toFixed(2), z: +wz.toFixed(2),
        sx: +sx.toFixed(2), sy: +sy.toFixed(2), sz: +sz.toFixed(2),
        yaw: +(f.rot + (opts.ry || 0)).toFixed(3),
        mat: (mat && mat.name) || '',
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

  /** 室内地板的承重面：只给碰撞，不重复生成网格。
     否则陈设容器按外部自然地形落地，会陷进高出地形的室内地板里。 */
  floorSlab(f, W, D, topY, yaw = f.rot) {
    this.collider(f.wx(0, 0), f.wy(topY), f.wz(0, 0), W / 2, 0.06, D / 2, yaw);
  }

  /**
   * 连续坡道：局部坐标 (lx0,lz0,y0) → (lx1,lz1,y1)，横向半宽 hw。
   * 楼梯用坡道替代"一串 24cm 台阶"：人是平滑爬上去的，不会被台阶边缘卡住，
   * 也不会出现"脚在台阶里、人却被墙推开"的穿模手感。
   */
  ramp(f, lx0, lz0, y0, lx1, lz1, y1, hw) {
    this.ramps.push({
      x0: f.wx(lx0, lz0), z0: f.wz(lx0, lz0), y0: f.wy(y0),
      x1: f.wx(lx1, lz1), z1: f.wz(lx1, lz1), y1: f.wy(y1), hw,
    });
  }

  /* -------- 木板墙（横向企口板 / 带破损与开口） -------- */
  plankWall(f, o) {
    // o: {axis:'x'|'z', line, from, to, height, thick, mat, base, openings:[{u,v,w,h}], breakage}
    const { axis, line, from, to, height, thick, mat, base = 0.0 } = o;
    const openings = (o.openings || []).slice().sort((a, b) => a.u - b.u);
    const brk = o.breakage ?? 0.1;
    const tint = o.tint ?? 1;          // 整体做旧：0.6 左右就是风吹雨打过的灰木
    const rng = this.rng;
    // 每段 2.0~2.6m，段内板条连续，接缝落在世界坐标上不可见
    const n = Math.max(1, Math.round((to - from) / 2.3));
    const step = (to - from) / n;
    const holes = [];   // 视觉上整段消失的破口：碰撞与 SDF 必须一起挖掉，否则洞里是"空气墙"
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
      if (rng() < brk * 0.55) {
        if (u1 - u0 >= 1.05) holes.push([u0, u1]);
        continue;
      }
      segs = segs.map(([s0, s1]) => {
        let top = s1;
        if (!o.flatTop && top > base + height - 0.05 && rng() < brk * 3.2) top = s0 + (top - s0) * (0.45 + rng() * 0.5);
        return [s0, top];
      });
      for (const [s0, s1] of segs) {
        if (s1 - s0 < 0.14) continue;
        const shade = 0.88 + rng() * 0.24;
        const col = new THREE.Color(shade * tint, shade * (0.97 + rng() * 0.04) * tint, shade * (0.95 + rng() * 0.06) * tint);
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
    // 把破损缺口从碰撞段里挖掉（长度 ≥1.05 m 的缺口就是能钻过去的洞）
    let colSegs = segs;
    for (const [ha, hb] of holes) {
      const out = [];
      for (const [a, b] of colSegs) {
        if (hb <= a || ha >= b) { out.push([a, b]); continue; }
        if (ha > a) out.push([a, ha]);
        if (hb < b) out.push([hb, b]);
      }
      colSegs = out;
    }
    for (const [a, b] of colSegs) {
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
      // 窗台（外挑，可关）
      if (!opts.noSill) this.vis(f, opts.sillMat || this.mats.stone, u, base - fr, line, w + fr * 3.0, 0.09, t + 0.30);
    } else {
      this.vis(f, mat, line, base + h + fr / 2, u, t + 0.10, fr, w + fr * 2);
      this.vis(f, mat, line, base - fr / 2, u, t + 0.10, fr, w + fr * 2);
      this.vis(f, mat, line, base + h / 2, u - w / 2 - fr / 2, t + 0.10, h, fr);
      this.vis(f, mat, line, base + h / 2, u + w / 2 + fr / 2, t + 0.10, h, fr);
      this.vis(f, mat, line, base + h / 2, u, t * 0.5, h, fr * 0.55);
      if (!opts.noSill) this.vis(f, opts.sillMat || this.mats.stone, line, base - fr, u, t + 0.30, 0.09, w + fr * 3.0);
    }
    // 玻璃：原来是一整片 50% 透明的面，室内看上去"一半透一半不透"，用户要求去掉。
    // 这里只保留窗框，窗洞直接透过去看室外（北欧废墟本来就该是空窗）。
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
    this.floorSlab(f, W - 0.2, D - 0.2, 0.47);

    // 四面墙
    const doorOpening = { u: 0, v: 1.55, w: 3.1, h: 3.0 };
    this.plankWall(f, { axis: 'x', line: -D / 2, from: -W / 2, to: W / 2, height: wallH, thick: 0.075, mat: M.red, base: 0.30, breakage: 0.09, sdfColor: 0x8a4a3c });
    this.plankWall(f, { axis: 'x', line: D / 2, from: -W / 2, to: W / 2, height: wallH, thick: 0.075, mat: M.red, base: 0.30, breakage: 0.13, sdfColor: 0x8a4a3c });
    // 东山墙（带大门）
    this.plankWall(f, { axis: 'z', line: W / 2, from: -D / 2, to: D / 2, height: wallH, thick: 0.075, mat: M.red, base: 0.30, breakage: 0.06, openings: [doorOpening], sdfColor: 0x8a4a3c });
    this.plankWall(f, { axis: 'z', line: -W / 2, from: -D / 2, to: D / 2, height: wallH, thick: 0.075, mat: M.red, base: 0.30, breakage: 0.16, sdfColor: 0x8a4a3c });
    this.doorZones.push({ x: f.wx(W / 2, 0), z: f.wz(W / 2, 0), r: 2.0 });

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

    // 门框
    this.box(f, M.greyDark, W / 2, 0.30 + 1.55, -1.62, 0.30, 3.1, 0.16, { collide: false, sdf: false });
    this.box(f, M.greyDark, W / 2, 0.30 + 1.55, 1.62, 0.30, 3.1, 0.16, { collide: false, sdf: false });
    this.box(f, M.greyDark, W / 2, 0.30 + 3.06, 0, 0.30, 0.20, 3.4, { collide: false, sdf: false });
    // 双开大门：两扇都向外完全打开、贴着外墙（有厚度、有横板，也不挡门洞）
    for (const sz of [-1, 1]) {
      const lz = sz * (1.55 + 0.80);
      this.box(f, M.grey, W / 2 + 0.15, 0.30 + 1.48, lz, 0.09, 2.90, 1.56, { color: 0x6d6155 });
      for (let i = 0; i < 4; i++) {
        this.box(f, M.greyDark, W / 2 + 0.20, 0.62 + i * 0.70, lz, 0.02, 0.10, 1.48, { collide: false, sdf: false });
      }
      this.box(f, M.rust, W / 2 + 0.21, 0.30 + 1.45, lz + sz * 0.55, 0.03, 0.09, 0.09, { collide: false, sdf: false });
    }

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

    // 内部杂物：干草捆必须落在地板上（原来 ly=0.30 整堆悬空 0.3 m）
    this.hayBale(f, 3.2, 0.0, -2.5, 0.4, 1.0);
    this.hayBale(f, 4.6, 0.0, -2.8, 1.2, 1.0);
    this.hayBale(f, 2.6, 0.0, -1.4, 0.6, 0.9);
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
    this.floorSlab(f, W - 0.5, D - 0.5, 0.46);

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
    // 一块旧门板斜靠在外墙上（有厚度、有碰撞），门洞本身完全敞开
    this.box(f, M.grey, -1.2 - 1.16, 0.30 + 1.12, D / 2 + 0.16, 1.02, 2.2, 0.075,
      { ry: 0.14, rz: 0.02, sdfColor: 0x7c6d59 });
    this.doorZones.push({ x: f.wx(-1.2, D / 2), z: f.wz(-1.2, D / 2), r: 1.6 });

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

    // 室内：隔墙、桌子、长凳（桌子挪到隔墙另一侧，原来正好堵在楼梯下面）
    this.masonryWall(f, 'z', -1.6, -D / 2, 0.8, 0.30, 2.9, 0.16, [{ u: 0.0, v: 1.1, w: 0.9, h: 2.1 }]);
    this.box(f, M.floor, -3.7, 0.30 + 0.72, 0.4, 1.7, 0.08, 0.95, { sdfColor: 0x6a5a48 });
    for (const [dx, dz] of [[-0.75, -0.4], [0.75, -0.4], [-0.75, 0.4], [0.75, 0.4]]) {
      this.box(f, M.grey, -3.7 + dx, 0.30 + 0.36, 0.4 + dz, 0.08, 0.72, 0.08, { collide: false, sdf: false });
    }
    this.box(f, M.grey, -3.7, 0.30 + 0.42, 2.35, 1.6, 0.08, 0.35, { collide: false, sdf: false });
    // 室内地面阴影用暗色地板已足够；加一盏油灯
    const lamp = new THREE.PointLight(0xffb066, 9.0, 15, 1.5);
    lamp.position.set(f.wx(1.4, 1.2), f.wy(2.4), f.wz(1.4, 1.2));
    this.root.add(lamp);

    /* ---- 室内二层（外面看着是两层，里面也必须真有二层）----
       楼板铺满，靠门一侧留一个楼梯洞（x 2.2..3.4, z -3.0..-0.6），
       木楼梯从一层搭到楼板，栏杆沿洞口一圈。 */
    const loftY = 0.30 + 3.10;
    const hole = { x0: 2.15, x1: 3.55, z0: -3.05, z1: -0.55 };
    // 楼板：按洞口切成四块
    const slabT = 0.16;
    const putSlab = (cx, cz, sx, sz) => {
      if (sx < 0.05 || sz < 0.05) return;
      this.box(f, M.floor, cx, loftY, cz, sx, slabT, sz, { color: 0x5d4b39 });
    };
    putSlab((-W / 2 + hole.x0) / 2, 0, hole.x0 - (-W / 2), D - 0.3);            // 左块
    putSlab((hole.x1 + W / 2) / 2, 0, W / 2 - hole.x1, D - 0.3);                // 右块
    putSlab((hole.x0 + hole.x1) / 2, (-D / 2 + hole.z0) / 2, hole.x1 - hole.x0, hole.z0 - (-D / 2)); // 洞前
    putSlab((hole.x0 + hole.x1) / 2, (hole.z1 + D / 2) / 2, hole.x1 - hole.x0, D / 2 - hole.z1);     // 洞后
    // 楼板梁（仰视有结构，不是一张薄纸）
    for (let i = 0; i < 7; i++) {
      const bx = -W / 2 + 0.8 + i * ((W - 1.6) / 6);
      this.box(f, M.greyDark, bx, loftY - slabT / 2 - 0.09, 0, 0.14, 0.18, D - 0.4, { collide: false, sdf: false, color: 0x6f5c47 });
    }
    // 楼梯：13 级踏板（纯视觉）+ 一条连续坡道（实际行走面，不再卡脚）
    {
      const n = 13, rise = (loftY - 0.30) / n, run = (hole.z1 - hole.z0 + 0.5) / n;
      for (let i = 0; i < n; i++) {
        const y = 0.30 + rise * (i + 1);
        const z = hole.z1 - run * (i + 0.5);
        this.box(f, M.greyDark, (hole.x0 + hole.x1) / 2, y - 0.05, z, (hole.x1 - hole.x0) - 0.12, 0.09, run * 1.05,
          { color: 0x7a6549, collide: false });
        // 立板：补上踏板之间的空档，否则从下往上看是一排悬空的板子
        this.box(f, M.greyDark, (hole.x0 + hole.x1) / 2, y - 0.05 - rise * 0.5, hole.z1 - run * (i + 1) + 0.035,
          (hole.x1 - hole.x0) - 0.14, rise + 0.02, 0.05,
          { color: 0x6b5740, collide: false, sdf: false });
      }
      // 行走面：从楼梯口地面平滑爬到二楼楼板
      this.ramp(f, (hole.x0 + hole.x1) / 2, hole.z1 + 0.15, 0.30,
        (hole.x0 + hole.x1) / 2, hole.z0 - 0.10, loftY + 0.10, (hole.x1 - hole.x0) * 0.46);
      // 楼梯侧梁
      for (const sx of [hole.x0 + 0.05, hole.x1 - 0.05]) {
        this.box(f, M.greyDark, sx, 0.30 + 1.55, (hole.z0 + hole.z1) / 2, 0.08, 0.16, (hole.z1 - hole.z0) + 0.5,
          { collide: false, sdf: false, color: 0x6b5740 });
      }
    }
    // 洞口栏杆（三层木条 + 立柱），防止"从二楼洞直接掉下去还看不到边"
    {
      const rail = [
        ['x', hole.x0, hole.z0, hole.z1],
        ['x', hole.x1, hole.z0, hole.z1],
        ['z', hole.z1, hole.x0, hole.x1],
      ];
      for (const [ax, ln, a, b] of rail) {
        const mid = (a + b) / 2, len = Math.abs(b - a);
        for (const yy of [0.34, 0.72, 1.06]) {
          if (ax === 'x') this.box(f, M.greyDark, ln, loftY + yy, mid, 0.07, 0.075, len, { collide: false, sdf: false, color: 0x7d6a51 });
          else this.box(f, M.greyDark, mid, loftY + yy, ln, len, 0.075, 0.07, { collide: false, sdf: false, color: 0x7d6a51 });
        }
        const cnt = Math.max(2, Math.round(len / 0.85));
        for (let i = 0; i <= cnt; i++) {
          const t = a + (len ? (b - a) * (i / cnt) : 0);
          if (ax === 'x') this.box(f, M.greyDark, ln, loftY + 0.56, t, 0.075, 1.12, 0.075, { collide: false, sdf: false, color: 0x6f5c47 });
          else this.box(f, M.greyDark, t, loftY + 0.56, ln, 0.075, 1.12, 0.075, { collide: false, sdf: false, color: 0x6f5c47 });
        }
      }
    }
    // 二层天花：屋顶内衬，抬头不再直接看到单面的屋面片（半边透空就是这么来的）
    this.vis(f, M.soffit, 0, 0.30 + wallH - 0.06, 0, W - 0.3, 0.06, D - 0.3, { color: 0x6a5741 });
    // 二层阁楼一点杂物
    this.box(f, M.greyDark, -3.4, loftY + 0.55, -2.2, 1.1, 0.9, 0.8, { color: 0x6d5a44 });
    this.box(f, M.greyDark, 3.2, loftY + 0.35, 2.4, 0.7, 0.5, 0.9, { color: 0x77634c });
    const lamp2 = new THREE.PointLight(0xffd3a0, 6.0, 13, 1.5);
    lamp2.position.set(f.wx(-1.2, -1.0), f.wy(loftY + 1.5), f.wz(-1.2, -1.0));
    this.root.add(lamp2);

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
    this.floorSlab(f, W - 0.3, D - 0.3, 0.24);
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

  barrel(x, z, tipped = false, groundY = null) {
    const M = this.mats;
    // 坡地上只看中心点会悬空：取落点周围一圈的最低地面，让桶"坐"进坡里
    // groundY：明确给死落地标高（地堡基坑/室内地板上），不再按自然地形取高
    let y = groundY != null ? groundY : terrainHeight(x, z);
    for (const [ox, oz] of [[0.28, 0], [-0.28, 0], [0, 0.28], [0, -0.28]]) {
      if (groundY == null) y = Math.min(y, terrainHeight(x + ox, z + oz));
    }
    y -= 0.02;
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
    const variants = [0, 1, 2, 3].map(() => makeRockGeo(rng, 4));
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
      if (s > 0.32) {
        // 只有"矮到能当下脚点"的石头才给 step，否则玩家走过路边会瞬间被弹到石顶（像瞬移）
        const stepOK = (topY - hMin) <= 0.58;
        this.colliders.push({
          cx: x, cz: z, yaw: 0, hx: rad * 0.86, hz: rad * 0.86,
          minY: hMin - 0.6, maxY: topY, step: stepOK,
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
    this.bunkerFrame = f;   // 调试/测试用：地堡局部坐标系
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
      dome.position.set(px, domeY - 1.55, pz);
      dome.rotation.y = Math.atan2(Math.cos(rot), -Math.sin(rot));
      dome.castShadow = true; dome.receiveShadow = true;
      this.root.add(dome);
      // 裙脚：半球赤道压在坡面上会露出一圈"悬在半空"的边，往下补一段倒锥形
      // 岩体插进土里，边缘就再也看不出来
      const skirt = new THREE.Mesh(
        new THREE.CylinderGeometry(6.55, 7.35, 4.2, 28, 1, true), M.rockBig,
      );
      skirt.position.set(px, domeY - 1.55 - 1.85, pz);
      skirt.rotation.y = Math.atan2(Math.cos(rot), -Math.sin(rot));
      skirt.castShadow = true; skirt.receiveShadow = true;
      this.root.add(skirt);
      this.sdf.addSphere(px, domeY - 0.2, pz, 6.2, 0x4a4a40);
      // 封土堆也要有实体：以前只有一张"看得见、穿得过"的球形壳
      const ring = [
        { y: 0.55, r: 5.9 }, { y: 1.75, r: 5.3 }, { y: 2.75, r: 4.3 }, { y: 3.55, r: 2.9 },
      ];
      for (const g of ring) {
        this.collider(px, domeY - 1.55 + g.y, pz, g.r * 0.72, 0.62, g.r * 0.72, 0);
      }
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
    // 门楣压在墙顶上（以前固定在 doorTopL+0.42，墙不够高时整条悬在门洞上方）
    this.box(f, M.roofRust, 0.345, THl + 0.09, BUNKER.z0 - 0.24, 1.95, 0.18, 0.66, { collide: false, sdf: false });
    this.doorZones.push({ x: f.wx(0.345, BUNKER.z0), z: f.wz(0.345, BUNKER.z0), r: 1.7 });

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
      const yb = -2.6, yt = top + 0.35;
      this.box(f, W, lx, (yb + yt) / 2, lz, sx, yt - yb, sz, { sdfColor: 0x63645e });
    };
    // 走廊
    wall(C.x0 - 0.25, (C.z0 + C.z1) / 2, 0.5, C.z1 - C.z0 + 0.3, corTopL);
    wall(C.x1 + 0.25, (C.z0 + C.z1) / 2, 0.5, C.z1 - C.z0 + 0.3, corTopL);
    this.box(f, W, (C.x0 + C.x1) / 2, corTopL + 0.55, (C.z0 + C.z1) / 2 + 0.15, C.x1 - C.x0 + 1.4, 0.4, C.z1 - C.z0 + 0.6, { sdfColor: 0x5b5c56 });
    this.vis(f, M.floor, (C.x0 + C.x1) / 2, 0.02, (C.z0 + C.z1) / 2 + 0.15, C.x1 - C.x0, 0.06, C.z1 - C.z0 + 0.3);
    // 主室
    // 南墙（原 R.z0 一侧）：中间留 1.5 m 门洞通往下一层（下层地堡）
    {
      const wz = R.z0 - 0.25, lt = 2.05;
      const leftW = (0.10 - (R.x0 - 0.5));
      const rightW = ((R.x1 + 0.5) - 1.60);
      wall((R.x0 - 0.5 + 0.10) / 2, wz, leftW, 0.5, romTopL);
      wall((1.60 + R.x1 + 0.5) / 2, wz, rightW, 0.5, romTopL);
      // 门洞上方过梁
      this.box(f, W, 0.85, (lt + romTopL + 0.35) / 2, wz, 1.5, Math.max(0.2, romTopL + 0.35 - lt), 0.5, { sdfColor: 0x5d5e58 });
    }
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
      const L = new THREE.PointLight(color, 74.0, 17.0, 1.6);
      L.position.copy(m.position);
      this.root.add(L);
      return L;
    };
    bulb(0.3, 4.4, corTopL, 0xffd6ab);
    this.tombLamp = bulb(-0.2, -4.6, romTopL, 0xffd9b6);

    // ---------- 基坑杂物 ----------
    for (let i = 0; i < 4; i++) {
      this.box(f, M.hay, 2.85, 0.16, 13.1 + i * 0.03, 0.62, 0.3, 0.42, { ry: 0.12 * i, sdf: false, color: 0xb9a878 });
    }
    this.barrel(f.wx(2.75, 8.4), f.wz(2.75, 8.4), false, fl + 0.02);
    // 基坑里再堆点工事杂物：沙袋、木箱、卷起的油布、废油桶
    for (let i = 0; i < 5; i++) {
      this.box(f, M.hay, -2.9, 0.18 + i * 0.22, 10.4 + i * 0.55, 0.95, 0.22, 0.42,
        { ry: 0.06 * i, sdf: false, color: 0xb3a276 });
    }
    this.crate(f, -2.6, 0.02, 13.6, 0.85, 0.35);
    this.barrel(f.wx(-2.4, 8.0), f.wz(-2.4, 8.0), false, fl + 0.02);
    this.box(f, M.rust, 1.9, 0.06, 12.2, 0.9, 0.09, 1.1, { ry: 0.5, collide: false, sdf: false });

    // ---------- 主室再加陈设（原先只有几个箱子，太空）----------
    // 靠后墙的工具台 + 台钳 + 挂板
    {
      const bx = (R.x0 + R.x1) / 2, bz = R.z0 + 0.75;
      this.box(f, M.greyDark, bx, 0.44, bz, 2.4, 0.09, 0.72, { color: 0x6b5844 });
      for (const dx of [-1.05, 1.05]) for (const dz of [-0.28, 0.28]) {
        this.box(f, M.greyDark, bx + dx, 0.22, bz + dz, 0.09, 0.44, 0.09, { collide: false, sdf: false, color: 0x5d4c3a });
      }
      this.box(f, M.rust, bx - 0.55, 0.58, bz, 0.34, 0.2, 0.26, { collide: false, sdf: false });
      this.box(f, M.rust, bx + 0.62, 0.60, bz + 0.02, 0.5, 0.16, 0.2, { collide: false, sdf: false });
      // 挂板 + 工具
      this.box(f, M.greyDark, bx, 1.55, R.z0 + 0.42, 2.2, 0.9, 0.06, { collide: false, sdf: false, color: 0x7a6650 });
      for (let i = 0; i < 6; i++) {
        this.box(f, M.rust, bx - 0.85 + i * 0.34, 1.55, R.z0 + 0.47, 0.05, 0.55 + (i % 2) * 0.2, 0.04, { collide: false, sdf: false });
      }
    }
    // 折叠椅 + 行军床
    {
      const cx = R.x1 - 1.0, cz = R.z0 + 3.1;
      this.box(f, M.greyDark, cx, 0.42, cz, 0.62, 0.07, 0.52, { color: 0x6a5744 });
      this.box(f, M.greyDark, cx, 0.66, cz - 0.24, 0.62, 0.5, 0.06, { collide: false, sdf: false, color: 0x6a5744 });
      for (const dx of [-0.26, 0.26]) for (const dz of [-0.22, 0.22]) {
        this.box(f, M.rust, cx + dx, 0.21, cz + dz, 0.04, 0.42, 0.04, { collide: false, sdf: false });
      }
      this.box(f, M.greyDark, R.x0 + 1.2, 0.42, R.z1 - 0.7, 0.78, 0.12, 1.85, { color: 0x88714f });
      for (const dz of [-0.8, 0.8]) this.box(f, M.rust, R.x0 + 1.2, 0.2, R.z1 - 0.7 + dz, 0.7, 0.4, 0.06, { collide: false, sdf: false });
    }
    // 顶板下垂的电缆与灯泡线
    for (let i = 0; i < 5; i++) {
      this.box(f, M.dark, R.x0 + 0.8 + i * 1.05, romTopL - 0.12 - (i % 2) * 0.06, (R.z0 + R.z1) / 2 + 0.4, 0.05, 0.05, 2.4,
        { collide: false, sdf: false });
    }
    // 墙上的电台与地图板
    this.box(f, M.rust, R.x0 + 0.42, 1.12, R.z0 + 4.0, 0.24, 0.5, 0.7, { collide: false, sdf: false });
    this.box(f, M.greyDark, R.x1 - 0.42, 1.55, R.z0 + 4.4, 0.06, 0.75, 1.05, { collide: false, sdf: false, color: 0x8a7554 });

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

    /* ---------- 下层延伸：设备间（主室南侧再下一层） ----------
       原来主室尽头就是一堵墙，坑道没有任何纵深。这里接一段下行楼梯，
       到底是一间发电机房 + 一条短支廊，玩家能感觉到"地下设施"的规模。 */
    {
      const L = { x0: -2.4, x1: 2.2, z0: -14.8, z1: -8.4 };
      const downY = -1.38, ceilL = 0.55;
      const LW = M.concrete, LWM = M.concreteDark;
      const boxL = (lx, ly, lz, sx, sy, sz, o = {}) => this.box(f, o.mat || LW, lx, ly, lz, sx, sy, sz,
        { sdfColor: o.sdfColor ?? 0x60615b, ...o });

      // 地坪
      this.vis(f, M.floor, (L.x0 + L.x1) / 2, downY + 0.015, (L.z0 + L.z1) / 2, L.x1 - L.x0, 0.05, L.z1 - L.z0);

      // 天花分两段：主房间是低顶（0.55），楼梯井是高顶（到主室顶），
      // 中间用一块竖板封住，避免从下往上看穿到天空。
      const zB = -10.6;                       // 楼梯井与主房间的分界
      boxL((L.x0 + L.x1) / 2, ceilL + 0.22, (L.z0 + zB) / 2, L.x1 - L.x0 + 1.1, 0.44, Math.abs(zB - L.z0) + 0.4,
        { sdfColor: 0x53544e });
      boxL((L.x0 + L.x1) / 2, romTopL + 0.62, (zB + L.z1) / 2, L.x1 - L.x0 + 1.1, 0.5, Math.abs(L.z1 - zB) + 0.4,
        { sdfColor: 0x53544e });
      boxL((L.x0 + L.x1) / 2, (ceilL + 0.44 + romTopL + 0.37) / 2, zB, L.x1 - L.x0 + 1.1,
        Math.max(0.2, romTopL + 0.37 - ceilL - 0.44), 0.18, { sdfColor: 0x55564f });

      // 四面墙（北面留楼梯口）
      const wy0 = -3.4, wy1 = ceilL + 0.45;
      const WW = (lx, lz, sx, sz) => this.box(f, LW, lx, (wy0 + wy1) / 2, lz, sx, wy1 - wy0, sz, { sdfColor: 0x62635d });
      WW((L.x0 + L.x1) / 2, L.z0 - 0.25, L.x1 - L.x0 + 1.0, 0.5);
      WW(L.x0 - 0.25, (L.z0 + L.z1) / 2, 0.5, L.z1 - L.z0 + 0.6);
      WW(L.x1 + 0.25, (L.z0 + L.z1) / 2, 0.5, L.z1 - L.z0 + 0.6);
      // 北墙：楼梯口两侧各一段（开口和主室南墙门洞完全对齐 x 0.10~1.60）
      WW((-2.9 + 0.10) / 2, L.z1 + 0.25, 3.0, 0.5);
      WW((1.60 + 2.7) / 2, L.z1 + 0.25, 1.1, 0.5);

      // 下行楼梯：踏板（视觉）+ 坡道（行走）
      {
        const n = 8, y0 = -0.02, y1 = downY + 0.02, zA = -8.45;
        const riseB = (y1 - y0) / n;
        for (let i = 0; i < n; i++) {
          const t = (i + 1) / n;
          const y = y0 + (y1 - y0) * t;
          const z = zA + (zB - zA) * (i + 0.5) / n;
          this.box(f, LWM, 0.85, y - 0.05, z, 1.42, 0.09, Math.abs(zB - zA) / n * 1.05,
            { collide: false, sdf: false, color: 0x6d6e67 });
          // 立板
          this.box(f, LWM, 0.85, y - 0.05 - riseB * 0.5, zA + (zB - zA) * (i + 1) / n - 0.03,
            1.40, Math.abs(riseB) + 0.02, 0.05,
            { collide: false, sdf: false, color: 0x63645e });
        }
        this.ramp(f, 0.85, zA, y0, 0.85, zB, y1, 0.70);
        // 楼梯井两侧的墙（从下一直砌到主室顶，防止侧面看穿）
        for (const sx of [-0.78, 0.78]) {
          this.box(f, LW, 0.85 + sx, (wy0 + romTopL + 0.4) / 2, (zA + zB) / 2, 0.14,
            romTopL + 0.4 - wy0, Math.abs(zB - zA) + 0.4, { sdfColor: 0x5f605a });
        }
      }

      // 设备：发电机组 + 配电柜 + 管线 + 料箱（全部摆在楼梯井以外的深处）
      boxL(-1.0, downY + 0.52, -13.0, 1.7, 1.04, 1.0, { mat: M.rust });
      this.box(f, M.rust, -1.0, downY + 1.08, -13.0, 1.5, 0.1, 0.86, { collide: false, sdf: false });
      this.box(f, M.dark, -1.55, downY + 0.72, -12.55, 0.34, 0.34, 0.3, { collide: false, sdf: false });
      for (let i = 0; i < 4; i++) {
        this.box(f, M.rust, -1.0, downY + 0.2 + i * 0.06, -13.65 + i * 0.02, 1.6, 0.05, 0.6, { collide: false, sdf: false });
      }
      boxL(1.55, downY + 0.85, -12.1, 0.62, 1.7, 0.5, { mat: LWM, sdfColor: 0x55564f });
      for (let i = 0; i < 3; i++) this.box(f, M.rust, 1.24, downY + 0.4 + i * 0.5, -12.1, 0.03, 0.3, 0.34, { collide: false, sdf: false });
      // 顶板管线
      for (let i = 0; i < 3; i++) {
        this.box(f, M.rust, -1.6 + i * 1.5, ceilL - 0.08, (L.z0 + zB) / 2, 0.1, 0.1, Math.abs(zB - L.z0) - 0.8,
          { collide: false, sdf: false });
      }
      // 木箱与油桶（都带碰撞）
      this.crate(f, -1.55, downY + 0.02, -11.5, 0.82, 0.3);
      this.crate(f, -0.62, downY + 0.02, -11.35, 0.7, -0.5);
      // 油桶（直接摆位，不能用地面吸附版本：这里是地下）
      {
        const b = new THREE.Mesh(new THREE.CylinderGeometry(0.29, 0.29, 0.86, 12, 1, false), M.rust);
        b.position.set(f.wx(1.35, -13.6), fl + downY + 0.45, f.wz(1.35, -13.6));
        b.castShadow = true; b.receiveShadow = true;
        this.root.add(b);
        this.collider(b.position.x, b.position.y, b.position.z, 0.3, 0.43, 0.3, 0);
      }
      // 一盏工作灯
      {
        const L3 = new THREE.PointLight(0xffdcc2, 17.0, 13.0, 1.7);
        L3.position.set(f.wx(-0.2, -12.2), fl + 0.34, f.wz(-0.2, -12.2));
        this.root.add(L3);
        this.vis(f, M.dark, -0.2, ceilL - 0.06, -12.2, 0.02, 0.16, 0.02);
      }
      // 登记为有顶地下空间
      this.underground.push({
        cx: f.wx((L.x0 + L.x1) / 2, (L.z0 + L.z1) / 2), cz: f.wz((L.x0 + L.x1) / 2, (L.z0 + L.z1) / 2),
        yaw: rot, hx: (L.x1 - L.x0) / 2 + 0.3, hz: (L.z1 - L.z0) / 2 + 0.2,
        floor: fl + downY, ceil: fl + ceilL,
      });
    }

    return f;
  }

  /* =====================================================================
     树木
     ===================================================================== */
  /* =====================================================================
     第五批扩建
     A 废弃村庄（南） / B 森林营地（东北） / C 工业废弃区（东） /
     D 地下设备间（复用现有地堡主室） / E 道路与自然边缘过渡
     ===================================================================== */

  /** 登记一个容器点位。y 取脚印范围内最高的地形，避免坡地上半截埋进土里；
      tilt=[rx,rz] 只给户外用，室内一律直立（用户明确要求屋里绝不能歪） */
  addContainer(type, x, z, yaw, zone, tilt) {
    let h = terrainHeight(x, z);
    for (const [dx, dz] of [[0.5, 0], [-0.5, 0], [0, 0.5], [0, -0.5], [0.36, 0.36], [-0.36, 0.36], [0.36, -0.36], [-0.36, -0.36]]) {
      h = Math.max(h, terrainHeight(x + dx, z + dz));
    }
    this.containerSpots.push({
      id: zone + '-' + type + '-' + (this.containerSpots.length + 1),
      type, x, z, yaw, zone, tilt: tilt || null, y: h + 0.015,
    });
  }

  /** 指定标高的容器（放在桌面 / 地下室内）——室内不做倾斜 */
  addContainerAt(type, x, z, y, yaw, zone) {
    this.containerSpots.push({
      id: zone + '-' + type + '-' + (this.containerSpots.length + 1),
      type, x, z, yaw, zone, tilt: null, snap: false, y,
    });
  }

  /**
   * 容器摆位求解：把每个容器从墙里/别的容器里推出来，再按地面重新落地。
   * 解决三类"摆放异常"：
   *   1) 半个箱子嵌进墙里（OBB 相交 → 沿最浅轴推出）
   *   2) 两个箱子叠在一起互相穿模（圆盘分离）
   *   3) 坡地上悬空 / 半截埋土（按脚印范围重新取最高地面）
   * 放在桌面上的容器（snap:false）不做竖直调整，只做横向避让。
   */
  sanitizeContainerSpots() {
    const list = this.containerSpots;
    const cols = this.colliders;
    const info = (s) => {
      const t = TYPES[s.type] || { size: [0.8, 0.8, 0.6] };
      const w = t.size[0], d = t.size[2], h = t.size[1];
      return { hw: w / 2, hd: d / 2, h, rc: Math.hypot(w, d) * 0.5 };
    };
    const moved = [];
    for (const s of list) { s._ox = s.x; s._oz = s.z; }

    /* 第一步：先找到"脚下的承重面"。室内地板是一块比地形高 0.2~1.5 m 的大板，
       以前直接用地形高度放箱柜，柜子会陷进地板里（看起来像穿模）。 */
    const supportY = (s) => {
      const gy = terrainHeight(s.x, s.z);
      let best = gy;
      for (const o of cols) {
        if (o.hx < 0.30 || o.hz < 0.30) continue;      // 小构件不当地面
        if (o.maxY < gy - 0.05 || o.maxY > gy + 2.2) continue;
        const dx = s.x - o.cx, dz = s.z - o.cz;
        const oc = Math.cos(o.yaw || 0), os = Math.sin(o.yaw || 0);
        const lx = Math.abs(dx * oc - dz * os), lz = Math.abs(dx * os + dz * oc);
        if (lx <= o.hx + 0.15 && lz <= o.hz + 0.15) best = Math.max(best, o.maxY);
      }
      return best;
    };
    for (const s of list) {
      if (s.snap === false) continue;
      s.y = supportY(s) + 0.015;
      // 野外容器：坡地上按脚下最低地面落地，别浮在半空
      if (!this.footprints.some((fp) => Math.hypot(s.x - fp.x, s.z - fp.z) < fp.r * 0.85)) {
        let g = terrainHeight(s.x, s.z);
        for (const [ox, oz] of [[0.35, 0], [-0.35, 0], [0, 0.35], [0, -0.35]]) {
          g = Math.min(g, terrainHeight(s.x + ox, s.z + oz));
        }
        s.y = Math.min(s.y, g + 0.015);
      }
    }

    /* 第二步：室内容器靠墙摆——按"这里住的人会把柜子放在哪"来放。
       规则：找最近的一面墙（薄且足够高），背面贴墙留 7cm，正面朝屋里，
       沿墙方向自动避开已占用的位置。散落在屋子正中间的箱子会被推到墙边。 */
    const indoor = (x, z) => this.footprints.some((fp) => Math.hypot(x - fp.x, z - fp.z) < fp.r * 0.85);
    const placed = [];
    for (const s of list) {
      if (s.snap === false) continue;
      if (!indoor(s.x, s.z)) continue;
      const { hw, hd, h } = info(s);
      let best = null;
      for (const o of cols) {
        if (o.maxY < s.y + 1.0) continue;                 // 不够高，不像墙
        if (o.minY > s.y + 1.0) continue;                 // 悬空横梁
        const thin = Math.min(o.hx, o.hz), long = Math.max(o.hx, o.hz);
        if (thin > 0.45 || long < 0.9) continue;
        const dx = s.x - o.cx, dz = s.z - o.cz;
        const oc = Math.cos(o.yaw || 0), os = Math.sin(o.yaw || 0);
        const lx = dx * oc - dz * os, lz = dx * os + dz * oc;
        const ex = Math.max(0, Math.abs(lx) - o.hx), ez = Math.max(0, Math.abs(lz) - o.hz);
        const d = Math.hypot(ex, ez);
        if (d > 2.8) continue;
        if (!best || d < best.d) {
          let nx, nz, off, alongHalf, alongPos;
          if (o.hx <= o.hz) {
            const sg = lx >= 0 ? 1 : -1;
            nx = sg * oc; nz = sg * -os;                     // 世界法线
            off = o.hx; alongHalf = o.hz - hw - 0.05;
            alongPos = clamp(lz, -alongHalf, alongHalf);
            // 世界点 = 中心 + 法线*off + 切向*alongPos
            const tx = os, tz = oc;                          // 局部 y 轴
            best = { d, nx, nz, px: o.cx + nx * off + tx * alongPos, pz: o.cz + nz * off + tz * alongPos };
          } else {
            const sg = lz >= 0 ? 1 : -1;
            nx = sg * os; nz = sg * oc;
            off = o.hz; alongHalf = o.hx - hw - 0.05;
            alongPos = clamp(lx, -alongHalf, alongHalf);
            const tx = oc, tz = -os;                         // 局部 x 轴
            best = { d, nx, nz, px: o.cx + nx * off + tx * alongPos, pz: o.cz + nz * off + tz * alongPos };
          }
        }
      }
      if (!best) continue;
      const back = hd + 0.07;
      let x = best.px + best.nx * back;
      let z = best.pz + best.nz * back;
      // 沿墙滑开，别和同一面墙上的别的容器叠住
      const tx = -best.nz, tz = best.nx;
      for (let k = 0; k < 6; k++) {
        const hit = placed.find((p) => Math.hypot(p.x - x, p.z - z) < (p.r + Math.max(hw, hd) + 0.14));
        if (!hit) break;
        const sgn = ((k & 1) ? 1 : -1) * Math.ceil((k + 1) / 2);
        x += tx * sgn * 0.55;
        z += tz * sgn * 0.55;
      }
      // 门口不是放柜子的地方：门洞半径内一律不靠
      if (this.doorZones.some((d) => Math.hypot(x - d.x, z - d.z) < d.r)) continue;
      s.x = x; s.z = z;
      s.yaw = Math.atan2(best.nx, best.nz);                   // 正面朝屋里（模型正面是 +z）
      s._ox = x; s._oz = z;                                   // 靠墙是"设计位置"，不再被位移封顶拉回
      placed.push({ x: s.x, z: s.z, r: Math.max(hw, hd) });
    }

    for (let iter = 0; iter < 5; iter++) {
      for (const s of list) {
        const { hw, hd, h, rc } = info(s);
        const yaw = s.yaw || 0;
        const cs = Math.cos(yaw), sn = Math.sin(yaw);
        let pushX = 0, pushZ = 0;
        if (s.snap !== false) {
          for (const o of cols) {
            if (o.hx < 0.02 || o.hz < 0.02) continue;
            // 竖直方向不重叠就不算挡路：地板/台阶在脚下、天花板在头顶
            if (o.maxY <= s.y + 0.16) continue;
            if (o.minY >= s.y + h * 0.62) continue;
            // 容器中心转到碰撞体局部坐标
            const dx = s.x - o.cx, dz = s.z - o.cz;
            const oc = Math.cos(o.yaw || 0), os = Math.sin(o.yaw || 0);
            const lx = dx * oc - dz * os;
            const lz = dx * os + dz * oc;
            // 用容器的外接圆半径近似，避免"箱角刚擦到墙"就整箱弹开
            const rad = rc * 0.86;
            const ox = o.hx + rad - Math.abs(lx);
            const oz = o.hz + rad - Math.abs(lz);
            if (ox > 0 && oz > 0) {
              // 沿最浅的一侧推出
              if (ox < oz) {
                const sgn = lx >= 0 ? 1 : -1;
                pushX += sgn * (ox + 0.03) * oc;
                pushZ += sgn * (ox + 0.03) * -os;
              } else {
                const sgn = lz >= 0 ? 1 : -1;
                pushX += sgn * (oz + 0.03) * os;
                pushZ += sgn * (oz + 0.03) * oc;
              }
            }
          }
        }
        if (pushX || pushZ) {
          const len = Math.hypot(pushX, pushZ);
          const cap = 2.4;
          const k = len > cap ? cap / len : 1;
          s.x += pushX * k;
          s.z += pushZ * k;
          moved.push(s.id);
        }
      }
      // 容器之间互相分开（同一次迭代里逐步推开，避免抖）
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const a = list[i], b = list[j];
          const ra = info(a).rc * 0.92, rb = info(b).rc * 0.92;
          let dx = b.x - a.x, dz = b.z - a.z;
          let d = Math.hypot(dx, dz);
          const need = ra + rb + 0.10;
          if (d < 1e-4) { dx = 0.01; dz = 0.01; d = 0.014; }
          if (d < need) {
            const k = (need - d) / 2;
            const ux = dx / d, uz = dz / d;
            if (a.snap !== false) { a.x -= ux * k; a.z -= uz * k; }
            if (b.snap !== false) { b.x += ux * k; b.z += uz * k; }
            moved.push(a.id, b.id);
          }
        }
      }
    }
    // 落地：坡地上取脚印范围内最高地面，箱子四角都不会悬空也不会埋进土里
    let adjusted = 0;
    for (const s of list) {
      // 位移封顶：最多离原位 1.2 m，避免被推到门口、水里或别的隔间
      const dx = s.x - s._ox, dz = s.z - s._oz;
      const dd = Math.hypot(dx, dz);
      if (dd > 1.2) { s.x = s._ox + dx / dd * 1.2; s.z = s._oz + dz / dd * 1.2; }
      delete s._ox; delete s._oz;
      if (s.snap === false) continue;
      // 位置挪过之后重新落一次地：取脚印范围内最高地面，或踩在室内地板 / 台阶上
      let h = terrainHeight(s.x, s.z);
      for (const [dx, dz] of [[0.42, 0], [-0.42, 0], [0, 0.42], [0, -0.42],
        [0.30, 0.30], [-0.30, 0.30], [0.30, -0.30], [-0.30, -0.30]]) {
        h = Math.max(h, terrainHeight(s.x + dx, s.z + dz));
      }
      h = Math.max(h, supportY(s));
      const ny = h + 0.015;
      if (Math.abs(ny - s.y) > 0.004) adjusted++;
      s.y = ny;
    }
    this.containerFix = { moved: new Set(moved).size, adjusted };
    return this.containerFix;
  }

  /** 山墙（三角部分用递减的横板叠出来，远看不穿） */
  gableWall(f, axis, line, W, RH, base, mat, o = {}) {
    // 三角山墙用递减的横板叠出来：步数越多轮廓越平顺（默认 12 步）
    const steps = o.steps || 12;
    const th = o.thick ?? 0.26;
    const col = o.color ?? 0xe6dfd2;
    for (let i = 0; i < steps; i++) {
      const t0 = i / steps, t1 = (i + 1) / steps;
      const w = W * (1 - (t0 + t1) / 2);
      const y = base + RH * (t0 + t1) / 2;
      const h = RH / steps * 1.12;
      if (axis === 'x') this.box(f, mat, 0, y, line, w, h, th, { collide: false, sdf: false, color: col });
      else this.box(f, mat, line, y, 0, th, h, w, { collide: false, sdf: false, color: col });
    }
  }

  /** 双坡屋顶（两片斜面 + 脊瓦），返回屋脊高度 */
  gableRoof(f, W, D, base, RH, mat, color = 0x8a8f96) {
    const slope = Math.atan2(RH, D / 2);
    const len = Math.hypot(D / 2, RH) + 0.55;
    for (const s of [-1, 1]) {
      this.box(f, mat, 0, base + RH / 2, s * D / 4, W + 0.80, 0.10, len, {
        rx: s * slope, collide: false, sdf: false, color,
      });
    }
    this.box(f, mat, 0, base + RH + 0.04, 0, W + 0.86, 0.12, 0.30, { collide: false, sdf: false, color: 0x74787e });
  }

  /** 小箱子/道具堆（真正的实体，可站上去） */
  smallCrate(f, lx, ly, lz, s = 0.55, ry = 0) {
    const M = this.mats;
    this.box(f, M.grey, lx, ly + s / 2, lz, s, s * 0.92, s * 0.86, { ry, color: 0xa9895f });
  }

  /**
   * 废弃村舍：石基 + 灰泥墙 + 木门框（门洞直接可进）+ 窗洞 + 双坡瓦顶
   */
  buildCottage(px, pz, rot, o = {}) {
    const M = this.mats;
    const W = o.w || 5.4, D = o.d || 4.2, H = o.h || 2.55, RH = o.rh || 1.30;
    // 台基按中心地坪取平（地形已在村舍周围抹平）
    const gy = terrainHeight(px, pz);
    const f = new Frame(px, gy, pz, rot);
    const plinth = 0.30;
    this.footprints.push({ x: px, z: pz, r: Math.max(W, D) * 0.62 + 1.5 });

    // 石砌台基（向下埋 2.6 m，坡地上不露悬空底边）
    this.box(f, M.stone, 0, plinth - 1.3, 0, W + 0.40, 2.6, D + 0.40, { sdfColor: 0x5a5750 });
    this.footing(f, W / 2 + 0.20, D / 2 + 0.20, { h: 0.44, out: 0.26 });
    // 室内地板
    this.box(f, M.floor, 0, plinth + 0.02, 0, W - 0.12, 0.05, D - 0.12, { collide: false, sdf: false });

    const dw = 1.34, dh = 2.18;
    const doorU = o.doorU ?? -0.9;
    // 前墙（门 + 窗）；broken 的破屋直接塌掉大半前墙，从缺口走进去
    const open = o.openFront === true;
    this.masonryWall(f, 'x', -D / 2, -W / 2, W / 2, plinth, H, 0.30, open ? [
      { u: 0, v: (H + 0.4) / 2, w: W - 1.5, h: H + 0.6 },
    ] : [
      { u: doorU, v: dh / 2, w: dw, h: dh },
      { u: doorU > 0 ? -1.5 : 1.5, v: 1.55, w: 0.95, h: 0.95 },
    ]);
    // 后墙（两窗，其中一扇打碎）
    this.masonryWall(f, 'x', D / 2, -W / 2, W / 2, plinth, H, 0.30, [
      { u: -1.35, v: 1.55, w: 0.9, h: 0.95 },
      { u: 1.25, v: 1.55, w: 0.9, h: 0.95 },
    ]);
    // 两侧山墙
    this.masonryWall(f, 'z', -W / 2, -D / 2, D / 2, plinth, H, 0.30, [{ u: 0.4, v: 1.55, w: 0.8, h: 0.9 }]);
    this.masonryWall(f, 'z', W / 2, -D / 2, D / 2, plinth, H, 0.30, []);

    // （室内挡土台见 buildCottage 尾部；此处不放实体，避免堵门）
    // 窗框 / 窗台 / 玻璃（有的碎了）
    if (!open) this.windowUnit(f, 'x', -D / 2 - 0.02, doorU > 0 ? -1.5 : 1.5, 1.075, 0.95, 0.95, { broken: o.broken !== false, noSill: true });
    this.windowUnit(f, 'x', D / 2 + 0.02, -1.35, 1.075, 0.9, 0.95, { broken: true, noSill: true });
    this.windowUnit(f, 'x', D / 2 + 0.02, 1.25, 1.075, 0.9, 0.95, { broken: false, noSill: true });
    this.windowUnit(f, 'z', -W / 2 - 0.02, 0.4, 1.10, 0.8, 0.9, { broken: true, noSill: true });
    // 室内侧的窄石窗台（不横穿墙面）
    for (const [ax, ln, uu, bb] of [['x', -D / 2 + 0.14, doorU > 0 ? -1.5 : 1.5, 1.075], ['x', D / 2 - 0.14, -1.35, 1.075], ['x', D / 2 - 0.14, 1.25, 1.075]]) {
      this.vis(f, M.plinth, uu, bb - 0.09, ln, 1.0, 0.07, 0.24);
    }

    // 门框 + 半开的门扇
    const dTop = plinth + dh;
    this.box(f, M.frameWood, doorU - dw / 2 - 0.06, plinth + dh / 2, -D / 2, 0.12, dh, 0.36, { collide: false, color: 0x6c5f4f });
    this.box(f, M.frameWood, doorU + dw / 2 + 0.06, plinth + dh / 2, -D / 2, 0.12, dh, 0.36, { collide: false, color: 0x6c5f4f });
    this.box(f, M.frameWood, doorU, dTop + 0.06, -D / 2, dw + 0.24, 0.12, 0.36, { collide: false, color: 0x6c5f4f });
    if (o.door !== false) {
      const dl = new THREE.Mesh(new THREE.BoxGeometry(dw - 0.10, dh - 0.10, 0.05), M.greyDark);
      const dlx = doorU - dw * 0.55, dlz = -D / 2 + 0.20;
      dl.position.set(f.wx(dlx, dlz), f.wy(plinth + dh / 2), f.wz(dlx, dlz));
      dl.rotation.y = rot + 1.28;
      dl.castShadow = true; dl.receiveShadow = true;
      this.root.add(dl);
      // 门扇也是实体：以前只有一块薄板，人走过去直接穿过去
      this.collider(f.wx(dlx, dlz), f.wy(plinth + dh / 2), f.wz(dlx, dlz),
        (dw - 0.10) / 2, (dh - 0.10) / 2, 0.07, rot + 1.28);
    }
    // 门槛石
    this.box(f, M.plinth, doorU, plinth + 0.03, -D / 2 + 0.06, dw + 0.2, 0.10, 0.5, { color: 0x7d766b });
    // 记下门洞位置：容器靠墙摆放时要绕开，不能再把柜子推到门口
    this.doorZones.push({ x: f.wx(doorU, -D / 2), z: f.wz(doorU, -D / 2), r: 1.55 });

    // 门口石阶：从门槛逐级向下走到屋外真实地面，每级 0.22 m，最多 12 级
    {
      let top = plinth + 0.02;
      let lz = -D / 2 - 0.24;
      for (let i = 0; i < 12; i++) {
        const gx = f.wx(doorU, lz), gz = f.wz(doorU, lz);
        const g = terrainHeight(gx, gz) - f.y;
        if (top - g < 0.12) break;                 // 已贴地
        const hgt = Math.max(0.20, top - g + 0.34); // 一直埋到地下，坡地上不悬空
        this.box(f, M.plinth, doorU, top - hgt / 2, lz, dw + 0.62, hgt, 0.38, { color: 0x736d62 });
        top -= 0.22;
        lz -= 0.36;
      }
    }

    // 山墙（略微内缩，让屋檐盖住阶梯轮廓）+ 屋顶
    this.gableWall(f, 'x', -D / 2 + 0.03, W - 0.04, RH, plinth + H, M.plaster, { steps: 14, thick: 0.30 });
    this.gableWall(f, 'x', D / 2 - 0.03, W - 0.04, RH, plinth + H, M.plaster, { steps: 14, thick: 0.30 });
    this.gableRoof(f, W, D, plinth + H, RH, o.roofMat || M.roofSlate, o.roofColor ?? 0xd8dcdf);
    // 檐底望板：把屋檐出挑的底面从"纯黑洞"变成能看见的木望板
    for (const sx2 of [-1, 1]) {
      this.vis(f, M.soffit, 0, plinth + H + 0.02, sx2 * (D / 2 + 0.16), W + 0.42, 0.05, 0.62);
    }
    for (const sx2 of [-1, 1]) {
      this.vis(f, M.soffit, sx2 * (W / 2 + 0.16), plinth + H + 0.02, 0, 0.62, 0.05, D + 0.42);
    }
    // 顶部木天花：仰视不再直接看到天/黑洞
    this.vis(f, M.soffit, 0, plinth + H - 0.07, 0, W - 0.16, 0.07, D - 0.16, { color: 0x6a5741 });
    // 室内一点暖光（破屋里也不至于全黑）
    if (o.light !== false) {
      const pl = new THREE.PointLight(0xffd9b8, 7.0, 10, 1.6);
      pl.position.set(f.wx(0, 0.5), f.wy(plinth + H - 0.45), f.wz(0, 0.5));
      this.root.add(pl);
    }

    // 室内：倒塌的梁、桌子、破椅
    this.box(f, M.greyDark, 0.4, plinth + H - 0.35, 0.6, 3.6, 0.14, 0.16, { rz: 0.22, collide: false, color: 0x8a7a63 });
    this.box(f, M.greyDark, -1.6, plinth + 0.9, 1.2, 0.14, 1.8, 0.14, { rx: 0.35, collide: false, color: 0x8a7a63 });
    {
      // 桌子放在门的另一侧，绝不挡门
      const tx = doorU > 0 ? -1.4 : 1.4, tz = -1.5;
      this.box(f, M.grey, tx, plinth + 0.74, tz, 1.35, 0.07, 0.72, { color: 0x9c8a6e });
      for (const lx of [tx - 0.58, tx + 0.58]) {
        for (const lz of [tz - 0.28, tz + 0.28]) {
          this.box(f, M.grey, lx, plinth + 0.36, lz, 0.07, 0.72, 0.07, { collide: false, color: 0x8a7a63 });
        }
      }
    }
    return f;
  }

  /** A 区：废弃村庄（三栋村舍 + 谷仓残骸 + 村井 + 栅栏 + 杂物） */
  buildVillage() {
    const M = this.mats;
    // 街道两侧的三栋房子（都在干燥缓坡上）
    const f1 = this.buildCottage(20.2, 60.0, 1.32, { w: 5.6, d: 4.4, rh: 1.35, doorU: -1.0 });
    const f2 = this.buildCottage(28.6, 68.6, 2.52, { w: 5.0, d: 4.0, rh: 1.25, doorU: 1.1, broken: true, openFront: true, door: false });
    const f3 = this.buildCottage(18.4, 73.4, 2.24, { w: 5.2, d: 4.2, rh: 1.30, doorU: -0.7 });
    // 室内地板面（村舍台基 0.30 + 地板 0.03）
    const put = (f, type, lx, lz, ry) => this.addContainerAt(type, f.wx(lx, lz), f.wz(lx, lz), f.y + 0.33, f.rot + ry, 'A-village');

    // 村中谷仓残骸（比塌棚大一号，山墙塌了一半）
    {
      const px = 31.5, pz = 64.5, rot = 0.52;
      const W = 7.0, D = 5.0, H = 3.0;
      const gy = terrainHeight(px, pz);
      const f = new Frame(px, gy, pz, rot);
      this.footprints.push({ x: px, z: pz, r: 6.0 });
      this.box(f, M.stone, 0, -1.15, 0, W + 0.4, 2.9, D + 0.4, { sdfColor: 0x5a5750 });
      this.box(f, M.floor, 0, 0.20, 0, W - 0.1, 0.06, D - 0.1, { collide: false, sdf: false });
      this.plankWall(f, { axis: 'x', line: -D / 2, from: -W / 2, to: W / 2, height: H, thick: 0.09, mat: M.grey, base: 0.05, breakage: 0.14, tint: 0.82, flatTop: true, openings: [{ u: -1.6, v: 1.25, w: 1.9, h: 1.9 }] });
      this.plankWall(f, { axis: 'z', line: -W / 2, from: -D / 2, to: D / 2, height: H * 0.9, thick: 0.09, mat: M.grey, base: 0.05, breakage: 0.14, tint: 0.78, flatTop: true });
      this.plankWall(f, { axis: 'z', line: W / 2, from: -D / 2, to: D / 2, height: H, thick: 0.09, mat: M.grey, base: 0.05, breakage: 0.12, tint: 0.84, flatTop: true });
      this.plankWall(f, { axis: 'x', line: D / 2, from: -W / 2, to: W / 2, height: H * 0.75, thick: 0.09, mat: M.grey, base: 0.05, breakage: 0.16, tint: 0.78, flatTop: true });
      // 单坡屋顶：从 -z 的高处向 +z 落下（另一半已经塌掉，所以不做对称山墙）
      const slope = Math.atan2(1.15, D);
      this.box(f, M.roofRust, 0, H + 0.62, 0, W + 0.55, 0.10, Math.hypot(D, 1.15) + 0.3, {
        rx: slope, collide: false, sdf: false, color: 0x8a5a48,
      });
      // 塌落的一片压在屋面上
      this.box(f, M.roofRust, 0.4, H + 0.30, 2.0, W * 0.7, 0.09, 2.2, {
        rx: slope + 0.22, ry: 0.06, collide: false, sdf: false, color: 0x7d5344,
      });
      // 塌下来的梁
      for (let i = 0; i < 3; i++) {
        this.box(f, M.greyDark, -2.2 + i * 2.1, 0.55 + i * 0.16, -0.6 + i * 0.5, 4.4, 0.13, 0.15, {
          rz: 0.16 - i * 0.1, ry: i * 0.3, collide: false, color: 0x8c7c64,
        });
      }
      // 草垛
      for (let i = 0; i < 4; i++) {
        this.box(f, M.hay, 2.2, 0.48 + i * 0.52, 1.2, 1.5, 0.55, 1.0, { ry: 0.1 * i, color: 0x6f6a52 });
      }
    }

    // 村井（简易手压泵）
    {
      const px = 24.0, pz = 63.2;
      const gy = terrainHeight(px, pz);
      const f = new Frame(px, gy, pz, 0.4);
      this.footprints.push({ x: px, z: pz, r: 1.8 });
      for (let i = 0; i < 12; i++) {
        const a = (i / 12) * Math.PI * 2;
        this.box(f, M.stone, Math.cos(a) * 0.72, 0.3, Math.sin(a) * 0.72, 0.26, 0.6, 0.34, { ry: -a, sdfColor: 0x5f5b53 });
      }
      this.collider(f.wx(0, 0), f.wy(0.3), f.wz(0, 0), 0.9, 0.3, 0.9, 0);
      this.box(f, M.rust, 0, 0.62, 0, 0.10, 1.1, 0.10);
      this.box(f, M.rust, 0.22, 1.10, 0, 0.42, 0.08, 0.08);
      this.box(f, M.rust, -0.10, 1.00, 0, 0.06, 0.6, 0.06, { rx: 0.4 });
    }

    // 栅栏、柴堆、杂物
    this.fence(15.2, 65.0, 15.2, 74.5, { lean: 0.26 });
    this.fence(22.5, 57.0, 30.0, 55.6, { lean: 0.18 });
    this.barrel(16.4, 66.5);
    this.barrel(23.1, 70.2, true);
    {
      // 柴堆
      const f = new Frame(17.2, terrainHeight(17.2, 69.0), 69.0, 0.3);
      for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 5 - (r > 1 ? 1 : 0); c++) {
          this.box(f, M.grey, -1.0 + c * 0.27, 0.16 + r * 0.26, 0, 0.22, 0.24, 1.6, { ry: 0.03 * c, color: 0x9a8a70 });
        }
      }
    }

    // 容器：贴墙摆放，正面朝屋内（留出 1.2 m 以上的站立空间）
    put(f1, 'crate', -2.20, 1.30, Math.PI / 2);
    put(f1, 'wardrobe', 2.22, 0.90, -Math.PI / 2);
    put(f1, 'drawers', -2.20, -1.30, Math.PI / 2);
    put(f2, 'filecab', -1.92, 0.35, Math.PI / 2);
    put(f2, 'drawers', 1.92, 1.05, -Math.PI / 2);
    put(f2, 'backpack', 1.30, 1.35, Math.PI * 0.8);
    put(f3, 'wardrobe', -1.98, 0.55, Math.PI / 2);
    put(f3, 'crate', 1.92, 1.15, -Math.PI / 2 + 0.3);
    put(f3, 'backpack', -1.55, 1.60, Math.PI * 0.85);
  }

  /** B 区：森林营地（庇护棚 + 两顶帐篷 + 火塘 + 物资） */
  buildCamp() {
    const M = this.mats;
    // 庇护棚
    {
      const px = 34.4, pz = -54.0, rot = 0.35;
      const gy = terrainHeight(px, pz);
      const f = new Frame(px, gy, pz, rot);
      this.footprints.push({ x: px, z: pz, r: 4.4 });
      const W = 3.6, D = 2.8;
      // 四根立柱（都落地，不浮空）
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          const h = sz < 0 ? 2.3 : 1.55;
          this.box(f, M.grey, sx * (W / 2 - 0.1), h / 2, sz * (D / 2 - 0.1), 0.14, h, 0.14, { color: 0x8f8272 });
        }
      }
      // 单坡顶（帆布 + 两根横梁）
      this.box(f, M.grey, 0, 2.24, -D / 2 + 0.1, W, 0.10, 0.13, { collide: false });
      this.box(f, M.grey, 0, 1.50, D / 2 - 0.1, W, 0.10, 0.13, { collide: false });
      const slope = Math.atan2(0.75, D);
      this.box(f, M.canvas, 0, 1.90, 0, W + 0.25, 0.04, Math.hypot(D, 0.75) + 0.16, {
        rx: slope, collide: false, sdf: false, color: 0x62675a,
      });
      // 顶上的脊梁 + 拉绳，让棚顶不像是"悬空的一块板"
      this.box(f, M.grey, 0, 2.26, -D / 2 + 0.1, W + 0.3, 0.09, 0.10, { collide: false, color: 0x7d7263 });
      for (const s of [-1, 1]) {
        this.box(f, M.dark, s * (W / 2 - 0.1), 2.16, -D / 2 - 0.35, 0.03, 0.03, 0.9, { rx: -0.5, collide: false, sdf: false });
      }
      // 背风侧挡板
      this.plankWall(f, { axis: 'z', line: -W / 2, from: -D / 2, to: D / 2, height: 1.6, thick: 0.06, mat: M.grey, base: 0.0, breakage: 0.16, tint: 0.52 });
      // 睡铺
      this.box(f, M.hay, 0.4, 0.16, -0.4, 1.9, 0.28, 1.5, { color: 0xb0a06a });
      this.box(f, M.canvas, 0.4, 0.36, -0.4, 1.7, 0.10, 1.3, { color: 0x6d6f5f });
      // 棚下物资
      this.addContainerAt('crate', f.wx(-1.05, 0.75), f.wz(-1.05, 0.75), f.y + 0.01, f.rot + 0.5, 'B-camp');
      this.addContainerAt('toolbox', f.wx(1.15, 0.85), f.wz(1.15, 0.85), f.y + 0.01, f.rot - 0.7, 'B-camp');
    }
    // 两顶 A 字形帐篷
    const tent = (px, pz, rot, len, wid, h) => {
      const gy = terrainHeight(px, pz);
      const f = new Frame(px, gy, pz, rot);
      this.footprints.push({ x: px, z: pz, r: Math.max(len, wid) * 0.7 + 0.6 });
      const slope = Math.atan2(h, wid / 2);
      for (const s of [-1, 1]) {
        this.box(f, M.canvas, 0, h / 2, s * wid / 4, len, 0.035, Math.hypot(wid / 2, h) + 0.05, {
          rx: s * slope, collide: false, sdf: false, color: s > 0 ? 0x8e957f : 0x767d6b,
        });
      }
      // 前后封口（后封死，前留口）
      this.box(f, M.canvas, 0, h * 0.42, -len / 2, wid * 0.92, h * 0.84, 0.03, { collide: false, sdf: false, color: 0x6e7464 });
      this.collider(f.wx(0, 0), f.wy(h * 0.5), f.wz(0, 0), wid * 0.42, h * 0.5, len * 0.42, rot);
      // 撑杆 + 脊布
      this.box(f, M.grey, 0, h / 2, 0, 0.06, h, 0.06, { collide: false, color: 0x7d7263 });
      this.box(f, M.canvas, 0, h - 0.03, 0, len + 0.06, 0.04, 0.09, { collide: false, sdf: false, color: 0x666c5c });
    };
    tent(37.4, -51.9, 0.9, 2.5, 1.9, 1.35);
    tent(32.2, -56.4, -0.7, 2.3, 1.7, 1.25);

    // 火塘
    {
      const px = 35.2, pz = -52.9;
      const gy = terrainHeight(px, pz);
      const rng = mulberry32(9137);
      for (let i = 0; i < 9; i++) {
        const a = (i / 9) * Math.PI * 2 + rng() * 0.2;
        const g = makeRockGeo(rng, 1);
        const m = new THREE.Mesh(g, M.rockDark);
        const s = 0.16 + rng() * 0.10;
        m.scale.set(s * 1.2, s, s);
        m.position.set(px + Math.cos(a) * 0.62, terrainHeight(px + Math.cos(a) * 0.62, pz + Math.sin(a) * 0.62) + s * 0.5, pz + Math.sin(a) * 0.62);
        m.rotation.y = rng() * 6.28;
        m.castShadow = true; m.receiveShadow = true;
        this.root.add(m);
      }
      // 灰烬 + 炭 + 三角架
      this.box(new Frame(px, gy, pz, 0), M.dark, 0, 0.03, 0, 1.0, 0.06, 1.0, { collide: false, sdf: false });
      for (let i = 0; i < 4; i++) {
        const a = i * 1.7;
        this.box(new Frame(px, gy, pz, 0), M.greyDark, Math.cos(a) * 0.16, 0.13, Math.sin(a) * 0.16,
          0.62, 0.09, 0.09, { ry: a, rz: 0.2, collide: false, color: 0x3a332c });
      }
      for (let i = 0; i < 3; i++) {
        const a = (i / 3) * Math.PI * 2;
        this.box(new Frame(px, gy, pz, 0), M.rust, Math.cos(a) * 0.34, 0.55, Math.sin(a) * 0.34,
          0.05, 1.1, 0.05, { rz: Math.cos(a) * 0.28, rx: -Math.sin(a) * 0.28, collide: false });
      }
      this.box(new Frame(px, gy, pz, 0), M.rust, 0, 1.06, 0, 0.06, 0.06, 0.06, { collide: false });
    }

    // 圆木坐凳
    {
      const f = new Frame(37.0, terrainHeight(37.0, -54.6), -54.6, 0.2);
      const log = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.26, 2.2, 10, 1), M.bark);
      log.rotation.z = Math.PI / 2;
      log.position.set(f.x, f.y + 0.24, f.z);
      log.rotation.y = 0.35;
      log.castShadow = true; log.receiveShadow = true;
      this.root.add(log);
      this.collider(f.x, f.y + 0.24, f.z, 1.1, 0.24, 0.28, 0.35);
    }

    // 营地物资（避开帐篷的碰撞体，全部留出可站立空间）
    this.addContainer('backpack', 35.1, -50.8, 2.6, 'B-camp', [0.07, -0.10]);
    this.addContainer('backpack', 30.9, -53.3, -0.8, 'B-camp');
    this.addContainer('drawers', 37.3, -55.5, -1.2, 'B-camp', [-0.05, 0.06]);
  }

  /** C 区：工业废弃区（混凝土台基 + 钢架车间 + 设备/管道/木箱） */
  buildWorkshop() {
    const M = this.mats;
    const px = 59.5, pz = 3.6, rot = -0.34;
    const gy = terrainHeight(px, pz);
    const f = new Frame(px, gy, pz, rot);
    const W = 9.2, D = 6.4, H = 3.5;
    this.footprints.push({ x: px, z: pz, r: 7.4 });
    this.footprints.push({ x: f.wx(0, 4.6), z: f.wz(0, 4.6), r: 4.4 });

    // 混凝土台基（顶面 +0.12，坡地上埋深，不悬空）
    this.box(f, M.concrete, 0, -0.9, 0, W + 1.0, 2.0, D + 1.0, { sdfColor: 0x7c7d78 });
    this.box(f, M.concreteDark, 0, 0.12, 0, W, 0.10, D, { collide: false, sdf: false });
    // 台基边缘破损
    for (let i = 0; i < 5; i++) {
      this.box(f, M.stoneBig, -W / 2 - 0.2 + i * 1.7, 0.16, D / 2 + 0.4, 0.7, 0.18, 0.6, {
        ry: i * 0.4, collide: false, sdf: false, color: 0x8d8e88,
      });
    }

    // 钢柱 6 根（H 型用三片拼）
    const colY = H / 2 + 0.17;
    const cols = [[-W / 2 + 0.4, -D / 2 + 0.4], [W / 2 - 0.4, -D / 2 + 0.4], [-W / 2 + 0.4, D / 2 - 0.4],
      [W / 2 - 0.4, D / 2 - 0.4], [0, -D / 2 + 0.4], [0, D / 2 - 0.4]];
    for (const [cx, cz] of cols) {
      this.box(f, M.steel, cx, colY, cz, 0.16, H, 0.30, { color: 0x6b737a });
      this.box(f, M.steel, cx, colY, cz, 0.30, H, 0.16, { collide: false, color: 0x6b737a });
      this.box(f, M.steel, cx, 0.24, cz, 0.34, 0.22, 0.34, { collide: false, color: 0x585f66 });
    }
    // 屋架 + 檩条
    for (const cz of [-D / 2 + 0.4, 0, D / 2 - 0.4]) {
      this.box(f, M.steel, 0, H + 0.30, cz, W, 0.14, 0.14, { collide: false, color: 0x6b737a });
    }
    for (let i = 0; i < 6; i++) {
      this.box(f, M.steel, -W / 2 + 0.6 + i * 1.6, H + 0.42, 0, 0.10, 0.10, D, { collide: false, color: 0x6b737a });
    }
    // 屋面铁皮（西半边塌了）
    for (let i = 0; i < 3; i++) {
      this.box(f, M.roofRust, W / 2 - 1.2 - i * 2.0, H + 0.52, 0, 1.95, 0.06, D + 0.5, {
        rz: -0.03 * i, collide: false, sdf: false, color: 0x7f6a5c,
      });
    }
    // 倒塌的一片屋面斜靠在台基上
    this.box(f, M.roofRust, -W / 2 - 1.4, 0.85, D / 2 + 1.2, 3.4, 0.07, 2.6, {
      rx: -0.28, rz: 0.62, collide: false, sdf: false, color: 0x82695a,
    });
    // 墙：只在北、东两面残余波纹铁皮
    for (let i = 0; i < 5; i++) {
      this.box(f, M.roofRust, -W / 2 + 0.9 + i * 1.85, 1.75 + 0.17, -D / 2 + 0.28, 1.80, 3.0, 0.07, {
        ry: 0.02 * i, color: 0x77705f,
      });
    }
    for (let i = 0; i < 3; i++) {
      this.box(f, M.roofRust, W / 2 - 0.28, 1.75 + 0.17, -D / 2 + 1.1 + i * 1.85, 0.07, 3.0, 1.80, { color: 0x7a7263 });
    }

    // 工作台（容器会放在台面上）
    {
      const tw = 3.0;
      this.box(f, M.grey, -2.0, 0.98, -D / 2 + 1.0, tw, 0.09, 1.0, { color: 0x8b7f6b });
      for (const lx of [-2.0 - tw / 2 + 0.2, -2.0 + tw / 2 - 0.2]) {
        for (const lz of [-D / 2 + 0.6, -D / 2 + 1.4]) {
          this.box(f, M.steel, lx, 0.54, lz, 0.08, 0.88, 0.08, { collide: false, color: 0x5c6369 });
        }
      }
      // 台钳
      this.box(f, M.rust, -2.6, 1.10, -D / 2 + 1.0, 0.26, 0.18, 0.22, { color: 0x7d5f4c });
      // 工具箱会放在 1.03 高度
    }
    // 机器残骸
    {
      this.box(f, M.rust, 1.6, 0.75, -1.2, 1.8, 1.2, 1.3, { color: 0x7a5c4a });
      this.box(f, M.steel, 1.6, 1.45, -1.2, 1.2, 0.2, 0.9, { collide: false, color: 0x6a6f74 });
      this.box(f, M.dark, 1.6, 0.30, 0.9, 0.3, 0.3, 3.4, { collide: false, sdf: false });
      this.box(f, M.rust, 3.2, 1.9, 0.2, 0.24, 3.2, 0.24, { color: 0x6f5a4a });
    }
    // 管道堆
    for (let i = 0; i < 4; i++) {
      const p = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.14, 3.2, 10, 1), M.rust);
      p.rotation.z = Math.PI / 2;
      p.rotation.y = rot + 0.2 * i;
      p.position.set(f.wx(-3.4 + i * 0.02, 2.2 + i * 0.30), f.wy(0.30 + (i > 1 ? 0.26 : 0)), f.wz(-3.4 + i * 0.02, 2.2 + i * 0.30));
      p.castShadow = true; p.receiveShadow = true;
      this.root.add(p);
    }
    // 车间里两盏吊灯（屋顶下），免得整间黑成一块
    for (const [lx, lz] of [[-2.2, -0.8], [2.2, 0.6]]) {
      const pl = new THREE.PointLight(0xffd7a8, 7.0, 11.0, 2.0);
      pl.position.set(f.wx(lx, lz), f.wy(H - 0.5), f.wz(lx, lz));
      this.root.add(pl);
      this.vis(f, M.dark, lx, H - 0.42, lz, 0.03, 0.5, 0.03);
      this.vis(f, M.rust, lx, H - 0.72, lz, 0.30, 0.14, 0.30);
    }

    // 木托盘 + 油桶 + 电缆盘
    this.box(f, M.greyDark, 3.4, 0.32, 2.2, 1.2, 0.16, 1.2, { ry: 0.2, color: 0x8a7a63 });
    this.box(f, M.greyDark, 3.4, 0.50, 2.2, 1.2, 0.16, 1.2, { ry: -0.1, color: 0x8a7a63 });
    this.barrel(f.wx(2.6, 1.9), f.wz(2.6, 1.9));
    this.barrel(f.wx(3.3, 1.2), f.wz(3.3, 1.2), true);
    {
      const drum = new THREE.Mesh(new THREE.CylinderGeometry(0.62, 0.62, 0.5, 14, 1), M.greyDark);
      drum.rotation.z = Math.PI / 2;
      drum.position.set(f.wx(-3.6, 2.4), f.wy(0.62), f.wz(-3.6, 2.4));
      drum.castShadow = true; drum.receiveShadow = true;
      this.root.add(drum);
      this.collider(f.wx(-3.6, 2.4), f.wy(0.62), f.wz(-3.6, 2.4), 0.26, 0.62, 0.62, rot);
    }

    // 工作台：这两只工具箱以前直接浮在半空，这里补一张真实台面撑在它们下面
    this.box(f, M.floor, -1.8, f.wy(0.95), -D / 2 + 1.0, 2.6, 0.12, 0.94, { sdfColor: 0x6a5a48 });
    for (const bx of [-2.95, -0.65]) {
      for (const bz of [-D / 2 + 0.62, -D / 2 + 1.38]) {
        this.box(f, M.grey, bx, f.wy(0.46), bz, 0.10, 0.92, 0.10, { collide: false, sdf: false });
      }
    }
    // 容器：工具箱在工作台上、工业储物柜、文件柜、大物资箱
    this.addContainerAt('toolbox', f.wx(-2.4, -D / 2 + 1.0), f.wz(-2.4, -D / 2 + 1.0), f.wy(1.03), rot + 0.1, 'C-industry');
    this.addContainerAt('toolbox', f.wx(-1.2, -D / 2 + 1.05), f.wz(-1.2, -D / 2 + 1.05), f.wy(1.03), rot - 0.2, 'C-industry');
    this.addContainer('locker', f.wx(3.9, -2.4), f.wz(3.9, -2.4), rot + Math.PI, 'C-industry');
    this.addContainer('locker', f.wx(4.9, -2.4), f.wz(4.9, -2.4), rot + Math.PI, 'C-industry');
    this.addContainer('filecab', f.wx(-4.0, -2.5), f.wz(-4.0, -2.5), rot, 'C-industry');
    this.addContainer('bigcrate', f.wx(0.2, 1.8), f.wz(0.2, 1.8), rot + 0.5, 'C-industry');
    this.addContainer('bigcrate', f.wx(-1.6, 2.4), f.wz(-1.6, 2.4), rot - 0.3, 'C-industry', [0.045, -0.055]);
    this.addContainer('crate', f.wx(-3.2, 0.6), f.wz(-3.2, 0.6), rot + 1.2, 'C-industry');
    this.addContainer('backpack', f.wx(-4.2, 0.2), f.wz(-4.2, 0.2), rot - 1.0, 'C-industry');

    // 厂区外围：铁丝网柱 + 废料堆
    this.fence(56.0, 12.6, 66.5, 10.2, { lean: 0.3 });
    this.fence(52.4, -1.2, 52.0, 8.4, { lean: 0.22 });
  }

  /** D 区：地堡主室隔出设备间（复用现有地下空间，不新开挖） */
  buildEquipRoom() {
    const M = this.mats;
    const bi = bunkerInfo();
    const fl = bi.floor;
    const f = new Frame(BUNKER.x, fl, BUNKER.z, BUNKER.rot);
    const y0 = 0.06;              // 地坪面
    const wallH = 2.15;
    // 隔墙：lz = -4.7，门洞留在 lx 0.35..1.45
    const segs = [[-3.05, 0.35], [1.45, 2.65]];
    for (const [a, b] of segs) {
      this.box(f, M.concrete, (a + b) / 2, y0 + wallH / 2, -4.7, b - a, wallH, 0.16, {
        collide: true, sdfColor: 0x6c6d68, color: 0xbfc0ba,
      });
    }
    // 门楣
    this.box(f, M.concrete, 0.9, y0 + wallH - 0.20, -4.7, 1.10, 0.40, 0.16, {
      collide: false, sdfColor: 0x6c6d68, color: 0xb6b7b1,
    });
    // 设备间内的管线与架子
    this.box(f, M.steel, -1.2, y0 + 1.9, -6.6, 3.2, 0.10, 0.10, { collide: false, color: 0x5f666c });
    for (let i = 0; i < 3; i++) {
      this.box(f, M.rust, -2.6 + i * 0.7, y0 + 1.2, -7.4, 0.12, 2.1, 0.12, { color: 0x6f5a4a });
    }
    this.box(f, M.steel, -1.4, y0 + 1.36, -7.4, 3.4, 0.06, 0.55, { color: 0x6a7178 });
    // 配电柜（视觉）
    this.box(f, M.steel, 2.1, y0 + 0.85, -7.3, 0.9, 1.7, 0.5, { color: 0x6b7178 });
    this.box(f, M.dark, 2.1, y0 + 1.15, -7.02, 0.6, 0.8, 0.04, { collide: false, sdf: false });

    // 容器（放在地下室里，标高用地堡地坪）
    this.addContainerAt('locker', f.wx(-2.5, -6.0), f.wz(-2.5, -6.0), fl + y0 + 0.02, BUNKER.rot + Math.PI / 2, 'D-bunker');
    this.addContainerAt('bigcrate', f.wx(1.8, -6.3), f.wz(1.8, -6.3), fl + y0 + 0.02, BUNKER.rot - 0.4, 'D-bunker');
    this.addContainerAt('toolbox', f.wx(0.6, -5.2), f.wz(0.6, -5.2), fl + y0 + 0.02, BUNKER.rot + 0.8, 'D-bunker');
    this.addContainerAt('filecab', f.wx(-0.4, -2.6), f.wz(-0.4, -2.6), fl + y0 + 0.02, BUNKER.rot + Math.PI, 'D-bunker');
    this.addContainerAt('crate', f.wx(2.2, -2.9), f.wz(2.2, -2.9), fl + y0 + 0.02, BUNKER.rot - 1.2, 'D-bunker');
  }

  /** E 区：道路两端的路标、石堆、路障（过渡自然） */
  buildRoadProps() {
    const M = this.mats;
    const post = (x, z, rot, boards = 2) => {
      const y = terrainHeight(x, z);
      const f = new Frame(x, y, z, rot);
      this.box(f, M.grey, 0, 1.15, 0, 0.13, 2.3, 0.13, { color: 0x7e7264 });
      for (let i = 0; i < boards; i++) {
        this.box(f, M.grey, 0.32, 2.02 - i * 0.42, 0, 1.05, 0.24, 0.05, { ry: -0.4 + i * 0.8, collide: false, color: 0x9b8d78 });
      }
    };
    post(27.4, 34.6, 0.9, 2);
    post(31.0, 60.6, -0.5, 2);
    post(45.4, 47.4, 1.6, 1);
    post(32.6, -28.6, 0.2, 2);    post(58.6, 12.8, -1.1, 1);

    // 石堆（路缘碎石，压住道路与荒地的过渡）
    const rng = mulberry32(778211);
    const cairn = (x, z, n = 5) => {
      for (let i = 0; i < n; i++) {
        const g = makeRockGeo(rng, 1);
        const m = new THREE.Mesh(g, M.rockDark);
        const s = 0.20 + rng() * 0.26;
        const ox = (rng() - 0.5) * 1.5, oz = (rng() - 0.5) * 1.5;
        m.scale.set(s * (1 + rng() * 0.4), s * 0.7, s * (1 + rng() * 0.4));
        m.position.set(x + ox, terrainHeight(x + ox, z + oz) + s * 0.35, z + oz);
        m.rotation.set(rng() * 0.3, rng() * 6.28, rng() * 0.3);
        m.castShadow = true; m.receiveShadow = true;
        this.root.add(m);
      }
    };
    cairn(29.0, 41.5); cairn(30.6, 55.2); cairn(43.2, 51.6); cairn(35.4, 59.0);
    cairn(48.2, 45.0); cairn(66.8, 25.0); cairn(31.5, -40.0); cairn(31.2, -48.0);

    // 倒塌的板车（村庄路口）
    {
      const x = 25.0, z = 58.2, y = terrainHeight(x, z);
      const f = new Frame(x, y, z, 1.1);
      this.box(f, M.greyDark, 0, 0.42, 0, 1.9, 0.12, 1.1, { rz: 0.10, color: 0x8a7a63 });
      this.box(f, M.greyDark, -0.6, 0.66, 0.5, 1.6, 0.09, 0.10, { rz: 0.2, collide: false });
      const wheel = new THREE.Mesh(new THREE.TorusGeometry(0.42, 0.07, 6, 14), M.greyDark);
      wheel.position.set(f.wx(0.9, -0.5), f.wy(0.44), f.wz(0.9, -0.5));
      wheel.rotation.set(0.2, 0.3, 1.35);
      wheel.castShadow = true;
      this.root.add(wheel);
    }
  }

  /** 总装：所有新增区域（必须在 buildTrees 之前调用，让树避开） */
  buildExpansion() {
    this.buildVillage();
    this.buildCamp();
    this.buildWorkshop();
    this.buildEquipRoom();
    this.buildRoadProps();

    // 原有建筑附近补几件容器（让主村也有搜刮点）
    this.addContainer('crate', -16.6, -9.4, 0.7, 'core', [0.06, 0.05]);
    this.addContainer('crate', -17.6, -10.2, 2.3, 'core', [-0.08, 0.04]);
    this.addContainer('toolbox', 19.4, 6.2, -0.5, 'core');
    this.addContainer('drawers', 14.6, 10.4, 1.9, 'core');
    this.addContainer('wardrobe', 15.2, 6.6, 2.6, 'core');
    this.addContainer('filecab', 3.0, -28.4, 0.8, 'core');
    this.addContainer('backpack', 2.6, -26.0, -0.9, 'core', [0.09, 0.03]);
    return this;
  }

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
      if (this.nearWires(x, z, 6.6)) continue;      // 树冠半径也要让开电线，枝卡不再穿线
      if (this.footprints.some((fp) => Math.hypot(x - fp.x, z - fp.z) < fp.r + 1.4)) continue;
      if (this._treePts && this._treePts.some((q) => Math.hypot(x - q[0], z - q[1]) < 3.4)) continue;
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
      if (!this._treePts) this._treePts = [];
      this._treePts.push([x, z]);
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
     以前是一整张 260×260 的半透明 PlaneGeometry 盖满全世界，靠 shader 里的
     遮罩去"抠"出水域。遮罩外的地形只要略低于水面，那张板子就露出来，看起来
     就是一张横在地上、没贴图、半透半不透明的大膜——用户反复指出的就是它。
     现在改成**只按真实水体的形状生成网格**：溪流是一条逐段扫描的带状面，
     水塘是一张按岸线收边的圆盘。水面永远落在洼地里面，不会再盖住草地，
     也不会在岸边被地形硬切。材质换成普通的 Phong 水面（法线扰动 + 高光），
     不再依赖那套在部分显卡上会整片翻白的 SDF 反射。
     ===================================================================== */
  buildWater(sky, quality) {
    this.water = null;
    this.waterMat = null;
    const lite = quality === 'low' || quality === 'mobile';
    const y = WATER_LEVEL;

    // 沿射线往外走，找到地形抬到水面以上的位置，作为水体外沿
    const edgeAt = (x0, z0, dx, dz, maxLen, step = 0.25) => {
      let t = 0.35;
      while (t < maxLen) {
        const h = terrainHeight(x0 + dx * t, z0 + dz * t);
        if (h > y - 0.04) return Math.max(0, t - 0.30);
        t += step;
      }
      return Math.max(0, maxLen - 0.30);
    };

    const pos = [];
    const uv = [];
    const idx = [];

    // ---- 溪流：逐段扫描宽度，水面严格贴着河床 ----
    const Z0 = -126, Z1 = 126, DZ = 2.0;
    let prevL = -1, prevR = -1;
    for (let z = Z0; z <= Z1; z += DZ) {
      const cx = creekX(z);
      const halfW = creekHalfW(z);
      const bed = terrainHeight(cx, z);
      let lw = 0.001, rw = 0.001;
      if (bed < y - 0.05) {
        lw = edgeAt(cx, z, -1, 0, halfW * 1.35);
        rw = edgeAt(cx, z, 1, 0, halfW * 1.35);
      }
      const lx = cx - Math.max(lw, 0.02), rx = cx + Math.max(rw, 0.02);
      const base = pos.length / 3;
      pos.push(lx, y, z, rx, y, z);
      const v = (z - Z0) / (Z1 - Z0);
      uv.push(0, v * 30, 1, v * 30);
      if (prevL >= 0) {
        const a = base - 2, b = base - 1, c = base, d = base + 1;
        idx.push(a, c, b, b, c, d);
      }
      prevL = base; prevR = base + 1;
    }

    // ---- 水塘：按方位扫描岸线，收成扇形 ----
    const pondBase = pos.length / 3;
    const RAD = lite ? 28 : 56;
    const rMax = POND.r * 0.98;
    pos.push(POND.x, y, POND.z);
    uv.push(0.5, 0.5);
    for (let i = 0; i <= RAD; i++) {
      const a = (i / RAD) * Math.PI * 2;
      const dx = Math.cos(a), dz = Math.sin(a);
      const r = edgeAt(POND.x, POND.z, dx, dz, rMax);
      pos.push(POND.x + dx * r, y, POND.z + dz * r);
      uv.push(0.5 + dx * r * 0.08, 0.5 + dz * r * 0.08);
    }
    for (let i = 0; i < RAD; i++) {
      idx.push(pondBase, pondBase + 1 + i, pondBase + 2 + i);
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.setIndex(idx);
    geo.computeVertexNormals();

    // 程序化涟漪法线贴图：几组正弦交叉，重复平铺，足够读出"水在动"
    const S = 128;
    const cv = document.createElement('canvas');
    cv.width = cv.height = S;
    const ctx = cv.getContext('2d');
    const img = ctx.createImageData(S, S);
    const heightAt = (x, yy) =>
      Math.sin(x * 0.19 + yy * 0.11) * 0.5 +
      Math.sin(x * 0.07 - yy * 0.23) * 0.35 +
      Math.sin((x + yy) * 0.31) * 0.22 +
      Math.sin((x * 1.7 - yy * 0.9) * 0.5) * 0.12;
    for (let py = 0; py < S; py++) {
      for (let px = 0; px < S; px++) {
        const hL = heightAt(px - 1, py), hR = heightAt(px + 1, py);
        const hD = heightAt(px, py - 1), hU = heightAt(px, py + 1);
        const nx = (hL - hR) * 0.5, ny = (hD - hU) * 0.5, nz = 1;
        const len = Math.hypot(nx, ny, nz) || 1;
        const o = (py * S + px) * 4;
        img.data[o] = ((nx / len) * 0.5 + 0.5) * 255;
        img.data[o + 1] = ((ny / len) * 0.5 + 0.5) * 255;
        img.data[o + 2] = ((nz / len) * 0.5 + 0.5) * 255;
        img.data[o + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    const nrm = new THREE.CanvasTexture(cv);
    nrm.wrapS = nrm.wrapT = THREE.RepeatWrapping;
    nrm.repeat.set(26, 26);
    nrm.anisotropy = 4;

    // 廉价"天空反射"：一张竖直渐变的环境图。水用金属度+低粗糙度去采样它，
    // 掠射角会映出天空、垂直看下去是深水色——比纯色平板像水得多，也不依赖
    // 屏幕空间反射（那套在部分显卡上会整片翻白）。
    const EC = document.createElement('canvas');
    EC.width = 64; EC.height = 64;
    const ec = EC.getContext('2d');
    const g = ec.createLinearGradient(0, 0, 0, 64);
    g.addColorStop(0.00, '#8fb2cf');
    g.addColorStop(0.42, '#cfdae2');
    g.addColorStop(0.52, '#c2cfd6');
    g.addColorStop(0.60, '#6d7c74');
    g.addColorStop(1.00, '#20241f');
    ec.fillStyle = g;
    ec.fillRect(0, 0, 64, 64);
    const env = new THREE.CanvasTexture(EC);
    env.mapping = THREE.EquirectangularReflectionMapping;
    env.colorSpace = THREE.SRGBColorSpace;

    const mat = new THREE.MeshStandardMaterial({
      color: 0x16333a,
      metalness: 0.88,
      roughness: 0.19,
      envMap: env,
      envMapIntensity: 0.55,
      transparent: true,
      opacity: 0.94,
      depthWrite: false,
      normalMap: nrm,
      normalScale: new THREE.Vector2(0.30, 0.30),
      side: THREE.DoubleSide,
      fog: true,
    });

    const mesh = new THREE.Mesh(geo, mat);
    mesh.renderOrder = 4;
    mesh.frustumCulled = false;
    mesh.name = 'water';
    this.root.add(mesh);

    this.water = mesh;
    this.waterMat = null;          // 不再走 SDF 反射那套 uniform，避免整片翻白
    this.waterNormals = nrm;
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

    // 第五批扩建：废弃村庄 / 森林营地 / 工业废弃区 / 地下设备间 / 道路过渡
    this.buildExpansion();
    onProgress && onProgress(0.52);

    // 栅栏（西段避开溪流：原来的 -40→-26 直接横跨河面，横杆就悬在水上）
    this.fence(-30, -22, -8, -6, { lean: 0.2 });
    this.fence(-8, -6, 2, 2);
    this.fence(6, 16, 20, 26);
    this.fence(24, 2, 24, 18, { lean: 0.24 });
    this.fence(-26, 4, -13, 15, { lean: 0.3 });

    // 电线杆（跨河长档：两根杆都站在干岸上，中间是空跨）
    this.powerLine([[-58, -50], [-38, -44], [-26, -30], [-12, -22], [2, -14], [16, -18], [30, -22], [44, -26]]);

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
    // 战斗/水边杂物（沿着西岸走，别伸进河里）
    this.fence(-56, -30, -50, -14, { lean: 0.35 });

    // 容器（必须在 SDF 烘焙之前建好，反射里才能看到）
    this.sanitizeContainerSpots();
    this.containers = new ContainerManager(this.scene, this);
    for (const spot of this.containerSpots) this.containers.add(spot);
    this.containers.load();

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
    // 坡道（楼梯）：沿坡线插值，只允许"向上踩得到"的高度
    for (const r of this.ramps) {
      const dx = r.x1 - r.x0, dz = r.z1 - r.z0;
      const len2 = dx * dx + dz * dz;
      if (len2 < 1e-4) continue;
      const t = ((x - r.x0) * dx + (z - r.z0) * dz) / len2;
      if (t < -0.03 || t > 1.03) continue;
      const px = r.x0 + dx * t, pz = r.z0 + dz * t;
      if (Math.hypot(x - px, z - pz) > r.hw) continue;
      const hh = r.y0 + (r.y1 - r.y0) * Math.max(0, Math.min(1, t));
      if (hh > h && hh <= feetY + 0.62) h = hh;
    }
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
















