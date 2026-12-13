// Página de captura dos retratos (scripts/avatar-portraits.mjs). Monta cada VRM como o quadro da
// chamada (src/renderer/src/avatar/AvatarRig.ts) faz no estado "idle", sem animação: mesma câmera,
// mesmas luzes, mesma pose de repouso e o mesmo enquadramento de busto. O fundo é o gradiente do
// `.interviewer-tile` (styles.css), porque no app o canvas é transparente sobre ele.
//
// Não importa o AvatarRig (ele puxa a voz, o lip sync e os observadores do DOM): os trechos abaixo são
// cópias. Mudou o rig (luz, pose, frameShot)? Atualize aqui e rode `npm run avatar-portraits`.

import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils, type VRM, type VRMHumanBoneName } from '@pixiv/three-vrm';
import { AVATARS, isAvatarId } from '../../src/shared/avatars';

/** Igual ao AvatarRig. */
const FOV = 22;
const DEFAULT_ARM_DOWN = 1.22;
/** Pose "idle" do AvatarRig (sem balanço, piscada nem sacadas). */
const IDLE = { happy: 0.04, relaxed: 0.1 };
/** Fundo do `.interviewer-tile`: radial-gradient(120% 90% at 50% 35%, #1f3540 0%, var(--night-2) 70%). */
const BG = { inner: '#1f3540', outer: '#17242c', rx: 1.2, ry: 0.9, cx: 0.5, cy: 0.35, stop: 0.7 };

async function loadVrm(file: string): Promise<VRM> {
  const res = await fetch(`/avatar/${file}`);
  if (!res.ok) throw new Error(`${file}: HTTP ${res.status}`);
  const loader = new GLTFLoader();
  loader.register((parser) => new VRMLoaderPlugin(parser));
  // parseAsync só resolve com as texturas (MToon) já decodificadas.
  const gltf = await loader.parseAsync(await res.arrayBuffer(), '');
  const vrm = gltf.userData.vrm as VRM | undefined;
  if (!vrm) throw new Error(`${file}: sem extensão VRM`);
  // Mesmos passos do loadVrm.ts.
  VRMUtils.removeUnnecessaryVertices(gltf.scene);
  VRMUtils.combineSkeletons(gltf.scene);
  VRMUtils.rotateVRM0(vrm);
  vrm.scene.traverse((o) => {
    o.frustumCulled = false;
  });
  return vrm;
}

/** Pose de repouso do AvatarRig (applyRestPose). */
function applyRestPose(vrm: VRM, armDown: number) {
  const b = (n: VRMHumanBoneName) => vrm.humanoid.getNormalizedBoneNode(n);
  b('leftUpperArm')?.rotation.set(0, 0, armDown);
  b('rightUpperArm')?.rotation.set(0, 0, -armDown);
  b('leftLowerArm')?.rotation.set(0, -0.32, 0);
  b('rightLowerArm')?.rotation.set(0, 0.32, 0);
  b('leftHand')?.rotation.set(0, 0, 0.08);
  b('rightHand')?.rotation.set(0, 0, -0.08);
}

/**
 * Reduz a cor do personagem a `bits` por canal (o fundo fica intacto, sem faixas no gradiente): o PNG
 * de textura realista cai de ~280 KB para ~170 KB com 5 bits, sem faixas visíveis no rosto.
 */
function posterize(ctx: CanvasRenderingContext2D, layer: HTMLCanvasElement, bits: number) {
  if (bits >= 8) return;
  const { width, height } = layer;
  const l = document.createElement('canvas');
  l.width = width;
  l.height = height;
  const lctx = l.getContext('2d')!;
  lctx.drawImage(layer, 0, 0);
  const alpha = lctx.getImageData(0, 0, width, height).data;
  const img = ctx.getImageData(0, 0, width, height);
  const d = img.data;
  const step = 1 << (8 - bits);
  for (let i = 0; i < d.length; i += 4) {
    if (alpha[i + 3] === 0) continue;
    for (let c = 0; c < 3; c++) d[i + c] = Math.min(255, Math.round(d[i + c] / step) * step);
  }
  ctx.putImageData(img, 0, 0);
}

const hex = (c: string) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));

/**
 * Gradiente do fundo pixel a pixel. O createRadialGradient do canvas tem dithering (ruído), que o PNG
 * não comprime: só o fundo passaria de 200 KB.
 */
function paintBackground(ctx: CanvasRenderingContext2D, width: number, height: number) {
  const img = ctx.createImageData(width, height);
  const a = hex(BG.inner);
  const b = hex(BG.outer);
  const cx = BG.cx * width;
  const cy = BG.cy * height;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const r = Math.hypot((x + 0.5 - cx) / (BG.rx * width), (y + 0.5 - cy) / (BG.ry * height));
      const t = Math.min(1, r / BG.stop);
      const i = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) img.data[i + c] = Math.round(a[c] + (b[c] - a[c]) * t);
      img.data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
}

async function capture(id: string, width: number, height: number, bits = 8) {
  if (!isAvatarId(id)) throw new Error(`avatar desconhecido: ${id}`);
  const entry = AVATARS[id];
  const tweaks = entry.rig ?? {};

  const canvas = document.createElement('canvas');
  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setSize(width, height, false);
  renderer.setClearColor(0x000000, 0);

  const vrm = await loadVrm(entry.file);
  const scene = new THREE.Scene();
  scene.add(vrm.scene);
  // Luzes do AvatarRig.setup.
  const key = new THREE.DirectionalLight(0xfff4ea, 1.9);
  key.position.set(-0.6, 1.9, 2.2);
  const fill = new THREE.DirectionalLight(0xcfe6ff, 0.5);
  fill.position.set(1.2, 1.2, 1.5);
  const rim = new THREE.DirectionalLight(0x9fe3d8, 1.2);
  rim.position.set(0.4, 2.0, -2.0);
  scene.add(key, fill, rim, new THREE.AmbientLight(0xffffff, 0.4));

  // Medida da cabeça com os braços abaixados, como no setup do rig.
  applyRestPose(vrm, tweaks.armDown ?? DEFAULT_ARM_DOWN);
  vrm.update(0);
  vrm.scene.updateMatrixWorld(true);
  const headPos = new THREE.Vector3(0, 1.4, 0);
  vrm.humanoid.getRawBoneNode('head')?.getWorldPosition(headPos);
  const box = new THREE.Box3().setFromObject(vrm.scene);
  const hh = Number.isFinite(box.max.y) ? THREE.MathUtils.clamp(box.max.y - headPos.y, 0.12, 0.45) : 0.24;

  // frameShot do rig, sem mudança.
  const camera = new THREE.PerspectiveCamera(FOV, width / height, 0.1, 20);
  const off = tweaks.frameOffsetY ?? 0;
  const top = headPos.y + hh * 1.3 + off;
  const bottom = headPos.y - hh * 1.6 + off;
  const halfW = hh * 1.4;
  const halfH = Math.max((top - bottom) / 2, halfW / camera.aspect);
  const centerY = (top + bottom) / 2 + (halfH - (top - bottom) / 2) * 0.5;
  const dist = halfH / Math.tan(THREE.MathUtils.degToRad(FOV / 2));
  camera.position.set(headPos.x, centerY, headPos.z + dist);
  camera.lookAt(headPos.x, centerY, headPos.z);
  camera.updateProjectionMatrix();

  // Contato visual: o alvo do olhar fica na câmera (desvio zero do rig).
  const gaze = new THREE.Object3D();
  gaze.position.copy(camera.position);
  scene.add(gaze);
  gaze.updateMatrixWorld();
  if (vrm.lookAt) {
    vrm.lookAt.target = gaze;
    vrm.lookAt.autoUpdate = true;
  }
  const em = vrm.expressionManager;
  em?.setValue('happy', IDLE.happy);
  em?.setValue('relaxed', IDLE.relaxed);
  em?.setValue('blink', 0);

  // Dois segundos de simulação para cabelo e roupa (spring bones) assentarem depois de abaixar os braços.
  for (let i = 0; i < 120; i++) {
    applyRestPose(vrm, tweaks.armDown ?? DEFAULT_ARM_DOWN);
    vrm.update(1 / 60);
  }
  renderer.render(scene, camera);

  // Compõe sobre o gradiente do quadro.
  const out = document.createElement('canvas');
  out.width = width;
  out.height = height;
  const ctx = out.getContext('2d')!;
  paintBackground(ctx, width, height);
  ctx.drawImage(canvas, 0, 0);
  posterize(ctx, canvas, bits);
  const dataUrl = out.toDataURL('image/png');
  const gl = renderer.getContext();
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  const gpu = String(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));

  VRMUtils.deepDispose(vrm.scene);
  renderer.dispose();
  renderer.forceContextLoss();
  return {
    dataUrl,
    gpu,
    headHeight: Number(hh.toFixed(3)),
    head: headPos.toArray().map((v) => Number(v.toFixed(3))),
    camera: camera.position.toArray().map((v) => Number(v.toFixed(3))),
  };
}

(window as unknown as { __portraits: unknown }).__portraits = { ready: true, capture };
