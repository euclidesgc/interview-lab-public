// Estado da entrevista na interface.
//
// Fica fora do React: o StrictMode desmonta e remonta a chamada em dev,
// e isso não pode abrir uma segunda sessão nem perder eventos. A assinatura de eventos é única,
// feita quando o módulo carrega; os componentes leem o estado com useSyncExternalStore.

import { useSyncExternalStore } from 'react';
import type {
  InterviewEndReason,
  InterviewEvent,
  InterviewMode,
  InterviewSnapshot,
  InterviewState,
  InterviewTurn,
  SessionBlock,
  SessionLevel,
  SessionTheme,
} from '../../shared/types';
import { DEFAULT_CAST, type Cast } from '../../shared/avatars';
import type { CefrLevel } from '../../shared/levelProfiles';
import { sameThemeIds, sameThemeMinutes } from './lobbyChoice';

/** What the Lobby picked for the call. */
export interface InterviewRequest {
  /** 1..3 theme ids (any order: the server runs them in the canonical order). */
  themeIds: string[];
  /** Level of this session only; null = the student's saved level. */
  level: CefrLevel | null;
  cast: Cast;
  /** The job target of the call (S9); null = none. */
  jobTargetId: string | null;
  /** Minutes the student changed (theme id → 1..12): what the start request sends. */
  themeMinutes: Record<string, number>;
  /** Minutes of every chosen theme as the session should run them: what the resume check compares. */
  expectedMinutes: Record<string, number>;
}

export interface InterviewView {
  sessionId: string | null;
  roteiroId: string | null;
  state: InterviewState;
  mode: InterviewMode;
  blockId: string | null;
  thinking: boolean;
  blocks: SessionBlock[];
  /** The themes of the call, in the order they run ([] until known, or from an older server). */
  themeIds: string[];
  /** One part per theme, plus the closing with 2+ themes. */
  themes: SessionTheme[];
  maxStudentTurns: number;
  transcript: InterviewTurn[];
  /** Preenchidos quando chega o evento `ended`. */
  endReason: InterviewEndReason | null;
  sessionDir: string | null;
  /** Mensagem pt-BR do evento `error` ou da falha ao começar. */
  error: string | null;
  /** Elenco da sessão (o pedido até o servidor confirmar). Escolhe nomes e vozes. */
  cast: Cast;
  /** Nível da sessão (velocidade da voz, legendas). null até o servidor responder (ou servidor antigo). */
  level: SessionLevel | null;
  /**
   * The job and the minutes of every theme this page asked for, or what the server reported (snapshot); undefined when
   * unknown (a snapshot from a server that does not report it): the resume check then skips the field.
   */
  jobTargetId?: string | null;
  themeMinutes?: Record<string, number>;
}

const empty: InterviewView = {
  sessionId: null,
  roteiroId: null,
  state: 'idle',
  mode: 'interview',
  blockId: null,
  thinking: false,
  blocks: [],
  themeIds: [],
  themes: [],
  maxStudentTurns: 0,
  transcript: [],
  endReason: null,
  sessionDir: null,
  error: null,
  cast: { ...DEFAULT_CAST },
  level: null,
};

let view: InterviewView = empty;
const listeners = new Set<() => void>();
/** Começo em andamento (start ou ressincronização); impede uma segunda sessão. */
let booting: Promise<void> | null = null;
/** Eventos que chegaram enquanto o sessionId ainda não era conhecido. */
let buffer: InterviewEvent[] = [];

function set(patch: Partial<InterviewView>) {
  view = { ...view, ...patch };
  for (const l of listeners) l();
}

/** Mensagem pt-BR de um erro da API. */
export function cleanError(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const live = (s: InterviewState) => s === 'starting' || s === 'interviewer_turn' || s === 'student_turn';

function apply(ev: InterviewEvent) {
  switch (ev.type) {
    case 'state':
      set({ state: ev.state });
      break;
    case 'thinking':
      set({ thinking: ev.on });
      break;
    case 'turn': {
      const t = ev.turn;
      const patch: Partial<InterviewView> = { transcript: [...view.transcript, t] };
      if (t.role === 'interviewer') {
        patch.mode = t.mode;
        patch.blockId = t.blockId;
      }
      set(patch);
      break;
    }
    case 'error':
      set({ error: ev.message });
      break;
    case 'ended':
      set({
        endReason: ev.reason,
        sessionDir: ev.sessionDir,
        thinking: false,
        state: ev.reason === 'error' ? 'error' : 'ended',
      });
      break;
  }
}

window.api.interview.onEvent((ev) => {
  if (view.sessionId && ev.sessionId === view.sessionId) apply(ev);
  else if (booting) buffer.push(ev);
  // Os demais são de sessões antigas (ex.: o "aborted" da sessão substituída): descartados.
});

function adopt(s: InterviewSnapshot) {
  buffer = []; // o snapshot já inclui o que chegou antes dele
  set({
    ...empty,
    sessionId: s.sessionId,
    roteiroId: s.roteiroId,
    state: s.state,
    mode: s.mode,
    blockId: s.blockId,
    thinking: s.thinking,
    blocks: s.blocks,
    themeIds: s.themeIds ?? [],
    themes: s.themes ?? [],
    maxStudentTurns: s.maxStudentTurns,
    transcript: s.transcript,
    endReason: s.endReason,
    sessionDir: s.sessionDir,
    error: s.error,
    // Snapshot de um servidor anterior ao elenco: o padrão.
    cast: s.cast ?? { ...DEFAULT_CAST },
    level: s.level ?? null,
    ...reported(s),
  });
}

/** Job and minutes of a snapshot, only when the server reports them. */
function reported(s: object): Pick<InterviewView, 'jobTargetId' | 'themeMinutes'> {
  const o = s as { jobTargetId?: unknown; themeMinutes?: unknown };
  const out: Pick<InterviewView, 'jobTargetId' | 'themeMinutes'> = {};
  if (o.jobTargetId === null || typeof o.jobTargetId === 'string') out.jobTargetId = o.jobTargetId;
  if (o.themeMinutes && typeof o.themeMinutes === 'object' && !Array.isArray(o.themeMinutes)) out.themeMinutes = o.themeMinutes as Record<string, number>;
  return out;
}

// Página recarregada (ex.: no relatório): mostra de novo a última sessão do aluno, mesmo
// encerrada. Entrar na chamada continua começando outra (ensureInterview só reaproveita as vivas).
void window.api.interview
  .current()
  .then((snap) => {
    if (snap && !booting && view.sessionId === null) adopt(snap);
  })
  .catch(() => {});

// O stream de eventos caiu e voltou. Eventos podem ter se perdido; o snapshot põe tudo em dia.
window.api.web.onReconnect(() => {
  if (!view.sessionId || booting) return;
  const sid = view.sessionId;
  void window.api.interview
    .current()
    .then((snap) => {
      if (snap && snap.sessionId === sid && view.sessionId === sid && !booting) adopt(snap);
    })
    .catch(() => {});
});

const sameCast = (a: Cast | undefined, b: Cast) => Boolean(a && a.interviewer === b.interviewer && a.coach === b.coach);

/** The themes of a session (an older server only had the single `roteiroId`). */
const themesOf = (themeIds: string[] | undefined, roteiroId: string | null): string[] =>
  themeIds && themeIds.length > 0 ? themeIds : roteiroId ? [roteiroId] : [];

/** Whether a session (live view or snapshot) is the one the request asks for. */
function matches(
  s: { themeIds?: string[]; roteiroId: string | null; cast?: Cast; level?: SessionLevel | null },
  req: InterviewRequest,
): boolean {
  if (!sameThemeIds(themesOf(s.themeIds, s.roteiroId), req.themeIds)) return false;
  if (!sameCast(s.cast, req.cast)) return false;
  // Job and minutes: compared only when known (the server may not report them in the snapshot).
  const { jobTargetId, themeMinutes } = reported(s);
  if (jobTargetId !== undefined && (jobTargetId ?? null) !== req.jobTargetId) return false;
  if (themeMinutes !== undefined && !sameThemeMinutes(pick(themeMinutes, req.themeIds), pick(req.expectedMinutes, req.themeIds))) return false;
  return req.level === null || s.level?.level === req.level;
}

/** The entries of the chosen themes only. */
function pick(minutes: Record<string, number>, ids: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const id of ids) if (typeof minutes[id] === 'number') out[id] = minutes[id];
  return out;
}

function copy(req: InterviewRequest): InterviewRequest {
  return { themeIds: [...req.themeIds], level: req.level, cast: { ...req.cast }, jobTargetId: req.jobTargetId, themeMinutes: { ...req.themeMinutes }, expectedMinutes: { ...req.expectedMinutes } };
}

async function boot(req: InterviewRequest, resume: boolean): Promise<void> {
  const { themeIds, level, cast, jobTargetId, themeMinutes, expectedMinutes } = req;
  buffer = [];
  set({ ...empty, roteiroId: themeIds[0] ?? null, themeIds, state: 'starting', thinking: true, cast, jobTargetId, themeMinutes: expectedMinutes });
  try {
    // Depois de recarregar a página, a sessão ainda pode estar viva no servidor.
    if (resume) {
      const snap = await window.api.interview.current().catch(() => null);
      if (snap && live(snap.state) && matches(snap, req)) {
        adopt(snap);
        return;
      }
    }
    const r = await window.api.interview.start({
      themeIds,
      cast,
      ...(level ? { level } : {}),
      ...(jobTargetId ? { jobTargetId } : {}),
      ...(Object.keys(themeMinutes).length > 0 ? { themeMinutes } : {}),
    });
    set({
      sessionId: r.sessionId,
      blocks: r.blocks,
      themeIds: r.themeIds ?? themeIds,
      themes: r.themes ?? [],
      maxStudentTurns: r.maxStudentTurns,
      cast: r.cast ?? cast,
      level: r.level ?? null,
    });
    const pending = buffer.filter((ev) => ev.sessionId === r.sessionId);
    buffer = [];
    for (const ev of pending) apply(ev);
  } catch (e) {
    buffer = [];
    set({ state: 'error', thinking: false, error: cleanError(e), endReason: 'error' });
  }
}

/**
 * Garante uma sessão viva para os temas, o nível e o elenco: reaproveita a atual (remontagem do
 * StrictMode, página recarregada) ou começa outra. Pode ser chamada várias vezes sem efeito extra.
 */
export function ensureInterview(req: InterviewRequest): Promise<void> {
  if (booting) return booting;
  if (view.sessionId && live(view.state) && matches(view, req)) return Promise.resolve();
  booting = boot(copy(req), view.sessionId === null).finally(() => {
    booting = null;
  });
  return booting;
}

/** Começa outra sessão (botão "Tentar de novo"). Cada começo gasta uma chamada ao Claude. */
export function restartInterview(req: InterviewRequest): Promise<void> {
  if (booting) return booting;
  booting = boot(copy(req), false).finally(() => {
    booting = null;
  });
  return booting;
}

/** Fala do aluno. Rejeita com mensagem pt-BR já limpa. */
export async function sendToInterview(text: string): Promise<void> {
  if (!view.sessionId) throw new Error('A entrevista ainda está começando.');
  try {
    await window.api.interview.send(view.sessionId, text);
  } catch (e) {
    throw new Error(cleanError(e));
  }
}

/** O aluno desliga. Espera um começo em andamento para não deixar a sessão aberta. */
export async function endInterview(): Promise<void> {
  if (booting) await booting;
  if (!view.sessionId || !live(view.state)) return;
  try {
    await window.api.interview.end(view.sessionId);
  } catch {
    // A sessão já tinha terminado no servidor; nada a fazer.
  }
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useInterview(): InterviewView {
  return useSyncExternalStore(subscribe, () => view);
}

/** Para outros stores (a voz) acompanharem a entrevista fora do React. */
export const subscribeInterview = subscribe;
export const getInterview = (): InterviewView => view;

export const endReasonText: Record<InterviewEndReason, string> = {
  completed: 'Entrevista concluída',
  user_ended: 'Você encerrou a chamada',
  turn_limit: 'A chamada chegou ao limite de respostas',
  error: 'A chamada caiu por um erro',
  aborted: 'A chamada foi interrompida',
};
