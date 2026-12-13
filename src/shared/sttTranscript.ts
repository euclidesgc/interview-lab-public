// Da fala do aluno ao texto: as regras que o servidor (whisper-server, src/core/voice/whisper.ts) e o
// navegador (whisper.cpp em WASM, src/renderer/src/stt/) seguem igual, para o resultado ser o mesmo nos
// dois lugares. Módulo puro (sem Node nem DOM), testado com `node --test`.
//
// - silêncio e trechos curtos nem chegam ao Whisper (que inventaria "Thank you.");
// - o áudio passa pelo mesmo arredondamento para 16 bits que o WAV do servidor;
// - decisão de idioma: 1ª passada automática e, se ela não disser inglês, as outras passadas de
//   sttLanguage.ts, ficando a transcrição mais confiante;
// - o texto é limpo dos artefatos do Whisper.

import { passesAfterDetection, pickTranscript, transcriptScore, type SttCandidate, type SttSegment } from './sttLanguage.ts';

/** Taxa de amostragem que o Whisper espera. */
export const STT_SAMPLE_RATE = 16_000;
/** Áudio maior que isso é recusado (uma resposta longa cabe com folga). */
export const MAX_STT_SECONDS = 120;
/** Abaixo disso (RMS, -50 dBFS) é silêncio: nem chama o Whisper, que inventaria "Thank you.". */
export const SILENCE_RMS = 0.003;
/** Trechos mais curtos que isso não são fala. */
export const MIN_SPEECH_SECONDS = 0.25;
/** Janela do encoder que o servidor usa por padrão (IL_WHISPER_AUDIO_CTX). */
export const DEFAULT_AUDIO_CTX = 768;

/** O que interessa de uma decodificação (verbose_json do whisper-server ou resultado do binding em wasm). */
export interface SttDecodeResult {
  text?: string;
  /** Nome ("english") no whisper-server; código ISO ("en") no wasm. */
  language?: string;
  detected_language?: string;
  segments?: SttSegment[];
}

export interface SttTranscript {
  /** Texto normalizado. Vazio = o aluno não disse nada (silêncio, ruído ou só artefatos). */
  text: string;
  /** "en", "pt" (ou outro código ISO 639-1, raro); null quando nem chamou o Whisper (silêncio). */
  language: string | null;
  /** Quantas decodificações foram feitas (0 = silêncio; 1 = inglês detectado; 2 ou 3 = outras passadas). */
  passes: number;
}

const LANGUAGE_CODES: Record<string, string> = {
  english: 'en',
  portuguese: 'pt',
  spanish: 'es',
  galician: 'gl',
  italian: 'it',
  french: 'fr',
  german: 'de',
  catalan: 'ca',
};

const CAPTION_HALLUCINATION =
  /amara\.org|thanks for watching|thank you for watching|subtitles? by|legendas? (?:pela|por)|obrigad[oa] por assistir|inscreva-se/i;

/** Tira os artefatos do Whisper ([BLANK_AUDIO], (silence), [Music], ♪...) e junta as linhas. */
export function normalizeTranscript(raw: string): string {
  let t = raw
    .replace(/\[[^\]]*\]/g, ' ') // [BLANK_AUDIO], [Music], [risos]
    .replace(/\((?:\s*(?:silence|silêncio|music|música|musica|applause|aplausos|risos|laughs?|laughter|noise|ruído|inaudible|inaudível|blank_audio)\s*)\)/gi, ' ')
    .replace(/\*[^*]{0,40}\*/g, ' ') // *music*, *risos*
    .replace(/[♪♫]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    // Frases de legenda de vídeo que o Whisper inventa em ruído e que ninguém diz numa entrevista.
    // ("Thank you." fica: é uma resposta possível; o silêncio já é barrado antes pelo RMS.)
    .split(/(?<=[.!?])\s+/)
    .filter((s) => !CAPTION_HALLUCINATION.test(s))
    .join(' ');
  // Sobrou só pontuação ("." ou "...")? Então não foi dito nada.
  if (!/[\p{L}\p{N}]/u.test(t)) t = '';
  return t;
}

/** Código ISO do idioma de uma decodificação (o whisper-server escreve o nome por extenso). */
export function languageCode(r: SttDecodeResult): string | null {
  const name = (r.detected_language ?? r.language ?? '').toLowerCase();
  if (!name) return null;
  if (name.length <= 3) return name;
  return LANGUAGE_CODES[name] ?? name;
}

export function rms(pcm: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < pcm.length; i++) sum += pcm[i] * pcm[i];
  return Math.sqrt(sum / Math.max(1, pcm.length));
}

/** Silêncio ou trecho curto demais: não é fala, e o Whisper nem é chamado. */
export function isSilentClip(pcm: Float32Array, sampleRate = STT_SAMPLE_RATE): boolean {
  return pcm.length < MIN_SPEECH_SECONDS * sampleRate || rms(pcm) < SILENCE_RMS;
}

/** Amostra float → inteiro de 16 bits, como o WAV que o servidor manda ao whisper-server (wav.ts). */
export function toInt16(v: number): number {
  const s = Math.max(-1, Math.min(1, v || 0));
  return Math.round(s < 0 ? s * 0x8000 : s * 0x7fff);
}

/**
 * O mesmo áudio que o whisper-server recebe: arredondado para 16 bits (WAV) e lido de volta como o
 * whisper.cpp lê (amostra / 32768). Assim o navegador decodifica exatamente as mesmas amostras.
 */
export function quantizeLikeWav16(pcm: Float32Array): Float32Array {
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) out[i] = toInt16(pcm[i]) / 32768;
  return out;
}

/**
 * Decide o texto e o idioma a partir de decodificações (`decode(language)`: "auto", "en" ou "pt").
 * 1ª passada automática; se ela não detectar inglês, decodifica também em en (e em pt, quando detectou
 * outra língua) e fica a versão mais confiante: nunca traduz (ver sttLanguage.ts). Quem chama barra o
 * silêncio antes (isSilentClip).
 */
export async function decideTranscript(decode: (language: string) => Promise<SttDecodeResult>): Promise<SttTranscript> {
  const first = await decode('auto');
  const detected = languageCode(first);
  const candidate = (language: string, r: SttDecodeResult): SttCandidate => ({
    language,
    text: normalizeTranscript(r.text ?? ''),
    score: transcriptScore(r.segments),
  });
  const candidates: SttCandidate[] = detected === 'en' || detected === 'pt' ? [candidate(detected, first)] : [];
  const more = passesAfterDetection(detected);
  for (const language of more) candidates.push(candidate(language, await decode(language)));
  const best = pickTranscript(candidates, detected);
  return { text: best.text, language: best.language, passes: 1 + more.length };
}
