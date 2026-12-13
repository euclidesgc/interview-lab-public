// Marcos de tempo de cada turno de voz, medidos no cliente. Guarda só números, nunca texto de fala.

export type TurnMark = 'speechEnd' | 'sent' | 'transcribed' | 'turnReceived' | 'firstAudio';

export interface TurnTiming {
  /** Marcos em `performance.now()`; ausente se o marco não aconteceu. */
  marks: Partial<Record<TurnMark, number>>;
  /** Durações em ms entre marcos consecutivos e o total (fim da fala até o primeiro som). */
  durations: Record<string, number>;
  /** Quantas frases o turno da entrevistadora teve para a síntese. */
  sentences?: number;
  /** Onde a primeira frase foi sintetizada e quanto levou (do pedido até o áudio pronto). */
  tts?: { where: TtsSentence['where']; ms: number };
  /** Onde a fala do aluno foi transcrita, com que modelo/threads e quanto levou. */
  stt?: SttTurnInfo;
}

/** Transcrição de uma fala. Só números e valores fechados, nunca o texto. */
export interface SttTurnInfo {
  /** browser: Whisper WASM; server: /api/voice/transcribe; fallback: tentou no navegador e foi ao servidor. */
  where: 'browser' | 'server' | 'fallback';
  /** Modelo no navegador (null: só servidor). */
  model: 'small' | 'base' | null;
  threads: number | null;
  /** browser/fallback: do começo até o texto (inclui a tentativa no navegador); server: o `ms` do servidor. */
  ms: number;
  /** Motivo da reserva (só `fallback`). */
  reason?: string;
}

/** Uma frase da fala: onde foi sintetizada e quanto levou. Só números, nunca o texto. */
export interface TtsSentence {
  /** `browser`: Kokoro WebGPU no navegador; `server`: /api/voice/speak; `fallback`: falhou no navegador e foi ao servidor. */
  where: 'browser' | 'server' | 'fallback';
  /** Do pedido até o áudio pronto (inclui fila e, na reserva, a tentativa no navegador), em ms. */
  ms: number;
  /** Tempo de síntese informado por quem sintetizou, em ms. */
  synthMs: number;
  /** Duração do áudio, em s. */
  audioS: number;
}

export interface TtsTurn {
  mode: 'interview' | 'coach';
  where: 'browser' | 'server' | 'mixed' | 'none';
  sentences: TtsSentence[];
}

const ttsTurns: TtsTurn[] = [];

const MAX_KEPT = 30;

const keep: TurnTiming[] = [];
let current: TurnTiming | null = null;

if (typeof window !== 'undefined') {
  (window as unknown as { __ilTurnTimings: TurnTiming[] }).__ilTurnTimings = keep;
  (window as unknown as { __ilTtsTurns: TtsTurn[] }).__ilTtsTurns = ttsTurns;
}

/** Começa um turno novo no fim da fala do aluno. */
export function beginTurnTiming(now = performance.now()) {
  abandonTurnTiming();
  current = { marks: { speechEnd: now }, durations: {} };
}

/** Registra um marco do turno em curso (só a primeira vez de cada). */
export function markTurn(mark: TurnMark, now = performance.now()) {
  if (!current || current.marks[mark] !== undefined) return;
  current.marks[mark] = now;
}

export function setTurnSentences(n: number) {
  if (current) current.sentences = n;
}

/** Onde a primeira frase do turno em curso foi sintetizada (chame antes do `finishTurnTiming`). */
export function setTurnTts(first: TtsSentence) {
  if (current && !current.tts) current.tts = { where: first.where, ms: Math.round(first.ms) };
}

/** Onde a fala do aluno do turno em curso foi transcrita (chame antes do `finishTurnTiming`). */
export function setTurnStt(info: SttTurnInfo) {
  if (current) current.stt = info;
}

/** Pedaço `stt_*` da linha `[turn-timing]`. */
export function formatSttTiming(s: SttTurnInfo | undefined): string {
  if (!s) return '';
  return (
    ` stt_where=${s.where}` +
    (s.model ? ` stt_model=${s.model} stt_threads=${s.threads ?? '-'}` : '') +
    ` stt_ms=${Math.round(s.ms)}` +
    (s.reason ? ` stt_fallback=${s.reason}` : '')
  );
}

/** Resumo de onde a fala de um turno rodou. */
export function ttsWhere(sentences: TtsSentence[]): TtsTurn['where'] {
  if (sentences.length === 0) return 'none';
  if (sentences.every((s) => s.where === 'browser')) return 'browser';
  if (sentences.every((s) => s.where === 'server')) return 'server';
  return 'mixed';
}

/** Linha `[tts]` de um turno (sem texto): onde e quanto cada frase levou. */
export function formatTtsTurn(t: TtsTurn): string {
  const per = t.sentences.map((s) => `${s.where[0]}${Math.round(s.ms)}/${Math.round(s.synthMs)}`).join(',');
  const audio = t.sentences.reduce((n, s) => n + s.audioS, 0);
  return `[tts] mode=${t.mode} where=${t.where} sentences=${t.sentences.length} audio=${audio.toFixed(1)}s ms(wait/synth)=${per || '-'}`;
}

/** Guarda a fala de um turno sintetizado (inclui a saudação; o "Repetir" não sintetiza e não entra). */
export function recordTtsTurn(mode: TtsTurn['mode'], sentences: TtsSentence[]) {
  const t: TtsTurn = { mode, where: ttsWhere(sentences), sentences };
  ttsTurns.push(t);
  if (ttsTurns.length > MAX_KEPT) ttsTurns.splice(0, ttsTurns.length - MAX_KEPT);
  console.info(formatTtsTurn(t));
}

const STEPS: [string, TurnMark, TurnMark][] = [
  ['upload', 'speechEnd', 'sent'],
  ['transcribe', 'sent', 'transcribed'],
  ['interviewer', 'transcribed', 'turnReceived'],
  ['tts', 'turnReceived', 'firstAudio'],
  ['total', 'speechEnd', 'firstAudio'],
];

/** Fecha o turno em curso: calcula as durações, guarda e emite a linha no console. */
export function finishTurnTiming() {
  const t = current;
  if (!t) return;
  current = null;
  for (const [name, from, to] of STEPS) {
    const a = t.marks[from];
    const b = t.marks[to];
    if (a !== undefined && b !== undefined) t.durations[name] = Math.round(b - a);
  }
  keep.push(t);
  if (keep.length > MAX_KEPT) keep.splice(0, keep.length - MAX_KEPT);
  const parts = Object.entries(t.durations).map(([k, v]) => `${k}=${v}`);
  const tts = t.tts ? ` tts_where=${t.tts.where} tts_first=${t.tts.ms}` : '';
  console.info(`[turn-timing] ${parts.join(' ')} ms sentences=${t.sentences ?? '-'}${tts}${formatSttTiming(t.stt)}`);
}

/** O turno em curso terminou sem chegar ao primeiro áudio (erro, descartado, interrompido). */
export function abandonTurnTiming() {
  if (current) finishTurnTiming();
}
