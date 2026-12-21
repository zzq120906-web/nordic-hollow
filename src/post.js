import * as THREE from '../vendor/three.module.min.js';

/* =====================================================================
   后期处理：HDR → 时间抗锯齿 → 泛光 → ACES 色调映射 → 电影级收尾
   ===================================================================== */

const QUAD_GEO = new THREE.PlaneGeometry(2, 2);
const QUAD_CAM = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

const VERT = /* glsl */`
  varying vec2 vUv;
  void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

export class PostFX {
  constructor(renderer, quality) {
    this.renderer = renderer;
    this.quality = quality;
    this.width = 1; this.height = 1;
    this.prevVP = new THREE.Matrix4();
    this.curVP = new THREE.Matrix4();
    this.invVP = new THREE.Matrix4();
    this.hasPrev = false;
    this.frame = 0;
    this._quad = new THREE.Mesh(QUAD_GEO, null);
    this._scene = new THREE.Scene();
    this._scene.add(this._quad);
    this._quad.frustumCulled = false;

    // --- 场景 HDR 目标 ---
    this.sceneRT = new THREE.WebGLRenderTarget(2, 2, {
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: true,
      stencilBuffer: false,
    });
    this.sceneRT.depthTexture = new THREE.DepthTexture(2, 2);
    this.sceneRT.depthTexture.type = THREE.UnsignedIntType;

    const rtOpt = {
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
      stencilBuffer: false,
    };
    this.accum = [new THREE.WebGLRenderTarget(2, 2, rtOpt), new THREE.WebGLRenderTarget(2, 2, rtOpt)];
    this.accumIdx = 0;
    this.bloomA = [new THREE.WebGLRenderTarget(2, 2, rtOpt), new THREE.WebGLRenderTarget(2, 2, rtOpt)];
    this.bloomB = [new THREE.WebGLRenderTarget(2, 2, rtOpt), new THREE.WebGLRenderTarget(2, 2, rtOpt)];
    // --- 屏幕空间环境光遮蔽（半分辨率）---
    this.aoRT = new THREE.WebGLRenderTarget(2, 2, {
      type: THREE.UnsignedByteType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
      stencilBuffer: false,
    });
    // AO 降噪用：可分离高斯两趟（否则 14 个抖动采样会在墙面/地面留下细密噪点）
    this.aoTmp = new THREE.WebGLRenderTarget(2, 2, {
      type: THREE.UnsignedByteType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
      stencilBuffer: false,
    });

    // --- 材质 ---
    this.taaMat = new THREE.ShaderMaterial({
      uniforms: {
        tCur: { value: null }, tHist: { value: null }, tDepth: { value: null },
        uInvVP: { value: this.invVP }, uPrevVP: { value: this.prevVP },
        uTexel: { value: new THREE.Vector2(1, 1) },
        uBlend: { value: 0.88 },
      },
      vertexShader: VERT,
      fragmentShader: /* glsl */`
        uniform sampler2D tCur, tHist, tDepth;
        uniform mat4 uInvVP, uPrevVP;
        uniform vec2 uTexel;
        uniform float uBlend;
        varying vec2 vUv;
        void main(){
          vec3 cur = texture2D(tCur, vUv).rgb;
          float d = texture2D(tDepth, vUv).x;
          vec4 ndc = vec4(vUv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
          vec4 wp = uInvVP * ndc; wp /= wp.w;
          vec4 pc = uPrevVP * vec4(wp.xyz, 1.0);
          vec2 puv = (pc.xy / pc.w) * 0.5 + 0.5;
          if (puv.x < 0.0 || puv.x > 1.0 || puv.y < 0.0 || puv.y > 1.0) { gl_FragColor = vec4(cur, 1.0); return; }
          vec3 hist = texture2D(tHist, puv).rgb;
          // 邻域钳制，抑制拖影
          vec3 mn = cur, mx = cur;
          for (int i = -1; i <= 1; i++) {
            for (int j = -1; j <= 1; j++) {
              vec3 s = texture2D(tCur, vUv + vec2(float(i), float(j)) * uTexel).rgb;
              mn = min(mn, s); mx = max(mx, s);
            }
          }
          hist = clamp(hist, mn, mx);
          gl_FragColor = vec4(mix(cur, hist, uBlend), 1.0);
        }`,
      depthTest: false, depthWrite: false,
    });

    this.aoMat = new THREE.ShaderMaterial({
      uniforms: {
        tDepth: { value: null },
        uProj: { value: new THREE.Matrix4() },
        uProjInv: { value: new THREE.Matrix4() },
        uTexel: { value: new THREE.Vector2(1, 1) },
        uRadius: { value: 0.85 },
        uStrength: { value: 1.15 },
        uProjScale: { value: 500 },
      },
      vertexShader: VERT,
      fragmentShader: /* glsl */`
        uniform sampler2D tDepth;
        uniform mat4 uProj, uProjInv;
        uniform vec2 uTexel;
        uniform float uRadius, uStrength, uProjScale;
        varying vec2 vUv;

        vec3 viewPos(vec2 uv, out float d){
          d = texture2D(tDepth, uv).x;
          vec4 c = vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
          vec4 v = uProjInv * c;
          return v.xyz / v.w;
        }
        float hash(vec2 p){ return fract(sin(dot(p, vec2(41.3, 289.1))) * 3571.7); }

        void main(){
          float d0;
          vec3 p = viewPos(vUv, d0);
          if (d0 >= 0.99999) { gl_FragColor = vec4(1.0); return; }   // 天空

          // 深度差分求法线
          float dl, dr, du, dd;
          vec3 pl = viewPos(vUv - vec2(uTexel.x, 0.0), dl);
          vec3 pr = viewPos(vUv + vec2(uTexel.x, 0.0), dr);
          vec3 pu = viewPos(vUv + vec2(0.0, uTexel.y), du);
          vec3 pd = viewPos(vUv - vec2(0.0, uTexel.y), dd);
          vec3 dx = (dr > 0.99999 || dl > 0.99999) ? vec3(1.0, 0.0, 0.0) : (pr - pl);
          vec3 dy = (du > 0.99999 || dd > 0.99999) ? vec3(0.0, 1.0, 0.0) : (pu - pd);
          vec3 n = normalize(cross(dx, dy));
          if (dot(n, -p) < 0.0) n = -n;

          // 切线基
          vec3 up = abs(n.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
          vec3 tg = normalize(cross(up, n));
          vec3 bt = cross(n, tg);

          float rot = hash(vUv) * 6.2831853;
          float occ = 0.0;
          const int N = 14;
          for (int i = 0; i < N; i++) {
            float fi = float(i);
            // 黄金角半球核
            float phi = fi * 2.39996323 + rot;
            float ct = (fi + 0.5) / float(N);
            float st = sqrt(max(0.0, 1.0 - ct * ct));
            vec3 hd = vec3(cos(phi) * st, sin(phi) * st, ct);
            float r = uRadius * (0.25 + 0.75 * fract(fi * 0.6180339887 + rot * 0.159));
            vec3 s = p + (tg * hd.x + bt * hd.y + n * hd.z) * r;

            vec4 cp = uProj * vec4(s, 1.0);
            vec2 suv = (cp.xy / cp.w) * 0.5 + 0.5;
            if (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0) continue;
            float ds;
            vec3 q = viewPos(suv, ds);
            if (ds >= 0.99999) continue;
            float dz = q.z - s.z;               // >0：真实表面挡在采样点前面（视图空间 -z 向前）
            if (dz <= 0.0) continue;
            occ += (1.0 - smoothstep(r * 0.6, r * 1.4, dz))
                 * (1.0 - smoothstep(r * 0.5, r * 1.2, abs(dz)));
          }
          float ao = 1.0 - clamp(occ / float(N) * uStrength, 0.0, 0.9);
          float z = max(-p.z, 0.1);
          ao = mix(1.0, ao, 1.0 - smoothstep(70.0, 150.0, z));   // 远处淡出
          gl_FragColor = vec4(vec3(ao), 1.0);        }`,
      depthTest: false, depthWrite: false,
    });

    this.brightMat = new THREE.ShaderMaterial({
      uniforms: { tSrc: { value: null }, uThreshold: { value: 1.05 }, uKnee: { value: 0.55 } },
      vertexShader: VERT,
      fragmentShader: /* glsl */`
        uniform sampler2D tSrc; uniform float uThreshold, uKnee;
        varying vec2 vUv;
        void main(){
          vec3 c = texture2D(tSrc, vUv).rgb;
          float l = max(c.r, max(c.g, c.b));
          float k = smoothstep(uThreshold, uThreshold + uKnee, l);
          gl_FragColor = vec4(c * k, 1.0);
        }`,
      depthTest: false, depthWrite: false,
    });

    this.blurMat = new THREE.ShaderMaterial({
      uniforms: { tSrc: { value: null }, uDir: { value: new THREE.Vector2(1, 0) }, uTexel: { value: new THREE.Vector2() } },
      vertexShader: VERT,
      fragmentShader: /* glsl */`
        uniform sampler2D tSrc; uniform vec2 uDir, uTexel;
        varying vec2 vUv;
        void main(){
          vec2 o = uDir * uTexel;
          vec3 c = texture2D(tSrc, vUv).rgb * 0.227027;
          c += texture2D(tSrc, vUv + o * 1.3846).rgb * 0.316216;
          c += texture2D(tSrc, vUv - o * 1.3846).rgb * 0.316216;
          c += texture2D(tSrc, vUv + o * 3.2308).rgb * 0.070270;
          c += texture2D(tSrc, vUv - o * 3.2308).rgb * 0.070270;
          gl_FragColor = vec4(c, 1.0);
        }`,
      depthTest: false, depthWrite: false,
    });

    this.finalMat = new THREE.ShaderMaterial({
      uniforms: {
        tSrc: { value: null }, tBloom: { value: null }, tBloom2: { value: null },
        tAO: { value: null }, uAO: { value: 1.0 }, uAODebug: { value: 0.0 }, uAOTexel: { value: new THREE.Vector2(1, 1) },
        uExposure: { value: 1.0 }, uBloom: { value: 0.30 }, uVignette: { value: 0.28 },
        uGrain: { value: 0.0022 }, uTime: { value: 0 }, uSat: { value: 1.02 },
        uUnder: { value: 0.0 }, uUnderColor: { value: new THREE.Color(0.045, 0.135, 0.125) },
        uRes: { value: new THREE.Vector2(1, 1) },
        uSunView: { value: new THREE.Vector3(0, 0, -1) },
        uSunVis: { value: 0 },
        uSunUv: { value: new THREE.Vector2(0.5, 0.5) },
        uSunTint: { value: new THREE.Color(1.0, 0.95, 0.86) },
      },
      vertexShader: VERT,
      fragmentShader: /* glsl */`
        uniform sampler2D tSrc, tBloom, tBloom2, tAO;
        uniform float uExposure, uBloom, uVignette, uGrain, uTime, uSat, uAO, uAODebug, uUnder;
        uniform vec3 uUnderColor;
        uniform vec2 uAOTexel;
        uniform vec2 uRes;
        uniform vec3 uSunView;        // 太阳方向（视图空间，已归一化）
        uniform float uSunVis;        // 太阳可见度（被地形/建筑挡住时衰减）
        uniform vec2 uSunUv;          // 太阳在屏幕上的 uv（由 CPU 侧投影得到）
        uniform vec3 uSunTint;
        varying vec2 vUv;

        // 与天空一致的正切空间射线方向（fov 用固定值近似，只用于光晕定位）
        vec3 viewRay(vec2 uv, float aspect, float tanHalf){
          return normalize(vec3((uv.x * 2.0 - 1.0) * aspect * tanHalf, uv.y * 2.0 - 1.0, -1.0));
        }

        vec3 aces(vec3 x){
          const float a = 2.51, b = 0.03, c = 2.43, d = 0.59, e = 0.14;
          return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
        }
        float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }

        void main(){
          vec2 uv = vUv;
          vec2 px = 1.0 / max(uRes, vec2(1.0));
          // 极轻微色差（几乎看不见，只给边缘一点镜头味）
          vec2 dir = uv - 0.5;
          float ca = 0.00022 * dot(dir, dir);
          vec3 col;
          col.r = texture2D(tSrc, uv - dir * ca).r;
          col.g = texture2D(tSrc, uv).g;
          col.b = texture2D(tSrc, uv + dir * ca).b;

          // 锐化（反遮罩）：TAA 会吃掉远处细节，这里补回边缘对比，
          // 远处山脊/树线/屋檐不再糊成一片。只在当前帧上做，不放大噪点
          {
            vec3 n = texture2D(tSrc, uv + vec2(0.0, px.y)).rgb
                   + texture2D(tSrc, uv - vec2(0.0, px.y)).rgb
                   + texture2D(tSrc, uv + vec2(px.x, 0.0)).rgb
                   + texture2D(tSrc, uv - vec2(px.x, 0.0)).rgb;
            vec3 lo = n * 0.25;
            col += (col - lo) * 0.50;
          }

          // 环境光遮蔽（半分辨率上采样）
          vec2 ao1 = vec2(1.5, 0.5) * uAOTexel, ao2 = vec2(-1.5, 0.5) * uAOTexel;
          vec2 ao3 = vec2(0.5, -1.5) * uAOTexel, ao4 = vec2(-0.5, -1.5) * uAOTexel;
          float ao = 0.25 * (texture2D(tAO, uv + ao1).r + texture2D(tAO, uv + ao2).r
                            + texture2D(tAO, uv + ao3).r + texture2D(tAO, uv + ao4).r);
          if (uAODebug > 0.5) { gl_FragColor = vec4(vec3(ao), 1.0); return; }
          col *= mix(1.0, ao, uAO);

          vec3 bl = texture2D(tBloom, uv).rgb * 0.6 + texture2D(tBloom2, uv).rgb * 0.9;
          col += bl * uBloom;

          // 太阳光晕 / 眩光：以屏幕坐标为准（与天空里那颗太阳严格重合）
          {
            float aspect = uRes.x / max(uRes.y, 1.0);
            vec2 dv = (uv - uSunUv) * vec2(aspect, 1.0);
            float r2 = dot(dv, dv);
            float glow = exp(-r2 * 900.0) * 0.30;         // 紧贴太阳的一小圈
            float wide = exp(-r2 * 120.0) * 0.10;         // 大气散射的宽晕
            float streak = exp(-abs(dv.y) * 520.0) * exp(-abs(dv.x) * 3.2) * 0.10;  // 地平线以上的横向拉伸
            float amt = uSunVis * (glow + wide + streak);
            // 极轻的对角鬼影
            vec2 gd = uv - (uSunUv + vec2(0.10, 0.14));
            float ghost = exp(-dot(gd, gd) * 260.0) * uSunVis * 0.045;
            col += uSunTint * amt + vec3(0.55, 0.72, 1.0) * ghost;
          }

          col *= uExposure;
          col = aces(col);

          // 水下：浑浊吸收 + 边缘压暗，避免“水面以下看到空气”
          if (uUnder > 0.001) {
            float lu = dot(col, vec3(0.299, 0.587, 0.114));
            vec3 murk = uUnderColor * (0.16 + 0.9 * lu);
            col = mix(col, murk, clamp(uUnder, 0.0, 1.0) * 0.82);
            float edge = smoothstep(0.18, 0.8, length(dir));
            col *= mix(1.0, 0.55, clamp(uUnder, 0.0, 1.0) * edge);
          }

          // 自然色彩：轻微饱和与分离色调
          float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
          col = mix(vec3(l), col, uSat);
          col = mix(col, col * vec3(1.02, 1.0, 0.98), 0.5);

          // 暗角
          float vig = 1.0 - uVignette * pow(length(dir) * 1.35, 2.4);
          col *= clamp(vig, 0.0, 1.0);

          // 极轻颗粒
          float g = hash(uv * uRes + fract(uTime) * 91.7) - 0.5;
          col += g * uGrain;

          // sRGB 编码
          col = clamp(col, 0.0, 1.0);
          col = pow(col, vec3(1.0 / 2.2));
          gl_FragColor = vec4(col, 1.0);
        }`,
      depthTest: false, depthWrite: false,
    });
  }

  setSize(w, h) {
    this.width = w; this.height = h;
    this.sceneRT.setSize(w, h);
    if (!this.sceneRT.depthTexture || this.sceneRT.depthTexture.image.width !== w) {
      if (this.sceneRT.depthTexture) this.sceneRT.depthTexture.dispose();
      this.sceneRT.depthTexture = new THREE.DepthTexture(w, h);
      this.sceneRT.depthTexture.type = THREE.UnsignedIntType;
    } else {
      this.sceneRT.depthTexture.needsUpdate = true;
    }
    this.accum.forEach((t) => t.setSize(w, h));
    const aw = Math.max(1, Math.floor(w / 2)), ah = Math.max(1, Math.floor(h / 2));
    this.aoRT.setSize(aw, ah);
    this.aoTmp.setSize(aw, ah);
    this.aoMat.uniforms.uTexel.value.set(1 / aw, 1 / ah);
    this.finalMat.uniforms.uAOTexel.value.set(1 / aw, 1 / ah);
    const bw = Math.max(1, Math.floor(w / 2)), bh = Math.max(1, Math.floor(h / 2));
    const cw = Math.max(1, Math.floor(w / 4)), ch = Math.max(1, Math.floor(h / 4));
    this.bloomA[0].setSize(bw, bh); this.bloomA[1].setSize(bw, bh);
    this.bloomB[0].setSize(cw, ch); this.bloomB[1].setSize(cw, ch);
    this.finalMat.uniforms.uRes.value.set(w, h);
    this.hasPrev = false;
  }

  blit(mat, target) {
    this._quad.material = mat;
    this.renderer.setRenderTarget(target);
    this.renderer.render(this._scene, QUAD_CAM);
  }

  render(scene, camera, params = {}) {
    const r = this.renderer;
    // 1) 主场景
    r.setRenderTarget(this.sceneRT);
    r.clear();
    r.render(scene, camera);

    this.invVP.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).invert();
    this.curVP.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);

    let src = this.sceneRT.texture;
    // 2) TAA
    if (params.taa !== false) {
      const taa = this.taaMat.uniforms;
      taa.tCur.value = this.sceneRT.texture;
      taa.tHist.value = this.accum[this.accumIdx].texture;
      taa.tDepth.value = this.sceneRT.depthTexture;
      taa.uTexel.value.set(1 / this.width, 1 / this.height);
      taa.uBlend.value = params.under > 0.4 ? 0.50 : (this.hasPrev ? 0.78 : 0.0);
      this.blit(this.taaMat, this.accum[1 - this.accumIdx]);
      src = this.accum[1 - this.accumIdx].texture;
      this.accumIdx = 1 - this.accumIdx;
    }

    // 2.5) 环境光遮蔽
    let aoTex = null;
    if (params.ssao !== false) {
      const a = this.aoMat.uniforms;
      a.tDepth.value = this.sceneRT.depthTexture;
      a.uProj.value.copy(camera.projectionMatrix);
      a.uProjInv.value.copy(camera.projectionMatrixInverse);
      a.uProjScale.value = 0.5 * this.height * camera.projectionMatrix.elements[5];
      a.uStrength.value = params.aoStrength ?? 1.15;
      this.blit(this.aoMat, this.aoRT);
      // 两趟可分离模糊降噪
      const aoT = new THREE.Vector2(1 / this.aoRT.width, 1 / this.aoRT.height);
      this.blurMat.uniforms.uTexel.value.copy(aoT);
      this.blurMat.uniforms.tSrc.value = this.aoRT.texture;
      this.blurMat.uniforms.uDir.value.set(1, 0);
      this.blit(this.blurMat, this.aoTmp);
      this.blurMat.uniforms.tSrc.value = this.aoTmp.texture;
      this.blurMat.uniforms.uDir.value.set(0, 1);
      this.blit(this.blurMat, this.aoRT);
      aoTex = this.aoRT.texture;
    }

    // 3) 泛光
    this.brightMat.uniforms.tSrc.value = src;
    this.brightMat.uniforms.uThreshold.value = params.bloomThreshold ?? 1.32;
    this.blit(this.brightMat, this.bloomA[0]);
    // 1/2 模糊
    this.blurMat.uniforms.uTexel.value.set(1 / this.bloomA[0].width, 1 / this.bloomA[0].height);
    this.blurMat.uniforms.tSrc.value = this.bloomA[0].texture;
    this.blurMat.uniforms.uDir.value.set(1, 0);
    this.blit(this.blurMat, this.bloomA[1]);
    this.blurMat.uniforms.tSrc.value = this.bloomA[1].texture;
    this.blurMat.uniforms.uDir.value.set(0, 1);
    this.blit(this.blurMat, this.bloomA[0]);
    // 1/4 模糊
    this.blurMat.uniforms.uTexel.value.set(1 / this.bloomB[0].width, 1 / this.bloomB[0].height);
    this.blurMat.uniforms.tSrc.value = this.bloomA[0].texture;
    this.blurMat.uniforms.uDir.value.set(1, 0);
    this.blit(this.blurMat, this.bloomB[0]);
    this.blurMat.uniforms.tSrc.value = this.bloomB[0].texture;
    this.blurMat.uniforms.uDir.value.set(0, 1);
    this.blit(this.blurMat, this.bloomB[1]);

    // 4) 合成
    const u = this.finalMat.uniforms;
    u.tSrc.value = src;
    u.tBloom.value = this.bloomA[0].texture;
    u.tBloom2.value = this.bloomB[1].texture;
    u.tAO.value = aoTex;
    u.uAO.value = aoTex ? (params.aoAmount ?? 1.0) : 0.0;
    u.uAODebug.value = params.aoDebug ? 1.0 : 0.0;
    u.uExposure.value = params.exposure ?? 1.0;
    u.uBloom.value = params.bloom ?? 0.24;
    u.uVignette.value = params.vignette ?? 0.28;
    u.uGrain.value = params.grain ?? 0.0022;
    u.uUnder.value = params.under ?? 0.0;
    if (params.sunDir) {
      u.uSunView.value.copy(params.sunDir).transformDirection(camera.matrixWorldInverse).normalize();
      u.uSunVis.value = params.sunVis ?? 0;
      if (params.sunUv) u.uSunUv.value.set(params.sunUv[0], params.sunUv[1]);
      if (params.sunTint) u.uSunTint.value.copy(params.sunTint);
    } else {
      u.uSunVis.value = 0;
    }
    u.uTime.value += params.dt ?? 0.016;
    this.blit(this.finalMat, null);

    this.prevVP.copy(this.curVP);
    this.hasPrev = true;
    this.frame++;
  }
}

