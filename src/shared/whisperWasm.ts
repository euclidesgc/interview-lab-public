// Whisper no navegador (whisper.cpp em WebAssembly, binding em wasm/whisper/binding.cpp): versões,
// caminhos em /voice-assets e um invólucro tipado das funções C exportadas. Ainda não é usado pelo app
// (etapa 7); serve ao teste do binding (wasm/whisper/binding.test.ts) e documenta a API.
//
// Caminhos (servidos por src/server/voiceAssets.ts, cache imutável; mudou o conteúdo, muda o caminho):
//   /voice-assets/whisper/wasm/<versão>/{mt,st}/whisper-wasm.{mjs,wasm}
//   /voice-assets/whisper/models/<revisão-hf>/ggml-<modelo>.bin
// O binário e os modelos têm versões independentes: corrigir o binding não faz baixar o modelo de novo.

import info from '../../wasm/whisper/version.json' with { type: 'json' };

export const WHISPER_WASM_VERSION: string = info.version;
export const WHISPER_MODELS_REVISION: string = info.models.revision;

/** mt: pthreads (exige isolamento, COOP/COEP); st: uma thread. */
export type WhisperWasmVariant = 'mt' | 'st';
export type WhisperWasmModel = keyof typeof info.models.files;

export const WHISPER_WASM_MODELS: Record<WhisperWasmModel, { file: string; sha256: string; bytes: number }> =
  info.models.files;

const BASE = '/voice-assets/whisper';

/** URL do módulo JS (o .wasm fica ao lado, com o mesmo nome). */
export function whisperWasmUrl(variant: WhisperWasmVariant): string {
  return `${BASE}/wasm/${WHISPER_WASM_VERSION}/${variant}/whisper-wasm.mjs`;
}

export function whisperModelUrl(model: WhisperWasmModel): string {
  return `${BASE}/models/${WHISPER_MODELS_REVISION}/${WHISPER_WASM_MODELS[model].file}`;
}

/** Um segmento, no formato do verbose_json do whisper-server (o que sttLanguage.ts lê). */
export interface WhisperWasmSegment {
  text: string;
  /** Segundos. */
  start: number;
  end: number;
  /** Igual ao do whisper-server; null quando o segmento não tem tokens. */
  avg_logprob: number | null;
  no_speech_prob: number | null;
}

export interface WhisperWasmResult {
  /** Versão do binding compilada no .wasm (deve ser WHISPER_WASM_VERSION). */
  version: string;
  /** Um segmento por linha, terminado em "\n" (como o `text` do whisper-server). */
  text: string;
  /** Código ISO ("en", "pt"): o detectado, se `detected`; senão o forçado. */
  language: string;
  /** Nome por extenso ("english"), como o `language` do verbose_json. */
  language_full: string;
  /** true quando o pedido foi "auto" (o idioma veio da detecção). */
  detected: boolean;
  /** Segundos de áudio. */
  duration: number;
  /** Tempo do whisper_full, em ms. */
  ms: number;
  threads: number;
  audio_ctx: number;
  segments: WhisperWasmSegment[];
  /** Médias por chamada do whisper.cpp (ms). */
  timings?: { sample_ms: number; encode_ms: number; decode_ms: number; batchd_ms: number; prompt_ms: number };
}

export interface WhisperTranscribeOptions {
  /** "auto" (padrão) ou um código ISO forçado nesta chamada. */
  language?: string;
  /** Prompt inicial desta chamada (ver src/core/voice/sttPrompt.ts). */
  prompt?: string;
  /** Limitado a [1, maxThreads()]. Padrão 1. */
  threads?: number;
  /** 0 = janela inteira de 30 s; o app usa 768. */
  audioCtx?: number;
}

/** O que o módulo gerado pelo Emscripten (createWhisperModule) expõe e o invólucro usa. */
export interface WhisperWasmModule {
  ccall(name: string, ret: 'number' | 'string' | null, types: Array<'number' | 'string'>, args: Array<number | string>): unknown;
  HEAPU8: Uint8Array;
  HEAPF32: Float32Array;
  _malloc(size: number): number;
  _free(ptr: number): void;
}

/** Ponteiro para um whisper_context (0 = falhou). */
export type WhisperContextPtr = number;

export interface WhisperBinding {
  version(): string;
  maxThreads(): number;
  systemInfo(): string;
  /** Carrega o modelo a partir dos bytes (o buffer intermediário é liberado logo depois). */
  load(model: Uint8Array): WhisperContextPtr;
  free(ctx: WhisperContextPtr): void;
  /** PCM float mono a 16 kHz. Lança Error se o binding devolver {"error"}. */
  transcribe(ctx: WhisperContextPtr, pcm: Float32Array, options?: WhisperTranscribeOptions): WhisperWasmResult;
}

export function createWhisperBinding(m: WhisperWasmModule): WhisperBinding {
  return {
    version: () => m.ccall('ww_version', 'string', [], []) as string,
    maxThreads: () => m.ccall('ww_max_threads', 'number', [], []) as number,
    systemInfo: () => m.ccall('ww_system_info', 'string', [], []) as string,
    load(model) {
      const ptr = m._malloc(model.byteLength);
      if (!ptr) throw new Error('Sem memória para o modelo do Whisper.');
      try {
        m.HEAPU8.set(model, ptr); // HEAPU8 lido depois do malloc: a memória pode ter crescido
        const ctx = m.ccall('ww_init_from_buffer', 'number', ['number', 'number'], [ptr, model.byteLength]) as number;
        if (!ctx) throw new Error('O Whisper não conseguiu carregar o modelo.');
        return ctx;
      } finally {
        m._free(ptr);
      }
    },
    free: (ctx) => void m.ccall('ww_free', null, ['number'], [ctx]),
    transcribe(ctx, pcm, o = {}) {
      const ptr = m._malloc(pcm.byteLength);
      if (!ptr) throw new Error('Sem memória para o áudio.');
      try {
        m.HEAPF32.set(pcm, ptr >> 2);
        const json = m.ccall(
          'ww_transcribe',
          'string',
          ['number', 'number', 'number', 'string', 'string', 'number', 'number'],
          [ctx, ptr, pcm.length, o.language ?? 'auto', o.prompt ?? '', o.threads ?? 1, o.audioCtx ?? 0],
        ) as string;
        const r = JSON.parse(json) as WhisperWasmResult | { error: string };
        if ('error' in r) throw new Error(`Whisper (wasm): ${r.error}`);
        return r;
      } finally {
        m._free(ptr);
      }
    },
  };
}
