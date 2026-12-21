import * as THREE from '../vendor/three.module.min.js';

/**
 * 平面镜反射（真实渲染一次镜像相机，供水面着色器做屏幕空间采样）
 * - 只渲染水面以上的几何：用斜近裁剪面把水面下方裁掉，避免岸下土块穿进反射
 * - 半/三分之一分辨率 + 隔帧更新：750 Ti 上也能稳住帧率
 */
export function createPlanarReflection(renderer, scene, waterY, opts = {}) {
  const scale = opts.scale ?? 0.38;
  const rt = new THREE.WebGLRenderTarget(4, 4, {
    type: THREE.HalfFloatType,
    format: THREE.RGBAFormat,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: true,
    stencilBuffer: false,
    generateMipmaps: false,
  });
  rt.texture.colorSpace = THREE.LinearSRGBColorSpace;

  const cam = new THREE.PerspectiveCamera();
  const normal = new THREE.Vector3(0, 1, 0);
  const reflPos = new THREE.Vector3(0, waterY, 0);
  const camWorld = new THREE.Vector3();
  const view = new THREE.Vector3();
  const target = new THREE.Vector3();
  const rot = new THREE.Matrix4();
  const plane = new THREE.Plane();
  const clip = new THREE.Vector4();
  const q = new THREE.Vector4();
  let ready = false;

  return {
    texture: rt.texture,
    get ready() { return ready; },
    setSize(w, h) {
      rt.setSize(Math.max(4, Math.round(w * scale)), Math.max(4, Math.round(h * scale)));
    },
    /** 渲染一帧反射。waterMesh 自身要临时隐藏，否则会照到自己 */
    update(camera, waterMesh, hideList) {
      camera.updateMatrixWorld();
      camWorld.setFromMatrixPosition(camera.matrixWorld);
      // 相机在水面以下时不更新（水下视角用不到镜面反射）
      if (camWorld.y < waterY + 0.02) return;

      view.subVectors(reflPos, camWorld);
      view.reflect(normal).negate().add(reflPos);

      rot.extractRotation(camera.matrixWorld);
      target.set(0, 0, -1).applyMatrix4(rot).add(camWorld);
      target.sub(reflPos).reflect(normal).negate().add(reflPos);

      cam.position.copy(view);
      cam.up.set(0, 1, 0).applyMatrix4(rot).reflect(normal);
      cam.lookAt(target);
      cam.near = camera.near;
      cam.far = camera.far;
      cam.updateMatrixWorld();
      cam.projectionMatrix.copy(camera.projectionMatrix);

      // 斜近裁剪面：把水面以下的几何彻底裁掉（Reflector 同款推导）
      plane.setFromNormalAndCoplanarPoint(normal, reflPos);
      plane.applyMatrix4(cam.matrixWorldInverse);
      clip.set(plane.normal.x, plane.normal.y, plane.normal.z, plane.constant);
      const pm = cam.projectionMatrix;
      q.x = (Math.sign(clip.x) + pm.elements[8]) / pm.elements[0];
      q.y = (Math.sign(clip.y) + pm.elements[9]) / pm.elements[5];
      q.z = -1.0;
      q.w = (1.0 + pm.elements[10]) / pm.elements[14];
      const s = 2.0 / (clip.x * q.x + clip.y * q.y + clip.z * q.z + clip.w * q.w);
      clip.multiplyScalar(s);
      pm.elements[2] = clip.x;
      pm.elements[6] = clip.y;
      pm.elements[10] = clip.z + 1.0;
      pm.elements[14] = clip.w;

      const prevTarget = renderer.getRenderTarget();
      const wasVisible = waterMesh ? waterMesh.visible : false;
      if (waterMesh) waterMesh.visible = false;
      // 反射pass 里的草/近景细节对倒影几乎无贡献，却是最大的三角面开销 → 临时隐藏
      const saved = [];
      if (hideList) {
        for (const o of hideList) {
          if (o && o.visible) { saved.push(o); o.visible = false; }
        }
      }
      // 反射不需要重算阴影贴图，沿用主 pass 的
      const prevShadowAuto = renderer.shadowMap.autoUpdate;
      renderer.shadowMap.autoUpdate = false;
      renderer.setRenderTarget(rt);
      renderer.clear();
      renderer.render(scene, cam);
      renderer.shadowMap.autoUpdate = prevShadowAuto;
      renderer.setRenderTarget(prevTarget);
      for (const o of saved) o.visible = true;
      if (waterMesh) waterMesh.visible = wasVisible;
      ready = true;
    },
  };
}
