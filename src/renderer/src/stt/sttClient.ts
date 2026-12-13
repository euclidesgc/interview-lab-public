// Transcrição da fala do aluno: no navegador (Whisper WASM) quando o aquecimento passou, senão no
// servidor. A reserva é por fala: erro, prazo estourado, worker ocupado, prompt indisponível ou texto
// vazio suspeito mandam AQUELA fala ao servidor, com o mesmo áudio, sem o aluno ver erro. A fala nunca
// se perde: o áudio só é copiado para o worker.
//
// Em desenvolvimento: `?ilStt=browser|server`, `?ilSttModel=small|base`, `?ilSttFault=load|probe|turn|
// timeout|empty` (ver sttPolicy.ts), ou em tempo de execução `__ilVoice.stt({...})`.

import type { VoiceTranscript } from '../../../shared/types';
import type { SttFallbackReason, SttTurnReport } from '../../../shared/sttTelemetry';
import { buildSttPrompt } from '../../../shared/sttPrompt';
import { decideVoicePlacement, type VoiceCapabilities, type VoiceCapabilitiesReport, type VoicePlacement } from '../../../shared/voiceCapabilities';
import { STT_SAMPLE_RATE } from '../../../shared/sttTranscript';
import {
  chooseSttModel,
  chooseSttPath,
  fallbackReason,
  isSuspiciousEmpty,
  parseSttDebug,
  STT_TUNING,
  sttThreads,
  toSttProbeReport,
  turnTimeoutMs,
  type SttDebug,
} from '../sttPolicy';
import { setTurnStt, type SttTurnInfo } from '../turnTimings';
import { browserSttReady, browserSttView, browserTranscribe, disableBrowserStt, probeBrowserStt, setBrowserSttLog } from './browserStt';

let log: (m: string) => void = () => {};

export const sttDebug: SttDebug = import.meta.env.DEV ? devSttDebug() : { force: null, model: null, fault: null, tryBase: false };
function devSttDebug(): SttDebug {
  const d = parseSttDebug(location.search);
  const envForce = import.meta.env.VITE_IL_STT;
  if (!d.force && (envForce === 'browser' || envForce === 'server')) d.force = envForce;
  return d;
}

/** Decisão final para a transcrição (depois do teste no navegador); null antes de decidir. */
let sttPlacement: VoicePlacement | null = null;

export function setSttLog(fn: (m: string) => void) {
  log = fn;
  setBrowserSttLog(fn);
}

/**
 * Aquecimento da transcrição no navegador (chamado uma vez, depois do teste da fala): se o plano diz
 * `stt: browser` (isolamento e 4+ núcleos) ou o modo de dev força, testa os modelos e atualiza
 * `report.plan.stt` e `report.sttProbe`. Nunca rejeita.
 */
export async function warmBrowserStt(caps: VoiceCapabilities, report: VoiceCapabilitiesReport): Promise<void> {
  try {
    const tryBrowser = sttDebug.force === 'browser' || (sttDebug.force !== 'server' && report.plan.stt.where === 'browser');
    if (tryBrowser) {
      const threads = sttThreads(caps.cores);
      // Prompt do teste: a dica bilíngue que o servidor usa sem bloco (o da fala vem do servidor).
      const probes = await probeBrowserStt({ threads, prompt: buildSttPrompt(null), forcedModel: sttDebug.model, tryBase: STT_TUNING.tryBase || sttDebug.tryBase, fault: sttDebug.fault });
      const choice = chooseSttModel(probes, sttDebug.model);
      report.plan.stt = decideVoicePlacement(caps, { stt: choice.probe }).stt;
      if (sttDebug.force === 'browser' && choice.model) report.plan.stt = { where: 'browser', reason: 'ok' };
      report.sttProbe = toSttProbeReport(probes, choice, threads, report.plan.stt);
      if (report.plan.stt.where !== 'browser') disableBrowserStt(`decisão: ${report.plan.stt.reason}`);
    }
    if (sttDebug.force || sttDebug.model || sttDebug.fault || sttDebug.tryBase) {
      log(`stt forçado (dev): ${sttDebug.force ?? '-'} modelo=${sttDebug.model ?? '-'} falha=${sttDebug.fault ?? '-'} base=${sttDebug.tryBase}`);
    }
  } catch (e) {
    log(`stt warmup failed: ${(e as Error)?.message ?? e}`);
    disableBrowserStt('erro no aquecimento');
  }
  sttPlacement = report.plan.stt;
}

export function sttSnapshot() {
  return { ...browserSttView(), placement: sttPlacement, ...(import.meta.env.DEV ? { debug: { ...sttDebug } } : {}) };
}

/** Só em dev: força o caminho, o modelo (só vale antes do aquecimento) ou uma falha. */
export function setSttDebug(d: Partial<SttDebug>) {
  Object.assign(sttDebug, d);
  log(`stt debug: force=${sttDebug.force} model=${sttDebug.model} fault=${sttDebug.fault}`);
}

function sttPath() {
  return chooseSttPath({ placement: sttPlacement, ready: browserSttReady(), disabled: false, force: sttDebug.force });
}

// --- prompt da fala (vem do servidor, do bloco atual da sessão) ------------------------------------

let promptJob: { sessionId: string | undefined; at: number; job: Promise<{ prompt: string; audioCtx: number }> } | null = null;

/** Busca o prompt no começo da fala (o bloco não muda enquanto o aluno fala). Só com o navegador ligado. */
export function prefetchSttPrompt(sessionId: string | undefined) {
  if (sttPath() !== 'browser') return;
  const job = window.api.voice.sttPrompt({ sessionId });
  job.catch(() => {}); // quem espera trata
  promptJob = { sessionId, at: performance.now(), job };
}

class SttPromptError extends Error {
  name = 'SttPromptError';
}

async function promptFor(sessionId: string | undefined): Promise<{ prompt: string; audioCtx: number }> {
  // Reaproveita o do começo da fala (até 2 min); senão busca agora.
  const fresh = promptJob && promptJob.sessionId === sessionId && performance.now() - promptJob.at < 120_000;
  const job = fresh ? promptJob!.job : window.api.voice.sttPrompt({ sessionId });
  promptJob = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      job,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SttPromptError('prompt: prazo')), 3_000);
      }),
    ]);
  } catch (e) {
    throw e instanceof SttPromptError ? e : new SttPromptError(`prompt: ${(e as Error)?.message ?? e}`);
  } finally {
    clearTimeout(timer);
  }
}

// --- a fala -----------------------------------------------------------------------------------------

function report(r: SttTurnReport) {
  window.api.voice.reportSttTurn(r).catch((e: unknown) => log(`stt turn report failed: ${(e as Error)?.message ?? e}`));
}

function turnFault(): 'error' | 'hang' | 'empty' | undefined {
  const f = sttDebug.fault;
  return f === 'turn' ? 'error' : f === 'timeout' ? 'hang' : f === 'empty' ? 'empty' : undefined;
}

/**
 * Transcreve a fala do aluno (PCM float mono 16 kHz, o mesmo do upload). Mesmo formato do
 * `window.api.voice.transcribe`; erros só vêm do servidor (como antes).
 */
export async function transcribeSpeech(pcm: Float32Array, o: { sessionId: string | undefined; voicedMs: number }): Promise<VoiceTranscript> {
  const audioS = pcm.length / STT_SAMPLE_RATE;
  if (sttPath() !== 'browser') {
    const r = await window.api.voice.transcribe(pcm, { sessionId: o.sessionId });
    setTurnStt({ where: 'server', model: null, threads: null, ms: r.ms });
    return r;
  }
  const t0 = performance.now();
  const view = browserSttView();
  const model = view.model!;
  const threads = view.threads ?? 1;
  let reason: SttFallbackReason;
  try {
    const { prompt, audioCtx } = await promptFor(o.sessionId);
    const timeoutMs = turnTimeoutMs(audioS, view.rtf ?? 1);
    const r = await browserTranscribe(pcm, { prompt, audioCtx, timeoutMs, fault: turnFault() });
    if (!isSuspiciousEmpty(r, o.voicedMs)) {
      const ms = Math.round(performance.now() - t0);
      log(`stt navegador: ${model} ${r.threads} threads ${r.ms} ms (${ms} ms com a espera) para ${audioS.toFixed(1)} s, ${r.passes} passada(s)`);
      setTurnStt({ where: 'browser', model, threads: r.threads, ms });
      report({ where: 'browser', model, threads: r.threads, ms, audioS, reason: null });
      return { text: r.text, language: r.language, ms };
    }
    reason = 'empty';
  } catch (e) {
    reason = fallbackReason(e);
    log(`stt navegador falhou (${reason}: ${(e as Error)?.message ?? e}); fala vai ao servidor`);
  }
  const tried = Math.round(performance.now() - t0);
  report({ where: 'fallback', model, threads, ms: tried, audioS, reason });
  const r = await window.api.voice.transcribe(pcm, { sessionId: o.sessionId });
  setTurnStt({ where: 'fallback', model, threads, ms: Math.round(performance.now() - t0), reason });
  return r;
}

/**
 * Só em dev: transcreve o MESMO PCM no navegador e no servidor (comparação de texto, idioma e tempo).
 * Usa o prompt da sessão atual nos dois.
 */
export async function compareStt(pcm: Float32Array, sessionId?: string) {
  const { prompt, audioCtx } = await window.api.voice.sttPrompt({ sessionId });
  const v = browserSttView();
  const t0 = performance.now();
  const b = await browserTranscribe(pcm, { prompt, audioCtx, timeoutMs: 120_000 }).catch((e: unknown) => ({ error: String((e as Error)?.message ?? e) }));
  const browserMs = Math.round(performance.now() - t0);
  const t1 = performance.now();
  const s = await window.api.voice.transcribe(pcm, { sessionId }).catch((e: unknown) => ({ error: String((e as Error)?.message ?? e) }));
  const serverMs = Math.round(performance.now() - t1);
  return { audioS: pcm.length / STT_SAMPLE_RATE, model: v.model, threads: v.threads, audioCtx, browser: { ...b, wallMs: browserMs }, server: { ...s, wallMs: serverMs } };
}

export type { SttTurnInfo };
