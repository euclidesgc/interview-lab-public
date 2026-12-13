// Worker do Whisper no navegador: transcreve a fala do aluno com o whisper.cpp em WASM multithread
// (binding próprio, wasm/whisper/) e as MESMAS regras do servidor (src/shared/sttTranscript.ts): silêncio
// barrado antes, áudio arredondado para 16 bits como o WAV do servidor, passadas de idioma e escolha
// pela confiança, limpeza do texto. O prompt e a janela do encoder chegam da página (vêm do servidor).
//
// Tudo vem do próprio domínio (/voice-assets/whisper/…), sem mudar a CSP. O `mt` usa pthreads: os
// workers deles são o próprio whisper-wasm.mjs (mesma origem, com COEP), e só rodam com isolamento.
// O modelo fica no Cache Storage (URL imutável, por revisão): baixa na primeira vez, depois lê do disco.
// Um worker carrega um modelo só; para trocar de modelo ou liberar a memória, a página encerra o worker
// (a memória do wasm não encolhe). Nunca registra o texto transcrito.

import {
  createWhisperBinding,
  WHISPER_WASM_MODELS,
  whisperModelUrl,
  whisperWasmUrl,
  type WhisperBinding,
  type WhisperContextPtr,
  type WhisperWasmModule,
} from '../../../shared/whisperWasm';
import { decideTranscript, isSilentClip, quantizeLikeWav16, STT_SAMPLE_RATE } from '../../../shared/sttTranscript';
import { STT_MODEL_FILES } from '../sttPolicy';
import type { SttModel } from '../../../shared/sttTelemetry';
import type { WhisperEvent, WhisperLoaded, WhisperRequest, WhisperTranscript } from './whisperProtocol';

interface WorkerScope {
  postMessage(msg: WhisperEvent): void;
  addEventListener(type: 'message', cb: (e: MessageEvent<WhisperRequest>) => void): void;
  addEventListener(type: 'securitypolicyviolation', cb: (e: SecurityPolicyViolationEvent) => void): void;
  crossOriginIsolated: boolean;
  location: Location;
}
const scope = self as unknown as WorkerScope;
const post = (msg: WhisperEvent) => scope.postMessage(msg);

scope.addEventListener('securitypolicyviolation', (e) => post({ type: 'csp', directive: e.effectiveDirective, blocked: e.blockedURI }));

/** Nome do Cache Storage dos modelos. As chaves são as URLs (imutáveis); revisões velhas são apagadas. */
const CACHE_NAME = 'il-whisper-models';

let binding: WhisperBinding | null = null;
let ctx: WhisperContextPtr = 0;
let threads = 1;
let loading: Promise<WhisperLoaded> | null = null;
let chain: Promise<unknown> = Promise.resolve();

async function readBody(res: Response, expected: number, progress: boolean): Promise<Uint8Array> {
  const total = Number(res.headers.get('Content-Length')) || expected;
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const out = new Uint8Array(Math.max(total, expected));
  const reader = res.body.getReader();
  let loaded = 0;
  let lastPost = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (loaded + value.byteLength > out.byteLength) throw new Error('modelo maior que o esperado');
    out.set(value, loaded);
    loaded += value.byteLength;
    const now = performance.now();
    if (progress && now - lastPost > 250) {
      lastPost = now;
      post({ type: 'progress', loaded, total });
    }
  }
  if (progress) post({ type: 'progress', loaded, total });
  return loaded === out.byteLength ? out : out.subarray(0, loaded);
}

/** Bytes do modelo: do Cache Storage ou baixados (e guardados), conferidos pelo tamanho. */
async function modelBytes(model: SttModel): Promise<{ bytes: Uint8Array; cached: boolean }> {
  const file = STT_MODEL_FILES[model];
  const url = new URL(whisperModelUrl(file), scope.location.origin).href;
  const expected = WHISPER_WASM_MODELS[file].bytes;
  let cache: Cache | null = null;
  try {
    cache = await caches.open(CACHE_NAME);
  } catch {
    cache = null; // sem Cache Storage (modo privado, cota): baixa sempre
  }
  if (cache) {
    // Revisões antigas dos modelos (outra URL) só ocupam disco.
    const current = new Set(Object.values(STT_MODEL_FILES).map((f) => new URL(whisperModelUrl(f), scope.location.origin).href));
    for (const req of await cache.keys().catch(() => [] as readonly Request[])) {
      if (!current.has(req.url)) void cache.delete(req).catch(() => {});
    }
    const hit = await cache.match(url).catch(() => undefined);
    if (hit) {
      const bytes = await readBody(hit, expected, false).catch(() => null);
      if (bytes && bytes.byteLength === expected) return { bytes, cached: true };
      await cache.delete(url).catch(() => false); // incompleto ou corrompido: baixa de novo
    }
  }
  // `no-store`: o Cache Storage já guarda; o cache HTTP guardaria uma segunda cópia de 190 MB.
  const res = await fetch(url, { cache: 'no-store', credentials: 'same-origin' });
  if (!res.ok) throw new Error(`modelo: HTTP ${res.status}`);
  const bytes = await readBody(res, expected, true);
  if (bytes.byteLength !== expected) throw new Error(`modelo com ${bytes.byteLength} bytes (esperado ${expected})`);
  if (cache) await cache.put(url, new Response(bytes as Uint8Array<ArrayBuffer>, { headers: { 'Content-Type': 'application/octet-stream' } })).catch(() => {});
  return { bytes, cached: false };
}

async function load(model: SttModel, wanted: number, fault: boolean): Promise<WhisperLoaded> {
  const t0 = performance.now();
  if (fault) throw new Error('falha injetada na carga (dev)');
  if (!scope.crossOriginIsolated) throw new Error('sem isolamento (COOP/COEP): o Whisper multithread não roda');
  const moduleUrl = new URL(whisperWasmUrl('mt'), scope.location.origin).href;
  const [{ default: createModule }, { bytes, cached }] = await Promise.all([
    import(/* @vite-ignore */ moduleUrl) as Promise<{ default: (o: object) => Promise<WhisperWasmModule> }>,
    modelBytes(model),
  ]);
  // print/printErr mudos: o whisper.cpp escreve tempos e, em alguns caminhos, texto.
  const b = createWhisperBinding(await createModule({ print: () => {}, printErr: () => {} }));
  ctx = b.load(bytes);
  binding = b;
  threads = Math.max(1, Math.min(wanted, b.maxThreads()));
  return { loadMs: Math.round(performance.now() - t0), cached, threads, crossOriginIsolated: scope.crossOriginIsolated };
}

function ensureLoaded(model: SttModel, wanted: number, fault: boolean): Promise<WhisperLoaded> {
  loading ??= load(model, wanted, fault).catch((e: unknown) => {
    loading = null;
    throw e;
  });
  return loading;
}

function ready(): WhisperBinding {
  if (!binding || !ctx) throw new Error('modelo não carregado');
  return binding;
}

async function warm(pcm: Float32Array, audioCtx: number): Promise<WhisperTranscript> {
  const b = ready();
  const t0 = performance.now();
  b.transcribe(ctx, quantizeLikeWav16(pcm), { language: 'en', prompt: '', threads, audioCtx });
  return { text: '', language: 'en', passes: 1, ms: Math.round(performance.now() - t0), threads };
}

async function transcribe(pcm: Float32Array, prompt: string, audioCtx: number, fault: 'error' | 'hang' | 'empty' | undefined): Promise<WhisperTranscript> {
  const b = ready();
  const t0 = performance.now();
  const ms = () => Math.round(performance.now() - t0);
  if (fault === 'error') throw new Error('falha injetada na transcrição (dev)');
  if (fault === 'hang') await new Promise(() => {});
  if (isSilentClip(pcm, STT_SAMPLE_RATE)) return { text: '', language: null, passes: 0, ms: ms(), threads };
  const audio = quantizeLikeWav16(pcm);
  const r = await decideTranscript(async (language) => b.transcribe(ctx, audio, { language, prompt, threads, audioCtx }));
  if (fault === 'empty') return { text: '', language: r.language, passes: r.passes, ms: ms(), threads };
  return { text: r.text, language: r.language, passes: r.passes, ms: ms(), threads };
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Uma transcrição por vez (o whisper_full bloqueia o worker; as threads são do pool do wasm). */
function enqueue(id: number, job: () => Promise<WhisperTranscript>) {
  chain = chain.then(async () => {
    try {
      post({ type: 'result', id, ok: true, value: await job() });
    } catch (e) {
      post({ type: 'result', id, ok: false, error: errorText(e) });
    }
  });
}

scope.addEventListener('message', ({ data: msg }) => {
  switch (msg.type) {
    case 'load':
      ensureLoaded(msg.model, msg.threads, Boolean(msg.fault)).then(
        (value) => post({ type: 'result', id: msg.id, ok: true, value }),
        (e: unknown) => post({ type: 'result', id: msg.id, ok: false, error: errorText(e) }),
      );
      break;
    case 'warm':
      enqueue(msg.id, () => warm(msg.pcm, msg.audioCtx));
      break;
    case 'transcribe':
      enqueue(msg.id, () => transcribe(msg.pcm, msg.prompt, msg.audioCtx, msg.fault));
      break;
  }
});
