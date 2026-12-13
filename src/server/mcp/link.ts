// A ponte entre o motor da entrevista e o agente do aluno (Claude Code ligado ao nosso MCP).
//
// - AgentLink: um por usuário, vive mais que as sessões. Guarda a chamada `interview_turn` pendurada
//   (long-poll), quem é a sessão MCP ativa e o aviso de "entrevista encerrada" ainda não entregue.
// - McpAdapter: o ConversationAdapter de UMA sessão do motor. `send(texto)` põe a mensagem na caixa de
//   saída; ela é entregue ao agente na próxima `interview_turn` (ou na que já está pendurada), e a
//   resposta volta no `reply` da chamada seguinte.
//
// Robustez (ver web-mcp-spike.md):
// - uma chamada sem `reply` enquanto uma resposta é devida reentrega a mesma mensagem (a resposta da
//   chamada anterior pode ter se perdido na rede, ou o modelo esqueceu o `reply`);
// - `reply` sem nada pendente é ignorado com um aviso;
// - uma chamada nova substitui a pendurada; uma sessão MCP diferente assume a chamada (a anterior é
//   aposentada e recebe a conversa até aqui) — a última ação do aluno vence;
// - "entrevista encerrada" é entregue à chamada pendurada ou guardada para a próxima chamada daquela
//   sessão MCP, para o agente parar o loop;
// - prazos: o agente tem `joinMs` para entrar (o aluno começa no site e só depois roda o comando) e,
//   depois de entrar, some se ficar `goneMs` sem nenhuma chamada aberta com uma fala esperando.

import type { ConversationAdapter, ResumeHooks } from '../../core/interview/adapter';
import * as T from './text';

export interface LinkOptions {
  pollMs: number;
  joinMs: number;
  goneMs: number;
  /** Comando de barra do Claude Code citado nas mensagens ao aluno (muda com o nome do conector). */
  slashCommand: string;
}

/** O que uma chamada devolve. `revert` desfaz a marca de entregue se a resposta não chegou a sair. */
export interface Delivery {
  text: string;
  revert?: () => void;
}

interface Poll {
  session: string;
  timer: NodeJS.Timeout;
  finish(d: Delivery): void;
}

export interface LinkStatus {
  state: 'disconnected' | 'idle' | 'waiting';
  lastSeenAt: string | null;
  awaitingAgent: boolean;
}

const END_NOTICE_MS = 10 * 60_000;
const MAX_RETIRED = 50;

export class AgentLink {
  adapter: McpAdapter | null = null;
  private poll: Poll | null = null;
  private lastCallAt: number | null = null;
  private activeSession: string | null = null;
  private retired = new Set<string>();
  private endNotice: { session: string; until: number } | null = null;

  constructor(
    readonly userId: string,
    private readonly opts: LinkOptions,
    /** O status pode ter mudado (o dono decide se emite). */
    private readonly changed: () => void,
    private readonly log: (m: string) => void = () => {},
  ) {}

  /** Cria o adaptador de uma sessão nova do motor. */
  createAdapter(systemPrompt: string, resume?: ResumeHooks): McpAdapter {
    if (this.adapter && !this.adapter.closed) this.adapter.close();
    const a = new McpAdapter(this, systemPrompt, resume);
    this.adapter = a;
    this.changed();
    return a;
  }

  status(now = Date.now()): LinkStatus {
    const recent = this.lastCallAt !== null && now - this.lastCallAt < Math.max(this.opts.goneMs, 30_000);
    return {
      state: this.poll ? 'waiting' : recent ? 'idle' : 'disconnected',
      lastSeenAt: this.lastCallAt === null ? null : new Date(this.lastCallAt).toISOString(),
      awaitingAgent: Boolean(this.adapter && !this.adapter.closed && this.adapter.awaitingJoin),
    };
  }

  /** O aluno rodou o comando (prompts/get) nesta sessão MCP: ela volta a valer, mesmo se aposentada. */
  claim(session: string) {
    this.retired.delete(session);
  }

  /** Uma chamada `interview_turn`. `onAbort` registra o que fazer se o cliente desistir da conexão. */
  turn(reply: string | undefined, session: string, onAbort: (cb: () => void) => void): Promise<Delivery> {
    this.touch();
    if (this.retired.has(session)) return Promise.resolve({ text: T.RETIRED });
    if (this.activeSession !== null && this.activeSession !== session) this.retire(this.activeSession);
    this.activeSession = session;

    let note = '';
    const a = this.adapter && !this.adapter.closed ? this.adapter : null;
    if (reply !== undefined) {
      if (a && a.owedBy(session)) a.receiveReply(reply);
      else note = T.REPLY_IGNORED;
    } else if (a && a.owedBy(session)) {
      this.log('chamada sem reply com resposta devida: reentregando a mensagem');
      return Promise.resolve(a.redeliver(session));
    }

    const now = this.take(session);
    if (now) {
      this.changed();
      return Promise.resolve(now.text === T.ENDED ? now : { ...now, text: note + now.text });
    }

    return new Promise<Delivery>((resolve) => {
      if (this.poll) {
        const old = this.poll;
        this.log('chamada nova substituiu a que estava pendurada');
        old.finish({ text: T.SUPERSEDED });
      }
      const p: Poll = {
        session,
        timer: setTimeout(() => {
          const live = this.adapter && !this.adapter.closed;
          // Só o ciclo de vida (para conferir o long-poll atrás de proxies), nunca conteúdo.
          this.log(`espera vazia: nada em ${Math.round(this.opts.pollMs / 1000)} s (${live ? 'entrevista em andamento' : 'sem entrevista'})`);
          p.finish({ text: live ? T.WAITING : T.NOT_STARTED });
        }, this.opts.pollMs),
        finish: (d) => {
          clearTimeout(p.timer);
          if (this.poll !== p) return;
          this.poll = null;
          this.touch();
          resolve(d.text === T.ENDED ? d : { ...d, text: note + d.text });
          this.changed();
        },
      };
      this.poll = p;
      onAbort(() => {
        if (this.poll !== p) return;
        clearTimeout(p.timer);
        this.poll = null;
        this.touch();
        this.log('o cliente desistiu da chamada pendurada');
        this.changed();
      });
      this.changed();
    });
  }

  /**
   * O token foi trocado: a chamada pendurada (feita com o token antigo) é encerrada, e o agente conta como
   * desconectado até chamar com o token novo (o antigo não entra mais).
   */
  tokenRotated() {
    this.poll?.finish({ text: T.TOKEN_ROTATED });
    this.activeSession = null;
    this.lastCallAt = null;
  }

  /** Verificação periódica: prazos de entrada e de sumiço do agente. */
  tick(now = Date.now()) {
    const a = this.adapter;
    if (!a || a.closed || !a.waitingReply) return;
    if (a.awaitingJoin) {
      if (now - a.sentAt > this.opts.joinMs) {
        this.log('o agente não entrou a tempo');
        a.die(T.joinTimeoutMessage(this.opts.joinMs, this.opts.slashCommand));
      }
      return;
    }
    const since = Math.max(this.lastCallAt ?? 0, a.sentAt);
    if (!this.poll && now - since > this.opts.goneMs) {
      this.log('o agente sumiu (sem chamadas com uma fala esperando)');
      a.die(T.agentGoneMessage(this.opts.slashCommand));
    }
  }

  shutdown() {
    this.poll?.finish({ text: T.ENDED });
    this.adapter?.close();
  }

  // --- usados pelo McpAdapter ----------------------------------------------------

  /** Há algo para entregar: se uma chamada está pendurada, ela recebe agora. */
  offer() {
    const p = this.poll;
    if (p) {
      const d = this.take(p.session);
      if (d) p.finish(d);
    }
    this.changed();
  }

  adapterClosed(a: McpAdapter) {
    if (this.adapter === a) this.adapter = null;
    const s = a.briefed;
    if (s) {
      if (this.poll && this.poll.session === s) this.poll.finish({ text: T.ENDED });
      else this.endNotice = { session: s, until: Date.now() + END_NOTICE_MS };
    }
    this.changed();
  }

  // --- internos ------------------------------------------------------------------

  private touch() {
    this.lastCallAt = Date.now();
  }

  private retire(session: string) {
    this.log('outra sessão do Claude Code assumiu a entrevista');
    this.retired.add(session);
    if (this.retired.size > MAX_RETIRED) this.retired.delete(this.retired.values().next().value!);
    if (this.poll && this.poll.session === session) this.poll.finish({ text: T.RETIRED });
    if (this.adapter && this.adapter.briefed === session) this.adapter.briefed = null;
    if (this.endNotice?.session === session) this.endNotice = null;
  }

  /** O que entregar agora para esta sessão MCP (ou null para esperar). */
  private take(session: string): Delivery | null {
    if (this.endNotice && this.endNotice.session === session) {
      const fresh = Date.now() < this.endNotice.until;
      this.endNotice = null;
      if (fresh) return { text: T.ENDED };
    }
    const a = this.adapter;
    if (!a || a.closed) return null;
    if (a.briefed !== session) return a.brief(session);
    if (a.hasUndelivered) return a.deliver(session);
    return null;
  }
}

interface Outbox {
  text: string;
  /** Block pack delivered before `text`; never kept in the history. */
  context: string | null;
  delivered: boolean;
  deliveredTo: string | null;
}

export class McpAdapter implements ConversationAdapter {
  closed = false;
  /** Sessão MCP que já recebeu as instruções desta entrevista. */
  briefed: string | null = null;
  /** Quando a mensagem atual foi posta na caixa de saída. */
  sentAt = 0;
  private joined = false;
  private dead = false;
  private outbox: Outbox | null = null;
  private pending: { resolve: (text: string) => void; reject: (e: Error) => void } | null = null;
  private history: { from: 'app' | 'interviewer'; text: string }[] = [];
  private exitListeners: ((message: string) => void)[] = [];

  constructor(
    private readonly link: AgentLink,
    private readonly systemPrompt: string,
    private readonly resume?: ResumeHooks,
  ) {}

  /** Esperando o agente entrar (a abertura ainda não foi entregue a ninguém). */
  get awaitingJoin(): boolean {
    return !this.joined && this.pending !== null;
  }

  get waitingReply(): boolean {
    return this.pending !== null;
  }

  get hasUndelivered(): boolean {
    return Boolean(this.outbox && !this.outbox.delivered);
  }

  send(text: string, context: string | null = null): Promise<string> {
    if (this.closed || this.dead) return Promise.reject(new Error('O agente de IA não está mais conectado.'));
    if (this.pending) return Promise.reject(new Error('Ainda há uma resposta em andamento.'));
    return new Promise<string>((resolve, reject) => {
      this.pending = { resolve, reject };
      this.outbox = { text, context, delivered: false, deliveredTo: null };
      this.sentAt = Date.now();
      this.link.offer();
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.settle(new Error('Sessão encerrada.'));
    this.outbox = null;
    this.link.adapterClosed(this);
  }

  onUnexpectedExit(cb: (message: string) => void): void {
    this.exitListeners.push(cb);
  }

  /** O agente sumiu ou não entrou: a fala pendente falha e o motor encerra a sessão com a mensagem. */
  die(message: string) {
    if (this.dead || this.closed) return;
    this.dead = true;
    this.settle(new Error(message));
    for (const cb of this.exitListeners) cb(message);
  }

  /** Esta sessão MCP recebeu a mensagem atual e ainda deve a resposta. */
  owedBy(session: string): boolean {
    return Boolean(this.pending && this.outbox?.delivered && this.outbox.deliveredTo === session);
  }

  receiveReply(reply: string) {
    const o = this.outbox;
    if (!o) return;
    this.history.push({ from: 'app', text: o.text }, { from: 'interviewer', text: reply });
    this.outbox = null;
    this.settle(reply);
  }

  /**
   * Instruções (e, se a chamada já andou, a conversa até aqui) + a mensagem pendente. Numa retomada o
   * histórico não tem pacotes de contexto; vai só o pacote do bloco atual, uma vez.
   */
  brief(session: string): Delivery {
    this.briefed = session;
    const o = this.outbox;
    const resuming = this.history.length > 0 || !o;
    const text = resuming
      ? T.resumeBrief(this.systemPrompt, this.history, o?.text ?? null, this.resume?.currentPack() ?? null)
      : T.firstBrief(this.systemPrompt, withContext(o));
    if (o) this.markDelivered(o, session);
    return { text, revert: o ? this.reverter(o, session, true) : () => (this.briefed = null) };
  }

  deliver(session: string): Delivery {
    const o = this.outbox!;
    this.markDelivered(o, session);
    return { text: withContext(o), revert: this.reverter(o, session, false) };
  }

  redeliver(session: string): Delivery {
    const o = this.outbox!;
    this.markDelivered(o, session);
    return { text: T.REDELIVER_PREFIX + withContext(o) };
  }

  private markDelivered(o: Outbox, session: string) {
    o.delivered = true;
    o.deliveredTo = session;
    this.joined = true;
  }

  /** Se a resposta HTTP não saiu, a mensagem volta a ser "não entregue" (e o briefing, se era um). */
  private reverter(o: Outbox, session: string, wasBrief: boolean): () => void {
    return () => {
      if (this.closed || this.outbox !== o || o.deliveredTo !== session) return;
      o.delivered = false;
      o.deliveredTo = null;
      if (wasBrief && this.briefed === session) {
        this.briefed = null;
        if (!this.history.length) this.joined = false;
      }
      this.link.offer();
    };
  }

  private settle(result: string | Error) {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    if (typeof result === 'string') p.resolve(result);
    else p.reject(result);
  }
}

/** The message as delivered: the block pack (if any) right before it. */
function withContext(o: Outbox): string {
  return o.context ? `${o.context}\n${o.text}` : o.text;
}
