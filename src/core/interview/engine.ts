// Máquina de estados de uma sessão de entrevista.
//
//   idle → starting → (interviewer_turn ↔ student_turn)* → ended | error
//
// O APP garante o fim, não só o modelo: respeita end_session, corta no limite de turnos do
// aluno, dá timeout por turno, trata o processo morto e o "desligar" do aluno.
// Transcrição e hidden_notes ficam aqui; a interface só recebe InterviewEvent (sem notas).
// O session.json é regravado (síncrono) a cada turno e em toda saída, para sobreviver a um
// fechamento abrupto. Tudo de fora chega por `deps`.

import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type {
  InterviewEndReason,
  InterviewEvent,
  InterviewMode,
  InterviewSnapshot,
  InterviewState,
  InterviewTurn,
  SessionBlock,
  SessionTheme,
} from '../../shared/types';
import { AVATARS, castSpeakerNames, DEFAULT_CAST, firstName, type Cast, type SpeakerNames } from '../../shared/avatars';
import type { ConversationAdapter, ResumeHooks } from './adapter';
import { composeSessionContext, type ContextSnapshot, type SessionContext } from './context';
import type { InterviewContent, RoteiroBloco } from './content';
import { buildKickoffMessage, buildStudentMessage, buildSystemPrompt, cleanStudentText } from './prompt';
import { parseReply, type ReplyFormat } from './reply';
import { sessionThemes, ThemeTracker } from './themePlan';

export const MAX_STUDENT_TURNS = 40;
export const TURN_TIMEOUT_MS = 90_000;

export type AgentTurnOutcome = 'ok' | 'timeout' | 'failed' | 'abandoned';

export interface EngineDeps {
  sessionId: string;
  content: InterviewContent;
  /** Quem entrevista e quem é o coach (já validado). Padrão: `DEFAULT_CAST`. */
  cast?: Cast;
  /** Abre o "cérebro" da conversa com o prompt de sistema (e o que uma retomada precisa do motor). */
  openAdapter(systemPrompt: string, resume?: ResumeHooks): Promise<ConversationAdapter>;
  /** Manda um evento para a interface. */
  emit(event: InterviewEvent): void;
  /** Pasta-mãe das sessões salvas (ex.: userData/sessions). */
  sessionsDir: string;
  model: string;
  maxStudentTurns?: number;
  turnTimeoutMs?: number;
  /**
   * Prazo do 1º turno (a abertura). Padrão: o mesmo de turnTimeoutMs. Na web o aluno começa a chamada
   * no navegador e só depois chama o agente no Claude Code, então a abertura pode demorar minutos.
   */
  firstTurnTimeoutMs?: number;
  /**
   * Fim de um turno de quem entrevista: tempo (ms) do agente, `first` = a abertura, e como terminou
   * (`ok`, `timeout`, `failed` ou `abandoned` = o aluno desligou antes). Só números.
   */
  onAgentTurn?(ms: number, first: boolean, outcome: AgentTurnOutcome): void;
  /** Log sem conteúdo da conversa (nada do perfil, nada da transcrição). */
  log?(message: string): void;
  /** The themes of the call in the order they run (default: the roteiro id). */
  themeIds?: string[];
  /** Clock of the per-theme budget (tests). */
  now?(): number;
}

interface StoredTurn extends InterviewTurn {
  /** Só nas falas do agente: como a resposta foi lida. */
  format?: ReplyFormat;
  /** Resposta bruta, guardada só quando veio fora do formato (para diagnóstico). */
  raw?: string;
}

interface StoredNote {
  at: string;
  /** Índice, na transcrição, da fala do aluno a que a nota se refere (null = abertura). */
  studentTurnIndex: number | null;
  blockId: string | null;
  mode: InterviewMode;
  text: string;
}

function stamp(d = new Date()): string {
  return d.toISOString().replace(/[:.]/g, '-');
}

export class InterviewSession {
  readonly id: string;
  readonly roteiroId: string;
  readonly blocks: SessionBlock[];
  /** The themes of the call in the order they run. */
  readonly themeIds: string[];
  /** The parts of the call with their budgets (one per theme, plus the closing with 2+ themes). */
  readonly themes: SessionTheme[];
  readonly maxStudentTurns: number;
  readonly cast: Cast;
  /** Nomes do elenco: o prompt, os rótulos e a gravação usam estes, e eles ficam no session.json. */
  readonly speakers: SpeakerNames;

  private state: InterviewState = 'idle';
  private mode: InterviewMode = 'interview';
  private blockId: string | null = null;
  private thinking = false;
  private studentTurns = 0;
  private transcript: StoredTurn[] = [];
  private notes: StoredNote[] = [];
  private adapter: ConversationAdapter | null = null;
  private finished = false;
  private endReason: InterviewEndReason | null = null;
  private errorMessage: string | null = null;
  private startedAt = new Date().toISOString();
  private endedAt: string | null = null;
  private dir: string | null = null;
  private readonly turnTimeoutMs: number;
  private readonly firstTurnTimeoutMs: number;
  private readonly log: (m: string) => void;
  /** Composed once (null = legacy prompt, content without a context source). */
  private readonly context: SessionContext | null = null;
  /** Block of the last pack the agent received (packs go only when the block changes). */
  private packBlockId: string | null = null;
  /** Per-theme budget and notices (null for the legacy prompt). */
  private readonly tracker: ThemeTracker | null = null;

  constructor(private readonly deps: EngineDeps) {
    this.id = deps.sessionId;
    this.roteiroId = deps.content.roteiro.id;
    this.maxStudentTurns = deps.maxStudentTurns ?? MAX_STUDENT_TURNS;
    this.themeIds = [...(deps.themeIds ?? [deps.content.roteiro.id])];
    this.cast = { ...(deps.cast ?? DEFAULT_CAST) };
    this.speakers = castSpeakerNames(this.cast);
    this.turnTimeoutMs = deps.turnTimeoutMs ?? TURN_TIMEOUT_MS;
    this.firstTurnTimeoutMs = deps.firstTurnTimeoutMs ?? this.turnTimeoutMs;
    this.log = deps.log ?? (() => {});
    if (deps.content.context) {
      this.context = composeSessionContext(deps.content.context, this.speakers, AVATARS[this.cast.coach].gender);
      const t = this.context.snapshot.tokens;
      this.log(`contexto: início ~${t.start} tokens, pacotes ${Object.values(t.packs).join('/')} (estimativa)`);
    }
    const ctx = this.context;
    if (ctx) {
      this.tracker = new ThemeTracker(ctx.segments, this.maxStudentTurns, deps.now);
      const multi = ctx.segments.length > 1;
      // The block's part goes to the interface only with 2+ parts (a single theme keeps the old shape).
      this.blocks = ctx.segments.flatMap((seg) => seg.blocks.map((b) => (multi ? { ...b, theme: seg.key } : { ...b })));
      this.themes = sessionThemes(ctx.segments, this.maxStudentTurns);
      if (multi) this.log(`temas: ${this.themes.map((x) => `${x.key} ${x.minutes} min/${x.turnBudget} turnos`).join(' → ')}`);
    } else {
      this.blocks = deps.content.roteiro.blocos.map((b) => ({ id: b.id, title: String(b.titulo ?? b.id) }));
      const r = deps.content.roteiro;
      this.themes = [{ key: r.id, themeId: r.id, title: r.titulo, minutes: r.duracao_entrevista_min ?? 0, turnBudget: this.maxStudentTurns }];
    }
  }

  /** What the session context used (ids, versions, hashes); null for the legacy prompt. */
  get contextSnapshot(): ContextSnapshot | null {
    return this.context?.snapshot ?? null;
  }

  get currentState(): InterviewState {
    return this.state;
  }

  get sessionDir(): string | null {
    return this.dir;
  }

  /** Para a gravação (Fase 6): título do roteiro e começo da sessão (os nomes estão em `speakers`). */
  get roteiroTitle(): string {
    return this.deps.content.roteiro.titulo;
  }

  get startedAtIso(): string {
    return this.startedAt;
  }

  /** Bloco do roteiro em que a conversa está (o primeiro antes da abertura). Usado no prompt do Whisper. */
  currentBlock(): RoteiroBloco | null {
    const blocos = this.deps.content.roteiro.blocos;
    return blocos.find((b) => b.id === this.blockId) ?? blocos[0] ?? null;
  }

  /** O nível da sessão (`level`) quem completa é o servidor (src/server/interviews.ts). */
  snapshot(): Omit<InterviewSnapshot, 'level'> {
    return {
      sessionId: this.id,
      roteiroId: this.roteiroId,
      state: this.state,
      mode: this.mode,
      blockId: this.blockId,
      thinking: this.thinking,
      studentTurns: this.studentTurns,
      maxStudentTurns: this.maxStudentTurns,
      blocks: this.blocks.map((b) => ({ ...b })),
      themeIds: [...this.themeIds],
      themes: this.themes.map((x) => ({ ...x })),
      transcript: this.transcript.map(({ role, mode, text, blockId, at }) => ({ role, mode, text, blockId, at })),
      endReason: this.endReason,
      sessionDir: this.dir,
      error: this.errorMessage,
      cast: { ...this.cast },
    };
  }

  /** Sobe o Claude e faz quem entrevista abrir a chamada. Nunca lança: falhas viram estado `error`. */
  async start(): Promise<void> {
    if (this.state !== 'idle') return;
    this.createDir();
    this.setState('starting');
    this.setThinking(true);
    try {
      const ctx = this.context;
      const adapter = ctx
        ? await this.deps.openAdapter(ctx.start, { currentPack: () => this.takeCurrentPack() })
        : await this.deps.openAdapter(buildSystemPrompt(this.deps.content, this.speakers, AVATARS[this.cast.coach].gender));
      if (this.finished) {
        adapter.close(); // o aluno desligou enquanto o processo subia
        return;
      }
      this.adapter = adapter;
      adapter.onUnexpectedExit((message) => this.fail(message));
    } catch (e) {
      this.fail(e instanceof Error ? e.message : 'Não foi possível falar com o seu agente de IA.');
      return;
    }
    if (this.context) {
      this.packBlockId = this.context.firstBlockId;
      await this.runInterviewerTurn(this.context.kickoff, null, this.context.packs[this.context.firstBlockId]);
    } else {
      await this.runInterviewerTurn(buildKickoffMessage(this.deps.content.profile), null);
    }
  }

  /** The pack of the block the agent moved to, if it has not received it yet (null otherwise). */
  private packForNextMessage(): string | null {
    const ctx = this.context;
    if (!ctx || !this.blockId || this.blockId === this.packBlockId) return null;
    const pack = ctx.packs[this.blockId];
    if (!pack) return null;
    this.packBlockId = this.blockId;
    this.log(`pacote de contexto do bloco ${this.blockId} vai com a próxima mensagem`);
    return pack;
  }

  /** Resume: the current block's pack, counted as delivered. */
  private takeCurrentPack(): string | null {
    const ctx = this.context;
    if (!ctx) return null;
    const id = this.blockId ?? ctx.firstBlockId;
    this.packBlockId = id;
    return ctx.packs[id] ?? null;
  }

  /**
   * Fala do aluno. Lança Error (pt-BR) se não for a vez dele. Volta assim que a fala é aceita;
   * a resposta do agente chega pelos eventos.
   */
  send(text: string): void {
    if (this.finished) throw new Error('A entrevista já terminou.');
    if (this.state !== 'student_turn') throw new Error(`Aguarde ${firstName(this.speakers.interviewer)} terminar de responder.`);
    const clean = cleanStudentText(String(text ?? ''));
    if (!clean) throw new Error('Mensagem vazia.');

    this.studentTurns++;
    const index = this.transcript.length;
    this.pushTurn({ role: 'student', mode: this.mode, text: clean, blockId: this.blockId, at: new Date().toISOString() });
    const remaining = this.maxStudentTurns - this.studentTurns;
    // Theme notices (multi-theme): quiet when the global "turns left" warnings go (they take over).
    const notices = this.tracker?.beforeStudentMessage(remaining <= 5) ?? [];
    for (const n of notices) this.log(n.kind === 'changed' ? `aviso de troca de tema: ${n.key}` : `tempo do tema ${n.key} acabou: aviso enviado`);
    const message = [...notices.map((n) => n.text), buildStudentMessage(clean, remaining)].join('\n');
    void this.runInterviewerTurn(message, index, this.packForNextMessage()); // nunca lança
  }

  /** O aluno desligou. */
  end(): void {
    this.finish('user_ended');
  }

  /** Janela fechada ou app saindo: encerra na hora, de forma síncrona. */
  abort(): void {
    this.finish('aborted');
  }

  // --- internos ---------------------------------------------------------------

  private async runInterviewerTurn(message: string, studentTurnIndex: number | null, pack: string | null = null): Promise<void> {
    const adapter = this.adapter;
    if (!adapter || this.finished) return;
    if (this.state !== 'starting') this.setState('interviewer_turn');
    this.setThinking(true);

    let timer: NodeJS.Timeout | undefined;
    let raw: string;
    const t0 = Date.now();
    const timeoutMs = studentTurnIndex === null ? this.firstTurnTimeoutMs : this.turnTimeoutMs;
    const first = studentTurnIndex === null;
    let timedOut = false;
    try {
      raw = await Promise.race([
        adapter.send(message, pack),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error(`${firstName(this.speakers.interviewer)} não respondeu em ${Math.round(timeoutMs / 1000)} segundos. A chamada foi encerrada.`));
          }, timeoutMs);
        }),
      ]);
    } catch (e) {
      // Já encerrada: desligou antes (abandoned) ou o agente caiu no meio (fail() encerrou com 'error').
      const outcome = this.finished ? (this.endReason === 'error' ? 'failed' : 'abandoned') : timedOut ? 'timeout' : 'failed';
      this.deps.onAgentTurn?.(Date.now() - t0, first, outcome);
      if (!this.finished) this.fail(e instanceof Error ? e.message : 'Falha ao falar com o seu agente de IA.');
      return;
    } finally {
      clearTimeout(timer);
    }
    if (this.finished) {
      this.deps.onAgentTurn?.(Date.now() - t0, first, 'abandoned');
      return; // o aluno desligou enquanto o agente pensava
    }

    const reply = parseReply(raw, {
      validBlockIds: this.blocks.map((b) => b.id),
      previousBlockId: this.blockId,
      previousMode: this.mode,
    });
    const agentMs = Date.now() - t0;
    this.log(`turno do agente em ${agentMs} ms (formato ${reply.format})`);
    this.deps.onAgentTurn?.(agentMs, first, 'ok');
    if (reply.format === 'fallback') this.log('aviso: resposta fora do formato JSON; usando texto/fala genérica');

    this.mode = reply.mode;
    this.blockId = reply.blockId;
    this.tracker?.agentBlock(reply.blockId);
    if (reply.hiddenNotes) {
      this.notes.push({
        at: new Date().toISOString(),
        studentTurnIndex,
        blockId: studentTurnIndex === null ? null : this.transcript[studentTurnIndex].blockId,
        mode: studentTurnIndex === null ? this.mode : this.transcript[studentTurnIndex].mode,
        text: reply.hiddenNotes,
      });
    }
    this.pushTurn({
      role: 'interviewer',
      mode: reply.mode,
      text: reply.speech,
      blockId: reply.blockId,
      at: new Date().toISOString(),
      format: reply.format,
      ...(reply.format === 'json' ? {} : { raw: raw.slice(0, 8000) }),
    });
    this.setThinking(false);

    // O limite vem antes: no último turno o app pede end_session, mas o motivo real é o corte.
    if (this.studentTurns >= this.maxStudentTurns) return this.finish('turn_limit');
    if (reply.endSession) return this.finish('completed');
    this.setState('student_turn');
  }

  private pushTurn(turn: StoredTurn) {
    this.transcript.push(turn);
    const { role, mode, text, blockId, at } = turn;
    this.deps.emit({ type: 'turn', sessionId: this.id, turn: { role, mode, text, blockId, at } });
    this.persist();
  }

  private setState(state: InterviewState) {
    if (this.state === state) return;
    this.state = state;
    this.deps.emit({ type: 'state', sessionId: this.id, state });
  }

  private setThinking(on: boolean) {
    if (this.thinking === on) return;
    this.thinking = on;
    this.deps.emit({ type: 'thinking', sessionId: this.id, on });
  }

  private fail(message: string) {
    if (this.finished) return;
    this.log(`erro na sessão: ${message}`);
    this.errorMessage = message;
    this.deps.emit({ type: 'error', sessionId: this.id, message });
    this.finish('error');
  }

  private finish(reason: InterviewEndReason) {
    if (this.finished) return;
    this.finished = true;
    this.endReason = reason;
    this.endedAt = new Date().toISOString();
    this.adapter?.close();
    this.setThinking(false);
    this.persist();
    this.setState(reason === 'error' ? 'error' : 'ended');
    this.deps.emit({ type: 'ended', sessionId: this.id, reason, sessionDir: this.dir });
  }

  private createDir() {
    try {
      mkdirSync(this.deps.sessionsDir, { recursive: true });
      const base = path.join(this.deps.sessionsDir, stamp(new Date(this.startedAt)));
      for (let i = 0; i < 100; i++) {
        const dir = i ? `${base}-${i}` : base;
        try {
          mkdirSync(dir); // sem recursive: falha se já existe
          this.dir = dir;
          break;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        }
      }
      this.persist();
    } catch (e) {
      this.dir = null;
      this.log(`não foi possível criar a pasta da sessão: ${(e as Error).message}`);
    }
  }

  /** Grava userData/sessions/<data>/session.json (base para o relatório da Fase 7). */
  private persist() {
    if (!this.dir) return;
    const data = {
      version: 1,
      sessionId: this.id,
      roteiroId: this.roteiroId,
      roteiroTitle: this.deps.content.roteiro.titulo,
      /** Elenco e nomes da sessão: o relatório mostra estes, mesmo que a tabela de avatares mude. */
      cast: this.cast,
      speakers: this.speakers,
      model: this.deps.model,
      startedAt: this.startedAt,
      endedAt: this.endedAt,
      /** null enquanto a sessão está em andamento (ou se o app caiu antes de terminar). */
      endReason: this.endReason,
      errorMessage: this.errorMessage,
      profileProvided: this.deps.content.profile !== null,
      maxStudentTurns: this.maxStudentTurns,
      studentTurns: this.studentTurns,
      blocks: this.blocks,
      themeIds: this.themeIds,
      themes: this.themes,
      /** The job target of the call (S9); absent without one. */
      ...(this.context?.snapshot.jobTargetId ? { jobTargetId: this.context.snapshot.jobTargetId } : {}),
      transcript: this.transcript,
      notes: this.notes,
      /** What the session context used (src/core/interview/context.ts); absent for the legacy prompt. */
      ...(this.context ? { contextSnapshot: this.context.snapshot } : {}),
    };
    try {
      const file = path.join(this.dir, 'session.json');
      writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2), 'utf8');
      renameSync(`${file}.tmp`, file);
    } catch (e) {
      this.log(`não foi possível salvar a sessão: ${(e as Error).message}`);
    }
  }
}
