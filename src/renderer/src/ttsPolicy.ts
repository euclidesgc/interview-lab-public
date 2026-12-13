// Regras puras da fala da entrevistadora no navegador (Kokoro fp32 em WebGPU): quando usar o navegador ou o
// servidor, se um áudio presta, o teste do aquecimento e os modos forçados de desenvolvimento. Sem DOM
// nem worker, para poder ser testado com `node --test`.

import type { TtsProbeReport, TtsProbeResult, VoicePlacement, VoiceProbe } from '../../shared/voiceCapabilities';

export type TtsProbeFailure = Exclude<TtsProbeResult, 'ok' | 'slow'>;

export type TtsWhere = 'browser' | 'server';

/** Só em desenvolvimento: força o caminho da fala (`?ilTts=browser|server`). */
export type TtsForce = TtsWhere | null;

/**
 * Só em desenvolvimento: falha injetada no worker para exercitar a reserva (`?ilTtsFault=…`).
 * load: a carga do modelo falha; probe: a síntese do teste falha; silent: o teste devolve silêncio;
 * nan: o teste devolve NaN; sentence: a 2ª frase de cada turno falha no navegador; sentence-silent: a
 * 2ª frase da coach sai muda (áudio inválido); phonemes: o pedido de fonemas da coach falha.
 */
export const TTS_FAULTS = ['load', 'probe', 'silent', 'nan', 'sentence', 'sentence-silent', 'phonemes'] as const;
export type TtsFault = (typeof TTS_FAULTS)[number];

export interface TtsDebug {
  force: TtsForce;
  fault: TtsFault | null;
}

/** Lê `ilTts` e `ilTtsFault` da query string. Quem chama só faz isso em desenvolvimento. */
export function parseTtsDebug(search: string): TtsDebug {
  const q = new URLSearchParams(search);
  const f = q.get('ilTts');
  const fault = q.get('ilTtsFault');
  return {
    force: f === 'browser' || f === 'server' ? f : null,
    fault: (TTS_FAULTS as readonly string[]).includes(fault ?? '') ? (fault as TtsFault) : null,
  };
}

export const TTS_TUNING = {
  /** Primeira síntese depois da carga: compila os shaders da GPU (não é medida). */
  warmText: 'Hi.',
  /** Frase do teste medido (~3 s de áudio). */
  probeText: 'Thanks for joining me today. Could you tell me a little about yourself?',
  /** Carga do modelo (340 MB na primeira vez; depois vem do cache). Passou disso, fica no servidor. */
  loadTimeoutMs: 240_000,
  /** Cada síntese do aquecimento (a primeira inclui a compilação dos shaders). */
  probeTimeoutMs: 20_000,
  /** Prazo de uma frase do turno: base + por caractere. Estourou, a frase vai para o servidor. */
  sentenceBaseMs: 2_500,
  sentencePerCharMs: 25,
  /** Falhas seguidas no navegador até desistir dele no resto da página. */
  maxFailures: 3,
  /** Abaixo disso o áudio é tratado como silêncio (o Kokoro fala com pico ~0,3–0,9). */
  minPeak: 0.02,
  minRms: 0.003,
} as const;

export function sentenceTimeoutMs(text: string): number {
  return TTS_TUNING.sentenceBaseMs + TTS_TUNING.sentencePerCharMs * text.length;
}

export type AudioProblem = 'empty' | 'nan' | 'silent';

/** Confere um áudio sintetizado: sem amostras, com NaN/Infinity ou silencioso é inválido. */
export function checkAudio(pcm: Float32Array): { ok: boolean; problem: AudioProblem | null; peak: number; rms: number } {
  if (pcm.length === 0) return { ok: false, problem: 'empty', peak: 0, rms: 0 };
  let peak = 0;
  let sum = 0;
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i];
    if (!Number.isFinite(v)) return { ok: false, problem: 'nan', peak: Number.NaN, rms: Number.NaN };
    const a = Math.abs(v);
    if (a > peak) peak = a;
    sum += v * v;
  }
  const rms = Math.sqrt(sum / pcm.length);
  if (peak < TTS_TUNING.minPeak || rms < TTS_TUNING.minRms) return { ok: false, problem: 'silent', peak, rms };
  return { ok: true, problem: null, peak, rms };
}

/** Resultado do aquecimento no navegador. */
export type TtsProbeOutcome =
  | { ok: true; loadMs: number; warmMs: number; probeMs: number; audioS: number }
  | { ok: false; failure: TtsProbeFailure; loadMs: number | null };

/** O teste medido vira `VoiceProbe` (entra no `decideVoicePlacement`). */
export function toVoiceProbe(o: TtsProbeOutcome): VoiceProbe {
  if (!o.ok) return { ok: false };
  return { ok: true, rtf: o.audioS > 0 ? o.probeMs / 1000 / o.audioS : Number.POSITIVE_INFINITY };
}

/** O resultado do aquecimento para a telemetria (números arredondados; o servidor põe em faixas). */
export function toProbeReport(o: TtsProbeOutcome, placement: VoicePlacement): TtsProbeReport {
  if (!o.ok) return { result: o.failure, loadMs: o.loadMs === null ? null : Math.round(o.loadMs), firstMs: null, rtf: null };
  const rtf = toVoiceProbe(o).rtf!;
  return {
    result: placement.reason === 'probe_slow' ? 'slow' : 'ok',
    loadMs: Math.round(o.loadMs),
    firstMs: Math.round(o.warmMs),
    rtf: Number.isFinite(rtf) ? Math.round(rtf * 1000) / 1000 : null,
  };
}

/**
 * Onde sintetizar uma frase agora. `placement` é o da voz do turno (entrevistadora: `tts`; coach: `coachTts`).
 * Sem o modelo pronto, ou depois de falhas demais, servidor. `force` (dev) passa por cima da decisão do
 * aquecimento, mas não do modelo pronto.
 */
export function chooseTtsPath(o: { placement: VoicePlacement | null; ready: boolean; disabled: boolean; force: TtsForce }): TtsWhere {
  if (o.force === 'server') return 'server';
  if (!o.ready || o.disabled) return 'server';
  if (o.force === 'browser') return 'browser';
  return o.placement?.where === 'browser' ? 'browser' : 'server';
}
