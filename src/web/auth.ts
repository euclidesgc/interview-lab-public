// Login da versão web.
//
// A conta e a senha são do login central da BMJ Tech; o Interview Lab não tem tela de login. A sessão
// é um cookie do domínio, que o navegador manda sozinho nas chamadas ao nosso servidor (mesma origem).
// - Sem sessão (401): a página inteira vai para `/api/auth/login`, que leva ao login central e volta
//   para a mesma tela.
// - Com sessão mas sem cadastro aqui (403 `sem_acesso`): tela de "sem acesso" com o botão Sair. Nunca
//   redireciona ao login nesse caso: o login central devolveria o navegador na hora, em laço.
// - Sair: `POST /api/auth/sign-out` (o servidor encerra a sessão no login central) e recarrega na raiz.
// Em desenvolvimento (IL_DEV_AUTH=1 no servidor) não há login: as chamadas levam `Bearer dev`.

import type { WebUser } from '../shared/types';

export interface PublicConfig {
  /** Como a interface entra: cookie do login central ou o login de desenvolvimento. */
  login: 'central' | 'dev';
  devAuth: boolean;
}

/** O que a entrada descobriu sobre quem está abrindo a página. */
export type BootResult =
  | { kind: 'ok'; user: WebUser }
  /** Sem sessão no login central. */
  | { kind: 'login' }
  /** A conta entrou no login central, mas não é usuária do Interview Lab. */
  | { kind: 'no_access'; message: string }
  /** Não deu para saber (rede, servidor ou login central fora do ar). */
  | { kind: 'error'; message: string };

const NO_ACCESS = 'Esta conta entrou no login da BMJ Tech, mas não tem acesso ao Interview Lab. Fale com o dono do site.';
const REDIRECTS_KEY = 'il.login.redirects';
/** Idas ao login nesta janela de tempo acima das quais a página para de redirecionar (laço). */
const MAX_REDIRECTS = 3;
const REDIRECTS_WINDOW_MS = 30_000;

function recentRedirects(): number[] {
  try {
    const list = JSON.parse(window.sessionStorage.getItem(REDIRECTS_KEY) ?? '[]') as unknown;
    const now = Date.now();
    return Array.isArray(list) ? list.filter((t): t is number => typeof t === 'number' && now - t < REDIRECTS_WINDOW_MS) : [];
  } catch {
    return [];
  }
}
function saveRedirects(list: number[] | null) {
  try {
    if (list === null) window.sessionStorage.removeItem(REDIRECTS_KEY);
    else window.sessionStorage.setItem(REDIRECTS_KEY, JSON.stringify(list));
  } catch {
    // armazenamento bloqueado: segue sem a proteção contra laço
  }
}

export class WebAuth {
  user: WebUser | null = null;
  /** A página está saindo (indo ao login, recarregando ou saindo da conta): nada mais deve ser pedido. */
  leaving = false;

  constructor(private readonly config: PublicConfig) {}

  get mode(): 'dev' | 'central' {
    return this.config.devAuth || this.config.login === 'dev' ? 'dev' : 'central';
  }

  /** Cabeçalhos de login das chamadas à API: no modo central o cookie vai sozinho. */
  headers(): Record<string, string> {
    return this.mode === 'dev' ? { Authorization: 'Bearer dev' } : {};
  }

  /** Quem está abrindo a página (`GET /api/me`). */
  async load(): Promise<BootResult> {
    let r: Response;
    try {
      r = await fetch('/api/me', { headers: { ...this.headers(), Accept: 'application/json' } });
    } catch {
      return { kind: 'error', message: 'Sem conexão com o servidor do Interview Lab.' };
    }
    const body = (await r.json().catch(() => null)) as (Partial<WebUser> & { error?: string; code?: string }) | null;
    if (r.ok && body && typeof body.userId === 'string') {
      saveRedirects(null);
      this.user = { userId: body.userId, email: String(body.email ?? ''), name: String(body.name ?? ''), admin: body.admin === true };
      return { kind: 'ok', user: this.user };
    }
    if (r.status === 401) {
      if (this.mode === 'dev') return { kind: 'error', message: 'O servidor recusou o login de desenvolvimento.' };
      return { kind: 'login' };
    }
    if (r.status === 403 && body?.code === 'sem_acesso') {
      saveRedirects(null);
      return { kind: 'no_access', message: body.error ?? NO_ACCESS };
    }
    return { kind: 'error', message: body?.error ?? 'Não foi possível entrar agora. Tente de novo em instantes.' };
  }

  /**
   * Leva a página inteira ao login central, que devolve o navegador a esta mesma tela. false = não foi:
   * já fomos e voltamos várias vezes em seguida sem a sessão valer aqui (laço), ou é o modo dev.
   */
  toLogin(): boolean {
    if (this.mode !== 'central') return false;
    if (this.leaving) return true;
    const recent = recentRedirects();
    if (recent.length >= MAX_REDIRECTS) return false;
    saveRedirects([...recent, Date.now()]);
    this.leaving = true;
    const here = window.location.pathname + window.location.search + window.location.hash;
    window.location.assign(`/api/auth/login?redirectTo=${encodeURIComponent(here)}`);
    return true;
  }

  /** "Tentar de novo" da tela de erro: recarrega, esquecendo as idas ao login já feitas. */
  retry() {
    saveRedirects(null);
    window.location.reload();
  }

  /**
   * O login deixou de valer no meio do uso. `sem_acesso`: recarrega, e a entrada mostra a tela de
   * sem acesso; qualquer outro código (sessão encerrada): vai ao login.
   */
  lost(code: string) {
    if (this.mode !== 'central' || this.leaving) return;
    if (code === 'sem_acesso') {
      this.leaving = true;
      window.location.reload();
    } else {
      this.toLogin();
    }
  }

  /** Olha a resposta de uma chamada à API: 401 leva ao login e 403 `sem_acesso` à tela de sem acesso. */
  async check(r: Response): Promise<void> {
    if (this.mode !== 'central') return;
    if (r.status === 401) {
      this.lost('sessao_encerrada');
    } else if (r.status === 403) {
      // Há outros 403 (link vencido, chamada sem vídeo, `somente_admin`): só o código `sem_acesso` é do login.
      const body = (await r
        .clone()
        .json()
        .catch(() => null)) as { code?: string } | null;
      if (body?.code === 'sem_acesso') this.lost('sem_acesso');
    }
  }

  /** Sair: encerra a sessão no login central (pelo nosso servidor) e recarrega na raiz. */
  async logout(): Promise<void> {
    this.leaving = true;
    try {
      await fetch('/api/auth/sign-out', { method: 'POST', headers: this.headers() });
    } catch {
      // sem rede ou sessão já vencida: sai do mesmo jeito
    }
    saveRedirects(null);
    this.user = null;
    window.location.assign('/');
  }
}
