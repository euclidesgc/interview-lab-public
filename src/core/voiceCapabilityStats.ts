// Contagens das capacidades de voz relatadas pelos navegadores (POST /api/voice/capabilities), para o
// /api/health. Só contagens de valores fechados (enums e faixas): nada que identifique o aluno.
// Conta relatos, não pessoas: cada carga da página manda um.

import {
  BROWSER_FAMILIES,
  GPU_VENDORS,
  PLACEMENT_REASONS,
  TTS_PROBE_RESULTS,
  VOICE_PIECES,
  WEBGPU_STATES,
  type VoiceCapabilitiesReport,
  type VoicePiece,
} from '../shared/voiceCapabilities.ts';

/** Faixas de núcleos (`navigator.hardwareConcurrency`). */
export const CORE_BUCKETS = ['1-2', '3', '4-5', '6-7', '8-11', '12+', 'unknown'] as const;
/** Arquiteturas de GPU distintas contadas pelo nome; o resto vai para `other`. */
export const MAX_ARCHITECTURES = 16;

function zeros<K extends string>(keys: readonly K[]): Record<K, number> {
  return Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
}

export function coreBucket(cores: number | null): (typeof CORE_BUCKETS)[number] {
  if (cores === null) return 'unknown';
  if (cores <= 2) return '1-2';
  if (cores === 3) return '3';
  if (cores <= 5) return '4-5';
  if (cores <= 7) return '6-7';
  if (cores <= 11) return '8-11';
  return '12+';
}

/** Faixas do tempo de carga do Kokoro no navegador (ms). */
export const LOAD_MS_BUCKETS = ['<2s', '2-5s', '5-15s', '15-60s', '60s+', 'unknown'] as const;
/** Faixas da primeira síntese (inclui shaders) no navegador (ms). */
export const FIRST_MS_BUCKETS = ['<500ms', '500ms-1s', '1-3s', '3s+', 'unknown'] as const;
/** Faixas do RTF medido no aquecimento. */
export const RTF_BUCKETS = ['<0.1', '0.1-0.2', '0.2-0.3', '0.3-0.5', '0.5+', 'unknown'] as const;

export function loadMsBucket(ms: number | null): (typeof LOAD_MS_BUCKETS)[number] {
  if (ms === null) return 'unknown';
  if (ms < 2000) return '<2s';
  if (ms < 5000) return '2-5s';
  if (ms < 15000) return '5-15s';
  if (ms < 60000) return '15-60s';
  return '60s+';
}

export function firstMsBucket(ms: number | null): (typeof FIRST_MS_BUCKETS)[number] {
  if (ms === null) return 'unknown';
  if (ms < 500) return '<500ms';
  if (ms < 1000) return '500ms-1s';
  if (ms < 3000) return '1-3s';
  return '3s+';
}

export function rtfBucket(rtf: number | null): (typeof RTF_BUCKETS)[number] {
  if (rtf === null) return 'unknown';
  if (rtf < 0.1) return '<0.1';
  if (rtf < 0.2) return '0.1-0.2';
  if (rtf < 0.3) return '0.2-0.3';
  if (rtf < 0.5) return '0.3-0.5';
  return '0.5+';
}

export class VoiceCapabilityStats {
  private reports = 0;
  private readonly webgpu = zeros(WEBGPU_STATES);
  private readonly gpuVendor = zeros(GPU_VENDORS);
  private readonly gpuArchitecture = new Map<string, number>();
  private readonly isolated = { yes: 0, no: 0 };
  private readonly cores = zeros(CORE_BUCKETS);
  private readonly deviceMemoryGb = new Map<string, number>();
  private readonly browser = zeros(BROWSER_FAMILIES);
  private readonly plan = Object.fromEntries(
    VOICE_PIECES.map((p) => [p, { browser: 0, server: 0, reasons: zeros(PLACEMENT_REASONS) }]),
  ) as Record<VoicePiece, { browser: number; server: number; reasons: Record<(typeof PLACEMENT_REASONS)[number], number> }>;

  private readonly ttsProbe = {
    reports: 0,
    result: zeros(TTS_PROBE_RESULTS),
    loadMs: zeros(LOAD_MS_BUCKETS),
    firstMs: zeros(FIRST_MS_BUCKETS),
    rtf: zeros(RTF_BUCKETS),
  };

  /** Conta um relato já validado (`parseCapabilitiesReport`). */
  add(r: VoiceCapabilitiesReport) {
    const c = r.capabilities;
    this.reports++;
    this.webgpu[c.webgpu.state]++;
    if (c.webgpu.vendor) this.gpuVendor[c.webgpu.vendor]++;
    const arch = c.webgpu.architecture;
    if (arch) {
      const key = this.gpuArchitecture.has(arch) || this.gpuArchitecture.size < MAX_ARCHITECTURES ? arch : 'other';
      this.gpuArchitecture.set(key, (this.gpuArchitecture.get(key) ?? 0) + 1);
    }
    this.isolated[c.crossOriginIsolated ? 'yes' : 'no']++;
    this.cores[coreBucket(c.cores)]++;
    const mem = c.deviceMemoryGb === null ? 'unknown' : String(c.deviceMemoryGb);
    this.deviceMemoryGb.set(mem, (this.deviceMemoryGb.get(mem) ?? 0) + 1);
    this.browser[c.browser]++;
    for (const p of VOICE_PIECES) {
      const x = r.plan[p];
      this.plan[p][x.where]++;
      this.plan[p].reasons[x.reason]++;
    }
    const t = r.ttsProbe;
    if (t) {
      this.ttsProbe.reports++;
      this.ttsProbe.result[t.result]++;
      this.ttsProbe.loadMs[loadMsBucket(t.loadMs)]++;
      this.ttsProbe.firstMs[firstMsBucket(t.firstMs)]++;
      this.ttsProbe.rtf[rtfBucket(t.rtf)]++;
    }
  }

  summary() {
    return {
      reports: this.reports,
      webgpu: { ...this.webgpu },
      gpuVendor: { ...this.gpuVendor },
      gpuArchitecture: Object.fromEntries(this.gpuArchitecture),
      crossOriginIsolated: { ...this.isolated },
      cores: { ...this.cores },
      deviceMemoryGb: Object.fromEntries(this.deviceMemoryGb),
      browser: { ...this.browser },
      plan: Object.fromEntries(VOICE_PIECES.map((p) => [p, { browser: this.plan[p].browser, server: this.plan[p].server, reasons: { ...this.plan[p].reasons } }])),
      ttsProbe: {
        reports: this.ttsProbe.reports,
        result: { ...this.ttsProbe.result },
        loadMs: { ...this.ttsProbe.loadMs },
        firstMs: { ...this.ttsProbe.firstMs },
        rtf: { ...this.ttsProbe.rtf },
      },
    };
  }
}
