import * as THREE from '../vendor/three.module.min.js';
import { mergeGeos, mulberry32, boxMatrix } from './utils.js';
import { terrainHeight, terrainNormal, surfaceWeights, WATER_LEVEL, WORLD_SIZE } from './terrain.js';
import { texPineNeedles, texAutumnLeaves, texReeds, texBarkPine, texBarkBirch, makeMat } from './textures.js';

/* =====================================================================
   植被：实例化草叶 / 芦苇 / 松树 / 白桦 / 岩石
   ===================================================================== */

/** 一丛草叶：三片交叉叶片（每片单位高度，向 +X 弯曲） */
export function makeBladeGeo(segs = 3, width = 0.026) {
  const pos = [], nrm = [], uv = [], col = [], idx = [];
  const blades = 3;
  let base = 0;
  for (let b = 0; b < blades; b++) {
    const ang = (b / blades) * Math.PI * 2 + 0.4;
    const ca = Math.cos(ang), sa = Math.sin(ang);
    for (let i = 0; i <= segs; i++) {
      const t = i / segs;
      const y = t * (1 - 0.12 * t);
      const w = width * Math.pow(1 - t, 0.55) + 0.003;
      const bend = 0.20 * t * t;
      // 叶面沿 (ca,sa) 法向展开，尖端向法向弯曲
      const fx = ca, fz = sa;
      const px1 = (-w) * fz + bend * fx, pz1 = (w) * fx + bend * fz;
      const px2 = (w) * fz + bend * fx, pz2 = (-w) * fx + bend * fz;
      pos.push(px1, y, pz1, px2, y, pz2);
      // 法线：偏向上方 + 沿叶片左右，避免整片草被顶光照白
      const nx = fz * 0.7, nz = -fx * 0.7;
      nrm.push(nx, 0.55, nz, nx, 0.55, nz);
      uv.push(0, t, 1, t);
      const shade = 0.26 + 0.52 * t;
      col.push(shade, shade, shade, shade, shade, shade);
    }
    for (let i = 0; i < segs; i++) {
      const a = base + i * 2;
      idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
    base += (segs + 1) * 2;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  return g;
}

/** 草材质（含风动） */
export function makeGrassMaterial(tint = 0xffffff) {
  const mat = new THREE.MeshStandardMaterial({
    color: tint,
    vertexColors: true,
    side: THREE.DoubleSide,
    roughness: 0.93,
    metalness: 0.0,
  });
  const uniforms = { uTime: { value: 0 }, uWind: { value: 1 } };
  mat.userData.uniforms = uniforms;
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        uniform float uTime; uniform float uWind;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        #ifdef USE_INSTANCING
          vec3 ipos = instanceMatrix[3].xyz;
        #else
          vec3 ipos = vec3(0.0);
        #endif
        float sway = sin(uTime * 1.75 + ipos.x * 0.62 + ipos.z * 0.51) * 0.6
                   + sin(uTime * 2.9 + ipos.z * 1.31 + ipos.x * 0.2) * 0.4;
        float bendF = pow(clamp(transformed.y, 0.0, 1.0), 1.7);
        transformed.x += sway * bendF * 0.13 * uWind;
        transformed.z += sway * bendF * 0.07 * uWind;`);
  };
  mat.customProgramCacheKey = () => 'grass-wind-v1';
  return mat;
}

/** 跟随玩家的草地 */
export class GrassField {
  constructor(scene, opts) {
    this.count = opts.count;
    this.radius = opts.radius ?? 46;
    this.blocked = opts.blocked || (() => false);
    this.rng = mulberry32(20260119);
    const geo = makeBladeGeo(3, opts.width ?? 0.075);
    this.mat = makeGrassMaterial(opts.tint ?? 0xffffff);
    this.mesh = new THREE.InstancedMesh(geo, this.mat, this.count);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.receiveShadow = true;
    this.mesh.castShadow = false;
    this.mesh.count = 0;
    this.mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(this.count * 3), 3);
    scene.add(this.mesh);
    this.lastCenter = new THREE.Vector3(1e9, 0, 0);
    this.tall = opts.tall ?? false;
  }

  rebuild(center) {
    const rng = this.rng, mesh = this.mesh;
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const e = new THREE.Euler();
    const sc = new THREE.Vector3();
    const col = new THREE.Color();
    let n = 0;
    const R = this.radius;
    for (let attempt = 0; attempt < this.count * 6 && n < this.count; attempt++) {
      const a = rng() * Math.PI * 2;
      const rr = Math.pow(rng(), 0.62) * R;
      const x = center.x + Math.cos(a) * rr;
      const z = center.z + Math.sin(a) * rr;
      // 密度随距离衰减
      const keep = 1.0 - 0.55 * (rr / R);
      if (rng() > keep) continue;
      // 地图边界之外不再长草（空气墙外原本会有一圈"飘"在地形外的草）
      const EDGE = WORLD_SIZE * 0.5 - 3.0;
      if (Math.abs(x) > EDGE || Math.abs(z) > EDGE) continue;
      const w = surfaceWeights(x, z);
      if (w.h < WATER_LEVEL + 0.18) continue;
      if (w.grass < 0.28) continue;
      if (w.slope > 0.46) continue;
      if (this.blocked(x, z)) continue;
      const y = w.h;
      const hgt = this.tall
        ? (0.34 + rng() * 0.34) * (0.8 + w.grass * 0.4)
        : (0.16 + rng() * 0.22) * (0.75 + w.grass * 0.5);
      const wid = (0.6 + rng() * 0.6) * (this.tall ? 0.95 : 0.85);
      e.set(0, rng() * Math.PI * 2, (rng() - 0.5) * 0.55);
      q.setFromEuler(e);
      sc.set(wid, hgt, wid);
      m.compose(new THREE.Vector3(x, y - 0.02, z), q, sc);
      mesh.setMatrixAt(n, m);
      // 颜色：冷绿为主，少量枯黄；明暗跨度拉大，避免整片草一个色
      const dry = Math.pow(rng(), 2.2) * 0.75;
      const g = 0.58 + rng() * 0.52;
      col.setRGB(
        (0.105 + dry * 0.26) * g,
        (0.205 + dry * 0.13) * g,
        (0.078 + dry * 0.04) * g
      );
      mesh.setColorAt(n, col);
      n++;
    }
    mesh.count = n;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    this.lastCenter.copy(center);
  }

  update(dt, center, wind, threshold = 11) {
    this.mat.userData.uniforms.uTime.value += dt;
    this.mat.userData.uniforms.uWind.value += (wind - this.mat.userData.uniforms.uWind.value) * Math.min(1, dt * 2);
    if (this.lastCenter.distanceTo(center) > threshold) this.rebuild(center);
  }
}

/* ---------------------- 树木 ---------------------- */
function cardGeo(w, h, matrix) {
  const g = new THREE.PlaneGeometry(w, h, 1, 1);
  g.applyMatrix4(matrix);
  return g;
}

/** 两点之间的锥形枝干（基端正好落在 from 上，避免枝条悬空） */
function branchGeo(from, to, r0, r1, seg = 5) {
  const dir = new THREE.Vector3().subVectors(to, from);
  const len = dir.length();
  if (len < 1e-4) return null;
  const g = new THREE.CylinderGeometry(r1, r0, len, seg, 1, true);
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize());
  const mid = new THREE.Vector3().addVectors(from, to).multiplyScalar(0.5);
  g.applyMatrix4(new THREE.Matrix4().compose(mid, q, new THREE.Vector3(1, 1, 1)));
  return g;
}

/**
 * 松树：分段树干 + 实心内芯 + 放射状枝条卡片
 * 枝条卡片沿径向伸出并向下微垂，尺寸控制在 1~2m，避免出现大块“绿板”
 */
export function makePine(rng, height = 12) {
  const trunkParts = [];
  const needleParts = [];
  const cardParts = [];
  const segs = 7;
  let y = 0, rad = 0.30 + rng() * 0.07;
  let bendX = 0, bendZ = 0;
  const spine = [{ x: 0, y: 0, z: 0 }];
  for (let i = 0; i < segs; i++) {
    const h = height / segs * (0.92 + rng() * 0.16);
    const rTop = rad * (1 - (i + 1) / segs * 0.88);
    const g = new THREE.CylinderGeometry(rTop, rad, h, 8, 1, true);
    bendX += (rng() - 0.5) * 0.07;
    bendZ += (rng() - 0.5) * 0.07;
    g.applyMatrix4(boxMatrix(bendX, y + h / 2, bendZ, 1, 1, 1, 0, (rng() - 0.5) * 0.04, (rng() - 0.5) * 0.04));
    trunkParts.push(g);
    y += h * 0.96;
    rad = rTop;
    spine.push({ x: bendX, y, z: bendZ });
  }

  const cx = (t) => bendX * t;
  const cz = (t) => bendZ * t;
  const maxR = height * (0.20 + rng() * 0.045);

  // 内芯：位移过的封闭锥（表面打碎，近看不再是几块大三角）
  const coreH = height * 0.64;
  const coreY = height * 0.18;
  const coreR = maxR * 0.46;
  const core = new THREE.ConeGeometry(coreR, coreH, 30, 10, false);
  {
    const p = core.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), yy = p.getY(i), z = p.getZ(i);
      const r = Math.hypot(x, z);
      if (r < 1e-4) continue;
      const a = Math.atan2(z, x);
      const k = 1 + 0.17 * Math.sin(a * 3.0 + yy * 1.6) + 0.09 * Math.sin(a * 7.0 - yy * 2.3);
      p.setXYZ(i, x * k, yy + Math.sin(a * 4.0 + yy * 2.0) * coreH * 0.012, z * k);
    }
    core.computeVertexNormals();
  }
  core.applyMatrix4(boxMatrix(cx(0.5), coreY + coreH / 2, cz(0.5), 1, 1, 1, 0, rng() * 0.6, 0));
  needleParts.push(core);
  const top = new THREE.ConeGeometry(maxR * 0.24, height * 0.26, 12, 3, false);
  top.applyMatrix4(boxMatrix(cx(0.95), height * 0.86, cz(0.95), 1, 1, 1, 0, 0, 0));
  needleParts.push(top);

  // 枝条：分层，每层绕干一圈
  const layers = 11;
  for (let i = 0; i < layers; i++) {
    const t = i / (layers - 1);
    const ly = height * (0.20 + t * 0.72);
    const shrink = Math.pow(1 - t, 0.78);
    const R = (maxR * (0.30 + 0.70 * shrink) + 0.18) * (0.92 + rng() * 0.16);
    const n = t > 0.88 ? 3 : 6 + Math.floor(rng() * 3);
    const rot0 = rng() * Math.PI * 2;
    for (let k = 0; k < n; k++) {
      const a = rot0 + (k / n) * Math.PI * 2 + (rng() - 0.5) * 0.35;
      const len = R * (0.72 + rng() * 0.32);
      const droop = 0.22 + rng() * 0.20;          // 向下垂的角度
      const bx0 = cx(ly / height), bz0 = cz(ly / height);
      const dirX = Math.cos(a), dirZ = Math.sin(a);
      const ex = bx0 + dirX * len, ez = bz0 + dirZ * len;
      const ey = ly - len * droop;
      // 枝条本体（细锥，位置从树干外沿到枝尖）
      const bg = branchGeo(
        new THREE.Vector3(bx0 + dirX * 0.18, ly, bz0 + dirZ * 0.18),
        new THREE.Vector3(ex, ey, ez), 0.075, 0.012, 3
      );
      if (bg) trunkParts.push(bg);
      // 针叶：沿枝条 3 段 × 每段一对交叉卡，形成有体积的簇（不是一块大绿板）
      const seg = [
        { t: 0.40, w: 0.40, h: 0.30 },
        { t: 0.68, w: 0.36, h: 0.27 },
        { t: 0.90, w: 0.30, h: 0.23 },
      ];
      for (const sg of seg) {
        // 单张卡别超过 ~0.8 m，否则近看就是一块绿色硬纸板
        const cw = Math.min(0.44, len * (sg.w + rng() * 0.07));
        const chh = 0.28 + len * sg.h * 0.92;
        const px = bx0 + dirX * len * sg.t;
        const py = ly - len * droop * sg.t;
        const pz = bz0 + dirZ * len * sg.t;
        // 交叉卡：4 张，角度拉开，避免出现大块绿板
        for (let ci = 0; ci < 4; ci++) {
          const yaw = -a + ci * (Math.PI / 4) + (rng() - 0.5) * 0.5;
          const pitch = -droop * (0.9 + rng() * 0.5) + (rng() - 0.5) * 0.35;
          const roll = (rng() - 0.5) * 0.9;
          const qq = new THREE.Quaternion().setFromEuler(new THREE.Euler(pitch, yaw, roll, 'YXZ'));
          const mm = new THREE.Matrix4().compose(
            new THREE.Vector3(px + (rng() - 0.5) * 0.12, py + (rng() - 0.5) * 0.1, pz + (rng() - 0.5) * 0.12),
            qq, new THREE.Vector3(1, 1, 1)
          );
          const k = ci === 3 ? 0.76 : (ci === 2 ? 0.88 : 1.0);
          cardParts.push(cardGeo(cw * k, chh * k, mm));
        }
      }
    }
  }
  return {
    trunk: mergeGeos(trunkParts),
    needles: mergeGeos(needleParts),
    cards: mergeGeos(cardParts),
  };
}

/** 白桦：白色树干 + 自枝根起算的细枝 + 稀疏秋叶 */
export function makeBirch(rng, height = 10) {
  const trunkParts = [];
  const leafParts = [];
  const segs = 8;
  let y = 0, rad = 0.125 + rng() * 0.03;
  let bx = 0, bz = 0;
  for (let i = 0; i < segs; i++) {
    const h = height / segs;
    const rTop = rad * 0.88;
    const baseX = bx, baseZ = bz;
    bx += (rng() - 0.5) * 0.09;
    bz += (rng() - 0.5) * 0.09;
    const g = new THREE.CylinderGeometry(rTop, rad, h, 7, 1, true);
    g.applyMatrix4(boxMatrix((baseX + bx) / 2, y + h / 2, (baseZ + bz) / 2, 1, 1, 1, 0,
      Math.atan2(bz - baseZ, h) * 0.8, -Math.atan2(bx - baseX, h) * 0.8));
    trunkParts.push(g);
    if (i > 1) {
      const nb = 2 + Math.floor(rng() * 2);
      for (let k = 0; k < nb; k++) {
        const a = rng() * Math.PI * 2;
        const y0 = y + h * (0.55 + rng() * 0.5);
        const bl = (1.0 + rng() * 1.7) * (1.0 - i / segs * 0.35);
        const dirX = Math.cos(a), dirZ = Math.sin(a);
        const sx = bx, sz = bz;
        const ex = sx + dirX * bl, ez = sz + dirZ * bl;
        const ey = y0 + bl * (0.45 + rng() * 0.35);
        const bg = branchGeo(new THREE.Vector3(sx, y0, sz), new THREE.Vector3(ex, ey, ez), 0.038, 0.010, 4);
        if (bg) trunkParts.push(bg);
        // 二级细梢
        const t2 = 0.55 + rng() * 0.3;
        const mx = sx + dirX * bl * t2, mz = sz + dirZ * bl * t2, my = y0 + (ey - y0) * t2;
        const a2 = a + (rng() - 0.5) * 1.6;
        const l2 = bl * (0.32 + rng() * 0.25);
        const tg = branchGeo(
          new THREE.Vector3(mx, my, mz),
          new THREE.Vector3(mx + Math.cos(a2) * l2, my + l2 * 0.55, mz + Math.sin(a2) * l2),
          0.012, 0.004, 3
        );
        if (tg) trunkParts.push(tg);
        // 秋叶：沿枝条均布 3 处、每处 2 张叶片卡（叶片跟着枝条走，不再是枝尖几颗红点）
        for (let si = 0; si < 3; si++) {
          const u = 0.42 + si * 0.29;
          const px = sx + (ex - sx) * u, py = y0 + (ey - y0) * u, pz = sz + (ez - sz) * u;
          for (let c = 0; c < 2; c++) {
            const ll = 0.40 + rng() * 0.26;
            const lm = boxMatrix(
              px + (rng() - 0.5) * 0.34, py + (rng() - 0.45) * 0.26, pz + (rng() - 0.5) * 0.34,
              ll, ll * (0.82 + rng() * 0.3), 1,
              rng() * 0.7, (rng() - 0.5) * 1.7, (rng() - 0.5) * 1.7
            );
            leafParts.push(cardGeo(1, 1, lm));
          }
        }
      }
    }
    y += h;
    rad = rTop;
  }

  // 树冠：卵形体积内铺"交叉双片"叶簇（叶片小而多，交叉成团，避免一片片绿纸屑）
  const crownN = 235;
  const cy = height * 0.64, ry = height * 0.35, rx = 2.10, rz = 2.10;
  for (let k = 0; k < crownN; k++) {
    const u = rng() * 2 - 1;
    const th = rng() * Math.PI * 2;
    const sh = Math.sqrt(Math.max(0, 1 - u * u));
    const s = 0.26 + Math.pow(rng(), 0.40) * 0.74;
    const px = bx * 0.7 + Math.cos(th) * sh * rx * s;
    const py = cy + u * ry * s;
    const pz = bz * 0.7 + Math.sin(th) * sh * rz * s;
    const ll = 0.42 + rng() * 0.30;
    const hh = ll * (0.85 + rng() * 0.32);
    const yaw = rng() * 0.9, tilt = (rng() - 0.5) * 1.5, roll = (rng() - 0.5) * 1.5;
    leafParts.push(cardGeo(1, 1, boxMatrix(px, py, pz, ll, hh, 1, yaw, tilt, roll)));
    leafParts.push(cardGeo(1, 1, boxMatrix(px, py, pz, ll, hh, 1, yaw + Math.PI / 2, -tilt * 0.7, roll * 0.6)));
  }
  return { trunk: mergeGeos(trunkParts), leaves: mergeGeos(leafParts) };
}

/** 枯树（无叶）：枝条基端严格长在树干上 */
export function makeDeadTree(rng, height = 7) {
  const parts = [];
  let y = 0, rad = 0.24;
  const segs = 6;
  let bx = 0, bz = 0;
  const nodes = [];
  for (let i = 0; i < segs; i++) {
    const h = height / segs;
    const rTop = rad * 0.84;
    const baseX = bx, baseZ = bz;
    bx += (rng() - 0.5) * 0.14;
    bz += (rng() - 0.5) * 0.14;
    const g = new THREE.CylinderGeometry(rTop, rad, h, 7, 1, true);
    g.applyMatrix4(boxMatrix((baseX + bx) / 2, y + h / 2, (baseZ + bz) / 2, 1, 1, 1, 0,
      Math.atan2(bz - baseZ, h) * 0.7, -Math.atan2(bx - baseX, h) * 0.7));
    parts.push(g);
    nodes.push({ x: (baseX + bx) / 2, y: y + h / 2, z: (baseZ + bz) / 2, r: (rad + rTop) / 2 });
    y += h; rad = rTop;
  }
  for (let i = 2; i < nodes.length; i++) {
    const nd = nodes[i];
    const n = 2 + Math.floor(rng() * 2);
    for (let k = 0; k < n; k++) {
      const a = rng() * Math.PI * 2;
      const bl = (0.7 + rng() * 1.9) * (1 - i / nodes.length * 0.3);
      const ex = nd.x + Math.cos(a) * bl, ez = nd.z + Math.sin(a) * bl;
      const ey = nd.y + bl * (0.55 + rng() * 0.7);
      const bg = branchGeo(new THREE.Vector3(nd.x, nd.y, nd.z), new THREE.Vector3(ex, ey, ez), nd.r * 0.5, 0.008, 4);
      if (bg) parts.push(bg);
      if (rng() < 0.55) {
        const a2 = a + (rng() - 0.5) * 1.3;
        const l2 = bl * (0.35 + rng() * 0.3);
        const t2 = 0.6 + rng() * 0.3;
        const mx = nd.x + Math.cos(a) * bl * t2, mz = nd.z + Math.sin(a) * bl * t2, my = nd.y + bl * (0.55 + 0) * t2;
        const tg = branchGeo(
          new THREE.Vector3(mx, my, mz),
          new THREE.Vector3(mx + Math.cos(a2) * l2, my + l2 * (0.7 + rng() * 0.4), mz + Math.sin(a2) * l2),
          0.014, 0.004, 3
        );
        if (tg) parts.push(tg);
      }
    }
  }
  return mergeGeos(parts);
}

/** 岩石几何（噪声位移的多面体） */
function hash3(x, y, z) {
  const s = Math.sin(x * 127.1 + y * 311.7 + z * 74.7) * 43758.5453;
  return s - Math.floor(s);
}
function vnoise3(x, y, z) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const xf = x - xi, yf = y - yi, zf = z - zi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf), w = zf * zf * (3 - 2 * zf);
  const c = (i, j, k) => hash3(xi + i, yi + j, zi + k);
  const lp = (a, b, t) => a + (b - a) * t;
  return lp(
    lp(lp(c(0, 0, 0), c(1, 0, 0), u), lp(c(0, 1, 0), c(1, 1, 0), u), v),
    lp(lp(c(0, 0, 1), c(1, 0, 1), u), lp(c(0, 1, 1), c(1, 1, 1), u), v), w);
}

/**
 * 冰川漂砾：噪声起伏 + 2~3 个随机解理面切出平棱面 + 平面着色（faceted），
 * 不再是"圆土豆"。detail 3 = 1280 三角面。
 */
export function makeRockGeo(rng, detail = 3) {
  const g = new THREE.IcosahedronGeometry(1, detail);
  const p = g.attributes.position;
  const v = new THREE.Vector3();
  const sa = rng() * 60, sb = rng() * 60;
  // 每块石头一个固定长宽比：有的像卧牛，有的像方块，不再全是"圆土豆"
  const eX = 0.78 + rng() * 0.62, eZ = 0.78 + rng() * 0.62;
  const planes = [];
  const nPl = 2 + (rng() < 0.6 ? 1 : 0) + (rng() < 0.3 ? 1 : 0);
  for (let i = 0; i < nPl; i++) {
    const a = rng() * Math.PI * 2;
    const e = (rng() - 0.35) * 0.9;
    planes.push({
      n: new THREE.Vector3(Math.cos(a) * Math.cos(e), Math.sin(e), Math.sin(a) * Math.cos(e)).normalize(),
      d: 0.54 + rng() * 0.22,
    });
  }
  let yMin = 1e9;
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i);
    // 三档噪声幅度收小 → 轮廓是"被磨过的漂砾"，不再是乱七八糟的疙瘩
    let r = 1
      + (vnoise3(v.x * 1.6 + sa, v.y * 1.6, v.z * 1.6) - 0.5) * 0.34
      + (vnoise3(v.x * 3.6, v.y * 3.6 + sb, v.z * 3.6) - 0.5) * 0.17
      + (vnoise3(v.x * 8.0, v.y * 8.0, v.z * 8.0 + sa) - 0.5) * 0.07;
    v.multiplyScalar(r);
    v.x *= eX; v.z *= eZ;
    // 解理面：切出一两个平断面（冰川漂砾的典型特征）
    for (const pl of planes) {
      const dd = v.dot(pl.n);
      if (dd > pl.d) v.addScaledVector(pl.n, -(dd - pl.d) * 0.88);
    }
    v.y *= 0.74;
    if (v.y < yMin) yMin = v.y;
    p.setXYZ(i, v.x, v.y, v.z);
  }
  // 底部坐平到 -0.42（世界坐标里用 y = 地面 + 0.42*sy 就能严丝合缝地"长"在地里）
  const floorY = -0.42;
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i);
    if (v.y < floorY) v.y = floorY + (v.y - floorY) * 0.18;
    p.setXYZ(i, v.x, v.y, v.z);
  }
  g.computeVertexNormals();          // 非索引几何 → 平面法线，棱面清晰
  g.computeBoundingSphere();
  return g;
}

/** 芦苇（水边）：真几何丛生 —— 8~10 根细茎 + 顶部叶片 + 褐色穗头 */
export class Reeds {
  constructor(scene, blocked) {
    this.mat = new THREE.MeshStandardMaterial({
      color: 0x6f6844, roughness: 1.0, metalness: 0.0, side: THREE.DoubleSide,
    });
    const parts = [];
    const rng = mulberry32(9182);
    const stems = 7;
    for (let i = 0; i < stems; i++) {
      const a = (i / stems) * Math.PI * 2 + rng() * 0.4;
      const r0 = 0.02 + rng() * 0.06;
      const h = 0.55 + rng() * 0.42;
      const lean = 0.07 + rng() * 0.14;
      const x0 = Math.cos(a) * r0, z0 = Math.sin(a) * r0;
      const tx = x0 + Math.cos(a) * lean, tz = z0 + Math.sin(a) * lean;
      const g = branchGeo(new THREE.Vector3(x0, 0, z0), new THREE.Vector3(tx, h, tz), 0.010, 0.004, 3);
      if (g) parts.push(g);
      // 穗头（很小的细锥，只有部分茎结穗）
      if (rng() < 0.7) {
        const head = new THREE.ConeGeometry(0.018, 0.11, 4, 1, false);
        head.applyMatrix4(boxMatrix(tx, h + 0.03, tz, 1, 1, 1, 0,
          (rng() - 0.5) * 0.25, (rng() - 0.5) * 0.25));
        parts.push(head);
      }
      // 叶片：细长窄片，从茎中部斜向上再下垂
      for (let k = 0; k < 2; k++) {
        const ba = a + (k === 0 ? 1.0 : -1.5) + (rng() - 0.5) * 0.5;
        const by = h * (0.35 + rng() * 0.3);
        const bl = 0.26 + rng() * 0.2;
        const lm = new THREE.Matrix4();
        const qq = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, -ba, -0.55 - rng() * 0.3, 'YXZ'));
        lm.compose(
          new THREE.Vector3(tx + Math.cos(ba) * bl * 0.42, by + bl * 0.22, tz + Math.sin(ba) * bl * 0.42),
          qq, new THREE.Vector3(1, 1, 1)
        );
        parts.push(cardGeo(0.034, bl, lm));
      }
    }
    this.geo = mergeGeos(parts);
    this.blocked = blocked || (() => false);
    this.rng = mulberry32(777);
    this.mesh = null;
  }
  build(center, radius = 60) {
    const rng = this.rng;
    const items = [];
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const e = new THREE.Euler();
    const n = 420;
    let count = 0;
    for (let i = 0; i < n * 4 && count < n; i++) {
      const a = rng() * Math.PI * 2;
      const r = Math.sqrt(rng()) * radius;
      const x = center.x + Math.cos(a) * r;
      const z = center.z + Math.sin(a) * r;
      const w = surfaceWeights(x, z);
      const dh = w.h - WATER_LEVEL;
      // 只在岸线附近长，别长到水面以下从水里钻出来（一堆黄秆子穿出水面的元凶）
      if (dh < -0.06 || dh > 0.26) continue;
      if (this.blocked(x, z)) continue;
      const h = 0.85 + rng() * 0.85;
      e.set(0, rng() * Math.PI * 2, (rng() - 0.5) * 0.12);
      q.setFromEuler(e);
      m.compose(new THREE.Vector3(x, w.h - 0.06, z), q, new THREE.Vector3(h * 0.8, h, h * 0.8));
      items.push(m.clone());
      count++;
    }
    if (this.mesh) { this.mesh.parent.remove(this.mesh); this.mesh.dispose(); }
    const im = new THREE.InstancedMesh(this.geo, this.mat, Math.max(1, items.length));
    im.castShadow = false; im.receiveShadow = true; im.frustumCulled = false;
    items.forEach((mm, i) => im.setMatrixAt(i, mm));
    im.count = items.length;
    this.mesh = im;
    return im;
  }
}
