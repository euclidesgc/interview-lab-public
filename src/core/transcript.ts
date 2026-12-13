// Legendas (WebVTT) e transcrição (Markdown) de uma chamada. Dá para testar com `node` direto.
//
// Os TEXTOS vêm da transcrição do motor (`InterviewSession.snapshot().transcript`, que só tem
// role/mode/text/blockId/at: nunca as hidden_notes nem a resposta bruta). Os TEMPOS vêm da interface,
// relativos ao início do gravador: quando cada frase do agente começou e terminou de tocar e quando o
// VAD ouviu o aluno. Turno sem tempo da interface (fala digitada, voz indisponível, a interface caiu)
// usa o horário de chegada (`at`) menos o início da gravação, com uma duração estimada.

import type { InterviewEndReason, InterviewTurn, RecordingCue, TranscriptEntry } from '../shared/types';
import { speakerOf, type Speaker, type SpeakerNames } from '../shared/avatars.ts';

/** Ajustes das legendas. */
export const CAPTION_TUNING = {
  /** Uma cue nunca passa disso de texto; frases maiores são quebradas por palavras. */
  maxChars: 84,
  /** Duração estimada de uma fala sem tempo medido: caracteres por segundo, com mínimo e máximo. */
  charsPerSecond: 14,
  minEstimatedMs: 1500,
  maxEstimatedMs: 12000,
} as const;

export interface TranscriptInput {
  /** Transcrição do motor (vazia nos testes sem entrevista). */
  turns: InterviewTurn[];
  /** Tempos medidos na interface. `turn` = índice em `turns` (null = fala avulsa de teste). */
  cues: RecordingCue[];
  /** Date.now() do início do gravador na interface; null se ele nem começou. */
  recordingStartEpochMs: number | null;
  /** Duração do vídeo, em ms (a da chamada, se o vídeo parou no limite); null sem gravação. */
  durationMs: number | null;
  /** O vídeo parou no limite de duração (em minutos) e a chamada seguiu; null ou ausente se não. */
  videoLimitMinutes?: number | null;
  /** Nomes do elenco da sessão (os rótulos saem de `speakerOf`: "Angela", "Miguel (coach)", "Você"). */
  speakers: SpeakerNames;
  title: string;
  /** Começo da chamada (ISO 8601). */
  startedAt: string;
  endReason: InterviewEndReason | null;
  hasVideo: boolean;
}

interface Timed {
  turn: number | null;
  speaker: TranscriptEntry['speaker'];
  text: string;
  startMs: number;
  endMs: number;
  /** Tempo medido na interface (false = estimado pelo horário de chegada). */
  measured: boolean;
}

const END_REASON_TEXT: Record<InterviewEndReason, string> = {
  completed: 'entrevista encerrada por quem entrevista',
  user_ended: 'você encerrou a chamada',
  turn_limit: 'a chamada chegou ao limite de respostas',
  error: 'a chamada caiu por um erro',
  aborted: 'a chamada foi interrompida',
};

const NO_NAMES: SpeakerNames = { interviewer: '-', coach: '-' };
const whoOf = (role: InterviewTurn['role'], mode: InterviewTurn['mode']): Speaker => speakerOf({ role, mode }, NO_NAMES).speaker;

function estimateMs(text: string): number {
  const ms = (text.length / CAPTION_TUNING.charsPerSecond) * 1000;
  return Math.round(Math.min(CAPTION_TUNING.maxEstimatedMs, Math.max(CAPTION_TUNING.minEstimatedMs, ms)));
}

/** Junta os tempos da interface com os textos do motor, em ordem de tempo. */
function timeline(input: TranscriptInput): Timed[] {
  const out: Timed[] = [];
  const byTurn = new Map<number, RecordingCue[]>();
  for (const c of input.cues) {
    if (!(c.endMs >= c.startMs) || !c.text.trim()) continue;
    if (c.turn !== null && input.turns[c.turn]) {
      const list = byTurn.get(c.turn) ?? [];
      list.push(c);
      byTurn.set(c.turn, list);
    } else if (c.turn === null && input.turns.length === 0) {
      // Teste sem entrevista (IL_NO_INTERVIEW): não há texto do motor, vale o da interface.
      out.push({ turn: null, speaker: whoOf(c.role, c.mode), text: c.text, startMs: c.startMs, endMs: c.endMs, measured: true });
    }
  }
  const base = input.recordingStartEpochMs ?? Date.parse(input.turns[0]?.at ?? input.startedAt);
  input.turns.forEach((t, i) => {
    const speaker = whoOf(t.role, t.mode);
    const cues = byTurn.get(i);
    if (cues?.length) {
      // Quem entrevista ou o coach: uma cue por frase tocada (e de novo se o aluno pediu "Repetir"). Os textos das frases
      // vieram da mesma fala; o aluno: o intervalo do VAD com o texto do motor.
      for (const c of cues) {
        const text = t.role === 'student' ? t.text : c.text;
        out.push({ turn: i, speaker, text, startMs: c.startMs, endMs: c.endMs, measured: true });
      }
      return;
    }
    const at = Date.parse(t.at);
    const startMs = Number.isFinite(at) ? Math.max(0, at - base) : 0;
    out.push({ turn: i, speaker, text: t.text, startMs, endMs: startMs + estimateMs(t.text), measured: false });
  });
  return out.sort((a, b) => a.startMs - b.startMs);
}

/** Quebra uma fala em pedaços de até `maxChars`, por palavras, dividindo o tempo pelo tamanho. */
function splitCue(c: Timed): Timed[] {
  const flat = c.text.replace(/\s+/g, ' ').trim();
  const words = flat.split(' ');
  // Pedaços de tamanho parecido: evita sobrar uma palavra solta (ex.: "role.") numa cue curtinha.
  const n = Math.ceil(flat.length / CAPTION_TUNING.maxChars);
  const target = flat.length / n;
  const parts: string[] = [];
  let cur = '';
  for (const w of words) {
    const next = cur.length + 1 + w.length;
    if (cur && (next > CAPTION_TUNING.maxChars || (next > target && parts.length < n - 1))) {
      parts.push(cur);
      cur = w;
    } else cur = cur ? `${cur} ${w}` : w;
  }
  if (cur) parts.push(cur);
  if (parts.length <= 1) return [c];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const span = c.endMs - c.startMs;
  let t = c.startMs;
  return parts.map((text, i) => {
    const end = i === parts.length - 1 ? c.endMs : t + (span * text.length) / total;
    const piece = { ...c, text, startMs: t, endMs: end };
    t = end;
    return piece;
  });
}

function vttTime(ms: number): string {
  const v = Math.max(0, Math.round(ms));
  const h = Math.floor(v / 3_600_000);
  const m = Math.floor((v % 3_600_000) / 60_000);
  const s = Math.floor((v % 60_000) / 1000);
  const f = v % 1000;
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(h)}:${p(m)}:${p(s)}.${p(f, 3)}`;
}

function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

const escapeVtt = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function buildTranscripts(input: TranscriptInput): { vtt: string; md: string; entries: TranscriptEntry[] } {
  const names: Record<Speaker, string> = {
    interviewer: speakerOf({ role: 'interviewer', mode: 'interview' }, input.speakers).label,
    coach: speakerOf({ role: 'interviewer', mode: 'coach' }, input.speakers).label,
    student: speakerOf({ role: 'student', mode: 'interview' }, input.speakers).label,
  };
  const items = timeline(input);

  // WebVTT: uma cue por frase (quebrada se for longa), com a voz de quem fala.
  const lines = ['WEBVTT', ''];
  let n = 0;
  for (const item of items) {
    for (const c of splitCue(item)) {
      const end = Math.max(c.endMs, c.startMs + 300);
      lines.push(String(++n), `${vttTime(c.startMs)} --> ${vttTime(end)}`, `<v ${names[c.speaker]}>${escapeVtt(c.text)}`, '');
    }
  }
  const vtt = lines.join('\n');

  // Transcrição: um parágrafo por turno (as frases de quem entrevista juntas), no tempo da primeira frase.
  const entries: TranscriptEntry[] = [];
  const seen = new Set<number>();
  for (const item of items) {
    if (item.turn !== null) {
      if (seen.has(item.turn)) continue; // frases seguintes do mesmo turno, ou "Repetir"
      seen.add(item.turn);
      const t = input.turns[item.turn];
      entries.push({ atMs: item.startMs, speaker: item.speaker, name: names[item.speaker], text: t.text });
    } else {
      entries.push({ atMs: item.startMs, speaker: item.speaker, name: names[item.speaker], text: item.text });
    }
  }

  const started = new Date(input.startedAt);
  const date = Number.isFinite(started.getTime())
    ? started.toLocaleString('pt-BR', { dateStyle: 'long', timeStyle: 'short' })
    : input.startedAt;
  const md = [
    `# Transcrição: ${input.title}`,
    '',
    `- Data: ${date}`,
    `- Duração: ${input.durationMs !== null ? clock(input.durationMs) : 'sem gravação'}`,
    ...(input.endReason ? [`- Como terminou: ${END_REASON_TEXT[input.endReason]}`] : []),
    `- Gravação: ${input.hasVideo ? 'gravacao.webm (legendas em legendas.vtt)' : 'não gravada'}`,
    ...(input.hasVideo && typeof input.videoLimitMinutes === 'number'
      ? [`- Vídeo: parou aos ${input.videoLimitMinutes} min, o limite de duração do vídeo por chamada; a transcrição cobre a chamada inteira`]
      : []),
    '',
    input.hasVideo
      ? `Os tempos contam do início da gravação. Falas marcadas como ${names.coach} são a ajuda em português.`
      : `Os tempos contam do início da chamada. Falas marcadas como ${names.coach} são a ajuda em português.`,
    '',
    ...entries.map((e) => `**[${clock(e.atMs ?? 0)}] ${e.name}:** ${e.text.replace(/\s+/g, ' ').trim()}\n`),
  ].join('\n');

  return { vtt, md, entries };
}
