// Capacidades do navegador do aluno para rodar a voz localmente, e a escolha por peça (navegador ou
// servidor). Compartilhado entre a interface (que detecta e decide) e o servidor (que valida e conta).
//
// Só valores fechados (enums, números em faixas): nada aqui identifica o aluno nem carrega texto livre.
// As falas da entrevistadora (`tts`) e da coach (`coachTts`) e a transcrição (`stt`) seguem a escolha.

import { parseSttProbe, type SttProbeReport } from './sttTelemetry.ts';

export const VOICE_PIECES = ['tts', 'coachTts', 'stt'] as const;
export type VoicePiece = (typeof VOICE_PIECES)[number];

export const BROWSER_FAMILIES = ['chrome', 'edge', 'opera', 'firefox', 'safari', 'other'] as const;
export type BrowserFamily = (typeof BROWSER_FAMILIES)[number];

/** Fabricantes de GPU que o servidor conta pelo nome; o resto vira `other`. */
export const GPU_VENDORS = ['apple', 'nvidia', 'amd', 'intel', 'qualcomm', 'arm', 'imagination', 'microsoft', 'google', 'other'] as const;
export type GpuVendor = (typeof GPU_VENDORS)[number];

/** Por que o WebGPU não está disponível (ou `ok`). */
export const WEBGPU_STATES = ['ok', 'unsupported', 'no_adapter', 'fallback_adapter', 'timeout', 'error'] as const;
export type WebGpuState = (typeof WEBGPU_STATES)[number];

/** Valores que o `navigator.deviceMemory` pode devolver (GB, arredondado pela especificação). */
export const DEVICE_MEMORY_VALUES = [0.25, 0.5, 1, 2, 4, 8, 16, 32, 64] as const;

export interface VoiceCapabilities {
  webgpu: {
    state: WebGpuState;
    /** Fabricante normalizado, quando o navegador expõe (`adapter.info.vendor`). */
    vendor: GpuVendor | null;
    /** Arquitetura (ex.: `metal-3`, `ampere`), normalizada; null se o navegador não expõe. */
    architecture: string | null;
  };
  crossOriginIsolated: boolean;
  /** `navigator.hardwareConcurrency` (null se ausente). */
  cores: number | null;
  /** `navigator.deviceMemory` em GB (só Chromium; null se ausente). */
  deviceMemoryGb: number | null;
  browser: BrowserFamily;
}

/** Motivo da escolha de cada peça: código fixo, contável no servidor. */
export const PLACEMENT_REASONS = ['ok', 'no_webgpu', 'not_isolated', 'few_cores', 'probe_slow', 'probe_failed'] as const;
export type PlacementReason = (typeof PLACEMENT_REASONS)[number];

export type VoiceLocation = 'browser' | 'server';

export interface VoicePlacement {
  where: VoiceLocation;
  reason: PlacementReason;
}

export type VoicePlan = Record<VoicePiece, VoicePlacement>;

/**
 * Resultado de um teste real curto no navegador (síntese ou transcrição), que entra nas próximas
 * etapas. `rtf` = tempo de processamento / duração do áudio; `ok: false` = o teste falhou.
 */
export interface VoiceProbe {
  ok: boolean;
  rtf?: number;
}

export type VoiceProbes = Partial<Record<VoicePiece, VoiceProbe>>;

/** Mínimo de núcleos para a transcrição no navegador (Whisper multithread; ver o relatório do spike). */
export const MIN_STT_CORES = 4;
/** Acima deste RTF medido no aquecimento, a peça fica no servidor. */
export const MAX_PROBE_RTF: Record<VoicePiece, number> = { tts: 0.5, coachTts: 0.5, stt: 1 };

function applyProbe(base: VoicePlacement, probe: VoiceProbe | undefined, piece: VoicePiece): VoicePlacement {
  if (base.where === 'server' || !probe) return base;
  if (!probe.ok) return { where: 'server', reason: 'probe_failed' };
  if (probe.rtf === undefined || !Number.isFinite(probe.rtf) || probe.rtf >= MAX_PROBE_RTF[piece]) return { where: 'server', reason: 'probe_slow' };
  return base;
}

/**
 * Onde rodar cada peça da voz. Regras (relatório do spike de voz no cliente):
 * - fala (entrevistadora e coach): só com WebGPU de verdade (adapter que não é o de software); WASM fica perto
 *   ou acima do tempo real.
 * - transcrição: só com `crossOriginIsolated` (multithread) e pelo menos MIN_STT_CORES núcleos.
 * Com `probes` (teste real curto no aquecimento), uma peça elegível volta ao servidor se o teste falhou
 * ou ficou lento.
 */
export function decideVoicePlacement(caps: VoiceCapabilities, probes: VoiceProbes = {}): VoicePlan {
  const speech: VoicePlacement = caps.webgpu.state === 'ok' ? { where: 'browser', reason: 'ok' } : { where: 'server', reason: 'no_webgpu' };
  const stt: VoicePlacement = !caps.crossOriginIsolated
    ? { where: 'server', reason: 'not_isolated' }
    : caps.cores === null || caps.cores < MIN_STT_CORES
      ? { where: 'server', reason: 'few_cores' }
      : { where: 'browser', reason: 'ok' };
  return {
    tts: applyProbe(speech, probes.tts, 'tts'),
    coachTts: applyProbe(speech, probes.coachTts, 'coachTts'),
    stt: applyProbe(stt, probes.stt, 'stt'),
  };
}

/**
 * Resultado do aquecimento da fala no navegador (Kokoro WebGPU). ok: passou; slow: funcionou, mas acima
 * de MAX_PROBE_RTF; o resto são falhas (carga, prazo, síntese, áudio inválido com NaN ou silêncio, worker).
 */
export const TTS_PROBE_RESULTS = ['ok', 'slow', 'load_failed', 'load_timeout', 'probe_failed', 'probe_timeout', 'bad_audio', 'worker_failed'] as const;
export type TtsProbeResult = (typeof TTS_PROBE_RESULTS)[number];

/** Telemetria do aquecimento da fala no navegador: só o resultado e números (o servidor conta em faixas). */
export interface TtsProbeReport {
  result: TtsProbeResult;
  /** Carga do modelo, em ms (null se nem carregou). */
  loadMs: number | null;
  /** Primeira síntese (inclui a compilação dos shaders), em ms. */
  firstMs: number | null;
  /** Tempo de síntese / duração do áudio do teste medido. */
  rtf: number | null;
}

/** Corpo do `POST /api/voice/capabilities`. */
export interface VoiceCapabilitiesReport {
  capabilities: VoiceCapabilities;
  plan: VoicePlan;
  /** Presente quando a fala da entrevistadora foi testada no navegador (plano inicial `tts: browser`). */
  ttsProbe?: TtsProbeReport;
  /** Presente quando a transcrição foi testada no navegador (plano inicial `stt: browser`; ver sttTelemetry.ts). */
  sttProbe?: SttProbeReport;
}

/** Limites aceitos nos números do `ttsProbe` (acima disso o relato é recusado). */
export const MAX_PROBE_MS = 3_600_000;
export const MAX_PROBE_RTF_VALUE = 1000;

function msOrNull(v: unknown, field: string): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > MAX_PROBE_MS) bad(`ttsProbe.${field} inválido`);
  return Math.round(v);
}

function parseTtsProbe(v: unknown): TtsProbeReport | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'object' || Array.isArray(v)) bad('ttsProbe inválido');
  const t = v as Record<string, unknown>;
  if (!isOneOf(TTS_PROBE_RESULTS, t.result)) bad('ttsProbe.result inválido');
  const rtf = t.rtf;
  if (rtf !== null && rtf !== undefined && !(typeof rtf === 'number' && Number.isFinite(rtf) && rtf >= 0 && rtf <= MAX_PROBE_RTF_VALUE)) bad('ttsProbe.rtf inválido');
  return { result: t.result, loadMs: msOrNull(t.loadMs, 'loadMs'), firstMs: msOrNull(t.firstMs, 'firstMs'), rtf: (rtf as number | null | undefined) ?? null };
}

/** Normaliza um texto do navegador para um rótulo curto e seguro (minúsculas, `a-z0-9-`), ou null. */
export function normalizeLabel(v: unknown, max = 24): string | null {
  if (typeof v !== 'string') return null;
  const s = v
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s ? s.slice(0, max) : null;
}

/** Fabricante da GPU a partir do texto do navegador (ex.: "apple", "NVIDIA Corporation"). */
export function normalizeGpuVendor(v: unknown): GpuVendor | null {
  const s = normalizeLabel(v, 64);
  if (!s) return null;
  for (const k of GPU_VENDORS) if (k !== 'other' && s.includes(k)) return k;
  if (s === 'ati' || s.startsWith('ati-') || s.includes('radeon')) return 'amd';
  return 'other';
}

function isOneOf<T extends string>(list: readonly T[], v: unknown): v is T {
  return typeof v === 'string' && (list as readonly string[]).includes(v);
}

const LABEL_RE = /^[a-z0-9-]{1,24}$/;

function bad(msg: string): never {
  throw new Error(msg);
}

/**
 * Confere o corpo vindo do navegador e devolve uma cópia só com os campos conhecidos. Lança Error com
 * a mensagem do problema (o servidor responde 400). Campos desconhecidos são ignorados.
 */
export function parseCapabilitiesReport(body: unknown): VoiceCapabilitiesReport {
  if (!body || typeof body !== 'object' || Array.isArray(body)) bad('corpo inválido');
  const b = body as Record<string, unknown>;
  const c = b.capabilities as Record<string, unknown> | undefined;
  if (!c || typeof c !== 'object' || Array.isArray(c)) bad('capabilities ausente');
  const g = c.webgpu as Record<string, unknown> | undefined;
  if (!g || typeof g !== 'object' || Array.isArray(g)) bad('webgpu ausente');
  if (!isOneOf(WEBGPU_STATES, g.state)) bad('webgpu.state inválido');
  if (g.vendor !== null && g.vendor !== undefined && !isOneOf(GPU_VENDORS, g.vendor)) bad('webgpu.vendor inválido');
  const arch = g.architecture;
  if (arch !== null && arch !== undefined && !(typeof arch === 'string' && LABEL_RE.test(arch))) bad('webgpu.architecture inválido');
  if (typeof c.crossOriginIsolated !== 'boolean') bad('crossOriginIsolated inválido');
  const cores = c.cores;
  if (cores !== null && cores !== undefined && !(Number.isInteger(cores) && (cores as number) >= 1 && (cores as number) <= 1024)) bad('cores inválido');
  const mem = c.deviceMemoryGb;
  if (mem !== null && mem !== undefined && !(DEVICE_MEMORY_VALUES as readonly unknown[]).includes(mem)) bad('deviceMemoryGb inválido');
  if (!isOneOf(BROWSER_FAMILIES, c.browser)) bad('browser inválido');
  const p = b.plan as Record<string, unknown> | undefined;
  if (!p || typeof p !== 'object' || Array.isArray(p)) bad('plan ausente');
  const plan = {} as VoicePlan;
  for (const piece of VOICE_PIECES) {
    const x = p[piece] as Record<string, unknown> | undefined;
    if (!x || typeof x !== 'object' || Array.isArray(x)) bad(`plan.${piece} ausente`);
    if (x.where !== 'browser' && x.where !== 'server') bad(`plan.${piece}.where inválido`);
    if (!isOneOf(PLACEMENT_REASONS, x.reason)) bad(`plan.${piece}.reason inválido`);
    plan[piece] = { where: x.where, reason: x.reason };
  }
  const ttsProbe = parseTtsProbe(b.ttsProbe);
  const sttProbe = parseSttProbe(b.sttProbe);
  return {
    capabilities: {
      webgpu: {
        state: g.state,
        vendor: (g.vendor as GpuVendor | null | undefined) ?? null,
        architecture: (arch as string | null | undefined) ?? null,
      },
      crossOriginIsolated: c.crossOriginIsolated,
      cores: (cores as number | null | undefined) ?? null,
      deviceMemoryGb: (mem as number | null | undefined) ?? null,
      browser: c.browser,
    },
    plan,
    ...(ttsProbe ? { ttsProbe } : {}),
    ...(sttProbe ? { sttProbe } : {}),
  };
}
