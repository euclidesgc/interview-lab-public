// Decisão de idioma da fala do aluno. Módulo puro (sem imports), para testar com `node --test`.
//
// Por que não basta o idioma que o Whisper detecta: inglês com sotaque brasileiro costuma ser
// detectado como português, e decodificar inglês com o idioma "pt" faz o Whisper TRADUZIR a fala
// ("Hello Angela, my name is Euclides" → "Olá Angela, meu nome é Euclides"). O caminho inverso também
// existe (modelo small: português decodificado como "en" sai traduzido para o inglês). Então, quando a
// detecção não diz inglês, o texto é decodificado nos dois idiomas e fica o que o modelo ouviu com mais
// confiança (média do avg_logprob dos segmentos, pesada pela duração): a tradução sempre sai com
// pontuação bem mais baixa que a transcrição fiel.

/** O que interessa de um segmento do verbose_json do whisper-server. */
export interface SttSegment {
  start?: number;
  end?: number;
  /** null num segmento sem tokens (o whisper-server e o binding em wasm escrevem 0/0 assim). */
  avg_logprob?: number | null;
}

export interface SttCandidate {
  /** "en" ou "pt". */
  language: string;
  text: string;
  /** transcriptScore() da decodificação; -Infinity quando não há segmentos. */
  score: number;
}

/** Média do avg_logprob dos segmentos, pesada pela duração (quanto mais perto de 0, mais confiante). */
export function transcriptScore(segments: readonly SttSegment[] | undefined): number {
  let weight = 0;
  let sum = 0;
  for (const s of segments ?? []) {
    if (typeof s.avg_logprob !== 'number' || !Number.isFinite(s.avg_logprob)) continue;
    const d = Math.max(0.01, (s.end ?? 0) - (s.start ?? 0));
    weight += d;
    sum += s.avg_logprob * d;
  }
  return weight > 0 ? sum / weight : -Infinity;
}

/**
 * Idiomas a decodificar depois da 1ª passada (automática). Inglês detectado: nada a refazer.
 * Português: falta a versão em inglês. Outro idioma (ou nenhum): os dois, porque a 1ª passada saiu
 * num idioma que não usamos.
 */
export function passesAfterDetection(detected: string | null): Array<'en' | 'pt'> {
  if (detected === 'en') return [];
  if (detected === 'pt') return ['en'];
  return ['en', 'pt'];
}

const comparable = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * Escolhe a transcrição em que o modelo confia mais. Textos iguais (o modelo escreveu a mesma coisa
 * nos dois idiomas): fica o idioma detectado, se ele estiver entre os candidatos.
 */
export function pickTranscript(candidates: readonly SttCandidate[], detected: string | null): SttCandidate {
  if (!candidates.length) throw new Error('pickTranscript: sem candidatos');
  const best = candidates.reduce((a, b) => (b.score > a.score ? b : a));
  const same = candidates.find(
    (c) => c.language === detected && c !== best && comparable(c.text) === comparable(best.text),
  );
  return same ?? best;
}
