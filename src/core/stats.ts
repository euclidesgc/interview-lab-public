// Agregado de números (contagem, soma, máximo) para o /api/health. Só números: nunca conteúdo.

export interface StatSummary {
  count: number;
  /** Média em ms (arredondada); null sem amostras. */
  avgMs: number | null;
  maxMs: number | null;
}

export class RunningStat {
  private n = 0;
  private sum = 0;
  private maxV = 0;

  add(v: number) {
    if (!Number.isFinite(v) || v < 0) return;
    this.n++;
    this.sum += v;
    if (v > this.maxV) this.maxV = v;
  }

  get count() {
    return this.n;
  }

  get total() {
    return this.sum;
  }

  summary(): StatSummary {
    return {
      count: this.n,
      avgMs: this.n ? Math.round(this.sum / this.n) : null,
      maxMs: this.n ? Math.round(this.maxV) : null,
    };
  }
}
