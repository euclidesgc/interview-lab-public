// Quem é o usuário de uma requisição da interface.
//
// Produção: a conta e a senha são do login central da BMJ Tech (shared-login, Better Auth). A sessão é
// um cookie do domínio do login, que o navegador manda sozinho; o servidor repassa o cabeçalho
// `Cookie` a `<LOGIN_INTERNAL_URL>/api/auth/get-session` e, com o e-mail da conta, acha o aluno na
// lista de usuários deste sistema (users.ts). Ter conta no login central não dá acesso sozinho.
// O resultado fica em cache por ~30 s, pela impressão digital do cookie (o cookie em si não é guardado).
// Desenvolvimento: com IL_DEV_AUTH=1 (e fora de produção), `Authorization: Bearer dev` é o usuário `dev`.

import { createHash } from 'node:crypto';
import type { WebUser } from '../shared/types';
import type { UserDirectory } from './users';

/** Ids aceitos para usuários (viram nome de pasta). */
export const USER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** O usuário do login de desenvolvimento (admin do sistema: é quem testa a tela de configuração). */
export const DEV_USER: WebUser = { userId: 'dev', email: 'dev@localhost', name: 'Dev', admin: true };

export interface AuthResult {
  user: WebUser;
  /**
   * Cabeçalho `Cookie` com que o pedido entrou (para o stream de eventos reconferir a sessão depois),
   * ou null no login de desenvolvimento.
   */
  cookie: string | null;
}

/** A conta do login central dona de uma sessão. */
export interface CentralAccount {
  email: string;
  name: string;
}

/** O login central não respondeu (fora do ar, tempo esgotado, resposta estranha). Vira 503, nunca 401. */
export class LoginUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LoginUnavailableError';
  }
}

const CACHE_MS = 30_000;
const MAX_CACHE = 1000;
/** O login central não pode deixar os pedidos pendurados. */
const LOGIN_TIMEOUT_MS = 5000;

export interface CentralLoginOptions {
  /** Endereço do login central visto pelo servidor (pode ser o da rede interna). */
  internalUrl: string;
  /** Origem do site, informada ao login central nos pedidos que a exigem (sair). */
  origin: string;
  cacheMs?: number;
  timeoutMs?: number;
}

export class CentralLogin {
  /** impressão digital do cookie → conta (ou null: sem sessão) */
  private cache = new Map<string, { account: CentralAccount | null; until: number }>();
  /** Consultas em andamento, para os pedidos simultâneos de uma mesma página fazerem uma só. */
  private pending = new Map<string, Promise<CentralAccount | null>>();
  private readonly base: string;
  private readonly origin: string;
  private readonly cacheMs: number;
  private readonly timeoutMs: number;

  constructor(o: CentralLoginOptions) {
    this.base = o.internalUrl.replace(/\/+$/, '');
    this.origin = o.origin;
    this.cacheMs = o.cacheMs ?? CACHE_MS;
    this.timeoutMs = o.timeoutMs ?? LOGIN_TIMEOUT_MS;
  }

  private key(cookie: string): string {
    return createHash('sha256').update(cookie).digest('hex');
  }

  /** Esquece o que se sabia deste cookie (saiu, ou a reconferência viu que a sessão acabou). */
  forget(cookie: string) {
    this.cache.delete(this.key(cookie));
  }

  /**
   * Conta dona da sessão deste cabeçalho `Cookie`, ou null se não há sessão (cookie de outro sistema,
   * sessão vencida ou encerrada). Lança LoginUnavailableError se o login central não respondeu.
   * `fresh`: pergunta de novo, sem usar o cache (reconferência do stream de eventos).
   */
  async session(cookie: string, opts: { fresh?: boolean } = {}): Promise<CentralAccount | null> {
    const key = this.key(cookie);
    const now = Date.now();
    if (!opts.fresh) {
      const hit = this.cache.get(key);
      if (hit && hit.until > now) return hit.account;
      const running = this.pending.get(key);
      if (running) return running;
    }
    const asking = this.ask(cookie, key).finally(() => {
      if (this.pending.get(key) === asking) this.pending.delete(key);
    });
    this.pending.set(key, asking);
    return asking;
  }

  private async ask(cookie: string, key: string): Promise<CentralAccount | null> {
    // `disableRefresh=true`: é o que o README do shared-login manda os sistemas usarem. Sem ele, o
    // Better Auth estende a sessão no banco e devolve um Set-Cookie novo quando ela passa de um dia;
    // como quem pergunta aqui é o servidor, esse Set-Cookie nunca chegaria ao navegador, e um cookie
    // vazado poderia ser mantido vivo para sempre só batendo nesta API. Com ele, a consulta só lê.
    // (O BSO pergunta sem o parâmetro; para o aluno dá no mesmo: o cookie do navegador vence igual.)
    let body: unknown;
    try {
      const r = await fetch(`${this.base}/api/auth/get-session?disableRefresh=true`, {
        headers: { cookie, accept: 'application/json' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!r.ok) {
        await r.body?.cancel().catch(() => {});
        throw new LoginUnavailableError(`o login central respondeu ${r.status}`);
      }
      body = await r.json();
    } catch (e) {
      if (e instanceof LoginUnavailableError) throw e;
      throw new LoginUnavailableError(`o login central não respondeu: ${(e as Error).message}`, { cause: e });
    }

    // Sem sessão a resposta é 200 com o corpo `null`.
    const user = (body as { user?: { email?: unknown; name?: unknown } } | null)?.user;
    const account: CentralAccount | null =
      typeof user?.email === 'string' && user.email.trim()
        ? { email: user.email, name: typeof user.name === 'string' ? user.name : '' }
        : null;

    const now = Date.now();
    if (this.cache.size >= MAX_CACHE) {
      for (const [k, v] of this.cache) if (v.until <= now) this.cache.delete(k);
      if (this.cache.size >= MAX_CACHE) this.cache.clear();
    }
    this.cache.set(key, { account, until: now + this.cacheMs });
    return account;
  }

  /**
   * Encerra a sessão no login central. Devolve os `Set-Cookie` que apagam o cookie no navegador.
   * Lança LoginUnavailableError se o login central não respondeu.
   */
  async signOut(cookie: string): Promise<string[]> {
    this.forget(cookie);
    try {
      const r = await fetch(`${this.base}/api/auth/sign-out`, {
        method: 'POST',
        headers: { cookie, origin: this.origin, 'content-type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      await r.body?.cancel().catch(() => {});
      if (!r.ok) throw new LoginUnavailableError(`o login central respondeu ${r.status} ao sair`);
      return r.headers.getSetCookie();
    } catch (e) {
      if (e instanceof LoginUnavailableError) throw e;
      throw new LoginUnavailableError(`o login central não respondeu: ${(e as Error).message}`, { cause: e });
    }
  }
}

/**
 * A lista de usuários com o usuário `dev` do login de desenvolvimento (só pelo id): o /mcp e os links
 * assinados conferem se o dono ainda existe, e o `dev` não está cadastrado em lugar nenhum.
 */
export function withDevUser(users: UserDirectory): UserDirectory {
  return {
    findByEmail: (email) => users.findByEmail(email),
    findById: async (userId) => (userId === DEV_USER.userId ? DEV_USER : users.findById(userId)),
  };
}
