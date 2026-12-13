// Fala da entrevistadora no navegador: dono do worker do Kokoro (kokoro.worker.ts). Carrega o modelo, faz o
// teste do aquecimento (uma síntese de aquecimento dos shaders + uma medida, com o áudio conferido) e
// sintetiza frase a frase com prazo. Qualquer problema aqui só faz a fala voltar para o servidor: nada
// disto aparece como erro para o aluno.

import type { VoiceAudio } from '../../../shared/types';
import { checkAudio, sentenceTimeoutMs, TTS_TUNING, type TtsFault, type TtsProbeOutcome } from '../ttsPolicy';
import type { KokoroAudio, KokoroEvent, KokoroLoaded, KokoroRequest } from './kokoroProtocol';

export type BrowserTtsState = 'off' | 'loading' | 'probing' | 'ready' | 'failed' | 'disabled';

export interface BrowserTtsView {
  state: BrowserTtsState;
  /** Bytes baixados/lidos do cache na carga do modelo (total 0 = desconhecido). */
  loaded: number;
  total: number;
}

type Pending = { resolve(v: KokoroAudio | KokoroLoaded): void; reject(e: Error): void };

class TimeoutError extends Error {}

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, Pending>();
let view: BrowserTtsView = { state: 'off', loaded: 0, total: 0 };
const listeners = new Set<() => void>();
/** Falhas seguidas por voz. A coach (pt-BR) falhando não derruba a voz da entrevistadora. */
const failures = { sarah: 0, coach: 0 };
let initJob: Promise<TtsProbeOutcome> | null = null;
let logFn: (m: string) => void = () => {};
let workerDied = false;
/** Frases pedidas e ainda sem resposta (para cancelar quando a fala é interrompida). */
const inFlight = new Set<number>();

function setView(patch: Partial<BrowserTtsView>) {
  view = { ...view, ...patch };
  for (const l of listeners) l();
}

export function browserTtsView(): BrowserTtsView {
  return view;
}

export function onBrowserTts(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** Registro de depuração do voice.tsx (sem texto falado). */
export function setBrowserTtsLog(fn: (m: string) => void) {
  logFn = fn;
}

function fail(reason: string) {
  for (const p of pending.values()) p.reject(new Error(reason));
  pending.clear();
}

function ensureWorker(): Worker {
  if (worker) return worker;
  const w = new Worker(new URL('./kokoro.worker.ts', import.meta.url), { type: 'module', name: 'kokoro' });
  w.onmessage = ({ data }: MessageEvent<KokoroEvent>) => {
    if (data.type === 'progress') {
      setView({ loaded: data.loaded, total: data.total });
      return;
    }
    if (data.type === 'csp') {
      logFn(`csp (kokoro worker): ${data.directive} ${data.blocked}`);
      return;
    }
    const p = pending.get(data.id);
    if (!p) return; // prazo estourado ou cancelado: resposta ignorada
    pending.delete(data.id);
    if (data.ok) p.resolve(data.value);
    else p.reject(new Error(data.error));
  };
  w.onerror = (e) => {
    logFn(`kokoro worker error: ${e.message || 'sem mensagem'}`);
    e.preventDefault();
    workerDied = true;
    fail('o worker do Kokoro parou');
    disable('worker');
  };
  w.onmessageerror = () => logFn('kokoro worker: mensagem ilegível');
  worker = w;
  return w;
}

function request<T extends KokoroAudio | KokoroLoaded>(msg: KokoroRequest & { id: number }, timeoutMs: number): Promise<T> {
  const w = ensureWorker();
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!pending.delete(msg.id)) return;
      w.postMessage({ type: 'cancel', ids: [msg.id] } satisfies KokoroRequest);
      reject(new TimeoutError(`prazo de ${timeoutMs} ms`));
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
    w.postMessage(msg);
  });
}

/** Desiste do navegador no resto da página e libera a memória do modelo (centenas de MB). */
function disable(why: string) {
  if (view.state === 'disabled') return;
  logFn(`tts no navegador desligado (${why})`);
  setView({ state: 'disabled' });
  fail('desligado');
  worker?.terminate();
  worker = null;
}

/**
 * Carrega o modelo e mede (uma vez por página). Nunca rejeita: o resultado diz se deu certo.
 * `voice` = voz da entrevistadora do avatar atual (a mesma do teste e do turno). `fault` (dev) injeta falhas.
 */
export function initBrowserTts(voice: string, fault: TtsFault | null): Promise<TtsProbeOutcome> {
  initJob ??= (async (): Promise<TtsProbeOutcome> => {
    setView({ state: 'loading' });
    const t0 = performance.now();
    let loadMs: number | null = null;
    try {
      const r = await request<KokoroLoaded>({ type: 'load', id: nextId++, fault: fault === 'load' }, TTS_TUNING.loadTimeoutMs);
      loadMs = r.loadMs;
    } catch (e) {
      logFn(`tts navegador: carga falhou (${(e as Error).message})`);
      disable('carga');
      return { ok: false, failure: e instanceof TimeoutError ? 'load_timeout' : workerDied ? 'worker_failed' : 'load_failed', loadMs: null };
    }
    setView({ state: 'probing' });
    logFn(`tts navegador: modelo carregado em ${loadMs} ms (${Math.round(performance.now() - t0)} ms com a espera)`);
    try {
      const warm = await request<KokoroAudio>({ type: 'speak', id: nextId++, text: TTS_TUNING.warmText, voice }, TTS_TUNING.probeTimeoutMs);
      const probeFault = fault === 'probe' ? 'error' : fault === 'silent' || fault === 'nan' ? fault : undefined;
      const probe = await request<KokoroAudio>(
        { type: 'speak', id: nextId++, text: TTS_TUNING.probeText, voice, fault: probeFault },
        TTS_TUNING.probeTimeoutMs,
      );
      const check = checkAudio(probe.pcm);
      if (!check.ok) {
        logFn(`tts navegador: áudio do teste inválido (${check.problem})`);
        disable('áudio inválido');
        return { ok: false, failure: 'bad_audio', loadMs };
      }
      const audioS = probe.pcm.length / probe.sampleRate;
      logFn(`tts navegador: 1ª síntese ${warm.ms} ms; teste ${probe.ms} ms para ${audioS.toFixed(2)} s (rtf ${(probe.ms / 1000 / audioS).toFixed(3)})`);
      setView({ state: 'ready' });
      return { ok: true, loadMs, warmMs: warm.ms, probeMs: probe.ms, audioS };
    } catch (e) {
      logFn(`tts navegador: teste falhou (${(e as Error).message})`);
      disable('teste');
      return { ok: false, failure: e instanceof TimeoutError ? 'probe_timeout' : workerDied ? 'worker_failed' : 'probe_failed', loadMs };
    }
  })();
  return initJob;
}

/** O teste passou, mas a decisão foi o servidor (lento): libera o modelo. */
export function releaseBrowserTts(why: string) {
  disable(why);
}

export function browserTtsReady(): boolean {
  return view.state === 'ready';
}

/** A coach falhou demais no navegador nesta página: fica no servidor. */
export function browserCoachOff(): boolean {
  return failures.coach >= TTS_TUNING.maxFailures;
}

/**
 * Sintetiza uma frase no navegador. Rejeita em erro, prazo estourado ou áudio inválido. `speed`: velocidade
 * do Kokoro (perfil de nível da sessão; 1 = normal). Mais devagar, o áudio fica mais longo: o prazo cresce junto.
 */
export function browserSpeak(text: string, voice: string, speed = 1, fault?: 'error'): Promise<VoiceAudio> {
  const timeoutMs = Math.round(sentenceTimeoutMs(text) / Math.min(1, speed));
  return synthesize('sarah', timeoutMs, (id) => ({ type: 'speak', id, text, voice, speed, fault }));
}

/** Como `browserSpeak`, mas a partir dos fonemas da frase `text` (coach em pt-BR). */
export function browserSpeakPhonemes(text: string, chunks: string[], voice: string, fault?: 'error' | 'silent'): Promise<VoiceAudio> {
  return synthesize('coach', sentenceTimeoutMs(text), (id) => ({ type: 'speakPhonemes', id, chunks, voice, fault }));
}

async function synthesize(who: keyof typeof failures, timeoutMs: number, msg: (id: number) => KokoroRequest & { id: number }): Promise<VoiceAudio> {
  if (view.state !== 'ready') throw new Error('tts do navegador não está pronto');
  const id = nextId++;
  inFlight.add(id);
  try {
    const out = await request<KokoroAudio>(msg(id), timeoutMs);
    const check = checkAudio(out.pcm);
    if (!check.ok) throw new Error(`áudio inválido (${check.problem})`);
    failures[who] = 0;
    return out;
  } catch (e) {
    if (!(e as Error).message.startsWith('cancelado') && ++failures[who] >= TTS_TUNING.maxFailures) {
      if (who === 'sarah') disable(`${failures.sarah} falhas seguidas`);
      else logFn(`coach no navegador desligada (${failures.coach} falhas seguidas)`);
    }
    throw e;
  } finally {
    inFlight.delete(id);
  }
}

/** A fala foi interrompida: descarta o que ainda está na fila do worker. */
export function cancelBrowserSpeech() {
  if (!worker || inFlight.size === 0) return;
  const ids = [...inFlight];
  worker.postMessage({ type: 'cancel', ids } satisfies KokoroRequest);
  for (const id of ids) {
    const p = pending.get(id);
    pending.delete(id);
    p?.reject(new Error('cancelado'));
  }
}
