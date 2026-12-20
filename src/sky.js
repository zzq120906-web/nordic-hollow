import * as THREE from '../vendor/three.module.min.js';

/* =====================================================================
   大气 / 天空 / 太阳 / 天气
   ===================================================================== */

/** 共享的 GLSL 天空模型（天空穹、水面反射、雾色、环境贴图都使用同一函数） */
export const SKY_GLSL = /* glsl */`
#ifndef SKY_LIB
#define SKY_LIB
float h21(vec2 p){ p = fract(p*vec2(123.34,456.21)); p += dot(p, p+45.32); return fract(p.x*p.y); }
float vnoise(vec2 p){
  vec2 i = floor(p), f = fract(p);
  f = f*f*(3.0-2.0*f);
  float a = h21(i), b = h21(i+vec2(1.0,0.0)), c = h21(i+vec2(0.0,1.0)), d = h21(i+vec2(1.0,1.0));
  return mix(mix(a,b,f.x), mix(c,d,f.x), f.y);
}
float fbm2(vec2 p){
  float s = 0.0, a = 0.5;
  for(int i=0;i<5;i++){ s += a*vnoise(p); p = p*2.03 + vec2(11.3,7.7); a *= 0.5; }
  return s;
}

uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform vec3 uGround;
uniform float uCloud;      // 云量 0..1
uniform float uHaze;       // 大气浑浊/近地面雾

vec3 skyRadiance(vec3 dir, vec3 sunDir, vec3 zenith, vec3 horizon, vec3 ground, vec3 sunCol, float cloud, float haze){
  float y = dir.y;
  float up = clamp(y, 0.0, 1.0);
  float t = pow(1.0 - up, 2.6);
  vec3 col = mix(zenith, horizon, t);
  // 地平线附近的雾霾堆积
  col = mix(col, horizon * (1.0 + haze*0.15), smoothstep(0.22, 0.0, y) * 0.55 * (0.5+haze));
  // 太阳
  float sd = max(dot(dir, sunDir), 0.0);
  float disk = smoothstep(0.99975, 0.99995, sd);
  col += sunCol * (pow(sd, 6.0) * 0.05 + pow(sd, 90.0) * 0.10 + disk * 22.0);
  // 云层（天空平面投影）
  if (y > 0.02) {
    vec2 uv = dir.xz / (max(y, 0.0) + 0.22) * 0.45;
    float n = fbm2(uv * 1.1 + vec2(3.2, 1.7));
    float n2 = fbm2(uv * 2.6 - vec2(5.1, 2.3));
    float cover = smoothstep(0.52 - cloud*0.42, 0.86 - cloud*0.30, n * 0.72 + n2 * 0.28);
    float shade = 0.55 + 0.45 * smoothstep(0.30, 0.75, n2);
    vec3 cLit = mix(uHorizon * 0.85, uZenith * 1.35 + sunCol * 0.22, 0.55) * shade;
    vec3 cDark = mix(uHorizon * 0.55, uZenith * 0.75, 0.4);
    vec3 cloudCol = mix(cDark, cLit, smoothstep(0.0, 0.7, n));
    // 太阳附近的云缘透光
    cloudCol += sunCol * pow(sd, 12.0) * 0.35 * (1.0 - cover);
    float fade = smoothstep(0.03, 0.22, y);
    col = mix(col, cloudCol, cover * fade * 0.92);
  }
  // 地平线以下：地面反照
  col = mix(col, ground, smoothstep(0.0, -0.10, y));
  return col;
}
vec3 skySample(vec3 dir){
  return skyRadiance(dir, uSunDir, uZenith, uHorizon, uGround, uSunColor, uCloud, uHaze);
}
#endif
`;

const WEATHERS = {
  clear: {
    label: '晴间多云',
    sunColor: new THREE.Color(1.0, 0.94, 0.84),
    sunIntensity: 4.7,
    zenith: new THREE.Color(0.085, 0.215, 0.55),
    horizon: new THREE.Color(0.72, 0.80, 0.90),
    ground: new THREE.Color(0.11, 0.115, 0.10),
    cloud: 0.34,
    haze: 0.12,
    fogDensity: 0.0032,
    fogColor: new THREE.Color(0.68, 0.76, 0.88),
    envIntensity: 1.15,
    wetness: 0.25,
    wind: 1.0,
    rain: 0.0,
    exposure: 1.12,
  },
  overcast: {
    label: '阴天',
    sunColor: new THREE.Color(0.86, 0.90, 1.0),
    sunIntensity: 1.35,
    zenith: new THREE.Color(0.30, 0.375, 0.46),
    horizon: new THREE.Color(0.63, 0.67, 0.71),
    ground: new THREE.Color(0.10, 0.105, 0.095),
    cloud: 0.94,
    haze: 0.42,
    fogDensity: 0.0042,
    fogColor: new THREE.Color(0.62, 0.665, 0.70),
    envIntensity: 1.05,
    wetness: 0.62,
    wind: 1.5,
    rain: 0.0,
    exposure: 1.12,
  },
  fog: {
    label: '浓雾',
    sunColor: new THREE.Color(0.80, 0.86, 0.95),
    sunIntensity: 0.85,
    zenith: new THREE.Color(0.42, 0.47, 0.53),
    horizon: new THREE.Color(0.70, 0.73, 0.76),
    ground: new THREE.Color(0.10, 0.10, 0.10),
    cloud: 1.0,
    haze: 0.95,
    fogDensity: 0.0085,
    fogColor: new THREE.Color(0.70, 0.735, 0.765),
    envIntensity: 0.9,
    wetness: 0.8,
    wind: 0.5,
    rain: 0.0,
    exposure: 1.18,
  },
  rain: {
    label: '小雨',
    sunColor: new THREE.Color(0.74, 0.80, 0.92),
    sunIntensity: 0.7,
    zenith: new THREE.Color(0.24, 0.285, 0.35),
    horizon: new THREE.Color(0.52, 0.565, 0.62),
    ground: new THREE.Color(0.085, 0.09, 0.085),
    cloud: 1.0,
    haze: 0.62,
    fogDensity: 0.0062,
    fogColor: new THREE.Color(0.55, 0.59, 0.635),
    envIntensity: 0.85,
    wetness: 1.0,
    wind: 2.2,
    rain: 1.0,
    exposure: 1.22,
  },
};

export class SkySystem {
  constructor(renderer, scene, quality) {
    this.renderer = renderer;
    this.scene = scene;
    this.quality = quality;
    this.current = 'clear';
    this.transition = 1;

    // ---- 共享 uniform ----
    this.uniforms = {
      uSunDir: { value: new THREE.Vector3(0.42, 0.30, 0.85).normalize() },
      uSunColor: { value: new THREE.Color(1, 0.95, 0.86) },
      uZenith: { value: new THREE.Color(0.30, 0.37, 0.46) },
      uHorizon: { value: new THREE.Color(0.63, 0.67, 0.71) },
      uGround: { value: new THREE.Color(0.10, 0.10, 0.10) },
      uCloud: { value: 0.9 },
      uHaze: { value: 0.4 },
    };

    // ---- 天空穹 ----
    const skyGeo = new THREE.SphereGeometry(900, 48, 32);
    this.skyMat = new THREE.ShaderMaterial({
      uniforms: Object.assign({}, this.uniforms),
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      vertexShader: /* glsl */`
        varying vec3 vDir;
        void main(){
          vDir = normalize(position);
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * mv;
          gl_Position.z = gl_Position.w; // 永远在最远
        }`,
      fragmentShader: SKY_GLSL + /* glsl */`
        varying vec3 vDir;
        void main(){
          vec3 d = normalize(vDir);
          vec3 c = skySample(d);
          gl_FragColor = vec4(c, 1.0);
        }`,
    });
    this.skyMat.uniforms = this.uniforms;
    this.skyMesh = new THREE.Mesh(skyGeo, this.skyMat);
    this.skyMesh.frustumCulled = false;
    this.skyMesh.renderOrder = -1000;
    scene.add(this.skyMesh);

    // ---- 太阳 ----
    this.sun = new THREE.DirectionalLight(0xfff0dd, 3.0);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(quality.shadowSize, quality.shadowSize);
    this.sun.shadow.camera.near = 1;
    this.sun.shadow.camera.far = 240;
    this.sun.shadow.bias = -0.0006;
    this.sun.shadow.normalBias = 0.045;
    this.sun.shadow.blurSamples = 12;
    this.sun.shadow.radius = 2.5;
    scene.add(this.sun);
    scene.add(this.sun.target);

    // ---- 环境补光 ----
    this.hemi = new THREE.HemisphereLight(0x9fb4c8, 0x2b2a24, 0.35);
    scene.add(this.hemi);

    // ---- 雾 ----
    this.fog = new THREE.FogExp2(0x9aa4ae, 0.0085);
    scene.fog = this.fog;

    // ---- 环境贴图 ----
    this.pmrem = new THREE.PMREMGenerator(renderer);
    this.pmrem.compileEquirectangularShader();
    this.envTarget = null;
    this.envDirty = true;

    this.state = { ...WEATHERS.clear };
    this.target = { ...WEATHERS.clear };
    this._tmpColor = new THREE.Color();
    this.applyWeather('clear', true);
  }

  get weatherLabel() { return WEATHERS[this.current].label; }

  applyWeather(name, instant = false) {
    if (!WEATHERS[name]) return;
    this.current = name;
    this.target = { ...WEATHERS[name] };
    if (instant) {
      this.state = {
        ...this.target,
        sunColor: this.target.sunColor.clone(),
        zenith: this.target.zenith.clone(),
        horizon: this.target.horizon.clone(),
        ground: this.target.ground.clone(),
        fogColor: this.target.fogColor.clone(),
      };
      this.envDirty = true;
      this._writeUniforms();
    }
  }

  _writeUniforms() {
    const s = this.state;
    this.uniforms.uSunColor.value.copy(s.sunColor).multiplyScalar(1.0);
    this.uniforms.uZenith.value.copy(s.zenith);
    this.uniforms.uHorizon.value.copy(s.horizon);
    this.uniforms.uGround.value.copy(s.ground);
    this.uniforms.uCloud.value = s.cloud;
    this.uniforms.uHaze.value = s.haze;
    this.sun.color.copy(s.sunColor);
    this.sun.intensity = s.sunIntensity;
    this.fog.color.copy(s.fogColor);
    this.fog.density = s.fogDensity;
    this.hemi.intensity = 0.12 + s.envIntensity * 0.28;
    this.hemi.color.copy(s.zenith).lerp(new THREE.Color(1, 1, 1), 0.55);
    this.hemi.groundColor.copy(s.ground).multiplyScalar(2.2);
  }

  /** 每帧：天气渐变 + 太阳跟随玩家 */
  update(dt, playerPos) {
    const s = this.state, t = this.target;
    const k = Math.min(1, dt * 0.55);
    s.sunIntensity += (t.sunIntensity - s.sunIntensity) * k;
    s.cloud += (t.cloud - s.cloud) * k;
    s.haze += (t.haze - s.haze) * k;
    s.fogDensity += (t.fogDensity - s.fogDensity) * k;
    s.envIntensity += (t.envIntensity - s.envIntensity) * k;
    s.wetness += (t.wetness - s.wetness) * k;
    s.wind += (t.wind - s.wind) * k;
    s.rain += (t.rain - s.rain) * k;
    s.exposure += (t.exposure - s.exposure) * k;
    s.sunColor.lerp(t.sunColor, k);
    s.zenith.lerp(t.zenith, k);
    s.horizon.lerp(t.horizon, k);
    s.ground.lerp(t.ground, k);
    s.fogColor.lerp(t.fogColor, k);
    if (Math.abs(s.cloud - t.cloud) > 0.002) this.envDirty = true;
    else if (this.envDirty && Math.abs(s.cloud - t.cloud) < 0.002) {
      // 到达目标后刷新一次
      this.envDirty = false;
      this.refreshEnv();
    }

    this._writeUniforms();

    // 太阳方向（固定方位角，低角度北欧阳光）
    const el = 0.42 + 0.04 * Math.sin(performance.now() * 1e-5);
    const az = -2.28;
    const dir = new THREE.Vector3(Math.cos(az) * Math.cos(el), Math.sin(el), Math.sin(az) * Math.cos(el)).normalize();
    this.uniforms.uSunDir.value.copy(dir);

    if (playerPos) {
      // 阴影相机跟随玩家，保证近景阴影分辨率
      const c = this.sun.shadow.camera;
      const size = 48;
      c.left = -size; c.right = size; c.top = size; c.bottom = -size;
      c.updateProjectionMatrix();
      this.sun.target.position.set(playerPos.x, playerPos.y - 1, playerPos.z);
      this.sun.position.copy(this.sun.target.position).addScaledVector(dir, 120);
      this.sun.target.updateMatrixWorld();
      this.skyMesh.position.copy(playerPos);
    }
  }

  refreshEnv() {
    try {
      const pmrem = this.pmrem;
      // 用天空穹生成环境贴图
      const tmpScene = new THREE.Scene();
      const mesh = new THREE.Mesh(this.skyMesh.geometry, this.skyMat);
      mesh.frustumCulled = false;
      tmpScene.add(mesh);
      const rt = pmrem.fromScene(tmpScene, 0.0, 0.1, 1000);
      if (this.envTarget) this.envTarget.dispose();
      this.envTarget = rt;
      this.scene.environment = rt.texture;
      this.scene.environmentIntensity = this.state.envIntensity;
      mesh.material = this.skyMat;
    } catch (e) {
      console.warn('env refresh failed', e);
    }
  }

  get sunDirection() { return this.uniforms.uSunDir.value; }
  get wetness() { return this.state.wetness; }
  get wind() { return this.state.wind; }
  get rainAmount() { return this.state.rain; }
  get exposure() { return this.state.exposure; }
}


