import * as THREE from '../vendor/three.module.min.js';
import { mergeGeos } from './utils.js';
import { triMaterial } from './materials.js';
import { terrainHeight } from './terrain.js';

/* =====================================================================
   可交互搜刮容器系统
   - 八种固定网格规格的容器，模型按现实比例单独制作
   - 搜索状态（UNSEARCHED / SEARCHING / SEARCHED）与物理开关状态
     （CLOSED / OPENING / OPEN / CLOSING）完全分离
   - 每个实例唯一 ID，状态写 localStorage，重载/切区域不丢
   - 内部当前为空，但保留网格规格、物品列表、生成接口
   ===================================================================== */

const UNIT = new THREE.BoxGeometry(1, 1, 1);

/** 一个已经摆好位置/旋转的立方体几何（局部坐标） */
function bx(w, h, d, x, y, z, rx = 0, ry = 0, rz = 0) {
  const g = UNIT.clone();
  const m = new THREE.Matrix4();
  m.compose(
    new THREE.Vector3(x, y, z),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz, 'YXZ')),
    new THREE.Vector3(w, h, d),
  );
  g.applyMatrix4(m);
  return g;
}

/** 收集 (材质, 几何) 并合并成尽量少的网格 */
class Kit {
  constructor() { this.items = []; }
  add(mat, w, h, d, x, y, z, rx = 0, ry = 0, rz = 0) {
    this.items.push({ mat, geo: bx(w, h, d, x, y, z, rx, ry, rz) });
    return this;
  }
  cyl(mat, r, len, x, y, z, axis = 'x') {
    const g = new THREE.CylinderGeometry(r, r, len, 8, 1);
    if (axis === 'x') g.rotateZ(Math.PI / 2);
    if (axis === 'z') g.rotateX(Math.PI / 2);
    g.translate(x, y, z);
    this.items.push({ mat, geo: g });
    return this;
  }
  build(target, castShadow = true) {
    const groups = new Map();
    for (const it of this.items) {
      if (!groups.has(it.mat)) groups.set(it.mat, []);
      groups.get(it.mat).push(it.geo);
    }
    for (const [mat, geos] of groups) {
      const mesh = new THREE.Mesh(mergeGeos(geos), mat);
      mesh.castShadow = castShadow;
      mesh.receiveShadow = true;
      target.add(mesh);
    }
    return target;
  }
}

let MATS = null;
function mats() {
  if (MATS) return MATS;
  MATS = {
    wood: triMaterial('woodGrey', 0.55, { color: 0xb58f61, roughness: 0.95 }),
    woodDark: triMaterial('woodGrey', 0.62, { color: 0x82653f, roughness: 0.98 }),
    metal: new THREE.MeshStandardMaterial({ color: 0x4e545a, roughness: 0.52, metalness: 0.55 }),
    metalDark: new THREE.MeshStandardMaterial({ color: 0x363b40, roughness: 0.62, metalness: 0.48 }),
    rust: triMaterial('rust', 0.7, { color: 0x8a7059, roughness: 0.88, metalness: 0.3 }),
    fabric: new THREE.MeshStandardMaterial({ color: 0x3c3f34, roughness: 0.98, metalness: 0.0 }),
    dark: new THREE.MeshStandardMaterial({ color: 0x201c18, roughness: 0.95, metalness: 0.0 }),
    handle: new THREE.MeshStandardMaterial({ color: 0x9b9c96, roughness: 0.34, metalness: 0.86 }),
  };
  return MATS;
}

/* ---------------- 八种容器的固定规格 ---------------- */
export const TYPES = {
  crate: { key: 'crate', name: '普通储物箱', grid: [2, 2], size: [0.90, 0.58, 0.62], kind: 'lid', reach: 2.0 },
  toolbox: { key: 'toolbox', name: '金属工具箱', grid: [2, 2], size: [0.60, 0.34, 0.36], kind: 'lid', reach: 1.7 },
  drawers: { key: 'drawers', name: '抽屉柜', grid: [1, 2], size: [0.60, 0.96, 0.44], kind: 'drawer', drawers: 3, reach: 1.9 },
  wardrobe: { key: 'wardrobe', name: '衣柜', grid: [2, 3], size: [1.20, 2.02, 0.60], kind: 'door', reach: 2.2 },
  filecab: { key: 'filecab', name: '文件柜', grid: [1, 2], size: [0.50, 1.30, 0.62], kind: 'drawer', drawers: 4, reach: 1.9 },
  locker: { key: 'locker', name: '工业储物柜', grid: [2, 2], size: [0.90, 1.84, 0.52], kind: 'door', reach: 2.0 },
  backpack: { key: 'backpack', name: '旅行背包', grid: [2, 2], size: [0.48, 0.62, 0.30], kind: 'flap', reach: 1.7 },
  bigcrate: { key: 'bigcrate', name: '大型物资箱', grid: [3, 3], size: [1.34, 0.92, 0.90], kind: 'lid', reach: 2.3 },
};

/* ---------------- 模型 ---------------- */
function modelCrate(m) {
  const K = new Kit();
  K.add(m.wood, 0.90, 0.06, 0.62, 0, 0.05, 0);
  K.add(m.wood, 0.06, 0.52, 0.62, -0.42, 0.32, 0);
  K.add(m.wood, 0.06, 0.52, 0.62, 0.42, 0.32, 0);
  K.add(m.wood, 0.84, 0.52, 0.06, 0, 0.32, -0.28);
  K.add(m.wood, 0.84, 0.52, 0.06, 0, 0.32, 0.28);
  K.add(m.dark, 0.80, 0.02, 0.52, 0, 0.09, 0);
  K.add(m.metal, 0.90, 0.035, 0.02, 0, 0.50, -0.20);
  K.add(m.metal, 0.90, 0.035, 0.02, 0, 0.50, 0.20);
  const lid = new THREE.Group();
  lid.position.set(0, 0.60, -0.31);
  const L = new Kit();
  L.add(m.wood, 0.92, 0.06, 0.64, 0, 0.03, 0.31);
  L.add(m.wood, 0.92, 0.045, 0.07, 0, 0.075, 0.10);
  L.add(m.wood, 0.92, 0.045, 0.07, 0, 0.075, 0.52);
  L.add(m.rust, 0.10, 0.05, 0.02, 0, -0.01, 0.63);
  return { body: K, parts: [{ node: lid, kit: L, kind: 'lid', axis: 'x', amount: -1.95 }] };
}

function modelToolbox(m) {
  const K = new Kit();
  K.add(m.metal, 0.60, 0.03, 0.36, 0, 0.02, 0);
  K.add(m.metal, 0.02, 0.30, 0.36, -0.29, 0.17, 0);
  K.add(m.metal, 0.02, 0.30, 0.36, 0.29, 0.17, 0);
  K.add(m.metal, 0.58, 0.30, 0.02, 0, 0.17, -0.17);
  K.add(m.metal, 0.58, 0.30, 0.02, 0, 0.17, 0.17);
  K.add(m.dark, 0.54, 0.02, 0.30, 0, 0.10, 0);
  K.add(m.metalDark, 0.02, 0.12, 0.28, 0, 0.16, 0);
  K.add(m.rust, 0.05, 0.06, 0.02, -0.20, 0.26, 0.175);
  K.add(m.rust, 0.05, 0.06, 0.02, 0.20, 0.26, 0.175);
  const lid = new THREE.Group();
  lid.position.set(0, 0.32, -0.18);
  const L = new Kit();
  L.add(m.metal, 0.62, 0.03, 0.38, 0, 0.015, 0.18);
  L.add(m.metalDark, 0.58, 0.02, 0.32, 0, -0.005, 0.18);
  L.add(m.metal, 0.02, 0.11, 0.02, -0.12, 0.08, 0.18);
  L.add(m.metal, 0.02, 0.11, 0.02, 0.12, 0.08, 0.18);
  L.add(m.handle, 0.26, 0.022, 0.022, 0, 0.135, 0.18);
  return { body: K, parts: [{ node: lid, kit: L, kind: 'lid', axis: 'x', amount: -1.85 }] };
}

function modelDrawers(m, n = 3) {
  const K = new Kit();
  const H = 0.96, W = 0.60, D = 0.44;
  K.add(m.wood, 0.03, H, D, -0.285, H / 2, 0);
  K.add(m.wood, 0.03, H, D, 0.285, H / 2, 0);
  K.add(m.wood, W, 0.03, D, 0, H - 0.015, 0);
  K.add(m.wood, W, 0.03, D, 0, 0.015, 0);
  K.add(m.woodDark, W - 0.06, H - 0.06, 0.02, 0, H / 2, -0.21);
  K.add(m.dark, W - 0.07, H - 0.08, 0.01, 0, H / 2, -0.19);
  const parts = [];
  const dh = (H - 0.06) / n;
  for (let i = 0; i < n; i++) {
    const cy = 0.03 + dh * (i + 0.5);
    const node = new THREE.Group();
    node.position.set(0, cy, 0);
    const P = new Kit();
    P.add(m.wood, 0.54, dh * 0.86, 0.03, 0, 0, 0.205);
    P.add(m.dark, 0.02, dh * 0.80, 0.34, -0.25, -0.01, 0.03);
    P.add(m.dark, 0.02, dh * 0.80, 0.34, 0.25, -0.01, 0.03);
    P.add(m.dark, 0.50, 0.02, 0.34, 0, -dh * 0.40, 0.03);
    P.add(m.dark, 0.50, dh * 0.80, 0.02, 0, -0.01, -0.15);
    P.add(m.handle, 0.17, 0.022, 0.028, 0, 0, 0.228);
    parts.push({ node, kit: P, kind: 'drawer', axis: 'z', amount: 0.30 });
  }
  return { body: K, parts };
}

function modelWardrobe(m) {
  const K = new Kit();
  const W = 1.20, H = 2.02, D = 0.60;
  K.add(m.wood, 0.045, H - 0.06, D, -W / 2 + 0.0225, H / 2, 0);
  K.add(m.wood, 0.045, H - 0.06, D, W / 2 - 0.0225, H / 2, 0);
  K.add(m.wood, W, 0.05, D, 0, H - 0.025, 0);
  K.add(m.wood, W, 0.07, D, 0, 0.035, 0);
  K.add(m.woodDark, W - 0.09, H - 0.12, 0.02, 0, H / 2, -D / 2 + 0.01);
  K.add(m.dark, W - 0.12, H - 0.16, 0.01, 0, H / 2, -D / 2 + 0.03);
  K.add(m.wood, W - 0.12, 0.03, D - 0.12, 0, 1.18, 0.02);
  K.add(m.wood, W - 0.12, 0.03, D - 0.12, 0, 0.60, 0.02);
  K.cyl(m.handle, 0.018, W - 0.16, 0, 1.70, 0.02, 'x');
  const doors = [];
  for (const s of [-1, 1]) {
    const node = new THREE.Group();
    node.position.set(s * (W / 2 - 0.03), 0, D / 2 - 0.03);
    const P = new Kit();
    P.add(m.wood, W / 2 - 0.05, H - 0.16, 0.035, -s * (W / 4 - 0.025), H / 2, 0);
    P.add(m.woodDark, W / 2 - 0.14, H - 0.28, 0.012, -s * (W / 4 - 0.025), H / 2, 0.024);
    P.add(m.handle, 0.025, 0.15, 0.025, -s * (W / 2 - 0.10), H / 2, 0.045);
    doors.push({ node, kit: P, kind: 'door', axis: 'y', amount: s * 1.85 });
  }
  return { body: K, parts: doors };
}

function modelFilecab(m, n = 4) {
  const K = new Kit();
  const W = 0.50, H = 1.30, D = 0.62;
  K.add(m.metal, 0.03, H, D, -W / 2 + 0.015, H / 2, 0);
  K.add(m.metal, 0.03, H, D, W / 2 - 0.015, H / 2, 0);
  K.add(m.metal, W, 0.03, D, 0, H - 0.015, 0);
  K.add(m.metal, W, 0.03, D, 0, 0.015, 0);
  K.add(m.metalDark, W - 0.06, H - 0.08, 0.02, 0, H / 2, -D / 2 + 0.01);
  K.add(m.dark, W - 0.08, H - 0.10, 0.01, 0, H / 2, -D / 2 + 0.025);
  const parts = [];
  const dh = (H - 0.06) / n;
  for (let i = 0; i < n; i++) {
    const cy = 0.03 + dh * (i + 0.5);
    const node = new THREE.Group();
    node.position.set(0, cy, 0);
    const P = new Kit();
    P.add(m.metal, W - 0.06, dh * 0.84, 0.025, 0, 0, D / 2 - 0.012);
    P.add(m.metalDark, 0.02, dh * 0.76, D - 0.09, -W / 2 + 0.03, -0.01, 0.02);
    P.add(m.metalDark, 0.02, dh * 0.76, D - 0.09, W / 2 - 0.03, -0.01, 0.02);
    P.add(m.metalDark, W - 0.08, 0.02, D - 0.09, 0, -dh * 0.38, 0.02);
    P.add(m.metalDark, W - 0.08, dh * 0.76, 0.02, 0, -0.01, -D / 2 + 0.06);
    P.add(m.handle, 0.20, 0.024, 0.03, 0, 0, D / 2 + 0.006);
    P.add(m.metalDark, 0.09, 0.045, 0.006, 0, dh * 0.22, D / 2 + 0.003);
    parts.push({ node, kit: P, kind: 'drawer', axis: 'z', amount: 0.32 });
  }
  return { body: K, parts };
}

function modelLocker(m) {
  const K = new Kit();
  const W = 0.90, H = 1.84, D = 0.52;
  K.add(m.metal, 0.03, H, D, -W / 2 + 0.015, H / 2, 0);
  K.add(m.metal, 0.03, H, D, W / 2 - 0.015, H / 2, 0);
  K.add(m.metal, W, 0.03, D, 0, H - 0.015, 0);
  K.add(m.metal, W, 0.04, D, 0, 0.02, 0);
  K.add(m.metalDark, W - 0.06, H - 0.08, 0.02, 0, H / 2, -D / 2 + 0.01);
  K.add(m.dark, W - 0.09, H - 0.12, 0.01, 0, H / 2, -D / 2 + 0.025);
  for (const y of [0.52, 1.02, 1.48]) K.add(m.metal, W - 0.10, 0.02, D - 0.08, 0, y, 0.01);
  K.cyl(m.handle, 0.016, W - 0.14, 0, 1.30, 0.06, 'x');
  const doors = [];
  for (const s of [-1, 1]) {
    const node = new THREE.Group();
    node.position.set(s * (W / 2 - 0.02), 0, D / 2 - 0.02);
    const P = new Kit();
    P.add(m.metal, W / 2 - 0.035, H - 0.10, 0.025, -s * (W / 4 - 0.02), H / 2, 0);
    P.add(m.metalDark, 0.10, 0.02, 0.008, -s * (W / 4 - 0.02), H * 0.72, 0.016);
    P.add(m.metalDark, 0.10, 0.02, 0.008, -s * (W / 4 - 0.02), H * 0.60, 0.016);
    P.add(m.handle, 0.022, 0.16, 0.022, -s * (W / 2 - 0.075), H / 2, 0.035);
    doors.push({ node, kit: P, kind: 'door', axis: 'y', amount: s * 1.75 });
  }
  return { body: K, parts: doors };
}

function modelBackpack(m) {
  const K = new Kit();
  K.add(m.fabric, 0.46, 0.54, 0.26, 0, 0.31, 0);
  K.add(m.woodDark, 0.09, 0.22, 0.11, -0.265, 0.26, 0.02);
  K.add(m.woodDark, 0.09, 0.22, 0.11, 0.265, 0.26, 0.02);
  K.add(m.dark, 0.40, 0.02, 0.22, 0, 0.10, 0);
  // 肩带
  for (const s of [-1, 1]) {
    K.add(m.fabric, 0.06, 0.36, 0.025, s * 0.13, 0.26, -0.145, -0.08);
  }
  K.add(m.handle, 0.07, 0.03, 0.02, 0, 0.44, -0.155);
  const node = new THREE.Group();
  node.position.set(0, 0.58, -0.13);
  const L = new Kit();
  L.add(m.fabric, 0.45, 0.03, 0.28, 0, 0.012, 0.14);
  L.add(m.fabric, 0.45, 0.26, 0.03, 0, -0.13, 0.27);
  L.add(m.handle, 0.40, 0.012, 0.014, 0, -0.255, 0.272);
  L.add(m.metal, 0.05, 0.04, 0.02, 0, -0.21, 0.285);
  return { body: K, parts: [{ node, kit: L, kind: 'flap', axis: 'x', amount: -1.70 }] };
}

function modelBigcrate(m) {
  const K = new Kit();
  const W = 1.34, H = 0.92, D = 0.90;
  K.add(m.woodDark, W, 0.08, D, 0, 0.05, 0);
  K.add(m.wood, 0.08, H - 0.10, D, -W / 2 + 0.04, H / 2, 0);
  K.add(m.wood, 0.08, H - 0.10, D, W / 2 - 0.04, H / 2, 0);
  K.add(m.wood, W - 0.14, H - 0.10, 0.08, 0, H / 2, -D / 2 + 0.04);
  K.add(m.wood, W - 0.14, H - 0.10, 0.08, 0, H / 2, D / 2 - 0.04);
  K.add(m.dark, W - 0.20, 0.02, D - 0.20, 0, 0.10, 0);
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      K.add(m.metal, 0.11, H, 0.11, sx * (W / 2 - 0.055), H / 2, sz * (D / 2 - 0.055));
    }
  }
  K.add(m.metal, W, 0.05, 0.02, 0, H * 0.72, D / 2 - 0.005);
  K.add(m.rust, 0.16, 0.10, 0.03, 0, H * 0.92, D / 2 + 0.005);
  const lid = new THREE.Group();
  lid.position.set(0, H, -D / 2);
  const L = new Kit();
  L.add(m.wood, W + 0.04, 0.08, D + 0.04, 0, 0.04, D / 2);
  L.add(m.metal, 0.12, 0.10, D + 0.04, -W / 2 + 0.10, 0.05, D / 2);
  L.add(m.metal, 0.12, 0.10, D + 0.04, W / 2 - 0.10, 0.05, D / 2);
  L.add(m.rust, 0.18, 0.06, 0.05, 0, 0.02, D + 0.02);
  return { body: K, parts: [{ node: lid, kit: L, kind: 'lid', axis: 'x', amount: -1.75 }] };
}

const BUILDERS = {
  crate: modelCrate, toolbox: modelToolbox, drawers: modelDrawers,
  wardrobe: modelWardrobe, filecab: modelFilecab, locker: modelLocker,
  backpack: modelBackpack, bigcrate: modelBigcrate,
};

/* ---------------- 容器实例 ---------------- */
const SPEED = 2.4;          // 开关动画速度（1/s）
const SEARCH_TIME = 1.25;   // 搜索耗时
const REFRESH_MS = 180000;  // 搜过的容器 3 分钟后重新可搜（玩家走远才刷）

export class Container {
  constructor(mgr, spot) {
    this.mgr = mgr;
    this.id = spot.id;
    this.type = spot.type;
    this.spec = TYPES[spot.type];
    this.zone = spot.zone || '';
    this.grid = this.spec.grid.slice();
    this.x = spot.x; this.z = spot.z; this.yaw = spot.yaw || 0;
    this.y = spot.y;
    this.search = 'UNSEARCHED';
    this.open = 'CLOSED';
    this.timer = 0;
    this.searchedAt = 0;
    this.parts = [];
    this.primary = spot.primary ?? 0;

    const size = this.spec.size;
    this.size = { w: size[0], h: size[1], d: size[2] };
    this.reach = this.spec.reach;

    /* ---- 自动摆位：不要嵌进墙/道具里，也不要陷进地里 ----
       1) 与其它碰撞盒重叠 → 沿穿透最浅的方向推出去，反复迭代到干净
       2) 户外（贴地）容器 → 用四角地形最高点当基面，避免半只箱子埋进坡里 */
    const self = this;
    const hw0 = this.size.w / 2 + 0.04, hd0 = this.size.d / 2 + 0.04;
    const cols = mgr.world.colliders;

    /* 0) 支撑面探测：站在台基 / 楼板 / 桌面上的容器，先把它抬到那个台面顶上。
       否则下面那步"推出重叠"会把身下的整块台基当成障碍物，把箱子一路推到房子外面。 */
    if (spot.snap !== false) {
      const base = this.y;
      let sup = base;
      for (const o of cols) {
        if (o.cid === self.id) continue;
        const top = o.maxY;
        if (top <= base + 0.02 || top - base > 0.85) continue;   // 只认脚下一步以内的台面
        const c = Math.cos(o.yaw), s = Math.sin(o.yaw);
        const lx = (this.x - o.cx) * c - (this.z - o.cz) * s;
        const lz = (this.x - o.cx) * s + (this.z - o.cz) * c;
        if (Math.abs(lx) > o.hx + 0.02 || Math.abs(lz) > o.hz + 0.02) continue;
        if (top > sup) sup = top;
      }
      if (sup > base) this.y = sup + 0.012;
    }

    for (let it = 0; it < 16; it++) {
      let moved = false;
      for (const o of cols) {
        if (o.cid === self.id) continue;
        if (o.maxY <= this.y + 0.08 || o.minY >= this.y + this.size.h - 0.08) continue;
        const c = Math.cos(o.yaw), s = Math.sin(o.yaw);
        const dx = this.x - o.cx, dz = this.z - o.cz;
        const lx = dx * c - dz * s, lz = dx * s + dz * c;
        const penX = (o.hx + hw0) - Math.abs(lx);
        const penZ = (o.hz + hd0) - Math.abs(lz);
        if (penX <= 0 || penZ <= 0) continue;
        if (penX < penZ) {
          const p = (penX + 0.05) * (lx >= 0 ? 1 : -1);
          this.x += p * c; this.z += -p * s;
        } else {
          const p = (penZ + 0.05) * (lz >= 0 ? 1 : -1);
          this.x += p * s; this.z += p * c;
        }
        moved = true;
        break;
      }
      if (!moved) break;
    }
    if (spot.snap !== false) {
      let hMax = -1e9;
      for (const [ax, az] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
        const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
        const lx = ax * hw0, lz = az * hd0;
        const wx = this.x + lx * c + lz * s, wz = this.z - lx * s + lz * c;
        hMax = Math.max(hMax, terrainHeight(wx, wz));
      }
      // 已经站在台面上（第 0 步探测到的支撑面）就不要被地形拉下去
      this.y = Math.max(this.y, hMax + 0.012);
    }

    /* 2) 墙体救援：容器不许插进墙里。
       上面那轮推挤用的是世界轴近似，柜子/箱子是带 yaw 的长方体，斜着贴墙时会被漏掉。
       这里用 SAT 的最小平移向量（MTV）把容器沿"最短出路"挪出去，位移最小、方向自然，
       既不会把箱子推进墙里，也不会把墙角的东西硬拖到房间中央。 */
    {
      // 两个带 yaw 的 OBB 的穿透深度 / 最短分离向量
      const span = (cx, cz, hx, hz, yaw, ax, az) => {
        const c = Math.cos(yaw), s = Math.sin(yaw);
        let mn = 1e9, mx = -1e9;
        for (let k = 0; k < 4; k++) {
          const px = (k < 2 ? -hx : hx), pz = (k % 2 ? -hz : hz);
          const wx2 = cx + px * c + pz * s, wz2 = cz - px * s + pz * c;
          const d = wx2 * ax + wz2 * az;
          if (d < mn) mn = d;
          if (d > mx) mx = d;
        }
        return [mn, mx];
      };
      const mtv = (o) => {
        const ca = Math.cos(this.yaw), sa = Math.sin(this.yaw);
        const cb = Math.cos(o.yaw), sb = Math.sin(o.yaw);
        const axes = [[ca, -sa], [sa, ca], [cb, -sb], [sb, cb]];
        let best = null;
        for (const [ax, az] of axes) {
          const [a0, a1] = span(this.x, this.z, hw0, hd0, this.yaw, ax, az);
          const [b0, b1] = span(o.cx, o.cz, o.hx, o.hz, o.yaw, ax, az);
          const ov = Math.min(a1, b1) - Math.max(a0, b0);
          if (ov <= 0) return null;                       // 有分离轴 → 没重叠
          if (!best || ov < best.ov) {
            const d = (this.x * ax + this.z * az) - (o.cx * ax + o.cz * az);
            best = { ov, ax, az, sg: d >= 0 ? 1 : -1 };
          }
        }
        return best;
      };
      const isWall = (o) => {
        if (o.cid === self.id) return false;
        if (o.maxY - o.minY < 0.75) return false;          // 矮墩/台阶不算墙
        if (Math.min(o.hx, o.hz) > 0.85) return false;     // 大块台基不算墙
        if (o.maxY <= this.y + 0.16) return false;         // 地面/楼板不是墙
        if (o.minY >= this.y + this.size.h - 0.08) return false;  // 头顶横梁
        return true;
      };
      for (let it = 0; it < 8; it++) {
        let moved = false;
        for (const o of cols) {
          if (!isWall(o)) continue;
          const m = mtv(o);
          if (!m) continue;
          this.x += m.ax * m.sg * (m.ov + 0.12);
          this.z += m.az * m.sg * (m.ov + 0.12);
          moved = true;
        }
        if (!moved) break;
      }
    }

    const grp = new THREE.Group();
    grp.position.set(this.x, this.y, this.z);
    grp.rotation.y = this.yaw;
    // 户外容器允许小幅歪斜（看上去像被人翻乱/半倒），室内一律直立
    this.tilt = spot.tilt || null;
    if (this.tilt) {
      grp.rotation.x = this.tilt[0];
      grp.rotation.z = this.tilt[1];
      grp.position.y = this.y + 0.05;
    }
    grp.name = 'container:' + this.id;
    this.group = grp;

    const built = BUILDERS[this.type](mats());
    built.body.build(grp);
    for (const p of built.parts) {
      p.kit.build(p.node);
      grp.add(p.node);
      this.parts.push({ node: p.node, kind: p.kind, axis: p.axis, amount: p.amount, t: 0, target: 0, searched: false });
    }
    // 抽屉 / 柜门这种多部件容器：搜索时只打开"主部件"（抽屉柜不会所有抽屉一起弹出）
    if (this.spec.kind === 'drawer') {
      const n = this.parts.length;
      this.primary = ((spot.primary ?? (this.id.length * 7 + n)) % n + n) % n;
    }

    mgr.root.add(grp);

    // 碰撞：可以站上去
    const hw = this.size.w / 2 + 0.02, hd = this.size.d / 2 + 0.02;
    this.collider = {
      cx: this.x, cz: this.z, yaw: this.yaw, hx: hw, hz: hd,
      minY: this.y, maxY: this.y + this.size.h, step: true, cid: this.id,
    };
    mgr.world.colliders.push(this.collider);
    if (mgr.world.sdf) {
      mgr.world.sdf.addBox(this.x, this.y + this.size.h / 2, this.z, hw, this.size.h / 2, hd, this.yaw, 0x6a5138);
    }

    // 未来物资系统接口：当前恒为空
    this.loot = {
      grid: this.grid.slice(),
      capacity: this.grid[0] * this.grid[1],
      items: [],
      generated: false,
      /** 未来由物资生成规则调用；现在返回空数组，不塞任何虚拟战利品 */
      generate() { this.items = []; this.generated = true; return this.items; },
      clear() { this.items = []; this.generated = false; },
    };

    this.center = new THREE.Vector3(this.x, this.y + Math.min(1.0, this.size.h * 0.6), this.z);
  }

  get searched() { return this.search === 'SEARCHED'; }
  get label() {
    if (this.search === 'SEARCHING') return '搜索中…';
    if (this.search === 'SEARCHED') return this.open === 'CLOSED' ? '打开' : '关闭';
    return '搜索';
  }

  /** 真正会被拉开的部件（抽屉柜只拉一个） */
  activeParts() {
    if (this.spec.kind === 'drawer') return [this.parts[this.primary]];
    return this.parts;
  }

  interact() {
    this.mgr.dirty(this);
    if (this.search === 'SEARCHING') return false;
    if (this.search === 'UNSEARCHED') {
      this.search = 'SEARCHING';
      this.open = 'OPENING';
      this.timer = SEARCH_TIME;
      for (const p of this.activeParts()) p.target = 1;
      return true;
    }
    // 已搜索：只切换物理开关，不重新搜索、不生成任何东西
    if (this.open === 'OPEN' || this.open === 'OPENING') {
      this.open = 'CLOSING';
      for (const p of this.activeParts()) p.target = 0;
    } else {
      this.open = 'OPENING';
      for (const p of this.activeParts()) p.target = 1;
    }
    return true;
  }

  /** 玩家走远：搜索中断，回到未搜索（不留下卡死状态） */
  cancelSearch() {
    if (this.search !== 'SEARCHING') return;
    this.search = 'UNSEARCHED';
    this.open = 'CLOSING';
    this.timer = 0;
    for (const p of this.activeParts()) { p.target = 0; p.searched = false; }
    this.mgr.dirty(this);
  }

  update(dt, playerPos) {
    if (this.search === 'SEARCHING') {
      this.timer -= dt;
      const d = Math.hypot(playerPos.x - this.x, playerPos.z - this.z);
      if (d > this.reach + 1.6) { this.cancelSearch(); return; }
      if (this.timer <= 0) {
        this.timer = 0;
        this.search = 'SEARCHED';
        this.open = 'OPEN';
        this.searchedAt = Date.now();
        for (const p of this.activeParts()) { p.target = 1; p.searched = true; }
        this.mgr.dirty(this);
        if (this.mgr.onSearched) this.mgr.onSearched(this);
      }
    }
    let moving = false;
    for (const p of this.parts) {
      if (Math.abs(p.t - p.target) < 1e-3) { p.t = p.target; continue; }
      moving = true;
      const dir = p.target > p.t ? 1 : -1;
      p.t += dir * SPEED * dt;
      if (dir > 0) p.t = Math.min(p.t, p.target); else p.t = Math.max(p.t, p.target);
      this.applyPart(p);
    }
    if (!moving) {
      if (this.open === 'OPENING') this.open = 'OPEN';
      else if (this.open === 'CLOSING') this.open = 'CLOSED';
    }
  }

  applyPart(p) {
    const k = p.t;
    if (p.axis === 'x') p.node.rotation.x = p.amount * k;
    else if (p.axis === 'y') p.node.rotation.y = p.amount * k;
    else p.node.position.z = p.amount * k;
  }

  /** 直接落到某个状态（读档用，不做动画） */
  applyState(st) {
    if (!st) return;
    this.search = st.s || 'UNSEARCHED';
    this.open = st.o || 'CLOSED';
    this.searchedAt = st.sa || 0;
    if (Array.isArray(st.p)) {
      for (let i = 0; i < this.parts.length; i++) {
        const ps = st.p[i];
        if (!ps) continue;
        this.parts[i].t = ps.o ? 1 : 0;
        this.parts[i].target = ps.o ? 1 : 0;
        this.parts[i].searched = !!ps.s;
        this.applyPart(this.parts[i]);
      }
    }
    if (this.search === 'SEARCHED' && this.open === 'CLOSED') {
      for (const p of this.parts) { p.t = 0; p.target = 0; this.applyPart(p); }
    }
  }

  serialize() {
    return {
      t: this.type, z: this.zone, g: this.grid,
      s: this.search, o: this.open, pr: this.primary, sa: this.searchedAt,
      p: this.parts.map((p) => ({ o: p.t > 0.5 ? 1 : 0, s: p.searched ? 1 : 0 })),
      l: { items: this.loot.items, generated: this.loot.generated },
    };
  }
}

/* ---------------- 管理器 ---------------- */
const SAVE_KEY = 'nr.containers.v1';

export class ContainerManager {
  constructor(scene, world) {
    this.scene = scene;
    this.world = world;
    this.root = new THREE.Group();
    this.root.name = 'containers';
    scene.add(this.root);
    this.list = [];
    this.byId = new Map();
    this.target = null;
    this.saveTimer = 0;
    this.onSearched = null;
    this.lastSave = 0;
    this.hideDist = 38;
  }

  add(spot) {
    const c = new Container(this, spot);
    this.list.push(c);
    this.byId.set(c.id, c);
    return c;
  }

  /** 刷新即重置：容器状态不做跨刷新持久化。
      刷新浏览器 → 所有容器回到未搜索（这是用户明确要的"刷新"语义）。 */
  load() {
    try { localStorage.removeItem(SAVE_KEY); } catch (e) {}
    return 0;
  }

  save(force = false) {
    const now = performance.now();
    if (!force && now - this.lastSave < 400) { this.saveTimer = 1; return; }
    this.lastSave = now;
    this.saveTimer = 0;
    const out = { v: 1, c: {} };
    for (const c of this.list) out.c[c.id] = c.serialize();
    try { localStorage.setItem(SAVE_KEY, JSON.stringify(out)); } catch (e) {}
  }

  dirty() { this.saveTimer = 1; }

  /** 对当前交互目标执行一次 F 操作 */
  interactTarget() {
    if (!this.target) return false;
    return this.target.interact();
  }

  /** 视线遮挡：从眼睛到容器中心的射线是否被别的实体挡住 */
  blocked(camPos, c) {
    const tx = c.center.x - camPos.x, ty = c.center.y - camPos.y, tz = c.center.z - camPos.z;
    const len = Math.hypot(tx, ty, tz);
    if (len < 1e-4) return false;
    const dx = tx / len, dy = ty / len, dz = tz / len;
    for (const o of this.world.colliders) {
      if (o.cid === c.id) continue;              // 自己的碰撞盒不算
      if (o.hx < 0.12 || o.hz < 0.12) continue;  // 细杆子不挡交互
      const py = (o.minY + o.maxY) * 0.5;
      const halfH = (o.maxY - o.minY) * 0.5;
      // 转到碰撞体局部
      const cs = Math.cos(o.yaw), sn = Math.sin(o.yaw);
      const ox = camPos.x - o.cx, oz = camPos.z - o.cz;
      const lx = ox * cs - oz * sn, lz = ox * sn + oz * cs;
      const ldx = dx * cs - dz * sn, ldz = dx * sn + dz * cs;
      let t0 = 0.05, t1 = len - 0.12;
      let ok = true;
      const slab = (pos, dir, lo, hi) => {
        if (Math.abs(dir) < 1e-5) return pos >= lo && pos <= hi;
        let a = (lo - pos) / dir, b = (hi - pos) / dir;
        if (a > b) { const t = a; a = b; b = t; }
        t0 = Math.max(t0, a); t1 = Math.min(t1, b);
        return t1 >= t0;
      };
      if (!slab(lx, ldx, -o.hx, o.hx)) ok = false;
      if (ok && !slab(lz, ldz, -o.hz, o.hz)) ok = false;
      if (ok) {
        const eyeY = camPos.y;
        let a = (o.minY - eyeY) / dy, b = (o.maxY - eyeY) / dy;
        if (Math.abs(dy) < 1e-5) ok = eyeY >= o.minY && eyeY <= o.maxY;
        else {
          if (a > b) { const t = a; a = b; b = t; }
          t0 = Math.max(t0, a); t1 = Math.min(t1, b);
          ok = t1 >= t0;
        }
      }
      if (ok && t0 < len && t1 > 0.05) return true;
    }
    return false;
  }

  /** 找当前可交互容器 */
  pick(player, camera) {
    const cam = camera.position;
    const fwd = new THREE.Vector3();
    camera.getWorldDirection(fwd);
    let best = null, bestScore = -1;
    for (const c of this.list) {
      const dx = c.x - cam.x, dz = c.z - cam.z;
      const d = Math.hypot(dx, dz);
      if (d > c.reach + 0.6) continue;
      if (Math.abs(c.center.y - cam.y) > 2.6) continue;
      const ndx = dx / (d || 1), ndz = dz / (d || 1);
      const fdot = ndx * fwd.x + ndz * fwd.z;
      if (fdot < 0.30) continue;
      const score = fdot - d * 0.12;
      if (score <= bestScore) continue;
      if (this.blocked(cam, c)) continue;
      best = c; bestScore = score;
    }
    return best;
  }

  /** 每帧更新（含距离剔除与状态机） */
  update(dt, player, camera) {
    const px = camera.position.x, pz = camera.position.z;
    for (const c of this.list) {
      const d = Math.hypot(c.x - px, c.z - pz);
      const vis = d < this.hideDist;
      if (c.group.visible !== vis) c.group.visible = vis;
      if (!vis) continue;
      c.update(dt, camera.position);
    }
    // 交互目标每帧算一次（30 个容器的开销很小）
    const t = this.pick(player, camera);
    if (t !== this.target) this.target = t;
    if (this.saveTimer) {
      this.saveTimer = 0;
      this.save(true);
    }
    return this.target;
  }
}
