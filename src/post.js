import * as THREE from '../vendor/three.module.js';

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
        uExposure: { value: 1.0 }, uBloom: { value: 0.30 }, uVignette: { value: 0.28 },
        uGrain: { value: 0.022 }, uTime: { value: 0 }, uSat: { value: 1.02 },
        uRes: { value: new THREE.Vector2(1, 1) },
      },
      vertexShader: VERT,
      fragmentShader: /* glsl */`
        uniform sampler2D tSrc, tBloom, tBloom2;
        uniform float uExposure, uBloom, uVignette, uGrain, uTime, uSat;
        uniform vec2 uRes;
        varying vec2 vUv;

        vec3 aces(vec3 x){
          const float a = 2.51, b = 0.03, c = 2.43, d = 0.59, e = 0.14;
          return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
        }
        float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }

        void main(){
          vec2 uv = vUv;
          // 轻微色差（克制）
          vec2 dir = uv - 0.5;
          float ca = 0.0006 * dot(dir, dir);
          vec3 col;
          col.r = texture2D(tSrc, uv - dir * ca).r;
          col.g = texture2D(tSrc, uv).g;
          col.b = texture2D(tSrc, uv + dir * ca).b;

          vec3 bl = texture2D(tBloom, uv).rgb * 0.6 + texture2D(tBloom2, uv).rgb * 0.9;
          col += bl * uBloom;

          col *= uExposure;
          col = aces(col);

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
      taa.uBlend.value = this.hasPrev ? 0.86 : 0.0;
      this.blit(this.taaMat, this.accum[1 - this.accumIdx]);
      src = this.accum[1 - this.accumIdx].texture;
      this.accumIdx = 1 - this.accumIdx;
    }

    // 3) 泛光
    this.brightMat.uniforms.tSrc.value = src;
    this.brightMat.uniforms.uThreshold.value = params.bloomThreshold ?? 1.1;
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
    u.uExposure.value = params.exposure ?? 1.0;
    u.uBloom.value = params.bloom ?? 0.3;
    u.uVignette.value = params.vignette ?? 0.28;
    u.uGrain.value = params.grain ?? 0.022;
    u.uTime.value += params.dt ?? 0.016;
    this.blit(this.finalMat, null);

    this.prevVP.copy(this.curVP);
    this.hasPrev = true;
    this.frame++;
  }
}
