// Regras puras da transcrição da fala do aluno no navegador (Whisper em WASM, multithread): qual modelo
// usar depois do teste do aquecimento, quando ir ao servidor, prazos e os modos forçados de
// desenvolvimento. Sem DOM nem worker, para poder ser testado com `node --test`.

import type { VoicePlacement, VoiceProbe } from '../../shared/voiceCapabilities';
import { MAX_PROBE_RTF } from '../../shared/voiceCapabilities.ts';
import type { SttFallbackReason, SttModel, SttProbeReport, SttProbeResult } from '../../shared/sttTelemetry';
import type { WhisperWasmModel } from '../../shared/whisperWasm';

export type SttWhere = 'browser' | 'server';

/**
 * Só em desenvolvimento: falha injetada para exercitar a reserva (`?ilSttFault=…`).
 * load: a carga do modelo falha; probe: a transcrição do teste falha; turn: a transcrição de cada fala
 * falha no navegador; timeout: a fala trava no navegador (estoura o prazo); empty: o navegador devolve
 * texto vazio para uma fala com voz; slow: o teste do small é tratado como lento (10x o tempo medido).
 */
export const STT_FAULTS = ['load', 'probe', 'turn', 'timeout', 'empty', 'slow'] as const;
export type SttFault = (typeof STT_FAULTS)[number];

export interface SttDebug {
  /** Força onde transcrever (`?ilStt=browser|server`). browser ainda precisa do modelo pronto. */
  force: SttWhere | null;
  /** Testa só este modelo (`?ilSttModel=small|base`), sem o limite de tempo. */
  model: SttModel | null;
  fault: SttFault | null;
  /** Testa o base quando o small não passa (`?ilSttBase=1`), mesmo com STT_TUNING.tryBase desligado. */
  tryBase: boolean;
}

/** Lê `ilStt`, `ilSttModel` e `ilSttFault` da query string. Quem chama só faz isso em desenvolvimento. */
export function parseSttDebug(search: string): SttDebug {
  const q = new URLSearchParams(search);
  const f = q.get('ilStt');
  const m = q.get('ilSttModel');
  const fault = q.get('ilSttFault');
  return {
    force: f === 'browser' || f === 'server' ? f : null,
    model: m === 'small' || m === 'base' ? m : null,
    fault: (STT_FAULTS as readonly string[]).includes(fault ?? '') ? (fault as SttFault) : null,
    tryBase: q.get('ilSttBase') === '1',
  };
}

export const STT_TUNING = {
  /**
   * Small lento: testar o base antes de ir ao servidor? Desligado: no teste (M5, 8 falas), o base
   * traduziu as 2 falas misturadas para o inglês ("Como eu falo notice period em inglês?" → "How do I
   * speak English?") e embaralhou o inglês com sotaque; o small acertou como o servidor. Uma
   * transcrição errada é pior que uma lenta. Ver a nota stt-client.md.
   */
  tryBase: false,
  /** No `mt` o binding usa no máximo 8 threads (PTHREAD_POOL_SIZE). */
  maxThreads: 8,
  /** Carga do modelo (190 MB do small na primeira vez; depois vem do Cache Storage). */
  loadTimeoutMs: 300_000,
  /** Cada transcrição do aquecimento (a primeira depois da carga é bem mais lenta). */
  probeTimeoutMs: 60_000,
  /** O teste medido precisa reconhecer esta palavra ("ask not what your country can do for you"). */
  probeExpect: /\bcountry\b/i,
  /** Aquecimento: só o começo do clipe do teste, em inglês forçado (uma passada). */
  warmSeconds: 1.5,
  /**
   * Prazo de uma fala: base + múltiplo do tempo esperado pelo teste (RTF × duração). O múltiplo cobre as
   * passadas extras do português (2 a 3 decodificações em vez de 1). Estourou, a fala vai ao servidor.
   */
  turnBaseMs: 4_000,
  turnRtfMultiplier: 3,
  turnMinRtf: 0.25,
  turnMaxMs: 60_000,
  /** Prompt da fala (vem do servidor); sem ele a fala vai ao servidor. */
  promptTimeoutMs: 3_000,
  /** Texto vazio com pelo menos isso de voz (quadros do VAD) é suspeito: confere no servidor. */
  suspiciousEmptyVoicedMs: 1_000,
  /** Falhas seguidas no navegador até desistir dele no resto da página. */
  maxFailures: 3,
} as const;

/** Limite do RTF medido no aquecimento para usar o navegador (o mesmo da decisão por peça). */
export const STT_MAX_RTF: Record<SttModel, number> = { small: MAX_PROBE_RTF.stt, base: MAX_PROBE_RTF.stt };

/** Arquivo do modelo de cada opção (ver wasm/whisper/version.json). */
export const STT_MODEL_FILES: Record<SttModel, WhisperWasmModel> = { small: 'small-q5_1', base: 'base-q5_1' };

/** Threads do Whisper: min(8, núcleos), pelo menos 1. */
export function sttThreads(cores: number | null | undefined): number {
  return Math.max(1, Math.min(STT_TUNING.maxThreads, Math.floor(cores ?? 1)));
}

/** Prazo de uma fala de `audioS` segundos, dado o RTF medido no aquecimento. */
export function turnTimeoutMs(audioS: number, probeRtf: number): number {
  const rtf = Math.max(STT_TUNING.turnMinRtf, Number.isFinite(probeRtf) ? probeRtf : 1);
  return Math.min(STT_TUNING.turnMaxMs, Math.round(STT_TUNING.turnBaseMs + STT_TUNING.turnRtfMultiplier * rtf * audioS * 1000));
}

/**
 * Ordem de teste: o small e, se ele não passar e `tryBase` (STT_TUNING.tryBase), o base. Com um
 * modelo forçado (dev), só ele.
 */
export function probeOrder(forced: SttModel | null, tryBase: boolean = STT_TUNING.tryBase): SttModel[] {
  if (forced) return [forced];
  return tryBase ? ['small', 'base'] : ['small'];
}

export type SttProbeFailure = Exclude<SttProbeResult, 'ok' | 'slow'>;

/** Resultado do aquecimento de um modelo. `ms`: a transcrição medida (pipeline inteira, como numa fala). */
export type SttModelProbe =
  | { model: SttModel; ok: true; loadMs: number; warmMs: number; ms: number; audioS: number; passes: number }
  | { model: SttModel; ok: false; failure: SttProbeFailure; loadMs: number | null };

export function probeRtf(p: SttModelProbe): number | null {
  return p.ok && p.audioS > 0 ? p.ms / 1000 / p.audioS : null;
}

/** O modelo passou no teste (funcionou e abaixo do limite)? `forced` (dev) dispensa o limite. */
export function probePassed(p: SttModelProbe, forced = false): boolean {
  if (!p.ok) return false;
  const rtf = probeRtf(p);
  return rtf !== null && (forced || rtf < STT_MAX_RTF[p.model]);
}

export interface SttChoice {
  /** Modelo para o navegador; null = servidor. */
  model: SttModel | null;
  result: SttProbeResult;
  /** Entra no `decideVoicePlacement` como `probes.stt`. */
  probe: VoiceProbe;
}

/**
 * Escolhe o modelo a partir dos testes feitos (na ordem de `probeOrder`): o primeiro que passou. Nenhum
 * passou: `slow` se algum funcionou (acima do limite), senão a falha do último testado.
 */
export function chooseSttModel(probes: readonly SttModelProbe[], forced: SttModel | null = null): SttChoice {
  const chosen = probes.find((p) => probePassed(p, forced !== null && p.model === forced));
  if (chosen) return { model: chosen.model, result: 'ok', probe: { ok: true, rtf: forced ? 0 : probeRtf(chosen)! } };
  const worked = probes.filter((p) => p.ok);
  if (worked.length) {
    const rtf = Math.min(...worked.map((p) => probeRtf(p) ?? Number.POSITIVE_INFINITY));
    return { model: null, result: 'slow', probe: { ok: true, rtf } };
  }
  const last = probes.at(-1);
  return { model: null, result: last && !last.ok ? last.failure : 'probe_failed', probe: { ok: false } };
}

/** O aquecimento para a telemetria (números arredondados; o servidor põe em faixas). */
export function toSttProbeReport(probes: readonly SttModelProbe[], choice: SttChoice, threads: number, placement: VoicePlacement): SttProbeReport {
  const of = (m: SttModel) => probes.find((p) => p.model === m);
  const last = (choice.model ? of(choice.model) : probes.at(-1)) ?? null;
  const round3 = (v: number | null) => (v === null || !Number.isFinite(v) ? null : Math.round(v * 1000) / 1000);
  const model = placement.where === 'browser' ? choice.model : null;
  return {
    result: choice.result,
    model,
    threads,
    loadMs: last && last.loadMs !== null ? Math.round(last.loadMs) : null,
    firstMs: last?.ok ? Math.round(last.warmMs) : null,
    rtf: { small: round3(of('small') ? probeRtf(of('small')!) : null), base: round3(of('base') ? probeRtf(of('base')!) : null) },
  };
}

/**
 * Onde transcrever esta fala. Navegador só com o modelo pronto, sem desistência e com a decisão do
 * aquecimento (ou forçado em dev). `force: 'server'` (dev) sempre vai ao servidor.
 */
export function chooseSttPath(o: { placement: VoicePlacement | null; ready: boolean; disabled: boolean; force: SttWhere | null }): SttWhere {
  if (o.force === 'server') return 'server';
  if (!o.ready || o.disabled) return 'server';
  if (o.force === 'browser') return 'browser';
  return o.placement?.where === 'browser' ? 'browser' : 'server';
}

/**
 * Texto vazio do navegador para uma fala com voz de verdade (o VAD ouviu `voicedMs`) é suspeito: a
 * fala vai ao servidor. O silêncio barrado antes do Whisper (`language: null`) é legítimo e igual ao
 * servidor, não conta.
 */
export function isSuspiciousEmpty(r: { text: string; language: string | null }, voicedMs: number): boolean {
  return r.text.trim() === '' && r.language !== null && voicedMs >= STT_TUNING.suspiciousEmptyVoicedMs;
}

/** Motivo da reserva a partir do erro do navegador. */
export function fallbackReason(e: unknown): SttFallbackReason {
  const name = (e as { name?: string } | null)?.name;
  if (name === 'SttTimeoutError') return 'timeout';
  if (name === 'SttBusyError') return 'busy';
  if (name === 'SttPromptError') return 'prompt';
  return 'error';
}
