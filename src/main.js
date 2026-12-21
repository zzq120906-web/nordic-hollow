import * as THREE from '../vendor/three.module.min.js';
import { SkySystem } from './sky.js';
import { createTerrain, buildTerrainGrid, gridHeight, terrainHeight, WORLD_SIZE, WATER_LEVEL, surfaceWeights, ROADS, roadInfo, inWaterZone, POND, BUNKER } from './terrain.js';
import { SDFScene } from './sdf.js';
import { World } from './world.js';
import { Player, STANCE } from './player.js';
import { PostFX } from './post.js';
import { createPlanarReflection } from './reflection.js';
import { Particles } from './utils.js';
import { AudioSystem } from './audio.js';

/* =====================================================================
   启动、画质档位、输入、主循环
   ===================================================================== */

const TIERS = {
  low: { label: '低', pixelRatio: 0.58, shadowSize: 768, grassCount: 5000, grassRadius: 24, sdfRes: 112, waterSteps: 10, taa: false, bloom: 0.20, shadows: true, ssao: false, waterLite: 1 },
  medium: { label: '中', pixelRatio: 0.80, shadowSize: 1536, grassCount: 13000, grassRadius: 30, sdfRes: 160, waterSteps: 18, taa: true, bloom: 0.28, shadows: true, ssao: true, waterLite: 0 },
  high: { label: '高', pixelRatio: 0.95, shadowSize: 2560, grassCount: 24000, grassRadius: 38, sdfRes: 220, waterSteps: 26, taa: true, bloom: 0.30, shadows: true, ssao: true, waterLite: 0 },
};

const $ = (id) => document.getElementById(id);

/* 程序化音频：全部音效由 WebAudio 实时合成，不加载任何音频文件。
   浏览器要求必须在用户手势里创建，所以真正的 init 放在「点击进入」里。 */
const audio = new AudioSystem();

/* 存储兜底：无痕模式 / 禁用 Cookie 时不至于整个游戏起不来 */
const store = {
  get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} },
};

const state = {
  tier: 'medium',
  quality: null,
  running: false,
  started: false,
  paused: false,
  locked: false,
  dragLook: false,
  settingsOpen: false,
  ctxLost: false,
  stats: true,
  fps: 0,
  frameTimes: [],
  time: 0,
  under: 0,
  drawDist: 1,
  drawDistBase: 0,
  autoWeather: true,
  weatherMax: 420,
  weatherTimer: 0, weatherT0: 0,
  weatherNext: 0,
};

/* ---------------- 渲染器 ---------------- */
const canvas = $('gl');
const renderer = new THREE.WebGLRenderer({
  canvas,
  antialias: false,
  alpha: false,
  powerPreference: 'high-performance',
  stencil: false,
});
renderer.setClearColor(0x8b99a8, 1);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
renderer.toneMapping = THREE.NoToneMapping;
renderer.debug.checkShaderErrors = false;
renderer.info.autoReset = false;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(68, 1, 0.1, 900);
state.drawDistBase = 340;

let sky, terrain, sdfScene, world, player, post, rain, dust, heightTex, reflection;
let _reflTick = 0;

/* ---------------- 高度纹理（供水面求深度） ---------------- */
function buildHeightTexture() {
  const N = 512;
  // 高度打包成 RG 两通道（16 位精度），避免依赖浮点纹理的线性过滤支持
  const data = new Uint8Array(N * N * 4);
  const H_MIN = -8, H_MAX = 24;
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const x = -WORLD_SIZE / 2 + (i + 0.5) / N * WORLD_SIZE;
      const z = -WORLD_SIZE / 2 + (j + 0.5) / N * WORLD_SIZE;
      const hn = Math.min(1, Math.max(0, (gridHeight(x, z).h - H_MIN) / (H_MAX - H_MIN)));
      const v = Math.round(hn * 65535);
      const o = (j * N + i) * 4;
      data[o] = (v >> 8) & 255;
      data[o + 1] = v & 255;
      data[o + 2] = 0;
      data[o + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, N, N, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return tex;
}

/* ---------------- 加载流程 ---------------- */
const progress = { value: 0 };
function setProgress(v, text) {
  progress.value = Math.max(progress.value, v);
  window.__progAt = Date.now();
  window.__progVal = progress.value;
  const bar = $('bar');
  const label = $('load-text');
  if (bar) bar.style.width = (progress.value * 100).toFixed(1) + '%';
  if (text && label) label.textContent = text;
}
const nextFrame = () => new Promise((r) => setTimeout(r, 12));

/* ---------------- 暂停 / 继续 ---------------- */
function setPaused(p) {
  if (!state.started) return;
  state.paused = p;
  if (p) { keys.clear(); input.jump = false; input.runTouch = false; }
  audio.setPaused(p);
  if (p && _searchingId) { _searchingId = ''; audio.searchStop(); }
  const el = $('start');
  if (!el) return;
  el.classList.toggle('show', p && !state.settingsOpen);
  const t = $('start-title');
  if (t) t.textContent = p ? '已暂停 · 点击继续' : '点击进入';
  const hint = $('start-hint');
  if (hint && !state.ctxLost) { hint.hidden = true; hint.textContent = ''; }
  document.body.classList.toggle('paused', p);
}

const IS_MOBILE = /Android|iPhone|iPad|iPod|Mobile|HarmonyOS/i.test(navigator.userAgent)
  || (((navigator.maxTouchPoints || 0) > 0) && Math.min(window.screen.width, window.screen.height) < 620);

/** 手机/平板：在所选档位上再压一档（像素、阴影、草量、水面步数），真机帧率优先 */
/* 手机端封顶：既要不爆显存/发热，又要让「低/中/高」三档在手机上真有区别。
   三档的差距主要给到渲染分辨率、草量与阴影精度；SSAO/TAA/高泛光一律关掉
   （移动 GPU 上这两项最贵、收益最小），水面走轻量分支。 */
const MOBILE_CAP = {
  low: { ratio: 0.85, shadow: 512, grass: 3200, radius: 18, sdf: 80 },
  medium: { ratio: 1.05, shadow: 768, grass: 6000, radius: 24, sdf: 96 },
  high: { ratio: 1.30, shadow: 1024, grass: 9000, radius: 28, sdf: 112 },
};
function capForMobile(q, tier) {
  if (!IS_MOBILE) return q;
  const c = MOBILE_CAP[tier] || MOBILE_CAP.medium;
  return {
    ...q,
    pixelRatio: c.ratio,
    shadowSize: Math.min(q.shadowSize, c.shadow),
    grassCount: Math.min(q.grassCount, c.grass),
    grassRadius: Math.min(q.grassRadius, c.radius),
    sdfRes: Math.min(q.sdfRes, c.sdf),
    waterSteps: Math.min(q.waterSteps, 8),
    ssao: false,
    taa: false,
    bloom: Math.min(q.bloom, 0.20),
    waterLite: 1,
  };
}

async function init() {
  const isMobile = IS_MOBILE;
  const saved = store.get('nr.tier');
  const qp = new URLSearchParams(location.search);
  const forceTier = qp.get('tier');
  state.tier = (forceTier && TIERS[forceTier]) ? forceTier : (saved && TIERS[saved] ? saved : (isMobile ? 'low' : 'medium'));
  // 玩家显式指定过档位（URL / 设置里点过）→ 不再自动降分辨率，保证"选了什么就是什么"
  state.manualTier = !!(forceTier && TIERS[forceTier]) || store.get('nr.manual') === '1';
  state.quality = capForMobile({ ...TIERS[state.tier] }, state.tier);
  // 去掉 tier 参数，避免以后在设置里切档位时被 URL 里的旧档位压回去
  if (forceTier) {
    qp.delete('tier');
    const q = qp.toString();
    try { history.replaceState(null, '', location.pathname + (q ? '?' + q : '')); } catch (e) {}
  }
  if (qp.get('taa') === '0') state.quality.taa = false;
  if (qp.get('lite') === '1') state.quality.waterLite = 1;
  if (qp.get('grass')) state.quality.grassCount = Number(qp.get('grass'));
  window.__noShadows = qp.get('shadows') === '0';
  window.__noSSAO = qp.get('ssao') === '0';
  window.__aoStrength = Number(qp.get('ao') || 2.2);
  window.__aoDebug = qp.get('aodbg') === '1';
  const __t0 = performance.now();
  const mark = (n) => { if (qp.get('t')) console.log('[T]', n, Math.round(performance.now() - __t0)); };
  post = new PostFX(renderer, state.quality);
  resize();
  if (window.__noShadows) renderer.shadowMap.enabled = false;

  setProgress(0.02, '生成天空与大气…');
  await nextFrame();
  sky = new SkySystem(renderer, scene, state.quality);
  sky.applyWeather('clear', true);
  sky.refreshEnv();
  sky.applyWeather('clear', true);

  setProgress(0.06, '预采样地形高度场…');
  await nextFrame();
  buildTerrainGrid(321);
  mark('grid');

  setProgress(0.14, '构建地形网格与材质…');
  await nextFrame();
  terrain = createTerrain();
  mark('terrain');
  scene.add(terrain.mesh);

  setProgress(0.34, '采样地表数据…');
  await nextFrame();
  heightTex = buildHeightTexture();
  mark('heightTex');

  setProgress(0.42, '搭建村庄建筑…');
  await nextFrame();
  sdfScene = new SDFScene(state.quality);
  world = new World(scene, sdfScene, state.quality, sky);
  world.build(heightTex, (v) => { setProgress(0.42 + v * 0.24, null); mark('build ' + v); });
  mark('world.build');

  setProgress(0.68, '烘焙场景光线追踪代理…');
  await nextFrame();
  sdfScene.bake((v) => setProgress(0.68 + v * 0.10, null));

  setProgress(0.78, '注入河湖水面…');
  await nextFrame();
  world.buildWater(sky, state.quality);
  // 平面镜反射改成手动开启（地址加 ?refl=1）。默认走体素 tracing 的稳定路径：
  // 个别显卡采样浮点反射贴图会拿到全黑，整片水面会看起来"消失"。
  if (qp.get('refl') === '1') {
    try {
      reflection = createPlanarReflection(renderer, scene, WATER_LEVEL, { scale: IS_MOBILE ? 0.30 : 0.38 });
      if (world.waterMat) {
        world.waterMat.uniforms.uReflTex.value = reflection.texture;
        world.waterMat.uniforms.uReflOn.value = 1;
        world.waterMat.uniforms.uScreenRes.value.set(state.renderW || 1280, state.renderH || 720);
      }
      reflection.setSize(state.renderW || 1280, state.renderH || 720);
    } catch (e) { reflection = null; }
  }
  mark('water');
  sky.applyWeather('clear', true);

  setProgress(0.84, '播种草地与芦苇…');
  await nextFrame();
  world.buildVegetation(state.quality, (v) => setProgress(0.84 + v * 0.1, null));
  mark('vegetation');

  setProgress(0.94, '装配摄影机与人物…');
  await nextFrame();
  player = new Player(camera, world, {
    onFootstep: (stance, running) => {
      audio.footstep(footSurface(), {
        run: !!running,
        prone: stance === STANCE.PRONE,
        wade: player ? player.wade : 0,
      });
    },
  });
  buildZoneInfo();
  // 切画质会重建管线并刷新页面：把玩家位置/视角接回来，不至于"一点画质就被传回出生点"
  try {
    const rs = JSON.parse(sessionStorage.getItem('nh_resume') || 'null');
    if (rs && Number.isFinite(rs.x)) {
      player.pos.set(rs.x, rs.y, rs.z);
      player.yaw = rs.yaw || 0; player.pitch = rs.pitch || 0;
    }
    sessionStorage.removeItem('nh_resume');
  } catch (e) {}
  world.grass.rebuild(player.pos);
  mark('grass.rebuild');
  world.tallGrass.rebuild(player.pos);
  mark('tall.rebuild');

  rain = new Particles(scene, 2600, { size: 1.5, color: 0xb9cddd, streak: 1.0 });

  setProgress(0.97, '编译着色器…');
  await nextFrame();
  if (renderer.compileAsync) { try { await renderer.compileAsync(scene, camera); } catch (e) {} }
  mark('shaders');

  setProgress(1.0, '准备就绪');
  // 首帧
  renderFrame(0.016);
  mark('firstframe');
  stopLoadClock();
  $('loading').classList.add('done');
  $('start').classList.add('show');
  document.body.classList.add('ready');
  state.running = true;
  requestAnimationFrame(loop);
  checkAutoQuality();
  syncTierUI();
  window.__booted = true;
  if (window.__diagPut) window.__diagPut('READY fps-ready');

  // 调试 / 自动化测试入口（不影响正常游玩）
  window.__game = {
    player, sky, world, scene, camera, renderer, state, audio,
    setView(x, z, yaw, pitch, y) {
      player.pos.set(x, y ?? terrainHeight(x, z) + 0.25, z);
      player.vel.set(0, 0, 0); player.vy = 0;
      player.swimming = false;
      player.yaw = yaw; player.pitch = pitch;
      world.grass.rebuild(player.pos);
      world.tallGrass.rebuild(player.pos);
    },
    setWeather(n, instant) { if (sky) sky.applyWeather(n, !!instant); },
    setStance(s) { player.setStance(s); },
    pause(v) { setPaused(!!v); },
    fps() { return state.fps; },
    frameMs() { return state.frameMs || 0; },
    hideUI(v) { document.getElementById('loading').style.display = v ? 'none' : ''; },
    tier() { return state.tier; },
    weights(x, z) { return surfaceWeights(x, z); },
    /* 地图自检接口（验收脚本用） */
    probe(x, z) {
      return { h: terrainHeight(x, z), w: surfaceWeights(x, z), road: roadInfo(x, z), fp: world.insideAnyFootprint(x, z, 0) };
    },
    roads() { return ROADS; },
    footprints() { return world.footprints; },
    contPoints() {
      const C = world.containers;
      return C ? C.list.map((c) => ({ id: c.id, type: c.type, zone: c.zone, x: +c.x.toFixed(2), y: +c.y.toFixed(2), z: +c.z.toFixed(2), yaw: +c.yaw.toFixed(2) })) : [];
    },
    // 容器自动化测试接口
    containers() {
      const C = world.containers;
      if (!C) return null;
      return {
        count: C.list.length,
        types: C.list.map((c) => c.type),
        zones: C.list.map((c) => c.zone),
        ids: C.list.map((c) => c.id),
        target: C.target ? C.target.id : null,
        interact() { return C.interactTarget(); },
        state(id) {
          const c = C.byId.get(id);
          if (!c) return null;
          return {
            id: c.id, type: c.type, grid: c.grid, zone: c.zone,
            search: c.search, open: c.open,
            parts: c.parts.map((p) => ({ t: +p.t.toFixed(2), s: p.searched ? 1 : 0 })),
            primary: c.primary,
            loot: { items: c.loot.items.length, grid: c.loot.grid },
          };
        },
        /* 把玩家摆到某个容器正前方（自动化用） */
        goto(id, dist = 1.1) {
          const c = C.byId.get(id);
          if (!c) return false;
          const fx = c.x + Math.sin(c.yaw) * dist;
          const fz = c.z + Math.cos(c.yaw) * dist;
          const lookYaw = Math.atan2(-(c.x - fx), -(c.z - fz));
          player.pos.set(fx, c.y + 0.2, fz);
          player.vel.set(0, 0, 0); player.vy = 0;
          player.yaw = lookYaw; player.pitch = -0.35;
          world.grass.rebuild(player.pos);
          world.tallGrass.rebuild(player.pos);
          return true;
        },
        reset() { localStorage.removeItem('nr.containers.v1'); },
      };
    },
    info() {
      return {
        calls: renderer.info.render.calls,
        tris: renderer.info.render.triangles,
        programs: renderer.info.programs.length,
        geoms: renderer.info.memory.geometries,
        textures: renderer.info.memory.textures,
        pos: [player.pos.x.toFixed(1), player.pos.y.toFixed(1), player.pos.z.toFixed(1)],
        swim: !!player.swimming,
        stam: +player.stamina.toFixed(1),
      };
    },
  };
}

/* ---------------- 尺寸 ---------------- */
function resize() {
  // 手机端 quality.pixelRatio 直接就是「设备像素 / CSS 像素」的目标值
  // （低 0.85 / 中 1.05 / 高 1.30），再乘动态缩放；桌面按 dpr（最多 2）× 档位比例
  const dpr = IS_MOBILE ? 1 : Math.min(window.devicePixelRatio || 1, 2);
  const pr = Math.min(state.quality.pixelRatio * dpr * (state.resScale || 1), IS_MOBILE ? state.quality.pixelRatio : 2.0);
  const w = Math.floor(window.innerWidth * pr);
  const h = Math.floor(window.innerHeight * pr);
  renderer.setPixelRatio(1);
  renderer.setSize(w, h, false);
  canvas.style.width = window.innerWidth + 'px';
  canvas.style.height = window.innerHeight + 'px';
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  if (post) post.setSize(w, h);
  state.renderW = w; state.renderH = h;
  if (reflection) reflection.setSize(w, h);
  if (world && world.waterMat) {
    const u = world.waterMat.uniforms;
    if (u.uScreenRes) u.uScreenRes.value.set(w, h);
  }
}
window.addEventListener('resize', () => { resize(); });

/* ---------------- 输入 ---------------- */
const input = {
  forward: 0, right: 0, run: false, jump: false, lean: 0,
  look: { dx: 0, dy: 0 },
  touchMove: { x: 0, y: 0 },
  usingTouch: false,
};
const keys = new Set();

window.addEventListener('keydown', (e) => {
  if (e.code === 'Tab') { e.preventDefault(); toggleSettings(); return; }
  if (e.code === 'KeyP') { e.preventDefault(); if (state.started) { setPaused(!state.paused); if (!state.paused) { try { canvas.requestPointerLock(); } catch (err) {} } } return; }
  if (e.code === 'F1') { e.preventDefault(); state.stats = !state.stats; updateHudVisibility(); return; }
  if (state.paused) return;
  if (keys.has(e.code)) return;
  keys.add(e.code);
  if (e.code === 'Space') { input.jump = true; e.preventDefault(); }
  if (e.code === 'KeyC' || e.code === 'ControlLeft') player && player.toggleCrouch();
  if (e.code === 'KeyZ') player && player.toggleProne();
  if (e.code === 'KeyT') cycleWeather();
  if (e.code === 'KeyM') {
    const box = document.getElementById('mapbox');
    if (box) {
      if (!mapShown) mapUnroll();
      else box.classList.toggle('hidden');
    }
  }
  if (e.code === 'KeyG') cycleQuality();
  if (e.code === 'KeyR') { if (player) { player.pos.set(world.spawn.x, terrainHeight(world.spawn.x, world.spawn.z) + 0.2, world.spawn.z); player.vel.set(0, 0, 0); player.vy = 0; player.yaw = world.spawnYaw; } }
  if (e.code === 'KeyF') { e.preventDefault(); interactNow(); }
  if (e.code === 'KeyX') {
    if (lootOpen) { e.preventDefault(); closeLoot(); }
    return;
  }
});
window.addEventListener('keyup', (e) => { keys.delete(e.code); });
window.addEventListener('blur', () => { keys.clear(); input.jump = false; input.runTouch = false; input.run = false; });

// 交互提示本身可点（手机端点一下就进容器页面，不必瞄准）
{
  const ip = document.getElementById('interact');
  if (ip) {
    ip.addEventListener('pointerdown', (ev) => {
      ev.preventDefault(); ev.stopPropagation(); interactNow();
    });
  }
  const bx = document.getElementById('loot-x');
  if (bx) {
    bx.addEventListener('pointerdown', (ev) => { ev.preventDefault(); ev.stopPropagation(); closeLoot(); });
  }
}
// 关页/刷新前落盘，容器状态不丢
window.addEventListener('pagehide', () => { if (world && world.containers) world.containers.save(true); });

function readKeys() {
  const k = keys;
  // 容器页面打开时锁住移动（鼠标仍可自由移动、可点 × 关闭）
  if (lootOpen) {
    input.forward = 0; input.right = 0; input.run = false; input.lean = 0; input.jump = false;
    return;
  }
  input.forward = (k.has('KeyW') || k.has('ArrowUp') ? 1 : 0) - (k.has('KeyS') || k.has('ArrowDown') ? 1 : 0);
  input.right = (k.has('KeyD') || k.has('ArrowRight') ? 1 : 0) - (k.has('KeyA') || k.has('ArrowLeft') ? 1 : 0);
  input.run = k.has('ShiftLeft') || k.has('ShiftRight');
  // Q 左探头 / E 右探头（长按持续，松开回正）
  input.lean = (k.has('KeyE') ? 1 : 0) - (k.has('KeyQ') ? 1 : 0);
  if (input.usingTouch) {
    input.forward = -input.touchMove.y;
    input.right = input.touchMove.x;
  }
}

/* ---------------- 鼠标：指针锁定 + 拖拽兜底 ---------------- */
function showDragHint() {
  const h = $('drag-hint');
  if (!h || input.usingTouch) return;
  h.hidden = false;
  h.classList.add('show');
  clearTimeout(showDragHint._t);
  showDragHint._t = setTimeout(() => h.classList.remove('show'), 6000);
}
canvas.addEventListener('mousedown', (e) => {
  if (e.button !== 0 || input.usingTouch || state.locked || state.paused) return;
  state.dragLook = true;                 // 锁不上也能按住左键拖视角
  try {
    const p = canvas.requestPointerLock();
    if (p && p.catch) p.catch(() => { state.dragLook = true; if (state.started) showDragHint(); });
  } catch (err) { state.dragLook = true; if (state.started) showDragHint(); }
});
window.addEventListener('mouseup', () => { state.dragLook = false; });
document.addEventListener('pointerlockchange', () => {
  const wasLocked = state.locked;
  state.locked = document.pointerLockElement === canvas;
  // Esc 由浏览器接管（退出指针锁定）：这里不再弹暂停遮罩，改成"按住左键拖动环视"，
  // 避免与浏览器的 Esc 交互打架；需要暂停请按 P。
  if (!state.locked && wasLocked && !input.usingTouch && state.started && !lootOpen) {
    state.dragLook = true;
    showDragHint();
  }
});
document.addEventListener('pointerlockerror', () => {
  state.locked = false;
  state.dragLook = true;
  if (state.started) {
    setPaused(false);
    const hint = $('drag-hint');
    if (hint) hint.classList.add('show');
  }
});
document.addEventListener('mousemove', (e) => {
  if (!state.locked && !state.dragLook) return;
  if (state.paused) return;
  input.look.dx += e.movementX;
  input.look.dy += e.movementY;
});

/* ---- 触屏 ---- */
const joyBase = $('joy'), joyKnob = $('joy-knob');
let joyId = null, joyCenter = { x: 0, y: 0 };
function setupTouch() {
  if (!('ontouchstart' in window)) return;
  input.usingTouch = true;
  document.body.classList.add('touch');

  const startJoy = (t) => {
    joyId = t.identifier;
    const r = joyBase.getBoundingClientRect();
    joyCenter.x = r.left + r.width / 2;
    joyCenter.y = r.top + r.height / 2;
    moveJoy(t);
  };
  const moveJoy = (t) => {
    const dx = t.clientX - joyCenter.x, dy = t.clientY - joyCenter.y;
    const max = 52;
    const d = Math.min(max, Math.hypot(dx, dy));
    const a = Math.atan2(dy, dx);
    input.touchMove.x = Math.cos(a) * (d / max);
    input.touchMove.y = Math.sin(a) * (d / max);
    joyKnob.style.transform = `translate(${Math.cos(a) * d}px, ${Math.sin(a) * d}px)`;
  };
  joyBase.addEventListener('touchstart', (e) => { e.preventDefault(); startJoy(e.changedTouches[0]); }, { passive: false });
  joyBase.addEventListener('touchmove', (e) => {
    e.preventDefault();
    for (const t of e.changedTouches) if (t.identifier === joyId) moveJoy(t);
  }, { passive: false });
  const endJoy = (e) => {
    for (const t of e.changedTouches) {
      if (t.identifier === joyId) {
        joyId = null; input.touchMove.x = 0; input.touchMove.y = 0;
        joyKnob.style.transform = 'translate(0,0)';
      }
    }
  };
  joyBase.addEventListener('touchend', endJoy);
  joyBase.addEventListener('touchcancel', endJoy);

  // 视角拖动（右半屏）
  let lookId = null, last = { x: 0, y: 0 };
  canvas.addEventListener('touchstart', (e) => {
    for (const t of e.changedTouches) {
      if (t.clientX > window.innerWidth * 0.4 && lookId === null) {
        lookId = t.identifier; last.x = t.clientX; last.y = t.clientY;
      }
    }
  }, { passive: true });
  canvas.addEventListener('touchmove', (e) => {
    for (const t of e.changedTouches) {
      if (t.identifier === lookId) {
        input.look.dx += (t.clientX - last.x) * 1.5;
        input.look.dy += (t.clientY - last.y) * 1.5;
        last.x = t.clientX; last.y = t.clientY;
      }
    }
  }, { passive: true });
  const endLook = (e) => {
    for (const t of e.changedTouches) if (t.identifier === lookId) lookId = null;
  };
  canvas.addEventListener('touchend', endLook);
  canvas.addEventListener('touchcancel', endLook);

  const jumpBtn = $('btn-jump');
  jumpBtn.addEventListener('touchstart', (e) => { e.preventDefault(); input.jump = true; }, { passive: false });
  // 单次触发：抬手取消，避免按住连跳
  const jumpUp = (e) => { if (e) e.preventDefault(); input.jump = false; };
  jumpBtn.addEventListener('touchend', jumpUp, { passive: false });
  jumpBtn.addEventListener('touchcancel', jumpUp, { passive: false });
  $('btn-crouch').addEventListener('touchstart', (e) => { e.preventDefault(); player && player.toggleCrouch(); }, { passive: false });
  $('btn-prone').addEventListener('touchstart', (e) => { e.preventDefault(); player && player.toggleProne(); }, { passive: false });
  const runBtn = $('btn-run');
  const runOn = (e) => { if (e) e.preventDefault(); input.runTouch = true; runBtn.classList.add('on'); };
  const runOff = (e) => { if (e) e.preventDefault(); input.runTouch = false; runBtn.classList.remove('on'); };
  runBtn.addEventListener('touchstart', runOn, { passive: false });
  runBtn.addEventListener('touchend', runOff, { passive: false });
  runBtn.addEventListener('touchcancel', runOff, { passive: false });
  runBtn.addEventListener('touchmove', (e) => { e.preventDefault(); }, { passive: false });
  window.addEventListener('blur', runOff);
  const fs = $('btn-fullscreen');
  if (fs) fs.addEventListener('click', () => {
    const d = document.documentElement;
    if (!document.fullscreenElement) {
      (d.requestFullscreen || d.webkitRequestFullscreen || function () {}).call(d).catch?.(() => {});
    } else {
      (document.exitFullscreen || document.webkitExitFullscreen || function () {}).call(document);
    }
  });
}

/* ---------------- 天气 / 画质 ---------------- */
const WEATHER_ORDER = ['clear', 'overcast', 'fog', 'rain'];
function cycleWeather() {
  const i = WEATHER_ORDER.indexOf(sky.current);
  setWeather(WEATHER_ORDER[(i + 1) % WEATHER_ORDER.length]);
}
function setWeather(name) {
  if (sky) sky.applyWeather(name);
  document.querySelectorAll('[data-weather]').forEach((b) => b.classList.toggle('on', b.dataset.weather === name));
  if (sky && $('weather-tag')) $('weather-tag').textContent = sky.weatherLabel;
  state._shadowDirty = true;      // 光照变了才重算一次阴影贴图
}

/* 渲染距离：同时缩放远裁面、雾浓度与阳光阴影覆盖范围 */
function applyDrawDistance(pctRaw) {
  const pct = Math.min(130, Math.max(60, Number(pctRaw) || 100));
  state.drawDist = pct / 100;
  const lbl = $('drawdist-val');
  if (lbl) lbl.textContent = pct + '%';
  if (state.drawDistBase && camera) {
    camera.far = state.drawDistBase * state.drawDist;
    camera.updateProjectionMatrix();
  }
  if (sky && sky.sun) sky.sun.shadow.camera.far = 240 * state.drawDist;
  if (window.__game) window.__game.drawDist = state.drawDist;
}

/* 天气自动变化：完全随机 —— 随机间隔（45~260 s）+ 随机天气（带权重、不立刻重复） */
const WEATHER_WEIGHT = { clear: 0.34, overcast: 0.30, fog: 0.18, rain: 0.18 };
function pickRandomWeather() {
  const cur = sky && sky.current;
  const pool = WEATHER_ORDER.filter((n) => n !== cur);
  let total = 0;
  for (const n of pool) total += WEATHER_WEIGHT[n] || 0.2;
  let r = Math.random() * total;
  for (const n of pool) {
    r -= WEATHER_WEIGHT[n] || 0.2;
    if (r <= 0) return n;
  }
  return pool[0];
}
function nextWeatherDelay() {
  // 指数偏置的随机：最短 90 s，最长由设置里的滑杆决定（默认 420 s）
  const hi = Math.max(150, state.weatherMax || 420);
  return 90 + Math.pow(Math.random(), 1.15) * (hi - 90);
}
function tickAutoWeather(dt) {
  if (!state.autoWeather || !sky || state.paused) return;
  // 用真实时间计时（而非累加 dt），避免 tab 节流/丢帧时天气永远不变
  const now = performance.now();
  if (!state.weatherT0) state.weatherT0 = now;
  state.weatherTimer = (now - state.weatherT0) / 1000;
  if (!state.weatherNext) state.weatherNext = nextWeatherDelay();
  if (state.weatherTimer < state.weatherNext) return;
  state.weatherT0 = now;
  state.weatherNext = nextWeatherDelay();
  const next = pickRandomWeather();
  setWeather(next);
  // 让玩家一眼看到"天气真的变了"
  const note = $('perf-note');
  if (note) {
    note.textContent = '天气变化 · ' + (sky.weatherLabel || next);
    note.classList.add('show');
    clearTimeout(tickAutoWeather._t);
    tickAutoWeather._t = setTimeout(() => note.classList.remove('show'), 3200);
  }
}
function cycleQuality() {
  const order = ['low', 'medium', 'high', 'ultra'];
  const i = order.indexOf(state.tier);
  setQuality(order[(i + 1) % order.length]);
}
function setQuality(tier) {
  if (!TIERS[tier] || tier === state.tier) return;
  const next = TIERS[tier];
  store.set('nr.tier', tier);
  store.set('nr.manual', '1');
  state.manualTier = true;
  // 立刻给出反馈（设置面板高亮 + HUD 标签），随后重建植被与光追体素
  state.tier = tier;
  state.quality = capForMobile({ ...next }, tier);
  syncTierUI();
  // 能即时生效的先立刻生效，用户不必等页面重载就能看见变化
  try {
    resize();
    if (sky && sky.sun) sky.sun.shadow.mapSize.set(state.quality.shadowSize, state.quality.shadowSize);
  } catch (e) {}
  const note = $('perf-note');
  if (note) { note.textContent = '已切到「' + next.label + '」画质，正在重建植被与光线追踪体素…'; note.classList.add('show'); }
  // 显式把 tier 写进 URL（init 会再把它清掉并落到 localStorage），避免被旧参数压回原档
  const qp = new URLSearchParams(location.search);
  qp.set('tier', tier);
  try {
    sessionStorage.setItem('nh_resume', JSON.stringify({
      x: player.pos.x, y: player.pos.y, z: player.pos.z, yaw: player.yaw, pitch: player.pitch,
    }));
  } catch (e) {}
  setTimeout(() => { location.replace(location.pathname + '?' + qp.toString()); }, 260);
}

/* 档位 UI 同步：设置面板高亮 + HUD 标签（必须在 init 拿到真实档位之后调用一次） */
function syncTierUI() {
  const q = $('quality-tag');
  if (q) q.textContent = TIERS[state.tier].label;
  document.querySelectorAll('[data-tier]').forEach((b) => b.classList.toggle('on', b.dataset.tier === state.tier));
}

/* ---------------- 设置面板 ---------------- */
function toggleSettings() {
  const el = $('settings');
  const open = !el.classList.contains('show');
  state.settingsOpen = open;
  el.classList.toggle('show', open);
  if (open) {
    // 先标记，再退锁：避免 pointerlockchange 把「已暂停」遮罩盖到设置面板上
    if (state.started) setPaused(true);
    if (state.locked) { try { document.exitPointerLock(); } catch (e) {} }
  } else {
    if (state.started) {
      setPaused(false);
      const sc = $('start');
      if (sc) sc.classList.remove('show');
      if (!input.usingTouch) {
        try {
          const p = canvas.requestPointerLock();
          if (p && typeof p.catch === 'function') p.catch(() => { state.dragLook = true; });
        } catch (e) { state.dragLook = true; }
      }
    }
  }
}
function updateHudVisibility() {
  $('stats').style.display = state.stats ? 'block' : 'none';
}

/* ---------------- 地表材质 / 区域判定 ---------------- */
/** 脚下是什么：决定脚步音色（草 / 泥 / 石 / 雪 / 木 / 混凝土 / 水） */
function footSurface() {
  if (!player) return 'grass';
  if (player.inWater) return 'water';
  const x = player.pos.x, z = player.pos.z;
  if (world.roomAt(x, z, player.pos.y)) return 'concrete';            // 地堡
  // 站在建筑里的木楼板 / 楼梯上：地面之上、又在建筑脚印里
  if (player.pos.y > terrainHeight(x, z) + 0.12 && world.insideAnyFootprint(x, z, 0)) return 'wood';
  const w = surfaceWeights(x, z);
  if (w.snow > 0.42) return 'snow';
  if (w.rock > 0.52) return 'rock';
  if (w.mud > 0.42 || w.road > 0.45) return 'mud';
  return 'grass';
}

/* 区域名：把容器按 zone 聚类出各区中心，离谁近就是哪个区 */
const ZONE_LABEL = {
  core: '村舍区',
  'A-village': '南坡农庄',
  'B-camp': '森林营地',
  'C-industry': '工业废弃区',
  'D-bunker': '地下设备间',
};
let zoneClusters = [];
function buildZoneInfo() {
  zoneClusters = [];
  const C = world && world.containers;
  if (!C) return;
  const map = new Map();
  for (const c of C.list) {
    if (!c.zone) continue;
    const e = map.get(c.zone) || { x: 0, z: 0, n: 0, pts: [] };
    e.x += c.x; e.z += c.z; e.n++;
    e.pts.push([c.x, c.z]);
    map.set(c.zone, e);
  }
  for (const [k, e] of map) {
    const cx = e.x / e.n, cz = e.z / e.n;
    // 区域半径 = 该区容器离中心的最远距离 + 一点余量（村舍区铺得很大，不能用固定半径）
    let rad = 12;
    for (const [px, pz] of e.pts) rad = Math.max(rad, Math.hypot(px - cx, pz - cz));
    zoneClusters.push({ k, x: cx, z: cz, n: e.n, rad: rad + 12 });
  }
}

function currentZone() {
  if (!player) return '林地';
  if (world.roomAt(player.pos.x, player.pos.z, player.pos.y)) return ZONE_LABEL['D-bunker'];
  let best = null, bestScore = 1e9;
  for (const zc of zoneClusters) {
    const d = Math.hypot(player.pos.x - zc.x, player.pos.z - zc.z);
    const score = d - zc.rad;                 // 进圈为负
    if (score < bestScore) { bestScore = score; best = zc; }
  }
  if (best && bestScore < 8) return ZONE_LABEL[best.k] || '林地';
  if (Math.hypot(player.pos.x - POND.x, player.pos.z - POND.z) < POND.r + 9) return '水塘';
  return '林地';
}

/** 已搜容器进度（只数已搜完的） */
function lootProgress() {
  const C = world && world.containers;
  if (!C) return { done: 0, total: 0 };
  let done = 0;
  for (const c of C.list) if (c.search === 'SEARCHED') done++;
  return { done, total: C.list.length };
}

/* ---------------- HUD ---------------- */
let fpsAccum = 0, fpsFrames = 0;
function updateHud() {
  const st = player.inWater ? '涉水行走'
    : player.stance === STANCE.PRONE ? '卧倒'
      : player.stance === STANCE.CROUCH ? '蹲姿' : '站立';
  $('stance').textContent = st;
  const sf = $('stamina-fill');
  if (sf) {
    sf.style.width = player.stamina.toFixed(1) + '%';
    sf.style.background = player.stamina < 20
      ? 'linear-gradient(90deg,#b4543c,#e08a5a)'
      : 'linear-gradient(90deg,#7fa6c8,#cfe3f0)';
  }
  const sn = $('stamina-num');
  if (sn) sn.textContent = Math.round(player.stamina);
  $('fps').textContent = state.fps.toFixed(0);
  $('quality-tag').textContent = TIERS[state.tier].label;
  $('weather-tag').textContent = sky.weatherLabel;
  $('speed').textContent = (Math.hypot(player.vel.x, player.vel.z) * 3.6).toFixed(0);
  $('pos').textContent = `${player.pos.x.toFixed(0)}, ${player.pos.z.toFixed(0)}`;
  // 区域名
  const zn = $('zone-name');
  if (zn) {
    const z = currentZone();
    if (zn.textContent !== z) zn.textContent = z;
  }
  // 已搜容器进度（只在数值变化时改 DOM）
  const lc = $('loot-count');
  if (lc) {
    const p = lootProgress();
    const key = p.done + '/' + p.total;
    if (lc.dataset.k !== key) {
      lc.dataset.k = key;
      lc.innerHTML = '搜刮 <b>' + p.done + '</b> / ' + p.total;
    }
  }
}

/* ---------------- TAA 抖动 ---------------- */
const halton = (i, b) => {
  let f = 1, r = 0, j = i;
  while (j > 0) { f /= b; r += f * (j % b); j = Math.floor(j / b); }
  return r;
};
let jitterIdx = 0, baseProj = new THREE.Matrix4();
function applyJitter() {
  camera.updateProjectionMatrix();
  baseProj.copy(camera.projectionMatrix);
  if (!state.quality.taa) return;
  jitterIdx = (jitterIdx + 1) % 16;
  const jx = (halton(jitterIdx + 1, 2) - 0.5) * 2 / state.renderW;
  const jy = (halton(jitterIdx + 1, 3) - 0.5) * 2 / state.renderH;
  camera.projectionMatrix.elements[8] += jx;
  camera.projectionMatrix.elements[9] += jy;
  camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
}

/* ---------------- 太阳可见度（决定光晕强弱） ---------------- */
const _svTmp = new THREE.Vector3();
const _sunP = new THREE.Vector3();
function sunVisibility(dir) {
  if (!sky || !dir) return 0;
  const strength = Math.min(1, Math.max(0, (sky.state.sunIntensity - 1.0) / 2.6));
  if (strength <= 0.001) return 0;
  if (dir.y < 0.01) return 0;
  const base = camera.position;
  const limit = 150;
  let vis = 1;
  for (let i = 1; i <= 40; i++) {
    const t = i * (limit / 40);
    _svTmp.copy(base).addScaledVector(dir, t);
    if (_svTmp.y > 30) break;                      // 已经高过所有地形
    if (Math.abs(_svTmp.x) > WORLD_SIZE * 0.5 || Math.abs(_svTmp.z) > WORLD_SIZE * 0.5) break;
    if (terrainHeight(_svTmp.x, _svTmp.z) > _svTmp.y - 0.05) { vis = 0; break; }
  }
  // 建筑与树冠遮挡：沿太阳方向用实体碰撞盒做粗遮挡（原来只查地形，所以站在屋檐下也有大光晕）
  if (vis > 0 && world && world.colliders) {
    for (const c of world.colliders) {
      if (c.maxY - base.y < 0.5) continue;
      // 光线与 AABB 的 slab 相交
      const dx = dir.x, dy = dir.y, dz = dir.z;
      let t0 = 0.2, t1 = 120;
      const hit = (o, d, lo, hi) => {
        if (Math.abs(d) < 1e-5) return o >= lo && o <= hi ? [t0, t1] : null;
        let a = (lo - o) / d, b = (hi - o) / d;
        if (a > b) { const tt = a; a = b; b = tt; }
        return [Math.max(t0, a), Math.min(t1, b)];
      };
      const ax = Math.cos(c.yaw), az = Math.sin(c.yaw);
      const hx = Math.abs(ax * c.hx) + Math.abs(az * c.hz);
      const hz = Math.abs(az * c.hx) + Math.abs(ax * c.hz);
      let seg = hit(base.x, dx, c.cx - hx, c.cx + hx);
      if (!seg) continue;
      t0 = seg[0]; t1 = seg[1];
      if (t1 <= t0) continue;
      seg = hit(base.z, dz, c.cz - hz, c.cz + hz);
      if (!seg) continue;
      t0 = seg[0]; t1 = seg[1];
      if (t1 <= t0) continue;
      seg = hit(base.y, dy, c.minY, c.maxY);
      if (!seg) continue;
      t0 = Math.max(t0, seg[0]); t1 = Math.min(t1, seg[1]);
      if (t1 > t0) { vis = 0; break; }
    }
  }
  return vis * strength;
}

/* ---------------- 主循环 ---------------- */
let lastT = performance.now();
function renderFrame(dt) {
  // 天空 / 阴影跟随
  sky.update(dt, player ? player.pos : null);
  tickAutoWeather(dt);
  // 渲染距离：直接缩放雾浓度 —— 100% 为基准，越小雾越浓（远处更早消失）
  if (sky && sky.state && state.drawDist && state.drawDist !== 1) {
    sky.fog.density = sky.state.fogDensity / state.drawDist;
    if (sky.uniforms && sky.uniforms.uFogDensity) sky.uniforms.uFogDensity.value = sky.fog.density;
  }
  applyJitter();
  if (world && world.waterMat) {
    world.waterMat.uniforms.uTime.value += dt;
    world.waterMat.uniforms.uWind.value = sky.wind;
    world.waterMat.uniforms.uFogColor.value.copy(sky.fog.color);
    world.waterMat.uniforms.uFogDensity.value = sky.fog.density;
    world.waterMat.uniforms.uSunIntensity.value = sky.state.sunIntensity;
  }
  // 平面镜反射：只有站在水塘/沼地附近才需要（地图大部分地方看不到水面），
  // 隔帧更新 + 隐藏草丛，把额外一遍渲染的开销压到可接受
  if (reflection && world && world.water && state.started) {
    _reflTick++;
    const nearWater = Math.min(
      Math.hypot(camera.position.x - 43, camera.position.z - 31) - 15.5,
      Math.hypot(camera.position.x - 57, camera.position.z + 53) - 10.5
    ) < 46;
    const every = IS_MOBILE ? 6 : 4;
    // 自适应：连续 2.5 秒帧时间都超过 30 ms（≈33 FPS）就关掉镜面反射，
    // 回到体素 tracing 的轻量路径；只在水边才可能触发，别处不受影响
    if (!state._reflOff && state.started) {
      state._slowN = (state._slowN || 0) + (dt > 0.030 ? 1 : -2);
      if (state._slowN < 0) state._slowN = 0;
      if (state._slowN > 150) {
        state._reflOff = true;
        if (world.waterMat) world.waterMat.uniforms.uReflOn.value = 0;
        reflection = null;
        const note = $('perf-note');
        if (note) { note.textContent = '帧率不足，已自动关闭水面镜面反射（可在设置里调整画质）'; note.classList.add('show'); }
      }
    }
    if (reflection && nearWater && (_reflTick % every === 0 || !reflection.ready)) {
      try {
        const _rt0 = performance.now();
        reflection.update(camera, world.water, [world.grass && world.grass.mesh, world.tallGrass && world.tallGrass.mesh]);
        window.__reflMs = performance.now() - _rt0;
      } catch (e) {}
    }
  }
  if (terrain && terrain.material.userData.uniforms) {
    terrain.material.userData.uniforms.uWetness.value = sky.wetness;
    terrain.material.userData.uniforms.uTime.value += dt;
  }
  if (rain) rain.update(dt, camera.position, sky.rainAmount * 0.9, sky.wind);

  // 动态分辨率：以 60 FPS 为目标。帧时间掉到 ~52 FPS 以下就降渲染比例，
  // 回到 ~62 FPS 以上再慢慢升回来；玩家手选的档位只会作为「渲染比例上限」，
  // 不会因为掉帧把档位偷偷降掉（材质/阴影/植被还是他选的那一档）
  {
    state._ft = state._ft ? state._ft * 0.88 + Math.min(dt, 0.2) * 0.12 : dt;
    state._ftN = (state._ftN || 0) + 1;
    if (state._ftN % 27 === 0) {
      const rs = state.resScale || 1;
      if (state._ft > 0.0192 && rs > 0.50) { state.resScale = Math.max(0.50, rs - 0.08); resize(); }
      else if (state._ft < 0.0185 && rs < 1.0) { state.resScale = Math.min(1.0, rs + 0.04); resize(); }
    }
  }

  const sunVis = sunVisibility(sky.sunDirection);
  // 太阳在屏幕上的位置（光晕必须严格贴住天空里那颗太阳，否则会出现"双太阳"）
  let sunUv = [0.5, 0.5];
  {
    camera.updateMatrixWorld();
    _sunP.copy(camera.position).addScaledVector(sky.sunDirection, 500).project(camera);
    sunUv = [_sunP.x * 0.5 + 0.5, _sunP.y * 0.5 + 0.5];
    if (_sunP.z > 1) sunUv = [-9, -9];
  }
  post.render(scene, camera, {
    dt,
    taa: state.quality.taa,
    exposure: sky.exposure,
    bloom: window.__bloom !== undefined ? window.__bloom : state.quality.bloom,
    bloomThreshold: 1.05,
    vignette: 0.28,
    grain: 0.005,
    ssao: state.quality.ssao !== false && !window.__noSSAO,
    aoAmount: 1.0,
    aoStrength: window.__aoStrength || 1.6,
    aoDebug: window.__aoDebug === true,
    under: state.under,
    sunDir: sky.sunDirection,
    sunVis,
    sunUv,
    sunTint: sky.uniforms.uSunColor.value,
  });
}

/* ---------------- 容器交互（PC: F / 手机: 点击提示） ----------------
   流程：准星对准容器 → 提示「F 交互」→ 按 F 进入容器页面（页面里放大镜转两圈）
        → 搜完显示结果（本阶段为空）→ 按 X 或点 × 关闭，鼠标解锁可以自由移动
------------------------------------------------------------------ */
let _iKey = '';
let lootOpen = false;
let lootId = '';
let _searchingId = '';
const ZONE_NAME = {
  core: '村舍区',
  'A-village': '南坡农庄',
  'B-camp': '森林营地',
  'C-industry': '工业废弃区',
  'D-bunker': '地下设备间',
};

function lootEl() { return document.getElementById('loot'); }

function closeLoot() {
  const el = lootEl();
  const openedId = lootId;
  lootOpen = false; lootId = '';
  if (el) { el.hidden = true; el.classList.remove('searching'); }
  document.body.classList.remove('looting');
  _iKey = '';
  if (_searchingId) { _searchingId = ''; audio.searchStop(); }
  // 关页也有声音：木箱闷响 / 金属柜清脆
  const c = openedId && world.containers ? world.containers.byId.get(openedId) : null;
  if (c) audio.containerClose(c.spec.kind, METAL_TYPES.has(c.type));
  if (!input.usingTouch && state.started && !state.paused) {
    try { const p = canvas.requestPointerLock(); if (p && p.catch) p.catch(() => {}); } catch (e) {}
  }
}

const METAL_TYPES = new Set(['toolbox', 'filecab', 'locker']);

function openLoot(c) {
  lootOpen = true; lootId = c.id;
  document.body.classList.add('looting');   // 隐藏手机虚拟按钮，别压在容器页上
  // 让鼠标可用：退出指针锁定，视角暂时不动
  state.dragLook = false;
  if (document.pointerLockElement) { try { document.exitPointerLock(); } catch (e) {} }
  _iKey = '';
}

function interactNow() {
  if (!world.containers || !state.started || state.paused) return;
  const c = world.containers.target;
  if (!c) return;
  if (lootOpen && lootId === c.id) { closeLoot(); return; }
  if (c.search === 'UNSEARCHED') world.containers.interactTarget();   // 进页面同时开搜
  else if (c.open === 'CLOSED' || c.open === 'CLOSING') world.containers.interactTarget(); // 已搜过：拉开一次
  // 开箱声：木盖/抽屉/合页/拉链，金属柜另有一套
  audio.containerOpen(c.spec.kind, METAL_TYPES.has(c.type));
  // 立刻落盘：避免"每次回来容器都像没搜过"
  try { world.containers.save(true); } catch (e) {}
  openLoot(c);
  updateInteractUI(true);
}

function updateInteractUI(force = false) {
  const el = document.getElementById('interact');
  const bar = document.getElementById('interact-bar');
  if (!el) return;
  const c = world.containers ? world.containers.target : null;
  const loot = lootEl();
  if (!c || !state.started || state.paused) {
    if (!el.hidden) el.hidden = true;
    if (bar && !bar.hidden) bar.hidden = true;
    if (loot && !loot.hidden) { loot.hidden = true; loot.classList.remove('searching'); lootOpen = false; lootId = ''; }
    if (_searchingId) { _searchingId = ''; audio.searchStop(); }
    _iKey = '';
    return;
  }
  // 提示条：只显示「F 交互」+ 容器名
  const key = c.id + '|' + c.search;
  if (force || key !== _iKey) {
    _iKey = key;
    const txt = document.getElementById('interact-text');
    if (txt) txt.textContent = '交互 · ' + c.spec.name;
    el.hidden = false;
  }
  if (!loot) return;
  // 页面打开时不再显示「F 交互」提示条（页面底部已经有操作说明）
  if (lootOpen && lootId === c.id && !el.hidden) el.hidden = true;
  // 页面内容
  if (!lootOpen || lootId !== c.id) {
    if (!loot.hidden) loot.hidden = true;
    return;
  }
  loot.hidden = false;
  const nm = document.getElementById('loot-name');
  const sp = document.getElementById('loot-spec');
  const gd = document.getElementById('loot-grid');
  const nt = document.getElementById('loot-note');
  const rs = document.getElementById('loot-result');
  const mag = document.getElementById('loot-mag');
  const cells = c.grid[0] * c.grid[1];
  if (nm && nm.dataset.id !== c.id) {
    nm.dataset.id = c.id;
    nm.textContent = c.spec.name;
    // 只给玩家看规格与容量：内部 ID 是给我排查用的，绝不能出现在界面上
    if (sp) sp.textContent = c.grid[0] + ' × ' + c.grid[1] + ' 格位 · 容量 ' + cells;
    const zn = document.getElementById('loot-zone');
    if (zn) zn.textContent = ZONE_NAME[c.zone] || '废弃区';
    const cp = document.getElementById('loot-cap');
    if (cp) cp.textContent = String(cells);
    if (gd) {
      gd.style.setProperty('--cols', c.grid[0]);
      // 格子按规格自适应：小箱子格子大、大衣柜格子小，铺满左侧展示区
      const rows = c.grid[1];
      const cell = Math.round(Math.min(104, Math.max(46, 330 / Math.max(c.grid[0], rows))));
      gd.style.setProperty('--cell', cell + 'px');
      if (gd.childElementCount !== cells) {
        gd.innerHTML = '';
        for (let i = 0; i < cells; i++) gd.appendChild(document.createElement('i'));
      }
    }
  }
  const fn = document.getElementById('loot-found');
  if (fn) fn.textContent = String(c.loot && c.loot.items ? c.loot.items.length : 0);
  const st = document.getElementById('loot-state');
  if (st) st.textContent = c.search === 'SEARCHED' ? '已搜索' : (c.search === 'SEARCHING' ? '搜索中' : '未搜索');
  const searching = c.search === 'SEARCHING';
  loot.classList.toggle('searching', searching);
  if (mag) {
    if (searching) {
      if (!mag.classList.contains('on')) {
        mag.classList.remove('done');
        void mag.offsetWidth;                 // 重启动画
        mag.classList.add('on');
      }
    } else if (mag.classList.contains('on')) {
      mag.classList.remove('on');
      mag.classList.add('done');
    }
  }
  if (rs) {
    if (c.search === 'SEARCHED') { rs.textContent = '翻遍了 · 内部空置'; rs.classList.add('show'); }
    else { rs.textContent = ''; rs.classList.remove('show'); }
  }
  if (nt) {
    nt.textContent = searching ? '放大镜正在翻找 · 走开就会中断'
      : (c.search === 'SEARCHED' ? '这一格已经翻空 · X 关闭' : 'X 关闭');
  }
  // 阶段文案 + 耗时：让玩家知道"翻到哪一层了"，而不是干等一条进度条
  const stage = document.getElementById('loot-stage');
  const tEl = document.getElementById('loot-time');
  if (searching) {
    const p = Math.max(0, Math.min(1, 1 - c.timer / 1.25));
    const s = p < 0.36 ? '翻找上层' : (p < 0.74 ? '掏进底层' : '扫尾');
    if (stage) stage.textContent = s + ' ' + Math.round(p * 100) + '%';
    if (tEl) tEl.textContent = (1.25 - c.timer).toFixed(1) + 's';
  } else if (c.search === 'SEARCHED') {
    if (stage) stage.textContent = '已翻空';
    if (tEl) tEl.textContent = '1.3s';
  } else {
    if (stage) stage.textContent = '等待操作';
    if (tEl) tEl.textContent = '—';
  }
  // 搜索音效状态机：进页面开始摩擦声 → 搜完/中断收声
  if (searching) {
    if (_searchingId !== c.id) { _searchingId = c.id; audio.searchStart(); }
  } else if (_searchingId) {
    const wasHere = _searchingId === c.id;
    _searchingId = '';
    audio.searchStop();
    if (wasHere && c.search === 'SEARCHED') audio.searchDone();
  }
  if (searching) {
    const p = Math.max(0, Math.min(1, 1 - c.timer / 1.25));
    if (bar) { bar.hidden = false; bar.firstElementChild.style.width = (p * 100).toFixed(1) + '%'; }
    const lp = document.getElementById('loot-prog');
    if (lp) { lp.hidden = false; lp.firstElementChild.style.width = (p * 100).toFixed(1) + '%'; }
  } else {
    if (bar && !bar.hidden) bar.hidden = true;
    const lp = document.getElementById('loot-prog');
    if (lp && !lp.hidden) lp.hidden = true;
  }
}

/* ---------------- 植被视野中心（视锥扇形生成） ---------------- */
const _vegCenter = new THREE.Vector3();
const _vegOff = new THREE.Vector3();
const _vegFwd = new THREE.Vector3();
let _vegYaw = 1e9, _vegInit = false;

/* ---------------- 纸质地图（左上角） ----------------
   静态层只画一次（地形色块 + 道路 + 建筑轮廓 + 水塘），
   每 8 帧叠一次玩家箭头，避免每帧重绘整张图。
------------------------------------------------------------------ */
const MAP_PX = 230;const MAP_EXT = 132;                 // 世界坐标 ±132 m 映射到画布
let mapStatic = null, mapCtx = null, mapTick = 0, mapShown = false;

function wx2m(v) { return (v / MAP_EXT) * (MAP_PX / 2) + MAP_PX / 2; }

function buildMapStatic() {
  const cv = document.createElement('canvas');
  cv.width = MAP_PX; cv.height = MAP_PX;
  const g = cv.getContext('2d');
  // 底色（羊皮纸）
  g.fillStyle = '#e7d6b4';
  g.fillRect(0, 0, MAP_PX, MAP_PX);
  // 地形：按高度抽样上色（越高的地方越亮的米色，低处偏暗）
  const step = 6;
  for (let y = 0; y < MAP_PX; y += step) {
    for (let x = 0; x < MAP_PX; x += step) {
      const wx = (x - MAP_PX / 2) / (MAP_PX / 2) * MAP_EXT;
      const wz = (y - MAP_PX / 2) / (MAP_PX / 2) * MAP_EXT;
      const h = terrainHeight(wx, wz);
      const t = Math.max(0, Math.min(1, (h + 3) / 22));
      const r = 214 - t * 34, gg = 194 - t * 22, b = 156 - t * 10;
      g.fillStyle = 'rgba(' + (r | 0) + ',' + (gg | 0) + ',' + (b | 0) + ',0.55)';
      g.fillRect(x, y, step + 1, step + 1);
    }
  }
  // 等高线（用高度带描边，做出"手绘地形图"的层次）
  g.lineWidth = 0.6;
  for (let band = -2; band < 20; band += 3) {
    g.strokeStyle = 'rgba(112,86,52,' + (band % 6 === 0 ? 0.30 : 0.16) + ')';
    g.beginPath();
    const N = 92;
    for (let i = 0; i <= N; i++) {
      // 沿着"等高线"扫：以圆为参数近似，够画出层次感
      let px = 0, py = 0, found = false;
      for (let a = 0; a < 64; a++) {
        const ang = (a / 64) * Math.PI * 2 + i * 0.01;
        const rad = 22 + band * 4.6;
        const wx = Math.cos(ang) * rad, wz = Math.sin(ang) * rad;
        if (Math.abs(terrainHeight(wx, wz) - band) < 1.4) { px = wx2m(wx); py = wx2m(wz); found = true; break; }
      }
      if (!found) continue;
      if (i === 0) g.moveTo(px, py); else g.lineTo(px, py);
    }
    g.stroke();
  }
  // 水塘：填充 + 岸线
  {
    g.beginPath();
    const N = 48;
    for (let i = 0; i <= N; i++) {
      const a = (i / N) * Math.PI * 2;
      const pR = POND.r + 2.2 * Math.sin(a * 2.7 + 1.1) + 1.4 * Math.sin(a * 5.3);
      const x = wx2m(POND.x + Math.cos(a) * pR * 0.96), y = wx2m(POND.z + Math.sin(a) * pR * 0.96);
      if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
    }
    g.closePath();
    g.fillStyle = 'rgba(110,146,158,.55)';
    g.fill();
    g.strokeStyle = 'rgba(60,92,104,.75)'; g.lineWidth = 1; g.stroke();
  }
  // 道路
  for (const r of ROADS) {
    g.beginPath();
    r.pts.forEach((p, i) => {
      const x = wx2m(p[0]), y = wx2m(p[1]);
      if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
    });
    g.setLineDash(r.kind === 'main' ? [] : [4, 3]);
    g.lineWidth = Math.max(1.2, r.w * 0.7);
    g.strokeStyle = 'rgba(122,96,62,.62)';
    g.stroke();
    g.setLineDash([]);
  }
  // 建筑轮廓（footprints）
  g.strokeStyle = 'rgba(74,52,30,.85)';
  g.fillStyle = 'rgba(120,92,58,.30)';
  g.lineWidth = 1.1;
  for (const fp of world.footprints) {
    const s = Math.max(2.4, fp.r * (MAP_PX / (MAP_EXT * 2)) * 1.1);
    const x = wx2m(fp.x), y = wx2m(fp.z);
    g.beginPath();
    g.rect(x - s, y - s, s * 2, s * 2);
    g.fill(); g.stroke();
  }
  // 地堡标记（三角坑）
  g.beginPath();
  const bx = wx2m(BUNKER.x), by = wx2m(BUNKER.z);
  g.moveTo(bx, by - 4); g.lineTo(bx + 4, by + 3); g.lineTo(bx - 4, by + 3); g.closePath();
  g.fillStyle = 'rgba(70,70,64,.8)'; g.fill();
  // 指北针
  g.save();
  g.translate(MAP_PX - 20, 18);
  g.fillStyle = 'rgba(70,50,28,.85)';
  g.beginPath(); g.moveTo(0, -9); g.lineTo(3.4, 3); g.lineTo(0, 0.6); g.lineTo(-3.4, 3); g.closePath(); g.fill();
  g.font = '7px serif'; g.fillStyle = 'rgba(70,50,28,.9)'; g.textAlign = 'center';
  g.fillText('N', 0, 11);
  g.restore();
  // 图框
  g.strokeStyle = 'rgba(96,72,44,.55)'; g.lineWidth = 2;
  g.strokeRect(3, 3, MAP_PX - 6, MAP_PX - 6);
  return cv;
}

function mapUnroll() {
  const box = document.getElementById('mapbox');
  if (!box || mapShown) return;
  if (!mapStatic) { mapStatic = buildMapStatic(); mapCtx = document.getElementById('mapcv')?.getContext('2d'); }
  if (!mapCtx) return;
  mapShown = true;
  box.classList.remove('hidden');
  box.classList.add('rolled');
  drawMap(true);
  // 让"卷起"先画一帧，再铺开
  setTimeout(() => box.classList.remove('rolled'), 60);
}

function drawMap() {
  const box = document.getElementById('mapbox');
  if (!mapCtx || !mapStatic || !box || box.classList.contains('rolled') || box.classList.contains('hidden')) return;
  const g = mapCtx;
  g.clearRect(0, 0, MAP_PX, MAP_PX);
  g.drawImage(mapStatic, 0, 0);
  // 已搜容器：红圈加斜杠。没搜过的坚决不画 —— 地图不能替玩家剧透
  const C = world.containers;
  if (C) {
    for (const c of C.list) {
      if (c.search !== 'SEARCHED') continue;
      const mx = wx2m(c.x), my = wx2m(c.z);
      // 先描一圈浅色底，羊皮纸背景上也看得清
      g.beginPath();
      g.arc(mx, my, 3.6, 0, Math.PI * 2);
      g.fillStyle = 'rgba(252,246,232,.85)';
      g.fill();
      g.beginPath();
      g.arc(mx, my, 2.9, 0, Math.PI * 2);
      g.strokeStyle = 'rgba(150,52,40,.9)';
      g.lineWidth = 1.1;
      g.stroke();
      g.beginPath();
      g.moveTo(mx - 2, my - 2); g.lineTo(mx + 2, my + 2);
      g.lineWidth = 1;
      g.stroke();
    }
  }
  // 玩家箭头 + 视野扇
  const px = wx2m(player.pos.x), py = wx2m(player.pos.z);
  g.save();
  g.translate(px, py);
  g.rotate(-player.yaw);
  g.beginPath();
  g.moveTo(0, 0);
  g.arc(0, 0, 21, -Math.PI / 2 - 0.40, -Math.PI / 2 + 0.40);
  g.closePath();
  g.fillStyle = 'rgba(168,54,40,.13)';
  g.fill();
  g.beginPath();
  g.moveTo(0, -6); g.lineTo(4.2, 5); g.lineTo(0, 2.4); g.lineTo(-4.2, 5); g.closePath();
  g.fillStyle = 'rgba(168,54,40,.95)';
  g.strokeStyle = 'rgba(255,240,220,.9)'; g.lineWidth = 0.9;
  g.fill(); g.stroke();
  g.restore();
}

/* ---------------- 纸质地图（左上角） END ---------------- */

function loop(now) {
  const dt = Math.min(0.1, (now - lastT) / 1000);
  lastT = now;

  if (state.paused) {
    // 暂停：低频重绘，省电且不推进时间
    state.pauseTick = (state.pauseTick || 0) + 1;
    if (state.pauseTick % 8 === 0) {
      renderer.info.reset();
      renderFrame(0);
    }
    requestAnimationFrame(loop);
    return;
  }

  state.time += dt;

  readKeys();
  if (input.usingTouch && input.runTouch) input.run = true;
  if (player) {
    player.update(dt, input, false);
    // 植被：只在"看得见的地方"生成 —— 以视线方向前移的圆作为生成中心，
    // 背后的那一片草不再造，转身超过阈值才重新定位（避免每帧重建）。
    const gc = _vegCenter;
    if (state.frustumCull) {
      const yaw = player.yaw;
      if (Math.abs(yaw - _vegYaw) > 0.5 || _vegInit === false) {
        _vegYaw = yaw; _vegInit = true;
        _vegOff.copy(player.pos).addScaledVector(_vegFwd.set(-Math.sin(yaw), 0, -Math.cos(yaw)), 10.5);
      } else {
        _vegOff.set(player.pos.x, player.pos.y, player.pos.z).addScaledVector(_vegFwd.set(-Math.sin(_vegYaw), 0, -Math.cos(_vegYaw)), 10.5);
      }
      gc.copy(_vegOff);
    } else {
      gc.copy(player.pos);
    }
    world.grass.update(dt, gc, sky.wind, 12);
    world.tallGrass.update(dt, gc, sky.wind, 12);
  }
  // 声音：环境层跟着天气与所在空间走（风 / 雨 / 进屋闷音 / 地堡底噪）
  if (sky && player) {
    const inRoom = !!world.roomAt(player.pos.x, player.pos.z, player.pos.y);
    const indoor = (inRoom || world.insideAnyFootprint(player.pos.x, player.pos.z, -1.0)) ? 1 : 0;
    state._indoorA = (state._indoorA || 0) + (indoor - (state._indoorA || 0)) * Math.min(1, dt * 3);
    state._underA = (state._underA || 0) + ((inRoom ? 1 : 0) - (state._underA || 0)) * Math.min(1, dt * 2);
    audio.setEnv({ wind: sky.wind, rain: sky.rainAmount, indoor: state._indoorA, under: state._underA });
  }
  audio.update(dt);
  // 容器：距离剔除 + 开关动画 + 搜索进度 + 交互目标
  if (world.containers) {
    world.containers.update(dt, player, camera);
    updateInteractUI();
  }
  // 地图玩家箭头（8 帧一次，省开销）
  if (mapShown && (mapTick++ & 7) === 0) drawMap();
  // 水下程度（相机低于水面且人确实在水域里）：用于后期水下色偏/浑浊
  // 注意：地堡基坑/地下走廊的标高也低于水面，但那里没有水，不能套水下滤镜
  const inWet = player ? inWaterZone(player.pos.x, player.pos.z) : false;
  const underTarget = (player && inWet && camera.position.y < WATER_LEVEL - 0.02) ? 1 : 0;
  state.under += (underTarget - state.under) * Math.min(1, dt * 6);

  const t0 = performance.now();
  renderer.info.reset();
  renderFrame(dt);
  state.frameMs = performance.now() - t0;
  window.__frameMs = state.frameMs;

  // 统计
  fpsAccum += dt; fpsFrames++;
  if (fpsAccum > 0.4) {
    state.fps = fpsFrames / fpsAccum;
    fpsAccum = 0; fpsFrames = 0;
    updateHud();
  }
  requestAnimationFrame(loop);
}

/* ---------------- 自动画质（按实测帧率降分辨率 / 关 AO） ---------------- */
let autoSamples = [], autoLastAdjust = 0, autoTick = 0;
function checkAutoQuality() {
  if (!state.running) return;
  requestAnimationFrame(checkAutoQuality);
  autoTick++;
  if (autoTick < 80) return;                    // 约 1.3s 采样一次
  autoTick = 0;
  if (state.fps > 0) autoSamples.push(state.fps);
  if (autoSamples.length < 3) return;            // 连续 3 次（约 4s）才判断
  const avg = autoSamples.reduce((a, b) => a + b, 0) / autoSamples.length;
  autoSamples = [];
  const now = performance.now();
  const base = TIERS[state.tier].pixelRatio;
  if (now - autoLastAdjust < 7000) return;
  // 玩家手动选过档位：只提示，不偷偷降分辨率（否则"点了超高还是中"）
  if (state.manualTier) {
    if (avg < 22) { autoLastAdjust = now; notePerf('当前档位偏重（' + Math.round(avg) + ' FPS），可在设置里下调画质'); }
    return;
  }
  if (avg < 26 && state.quality.pixelRatio > base * 0.62) {
    state.quality.pixelRatio = Math.max(base * 0.6, state.quality.pixelRatio - 0.12);
    if (avg < 19 && state.quality.ssao) state.quality.ssao = false;
    resize(); autoLastAdjust = now;
    notePerf('已自动降低渲染分辨率（' + Math.round(avg) + ' FPS）');
  } else if (avg > 54 && state.quality.pixelRatio < base - 0.01 && now - autoLastAdjust > 14000) {
    state.quality.pixelRatio = Math.min(base, state.quality.pixelRatio + 0.08);
    resize(); autoLastAdjust = now;
  }
}
function notePerf(text) {
  const el = $('perf-note');
  if (!el) return;
  el.textContent = text;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 5000);
}

/* ---------------- UI 绑定 ---------------- */
function bindUI() {
  document.querySelectorAll('[data-weather]').forEach((b) => {
    b.addEventListener('click', () => setWeather(b.dataset.weather));
  });
  document.querySelectorAll('[data-tier]').forEach((b) => {
    b.addEventListener('click', () => setQuality(b.dataset.tier));
  });
  $('btn-settings').addEventListener('click', toggleSettings);
  $('btn-close-settings').addEventListener('click', toggleSettings);
  const enterGame = (ev) => {
    if (ev && ev.cancelable) ev.preventDefault();
    if (state.ctxLost) { location.reload(); return; }
    // 音频必须在用户手势里创建/恢复（浏览器自动播放策略）
    audio.init();
    audio.resume();
    $('start').classList.remove('show');
    state.started = true;
    document.body.classList.add('playing');
    setPaused(false);
    const dh = $('drag-hint');
    if (dh) { dh.hidden = false; dh.classList.toggle('show', state.dragLook && !input.usingTouch); }
    updateHudVisibility();
    // 地图：进入后从"卷起"铺开
    mapUnroll();
    if (input.usingTouch) return;
    try {
      const p = canvas.requestPointerLock();
      if (p && typeof p.catch === 'function') p.catch(() => { state.dragLook = true; showDragHint(); });
    } catch (e) { state.dragLook = true; showDragHint(); }
  };
  $('start').addEventListener('click', enterGame);
  $('start').addEventListener('touchend', enterGame, { passive: false });
  document.querySelectorAll('[data-tier]').forEach((b) => b.classList.toggle('on', b.dataset.tier === state.tier));
  // 渲染方式：不再用「渲染距离」滑杆，改成视野扇形生成 + 视锥剔除
  const chkF = $('chk-frustum');
  if (chkF) {
    state.frustumCull = localStorage.getItem('nh_frustum') !== '0';
    chkF.checked = state.frustumCull;
    chkF.addEventListener('change', () => {
      state.frustumCull = chkF.checked;
      try { localStorage.setItem('nh_frustum', chkF.checked ? '1' : '0'); } catch (e) {}
    });
  }
  applyDrawDistance(100);
  /* ---------------- 声音设置 ---------------- */
  {
    const vol = $('vol');
    const volVal = $('vol-val');
    const savedVol = store.get('nr.vol');
    const v0 = savedVol !== null && savedVol !== '' ? Number(savedVol) : 75;
    if (vol) {
      vol.value = String(Number.isFinite(v0) ? Math.max(0, Math.min(100, v0)) : 75);
      if (volVal) volVal.textContent = vol.value + '%';
      audio.setMaster(Number(vol.value) / 100);
      const applyVol = () => {
        if (volVal) volVal.textContent = vol.value + '%';
        audio.setMaster(Number(vol.value) / 100);
        store.set('nr.vol', vol.value);
      };
      vol.addEventListener('input', applyVol);
      vol.addEventListener('change', () => { audio.uiClick(); applyVol(); });
    }
    const chkA = $('chk-audio');
    if (chkA) {
      const on = store.get('nr.audio') !== '0';
      chkA.checked = on;
      audio.enabled = on;
      chkA.addEventListener('change', () => {
        audio.setEnabled(chkA.checked);
        store.set('nr.audio', chkA.checked ? '1' : '0');
        if (!chkA.checked) return;
        audio.uiConfirm();
      });
    }
    // 界面点击音（开关面板 / 换画质）
    ['btn-settings', 'btn-close-settings'].forEach((id) => {
      const b = $(id);
      if (b) b.addEventListener('click', () => audio.uiClick());
    });
    document.querySelectorAll('[data-tier]').forEach((b) => b.addEventListener('click', () => audio.uiClick()));
  }
  // 浏览器会在切后台/系统省电时挂起 AudioContext，回来时补一次 resume
  document.addEventListener('pointerdown', () => audio.resume(), { passive: true });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) audio.resume(); });
  // 天气：设置面板里不再有任何天气项，永远是「随机自动变化」，间隔 90–420 秒
  state.autoWeather = true;
  state.weatherMax = 420;
  setWeather('clear');
  updateHudVisibility();
}

/* ---------------- 上下文丢失 / 恢复 ---------------- */
canvas.addEventListener('webglcontextlost', (e) => {
  e.preventDefault();
  state.ctxLost = true;
  state.settingsOpen = false;
  const se = $('settings'); if (se) se.classList.remove('show');
  try { setPaused(true); } catch (err) {}
  const t = $('start-title');
  const hint = $('start-hint');
  if (t) t.textContent = '显卡上下文丢失';
  if (hint) { hint.hidden = false; hint.textContent = '设备切换显卡或显存不足时会发生，点击重新载入'; }
  const el = $('start');
  if (el) el.classList.add('show');
});
canvas.addEventListener('webglcontextrestored', () => { location.reload(); });

/* ---------------- 加载计时 / 慢机兜底 ---------------- */
let loadClock = null;
const qp0 = new URLSearchParams(location.search);
const forcedLow = qp0.get('tier') === 'low';
function startLoadClock() {
  const t0 = performance.now();
  const el = $('load-time');
  const hint = $('load-hint');
  const low = $('btn-low');
  if (low && !forcedLow) {
    low.addEventListener('click', (e) => {
      e.stopPropagation();
      store.set('nr.tier', 'low');
      location.replace(location.pathname + '?tier=low');
    });
  } else if (low) {
    low.remove();
  }
  loadClock = setInterval(() => {
    if (!el) return;
    const s = (performance.now() - t0) / 1000;
    el.textContent = s.toFixed(1) + 's';
    if (s > 8 && hint) hint.textContent = '正在编译光线追踪着色器';
    if (s > 14 && low && low.hidden) { low.hidden = false; hint.textContent = '设备较慢，可切换低画质'; }
  }, 100);
}
function stopLoadClock() {
  if (loadClock) { clearInterval(loadClock); loadClock = null; }
}

/* ---------------- 启动 ---------------- */
window.addEventListener('DOMContentLoaded', () => {
  const gl = canvas.getContext('webgl2');
  if (!gl) {
    $('load-text').textContent = '当前浏览器不支持 WebGL2，请使用最新版 Chrome / Edge / Safari。';
    return;
  }
  bindUI();
  setupTouch();
  startLoadClock();
  init().catch((err) => {
    console.error(err);
    $('load-text').textContent = '初始化失败：' + err.message;
    $('load-text').style.color = '#e08a7a';
  });
});

window.addEventListener('error', (e) => {
  const el = $('load-text');
  if (el && !state.running) el.textContent = '运行错误：' + e.message;
});






