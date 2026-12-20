import * as THREE from '../vendor/three.module.min.js';
import * as T from './textures.js';

/* =====================================================================
   三平面世界坐标映射材质
   让所有建筑构件（不同尺寸的木板/石块/铁皮）纹理密度一致，
   不会出现拉伸、贴图错位或方块感
   ===================================================================== */

const cache = new Map();

function injectTriplanar(mat, tex, scale, normalStrength) {
  const U = {
    uTriMap: { value: tex.map },
    uTriNrm: { value: tex.normalMap },
    uTriRgh: { value: tex.roughnessMap },
    uTriScale: { value: scale },
    uTriNrmStr: { value: normalStrength },
  };
  mat.userData.uniforms = U;
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, U);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        varying vec3 vTpPos; varying vec3 vTpNrm;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        #ifdef USE_INSTANCING
          vec4 tpW = modelMatrix * instanceMatrix * vec4(transformed, 1.0);
          vTpNrm = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * objectNormal);
        #else
          vec4 tpW = modelMatrix * vec4(transformed, 1.0);
          vTpNrm = normalize(mat3(modelMatrix) * objectNormal);
        #endif
        vTpPos = tpW.xyz;`);

    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        varying vec3 vTpPos; varying vec3 vTpNrm;
        uniform sampler2D uTriMap, uTriNrm, uTriRgh;
        uniform float uTriScale, uTriNrmStr;
        vec4 tpBlend(vec3 n){ vec3 b = abs(n); b = pow(b, vec3(3.5)); return vec4(b / (b.x + b.y + b.z), 0.0); }
        vec4 tpMap(sampler2D t, vec3 p, vec3 n){
          vec4 w = tpBlend(n);
          vec4 cx = texture2D(t, p.zy * uTriScale);
          vec4 cy = texture2D(t, p.xz * uTriScale);
          vec4 cz = texture2D(t, p.xy * uTriScale);
          return cx * w.x + cy * w.y + cz * w.z;
        }`)
      .replace('#include <map_fragment>', `
        {
          vec4 tpC = tpMap(uTriMap, vTpPos, vTpNrm);
          diffuseColor.rgb *= tpC.rgb;
        }`)
      .replace('#include <roughnessmap_fragment>', `
        float roughnessFactor = roughness * tpMap(uTriRgh, vTpPos, vTpNrm).g;`)
      .replace('#include <normal_fragment_maps>', `
        {
          vec3 wn0 = normalize(vTpNrm);
          vec3 an = abs(wn0);
          vec2 nuv; vec3 Tg; vec3 Bg;
          if (an.y > an.x && an.y > an.z) { nuv = vTpPos.xz; Tg = vec3(1.0,0.0,0.0); Bg = vec3(0.0,0.0,1.0); }
          else if (an.x > an.z) { nuv = vTpPos.zy; Tg = vec3(0.0,0.0,1.0); Bg = vec3(0.0,1.0,0.0); }
          else { nuv = vTpPos.xy; Tg = vec3(1.0,0.0,0.0); Bg = vec3(0.0,1.0,0.0); }
          vec2 nt = texture2D(uTriNrm, nuv * uTriScale).xy * 2.0 - 1.0;
          vec3 wn = normalize(wn0 + (Tg * nt.x + Bg * nt.y) * uTriNrmStr);
          normal = normalize((viewMatrix * vec4(wn, 0.0)).xyz);
        }`);
  };
  mat.customProgramCacheKey = () => 'triplanar-v2-' + scale;
  return mat;
}

export function triMaterial(name, scale = 1.0, opts = {}) {
  const key = name + '|' + scale + '|' + JSON.stringify(opts);
  if (cache.has(key)) return cache.get(key);
  const tex = {
    woodRed: T.texWoodRed, woodGrey: T.texWoodGrey, woodFloor: T.texWoodFloor,
    stone: T.texStoneWall, plaster: T.texPlaster, roof: T.texMetalRoof,
    barkPine: T.texBarkPine, barkBirch: T.texBarkBirch, rock: T.texRock,
    hay: T.texHay, rust: T.texRust, mud: T.texMud,
  }[name]();
  const mat = new THREE.MeshStandardMaterial({
    color: opts.color ?? 0xffffff,
    metalness: opts.metalness ?? 0.0,
    roughness: opts.roughness ?? 1.0,
    side: opts.side ?? THREE.FrontSide,
    envMapIntensity: opts.envMapIntensity ?? 1.0,
    dithering: true,
  });
  if (opts.alphaTest) mat.alphaTest = opts.alphaTest;
  injectTriplanar(mat, tex, scale, opts.normalStrength ?? 1.0);
  cache.set(key, mat);
  return mat;
}

/** 需要精确 UV 的材质（树叶、芦苇、玻璃等） */
export function plainMaterial(name, opts = {}) {
  const key = 'plain|' + name + '|' + JSON.stringify(opts);
  if (cache.has(key)) return cache.get(key);
  const map = name === 'needles' ? T.texPineNeedles()
    : name === 'leaves' ? T.texAutumnLeaves()
      : name === 'leavesGreen' ? T.texGreenLeaves()
      : name === 'reeds' ? T.texReeds()
        : name === 'glass' ? T.texGlass().map
          : T.texWoodGrey().map;
  const mat = new THREE.MeshStandardMaterial({
    map,
    color: opts.color ?? 0xffffff,
    roughness: opts.roughness ?? 0.9,
    metalness: opts.metalness ?? 0.0,
    side: opts.side ?? THREE.FrontSide,
    transparent: !!opts.transparent,
    alphaTest: opts.alphaTest ?? 0,
    opacity: opts.opacity ?? 1.0,
    depthWrite: opts.depthWrite !== false,
    envMapIntensity: opts.envMapIntensity ?? 1.0,
  });
  cache.set(key, mat);
  return mat;
}
