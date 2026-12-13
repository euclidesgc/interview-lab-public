// Gravação da chamada no servidor.
//
// - A interface compõe a chamada num canvas e grava com o MediaRecorder (src/renderer/src/recorder.ts);
//   cada pedaço (1 s) chega por HTTP com um número de sequência e é anexado, em
//   ordem, a <pasta da sessão>/gravacao.webm. Pedaços fora de ordem esperam na memória (com teto).
// - Uma gravação por usuário por vez (`recId`). A pasta vem da sessão de entrevista do usuário,
//   resolvida no servidor (nunca um caminho do cliente).
// - Finalização idempotente: corrige a duração do WebM (webmDuration.ts), escreve
//   legendas.vtt e transcricao.md (transcript.ts) e um gravacao.json com o que o relatório precisa
//   depois (duração, se dá para buscar, a transcrição com tempos). Depois entrega os arquivos ao
//   armazenamento (`Storage.persistSession`: no disco não faz nada; com o Postgres + S3 sobe para o bucket e
//   apaga a cópia local). O estado `ready` sai logo; enquanto o envio não termina, a mídia é lida da
//   pasta local.
//   Gatilhos: `stop` da interface (o normal), prazo depois do fim da entrevista, todos os streams de
//   eventos do usuário fechados por um tempo sem pedaços chegando, outra gravação do mesmo usuário e
//   o desligamento do servidor.
// - O estado vai para o stream de eventos do usuário (`{type:'recording', info}`).
// - Mídia: GET /api/recordings/<sessão>/{video,vtt,transcript.md}, com Range (206/416) e conferência
//   do dono; o navegador usa uma URL assinada (signing.ts) porque o <video> não manda o login.
// - Vídeo: só quando o aluno ligou a opção "Gravar a chamada em vídeo" (UserSettings.recordVideo,
//   guardada por aluno e desligada por padrão). O valor é lido no começo de cada chamada e vale até o
//   fim dela (`Rec.record`); mudar a opção no meio não muda a chamada em andamento. Desligada, a
//   gravação é "só transcrição" mesmo que a interface peça vídeo: os pedaços são recusados e nenhum
//   gravacao.webm é criado. A transcrição sai sempre, com as legendas (legendas.vtt) junto.
// - Desligar a opção não esconde nem apaga os vídeos das chamadas já gravadas.
// - Limite de duração do vídeo: a configuração do sistema (`SystemSettings.recordingMaxMinutes`, mudada
//   pelo admin) é lida no começo de cada chamada e fica congelada nela (`Rec.maxVideoMs`). Quem para
//   o vídeo é a interface, que avisa (`videoLimitReached`). Como garantia, o servidor conta o tempo a
//   partir da chegada do primeiro pedaço (e não do `begin`: o preparo do compositor não gasta a folga)
//   e recusa, antes de ler o corpo, o que chega depois do limite mais a folga (`limitGraceMs`), com
//   409 `limite_video`. Nos dois casos o vídeo fecha de vez (`Rec.videoLimited`): nada mais é anexado
//   ao arquivo. A chamada segue: os tempos das falas continuam chegando, e no fim a gravação fica
//   `ready`, com o vídeo até o limite e `videoLimitMinutes` no gravacao.json. Não é um erro.

import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, renameSync, statSync, writeFileSync, writeSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type {
  RecordingBeginResult,
  RecordingCue,
  RecordingInfo,
  RecordingState,
  SessionReport,
  SessionSummary,
  TranscriptEntry,
  InterviewTurn,
  InterviewEndReason,
} from '../shared/types';
import { DEFAULT_SYSTEM_SETTINGS, validRecordingMaxMinutes } from '../shared/systemSettings';
import type { InterviewSession } from '../core/interview/engine';
import { buildTranscripts } from '../core/transcript';
import { castSpeakerNames, DEFAULT_CAST, LEGACY_SPEAKER_NAMES, parseSpeakerNames } from '../shared/avatars';
import { patchWebmDuration } from '../core/webmDuration';
import type { ServerConfig } from './config';
import type { EventHub } from './events';
import { HttpError } from './http';
import type { SessionFileName, Storage, StoredSession } from './storage';
import type { UrlSigner } from './signing';

const VIDEO_FILE = 'gravacao.webm';
const VTT_FILE = 'legendas.vtt';
const MD_FILE = 'transcricao.md';
const META_FILE = 'gravacao.json';
/** Pedaços guardados enquanto a pasta não existe (~3 min de vídeo). */
const MAX_PENDING_BYTES = 64 * 1024 * 1024;
/** Pedaços fora de ordem à espera do que falta. Um pedaço perdido não pode encher a memória. */
const MAX_EARLY_BYTES = 32 * 1024 * 1024;
/** Maior pedaço aceito (o MediaRecorder manda ~300 KB por segundo a 2,5 Mbps). */
export const MAX_CHUNK_BYTES = 16 * 1024 * 1024;
const MAX_CUES = 5000;
/** Depois do `stop` com pedaços ainda a caminho, espera eles por este tempo. */
const STRAGGLER_MS = 5000;
/** Código do 409 de um pedaço recusado porque o vídeo passou do limite de duração (não é um erro da gravação). */
export const VIDEO_LIMIT_CODE = 'limite_video';

type InterviewLike = Pick<InterviewSession, 'id' | 'sessionDir' | 'snapshot' | 'speakers' | 'roteiroTitle' | 'startedAtIso'>;

interface Rec {
  id: string;
  userId: string;
  sessionId: string | null;
  interview: InterviewLike | null;
  dir: string | null;
  /** Esta chamada é gravada em vídeo: a interface pediu e a opção do aluno estava ligada no começo. */
  record: boolean;
  /** Limite de duração do vídeo desta chamada, lido no começo e congelado: em minutos e em ms. */
  maxVideoMinutes: number;
  maxVideoMs: number;
  /** Chegada do primeiro pedaço: é de onde o servidor conta o limite (null: nenhum pedaço ainda). */
  firstChunkAt: number | null;
  /**
   * O vídeo parou no limite de duração (a interface avisou, ou o servidor recusou um pedaço atrasado
   * demais). Trava: daqui em diante nenhum pedaço é aceito. A chamada segue.
   */
  videoLimited: boolean;
  mimeType: string | null;
  fd: number | null;
  nextSeq: number;
  early: Map<number, Buffer>;
  earlyBytes: number;
  pending: Buffer[];
  pendingBytes: number;
  bytes: number;
  cues: RecordingCue[];
  epochMs: number | null;
  beganAt: number;
  lastChunkAt: number;
  /** Quando a interface mandou o `stop` e quando a entrevista terminou (para a duração da chamada). */
  stopAt: number | null;
  interviewEndedAt: number | null;
  /** Duração do vídeo medida na interface (a do corte, se ele parou no limite). */
  measuredMs: number | null;
  /** Quantos pedaços a interface disse ter mandado (no `stop`). */
  expectedChunks: number | null;
  state: RecordingState;
  finalized: boolean;
  deadline: NodeJS.Timeout | null;
  durationMs: number | null;
  seekable: boolean;
  vtt: string | null;
  /** O legendas.vtt foi escrito (junto com a transcrição, com ou sem vídeo). */
  hasVtt: boolean;
  transcript: TranscriptEntry[];
  error: string | null;
  finalizedAt: number;
}

/** O que fica em gravacao.json: o relatório de uma sessão passada sai daqui (sem as anotações do motor). */
interface RecordingMeta {
  version: 1;
  /** Id da sessão de entrevista (ou da gravação, num teste sem entrevista). */
  sessionId: string;
  recId: string;
  state: RecordingState;
  hasVideo: boolean;
  /** Existe um legendas.vtt (ausente nos arquivos antigos: vale o `hasVideo`). */
  hasVtt?: boolean;
  /** Duração do vídeo. */
  durationMs: number | null;
  /**
   * O vídeo parou no limite de duração e a chamada seguiu: o limite, em minutos, que valia nela
   * (null se não parou; ausente nos arquivos antigos).
   */
  videoLimitMinutes?: number | null;
  /** Duração da chamada, quando o vídeo parou no limite e ficou mais curto que ela (null nos outros casos). */
  callDurationMs?: number | null;
  seekable: boolean;
  mimeType: string | null;
  bytes: number;
  error: string | null;
  transcript: TranscriptEntry[];
  title: string;
  startedAt: string;
  finalizedAt: string;
}

const log = (m: string) => console.log(`[gravação] ${m}`);

function stamp(d = new Date()): string {
  return d.toISOString().replace(/[:.]/g, '-');
}

function writeAtomic(file: string, text: string) {
  writeFileSync(`${file}.tmp`, text, 'utf8');
  renameSync(`${file}.tmp`, file);
}

function validCue(c: unknown): RecordingCue | null {
  const x = c as RecordingCue;
  if (!x || typeof x !== 'object') return null;
  if (x.role !== 'interviewer' && x.role !== 'student') return null;
  if (x.mode !== 'interview' && x.mode !== 'coach') return null;
  if (typeof x.text !== 'string' || !x.text.trim() || x.text.length > 4000) return null;
  if (!Number.isFinite(x.startMs) || !Number.isFinite(x.endMs) || x.startMs < 0 || x.endMs < x.startMs) return null;
  if (x.turn !== null && !(Number.isInteger(x.turn) && x.turn >= 0)) return null;
  return { turn: x.turn, role: x.role, mode: x.mode, text: x.text, startMs: x.startMs, endMs: x.endMs };
}

const RECID_RE = /^[0-9a-f-]{36}$/;
const MEDIA_NAMES: Record<string, { file: SessionFileName; type: string; ext: string }> = {
  video: { file: VIDEO_FILE, type: 'video/webm', ext: 'webm' },
  vtt: { file: VTT_FILE, type: 'text/vtt; charset=utf-8', ext: 'vtt' },
  'transcript.md': { file: MD_FILE, type: 'text/markdown; charset=utf-8', ext: 'md' },
};

export interface RecordingDeps {
  config: ServerConfig;
  storage: Storage;
  events: EventHub;
  signer: UrlSigner;
  /** Sessão de entrevista atual do usuário com esse id (ou null). */
  findInterview(userId: string, sessionId: string): InterviewLike | null;
}

export class Recordings {
  private recs = new Map<string, Rec>();
  /** Última gravação de cada usuário (para `info`). */
  private latest = new Map<string, Rec>();
  private goneTimers = new Map<string, NodeJS.Timeout>();

  constructor(private readonly d: RecordingDeps) {
    d.events.onIdle((userId) => this.noteStreamsGone(userId));
  }

  /**
   * Recusa pedaços de vídeo de uma gravação que não é deste aluno (404), que é só de transcrição
   * (403: a opção dele estava desligada quando a chamada começou) ou cujo vídeo já passou do limite
   * de duração (409 `limite_video`). A rota chama antes de ler o corpo.
   */
  requireVideo(userId: string, recId: unknown) {
    const rec = this.own(userId, recId);
    if (!rec.record) {
      throw new HttpError(403, 'Esta chamada não está sendo gravada em vídeo. Para gravar as próximas, ligue a opção em Configurações.');
    }
    this.checkVideoLimit(rec);
  }

  /**
   * O limite de duração do vídeo, visto do servidor. O relógio começa na chegada do primeiro pedaço;
   * o que chega depois do limite mais a folga é recusado e fecha o vídeo de vez.
   */
  private checkVideoLimit(rec: Rec) {
    if (!rec.videoLimited) {
      if (rec.finalized) return; // `chunk` responde que a gravação já terminou
      const now = Date.now();
      if (rec.firstChunkAt === null) {
        rec.firstChunkAt = now;
        return;
      }
      if (now - rec.firstChunkAt <= rec.maxVideoMs + this.d.config.recording.limitGraceMs) return;
      // A duração medida na interface é a de um vídeo que ela não parou: não serve para este arquivo.
      rec.measuredMs = null;
      this.closeVideo(rec, 'pedaço recusado: chegou depois do limite e da folga');
    }
    throw new HttpError(
      409,
      `O vídeo desta chamada chegou ao limite de ${rec.maxVideoMinutes} min. A chamada continua, com as legendas e a transcrição.`,
      VIDEO_LIMIT_CODE,
    );
  }

  /** Fecha o vídeo no limite de duração (uma vez só). A gravação continua aberta para os tempos das falas. */
  private closeVideo(rec: Rec, why: string) {
    rec.videoLimited = true;
    // Pedaços fora de ordem à espera do que falta: o que falta não vai mais entrar.
    rec.early.clear();
    rec.earlyBytes = 0;
    log(`[${rec.userId}] o vídeo parou no limite de ${rec.maxVideoMinutes} min (${why}); a chamada segue`);
    this.emit(rec);
    // O `stop` já tinha vindo e esperava pedaços que não entram mais.
    if (rec.expectedChunks !== null) this.finalize(rec, 'fim da chamada');
  }

  // -------------------------------------------------------------------------
  // Entrada da interface.

  /**
   * `allowVideo`: a opção "Gravar a chamada em vídeo" deste aluno, lida do armazenamento pela rota
   * neste instante. Síncrono de propósito: entre conferir que a chamada ainda não tem gravação e
   * registrar a nova não pode haver espera.
   * `maxVideoMinutes`: o limite de duração do vídeo (configuração do sistema), também lido pela rota
   * neste instante; fica congelado nesta gravação. Valor fora da faixa: o padrão, nunca "sem limite".
   */
  begin(
    userId: string,
    req: Record<string, unknown>,
    allowVideo: boolean,
    maxVideoMinutes: number = DEFAULT_SYSTEM_SETTINGS.recordingMaxMinutes,
  ): RecordingBeginResult {
    const limitMinutes = validRecordingMaxMinutes(maxVideoMinutes) ? maxVideoMinutes : DEFAULT_SYSTEM_SETTINGS.recordingMaxMinutes;
    const maxVideoMs = limitMinutes * this.d.config.recording.minuteMs;
    // Opção desligada: vira "só transcrição", mesmo que a interface peça vídeo.
    const record = allowVideo === true && req.record === true;
    const mimeType = typeof req.mimeType === 'string' && /^video\/webm(;\s*codecs=[\w.,]+)?$/.test(req.mimeType) ? req.mimeType : null;
    if (record && !mimeType) return { ok: false, error: 'Formato de gravação inválido.' };

    let interview: InterviewLike | null = null;
    let dir: string | null = null;
    if (typeof req.sessionId === 'string') {
      interview = this.d.findInterview(userId, req.sessionId);
      if (!interview) return { ok: false, error: 'Sessão de entrevista não encontrada.' };
      if ([...this.recs.values()].some((r) => r.userId === userId && r.sessionId === req.sessionId))
        return { ok: false, error: 'Esta chamada já tem uma gravação (a tela foi recarregada).' };
      dir = interview.sessionDir;
    } else if (req.sessionId === null && !this.d.config.production) {
      // Só desenvolvimento e testes: gravação sem entrevista, numa pasta própria com nome reconhecível.
      try {
        dir = path.join(this.d.storage.sessionsDir(userId), `${stamp()}-teste`);
        mkdirSync(dir, { recursive: true });
      } catch {
        return { ok: false, error: 'Não foi possível criar a pasta de teste.' };
      }
    } else {
      return { ok: false, error: 'Sessão de entrevista não encontrada.' };
    }

    // Uma por usuário: a anterior que ainda estiver aberta fecha com o que tem.
    for (const r of this.recs.values()) if (r.userId === userId && !r.finalized) this.finalize(r, 'outra gravação começou', true);

    const rec: Rec = {
      id: randomUUID(),
      userId,
      sessionId: interview ? interview.id : null,
      interview,
      dir,
      record,
      maxVideoMinutes: limitMinutes,
      maxVideoMs,
      firstChunkAt: null,
      videoLimited: false,
      mimeType,
      fd: null,
      nextSeq: 0,
      early: new Map(),
      earlyBytes: 0,
      pending: [],
      pendingBytes: 0,
      bytes: 0,
      cues: [],
      epochMs: null,
      beganAt: Date.now(),
      lastChunkAt: Date.now(),
      stopAt: null,
      interviewEndedAt: null,
      measuredMs: null,
      expectedChunks: null,
      state: 'recording',
      finalized: false,
      deadline: null,
      durationMs: null,
      seekable: false,
      vtt: null,
      hasVtt: false,
      transcript: [],
      error: null,
      finalizedAt: 0,
    };
    this.recs.set(rec.id, rec);
    this.latest.set(userId, rec);
    log(`[${userId}] começou${record ? ` (${mimeType}, vídeo até ${limitMinutes} min)` : ' (só transcrição)'}${interview ? '' : ' [teste sem entrevista]'}`);
    this.emit(rec);
    return { ok: true, recId: rec.id, record, ...(record ? { maxVideoMs, maxVideoMinutes: limitMinutes } : {}) };
  }

  /**
   * A interface parou o vídeo porque ele chegou ao limite de duração desta chamada; o último pedaço
   * já veio (os pedidos da gravação chegam em fila). Fecha o vídeo; a chamada segue. Idempotente.
   */
  videoLimitReached(userId: string, recId: unknown, videoMs: unknown) {
    const rec = this.own(userId, recId);
    if (typeof videoMs !== 'number' || !Number.isFinite(videoMs) || videoMs <= 0) throw new HttpError(400, 'Duração do vídeo inválida.');
    if (!rec.record || rec.finalized || rec.videoLimited) return;
    rec.measuredMs = videoMs;
    this.closeVideo(rec, 'a interface parou o vídeo');
  }

  started(userId: string, recId: unknown, epochMs: unknown) {
    const rec = this.own(userId, recId);
    if (typeof epochMs === 'number' && Number.isFinite(epochMs)) rec.epochMs = epochMs;
  }

  chunk(userId: string, recId: unknown, seqRaw: unknown, buf: Buffer) {
    this.requireVideo(userId, recId);
    const rec = this.own(userId, recId);
    const seq = Number(seqRaw);
    if (!Number.isInteger(seq) || seq < 0) throw new HttpError(400, 'Pedaço da gravação inválido.');
    if (rec.finalized || !rec.record) throw new HttpError(409, 'A gravação já terminou.');
    if (seq < rec.nextSeq || rec.early.has(seq)) return; // repetido (nova tentativa da interface)
    if (rec.earlyBytes + buf.length > MAX_EARLY_BYTES) {
      if (!rec.error) log(`[${rec.userId}] pedaços fora de ordem demais; esperando o ${rec.nextSeq}`);
      rec.error = 'Parte da gravação se perdeu na conexão.';
      throw new HttpError(409, rec.error);
    }
    rec.early.set(seq, buf);
    rec.earlyBytes += buf.length;
    while (rec.early.has(rec.nextSeq)) {
      const next = rec.early.get(rec.nextSeq)!;
      rec.early.delete(rec.nextSeq);
      rec.earlyBytes -= next.length;
      rec.nextSeq++;
      this.writeChunk(rec, next);
    }
    rec.lastChunkAt = Date.now();
    if (rec.expectedChunks !== null && rec.nextSeq >= rec.expectedChunks) this.finalize(rec, 'fim da chamada');
  }

  cue(userId: string, recId: unknown, cue: unknown) {
    const rec = this.own(userId, recId);
    const c = validCue(cue);
    if (!c) throw new HttpError(400, 'Tempo de fala inválido.');
    if (!rec.finalized && rec.cues.length < MAX_CUES) rec.cues.push(c);
  }

  stop(userId: string, recId: unknown, measuredMs: unknown, chunks: unknown) {
    const rec = this.own(userId, recId);
    if (rec.finalized) return;
    rec.stopAt ??= Date.now();
    // Vídeo que parou no limite: a duração dele já ficou decidida no corte (a de agora é a da chamada).
    if (!rec.videoLimited && typeof measuredMs === 'number' && Number.isFinite(measuredMs) && measuredMs > 0) rec.measuredMs = measuredMs;
    const expected = Number.isInteger(chunks) && (chunks as number) >= 0 ? (chunks as number) : null;
    // Depois do corte no limite nenhum pedaço entra mais: não há o que esperar.
    if (rec.record && !rec.videoLimited && expected !== null && rec.nextSeq < expected) {
      // Ainda há pedaços a caminho: fecha quando chegarem (ou no prazo, com o que tiver).
      rec.expectedChunks = expected;
      if (rec.deadline) clearTimeout(rec.deadline);
      rec.deadline = setTimeout(() => this.finalize(rec, 'fim da chamada (faltaram pedaços)'), STRAGGLER_MS);
      return;
    }
    this.finalize(rec, 'fim da chamada');
  }

  info(userId: string): RecordingInfo | null {
    const rec = this.latest.get(userId);
    return rec ? this.toInfo(rec) : null;
  }

  // -------------------------------------------------------------------------
  // Fim da entrevista, abas fechadas e desligamento.

  /** A entrevista terminou: a interface manda o `stop`; se não mandar, finaliza no prazo. */
  noteInterviewEnded(userId: string, sessionId: string, sessionDir: string | null) {
    // Gravação desta sessão que ainda vai escrever na pasta (aberta, ou fechando neste instante).
    let pending = false;
    for (const rec of this.recs.values()) {
      if (rec.userId !== userId || rec.sessionId !== sessionId) continue;
      rec.interviewEndedAt ??= Date.now();
      if (!rec.finalizedAt) pending = true;
      if (rec.finalized || rec.deadline) continue;
      rec.deadline = setTimeout(() => this.finalize(rec, 'prazo depois do fim da entrevista'), this.d.config.recording.endGraceMs);
    }
    // O session.json está completo: entrega já (com gravação aberta, ele sai de novo na finalização,
    // e só então a pasta local pode ser apagada).
    if (sessionDir) void this.persist(userId, sessionDir, ['session.json'], pending ? 'session.json' : 'sessão', !pending);
  }

  /** O último stream de eventos do usuário fechou: se ele não voltar e os pedaços pararem, fecha a gravação. */
  private noteStreamsGone(userId: string) {
    const open = [...this.recs.values()].some((r) => r.userId === userId && !r.finalized);
    if (!open || this.goneTimers.has(userId)) return;
    const check = () => {
      this.goneTimers.delete(userId);
      if (this.d.events.hasListeners(userId)) return;
      const goneMs = this.d.config.recording.goneMs;
      let wait = 0;
      for (const rec of this.recs.values()) {
        if (rec.userId !== userId || rec.finalized) continue;
        const idle = Date.now() - rec.lastChunkAt;
        if (idle >= goneMs || !rec.record) this.finalize(rec, 'a interface se desconectou');
        else wait = Math.max(wait, goneMs - idle);
      }
      if (wait) this.goneTimers.set(userId, setTimeout(check, wait + 50));
    };
    this.goneTimers.set(userId, setTimeout(check, this.d.config.recording.goneMs));
  }

  /** Desligamento: fecha todas as gravações com o que chegou (síncrono). */
  finalizeAll() {
    for (const t of this.goneTimers.values()) clearTimeout(t);
    this.goneTimers.clear();
    for (const rec of this.recs.values()) this.finalize(rec, 'servidor desligando', true);
  }

  // -------------------------------------------------------------------------
  // Escrita e finalização.

  private own(userId: string, recId: unknown): Rec {
    const rec = typeof recId === 'string' && RECID_RE.test(recId) ? this.recs.get(recId) : undefined;
    if (!rec || rec.userId !== userId) throw new HttpError(404, 'Gravação não encontrada.');
    return rec;
  }

  private resolveDir(rec: Rec) {
    if (!rec.dir && rec.interview) rec.dir = rec.interview.sessionDir;
  }

  private writeChunk(rec: Rec, buf: Buffer) {
    this.resolveDir(rec);
    if (!rec.dir) {
      if (rec.pendingBytes + buf.length > MAX_PENDING_BYTES) {
        if (!rec.error) log(`[${rec.userId}] pasta da sessão indisponível; descartando pedaços`);
        rec.error = 'Não foi possível criar a pasta da sessão.';
        return;
      }
      rec.pending.push(buf);
      rec.pendingBytes += buf.length;
      return;
    }
    try {
      if (rec.fd === null) {
        rec.fd = openSync(path.join(rec.dir, VIDEO_FILE), 'w');
        for (const p of rec.pending) writeSync(rec.fd, p);
        rec.pending = [];
        rec.pendingBytes = 0;
      }
      if (buf.length) writeSync(rec.fd, buf);
      rec.bytes += buf.length;
    } catch (e) {
      if (!rec.error) log(`[${rec.userId}] falha ao gravar: ${(e as Error).message}`);
      rec.error = 'Não foi possível gravar o vídeo no disco.';
    }
  }

  /** Finaliza uma vez só. `sync` = agora (desligando); senão logo depois de avisar ("Preparando a gravação…"). */
  private finalize(rec: Rec, why: string, sync = false) {
    if (rec.finalized) return;
    rec.finalized = true;
    if (rec.deadline) clearTimeout(rec.deadline);
    rec.deadline = null;
    rec.state = 'finalizing';
    if (sync) {
      this.finishWork(rec, why);
      return;
    }
    this.emit(rec);
    setImmediate(() => this.finishWork(rec, why));
  }

  private finishWork(rec: Rec, why: string) {
    try {
      this.resolveDir(rec);
      if (rec.dir && rec.fd === null && rec.pending.length) this.writeChunk(rec, Buffer.alloc(0));
      if (rec.fd !== null) {
        closeSync(rec.fd);
        rec.fd = null;
      }
      rec.early.clear();
      rec.earlyBytes = 0;
      let hasVideo = false;
      if (rec.record) {
        const file = rec.dir ? path.join(rec.dir, VIDEO_FILE) : null;
        if (!file || !existsSync(file) || statSync(file).size === 0) {
          rec.error = rec.dir ? 'A gravação não recebeu nenhum quadro.' : 'Não foi possível criar a pasta da sessão.';
        } else {
          const measured = rec.measuredMs ?? Math.max(0, rec.lastChunkAt - (rec.epochMs ?? rec.beganAt));
          const t0 = Date.now();
          const r = patchWebmDuration(file, measured);
          hasVideo = true;
          rec.seekable = r.patched;
          rec.durationMs = r.durationMs ?? measured;
          if (!r.patched) {
            rec.error = 'O vídeo foi salvo, mas sem a duração: a barra de tempo pode não funcionar.';
            log(`[${rec.userId}] duração não corrigida: ${r.reason ?? '?'}`);
          }
          const mb = (statSync(file).size / 1048576).toFixed(1);
          log(
            `[${rec.userId}] finalizada (${why}): ${mb} MB, ${((rec.durationMs ?? 0) / 1000).toFixed(1)} s (${r.source ?? 'sem duração'}, medida ${(measured / 1000).toFixed(1)} s), ` +
              `${r.scan?.clusters ?? 0} clusters, ${r.scan?.blocks ?? 0} blocos${r.scan?.truncated ? ', cortado no fim' : ''}, patch em ${Date.now() - t0} ms`,
          );
        }
      } else {
        log(`[${rec.userId}] finalizada (${why}), só transcrição`);
      }
      // Só há corte no limite se sobrou um vídeo para mostrar.
      if (!hasVideo) rec.videoLimited = false;
      const videoLimitMinutes = rec.videoLimited ? rec.maxVideoMinutes : null;
      // Vídeo cortado no limite: a chamada durou mais que ele. A duração dela vai até o `stop` da
      // interface (ou, sem ele, até o fim da entrevista ou até agora).
      const callDurationMs = rec.videoLimited
        ? Math.round(Math.max(rec.durationMs ?? 0, (rec.stopAt ?? rec.interviewEndedAt ?? Date.now()) - rec.beganAt))
        : null;
      const files: SessionFileName[] = [];
      if (rec.dir) {
        const snap = rec.interview?.snapshot();
        const startedAt = rec.interview?.startedAtIso ?? new Date(rec.beganAt).toISOString();
        const title = rec.interview?.roteiroTitle ?? 'Teste de gravação (sem entrevista)';
        const t = buildTranscripts({
          turns: snap?.transcript ?? [],
          cues: rec.cues,
          recordingStartEpochMs: rec.epochMs ?? rec.beganAt,
          durationMs: hasVideo ? (callDurationMs ?? rec.durationMs) : null,
          videoLimitMinutes,
          // Teste de gravação sem entrevista: os nomes do elenco padrão.
          speakers: rec.interview?.speakers ?? castSpeakerNames(DEFAULT_CAST),
          title,
          startedAt,
          endReason: snap?.endReason ?? null,
          hasVideo,
        });
        writeAtomic(path.join(rec.dir, MD_FILE), t.md);
        files.push(MD_FILE);
        // As legendas saem sempre junto com a transcrição, com ou sem vídeo.
        writeAtomic(path.join(rec.dir, VTT_FILE), t.vtt);
        rec.hasVtt = true;
        files.push(VTT_FILE);
        if (hasVideo) files.push(VIDEO_FILE);
        rec.vtt = hasVideo ? t.vtt : null;
        rec.transcript = t.entries;
        if (!hasVideo) rec.durationMs = null;
        rec.state = hasVideo ? 'ready' : rec.record ? 'error' : 'off';
        const meta: RecordingMeta = {
          version: 1,
          sessionId: rec.sessionId ?? rec.id,
          recId: rec.id,
          state: rec.state,
          hasVideo,
          hasVtt: rec.hasVtt,
          durationMs: rec.durationMs,
          videoLimitMinutes,
          callDurationMs,
          seekable: rec.seekable,
          mimeType: rec.mimeType,
          bytes: rec.bytes,
          error: rec.error,
          transcript: rec.transcript,
          title,
          startedAt,
          finalizedAt: new Date().toISOString(),
        };
        writeAtomic(path.join(rec.dir, META_FILE), JSON.stringify(meta, null, 2));
        files.push(META_FILE);
        if (rec.interview) files.push('session.json');
      } else {
        rec.durationMs = null;
        rec.state = rec.record ? 'error' : 'off';
      }
      rec.finalizedAt = Date.now();
      // Já dá para ver o relatório (a mídia sai da pasta local); o envio ao armazenamento segue por trás.
      this.emit(rec);
      if (rec.dir && files.length) {
        // A pasta só pode ser apagada depois do envio se a entrevista também já terminou.
        const final = !rec.interview || rec.interview.snapshot().endReason !== null;
        void this.persist(rec.userId, rec.dir, files, 'gravação', final).then((note) => {
          if (note && !rec.error) {
            rec.error = note;
            this.emit(rec);
          }
        });
      }
    } catch (e) {
      log(`[${rec.userId}] falha ao finalizar: ${(e as Error).message}`);
      rec.state = 'error';
      rec.error = rec.record ? 'Não foi possível finalizar a gravação.' : 'Não foi possível finalizar a transcrição.';
      rec.finalizedAt = Date.now();
      this.emit(rec);
    }
  }

  /** Entrega os arquivos ao armazenamento. Devolve o aviso dele (ex.: o vídeo ainda não foi enviado), se houver. */
  private async persist(userId: string, dir: string, files: SessionFileName[], what: string, final: boolean): Promise<string | null> {
    try {
      return (await this.d.storage.persistSession(userId, dir, files, { final })).note;
    } catch (e) {
      log(`[${userId}] falha ao guardar ${what}: ${(e as Error).message}`);
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Estado e URLs.

  /** Links assinados da mídia de uma sessão. */
  private urls(userId: string, sid: string, hasVideo: boolean, hasVtt = hasVideo) {
    const { query, expiresAt } = this.d.signer.sign(userId, sid);
    const base = `/api/recordings/${sid}`;
    return {
      videoUrl: hasVideo ? `${base}/video?${query}` : null,
      downloads: {
        video: hasVideo ? `${base}/video?${query}&download=1` : null,
        vtt: hasVtt ? `${base}/vtt?${query}&download=1` : null,
        md: `${base}/transcript.md?${query}&download=1`,
      },
      urlExpiresAt: expiresAt,
    };
  }

  private toInfo(rec: Rec): RecordingInfo {
    const ready = rec.state === 'ready' && Boolean(rec.dir);
    const finished = rec.finalizedAt > 0 && Boolean(rec.dir);
    const u = finished ? this.urls(rec.userId, rec.sessionId ?? rec.id, ready, ready || rec.hasVtt) : null;
    return {
      recId: rec.id,
      sessionId: rec.sessionId,
      state: rec.state,
      video: rec.record,
      videoUrl: u?.videoUrl ?? null,
      downloads: u?.downloads ?? { video: null, vtt: null, md: null },
      urlExpiresAt: u?.urlExpiresAt ?? null,
      vtt: rec.vtt,
      transcript: rec.transcript,
      durationMs: rec.durationMs,
      seekable: rec.seekable,
      error: rec.error,
      videoLimitMinutes: rec.videoLimited ? rec.maxVideoMinutes : null,
    };
  }

  private emit(rec: Rec) {
    this.d.events.publish(rec.userId, { type: 'recording', info: this.toInfo(rec) });
  }

  // -------------------------------------------------------------------------
  // "Minhas entrevistas" e o relatório de uma sessão passada.

  private summary(s: StoredSession): SessionSummary | null {
    const ss = s.session;
    const rm = s.recording;
    const sessionId = typeof ss?.sessionId === 'string' ? ss.sessionId : typeof rm?.sessionId === 'string' ? rm.sessionId : null;
    if (!sessionId) return null;
    const str = (v: unknown) => (typeof v === 'string' ? v : null);
    const startedAt = str(ss?.startedAt) ?? str(rm?.startedAt) ?? '';
    const endedAt = str(ss?.endedAt);
    // O vídeo de uma chamada gravada continua valendo depois de o aluno desligar a opção.
    const hasVideo = rm?.hasVideo === true;
    // Com vídeo, a duração é a dele; se ele parou no limite de duração, a da chamada (`callDurationMs`).
    const recordedMs = typeof rm?.callDurationMs === 'number' ? rm.callDurationMs : rm?.durationMs;
    let durationMs = hasVideo && typeof recordedMs === 'number' ? recordedMs : null;
    if (durationMs === null && startedAt && endedAt) {
      const d = Date.parse(endedAt) - Date.parse(startedAt);
      if (Number.isFinite(d) && d >= 0) durationMs = d;
    }
    return {
      sessionId,
      roteiroId: str(ss?.roteiroId),
      roteiroTitle: str(ss?.roteiroTitle) ?? str(rm?.title) ?? 'Entrevista',
      startedAt,
      endedAt,
      endReason: (str(ss?.endReason) as InterviewEndReason | null) ?? null,
      studentTurns: typeof ss?.studentTurns === 'number' ? ss.studentTurns : 0,
      durationMs,
      hasVideo,
    };
  }

  async listSessions(userId: string): Promise<SessionSummary[]> {
    const out: SessionSummary[] = [];
    for (const s of await this.d.storage.listSessions(userId)) {
      const sum = this.summary(s);
      if (sum) out.push(sum);
    }
    return out;
  }

  async report(userId: string, sessionId: string): Promise<SessionReport> {
    const s = await this.d.storage.findSession(userId, sessionId);
    const summary = s && this.summary(s);
    if (!s || !summary) throw new HttpError(404, 'Entrevista não encontrada.');
    const json = async (name: SessionFileName): Promise<Record<string, unknown> | null> => {
      try {
        const v = JSON.parse((await this.d.storage.readSessionFile(userId, s.folder, name))?.toString('utf8') ?? 'null') as unknown;
        return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    };
    const full = s.session ? await json('session.json') : null;
    // Só os campos públicos de cada fala (nunca `notes`, `raw` nem as hidden_notes).
    const turns = Array.isArray(full?.transcript) ? (full.transcript as Record<string, unknown>[]) : [];
    const transcript: InterviewTurn[] = turns
      .filter((t) => t && (t.role === 'interviewer' || t.role === 'student') && typeof t.text === 'string')
      .map((t) => ({
        role: t.role as InterviewTurn['role'],
        mode: t.mode === 'coach' ? 'coach' : 'interview',
        text: t.text as string,
        blockId: typeof t.blockId === 'string' ? t.blockId : null,
        at: typeof t.at === 'string' ? t.at : '',
      }));
    let recording: RecordingInfo | null = null;
    const rm = s.recording ? await json(META_FILE) : null;
    if (rm) {
      // O resumo diz se o vídeo ainda pode ser lido (ele pode não ter cabido no armazenamento).
      const hasVideo = rm.hasVideo === true && s.recording?.hasVideo === true;
      const vtt = hasVideo ? ((await this.d.storage.readSessionFile(userId, s.folder, VTT_FILE))?.toString('utf8') ?? null) : null;
      // Legendas para baixar: as que foram escritas (nos arquivos antigos, sem o campo, só com vídeo).
      const hasVtt = rm.hasVtt === true || (rm.hasVtt === undefined && rm.hasVideo === true);
      const u = this.urls(userId, summary.sessionId, hasVideo, hasVtt);
      const state = (['ready', 'off', 'error'].includes(rm.state as string) ? rm.state : 'error') as RecordingState;
      const error = typeof rm.error === 'string' ? rm.error : (s.note ?? null);
      recording = {
        recId: typeof rm.recId === 'string' ? rm.recId : summary.sessionId,
        sessionId: summary.sessionId,
        state,
        // `off` é a chamada só de transcrição; `ready` e `error` são de chamadas que pediram vídeo.
        video: state !== 'off',
        videoUrl: u.videoUrl,
        downloads: u.downloads,
        urlExpiresAt: u.urlExpiresAt,
        vtt,
        transcript: Array.isArray(rm.transcript) ? (rm.transcript as TranscriptEntry[]) : [],
        durationMs: typeof rm.durationMs === 'number' ? rm.durationMs : null,
        seekable: rm.seekable === true,
        error,
        // Um campo à parte, e não o `error`: o vídeo cortado no limite está pronto e toca normalmente.
        videoLimitMinutes: typeof rm.videoLimitMinutes === 'number' ? rm.videoLimitMinutes : null,
      };
    }
    // Nomes gravados na sessão; as de antes do elenco não têm o campo e continuam com "entrevistadora".
    const speakers = parseSpeakerNames(full?.speakers) ?? { ...LEGACY_SPEAKER_NAMES };
    return { summary, recording, transcript, speakers };
  }

  // -------------------------------------------------------------------------
  // Mídia: GET /api/recordings/<sessão>/<video|vtt|transcript.md>.

  /**
   * Serve um arquivo de mídia de `userId` (já autenticado pelo login ou pela URL assinada). Confere o
   * dono procurando a sessão só entre as do usuário.
   */
  async serveMedia(userId: string, sessionId: string, kind: string, req: IncomingMessage, res: ServerResponse, download: boolean) {
    const m = Object.hasOwn(MEDIA_NAMES, kind) ? MEDIA_NAMES[kind] : null;
    if (!m) throw new HttpError(404, 'Arquivo não encontrado.');
    const s = await this.d.storage.findSession(userId, sessionId);
    if (!s) throw new HttpError(404, 'Gravação não encontrada.');
    // Enquanto grava, o arquivo ainda está crescendo e sem duração: só depois de finalizado.
    const live = [...this.recs.values()].find((r) => r.userId === userId && (r.sessionId ?? r.id) === sessionId);
    if (live && live.state !== 'ready' && live.state !== 'off' && live.state !== 'error') throw new HttpError(409, 'A gravação ainda está sendo preparada.');
    const h = await this.d.storage.openSessionFile(userId, s.folder, m.file);
    if (!h) throw new HttpError(404, 'Arquivo não encontrado.');
    const size = h.size;
    const headers: Record<string, string> = {
      'Content-Type': m.type,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, no-store',
    };
    if (download) headers['Content-Disposition'] = `attachment; filename="entrevista-${s.folder}.${m.ext}"`;
    const method = req.method ?? 'GET';
    const range = req.headers.range;
    const pipe = (start: number, end: number) => {
      if (method === 'HEAD' || size === 0) return void res.end();
      const stream = h.stream(start, end);
      stream.on('error', () => res.destroy());
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    };
    if (!range) {
      res.writeHead(200, { ...headers, 'Content-Length': String(size) });
      return pipe(0, size - 1);
    }
    const r = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    let start = -1;
    let end = size - 1;
    if (r && (r[1] || r[2])) {
      if (r[1]) {
        start = Number(r[1]);
        if (r[2]) end = Math.min(Number(r[2]), size - 1);
      } else {
        start = Math.max(0, size - Number(r[2]));
      }
    }
    if (start < 0 || start >= size || start > end) {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}`, 'Content-Length': '0' });
      return void res.end();
    }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) });
    pipe(start, end);
  }
}
