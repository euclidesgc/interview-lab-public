// Contagens da transcrição no navegador para o /api/health: o teste do aquecimento (vem no relato de
// capacidades) e cada fala que o navegador transcreveu ou passou ao servidor (POST /api/voice/stt-turn).
// Só valores fechados e faixas; em memória (zera quando o servidor reinicia). As falas transcritas no
// servidor continuam contadas em `stt` do health.

import {
  STT_FALLBACK_REASONS,
  STT_MODELS,
  STT_PROBE_RESULTS,
  type SttModel,
  type SttProbeReport,
  type SttTurnReport,
} from '../shared/sttTelemetry.ts';

function zeros<K extends string>(keys: readonly K[]): Record<K, number> {
  return Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
}

export const STT_THREAD_BUCKETS = ['1', '2-3', '4-5', '6-7', '8+', 'unknown'] as const;
export const STT_LOAD_BUCKETS = ['<1s', '1-5s', '5-15s', '15-60s', '60s+', 'unknown'] as const;
export const STT_MS_BUCKETS = ['<1s', '1-2s', '2-4s', '4-8s', '8-16s', '16s+', 'unknown'] as const;
export const STT_RTF_BUCKETS = ['<0.25', '0.25-0.5', '0.5-0.75', '0.75-1', '1-2', '2+', 'unknown'] as const;

export function sttThreadBucket(n: number | null): (typeof STT_THREAD_BUCKETS)[number] {
  if (n === null) return 'unknown';
  if (n <= 1) return '1';
  if (n <= 3) return '2-3';
  if (n <= 5) return '4-5';
  if (n <= 7) return '6-7';
  return '8+';
}

export function sttLoadBucket(ms: number | null): (typeof STT_LOAD_BUCKETS)[number] {
  if (ms === null) return 'unknown';
  if (ms < 1000) return '<1s';
  if (ms < 5000) return '1-5s';
  if (ms < 15000) return '5-15s';
  if (ms < 60000) return '15-60s';
  return '60s+';
}

export function sttMsBucket(ms: number | null): (typeof STT_MS_BUCKETS)[number] {
  if (ms === null) return 'unknown';
  if (ms < 1000) return '<1s';
  if (ms < 2000) return '1-2s';
  if (ms < 4000) return '2-4s';
  if (ms < 8000) return '4-8s';
  if (ms < 16000) return '8-16s';
  return '16s+';
}

export function sttRtfBucket(rtf: number | null): (typeof STT_RTF_BUCKETS)[number] {
  if (rtf === null) return 'unknown';
  if (rtf < 0.25) return '<0.25';
  if (rtf < 0.5) return '0.25-0.5';
  if (rtf < 0.75) return '0.5-0.75';
  if (rtf < 1) return '0.75-1';
  if (rtf < 2) return '1-2';
  return '2+';
}

export class SttTelemetryStats {
  private readonly probe = {
    reports: 0,
    result: zeros(STT_PROBE_RESULTS),
    model: { ...zeros(STT_MODELS), none: 0 },
    threads: zeros(STT_THREAD_BUCKETS),
    loadMs: zeros(STT_LOAD_BUCKETS),
    firstMs: zeros(STT_MS_BUCKETS),
    rtf: Object.fromEntries(STT_MODELS.map((m) => [m, zeros(STT_RTF_BUCKETS)])) as Record<SttModel, Record<(typeof STT_RTF_BUCKETS)[number], number>>,
  };

  private readonly turns = {
    browser: 0,
    fallback: 0,
    model: zeros(STT_MODELS),
    threads: zeros(STT_THREAD_BUCKETS),
    ms: zeros(STT_MS_BUCKETS),
    rtf: zeros(STT_RTF_BUCKETS),
    fallbackReason: zeros(STT_FALLBACK_REASONS),
  };

  /** O teste do aquecimento (já validado por parseSttProbe). */
  addProbe(p: SttProbeReport) {
    const x = this.probe;
    x.reports++;
    x.result[p.result]++;
    x.model[p.model ?? 'none']++;
    x.threads[sttThreadBucket(p.threads)]++;
    x.loadMs[sttLoadBucket(p.loadMs)]++;
    x.firstMs[sttMsBucket(p.firstMs)]++;
    for (const m of STT_MODELS) if (p.rtf[m] !== null) x.rtf[m][sttRtfBucket(p.rtf[m])]++;
  }

  /** Uma fala (já validada por parseSttTurnReport). */
  addTurn(t: SttTurnReport) {
    const x = this.turns;
    x[t.where]++;
    x.model[t.model]++;
    x.threads[sttThreadBucket(t.threads)]++;
    x.ms[sttMsBucket(t.ms)]++;
    if (t.where === 'browser') x.rtf[sttRtfBucket(t.audioS > 0 ? t.ms / 1000 / t.audioS : null)]++;
    if (t.reason) x.fallbackReason[t.reason]++;
  }

  summary() {
    const p = this.probe;
    const t = this.turns;
    return {
      probe: {
        reports: p.reports,
        result: { ...p.result },
        model: { ...p.model },
        threads: { ...p.threads },
        loadMs: { ...p.loadMs },
        firstMs: { ...p.firstMs },
        rtf: Object.fromEntries(STT_MODELS.map((m) => [m, { ...p.rtf[m] }])),
      },
      turns: {
        browser: t.browser,
        fallback: t.fallback,
        model: { ...t.model },
        threads: { ...t.threads },
        ms: { ...t.ms },
        rtf: { ...t.rtf },
        fallbackReason: { ...t.fallbackReason },
      },
    };
  }
}
