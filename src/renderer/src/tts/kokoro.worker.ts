// Worker do Kokoro no navegador: a fala da entrevistadora (inglês) com kokoro-js 1.2.1, fp32 em WebGPU (no
// spike, fp16 e q8 em WebGPU geraram áudio quebrado; WASM fica perto do tempo real).
//
// Tudo vem do próprio domínio (/voice-assets/…), sem acesso externo (a CSP não mudou):
// - modelo e tokenizador: `env.localModelPath` + revisão como id do modelo; `allowRemoteModels = false`;
// - runtime: `wasmPaths` → /voice-assets/ort/<versão>/;
// - vozes: o kokoro-js 1.2.1 busca numa URL fixa do Hugging Face; o `fetch` deste worker reescreve essa
//   URL para /voice-assets/kokoro-voices/<versão>/<voz>.bin (e a CSP barraria o original de qualquer jeito).
//
// Uma síntese por vez (a GPU é uma só); pedidos na fila podem ser cancelados. O `tts.stream()` do
// kokoro-js não é usado: a página já manda uma frase por pedido, e com texto ele nunca termina (o
// splitter interno não é fechado). Se um dia for usado, crie o `TextSplitterStream`, `push`, `close` e
// passe o splitter. Nunca registra o texto falado.

import { env } from '@huggingface/transformers';
import { KokoroTTS } from 'kokoro-js';
import { chunkText, cleanForSpeech, joinChunks } from '../../../shared/speechText';
import { KOKORO_MODEL_ROOT, KOKORO_REV, ORT_WASM_DIR, rewriteVoiceUrl } from '../../../shared/voiceAssetPaths';
import type { KokoroAudio, KokoroEvent, KokoroRequest } from './kokoroProtocol';

interface WorkerScope {
  postMessage(msg: KokoroEvent, transfer?: Transferable[]): void;
  addEventListener(type: 'message', cb: (e: MessageEvent<KokoroRequest>) => void): void;
  addEventListener(type: 'securitypolicyviolation', cb: (e: SecurityPolicyViolationEvent) => void): void;
  fetch: typeof fetch;
}
const scope = self as unknown as WorkerScope;
const post = (msg: KokoroEvent, transfer: Transferable[] = []) => scope.postMessage(msg, transfer);

scope.addEventListener('securitypolicyviolation', (e) => post({ type: 'csp', directive: e.effectiveDirective, blocked: e.blockedURI }));

// Vozes: a URL fixa do Hugging Face vira a do nosso domínio. O resto passa direto.
const nativeFetch = scope.fetch.bind(scope);
scope.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const local = rewriteVoiceUrl(url);
  return nativeFetch(local ?? input, init);
};

let tts: KokoroTTS | null = null;
let loading: Promise<number> | null = null;
let chain: Promise<unknown> = Promise.resolve();
const cancelled = new Set<number>();

async function load(fault: boolean): Promise<number> {
  const t0 = performance.now();
  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  env.localModelPath = KOKORO_MODEL_ROOT;
  env.useBrowserCache = true; // o transformers guarda no Cache Storage ("transformers-cache")
  const onnx = env.backends.onnx;
  if (onnx.wasm) {
    onnx.wasm.wasmPaths = ORT_WASM_DIR;
    onnx.wasm.proxy = false;
  }
  if (fault) throw new Error('falha injetada na carga (dev)');
  const files = new Map<string, { loaded: number; total: number }>();
  let lastPost = 0;
  tts = await KokoroTTS.from_pretrained(KOKORO_REV, {
    dtype: 'fp32',
    device: 'webgpu',
    progress_callback: (p: { status: string; file?: string; loaded?: number; total?: number }) => {
      if (p.status !== 'progress' || !p.file) return;
      files.set(p.file, { loaded: p.loaded ?? 0, total: p.total ?? 0 });
      const now = performance.now();
      if (now - lastPost < 250) return;
      lastPost = now;
      let loaded = 0;
      let total = 0;
      for (const f of files.values()) {
        loaded += f.loaded;
        total += f.total;
      }
      post({ type: 'progress', loaded, total });
    },
  });
  return Math.round(performance.now() - t0);
}

function ensureLoaded(fault: boolean): Promise<number> {
  loading ??= load(fault).catch((e: unknown) => {
    loading = null;
    tts = null;
    throw e;
  });
  return loading;
}

async function speak(text: string, voice: string, speed: number, fault: 'error' | 'silent' | 'nan' | undefined): Promise<KokoroAudio> {
  if (!tts) throw new Error('modelo não carregado');
  const t0 = performance.now();
  if (fault === 'error') throw new Error('falha injetada na síntese (dev)');
  const parts: Float32Array[] = [];
  let sampleRate = 24_000;
  for (const chunk of chunkText(cleanForSpeech(text))) {
    const audio = await tts.generate(chunk, { voice: voice as 'af_heart', speed });
    sampleRate = audio.sampling_rate;
    parts.push(audio.audio);
  }
  const pcm = parts.length ? joinChunks(parts, sampleRate) : new Float32Array(0);
  if (fault === 'silent') pcm.fill(0);
  if (fault === 'nan') pcm.fill(Number.NaN, 0, Math.min(pcm.length, 4096));
  return { pcm, sampleRate, ms: Math.round(performance.now() - t0) };
}

async function speakPhonemes(chunks: string[], voice: string, fault: 'error' | 'silent' | undefined): Promise<KokoroAudio> {
  if (!tts) throw new Error('modelo não carregado');
  const t0 = performance.now();
  if (fault === 'error') throw new Error('falha injetada na síntese (dev)');
  const parts: Float32Array[] = [];
  let sampleRate = 24_000;
  for (const phonemes of chunks) {
    const { input_ids } = tts.tokenizer(phonemes, { truncation: true });
    const audio = await tts.generate_from_ids(input_ids, { voice: voice as 'af_heart' });
    sampleRate = audio.sampling_rate;
    parts.push(audio.audio);
  }
  const pcm = parts.length ? joinChunks(parts, sampleRate) : new Float32Array(0);
  if (fault === 'silent') pcm.fill(0);
  return { pcm, sampleRate, ms: Math.round(performance.now() - t0) };
}

/** A velocidade pedida, ou 1 se faltar ou não for um número razoável. */
function validSpeed(v: number | undefined): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0.5 && v <= 2 ? v : 1;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Roda um pedido na fila (uma síntese por vez); descartado se foi cancelado antes de começar. */
function enqueue(id: number, job: () => Promise<KokoroAudio>) {
  chain = chain.then(async () => {
    if (cancelled.delete(id)) {
      post({ type: 'result', id, ok: false, error: 'cancelado', cancelled: true });
      return;
    }
    try {
      const value = await job();
      post({ type: 'result', id, ok: true, value }, [value.pcm.buffer]);
    } catch (e) {
      post({ type: 'result', id, ok: false, error: errorText(e) });
    } finally {
      cancelled.delete(id); // cancelado depois de começar: a resposta já saiu
    }
  });
}

scope.addEventListener('message', ({ data: msg }) => {
  switch (msg.type) {
    case 'load':
      ensureLoaded(Boolean(msg.fault)).then(
        (loadMs) => post({ type: 'result', id: msg.id, ok: true, value: { loadMs } }),
        (e: unknown) => post({ type: 'result', id: msg.id, ok: false, error: errorText(e) }),
      );
      break;
    case 'speak':
      enqueue(msg.id, () => speak(msg.text, msg.voice, validSpeed(msg.speed), msg.fault));
      break;
    case 'speakPhonemes':
      enqueue(msg.id, () => speakPhonemes(msg.chunks, msg.voice, msg.fault));
      break;
    case 'cancel':
      for (const id of msg.ids) cancelled.add(id);
      break;
  }
});
