// Mensagens entre a página e o worker do Kokoro (kokoro.worker.ts). Só tipos.

/** Pedidos da página. `id` casa o pedido com a resposta. */
export type KokoroRequest =
  /** Carrega modelo, tokenizador e runtime (WebGPU fp32). Idempotente. `fault`: falha injetada (dev). */
  | { type: 'load'; id: number; fault?: boolean }
  /**
   * Fala em inglês (fonemas do kokoro-js): texto de uma frase, já quebrado pela página. `speed`: entrada
   * do modelo que muda as durações (não é reamostragem); ausente = 1. Vem do perfil de nível da sessão.
   */
  | { type: 'speak'; id: number; text: string; voice: string; speed?: number; fault?: 'error' | 'silent' | 'nan' }
  /**
   * Fala a partir de fonemas prontos (os do espeak-ng em pt-BR para a coach), um item por geração.
   * Usa `generate_from_ids`, que não confere a voz na tabela inglesa do kokoro-js.
   */
  | { type: 'speakPhonemes'; id: number; chunks: string[]; voice: string; fault?: 'error' | 'silent' }
  /** Descarta pedidos ainda na fila (os que já começaram terminam e a resposta é ignorada). */
  | { type: 'cancel'; ids: number[] };

export interface KokoroAudio {
  pcm: Float32Array;
  sampleRate: number;
  /** Tempo de síntese dentro do worker (sem a fila), em ms. */
  ms: number;
}

export interface KokoroLoaded {
  loadMs: number;
}

/** Mensagens do worker. */
export type KokoroEvent =
  | { type: 'result'; id: number; ok: true; value: KokoroAudio | KokoroLoaded }
  | { type: 'result'; id: number; ok: false; error: string; cancelled?: boolean }
  /** Progresso da carga, em bytes somados de todos os arquivos (total 0 = ainda desconhecido). */
  | { type: 'progress'; loaded: number; total: number }
  /** Violação de CSP dentro do worker (não chega ao ouvinte da janela). */
  | { type: 'csp'; directive: string; blocked: string };
