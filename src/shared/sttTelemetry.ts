// Telemetria da transcrição no navegador (Whisper em WASM): o teste do aquecimento e cada fala que o
// navegador transcreveu ou passou ao servidor. Compartilhado entre a interface (que mede) e o servidor
// (que valida e conta no /api/health). Só valores fechados e números: nunca texto, nunca áudio.

/** Modelos do Whisper que o navegador pode usar (arquivos `ggml-<modelo>-q5_1.bin`). */
export const STT_MODELS = ['small', 'base'] as const;
export type SttModel = (typeof STT_MODELS)[number];

/**
 * Resultado do aquecimento da transcrição no navegador. ok: um modelo passou e foi escolhido; slow: os
 * modelos medidos funcionaram, mas acima do limite; o resto são falhas (carga, prazo, transcrição, texto
 * errado no teste, worker).
 */
export const STT_PROBE_RESULTS = ['ok', 'slow', 'load_failed', 'load_timeout', 'probe_failed', 'probe_timeout', 'bad_text', 'worker_failed'] as const;
export type SttProbeResult = (typeof STT_PROBE_RESULTS)[number];

export interface SttProbeReport {
  result: SttProbeResult;
  /** Modelo escolhido para o navegador (null: ficou no servidor). */
  model: SttModel | null;
  /** Threads usadas pelo Whisper (null se nem carregou). */
  threads: number | null;
  /** Carga do último modelo testado (download ou cache + inicialização), em ms. */
  loadMs: number | null;
  /** Primeira transcrição depois da carga (aquecimento), em ms. */
  firstMs: number | null;
  /** Tempo de transcrição / duração da fala do teste, por modelo medido (null: não medido). */
  rtf: Record<SttModel, number | null>;
}

/** Por que uma fala que ia ser transcrita no navegador foi ao servidor. */
export const STT_FALLBACK_REASONS = ['error', 'timeout', 'empty', 'busy', 'prompt'] as const;
export type SttFallbackReason = (typeof STT_FALLBACK_REASONS)[number];

/** Uma fala do aluno com a transcrição no navegador ligada (as do servidor já são contadas por ele). */
export interface SttTurnReport {
  /** browser: o navegador transcreveu; fallback: foi ao servidor (motivo em `reason`). */
  where: 'browser' | 'fallback';
  model: SttModel;
  threads: number;
  /** Tempo da transcrição no navegador (até o resultado ou a desistência), em ms. */
  ms: number;
  /** Duração da fala, em s. */
  audioS: number;
  reason: SttFallbackReason | null;
}

export const MAX_STT_MS = 600_000;
export const MAX_STT_RTF = 1000;
export const MAX_STT_THREADS = 64;

function bad(msg: string): never {
  throw new Error(msg);
}

function isOneOf<T extends string>(list: readonly T[], v: unknown): v is T {
  return typeof v === 'string' && (list as readonly string[]).includes(v);
}

function numOrNull(v: unknown, max: number, field: string, integer = true): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > max) bad(`${field} inválido`);
  return integer ? Math.round(v) : Math.round(v * 1000) / 1000;
}

/** Confere o `sttProbe` do relato de capacidades. Lança Error com o problema (o servidor responde 400). */
export function parseSttProbe(v: unknown): SttProbeReport | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'object' || Array.isArray(v)) bad('sttProbe inválido');
  const t = v as Record<string, unknown>;
  if (!isOneOf(STT_PROBE_RESULTS, t.result)) bad('sttProbe.result inválido');
  if (t.model !== null && t.model !== undefined && !isOneOf(STT_MODELS, t.model)) bad('sttProbe.model inválido');
  const threads = numOrNull(t.threads, MAX_STT_THREADS, 'sttProbe.threads');
  if (threads === 0) bad('sttProbe.threads inválido');
  const r = t.rtf as Record<string, unknown> | undefined | null;
  if (r !== undefined && r !== null && (typeof r !== 'object' || Array.isArray(r))) bad('sttProbe.rtf inválido');
  return {
    result: t.result,
    model: (t.model as SttModel | null | undefined) ?? null,
    threads,
    loadMs: numOrNull(t.loadMs, MAX_STT_MS, 'sttProbe.loadMs'),
    firstMs: numOrNull(t.firstMs, MAX_STT_MS, 'sttProbe.firstMs'),
    rtf: {
      small: numOrNull(r?.small, MAX_STT_RTF, 'sttProbe.rtf.small', false),
      base: numOrNull(r?.base, MAX_STT_RTF, 'sttProbe.rtf.base', false),
    },
  };
}

/** Confere o corpo do `POST /api/voice/stt-turn`. Campos desconhecidos são ignorados. */
export function parseSttTurnReport(body: unknown): SttTurnReport {
  if (!body || typeof body !== 'object' || Array.isArray(body)) bad('corpo inválido');
  const b = body as Record<string, unknown>;
  if (b.where !== 'browser' && b.where !== 'fallback') bad('where inválido');
  if (!isOneOf(STT_MODELS, b.model)) bad('model inválido');
  const threads = numOrNull(b.threads, MAX_STT_THREADS, 'threads');
  if (!threads) bad('threads inválido');
  const ms = numOrNull(b.ms, MAX_STT_MS, 'ms');
  if (ms === null) bad('ms inválido');
  const audioS = numOrNull(b.audioS, 600, 'audioS', false);
  if (audioS === null) bad('audioS inválido');
  let reason: SttFallbackReason | null = null;
  if (b.where === 'fallback') {
    if (!isOneOf(STT_FALLBACK_REASONS, b.reason)) bad('reason inválido');
    reason = b.reason;
  } else if (b.reason !== null && b.reason !== undefined) bad('reason inválido');
  return { where: b.where, model: b.model, threads, ms, audioS, reason };
}
