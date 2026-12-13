// Reconferência do acesso: quem já entrou por outro meio ainda pode usar o Interview Lab?
//
// O login de cada pedido da interface é conferido em app.ts (cookie do login central → usuário da
// lista deste sistema). Aqui ficam as portas que não passam por esse caminho a cada pedido:
// - o /mcp (token do conector) e os links assinados das gravações: o dono ainda está na lista de
//   usuários (`require`, com cache de até 1 min);
// - o stream de eventos, que só é autenticado ao abrir: de tempos em tempos confere se a sessão do
//   cookie com que foi aberto ainda vale no login central e se a conta ainda é a daquele usuário
//   (`recheckStream`, sem cache).
// Se o login central ou a lista de usuários não respondem na reconferência, deixa passar: quem barra
// de verdade é o login de cada pedido.

import type { WebUser } from '../shared/types';
import { LoginUnavailableError, type CentralLogin } from './auth';
import { HttpError } from './http';
import type { UserDirectory } from './users';

export type AccessCode = 'sem_acesso' | 'sessao_encerrada';
export type Access = { ok: true } | { ok: false; code: AccessCode; message: string };

const OK: Access = { ok: true };
const USER_CACHE_MS = 60_000;

export const SESSION_ENDED = 'Sua sessão expirou. Entre de novo.';
export const NO_ACCESS = 'Esta conta não tem acesso ao Interview Lab. Fale com o dono do site.';

/** 403 de quem tem conta no login central mas não está na lista de usuários deste sistema. */
export function noAccess(email?: string): HttpError {
  return new HttpError(
    403,
    email ? `A conta ${email} entrou no login da BMJ Tech, mas não tem acesso ao Interview Lab. Fale com o dono do site.` : NO_ACCESS,
    'sem_acesso',
  );
}

export function denied(a: Access & { ok: false }): HttpError {
  return new HttpError(a.code === 'sessao_encerrada' ? 401 : 403, a.message, a.code);
}

export class AccessControl {
  private cache = new Map<string, { access: Access; until: number }>();

  constructor(
    private readonly users: UserDirectory,
    /** null = só o login de desenvolvimento (não há sessão para reconferir). */
    private readonly login: CentralLogin | null,
    private readonly log: (m: string) => void = () => {},
    /** Por quanto tempo a resposta sobre um usuário vale (o /mcp e os links assinados consultam a cada pedido). */
    private readonly cacheMs = USER_CACHE_MS,
  ) {}

  /** O usuário ainda está na lista (resposta em cache por até 1 min). */
  async recheck(userId: string): Promise<Access> {
    const now = Date.now();
    const hit = this.cache.get(userId);
    if (hit && hit.until > now) return hit.access;
    try {
      const user = await this.users.findById(userId);
      const access: Access = user ? OK : { ok: false, code: 'sem_acesso', message: NO_ACCESS };
      if (this.cache.size > 5000) this.cache.clear();
      this.cache.set(userId, { access, until: now + this.cacheMs });
      return access;
    } catch (e) {
      this.log(`não foi possível reconferir o usuário ${userId}: ${(e as Error).message}`);
      return hit?.access ?? OK;
    }
  }

  /** Como `recheck`, mas lança o 403 pronto. */
  async require(userId: string) {
    const a = await this.recheck(userId);
    if (!a.ok) throw denied(a);
  }

  /**
   * Reconfere um stream de eventos aberto com este cookie: a sessão ainda vale no login central (sem
   * usar o cache) e a conta dela ainda é a deste usuário na lista.
   */
  async recheckStream(user: WebUser, cookie: string): Promise<Access> {
    if (!this.login) return OK;
    try {
      const account = await this.login.session(cookie, { fresh: true });
      if (!account) {
        return { ok: false, code: 'sessao_encerrada', message: SESSION_ENDED };
      }
      const current = await this.users.findByEmail(account.email);
      if (!current || current.userId !== user.userId) {
        this.cache.delete(user.userId);
        return { ok: false, code: 'sem_acesso', message: NO_ACCESS };
      }
      return OK;
    } catch (e) {
      const what = e instanceof LoginUnavailableError ? e.message : `a lista de usuários não respondeu: ${(e as Error).message}`;
      this.log(`não foi possível reconferir a sessão de ${user.userId}: ${what}`);
      return OK;
    }
  }
}
