// Caminhos dos arquivos de voz do navegador em /voice-assets/… (ver src/server/voiceAssets.ts e
// scripts/voice-assets.mjs). Cada caminho leva a versão do que contém. Um teste confere estas versões
// com o package-lock (kokoro-js, onnxruntime-web do transformers) e com o script que monta a pasta.

export const VOICE_ASSETS_BASE = '/voice-assets/';

/** Revisão do `onnx-community/Kokoro-82M-v1.0-ONNX` no Hugging Face (igual ao Dockerfile e ao script). */
export const KOKORO_REV = '1939ad2a8e416c0acfeecc08a694d14ef25f2231';
/** Versão do kokoro-js de onde as vozes foram copiadas. */
export const KOKORO_VOICES_VERSION = '1.2.1';
/** Versão do onnxruntime-web que o @huggingface/transformers usa (runtime JSEP/WebGPU). */
export const ORT_WEB_VERSION = '1.22.0-dev.20250409-89f8206ba4';

/** Pasta-base dos modelos para o `env.localModelPath` do transformers; o id do modelo é a revisão. */
export const KOKORO_MODEL_ROOT = `${VOICE_ASSETS_BASE}kokoro/`;
export const KOKORO_VOICES_DIR = `${VOICE_ASSETS_BASE}kokoro-voices/${KOKORO_VOICES_VERSION}/`;
export const ORT_WASM_DIR = `${VOICE_ASSETS_BASE}ort/${ORT_WEB_VERSION}/`;

/** URL fixa das vozes dentro do kokoro-js 1.2.1 (reescrita para KOKORO_VOICES_DIR no worker). */
export const HF_VOICES_PREFIX = 'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/voices/';

/** Nome de voz aceito na reescrita: só letras minúsculas e `_` (ex.: af_heart). */
const VOICE_NAME_RE = /^[a-z]{1,4}_[a-z]{1,16}$/;

/**
 * URL do nosso domínio para um pedido do kokoro-js, ou null se não for o de uma voz. Só a URL fixa das
 * vozes é reescrita; o resto segue como está (e a CSP barra qualquer outro host).
 */
export function rewriteVoiceUrl(url: string): string | null {
  if (!url.startsWith(HF_VOICES_PREFIX)) return null;
  const file = url.slice(HF_VOICES_PREFIX.length);
  const m = /^([^/?#]+)\.bin$/.exec(file);
  if (!m || !VOICE_NAME_RE.test(m[1])) return null;
  return `${KOKORO_VOICES_DIR}${m[1]}.bin`;
}
