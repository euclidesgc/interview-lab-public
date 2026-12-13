// Conector de IA de cada usuário: o token do MCP, a ponte com o agente (AgentLink) e o status que a
// interface mostra.
//
// O token tem o formato `il_<etiqueta>.<segredo>`: a etiqueta (16 caracteres) é um HMAC curto do id do
// usuário com IL_SECRET, igual em todos os tokens dele, e o segredo são 32 bytes aleatórios (base64url).
// O servidor guarda só o sha256 do token inteiro; o token aparece uma vez, quando é gerado. Gerar outro
// invalida o anterior na hora. Tokens antigos (`il_<43 caracteres>`, sem etiqueta) continuam valendo.
//
// Token recusado: quando o Claude Code chama o /mcp com um token que não vale (o aluno trocou o token e
// não atualizou o conector), guardamos só a etiqueta e a hora, em memória. O status de um aluno mostra a
// recusa se a etiqueta dele bate. Não há oráculo: a resposta ao cliente é o mesmo 401 de sempre, a
// etiqueta não diz de quem é (é um HMAC) e só o dono vê o aviso, na própria conta. Quem soubesse a
// etiqueta de alguém (ela só aparece nos tokens dessa pessoa) conseguiria no máximo acender esse aviso.
// Limites: tokens sem etiqueta não são atribuídos; o registro se perde quando o servidor reinicia; sem
// IL_SECRET (desenvolvimento) a chave muda a cada subida, e as etiquetas também.

import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { ConnectorPhase, ConnectorStatus, ConnectorTokenResult } from '../shared/types';
import type { ServerConfig } from './config';
import type { EventHub } from './events';
import { AgentLink } from './mcp/link';
import { serverNameFor, slashCommandFor } from './mcp/text';
import type { Storage, TokenInfo } from './storage';

const LEGACY_TOKEN_RE = /^il_[A-Za-z0-9_-]{43}$/;
const TOKEN_RE = /^il_([A-Za-z0-9_-]{16})\.[A-Za-z0-9_-]{43}$/;
/** Por quanto tempo uma tentativa recusada aparece para o aluno. */
export const REJECTED_TTL_MS = 30 * 60_000;
const MAX_REJECTED = 2000;

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** O texto tem o formato de um token do conector (novo ou antigo); não diz se vale. */
export function isTokenShaped(token: string): boolean {
  return TOKEN_RE.test(token) || LEGACY_TOKEN_RE.test(token);
}

/** Etiqueta pública do usuário nos tokens: HMAC do id, curto, que não revela o id. */
export function tokenTag(secret: Buffer, userId: string): string {
  return createHmac('sha256', secret).update(`il-connector-tag-v1|${userId}`).digest('base64url').slice(0, 16);
}

/**
 * Comando de uma linha (zsh e bash) que deixa o conector certo no Claude Code, mesmo se já houver um com o
 * mesmo nome em qualquer escopo: tira o do escopo local (desta pasta), o do project (`.mcp.json` desta
 * pasta, que venceria o do usuário) e o do user, ignorando "não existe" (o `remove` sai com 1 e escreve no
 * stderr), e adiciona no escopo user (vale em todas as pastas). `claude mcp add` não sobrescreve um nome que
 * já existe, e `remove` sem `-s` falha quando o nome está em mais de um escopo: por isso um `remove` por escopo.
 */
export function connectorCommand(serverName: string, mcpUrl: string, token: string): string {
  const rm = (scope: string) => `claude mcp remove ${serverName} -s ${scope} 2>/dev/null`;
  return `${rm('local')}; ${rm('project')}; ${rm('user')}; claude mcp add -s user --transport http ${serverName} "${mcpUrl}" --header "Authorization: Bearer ${token}"`;
}

export class Connector {
  private links = new Map<string, AgentLink>();
  private tokenInfo = new Map<string, TokenInfo | null>();
  private lastSent = new Map<string, string>();
  /** Hashes de tokens que valeram há pouco (hash → até quando), para o limitador não barrar quem já está conectado. */
  private recent = new Map<string, number>();
  /** Etiqueta de cada usuário já visto (cache do HMAC). */
  private tags = new Map<string, string>();
  /** Quem é o dono de cada etiqueta, entre os usuários já vistos (para avisar na hora). */
  private tagOwners = new Map<string, string>();
  /** Tentativas recusadas: etiqueta → quando (ordem de chegada, com teto). */
  private rejected = new Map<string, number>();
  /** Usuários com uma recusa ainda visível, para o status mudar sozinho quando ela expira. */
  private rejectedWatch = new Set<string>();
  /** Última vez que o Claude Code se conectou com o token atual de cada usuário. */
  private authAt = new Map<string, number>();
  readonly serverName: string;
  readonly slashCommand: string;
  private timer: NodeJS.Timeout;

  constructor(
    private readonly config: ServerConfig,
    private readonly storage: Storage,
    private readonly events: EventHub,
  ) {
    this.serverName = serverNameFor(config.publicUrl);
    this.slashCommand = slashCommandFor(this.serverName);
    // Prazos do agente e mudanças de status que só o tempo provoca (idle → disconnected).
    const every = Math.max(100, Math.min(1000, Math.floor(Math.min(config.mcp.goneMs, config.mcp.joinMs) / 4)));
    this.timer = setInterval(() => {
      for (const l of this.links.values()) {
        l.tick();
        this.maybeEmit(l.userId);
      }
      const now = Date.now();
      for (const u of this.rejectedWatch) {
        const r = this.rejected.get(this.tagOf(u));
        if (r === undefined || now - r >= REJECTED_TTL_MS) this.rejectedWatch.delete(u);
        this.maybeEmit(u);
      }
    }, every);
    this.timer.unref();
  }

  get mcpUrl(): string {
    return `${this.config.publicUrl}/mcp`;
  }

  link(userId: string): AgentLink {
    let l = this.links.get(userId);
    if (!l) {
      l = new AgentLink(userId, { ...this.config.mcp, slashCommand: this.slashCommand }, () => this.maybeEmit(userId), (m) => console.log(`[mcp ${userId}] ${m}`));
      this.links.set(userId, l);
    }
    return l;
  }

  /** Dono de um token do conector, ou null. */
  async authenticate(token: string): Promise<string | null> {
    if (!isTokenShaped(token)) return null;
    const hash = hashToken(token);
    const userId = await this.storage.findUserByTokenHash(hash);
    if (userId) {
      if (this.recent.size > 5000) this.recent.clear();
      this.recent.set(hash, Date.now() + 5 * 60_000);
      this.authAt.set(userId, Date.now());
      // Só emite se o estado mudou (ex.: pending → ready, ou a recusa ficou para trás).
      this.maybeEmit(userId);
    } else {
      this.recent.delete(hash);
      const tag = TOKEN_RE.exec(token)?.[1];
      if (tag) this.recordRejected(tag);
    }
    return userId;
  }

  /** O token valeu nos últimos minutos (não consulta o armazenamento). */
  known(token: string): boolean {
    return isTokenShaped(token) && (this.recent.get(hashToken(token)) ?? 0) > Date.now();
  }

  async status(userId: string): Promise<ConnectorStatus> {
    if (!this.tokenInfo.has(userId)) this.tokenInfo.set(userId, await this.storage.getConnectorToken(userId));
    return this.statusSync(userId);
  }

  async createToken(userId: string): Promise<ConnectorTokenResult> {
    const token = `il_${this.tagOf(userId)}.${randomBytes(32).toString('base64url')}`;
    const info = await this.storage.setConnectorToken(userId, hashToken(token));
    this.tokenInfo.set(userId, info);
    this.authAt.delete(userId);
    this.links.get(userId)?.tokenRotated();
    const status = this.statusSync(userId);
    this.publish(userId, status);
    return { token, mcpUrl: this.mcpUrl, command: this.command(token), status };
  }

  command(token: string): string {
    return connectorCommand(this.serverName, this.mcpUrl, token);
  }

  shutdown() {
    clearInterval(this.timer);
    for (const l of this.links.values()) l.shutdown();
  }

  private tagOf(userId: string): string {
    let t = this.tags.get(userId);
    if (!t) {
      t = tokenTag(this.config.secret, userId);
      this.tags.set(userId, t);
      this.tagOwners.set(t, userId);
    }
    return t;
  }

  /** Um token com etiqueta foi recusado. Guarda só a etiqueta e a hora; avisa o dono, se já o conhecemos. */
  private recordRejected(tag: string) {
    this.rejected.delete(tag);
    this.rejected.set(tag, Date.now());
    if (this.rejected.size > MAX_REJECTED) this.rejected.delete(this.rejected.keys().next().value!);
    const owner = this.tagOwners.get(tag);
    if (owner) {
      this.rejectedWatch.add(owner);
      this.maybeEmit(owner);
    }
  }

  private statusSync(userId: string, now = Date.now()): ConnectorStatus {
    const info = this.tokenInfo.get(userId) ?? null;
    const l = this.links.get(userId);
    const s = l ? l.status(now) : { state: 'disconnected' as const, lastSeenAt: null, awaitingAgent: false };
    const state = info ? s.state : 'disconnected';
    const created = info ? Date.parse(info.createdAt) : 0;
    const auth = this.authAt.get(userId) ?? null;
    const authOk = auth !== null && auth >= created;
    const r = this.rejected.get(this.tagOf(userId));
    const rejectedOk = info !== null && r !== undefined && now - r < REJECTED_TTL_MS && r > created && (!authOk || r > auth!);
    let phase: ConnectorPhase;
    if (!info) phase = 'none';
    else if (state !== 'disconnected') phase = 'live';
    else if (rejectedOk) phase = 'rejected';
    else if (authOk) phase = 'ready';
    else phase = 'pending';
    return {
      state,
      hasToken: Boolean(info),
      tokenCreatedAt: info?.createdAt ?? null,
      lastSeenAt: s.lastSeenAt,
      awaitingAgent: s.awaitingAgent,
      mcpUrl: this.mcpUrl,
      serverName: this.serverName,
      slashCommand: this.slashCommand,
      phase,
      lastAuthAt: authOk ? new Date(auth!).toISOString() : null,
      rejectedAt: phase === 'rejected' ? new Date(r!).toISOString() : null,
    };
  }

  /** Emite o status só quando muda (o lastSeenAt muda a cada chamada e não conta sozinho). */
  private maybeEmit(userId: string) {
    if (!this.events.hasListeners(userId)) return;
    if (!this.tokenInfo.has(userId)) {
      void this.status(userId).then(() => this.maybeEmit(userId));
      return;
    }
    const st = this.statusSync(userId);
    if (this.lastSent.get(userId) === emitKey(st)) return;
    this.publish(userId, st);
  }

  private publish(userId: string, status: ConnectorStatus) {
    this.lastSent.set(userId, emitKey(status));
    this.events.publish(userId, { type: 'connector', status });
  }
}

/** O que, mudando, faz o status ser emitido (o lastSeenAt e o lastAuthAt mudam a cada chamada e não contam sozinhos). */
function emitKey(s: ConnectorStatus): string {
  return `${s.state}|${s.hasToken}|${s.awaitingAgent}|${s.tokenCreatedAt}|${s.phase}|${s.rejectedAt}`;
}
