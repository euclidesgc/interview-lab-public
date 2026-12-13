// Carrega o VRM de um personagem: bytes pelo IPC (guardados por id para a próxima montagem) e
// montagem com o GLTFLoader + VRMLoaderPlugin. Nada aqui lança para fora: falhas viram `null` com o motivo.

import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils, type VRM } from '@pixiv/three-vrm';
import type { AvatarRigTweaks } from '../../../shared/types';

interface ModelBytes {
  id: string;
  bytes: ArrayBuffer;
  rig: AvatarRigTweaks;
}

const cache = new Map<string, Promise<ModelBytes | null>>();

/**
 * Bytes do modelo (5 a 15 MB), por id pedido ('' = o padrão). O pedido fica guardado: remontar a
 * chamada (StrictMode, sair e voltar) não lê o arquivo de novo. Falha ou arquivo ausente não fica
 * guardado (dá para pôr o arquivo depois).
 */
function modelBytes(id: string | undefined): Promise<ModelBytes | null> {
  const key = id ?? '';
  let job = cache.get(key);
  if (!job) {
    job = window.api.avatar
      .load(id)
      .then((m) =>
        m
          ? {
              id: m.id,
              rig: m.rig ?? {},
              bytes: m.bytes.buffer.slice(m.bytes.byteOffset, m.bytes.byteOffset + m.bytes.byteLength) as ArrayBuffer,
            }
          : null,
      )
      .catch(() => null)
      .then((m) => {
        if (!m) cache.delete(key);
        return m;
      });
    cache.set(key, job);
  }
  return job;
}

/**
 * Baixa os bytes de um modelo para a próxima montagem, sem montá-lo. Na etapa 0, ter os bytes
 * prontos tirou ~480 ms da montagem do segundo avatar; ler o VRM antes quase não mudou nada (o
 * travamento é o contexto WebGL, o envio à GPU e os shaders), por isso só os bytes.
 */
export function preloadAvatarModel(id: string | undefined): Promise<boolean> {
  return modelBytes(id).then((m) => m !== null);
}

/** `preloadAvatarModel` quando o navegador estiver ocioso (sem `requestIdleCallback`, um pouco depois). */
export function preloadAvatarModelWhenIdle(id: string | undefined) {
  const run = () => void preloadAvatarModel(id);
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(run, { timeout: 5000 });
  else window.setTimeout(run, 1000);
}

export type LoadResult =
  | { vrm: VRM; id: string; rig: AvatarRigTweaks }
  | { vrm: null; reason: 'no-model' | 'parse-error' };

export async function loadAvatarVrm(id: string | undefined): Promise<LoadResult> {
  const model = await modelBytes(id);
  if (!model) return { vrm: null, reason: 'no-model' };
  const loader = new GLTFLoader();
  loader.register((parser) => new VRMLoaderPlugin(parser));
  try {
    const gltf = await loader.parseAsync(model.bytes, '');
    const vrm = gltf.userData.vrm as VRM | undefined;
    if (!vrm) {
      // glTF sem extensão VRM: libera o que foi montado.
      VRMUtils.deepDispose(gltf.scene);
      return { vrm: null, reason: 'parse-error' };
    }
    // Recomendações do three-vrm 3.x: menos vértices e um esqueleto só (mais leve por quadro).
    VRMUtils.removeUnnecessaryVertices(gltf.scene);
    VRMUtils.combineSkeletons(gltf.scene);
    // VRM 0.0 olha para -Z; gira para ficar de frente para a câmera (no-op em VRM 1.0).
    VRMUtils.rotateVRM0(vrm);
    vrm.scene.traverse((o) => {
      // O enquadramento é bem fechado (busto): sem isso partes da malha com skin somem na borda.
      o.frustumCulled = false;
    });
    return { vrm, id: model.id, rig: model.rig };
  } catch (e) {
    console.warn('[avatar] não foi possível montar o VRM:', e);
    return { vrm: null, reason: 'parse-error' };
  }
}
