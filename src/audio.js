/* =====================================================================
   NORDIC RUINS · 程序化音频引擎
   ---------------------------------------------------------------------
   整个游戏没有一个音频文件：风声、雨声、脚步、容器开合、搜刮摩擦、
   地堡低频嗡鸣、鸟鸣与滴水，全部由 WebAudio 实时合成。
   好处是加载体积为 0，且声音能跟着天气 / 地表 / 空间实时变化。

   设计要点：
   - 环境总线（amb）走一个 lowpass "闷音闸"，进屋 / 进地堡自动变闷；
   - 所有一次性音效（脚步、开箱）都建在 sfx 总线上，播完自动断开；
   - 任何一步出错都不会影响渲染主循环（全部 try/catch 包住）。
   ===================================================================== */

const AC = typeof window !== 'undefined' ? (window.AudioContext || window.webkitAudioContext) : null;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

/* 地表 → 脚步音色预设 */
const SURFACE = {
  grass: { dur: 0.115, type: 'bandpass', f: 1500, q: 0.85, gain: 0.070 },
  mud: { dur: 0.155, type: 'lowpass', f: 680, q: 0.80, gain: 0.095 },
  rock: { dur: 0.080, type: 'highpass', f: 1050, q: 0.85, gain: 0.070 },
  snow: { dur: 0.165, type: 'lowpass', f: 2700, q: 0.70, gain: 0.080 },
  wood: { dur: 0.115, type: 'bandpass', f: 430, q: 3.2, gain: 0.105, thump: 108 },
  concrete: { dur: 0.085, type: 'bandpass', f: 960, q: 1.4, gain: 0.082 },
  water: { dur: 0.245, type: 'bandpass', f: 900, q: 0.65, gain: 0.125, sweep: 300 },
};

export class AudioSystem {
  constructor() {
    this.ctx = null;
    this.ready = false;
    this.dead = false;
    this.masterVol = 0.75;
    this.enabled = true;
    this.paused = false;
    this.env = { wind: 0.5, rain: 0, indoor: 0, under: 0 };
    this._t = 0;
    this._ambAcc = 0;
    this._gust = 0;
    this._nextBird = 4;
    this._nextDrip = 2;
    this._nextClink = 0;
    this._searchOn = false;
  }

  /* ---------------- 生命周期 ---------------- */

  /** 必须在用户手势里调用（浏览器自动播放策略） */
  init() {
    if (this.ctx || this.dead || !AC) return this.ready;
    try {
      const ctx = new AC({ latencyHint: 'interactive' });
      this.ctx = ctx;

      /* 只做"防爆表"的限幅，不做整体压缩。
         以前 threshold=-15 / ratio=5：脚步、开箱这种 0.1 量级的瞬时峰值一过阈值，
         压缩器会把整条总线的增益一起拉下来，风声雨声就"断一下"。
         现在阈值压到 -5，日常音量根本碰不到，只有真爆表时才压。 */
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -5;
      comp.knee.value = 4;
      comp.ratio.value = 4;
      comp.attack.value = 0.012;
      comp.release.value = 0.35;
      comp.connect(ctx.destination);

      this.out = ctx.createGain();
      this.out.gain.value = this.enabled ? this.masterVol : 0;
      this.out.connect(comp);

      this.sfx = ctx.createGain();
      this.sfx.gain.value = 1;
      this.sfx.connect(this.out);

      // 环境总线：室内的"闷音闸"
      this.ambMuff = ctx.createBiquadFilter();
      this.ambMuff.type = 'lowpass';
      this.ambMuff.frequency.value = 16000;
      this.ambMuff.Q.value = 0.4;
      this.ambMuff.connect(this.out);

      this.amb = ctx.createGain();
      this.amb.gain.value = 1;
      this.amb.connect(this.ambMuff);

      this.noise = this._makeNoise();
      this._buildAmbient();
      this.ready = true;
    } catch (e) {
      this.dead = true;
      this.ready = false;
    }
    return this.ready;
  }

  resume() {
    if (!this.ctx) return;
    try { if (this.ctx.state === 'suspended') this.ctx.resume(); } catch (e) {}
  }

  setPaused(p) {
    this.paused = !!p;
    if (!this.ready) return;
    const now = this.ctx.currentTime;
    const target = (this.paused || !this.enabled) ? 0 : this.masterVol;
    this.out.gain.setTargetAtTime(target, now, 0.08);
  }

  setEnabled(on) {
    this.enabled = !!on;
    if (!this.ready) return;
    const now = this.ctx.currentTime;
    this.out.gain.setTargetAtTime((this.enabled && !this.paused) ? this.masterVol : 0, now, 0.08);
  }

  setMaster(v) {
    this.masterVol = clamp(v, 0, 1);
    if (!this.ready) return;
    const now = this.ctx.currentTime;
    if (this.enabled && !this.paused) this.out.gain.setTargetAtTime(this.masterVol, now, 0.06);
  }

  /* ---------------- 噪声素材 ---------------- */

  _makeNoise(seconds = 3.4) {
    const ctx = this.ctx;
    const sr = ctx.sampleRate;
    const n = Math.floor(sr * seconds);
    const fade = Math.floor(sr * 0.35);          // 首尾交叉淡化的长度
    const raw = new Float32Array(n + fade);
    // 轻粉噪：三个一阶低通叠加，比白噪更"自然"
    let b0 = 0, b1 = 0, b2 = 0;
    for (let i = 0; i < n + fade; i++) {
      const w = Math.random() * 2 - 1;
      b0 = 0.99765 * b0 + w * 0.0990460;
      b1 = 0.96300 * b1 + w * 0.2965164;
      b2 = 0.57000 * b2 + w * 1.0526913;
      raw[i] = (b0 + b1 + b2 + w * 0.1848) * 0.22;
    }
    /* 无缝循环：把尾巴 0.35s 和开头 0.35s 等功率交叉淡化。
       以前直接 loop 一段原始噪声，接缝处波形不连续，每 2.6s 就有一次"咔/断"，
       风、雨、通风、搜刮摩擦四条常驻声全都挂在同一个 buffer 上。 */
    const buf = ctx.createBuffer(1, n, sr);
    const d = buf.getChannelData(0);
    for (let i = 0; i < n; i++) d[i] = raw[i];
    for (let i = 0; i < fade; i++) {
      const t = i / fade;
      const a = Math.cos(t * Math.PI * 0.5);     // 等功率淡化
      const b = Math.sin(t * Math.PI * 0.5);
      d[n - fade + i] = raw[n - fade + i] * a + raw[i] * b;
    }
    return buf;
  }

  _noiseSrc(rate = 1) {
    const s = this.ctx.createBufferSource();
    s.buffer = this.noise;
    s.loop = true;
    s.playbackRate.value = rate;
    return s;
  }

  /* ---------------- 常驻环境层 ---------------- */

  _buildAmbient() {
    const ctx = this.ctx;

    // 风：低频主体 + 高频嘶声
    this.windGain = ctx.createGain();
    this.windGain.gain.value = 0;
    this.windBP = ctx.createBiquadFilter();
    this.windBP.type = 'bandpass';
    this.windBP.frequency.value = 520;
    this.windBP.Q.value = 0.6;
    const wLP = ctx.createBiquadFilter();
    wLP.type = 'lowpass';
    wLP.frequency.value = 1900;
    const wind = this._noiseSrc(1);
    wind.connect(this.windBP);
    this.windBP.connect(wLP);
    wLP.connect(this.windGain);
    this.windGain.connect(this.amb);
    wind.start();

    this.hissGain = ctx.createGain();
    this.hissGain.gain.value = 0;
    const hBP = ctx.createBiquadFilter();
    hBP.type = 'bandpass';
    hBP.frequency.value = 2400;
    hBP.Q.value = 0.9;
    const hiss = this._noiseSrc(1.4);
    hiss.connect(hBP);
    hBP.connect(this.hissGain);
    this.hissGain.connect(this.amb);
    hiss.start();

    // 雨：高通噪声 + 一层更细的沙沙
    this.rainGain = ctx.createGain();
    this.rainGain.gain.value = 0;
    const rHP = ctx.createBiquadFilter();
    rHP.type = 'highpass';
    rHP.frequency.value = 1050;
    const rLP = ctx.createBiquadFilter();
    rLP.type = 'lowpass';
    rLP.frequency.value = 7200;
    const rain = this._noiseSrc(1.7);
    rain.connect(rHP);
    rHP.connect(rLP);
    rLP.connect(this.rainGain);
    this.rainGain.connect(this.amb);
    rain.start();

    // 地堡：低频嗡鸣 + 通风气流
    this.droneGain = ctx.createGain();
    this.droneGain.gain.value = 0;
    this.droneGain.connect(this.amb);
    const mk = (type, f, g, det) => {
      const o = ctx.createOscillator();
      o.type = type;
      o.frequency.value = f;
      if (det) o.detune.value = det;
      const gg = ctx.createGain();
      gg.gain.value = g;
      o.connect(gg);
      gg.connect(this.droneGain);
      o.start();
      return o;
    };
    mk('sine', 42, 0.55, 0);
    mk('sine', 63.5, 0.34, 4);
    mk('triangle', 127, 0.10, -6);

    this.airGain = ctx.createGain();
    this.airGain.gain.value = 0;
    const aLP = ctx.createBiquadFilter();
    aLP.type = 'lowpass';
    aLP.frequency.value = 340;
    const air = this._noiseSrc(0.8);
    air.connect(aLP);
    aLP.connect(this.airGain);
    this.airGain.connect(this.amb);
    air.start();

    // 搜刮摩擦声（常驻，用增益开关）
    this.rustleGain = ctx.createGain();
    this.rustleGain.gain.value = 0;
    this.rustleBP = ctx.createBiquadFilter();
    this.rustleBP.type = 'bandpass';
    this.rustleBP.frequency.value = 1500;
    this.rustleBP.Q.value = 1.1;
    const rs = this._noiseSrc(0.9);
    rs.connect(this.rustleBP);
    this.rustleBP.connect(this.rustleGain);
    this.rustleGain.connect(this.sfx);
    rs.start();
  }

  /** 每帧调用；env 由 main.js 按玩家位置/天气填入 */
  setEnv(e) {
    if (e.wind !== undefined) this.env.wind = e.wind;
    if (e.rain !== undefined) this.env.rain = e.rain;
    if (e.indoor !== undefined) this.env.indoor = e.indoor;
    if (e.under !== undefined) this.env.under = e.under;
  }

  update(dt) {
    if (!this.ready) return;
    this._t += dt;
    this._ambAcc += dt;

    /* 上下文看门狗：切后台 / 系统省电 会把 AudioContext 挂成 suspended，
       表现就是"声音断一下然后过一会儿才回来"。这里每秒最多拉一次。 */
    this._wdAcc = (this._wdAcc || 0) + dt;
    if (this._wdAcc > 1.0) {
      this._wdAcc = 0;
      try {
        if (this.ctx.state !== 'running' && this.enabled && !this.paused) this.ctx.resume();
      } catch (e) {}
    }

    // 环境层 12Hz 更新足够（参数都是 setTargetAtTime 平滑的）
    if (this._ambAcc < 0.083) return;
    const step = this._ambAcc;
    this._ambAcc = 0;

    const ctx = this.ctx;
    const now = ctx.currentTime;
    const e = this.env;
    const indoor = clamp(e.indoor, 0, 1);
    const under = clamp(e.under, 0, 1);

    // 阵风：两个不同周期的正弦叠加，避免"呼吸感"太规律
    this._gust += step * (0.24 + Math.min(e.wind, 3) * 0.30);
    const gust = 0.62 + 0.30 * Math.sin(this._gust * 1.7) + 0.16 * Math.sin(this._gust * 0.53 + 1.2);
    const windAmt = clamp(e.wind, 0, 3);

    const wTarget = (0.010 + windAmt * 0.026) * gust * (1 - 0.62 * indoor) * (1 - 0.5 * under);
    this.windGain.gain.setTargetAtTime(wTarget, now, 0.25);
    this.hissGain.gain.setTargetAtTime(wTarget * 0.42 * (1 - 0.75 * indoor), now, 0.3);
    this.windBP.frequency.setTargetAtTime(360 + gust * 240 + windAmt * 80, now, 0.45);

    const rTarget = clamp(e.rain, 0, 1) * 0.085 * (1 - 0.7 * indoor) * (1 - 0.55 * under);
    this.rainGain.gain.setTargetAtTime(rTarget, now, 0.5);

    this.droneGain.gain.setTargetAtTime(under * 0.050, now, 0.9);
    this.airGain.gain.setTargetAtTime(under * 0.032, now, 0.9);

    // 进屋闷音 / 进地堡更闷
    const cut = under > 0.4 ? 620 : indoor > 0.4 ? 950 : 16000;
    this.ambMuff.frequency.setTargetAtTime(cut, now, 0.45);

    // 搜刮摩擦：带节奏的沙沙声 + 偶发物品磕碰
    if (this._searchOn) {
      const wob = 0.030 + 0.016 * Math.sin(this._t * 8.5) + 0.010 * Math.sin(this._t * 21.7);
      this.rustleGain.gain.setTargetAtTime(wob, now, 0.05);
      this.rustleBP.frequency.setTargetAtTime(1350 + 520 * Math.sin(this._t * 3.1), now, 0.12);
      this._nextClink -= step;
      if (this._nextClink <= 0) {
        this._nextClink = 0.35 + Math.random() * 0.75;
        if (Math.random() < 0.55) this.clink();
      }
    } else {
      this.rustleGain.gain.setTargetAtTime(0, now, 0.08);
    }

    // 鸟鸣：晴天多，雨天/室内少
    this._nextBird -= step;
    if (this._nextBird <= 0) {
      this._nextBird = 2.8 + Math.random() * 9;
      const chance = clamp(1 - clamp(e.rain, 0, 1) * 1.7 - indoor * 0.85 - under, 0, 1);
      if (Math.random() < chance * 0.85) this.bird(chance);
    }

    // 地下滴水
    if (under > 0.45) {
      this._nextDrip -= step;
      if (this._nextDrip <= 0) {
        this._nextDrip = 2.2 + Math.random() * 7.5;
        this.drip();
      }
    }
  }

  /* ---------------- 一次性音效：通用 ---------------- */

  _env(gainVal, attack, dur, curve = 'exp') {
    const g = this.ctx.createGain();
    const now = this.ctx.currentTime;
    g.gain.setValueAtTime(0.0001, now);
    g.gain.linearRampToValueAtTime(gainVal, now + attack);
    if (curve === 'exp') g.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    else g.gain.linearRampToValueAtTime(0.0001, now + dur);
    return g;
  }

  /** 短促噪声爆发 */
  _burst({ dur = 0.12, type = 'bandpass', f = 1200, q = 1, gain = 0.08, rate = 1, pan = 0, sweepTo = 0, delay = 0 }) {
    if (!this.ready || this.paused || !this.enabled) return;
    try {
      const ctx = this.ctx;
      const t0 = ctx.currentTime + delay;
      const src = ctx.createBufferSource();
      src.buffer = this.noise;
      src.loop = true;
      src.playbackRate.value = rate;

      const filt = ctx.createBiquadFilter();
      filt.type = type;
      filt.Q.value = q;
      filt.frequency.setValueAtTime(f, t0);
      if (sweepTo) filt.frequency.exponentialRampToValueAtTime(Math.max(60, sweepTo), t0 + dur);

      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.linearRampToValueAtTime(gain, t0 + Math.min(0.008, dur * 0.25));
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);

      src.connect(filt);
      filt.connect(g);

      let tail = g;
      if (pan && ctx.createStereoPanner) {
        const p = ctx.createStereoPanner();
        p.pan.value = clamp(pan, -1, 1);
        g.connect(p);
        tail = p;
      }
      tail.connect(this.sfx);
      src.start(t0, Math.random() * 2.0);
      src.stop(t0 + dur + 0.03);
    } catch (e) {}
  }

  /** 正弦"咚"（木质闷响 / 金属基音） */
  _tone({ f = 120, dur = 0.16, gain = 0.12, type = 'sine', to = 0, delay = 0, pan = 0 }) {
    if (!this.ready || this.paused || !this.enabled) return;
    try {
      const ctx = this.ctx;
      const t0 = ctx.currentTime + delay;
      const o = ctx.createOscillator();
      o.type = type;
      o.frequency.setValueAtTime(f, t0);
      if (to) o.frequency.exponentialRampToValueAtTime(Math.max(20, to), t0 + dur);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.linearRampToValueAtTime(gain, t0 + 0.006);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      o.connect(g);
      let tail = g;
      if (pan && ctx.createStereoPanner) {
        const p = ctx.createStereoPanner();
        p.pan.value = clamp(pan, -1, 1);
        g.connect(p);
        tail = p;
      }
      tail.connect(this.sfx);
      o.start(t0);
      o.stop(t0 + dur + 0.02);
    } catch (e) {}
  }

  /* ---------------- 脚步 ---------------- */

  footstep(surface = 'grass', opts = {}) {
    if (!this.ready || this.paused || !this.enabled) return;
    const preset = SURFACE[surface] || SURFACE.grass;
    const running = !!opts.run;
    const prone = !!opts.prone;
    const wade = opts.wade || 0;
    const wet = surface === 'water' || wade > 0.05;

    let dur = preset.dur;
    let gain = preset.gain;
    let f = preset.f;
    let type = preset.type;
    let sweep = preset.sweep || 0;

    if (wet) {
      dur = 0.24 + Math.min(0.12, wade * 0.12);
      f = 900 + wade * 260;
      type = 'bandpass';
      sweep = 280;
      gain = 0.12 + Math.min(0.06, wade * 0.05);
    }
    if (running) { gain *= 1.45; dur *= 0.94; }
    if (prone) { gain *= 0.4; dur *= 1.3; }

    const pan = (Math.random() - 0.5) * 0.34;
    this._burst({
      dur, type, f, q: wet ? 0.65 : (preset.q || 1),
      gain, rate: 0.82 + Math.random() * 0.4, pan, sweepTo: sweep,
    });
    if (preset.thump && !prone) {
      this._tone({ f: preset.thump, to: preset.thump * 0.55, dur: 0.13, gain: gain * 0.85, pan });
    }
    if (wet) {
      this._burst({ dur: dur * 0.5, type: 'highpass', f: 2200, q: 0.7, gain: gain * 0.35, rate: 1.2, pan, delay: 0.02 });
    }
  }

  /* ---------------- 容器 ---------------- */

  /** kind: lid / drawer / door / flap；metal: 金属柜 */
  containerOpen(kind = 'lid', metal = false) {
    if (!this.ready || this.paused || !this.enabled) return;
    if (metal) {
      this._tone({ f: 620, to: 300, dur: 0.42, gain: 0.055, type: 'triangle' });
      this._tone({ f: 1480, dur: 0.30, gain: 0.028, type: 'sine' });
      this._burst({ dur: 0.10, type: 'highpass', f: 3200, q: 0.8, gain: 0.05, rate: 1.3 });
      this._burst({ dur: 0.22, type: 'bandpass', f: 900, q: 2.2, gain: 0.04, rate: 0.9, delay: 0.01 });
    } else if (kind === 'drawer') {
      this._burst({ dur: 0.30, type: 'bandpass', f: 620, q: 1.1, gain: 0.055, rate: 0.8, sweepTo: 1500 });
      this._burst({ dur: 0.06, type: 'bandpass', f: 1700, q: 1.6, gain: 0.05, rate: 1.1, delay: 0.30 });
      this._tone({ f: 150, to: 90, dur: 0.12, gain: 0.05, delay: 0.30 });
    } else if (kind === 'door') {
      // 合页吱呀：慢速滑音 + 摩擦
      this._tone({ f: 260, to: 170, dur: 0.46, gain: 0.028, type: 'sawtooth' });
      this._burst({ dur: 0.42, type: 'bandpass', f: 1100, q: 3.5, gain: 0.035, rate: 0.7 });
      this._tone({ f: 120, to: 70, dur: 0.16, gain: 0.06, delay: 0.40 });
    } else if (kind === 'flap') {
      this._burst({ dur: 0.20, type: 'lowpass', f: 1200, q: 0.7, gain: 0.06, rate: 0.9, sweepTo: 500 });
      this._tone({ f: 180, to: 120, dur: 0.10, gain: 0.03 });
    } else {
      // 木箱盖：闷响 + 木头碰撞
      this._tone({ f: 128, to: 78, dur: 0.15, gain: 0.075 });
      this._burst({ dur: 0.13, type: 'bandpass', f: 480, q: 2.6, gain: 0.06, rate: 0.9 });
    }
  }

  containerClose(kind = 'lid', metal = false) {
    if (!this.ready || this.paused || !this.enabled) return;
    if (metal) {
      this._tone({ f: 1500, dur: 0.18, gain: 0.03, type: 'sine' });
      this._burst({ dur: 0.09, type: 'highpass', f: 2600, q: 0.9, gain: 0.05, rate: 1.2 });
    } else if (kind === 'drawer') {
      this._burst({ dur: 0.22, type: 'bandpass', f: 900, q: 1.2, gain: 0.045, rate: 0.85, sweepTo: 520 });
      this._tone({ f: 140, to: 85, dur: 0.10, gain: 0.045, delay: 0.20 });
    } else {
      this._tone({ f: 112, to: 70, dur: 0.13, gain: 0.06 });
      this._burst({ dur: 0.10, type: 'bandpass', f: 420, q: 2.4, gain: 0.05, rate: 0.85 });
    }
  }

  /* ---------------- 搜刮 ---------------- */

  searchStart() {
    this._searchOn = true;
    this._nextClink = 0.25;
  }

  searchStop() {
    this._searchOn = false;
    if (!this.ready) return;
    try { this.rustleGain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.06); } catch (e) {}
  }

  /** 搜索完成：一声"叮"+ 收尾布料声 */
  searchDone() {
    this._searchOn = false;
    if (!this.ready || this.paused || !this.enabled) return;
    this._tone({ f: 880, dur: 0.30, gain: 0.035, type: 'sine', delay: 0.02 });
    this._tone({ f: 1320, dur: 0.24, gain: 0.022, type: 'sine', delay: 0.09 });
    this._burst({ dur: 0.26, type: 'lowpass', f: 900, q: 0.7, gain: 0.04, rate: 0.8, delay: 0.04 });
  }

  /** 翻到硬物的磕碰声 */
  clink() {
    if (!this.ready || this.paused || !this.enabled) return;
    const f = 900 + Math.random() * 1700;
    this._tone({ f, to: f * 0.72, dur: 0.09 + Math.random() * 0.07, gain: 0.020 + Math.random() * 0.012, type: 'triangle', pan: (Math.random() - 0.5) * 0.5 });
    this._burst({ dur: 0.05, type: 'highpass', f: 3600, q: 1.0, gain: 0.014, rate: 1.4 });
  }

  /* ---------------- 环境点缀 ---------------- */

  bird(vol = 1) {
    if (!this.ready || this.paused || !this.enabled) return;
    const n = 2 + Math.floor(Math.random() * 3);
    const base = 2100 + Math.random() * 1100;
    const pan = (Math.random() - 0.5) * 1.2;
    for (let i = 0; i < n; i++) {
      const d = i * (0.055 + Math.random() * 0.05);
      const f = base * (0.92 + Math.random() * 0.18);
      this._tone({
        f, to: f * (1.10 + Math.random() * 0.22), dur: 0.05 + Math.random() * 0.05,
        gain: (0.012 + Math.random() * 0.008) * clamp(vol, 0, 1), type: 'sine', delay: d, pan,
      });
    }
  }

  drip() {
    if (!this.ready || this.paused || !this.enabled) return;
    const f = 780 + Math.random() * 420;
    this._tone({ f, to: f * 0.45, dur: 0.07, gain: 0.018, type: 'sine', pan: (Math.random() - 0.5) * 1.4 });
  }

  /* ---------------- 界面 ---------------- */

  uiClick() {
    if (!this.ready || this.paused || !this.enabled) return;
    this._burst({ dur: 0.035, type: 'highpass', f: 2600, q: 0.9, gain: 0.030, rate: 1.3 });
    this._tone({ f: 720, to: 520, dur: 0.05, gain: 0.014, type: 'sine' });
  }

  uiConfirm() {
    if (!this.ready || this.paused || !this.enabled) return;
    this._tone({ f: 620, to: 930, dur: 0.10, gain: 0.026, type: 'sine' });
  }
}
