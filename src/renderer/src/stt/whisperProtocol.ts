// Mensagens entre a página e o worker do Whisper (whisper.worker.ts). Só tipos.

import type { SttModel } from '../../../shared/sttTelemetry';

/** Pedidos da página. `id` casa o pedido com a resposta. Um worker carrega um modelo só. */
export type WhisperRequest =
  /**
   * Carrega o wasm multithread e o modelo (Cache Storage; baixa na primeira vez). Idempotente.
   * `fault`: falha injetada (dev).
   */
  | { type: 'load'; id: number; model: SttModel; threads: number; fault?: boolean }
  /** Uma decodificação em inglês forçado, sem prompt: aquece o modelo depois da carga. */
  | { type: 'warm'; id: number; pcm: Float32Array; audioCtx: number }
  /**
   * Transcreve uma fala com as mesmas regras do servidor (silêncio, idioma, limpeza: sttTranscript.ts).
   * `fault` (dev): error = falha; hang = nunca responde; empty = devolve texto vazio.
   */
  | { type: 'transcribe'; id: number; pcm: Float32Array; prompt: string; audioCtx: number; fault?: 'error' | 'hang' | 'empty' };

export interface WhisperLoaded {
  loadMs: number;
  /** O modelo veio do Cache Storage (sem download). */
  cached: boolean;
  /** Threads que o binding vai usar (limitadas pelo `ww_max_threads`). */
  threads: number;
  crossOriginIsolated: boolean;
}

export interface WhisperTranscript {
  text: string;
  /** null: silêncio barrado antes do Whisper (como no servidor). */
  language: string | null;
  /** Decodificações feitas (0 = silêncio). */
  passes: number;
  /** Tempo no worker (sem a fila), em ms. */
  ms: number;
  threads: number;
}

/** Mensagens do worker. */
export type WhisperEvent =
  | { type: 'result'; id: number; ok: true; value: WhisperLoaded | WhisperTranscript }
  | { type: 'result'; id: number; ok: false; error: string }
  /** Progresso do download do modelo, em bytes (total 0 = desconhecido). Não vem quando sai do cache. */
  | { type: 'progress'; loaded: number; total: number }
  /** Violação de CSP dentro do worker (não chega ao ouvinte da janela). */
  | { type: 'csp'; directive: string; blocked: string };
