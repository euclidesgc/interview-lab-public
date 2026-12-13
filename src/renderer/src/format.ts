// Formatação de datas e tempos das telas de relatório.

/** Data e hora curtas em pt-BR ("8 de dez. de 2026, 21:03"). */
export function formatWhen(iso: string): string {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('pt-BR', { dateStyle: 'medium', timeStyle: 'short' });
}

export function clock(ms: number | null): string {
  const s = Math.max(0, Math.floor((ms ?? 0) / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}
