// Uma frase da coach no navegador: pede os fonemas pt-BR ao servidor e sintetiza no worker. Qualquer
// falha rejeita, e quem chama manda a mesma frase ao /api/voice/speak. Sem DOM nem worker aqui, para
// testar com `node --test`.

import type { VoiceAudio } from '../../../shared/types';

/** Prazo do pedido de fonemas (~30 ms no servidor). Estourou, a frase vai para o servidor. */
export const PHONEMES_TIMEOUT_MS = 2_500;

export interface CoachSpeechDeps {
  phonemes(): Promise<string[]>;
  synth(chunks: string[]): Promise<VoiceAudio>;
  /** A fala foi interrompida enquanto os fonemas vinham: não entra na fila da GPU. */
  stale(): boolean;
  timeoutMs?: number;
}

export async function speakCoachSentence(deps: CoachSpeechDeps): Promise<VoiceAudio> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('prazo dos fonemas')), deps.timeoutMs ?? PHONEMES_TIMEOUT_MS);
  });
  const chunks = await Promise.race([deps.phonemes(), deadline]).finally(() => clearTimeout(timer));
  if (deps.stale()) throw new Error('cancelado');
  // Nada a falar (ex.: só símbolos): áudio vazio, como o servidor devolve.
  if (Array.isArray(chunks) && chunks.length === 0) return { pcm: new Float32Array(0), sampleRate: 24_000, ms: 0 };
  if (!Array.isArray(chunks) || !chunks.every((c) => typeof c === 'string' && c)) throw new Error('fonemas inválidos');
  return deps.synth(chunks);
}
