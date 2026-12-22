/* =====================================================================
   NORDIC RUINS · 采样音频引擎（真实录音，无合成）
   ---------------------------------------------------------------------
   全部素材是 CC0 真实录音，放在 assets/sfx/（来源见 CREDITS.txt）：
     脚步：砾石 / 落叶草地 / 泥地 / 石板 / 木地板
     容器：金属磕碰、木箱闷响
     环境：冬风、雨、鸟鸣
   运行时只做：音量归一化、随机音高、立体声定位、闷音滤波、无缝交叉循环。

   为什么不"断一下"了：
   1) 环境层不再用 loop 点，而是**提前 xfade 秒叠一条新采样**
      （旧的一条淡出、新的一条淡入），永远没有接缝；
   2) 进屋闷音原来是三元表达式硬切（16000 / 950 / 620Hz），站在门口
      indoor 抖一下整条环境总线就在"开/闷"之间弹跳。现在所有环境量
      先做时间常数 0.45~0.9s 的连续插值，再送滤波器；
   3) 总线上只有 -4dB/3:1 的防爆表限幅，不会把风雨一起压下去。

   加载失败（离线 / 文件缺失）时静音降级，绝不抛错影响渲染主循环。
   ===================================================================== */

const AC = typeof window !== 'undefined' ? (window.AudioContext || window.webkitAudioContext) : null;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const rnd = (a, b) => a + Math.random() * (b - a);

/* 素材清单：键名 → 文件 */
const SAMPLES = {
  step_gravel: 'step_gravel.ogg',
  step_grass1: 'step_grass1.ogg',
  step_grass2: 'step_grass2.ogg',
  step_mud: 'step_mud.ogg',
  step_stone: 'step_stone.ogg',
  step_wood1: 'step_wood1.ogg',
  step_wood2: 'step_wood2.ogg',
  step_wood3: 'step_wood3.ogg',
  metal1: 'metal1.wav',
  metal2: 'metal2.wav',
  thud1: 'thud1.wav',
  thud2: 'thud2.wav',
  wind: 'wind.mp3',
  rain: 'rain.ogg',
  birds: 'birds.ogg',
};

/* 地表 → 采样组 */
const SURF = {
  grass: ['step_grass1', 'step_grass2'],
  mud: ['step_mud', 'step_grass1'],
  rock: ['step_stone', 'step_gravel'],
  snow: ['step_grass1', 'step_mud'],
  wood: ['step_wood1', 'step_wood2', 'step_wood3'],
  concrete: ['step_gravel', 'step_stone'],
  metal: ['metal2', 'step_stone'],
  water: ['step_mud', 'step_gravel'],
};

const RMS_TARGET = 0.055;        // 一次性音效归一化目标（RMS）

export class AudioSystem {
  constructor() {
    this.ctx = null;
    this.ready = false;
    this.dead = false;
    this.samplesReady = false;
    this.masterVol = 0.8;
    this.enabled = true;
    this.paused = false;
    this.env = { wind: 0.5, rain: 0, indoor: 0, under: 0 };
    this.buf = {};
    this.rms = {};
    this.layers = {};
    this._t = 0;
    this._ambAcc = 0;
    this._gust = rnd(0, 100);
    this._nextBird = 3;
    this._nextDrip = 2;
    this._nextClink = 0;
    this._nextRustle = 0;
    this._searchOn = false;
    this.sm = { indoor: 0, under: 0, wind: 0.5, rain: 0 };
  }

  /* ---------------- 生命周期 ---------------- */

  init() {
    if (this.ctx || this.dead || !AC) return this.ready;
    try {
      const ctx = new AC({ latencyHint: 'interactive' });
      this.ctx = ctx;

      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -4;
      comp.knee.value = 3;
      comp.ratio.value = 3;
      comp.attack.value = 0.010;
      comp.release.value = 0.30;
      comp.connect(ctx.destination);

      this.out = ctx.createGain();
      this.out.gain.value = this.enabled ? this.masterVol : 0;
      this.out.connect(comp);

      this.sfx = ctx.createGain();
      this.sfx.gain.value = 1;
      this.sfx.connect(this.out);

      this.ambMuff = ctx.createBiquadFilter();
      this.ambMuff.type = 'lowpass';
      this.ambMuff.frequency.value = 16000;
      this.ambMuff.Q.value = 0.4;
      this.ambMuff.connect(this.out);

      this.amb = ctx.createGain();
      this.amb.gain.value = 1;
      this.amb.connect(this.ambMuff);

      this.windGain = ctx.createGain();
      this.windGain.gain.value = 0;
      this.windGain.connect(this.amb);
      this.rainGain = ctx.createGain();
      this.rainGain.gain.value = 0;
      this.rainGain.connect(this.amb);

      // 地下：低频嗡鸣（设备/管道噪底，用振荡器最稳）
      this.droneGain = ctx.createGain();
      this.droneGain.gain.value = 0;
      this.droneGain.connect(this.amb);
      const osc = (type, f, g, det) => {
        const o = ctx.createOscillator();
        o.type = type;
        o.frequency.value = f;
        if (det) o.detune.value = det;
        const gg = ctx.createGain();
        gg.gain.value = g;
        o.connect(gg);
        gg.connect(this.droneGain);
        o.start();
      };
      osc('sine', 42, 0.55, 0);
      osc('sine', 63.5, 0.34, 4);
      osc('triangle', 127, 0.10, -6);

      this.ready = true;
      this._loadSamples();
    } catch (e) {
      this.dead = true;
      this.ready = false;
    }
    return this.ready;
  }

  /** 拉取并解码全部真实录音 */
  _loadSamples() {
    const names = Object.keys(SAMPLES);
    this.loading = Promise.all(names.map(async (n) => {
      try {
        const res = await fetch('./assets/sfx/' + SAMPLES[n]);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const ab = await res.arrayBuffer();
        const b = await this.ctx.decodeAudioData(ab);
        this.buf[n] = b;
        this.rms[n] = this._measure(b);
      } catch (e) {
        if (typeof console !== 'undefined') console.warn('[audio] 采样缺失:', n, e && e.message);
      }
    })).then(() => {
      this.samplesReady = true;
      this._startLayers();
    });
    return this.loading;
  }

  /** 估算 RMS / 峰值，用于把不同录音拉到同一响度 */
  _measure(buf) {
    let sum = 0, n = 0, peak = 0;
    for (let c = 0; c < buf.numberOfChannels; c++) {
      const d = buf.getChannelData(c);
      for (let i = 0; i < d.length; i += 5) {
        const v = d[i];
        sum += v * v; n++;
        const av = v < 0 ? -v : v;
        if (av > peak) peak = av;
      }
    }
    return { rms: Math.sqrt(sum / Math.max(1, n)) || 0.02, peak: peak || 0.05 };
  }

  _norm(name) {
    const m = this.rms[name];
    if (!m) return 1;
    const b = this.buf[name];
    // 短促音（脚步/磕碰）按峰值对齐，长环境按 RMS 对齐
    if (b && b.duration < 2.5) return clamp(0.85 / Math.max(0.05, m.peak), 0.2, 20);
    return clamp(0.055 / Math.max(0.004, m.rms), 0.2, 20);
  }

  /* ---------------- 常驻环境层（无缝交叉循环） ---------------- */

  _startLayers() {
    if (!this.ctx) return;
    this._layer('wind', 'wind', this.windGain, 0.9);
    this._layer('rain', 'rain', this.rainGain, 2.0);
  }

  _layer(key, name, dest, xfade) {
    if (!this.buf[name]) return;
    const st = { name, dest, xfade, nextAt: 0 };
    this.layers[key] = st;
    this._retrigger(st);
  }

  /** 起一条新采样：淡入 xfade 秒 → 保持 → 提前 xfade 秒淡出，然后接上一条 */
  _retrigger(st) {
    const ctx = this.ctx, b = this.buf[st.name];
    if (!ctx || !b) return;
    const now = ctx.currentTime + 0.01;
    const dur = Math.max(0.4, b.duration - 0.02);
    const xf = Math.min(st.xfade, dur * 0.3);
    const src = ctx.createBufferSource();
    src.buffer = b;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, now);
    g.gain.linearRampToValueAtTime(1, now + xf);
    g.gain.setValueAtTime(1, now + Math.max(xf + 0.02, dur - xf));
    g.gain.linearRampToValueAtTime(0.0001, now + dur);
    src.connect(g);
    g.connect(st.dest);
    src.start(now);
    src.stop(now + dur + 0.05);
    st.nextAt = now + dur - xf;
  }

  resume() {
    if (!this.ctx) return;
    try { if (this.ctx.state === 'suspended') this.ctx.resume(); } catch (e) {}
  }

  setPaused(p) {
    this.paused = !!p;
    if (!this.ready) return;
    const now = this.ctx.currentTime;
    this.out.gain.setTargetAtTime((this.paused || !this.enabled) ? 0 : this.masterVol, now, 0.08);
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

  setEnv(e) {
    if (e.wind !== undefined) this.env.wind = e.wind;
    if (e.rain !== undefined) this.env.rain = e.rain;
    if (e.indoor !== undefined) this.env.indoor = e.indoor;
    if (e.under !== undefined) this.env.under = e.under;
  }

  /* ---------------- 每帧 ---------------- */

  update(dt) {
    if (!this.ready) return;
    this._t += dt;

    this._wdAcc = (this._wdAcc || 0) + dt;
    if (this._wdAcc > 2.0) {
      this._wdAcc = 0;
      try {
        if (this.ctx.state !== 'running' && this.enabled && !this.paused) this.ctx.resume();
      } catch (e) {}
    }

    this._ambAcc += dt;
    if (this._ambAcc < 0.05) return;
    const step = this._ambAcc;
    this._ambAcc = 0;

    const ctx = this.ctx;
    const now = ctx.currentTime;
    const e = this.env;
    const sm = this.sm;

    const k = (tau) => 1 - Math.exp(-step / tau);
    sm.indoor += (clamp(e.indoor, 0, 1) - sm.indoor) * k(0.45);
    sm.under += (clamp(e.under, 0, 1) - sm.under) * k(0.55);
    sm.wind += (clamp(e.wind, 0, 3) - sm.wind) * k(0.9);
    sm.rain += (clamp(e.rain, 0, 1) - sm.rain) * k(0.9);

    if (!this.samplesReady) {
      this.droneGain.gain.setTargetAtTime(sm.under * 0.05, now, 0.9);
      return;
    }

    // 无缝循环调度
    for (const key in this.layers) {
      const st = this.layers[key];
      if (now >= st.nextAt) this._retrigger(st);
    }

    this._gust += step * (0.22 + sm.wind * 0.26);
    const gust = 0.66 + 0.26 * Math.sin(this._gust * 1.7) + 0.14 * Math.sin(this._gust * 0.53 + 1.2);

    const open = 1 - 0.55 * sm.indoor;
    const wTarget = (0.10 + sm.wind * 0.34) * gust * open * (1 - 0.45 * sm.under);
    this.windGain.gain.setTargetAtTime(clamp(wTarget, 0, 1.4), now, 0.30);

    const rTarget = sm.rain * 0.55 * (1 - 0.6 * sm.indoor) * (1 - 0.5 * sm.under);
    this.rainGain.gain.setTargetAtTime(clamp(rTarget, 0, 1.2), now, 0.5);

    this.droneGain.gain.setTargetAtTime(sm.under * 0.05, now, 0.9);

    /* 闷音闸：室内约 1kHz、地下再闷一档；连续插值，没有档位 */
    const cut = 16000 * Math.pow(0.062, sm.indoor) * Math.pow(0.78, sm.under);
    this.ambMuff.frequency.setTargetAtTime(clamp(cut, 320, 18000), now, 0.35);

    // 搜刮：真录音揉搓（随机播放脚步/落叶采样）+ 偶发金属磕碰
    if (this._searchOn) {
      this._nextRustle -= step;
      if (this._nextRustle <= 0) {
        this._nextRustle = rnd(0.09, 0.20);
        const pick = ['step_grass1', 'step_grass2', 'step_wood1', 'step_mud'][(Math.random() * 4) | 0];
        this._play(pick, {
          gain: rnd(0.16, 0.30), rate: rnd(0.42, 0.62),
          pan: rnd(-0.35, 0.35),
        });
      }
      this._nextClink -= step;
      if (this._nextClink <= 0) {
        this._nextClink = rnd(0.35, 0.95);
        if (Math.random() < 0.45) this.clink();
      }
    }

    this._nextBird -= step;
    if (this._nextBird <= 0) {
      this._nextBird = rnd(2.2, 9.5);
      const chance = clamp(1 - sm.rain * 1.7 - sm.indoor * 0.85 - sm.under, 0, 1);
      if (Math.random() < chance * 0.8) this.bird(chance);
    }

    if (sm.under > 0.45) {
      this._nextDrip -= step;
      if (this._nextDrip <= 0) {
        this._nextDrip = rnd(2.2, 7.5);
        this.drip();
      }
    }
  }

  /* ---------------- 播放基元 ---------------- */

  _play(name, { gain = 1, rate = 1, pan = 0, offset = 0, dur = 0, dest = null } = {}) {
    if (!this.ready || this.paused || !this.enabled) return null;
    const b = this.buf[name];
    if (!b) return null;
    try {
      const ctx = this.ctx;
      const t0 = ctx.currentTime + 0.001;
      const src = ctx.createBufferSource();
      src.buffer = b;
      src.playbackRate.value = rate;

      const amp = gain * this._norm(name);
      const len = dur > 0 ? Math.min(dur, (b.duration - offset) / rate) : (b.duration - offset) / rate;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.linearRampToValueAtTime(amp, t0 + 0.004);
      g.gain.setValueAtTime(amp, t0 + Math.max(0.01, len - 0.025));
      g.gain.linearRampToValueAtTime(0.0001, t0 + len);

      src.connect(g);
      let tail = g;
      if (ctx.createStereoPanner && pan) {
        const p = ctx.createStereoPanner();
        p.pan.value = clamp(pan, -1, 1);
        g.connect(p);
        tail = p;
      }
      tail.connect(dest || this.sfx);
      src.start(t0, offset);
      if (dur > 0) src.stop(t0 + len + 0.02);
      return src;
    } catch (e) { return null; }
  }

  /** 涉水水花：没有对应录音，用砾石采样做带通噪声 */
  _burst({ dur = 0.12, type = 'bandpass', f = 1200, q = 1, gain = 0.08, rate = 1, pan = 0, sweepTo = 0 }) {
    if (!this.ready || this.paused || !this.enabled) return;
    const b = this.buf.step_gravel;
    if (!b) return;
    try {
      const ctx = this.ctx;
      const t0 = ctx.currentTime;
      const src = ctx.createBufferSource();
      src.buffer = b;
      src.loop = true;
      src.playbackRate.value = rate;
      const filt = ctx.createBiquadFilter();
      filt.type = type;
      filt.Q.value = q;
      filt.frequency.setValueAtTime(f, t0);
      if (sweepTo) filt.frequency.exponentialRampToValueAtTime(Math.max(60, sweepTo), t0 + dur);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.linearRampToValueAtTime(gain * this._norm('step_gravel'), t0 + 0.006);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      src.connect(filt);
      filt.connect(g);
      let tail = g;
      if (ctx.createStereoPanner && pan) {
        const p = ctx.createStereoPanner();
        p.pan.value = clamp(pan, -1, 1);
        g.connect(p); tail = p;
      }
      tail.connect(this.sfx);
      src.start(t0, Math.random() * 0.2);
      src.stop(t0 + dur + 0.03);
    } catch (e) {}
  }

  /* ---------------- 脚步 ---------------- */

  footstep(surface = 'grass', opts = {}) {
    if (!this.ready || this.paused || !this.enabled) return;
    const set = SURF[surface] || SURF.grass;
    const name = set[Math.floor(Math.random() * set.length)];
    const run = !!opts.run;
    const prone = !!opts.prone;
    const wade = opts.wade || 0;

    let gain = run ? 0.95 : 0.72;
    if (prone) gain *= 0.40;
    if (surface === 'metal') gain *= 0.55;
    const rate = rnd(0.93, 1.07) * (run ? 1.04 : 1);

    this._play(name, { gain, rate, pan: rnd(-0.3, 0.3) });

    if (surface === 'wood' && Math.random() < 0.45) {
      this._play('thud1', { gain: gain * 0.22, rate: rnd(0.9, 1.1), pan: rnd(-0.15, 0.15) });
    }
    if (wade > 0.05 || surface === 'water') {
      this._burst({
        dur: 0.24 + Math.min(0.12, wade * 0.12), type: 'bandpass',
        f: 900 + wade * 240, q: 0.7, gain: 0.55 + Math.min(0.3, wade * 0.2),
        rate: rnd(0.9, 1.15), sweepTo: 320,
      });
    }
  }

  /* ---------------- 容器 ---------------- */

  containerOpen(kind = 'lid', metal = false) {
    if (!this.ready || this.paused || !this.enabled) return;
    if (metal) {
      this._play('metal1', { gain: 0.75, rate: rnd(0.95, 1.05) });
      this._play('metal2', { gain: 0.4, rate: rnd(1.0, 1.1) });
    } else if (kind === 'drawer') {
      this._play('step_wood2', { gain: 0.85, rate: rnd(0.52, 0.60), dur: 0.45 });
      this._play('thud1', { gain: 0.35, rate: 1.0 });
    } else if (kind === 'door') {
      this._play('step_wood3', { gain: 0.70, rate: rnd(0.42, 0.48), dur: 0.6 });
      this._play('thud1', { gain: 0.32, rate: 0.9 });
    } else if (kind === 'flap') {
      this._play('step_wood1', { gain: 0.55, rate: rnd(0.7, 0.8), dur: 0.3 });
    } else {
      this._play('thud2', { gain: 1.0, rate: rnd(0.94, 1.06) });
      this._play('step_wood1', { gain: 0.30, rate: rnd(1.0, 1.1) });
    }
  }

  containerClose(kind = 'lid', metal = false) {
    if (!this.ready || this.paused || !this.enabled) return;
    if (metal) {
      this._play('metal2', { gain: 0.55, rate: rnd(1.05, 1.15) });
    } else if (kind === 'drawer') {
      this._play('step_wood2', { gain: 0.55, rate: rnd(0.62, 0.70), dur: 0.3 });
      this._play('thud1', { gain: 0.28, rate: 1.05 });
    } else {
      this._play('thud2', { gain: 0.80, rate: rnd(1.0, 1.1) });
    }
  }

  /* ---------------- 搜刮 ---------------- */

  searchStart() {
    if (this._searchOn) return;
    this._searchOn = true;
    this._nextRustle = 0;
    this._nextClink = 0.3;
  }

  searchStop() {
    this._searchOn = false;
  }

  searchDone() {
    this._searchOn = false;
    if (!this.ready || this.paused || !this.enabled) return;
    this._play('metal2', { gain: 0.30, rate: 1.25, pan: rnd(-0.2, 0.2) });
    this._play('thud1', { gain: 0.28, rate: 1.1 });
  }

  clink() {
    if (!this.ready || this.paused || !this.enabled) return;
    this._play(Math.random() < 0.5 ? 'metal1' : 'metal2', {
      gain: rnd(0.14, 0.26), rate: rnd(1.15, 1.75), pan: rnd(-0.5, 0.5),
    });
  }

  /* ---------------- 环境点缀 ---------------- */

  bird(vol = 1) {
    if (!this.ready || this.paused || !this.enabled) return;
    const b = this.buf.birds;
    if (!b) return;
    const dur = rnd(1.2, 3.0);
    const offset = Math.random() * Math.max(0.1, b.duration - dur - 0.05);
    this._play('birds', {
      gain: clamp(vol, 0, 1) * 0.55, rate: rnd(0.96, 1.05),
      pan: rnd(-0.7, 0.7), offset, dur,
    });
  }

  drip() {
    if (!this.ready || this.paused || !this.enabled) return;
    this._burst({ dur: 0.09, type: 'bandpass', f: rnd(1400, 2400), q: 4, gain: 0.12, rate: rnd(1.0, 1.4) });
  }

  /* ---------------- 界面 ---------------- */

  uiClick() {
    if (!this.ready || this.paused || !this.enabled) return;
    this._play('metal2', { gain: 0.22, rate: 1.5 });
  }

  uiConfirm() {
    if (!this.ready || this.paused || !this.enabled) return;
    this._play('step_wood1', { gain: 0.30, rate: 1.25, dur: 0.16 });
  }
}
