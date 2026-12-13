// Detecção das capacidades do navegador para a voz local (WebGPU, isolamento, núcleos, memória,
// família do navegador). Puro: o ambiente entra por parâmetro, para os testes. Nunca rejeita.
// Não manda o user agent nem descrições da GPU: só valores fechados (ver shared/voiceCapabilities).

import {
  DEVICE_MEMORY_VALUES,
  normalizeGpuVendor,
  normalizeLabel,
  type BrowserFamily,
  type VoiceCapabilities,
  type WebGpuState,
} from '../../shared/voiceCapabilities.ts';

/** O que o detector usa do WebGPU (o TypeScript do projeto não traz os tipos do WebGPU). */
interface GpuAdapterInfoLike {
  vendor?: unknown;
  architecture?: unknown;
}
interface GpuAdapterLike {
  info?: GpuAdapterInfoLike;
  isFallbackAdapter?: boolean;
  requestAdapterInfo?: () => Promise<GpuAdapterInfoLike>;
}
interface GpuLike {
  requestAdapter(opts?: { powerPreference?: 'high-performance' | 'low-power' }): Promise<GpuAdapterLike | null>;
}

export interface CapabilityEnv {
  navigator?: {
    gpu?: GpuLike;
    hardwareConcurrency?: number;
    deviceMemory?: number;
    userAgent?: string;
    userAgentData?: { brands?: { brand: string }[] };
  };
  crossOriginIsolated?: boolean;
}

export interface DetectOptions {
  /** Tempo máximo esperando o adapter do WebGPU. */
  timeoutMs?: number;
}

export const DEFAULT_GPU_TIMEOUT_MS = 3000;

/** Ambiente real do navegador (lido na hora da chamada, nunca na carga do módulo). */
export function browserEnv(): CapabilityEnv {
  return {
    navigator: typeof navigator === 'undefined' ? undefined : (navigator as unknown as CapabilityEnv['navigator']),
    crossOriginIsolated: typeof crossOriginIsolated === 'boolean' ? crossOriginIsolated : false,
  };
}

/** Família do navegador pelas marcas do `userAgentData` (Chromium) ou pelo user agent. */
export function browserFamily(nav: CapabilityEnv['navigator']): BrowserFamily {
  const brands = (nav?.userAgentData?.brands ?? []).map((b) => b.brand.toLowerCase());
  if (brands.some((b) => b.includes('edge'))) return 'edge';
  if (brands.some((b) => b.includes('opera'))) return 'opera';
  if (brands.some((b) => b === 'google chrome' || b === 'chromium')) return 'chrome';
  const ua = nav?.userAgent ?? '';
  if (/\bEdg(e|A|iOS)?\//.test(ua)) return 'edge';
  if (/\bOPR\//.test(ua)) return 'opera';
  if (/\b(Firefox|FxiOS)\//.test(ua)) return 'firefox';
  if (/\b(Chrome|CriOS|Chromium)\//.test(ua)) return 'chrome';
  if (/\bSafari\//.test(ua) && /\bVersion\//.test(ua)) return 'safari';
  return 'other';
}

const TIMEOUT = Symbol('timeout');

function timeout<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMEOUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<typeof TIMEOUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMEOUT), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}
/** Pede o adapter de verdade (com prazo) e lê fabricante e arquitetura quando o navegador expõe. */
export async function detectWebGpu(gpu: GpuLike | undefined, timeoutMs = DEFAULT_GPU_TIMEOUT_MS): Promise<VoiceCapabilities['webgpu']> {
  const none = (state: WebGpuState): VoiceCapabilities['webgpu'] => ({ state, vendor: null, architecture: null });
  if (!gpu || typeof gpu.requestAdapter !== 'function') return none('unsupported');
  try {
    const adapter = await timeout(Promise.resolve().then(() => gpu.requestAdapter({ powerPreference: 'high-performance' })), timeoutMs);
    if (adapter === TIMEOUT) return none('timeout');
    if (!adapter) return none('no_adapter');
    let info: GpuAdapterInfoLike | undefined = adapter.info;
    if (!info && typeof adapter.requestAdapterInfo === 'function') {
      try {
        const r = await timeout(adapter.requestAdapterInfo(), timeoutMs);
        if (r !== TIMEOUT) info = r;
      } catch {
        // info é opcional
      }
    }
    const isFallback = adapter.isFallbackAdapter === true || (info as { isFallbackAdapter?: boolean } | undefined)?.isFallbackAdapter === true;
    return {
      state: isFallback ? 'fallback_adapter' : 'ok',
      vendor: normalizeGpuVendor(info?.vendor),
      architecture: normalizeLabel(info?.architecture),
    };
  } catch {
    return none('error');
  }
}

/** Coleta as capacidades. Nunca rejeita: o que falhar vira o valor "não tem". */
export async function detectVoiceCapabilities(env: CapabilityEnv = browserEnv(), opts: DetectOptions = {}): Promise<VoiceCapabilities> {
  const nav = env.navigator;
  const hc = nav?.hardwareConcurrency;
  const mem = nav?.deviceMemory;
  return {
    webgpu: await detectWebGpu(nav?.gpu, opts.timeoutMs ?? DEFAULT_GPU_TIMEOUT_MS),
    crossOriginIsolated: env.crossOriginIsolated === true,
    cores: typeof hc === 'number' && Number.isInteger(hc) && hc >= 1 && hc <= 1024 ? hc : null,
    deviceMemoryGb: typeof mem === 'number' && (DEVICE_MEMORY_VALUES as readonly number[]).includes(mem) ? mem : null,
    browser: browserFamily(nav),
  };
}
