// Fonemas pt-BR da fala da coach, em pedaços que cabem numa geração do Kokoro. É o mesmo passo para a
// síntese no servidor (kokoroChild.ts) e para a rota que manda os fonemas ao navegador
// (POST /api/voice/phonemes), então os dois tokenizam exatamente o mesmo texto. Nada vai para o log.

import { chunkText } from '../../shared/speechText.ts';
import { phonemizePt } from './ptG2p.ts';

/** `clean`: texto já passado pelo `cleanForSpeech`. Pedaços sem nada a falar ficam de fora. */
export async function ptPhonemeChunks(clean: string): Promise<string[]> {
  const out: string[] = [];
  for (const chunk of chunkText(clean)) {
    const phonemes = await phonemizePt(chunk);
    if (phonemes) out.push(phonemes);
  }
  return out;
}
