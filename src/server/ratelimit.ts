// Limitador simples em memória (janela deslizante por chave), sem dependências.
//
// Dois usos (app.ts):
// - credenciais inválidas por endereço IP (token do conector no /mcp e, no login de desenvolvimento,
//   um Bearer que não é o `dev`): acima do limite, o servidor responde 429 a credenciais que ele ainda
//   não conhece. Quem já está com o token em uso não é afetado. O cookie do login central fica de
//   fora: cookie ausente ou vencido é tráfego normal de quem ainda vai entrar;
// - geração de token do conector por usuário.

export class RateLimiter {
  private hits = new Map<string, number[]>();
  private timer: NodeJS.Timeout;

  constructor(
    readonly max: number,
    readonly windowMs: number,
  ) {
    this.timer = setInterval(() => this.prune(), Math.max(1000, Math.min(windowMs, 60_000)));
    this.timer.unref();
  }

  private recent(key: string, now: number): number[] {
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length) this.hits.set(key, list);
    else this.hits.delete(key);
    return list;
  }

  /** Segundos até a chave sair do limite (0 = não está bloqueada). Não conta nada. */
  blockedFor(key: string, now = Date.now()): number {
    const list = this.recent(key, now);
    if (list.length < this.max) return 0;
    return Math.max(1, Math.ceil((list[list.length - this.max] + this.windowMs - now) / 1000));
  }

  /** Registra um evento da chave. */
  hit(key: string, now = Date.now()) {
    const list = this.recent(key, now);
    list.push(now);
    // Não guarda mais do que o necessário para decidir.
    this.hits.set(key, list.length > this.max ? list.slice(-this.max) : list);
    if (this.hits.size > 50_000) this.prune();
  }

  /** Conta o evento se ainda couber; devolve os segundos de espera se não couber (0 = aceito). */
  take(key: string, now = Date.now()): number {
    const wait = this.blockedFor(key, now);
    if (!wait) this.hit(key, now);
    return wait;
  }

  private prune() {
    const now = Date.now();
    for (const key of [...this.hits.keys()]) this.recent(key, now);
  }

  stop() {
    clearInterval(this.timer);
  }
}
