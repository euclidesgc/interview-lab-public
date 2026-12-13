// Prompt do Whisper para a fala do aluno.
//
// O aluno mistura português e inglês ("como eu falo notice period em inglês?"). O prompt mostra ao
// Whisper que a conversa é bilíngue e traz os termos em inglês da pergunta atual (o `vocabulario`
// do bloco do roteiro), para ele não "traduzir" nem perder esses termos.
// A dica é escrita em inglês, com só um exemplo em português: o Whisper imita a língua do prompt, e
// uma dica toda em português fazia uma resposta em inglês com sotaque sair (em parte) em português,
// mesmo com o idioma detectado como inglês. O exemplo misturado mantém "notice period" na fala em
// português. Medido com os modelos small e large-v3-turbo (ver sttLanguage.ts).
// O Whisper só usa ~224 tokens de prompt, então o texto é cortado em MAX_CHARS.

const MAX_CHARS = 600;

const HINT =
  'Job interview in English. The candidate answers in English, sometimes in Portuguese: ' +
  '"I work as a backend developer." "Eu não sei como falar notice period em inglês."';

/** Só o que o prompt usa de um bloco do roteiro. */
export interface PromptBlock {
  pergunta?: unknown;
  vocabulario?: unknown;
}

function strings(value: unknown, out: string[]) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) strings(v, out);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) strings(v, out);
}

/** Monta o prompt a partir do bloco atual (ou só a dica bilíngue, sem bloco). */
export function buildSttPrompt(block: PromptBlock | null | undefined): string {
  const parts = [HINT];
  if (block && typeof block.pergunta === 'string') parts.push(block.pergunta);
  const terms: string[] = [];
  strings(block?.vocabulario, terms);
  const clean = [...new Set(terms.map((t) => t.replace(/\[[^\]]*\]/g, '').replace(/\s+/g, ' ').trim()).filter(Boolean))];

  let prompt = parts.join(' ');
  if (clean.length) {
    prompt += ' Terms:';
    for (const [i, t] of clean.entries()) {
      const next = `${i ? ',' : ''} ${t}`;
      if (prompt.length + next.length + 1 > MAX_CHARS) break;
      prompt += next;
    }
    prompt += '.';
  }
  return prompt.slice(0, MAX_CHARS);
}
