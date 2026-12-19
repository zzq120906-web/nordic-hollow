import * as THREE from '../vendor/three.module.min.js';
import { mergeGeos, mulberry32, boxMatrix } from './utils.js';
import { terrainHeight, terrainNormal, surfaceWeights, WATER_LEVEL } from './terrain.js';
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
    roughness: 0.72,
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
      // 颜色：冷绿为主，少量枯黄
      const dry = Math.pow(rng(), 2.4);
      const g = 0.66 + rng() * 0.34;
      col.setRGB(
        (0.115 + dry * 0.30) * g,
        (0.215 + dry * 0.16) * g,
        (0.085 + dry * 0.05) * g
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

/** 松树：树干 + 分层锥形枝叶（近景再叠少量针叶卡片） */
export function makePine(rng, height = 12) {
  const trunkParts = [];
  const needleParts = [];
  const segs = 6;
  let y = 0, rad = 0.26 + rng() * 0.08;
  let bendX = 0, bendZ = 0;
  for (let i = 0; i < segs; i++) {
    const h = height / segs * (0.9 + rng() * 0.2);
    const rTop = rad * (1 - (i + 1) / segs * 0.82);
    const g = new THREE.CylinderGeometry(rTop, rad, h, 8, 1, true);
    bendX += (rng() - 0.5) * 0.10;
    bendZ += (rng() - 0.5) * 0.10;
    g.applyMatrix4(boxMatrix(bendX, y + h / 2, bendZ, 1, 1, 1, 0, (rng() - 0.5) * 0.05, (rng() - 0.5) * 0.05));
    trunkParts.push(g);
    y += h * 0.95;
    rad = rTop;
  }
  // 枝叶：一簇压扁的圆锥，半径自下而上递减，边缘错落
  const cardParts = [];
  const layers = 19;
  for (let i = 0; i < layers; i++) {
    const t = i / (layers - 1);
    const ly = height * (0.16 + t * 0.80);
    const rr = (1.0 - t * 0.90) * (1.75 + rng() * 0.55) + 0.22;
    const lh = height * (0.13 + rng() * 0.05) * (1.0 - t * 0.30);
    const jx = (rng() - 0.5) * 0.16, jz = (rng() - 0.5) * 0.16;
    const cone = new THREE.ConeGeometry(rr, lh, 10, 1, true);
    cone.applyMatrix4(boxMatrix(bendX * (ly / height) + jx, ly + lh * 0.22, bendZ * (ly / height) + jz,
      1, 1, 1, 0, rng() * 3.14, (rng() - 0.5) * 0.10));
    needleParts.push(cone);
    // 针叶卡片：两层交叉面片，打散圆锥的规则轮廓
    if (i % 2 === 0) {
      const cw = rr * 1.45, ch = lh * 1.85;
      cardParts.push(cardGeo(cw, ch, boxMatrix(
        bendX * (ly / height) + jx, ly, bendZ * (ly / height) + jz,
        1, 1, 1, 0, rng() * 3.14, 0)));
      cardParts.push(cardGeo(cw * 0.9, ch * 0.92, boxMatrix(
        bendX * (ly / height) + jx, ly, bendZ * (ly / height) + jz,
        1, 1, 1, 0, rng() * 3.14 + 1.5708, 0)));
    }
  }
  // 顶端细锥
  const tip = new THREE.ConeGeometry(0.28, height * 0.14, 8, 1, true);
  tip.applyMatrix4(boxMatrix(bendX, height * 0.99, bendZ, 1, 1, 1, 0, 0, 0));
  needleParts.push(tip);
  return {
    trunk: mergeGeos(trunkParts),
    needles: mergeGeos(needleParts),
    cards: mergeGeos(cardParts),
  };
}

/** 白桦：白色树干 + 细枝 + 稀疏秋叶 */
export function makeBirch(rng, height = 10) {
  const trunkParts = [];
  const leafParts = [];
  const segs = 7;
  let y = 0, rad = 0.16 + rng() * 0.05;
  let bx = 0, bz = 0;
  for (let i = 0; i < segs; i++) {
    const h = height / segs;
    const rTop = rad * 0.86;
    const g = new THREE.CylinderGeometry(rTop, rad, h, 6, 1, true);
    bx += (rng() - 0.5) * 0.12;
    bz += (rng() - 0.5) * 0.12;
    g.applyMatrix4(boxMatrix(bx, y + h / 2, bz, 1, 1, 1, 0, 0, (rng() - 0.5) * 0.06));
    trunkParts.push(g);
    // 侧枝（北欧深秋：白桦基本落叶，以枝干骨架为主）
    if (i > 1) {
      const nb = 2 + Math.floor(rng() * 3);
      for (let k = 0; k < nb; k++) {
        const a = rng() * Math.PI * 2;
        const bl = 1.4 + rng() * 2.2;
        const bg = new THREE.CylinderGeometry(0.012, 0.045, bl, 4, 1, true);
        bg.applyMatrix4(boxMatrix(bx + Math.cos(a) * bl * 0.35, y + h * (0.55 + rng() * 0.5), bz + Math.sin(a) * bl * 0.35,
          1, 1, 1, -a, Math.PI * 0.36, 0));
        trunkParts.push(bg);
        // 细梢
        const tg = new THREE.CylinderGeometry(0.006, 0.014, bl * 0.6, 3, 1, true);
        tg.applyMatrix4(boxMatrix(bx + Math.cos(a) * bl * 0.72, y + h * 0.7 + bl * 0.25, bz + Math.sin(a) * bl * 0.72,
          1, 1, 1, -a, Math.PI * 0.30, 0));
        trunkParts.push(tg);
        // 残留的几片黄叶
        if (rng() < 0.45) {
          const lm = boxMatrix(
            bx + Math.cos(a) * bl * 0.8, y + h * 0.72 + bl * 0.2, bz + Math.sin(a) * bl * 0.8,
            0.55, 0.5, 1, -a, (rng() - 0.5) * 0.6, (rng() - 0.5) * 0.7
          );
          leafParts.push(cardGeo(1, 1, lm));
        }
      }
    }
    y += h;
    rad = rTop;
  }
  return { trunk: mergeGeos(trunkParts), leaves: mergeGeos(leafParts) };
}

/** 枯树（无叶） */
export function makeDeadTree(rng, height = 7) {
  const parts = [];
  let y = 0, rad = 0.22;
  const segs = 5;
  let bx = 0, bz = 0;
  for (let i = 0; i < segs; i++) {
    const h = height / segs;
    const rTop = rad * 0.82;
    const g = new THREE.CylinderGeometry(rTop, rad, h, 6, 1, true);
    bx += (rng() - 0.5) * 0.18; bz += (rng() - 0.5) * 0.18;
    g.applyMatrix4(boxMatrix(bx, y + h / 2, bz, 1, 1, 1, 0, 0, (rng() - 0.5) * 0.12));
    parts.push(g);
    if (i >= 1) {
      const n = 2 + Math.floor(rng() * 2);
      for (let k = 0; k < n; k++) {
        const a = rng() * Math.PI * 2;
        const bl = 0.9 + rng() * 2.0;
        const bg = new THREE.CylinderGeometry(0.02, 0.055, bl, 4, 1, true);
        bg.applyMatrix4(boxMatrix(bx + Math.cos(a) * bl * 0.4, y + h * 0.5 + rng() * h * 0.4, bz + Math.sin(a) * bl * 0.4,
          1, 1, 1, -a, 0.9 + rng() * 0.5, 0));
        parts.push(bg);
      }
    }
    y += h; rad = rTop;
  }
  return mergeGeos(parts);
}

/** 岩石几何（噪声位移的多面体） */
export function makeRockGeo(rng, detail = 2) {
  const g = new THREE.IcosahedronGeometry(1, detail);
  const p = g.attributes.position;
  const v = new THREE.Vector3();
  const seedA = rng() * 100, seedB = rng() * 100;
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i);
    const n = Math.sin(v.x * 2.1 + seedA) * Math.cos(v.y * 2.7 + seedB) * 0.18
      + Math.sin(v.z * 3.4 + seedA * 2) * 0.12
      + Math.sin((v.x + v.y + v.z) * 5.2 + seedB) * 0.06;
    v.multiplyScalar(1 + n);
    v.y *= 0.78;
    p.setXYZ(i, v.x, v.y, v.z);
  }
  g.computeVertexNormals();
  return g;
}

/** 芦苇（水边） */
export class Reeds {
  constructor(scene, blocked) {
    const reedTex = texReeds();
    this.mat = new THREE.MeshStandardMaterial({
      map: reedTex,
      alphaTest: 0.45,
      side: THREE.DoubleSide,
      roughness: 0.95,
      metalness: 0.0,
      color: 0xd8cfb4,
    });
    this.geo = mergeGeos([
      cardGeo(1, 1, boxMatrix(0, 0.5, 0, 1, 1, 1, 0, 0, 0)),
      cardGeo(1, 1, boxMatrix(0, 0.5, 0, 1, 1, 1, Math.PI / 2, 0, 0)),
    ]);
    this.blocked = blocked || (() => false);
    this.rng = mulberry32(777);
    this.mesh = null;
  }
  build(center, radius = 60) {
    const rng = this.rng;
    const mats = [];
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const e = new THREE.Euler();
    const n = 900;
    let count = 0;
    const items = [];
    for (let i = 0; i < n * 4 && count < n; i++) {
      const a = rng() * Math.PI * 2;
      const r = Math.sqrt(rng()) * radius;
      const x = center.x + Math.cos(a) * r;
      const z = center.z + Math.sin(a) * r;
      const w = surfaceWeights(x, z);
      const dh = w.h - WATER_LEVEL;
      if (dh < -0.55 || dh > 0.35) continue;
      if (this.blocked(x, z)) continue;
      const h = 0.9 + rng() * 1.1;
      e.set(0, rng() * Math.PI, (rng() - 0.5) * 0.2);
      q.setFromEuler(e);
      m.compose(new THREE.Vector3(x, w.h - 0.1, z), q, new THREE.Vector3(h * 0.6, h, h * 0.6));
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
