// Transcrição no navegador: dono do worker do Whisper (whisper.worker.ts). Faz o teste do aquecimento
// (carga, uma transcrição curta para aquecer e uma medida, small e depois base se preciso) e transcreve
// as falas com prazo. Qualquer problema aqui só manda a fala ao servidor: nada disto aparece como erro
// para o aluno. Um modelo carregado por vez: trocar ou desistir encerra o worker (libera a memória).

import type { SttModel } from '../../../shared/sttTelemetry';
import { DEFAULT_AUDIO_CTX, STT_SAMPLE_RATE } from '../../../shared/sttTranscript';
import { probeOrder, probePassed, STT_TUNING, type SttFault, type SttModelProbe } from '../sttPolicy';
import type { WhisperEvent, WhisperLoaded, WhisperRequest, WhisperTranscript } from './whisperProtocol';
import probeWavUrl from './probe-speech.wav?url';

export type BrowserSttState = 'off' | 'loading' | 'probing' | 'ready' | 'disabled';

export interface BrowserSttView {
  state: BrowserSttState;
  /** Modelo no worker (carregando, testando ou pronto). */
  model: SttModel | null;
  threads: number | null;
  /** RTF medido no aquecimento do modelo pronto. */
  rtf: number | null;
  /** Bytes baixados do modelo (total 0 = desconhecido; zera quando vem do cache). */
  loaded: number;
  total: number;
}

class SttError extends Error {
  constructor(name: 'SttTimeoutError' | 'SttBusyError' | 'SttWorkerError', message: string) {
    super(message);
    this.name = name;
  }
}

type Pending = { resolve(v: WhisperLoaded | WhisperTranscript): void; reject(e: Error): void };

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, Pending>();
let view: BrowserSttView = { state: 'off', model: null, threads: null, rtf: null, loaded: 0, total: 0 };
const listeners = new Set<() => void>();
let failures = 0;
let busy = false;
let wantedThreads = 1;
let logFn: (m: string) => void = () => {};
let probeClip: Promise<Float32Array> | null = null;
let restarting: Promise<void> | null = null;

function setView(patch: Partial<BrowserSttView>) {
  view = { ...view, ...patch };
  for (const l of listeners) l();
}

export function browserSttView(): BrowserSttView {
  return view;
}

export function onBrowserStt(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** Registro de depuração do voice.tsx (sem texto falado). */
export function setBrowserSttLog(fn: (m: string) => void) {
  logFn = fn;
}

function rejectAll(reason: string) {
  for (const p of pending.values()) p.reject(new SttError('SttWorkerError', reason));
  pending.clear();
}

/** Encerra o worker: libera o modelo e a memória do wasm (que não encolhe com ww_free). */
function stopWorker(reason: string) {
  rejectAll(reason);
  worker?.terminate();
  worker = null;
  busy = false;
}

function startWorker(): Worker {
  stopWorker('worker substituído');
  const w = new Worker(new URL('./whisper.worker.ts', import.meta.url), { type: 'module', name: 'whisper' });
  w.onmessage = ({ data }: MessageEvent<WhisperEvent>) => {
    if (data.type === 'progress') {
      setView({ loaded: data.loaded, total: data.total });
      return;
    }
    if (data.type === 'csp') {
      logFn(`csp (whisper worker): ${data.directive} ${data.blocked}`);
      return;
    }
    const p = pending.get(data.id);
    if (!p) return; // prazo estourado: resposta ignorada
    pending.delete(data.id);
    if (data.ok) p.resolve(data.value);
    else p.reject(new Error(data.error));
  };
  w.onerror = (e) => {
    logFn(`whisper worker error: ${e.message || 'sem mensagem'}`);
    e.preventDefault();
    if (worker === w) stopWorker('o worker do Whisper parou');
  };
  w.onmessageerror = () => logFn('whisper worker: mensagem ilegível');
  worker = w;
  return w;
}

function request<T extends WhisperLoaded | WhisperTranscript>(msg: WhisperRequest, timeoutMs: number, transfer: Transferable[] = []): Promise<T> {
  const w = worker;
  if (!w) return Promise.reject(new SttError('SttWorkerError', 'sem worker'));
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!pending.delete(msg.id)) return;
      reject(new SttError('SttTimeoutError', `prazo de ${timeoutMs} ms`));
    }, timeoutMs);
    pending.set(msg.id, {
      resolve: (v) => {
        clearTimeout(timer);
        resolve(v as T);
      },
      reject: (e) => {
        clearTimeout(timer);
        reject(e);
      },
    });
    w.postMessage(msg, transfer);
  });
}

/** Fala do teste: "ask not what your country can do for you" (JFK, domínio público), 5 s em 16 kHz. */
function loadProbeClip(): Promise<Float32Array> {
  probeClip ??= fetch(probeWavUrl)
    .then((r) => {
      if (!r.ok) throw new Error(`clipe do teste: HTTP ${r.status}`);
      return r.arrayBuffer();
    })
    .then((buf) => {
      const pcm = new Int16Array(buf, 44); // WAV PCM 16 bits mono 16 kHz, cabeçalho de 44 bytes
      return Float32Array.from(pcm, (v) => v / 32768);
    });
  return probeClip;
}

function failureOf(e: unknown, stage: 'load' | 'probe'): Extract<SttModelProbe, { ok: false }>['failure'] {
  const name = (e as Error)?.name;
  if (name === 'SttTimeoutError') return stage === 'load' ? 'load_timeout' : 'probe_timeout';
  if (name === 'SttWorkerError') return 'worker_failed';
  return stage === 'load' ? 'load_failed' : 'probe_failed';
}

/** Carrega e aquece `model` num worker novo. Não mede. */
async function loadAndWarm(model: SttModel, fault: boolean): Promise<{ loaded: WhisperLoaded; warmMs: number }> {
  startWorker();
  setView({ state: 'loading', model, loaded: 0, total: 0 });
  const loaded = await request<WhisperLoaded>({ type: 'load', id: nextId++, model, threads: wantedThreads, fault }, STT_TUNING.loadTimeoutMs);
  setView({ threads: loaded.threads, loaded: 0, total: 0 });
  const clip = await loadProbeClip();
  const warmPcm = clip.slice(0, Math.round(STT_TUNING.warmSeconds * STT_SAMPLE_RATE));
  const warm = await request<WhisperTranscript>({ type: 'warm', id: nextId++, pcm: warmPcm, audioCtx: DEFAULT_AUDIO_CTX }, STT_TUNING.probeTimeoutMs, [warmPcm.buffer]);
  return { loaded, warmMs: warm.ms };
}

/** Testa um modelo: carga, aquecimento e uma transcrição medida (pipeline inteira, prompt da dica). */
async function probeModel(model: SttModel, prompt: string, fault: SttFault | null): Promise<SttModelProbe> {
  let loadMs: number | null = null;
  let warmMs = 0;
  try {
    const r = await loadAndWarm(model, fault === 'load');
    loadMs = r.loaded.loadMs;
    warmMs = r.warmMs;
    logFn(
      `stt navegador: ${model} carregado em ${loadMs} ms (${r.loaded.cached ? 'cache' : 'download'}, ${r.loaded.threads} threads, ` +
        `coi=${r.loaded.crossOriginIsolated}); aquecimento ${warmMs} ms`,
    );
  } catch (e) {
    logFn(`stt navegador: carga/aquecimento do ${model} falhou (${(e as Error).message})`);
    return { model, ok: false, failure: loadMs === null ? failureOf(e, 'load') : failureOf(e, 'probe'), loadMs };
  }
  setView({ state: 'probing' });
  try {
    const clip = (await loadProbeClip()).slice();
    const audioS = clip.length / STT_SAMPLE_RATE;
    const r = await request<WhisperTranscript>(
      { type: 'transcribe', id: nextId++, pcm: clip, prompt, audioCtx: DEFAULT_AUDIO_CTX, fault: fault === 'probe' ? 'error' : undefined },
      STT_TUNING.probeTimeoutMs,
      [clip.buffer],
    );
    if (!STT_TUNING.probeExpect.test(r.text)) {
      logFn(`stt navegador: texto do teste não confere (${model}, ${r.text.length} chars, ${r.language ?? '-'})`);
      return { model, ok: false, failure: 'bad_text', loadMs };
    }
    if (fault === 'slow' && model === 'small') r.ms *= 10; // dev: simula uma máquina lenta
    logFn(`stt navegador: teste ${model} ${r.ms} ms para ${audioS.toFixed(1)} s (rtf ${(r.ms / 1000 / audioS).toFixed(3)}, ${r.passes} passada(s), ${r.language})`);
    return { model, ok: true, loadMs, warmMs, ms: r.ms, audioS, passes: r.passes };
  } catch (e) {
    logFn(`stt navegador: teste do ${model} falhou (${(e as Error).message})`);
    return { model, ok: false, failure: failureOf(e, 'probe'), loadMs };
  }
}

/**
 * Aquecimento (uma vez por página): testa o small e, se ele não passar (e `tryBase`), o base; o primeiro que passa
 * fica carregado. `forcedModel` (dev) testa só ele e aceita qualquer tempo. Nenhum passou: worker
 * encerrado. Nunca rejeita.
 */
export async function probeBrowserStt(o: {
  threads: number;
  prompt: string;
  forcedModel: SttModel | null;
  tryBase: boolean;
  fault: SttFault | null;
}): Promise<SttModelProbe[]> {
  wantedThreads = o.threads;
  const probes: SttModelProbe[] = [];
  for (const model of probeOrder(o.forcedModel, o.tryBase)) {
    const p = await probeModel(model, o.prompt, o.fault);
    probes.push(p);
    if (probePassed(p, o.forcedModel !== null)) {
      setView({ state: 'ready', model, rtf: p.ok ? p.ms / 1000 / p.audioS : null });
      return probes;
    }
    // Não passou: libera este modelo antes de testar o próximo (nunca dois carregados).
    stopWorker(`${model} não passou`);
  }
  disableBrowserStt('nenhum modelo passou no teste');
  return probes;
}

/** Desiste do navegador no resto da página e libera a memória. */
export function disableBrowserStt(why: string) {
  if (view.state === 'disabled') return;
  logFn(`stt no navegador desligado (${why})`);
  stopWorker('desligado');
  setView({ state: 'disabled', model: null, rtf: null, loaded: 0, total: 0 });
}

/** Modelo pronto (pode estar ocupado com outra fala: aí `browserTranscribe` rejeita com SttBusyError). */
export function browserSttReady(): boolean {
  return view.state === 'ready' && worker !== null;
}

/** Depois de um prazo estourado o worker fica preso no whisper_full: recomeça com o mesmo modelo. */
function restart() {
  const model = view.model;
  if (!model || restarting) return;
  const rtf = view.rtf;
  restarting = loadAndWarm(model, false)
    .then((r) => {
      logFn(`stt navegador: ${model} recarregado em ${r.loaded.loadMs} ms`);
      if (view.state !== 'disabled') setView({ state: 'ready', model, rtf });
    })
    .catch((e: unknown) => {
      logFn(`stt navegador: recarga falhou (${(e as Error).message})`);
      disableBrowserStt('recarga falhou');
    })
    .finally(() => {
      restarting = null;
    });
}

export interface BrowserSttResult extends WhisperTranscript {
  model: SttModel;
}

/**
 * Transcreve uma fala no navegador. O PCM é copiado (o original fica para a reserva no servidor).
 * Rejeita em erro, prazo estourado (SttTimeoutError) ou worker ocupado (SttBusyError).
 */
export async function browserTranscribe(
  pcm: Float32Array,
  o: { prompt: string; audioCtx: number; timeoutMs: number; fault?: 'error' | 'hang' | 'empty' },
): Promise<BrowserSttResult> {
  const model = view.model;
  if (view.state !== 'ready' || !model || !worker) throw new SttError('SttWorkerError', 'stt do navegador não está pronto');
  if (busy) throw new SttError('SttBusyError', 'worker ocupado');
  busy = true;
  const copy = pcm.slice();
  try {
    const r = await request<WhisperTranscript>(
      { type: 'transcribe', id: nextId++, pcm: copy, prompt: o.prompt, audioCtx: o.audioCtx, fault: o.fault },
      o.timeoutMs,
      [copy.buffer],
    );
    failures = 0;
    return { ...r, model };
  } catch (e) {
    if ((e as Error).name === 'SttTimeoutError') {
      // O whisper_full não tem como ser interrompido: encerra o worker e recarrega (do cache) em segundo plano.
      stopWorker('prazo estourado');
      setView({ state: 'loading' });
      restart();
    }
    if (++failures >= STT_TUNING.maxFailures) disableBrowserStt(`${failures} falhas seguidas`);
    throw e;
  } finally {
    busy = false;
  }
}
