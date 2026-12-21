import * as THREE from '../vendor/three.module.min.js';
import { terrainHeight, WATER_LEVEL, inWaterZone } from './terrain.js';

/* =====================================================================
   第一人称角色控制：行走 / 奔跑 / 蹲 / 趴 / 跳跃 / 翻越
   - 胶囊体 + OBB 碰撞
   - 姿态状态机（站立 ↔ 蹲下 ↔ 趴下）
   - 头顶空间检测、体力消耗、翻越探测
   ===================================================================== */

export const STANCE = { STAND: 'stand', CROUCH: 'crouch', PRONE: 'prone' };

const P = {
  walkSpeed: 3.15,
  runSpeed: 6.1,
  crouchSpeed: 1.55,
  proneSpeed: 0.85,
  accel: 14,
  friction: 11,
  jumpVel: 5.55,          // 起跳高度 ≈ 1.0 m，能跳上中等大小的石头
  gravity: 15.5,
  stepHeight: 0.62,
  radius: 0.34,
  eye: { stand: 1.68, crouch: 1.03, prone: 0.42 },
  height: { stand: 1.80, crouch: 1.15, prone: 0.55 },
  staminaMax: 100,
  jumpCost: 5,
  runCost: 9.5,
  runMin: 14,
  wadeMaxDepth: 1.05,      // 可涉水最大深度（再深就是墙，不游泳）
  staminaRegen: 11,
};

export class Player {
  constructor(camera, world, opts = {}) {
    this.camera = camera;
    this.world = world;
    this.pos = new THREE.Vector3(this.world.spawn.x, 0, this.world.spawn.z);
    this.pos.y = terrainHeight(this.pos.x, this.pos.z) + 0.2;
    this.vel = new THREE.Vector3();
    this.vy = 0;
    this.yaw = this.world.spawnYaw;
    this.pitch = -0.05;
    this.stance = STANCE.STAND;
    this.stanceBlend = 1;          // 0=站立 1=蹲
    this.eyeH = P.eye.stand;
    this.curHeight = P.height.stand;
    this.grounded = true;
    this.stamina = P.staminaMax;
    this.regenDelay = 0;
    this.bobT = 0;
    this.bobAmt = 0;
    this.landDip = 0;
    this.speedSmoothed = 0;
    this.vault = null;
    this.lastJumpAt = -99;
    this.time = 0;
    this.footstep = 0;
    this.onFootstep = opts.onFootstep || null;
    this.lastGroundY = this.pos.y;
    this.inWater = false;
    this.swimming = false;
    this.waterDepth = 0;
    this.wade = 0;
    this.running = false;
    this.stepLag = 0;      // 台阶/石头的镜头抬升缓冲（避免瞬移感）
    this.lean = 0;         // 探头幅度 -1 左 / +1 右
  }

  get height() { return this.curHeight; }
  get isMoving() { return Math.hypot(this.vel.x, this.vel.z) > 0.35; }

  setStance(s) {
    if (this.stance === s) return;
    if (this.swimming) return;                          // 水里保持站立漂浮
    if (!this.grounded) return;                         // 空中不允许切换姿态
    if (s === STANCE.STAND && !this.hasHeadroom(0.35)) return;
    if (s === STANCE.CROUCH && this.stance === STANCE.PRONE) {
      if (!this.hasHeadroom(0.15)) return;
    }
    this.stance = s;
  }

  toggleCrouch() {
    if (this.stance === STANCE.CROUCH) this.setStance(STANCE.STAND);
    else if (this.stance === STANCE.PRONE) this.setStance(STANCE.CROUCH);
    else this.setStance(STANCE.CROUCH);
  }
  toggleProne() {
    if (this.stance === STANCE.PRONE) this.setStance(STANCE.STAND);
    else this.setStance(STANCE.PRONE);
  }

  /** 头顶是否有足够空间 */
  hasHeadroom(margin = 0.0) {
    const target = this.stance === STANCE.STAND ? P.height.stand : P.height.crouch;
    const top = this.pos.y + target + margin;
    for (const c of this.world.colliders) {
      if (c.maxY < this.pos.y + 0.3) continue;
      if (c.minY > top) continue;
      const dx = this.pos.x - c.cx, dz = this.pos.z - c.cz;
      const cs = Math.cos(c.yaw), sn = Math.sin(c.yaw);
      const lx = dx * cs - dz * sn, lz = dx * sn + dz * cs;
      if (Math.abs(lx) < c.hx + P.radius * 0.8 && Math.abs(lz) < c.hz + P.radius * 0.8) return false;
    }
    return true;
  }

  /** 前方可翻越障碍探测 */
  probeVault() {
    const dirX = -Math.sin(this.yaw), dirZ = -Math.cos(this.yaw);
    const feet = this.pos.y;
    for (const c of this.world.colliders) {
      const dxP = this.pos.x + dirX * 0.72 - c.cx;
      const dzP = this.pos.z + dirZ * 0.72 - c.cz;
      const cs = Math.cos(c.yaw), sn = Math.sin(c.yaw);
      const lx = dxP * cs - dzP * sn, lz = dxP * sn + dzP * cs;
      const inside = Math.abs(lx) < c.hx + 0.28 && Math.abs(lz) < c.hz + 0.28;
      if (!inside) continue;
      const h = c.maxY - feet;
      if (h < 0.42 || h > 1.25) continue;
      if (c.hx > 2.6 || c.hz > 2.6) continue;
      // 落点
      const lxw = this.pos.x + dirX * 1.55, lzw = this.pos.z + dirZ * 1.55;
      const gh = this.world.groundHeight(lxw, lzw, c.maxY + 0.6);
      if (gh > c.maxY + 0.55) continue;
      if (gh < feet - 1.6) continue;
      // 落点上方空间
      let blocked = false;
      for (const c2 of this.world.colliders) {
        if (c2 === c) continue;
        if (c2.minY > c.maxY + 1.7) continue;
        if (c2.maxY < c.maxY + 0.2) continue;
        const dx2 = lxw - c2.cx, dz2 = lzw - c2.cz;
        const cs2 = Math.cos(c2.yaw), sn2 = Math.sin(c2.yaw);
        const l2x = dx2 * cs2 - dz2 * sn2, l2z = dx2 * sn2 + dz2 * cs2;
        if (Math.abs(l2x) < c2.hx + P.radius && Math.abs(l2z) < c2.hz + P.radius) { blocked = true; break; }
      }
      if (blocked) continue;
      return {
        top: c.maxY, landY: Math.max(gh, c.maxY),
        startX: this.pos.x, startZ: this.pos.z,
        endX: lxw, endZ: lzw,
        startY: feet,
      };
    }
    return null;
  }

  tryJump() {
    if (!this.grounded || this.vault || this.swimming) return false;
    if (this.inWater) return false;                 // 水里只能走，不能跳/翻越
    if (this.time - this.lastJumpAt < 0.32) return false;
    if (this.stamina < P.jumpCost) return false;

    const v = this.probeVault();
    if (v) {
      this.vault = { ...v, t: 0, dur: 0.62 };
      this.stamina -= P.jumpCost * 0.6;
      this.regenDelay = 0.8;
      this.lastJumpAt = this.time;
      return true;
    }
    if (this.stance === STANCE.PRONE) this.setStance(STANCE.CROUCH);
    this.vy = P.jumpVel;
    this.grounded = false;
    this.stamina -= P.jumpCost;
    this.regenDelay = 0.9;
    this.lastJumpAt = this.time;
    return true;
  }

  /** OBB 碰撞解算（XZ） */
  resolveCollisions() {
    const feet = this.pos.y;
    const h = this.curHeight;
    for (let iter = 0; iter < 3; iter++) {
      let moved = false;
      for (const c of this.world.colliders) {
        if (c.step && c.maxY <= feet + P.stepHeight) continue;   // 低矮台阶/木头台阶可以直接踩上去（楼梯不再卡脚）
        if (c.step && feet > c.maxY - 0.34) continue;  // 跳起后脚已过石头顶面：可以落上去，不当作墙
        if (c.minY >= feet + h) continue;             // 在头顶之上
        const dx = this.pos.x - c.cx, dz = this.pos.z - c.cz;
        const cs = Math.cos(c.yaw), sn = Math.sin(c.yaw);
        const lx = dx * cs - dz * sn, lz = dx * sn + dz * cs;
        const qx = Math.max(-c.hx, Math.min(c.hx, lx));
        const qz = Math.max(-c.hz, Math.min(c.hz, lz));
        let ex = lx - qx, ez = lz - qz;
        let dist = Math.hypot(ex, ez);
        if (dist > P.radius) continue;
        let nx, nz, push;
        if (dist > 1e-4) {
          nx = ex / dist; nz = ez / dist; push = P.radius - dist;
        } else {
          const px = c.hx - Math.abs(lx), pz2 = c.hz - Math.abs(lz);
          if (px < pz2) { nx = (lx >= 0 ? 1 : -1); nz = 0; push = px + P.radius; }
          else { nx = 0; nz = (lz >= 0 ? 1 : -1); push = pz2 + P.radius; }
        }
        const wx = nx * cs + nz * sn;
        const wz = -nx * sn + nz * cs;
        this.pos.x += wx * (push + 0.002);
        this.pos.z += wz * (push + 0.002);
        // 抵消速度分量
        const vn = this.vel.x * wx + this.vel.z * wz;
        if (vn < 0) { this.vel.x -= vn * wx; this.vel.z -= vn * wz; }
        moved = true;
      }
      if (!moved) break;
    }
  }

  update(dt, input, collisionOnly = false) {
    this.time += dt;
    dt = Math.min(dt, 0.05);

    // ---- 视角 ----
    if (input.look) {
      const sens = 0.0022;
      this.yaw -= input.look.dx * sens;
      this.pitch -= input.look.dy * sens;
      this.pitch = Math.max(-1.45, Math.min(1.45, this.pitch));
      input.look.dx = 0; input.look.dy = 0;
    }

    // ---- 姿态插值 ----
    const eyeTarget = P.eye[this.stance];
    const hTarget = P.height[this.stance];
    const rate = this.stance === STANCE.PRONE ? 6.0 : 8.5;
    this.eyeH += (eyeTarget - this.eyeH) * Math.min(1, dt * rate);
    this.curHeight += (hTarget - this.curHeight) * Math.min(1, dt * rate);

    // ---- 输入方向 ----
    let ix = input.right || 0;
    let iz = input.forward || 0;
    const mag = Math.hypot(ix, iz);
    if (mag > 1) { ix /= mag; iz /= mag; }
    const wantsRun = (!!input.run || !!input.runTouch) && this.stance === STANCE.STAND && mag > 0.1;
    const canRun = this.stamina > (this.running ? 2 : P.runMin);
    // 水里只能走：涉水时禁跑（这是硬规则，不受输入影响）
    let running = wantsRun && canRun && !this.inWater;
    this.running = running;
    let maxSpeed = this.stance === STANCE.PRONE ? P.proneSpeed
      : this.stance === STANCE.CROUCH ? P.crouchSpeed
        : (running ? P.runSpeed : P.walkSpeed);
    if (this.inWater) {
      // 涉水减速：越深越慢，最慢约 0.45×
      const k = 1 - Math.min(0.55, this.wade * 0.55);
      maxSpeed = Math.min(maxSpeed, P.walkSpeed) * k;
      running = false; this.running = false;
    }
    if (this.vault) maxSpeed = 0;
    // 探头（Q/E）时重心偏出身体：移动速度压到 45%，也不许跑
    if (Math.abs(input.lean || 0) > 0.05) {
      maxSpeed = Math.min(maxSpeed, P.walkSpeed * 0.45);
      running = false; this.running = false;
    }

    const fx = -Math.sin(this.yaw), fz = -Math.cos(this.yaw);
    const rx = Math.cos(this.yaw), rz = -Math.sin(this.yaw);
    const wishX = (fx * iz + rx * ix);
    const wishZ = (fz * iz + rz * ix);
    const wishMag = Math.hypot(wishX, wishZ);

    if (wishMag > 0.001) {
      const ax = (wishX / wishMag) * maxSpeed;
      const az = (wishZ / wishMag) * maxSpeed;
      this.vel.x += (ax - this.vel.x) * Math.min(1, dt * P.accel);
      this.vel.z += (az - this.vel.z) * Math.min(1, dt * P.accel);
    } else {
      const f = Math.min(1, dt * P.friction);
      this.vel.x -= this.vel.x * f;
      this.vel.z -= this.vel.z * f;
      if (Math.abs(this.vel.x) < 0.01) this.vel.x = 0;
      if (Math.abs(this.vel.z) < 0.01) this.vel.z = 0;
    }

    // ---- 跳跃 / 重力 ----
    if (input.jump) {
      input.jump = false;
      this.tryJump();
    }

    if (this.vault) {
      const v = this.vault;
      v.t += dt;
      const t = Math.min(1, v.t / v.dur);
      const ease = t * t * (3 - 2 * t);
      // 先抬升越过障碍，再落到对侧
      const arc = Math.sin(Math.min(1, t * 1.15) * Math.PI * 0.5);
      this.pos.x = v.startX + (v.endX - v.startX) * ease;
      this.pos.z = v.startZ + (v.endZ - v.startZ) * ease;
      const targetY = v.top + 0.02 - (v.top + 0.02 - v.landY) * Math.max(0, (t - 0.55) / 0.45);
      this.pos.y = Math.max(v.startY, targetY) + Math.sin(t * Math.PI) * 0.12;
      this.vy = 0;
      if (t >= 1) {
        this.pos.y = v.landY;
        this.vault = null;
        this.grounded = true;
        this.landDip = -0.09;
      }
      this.vel.set(0, 0, 0);
    } else {
      // 水平移动 + 碰撞
      const prevX = this.pos.x, prevZ = this.pos.z;
      const prevY = this.pos.y;
      this.pos.x += this.vel.x * dt;
      this.pos.z += this.vel.z * dt;
      this.resolveCollisions();
      this._prevX = prevX; this._prevZ = prevZ;

      this.vy -= P.gravity * dt;
      this.pos.y += this.vy * dt;

      const gh = this.world.groundHeight(this.pos.x, this.pos.z, this.pos.y);
      if (this.pos.y <= gh + 0.02) {
        if (!this.grounded && this.vy < -3.5) {
          this.landDip = Math.max(-0.16, this.vy * 0.012);
        }
        this.pos.y = gh;
        this.vy = 0;
        this.grounded = true;
      } else if (this.pos.y > gh + 0.08) {
        this.grounded = false;
      }
      // 地下空间：头顶不许穿出天花板
      const room = this.world.roomAt(this.pos.x, this.pos.z, this.pos.y);
      if (room && this.pos.y + this.curHeight > room.ceil) {
        this.pos.y = room.ceil - this.curHeight;
        if (this.vy > 0) this.vy = 0;
      }
      // 踩上石头/台阶时让镜头平滑抬升（原来是一帧直接跳上去，像瞬移）
      const rise = this.grounded ? this.pos.y - prevY : 0;
      if (rise > 0.03 && rise < 1.2) this.stepLag = Math.min(0.6, this.stepLag + rise);
      // 防止掉出世界
      this.pos.x = Math.max(-126, Math.min(126, this.pos.x));
      this.pos.z = Math.max(-126, Math.min(126, this.pos.z));
    }
    this.stepLag *= Math.max(0, 1 - dt * 12);

    // ---- 水：浅水涉水，深水自动浮起（不再有"深水空气墙"） ----
    // 地下空间（地堡）低于水面也不能算涉水
    const inRoom = !!this.world.roomAt(this.pos.x, this.pos.z, this.pos.y);
    const groundY = inRoom ? this.pos.y : terrainHeight(this.pos.x, this.pos.z);
    const wet = !inRoom && inWaterZone(this.pos.x, this.pos.z);
    const depth = wet ? WATER_LEVEL - groundY : -1;
    this.waterDepth = depth;
    if (wet && depth > 1.05 && !inRoom) {
      // 深水：身体浮在水下，视线保持在水面之上（不会掉进"水下空腔"里）
      this.swimming = true;
      const swimY = WATER_LEVEL - 1.28;
      this.pos.y += (swimY - this.pos.y) * Math.min(1, dt * 8);
      if (this.pos.y < swimY - 0.02) this.pos.y = swimY;
      this.vy = 0;
      this.grounded = true;
    } else {
      this.swimming = false;
    }
    const depth2 = (this.world.roomAt(this.pos.x, this.pos.z, this.pos.y) || !inWaterZone(this.pos.x, this.pos.z)) ? -1 : WATER_LEVEL - terrainHeight(this.pos.x, this.pos.z);
    this.waterDepth = depth2;
    this.inWater = depth2 > 0.12 && this.pos.y < WATER_LEVEL + 0.02;
    this.wade = this.inWater ? Math.min(1, depth2 / 0.9) : 0;

    // ---- 体力 ----
    if (running) {
      this.stamina = Math.max(0, this.stamina - P.runCost * dt);
      this.regenDelay = Math.max(this.regenDelay, 0.55);
    }
    this.regenDelay -= dt;
    if (this.regenDelay <= 0 && this.stamina < P.staminaMax) {
      this.stamina = Math.min(P.staminaMax, this.stamina + P.staminaRegen * dt);
    }

    // ---- 镜头运动 ----
    const speed = Math.hypot(this.vel.x, this.vel.z);
    this.speedSmoothed += (speed - this.speedSmoothed) * Math.min(1, dt * 8);
    const moving = speed > 0.4 && this.grounded;
    const bobSpeed = this.stance === STANCE.PRONE ? 5.5 : (running ? 12.5 : 9.2);
    if (moving) this.bobT += dt * bobSpeed * (0.7 + speed / P.runSpeed * 0.6);
    this.bobAmt += ((moving ? Math.min(1, speed / P.walkSpeed) : 0) - this.bobAmt) * Math.min(1, dt * 6);
    const bobGain = this.stance === STANCE.PRONE ? 0.008 : (running ? 0.055 : 0.032);
    const bobY = Math.sin(this.bobT * 2.0) * bobGain * this.bobAmt;
    const bobX = Math.cos(this.bobT) * bobGain * 0.7 * this.bobAmt;
    this.landDip *= Math.max(0, 1 - dt * 7);
    const roll = bobX * 0.35 + (this.stance === STANCE.PRONE ? 0 : 0);

    // ---- 探头（Q 左 / E 右）----
    const wantLean = this.stance === STANCE.PRONE ? 0 : (input.lean || 0);
    this.lean += (wantLean - this.lean) * Math.min(1, dt * 11);
    // 靠墙时探头幅度自动收小，脑袋不会穿进墙里
    let leanRoom = 1;
    if (Math.abs(this.lean) > 0.01) {
      const sgn = Math.sign(this.lean);
      const rx0 = Math.cos(this.yaw), rz0 = -Math.sin(this.yaw);
      const tx = this.pos.x + rx0 * sgn * 0.36, tz = this.pos.z + rz0 * sgn * 0.36;
      const cy = this.pos.y + this.eyeH;
      for (const c of this.world.colliders) {
        if (cy < c.minY || cy > c.maxY) continue;
        const dx = tx - c.cx, dz = tz - c.cz;
        const cs = Math.cos(c.yaw), sn = Math.sin(c.yaw);
        const lx = dx * cs - dz * sn, lz = dx * sn + dz * cs;
        if (Math.abs(lx) < c.hx + 0.22 && Math.abs(lz) < c.hz + 0.22) { leanRoom = 0; break; }
      }
    }
    const leanAmt = this.lean * leanRoom;

    // 脚步声
    if (moving) {
      this.footstep += dt * speed * 0.72;
      if (this.footstep > 1) {
        this.footstep = 0;
        if (this.onFootstep) this.onFootstep(this.stance, running);
      }
    }

    // ---- 应用相机 ----
    const camY = this.pos.y + this.eyeH + bobY + this.landDip - this.stepLag;
    const rcx = Math.cos(this.yaw), rcz = -Math.sin(this.yaw);
    this.camera.position.set(
      this.pos.x + bobX * 0.30 + rcx * leanAmt * 0.34,
      camY + Math.abs(leanAmt) * 0.02,
      this.pos.z + rcz * leanAmt * 0.34,
    );
    this.camera.rotation.set(this.pitch, this.yaw, roll - leanAmt * 0.12, 'YXZ');
  }
}

export const PLAYER_CONST = P;

