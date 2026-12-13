// Sessões de entrevista: uma por usuário (uma nova encerra a anterior). O "cérebro" é o agente do aluno, pelo McpAdapter.

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { InterviewEvent, InterviewSnapshot, InterviewStartResult, SessionLevel } from '../shared/types';
import { isCefrLevel, type CefrLevel } from '../shared/levelProfiles';
import { DEFAULT_CAST, parseCast, type Cast } from '../shared/avatars';
import { InterviewSession } from '../core/interview/engine';
import { RunningStat } from '../core/stats';
import type { ServerConfig } from './config';
import type { Connector } from './connector';
import type { EventHub } from './events';
import { HttpError } from './http';
import type { Storage } from './storage';
import { loadSessionContent, SessionRequestError, sessionThemeIds, ThemeNotFoundError } from './themeContent';
import { JOB_ID_RE } from './jobTargetStore';

const ROTEIRO_RE = /^[\w-]{1,80}$/;
const SESSION_ID_RE = /^[0-9a-f-]{36}$/;

/** O caminho da pasta da sessão é do servidor: a interface recebe só o nome da pasta. */
function publicDir(dir: string | null): string | null {
  return dir ? path.basename(dir) : null;
}

function sanitize(ev: InterviewEvent): InterviewEvent {
  return ev.type === 'ended' ? { ...ev, sessionDir: publicDir(ev.sessionDir) } : ev;
}

/** Hook do fim de uma sessão (a gravação usa para o prazo do `stop` e para persistir os arquivos). */
export type EndedHook = (userId: string, session: InterviewSession, sessionDir: string | null) => void;

export class Interviews {
  private sessions = new Map<string, InterviewSession>();
  /** Elenco da entrevista atual de cada usuário: escolhe as vozes. */
  private casts = new Map<string, Cast>();
  /** Nível da entrevista atual de cada usuário: a velocidade da voz de quem entrevista. */
  private levels = new Map<string, SessionLevel>();
  /** Job target and per-theme minutes of each user's current interview (S9; the resume check reads them). */
  private choices = new Map<string, { jobTargetId: string | null; themeMinutes: Record<string, number> }>();
  private endedHooks: EndedHook[] = [];
  /** Tempo do agente por turno de quem entrevista, desde a subida do servidor (só números). */
  private readonly agentTurn = new RunningStat();
  private readonly agentFirstTurn = new RunningStat();
  /** Turnos que não terminaram com resposta: só contagens. */
  private readonly agentUnfinished = { timeout: 0, failed: 0, abandoned: 0 };

  constructor(
    private readonly config: ServerConfig,
    private readonly storage: Storage,
    private readonly connector: Connector,
    private readonly events: EventHub,
  ) {}

  turnMetrics() {
    return { all: this.agentTurn.summary(), first: this.agentFirstTurn.summary(), ...this.agentUnfinished };
  }

  onEnded(hook: EndedHook) {
    this.endedHooks.push(hook);
  }

  /**
   * The body of `POST /api/interview/start` (`InterviewStartRequest`):
   * - `themeIds`: 1 to 3 theme ids (or aliases), run in the canonical order; else `roteiroId` (one theme).
   *   Invalid, repeated or too many = 400; unknown or unpublished = 404.
   * - `cast`: absent = `DEFAULT_CAST`; invalid = 400.
   * - `level`: this session only (absent = the student's saved level; invalid = 400). Never saved.
   * - `jobTargetId` (S9): the student's job target (invalid = 400; unknown, archived or another user's =
   *   404). Required by the virtual theme `job` (400 without it, or with fewer than 2 requirements).
   * - `themeMinutes` (S9): theme id or alias → integer minutes (1 to MAX_THEME_MINUTES), keys among the
   *   call's themes, sum up to MAX_SESSION_MINUTES; else 400.
   */
  async start(
    userId: string,
    req: { themeIds?: unknown; roteiroId?: unknown; cast?: unknown; level?: unknown; jobTargetId?: unknown; themeMinutes?: unknown },
  ): Promise<InterviewStartResult> {
    const { cast: castValue, level: levelValue } = req;
    const asked = req.themeIds !== undefined && req.themeIds !== null ? req.themeIds : [req.roteiroId];
    if (!Array.isArray(asked) || !asked.every((id): id is string => typeof id === 'string' && ROTEIRO_RE.test(id))) {
      throw new HttpError(400, req.themeIds !== undefined && req.themeIds !== null ? 'Temas inválidos.' : 'Roteiro inválido.');
    }
    let themeIds: string[];
    try {
      themeIds = sessionThemeIds(asked);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    const cast = parseCast(castValue);
    if (!cast) throw new HttpError(400, 'Elenco inválido: escolha dois avatares diferentes para quem entrevista e para o coach.');
    if (levelValue !== undefined && levelValue !== null && !isCefrLevel(levelValue)) throw new HttpError(400, 'Nível inválido.');
    const jobTargetId = req.jobTargetId === undefined || req.jobTargetId === null || req.jobTargetId === '' ? null : req.jobTargetId;
    if (jobTargetId !== null && (typeof jobTargetId !== 'string' || !JOB_ID_RE.test(jobTargetId))) throw new HttpError(400, 'Vaga inválida.');
    const level: CefrLevel = isCefrLevel(levelValue) ? levelValue : (await this.storage.getSettings(userId)).englishLevel;
    const { profile } = await this.storage.getProfile(userId);
    let loaded;
    try {
      loaded = await loadSessionContent(this.storage, this.config.contentDir, themeIds, profile, level, {
        userId,
        jobTargetId,
        themeMinutes: req.themeMinutes,
      });
    } catch (e) {
      if (e instanceof ThemeNotFoundError) throw new HttpError(404, e.message);
      if (e instanceof SessionRequestError) throw new HttpError(e.status, e.message);
      if ((e as Error).name === 'StorageError') throw e; // a rota responde 503
      throw new HttpError(500, (e as Error).message);
    }
    const { content } = loaded;
    const sessionLevel: SessionLevel = {
      level: loaded.level,
      ttsSpeed: loaded.levelProfile.client.ttsSpeed,
      captionsDefault: loaded.levelProfile.client.captionsDefault,
    };
    for (const t of loaded.themes) {
      console.log(
        `[interview ${userId}] conteúdo: tema ${t.id} v${t.version} nível ${loaded.level} ` +
          (t.source === 'storage' ? '(armazenamento)' : t.source === 'job' ? '(tema virtual da vaga)' : '(arquivos YAML: o tema não está no armazenamento)'),
      );
    }
    // Only ids and numbers in the log: the job's text is personal data.
    if (jobTargetId) console.log(`[interview ${userId}] vaga-alvo ${jobTargetId}`);
    const themeMinutes = Object.fromEntries(loaded.themes.map((t) => [t.id, content.context?.themes.find((x) => x.theme.id === t.id)?.theme.durationHintMin ?? 0]));

    this.sessions.get(userId)?.abort(); // uma sessão por usuário: a nova substitui a anterior
    const link = this.connector.link(userId);
    const sessionsDir = this.storage.sessionsDir(userId);
    const session: InterviewSession = new InterviewSession({
      sessionId: randomUUID(),
      content,
      cast,
      model: 'agente do aluno (MCP)',
      sessionsDir,
      themeIds: loaded.themes.map((t) => t.id),
      openAdapter: async (systemPrompt, resume) => link.createAdapter(systemPrompt, resume),
      emit: (event) => {
        this.events.publish(userId, { type: 'interview', event: sanitize(event) });
        if (event.type === 'ended') {
          for (const hook of this.endedHooks) {
            try {
              hook(userId, session, event.sessionDir);
            } catch (e) {
              console.log(`[interview ${userId}] erro no fim da sessão: ${(e as Error).message}`);
            }
          }
        }
      },
      turnTimeoutMs: this.config.mcp.turnMs,
      // A abertura espera o agente entrar; o adaptador avisa antes (com a mensagem certa) se ele não vier.
      firstTurnTimeoutMs: this.config.mcp.joinMs + this.config.mcp.turnMs,
      onAgentTurn: (ms, first, outcome) => {
        if (outcome !== 'ok') {
          this.agentUnfinished[outcome]++;
          return;
        }
        this.agentTurn.add(ms);
        if (first) this.agentFirstTurn.add(ms);
      },
      log: (m) => console.log(`[interview ${userId}] ${m}`),
    });
    this.sessions.set(userId, session);
    this.casts.set(userId, cast);
    this.levels.set(userId, sessionLevel);
    this.choices.set(userId, { jobTargetId, themeMinutes });

    // Começa depois de responder, para a interface conhecer o sessionId antes dos eventos.
    setImmediate(() => void session.start());
    return {
      sessionId: session.id,
      blocks: session.blocks.map((b) => ({ ...b })),
      themeIds: [...session.themeIds],
      themes: session.themes.map((t) => ({ ...t })),
      maxStudentTurns: session.maxStudentTurns,
      cast: { ...cast },
      level: { ...sessionLevel },
      jobTargetId,
      themeMinutes: { ...themeMinutes },
    };
  }

  send(userId: string, sessionId: unknown, text: unknown) {
    if (typeof text !== 'string') throw new HttpError(400, 'Mensagem inválida.');
    try {
      this.find(userId, sessionId).send(text);
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(409, (e as Error).message);
    }
  }

  end(userId: string, sessionId: unknown) {
    this.find(userId, sessionId).end();
  }

  current(userId: string): InterviewSnapshot | null {
    const snap = this.sessions.get(userId)?.snapshot();
    const level = this.levels.get(userId);
    const choice = this.choices.get(userId);
    return snap && level
      ? {
          ...snap,
          sessionDir: publicDir(snap.sessionDir),
          level: { ...level },
          jobTargetId: choice?.jobTargetId ?? null,
          themeMinutes: { ...(choice?.themeMinutes ?? {}) },
        }
      : null;
  }

  /** Sessão atual do usuário (se `sessionId` vier, só se for ela). */
  live(userId: string, sessionId?: string | null): InterviewSession | null {
    const s = this.sessions.get(userId);
    if (!s) return null;
    if (sessionId !== undefined && sessionId !== null && s.id !== sessionId) return null;
    return s;
  }

  /** Elenco da entrevista atual do usuário (o padrão se ele ainda não começou nenhuma). */
  castOf(userId: string): Cast {
    return { ...(this.casts.get(userId) ?? DEFAULT_CAST) };
  }

  /** Nível da entrevista atual do usuário (null se ele ainda não começou nenhuma). */
  levelOf(userId: string): SessionLevel | null {
    const l = this.levels.get(userId);
    return l ? { ...l } : null;
  }

  abortAll() {
    for (const s of this.sessions.values()) s.abort();
    this.sessions.clear();
  }

  private find(userId: string, sessionId: unknown): InterviewSession {
    const s = this.sessions.get(userId);
    if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId) || !s || s.id !== sessionId) {
      throw new HttpError(404, 'Sessão de entrevista não encontrada.');
    }
    return s;
  }
}
