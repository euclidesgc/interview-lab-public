// Quebra do texto da entrevistadora em trechos para a síntese. Módulo puro (sem DOM, sem React),
// para poder ser testado com `node --test`.

/** Primeira frase até este tamanho toca inteira. */
export const FIRST_LONG_CHARS = 80;
/** Menor cabeça aceita (caracteres e palavras): evita sobrar um pedaço de uma ou duas palavras. */
export const MIN_HEAD_CHARS = 25;
export const MIN_HEAD_WORDS = 4;
/** Menor resto aceito (caracteres e palavras). */
export const MIN_REST_CHARS = 20;
export const MIN_REST_WORDS = 4;
/** Cabeça máxima num ponto natural (vírgula etc.) e alvo do corte em fronteira de palavra. */
export const MAX_NATURAL_HEAD = 90;
export const WORD_CUT_TARGET = 60;

/** Palavras que não devem terminar a cabeça (o grupo ficaria pendurado). */
const DANGLING = new Set(
  (
    'the a an to of in on at for and or but with that your my our this these those is are was were be ' +
    'as if than so from by about into over what which who how when where why do does did can could would ' +
    'will should have has had not no ' +
    'de da do das dos o a os as um uma uns umas para por com e ou mas que em no na nos nas ao à se ' +
    'como quando onde qual quais seu sua seus suas meu minha nosso nossa'
  ).split(' '),
);

/** Quebra em frases. Só corta pontuação seguida de espaço, para "Node.js" ou "3.5" ficarem inteiros. */
export function splitSentences(text: string): string[] {
  return text
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?…])\s+(?=\S)/u)
    .map((s) => s.trim())
    .filter((s) => /[\p{L}\p{N}]/u.test(s));
}

const wordCount = (s: string) => s.split(' ').filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

/** Aspas e parênteses abertos na cabeça: cortar ali deixaria o trecho torto. */
function balanced(head: string): boolean {
  const count = (re: RegExp) => (head.match(re) ?? []).length;
  if (count(/\(/g) !== count(/\)/g)) return false;
  if (count(/"/g) % 2 !== 0) return false;
  if (count(/[“]/g) !== count(/[”]/g)) return false;
  return true;
}

function okParts(head: string, rest: string): boolean {
  return (
    head.length >= MIN_HEAD_CHARS &&
    wordCount(head) >= MIN_HEAD_WORDS &&
    rest.length >= MIN_REST_CHARS &&
    wordCount(rest) >= MIN_REST_WORDS &&
    balanced(head)
  );
}

/**
 * Parte uma frase longa em [cabeça, resto] para o primeiro áudio chegar antes. Corta no primeiro
 * ponto natural (vírgula, ponto e vírgula, dois-pontos, travessão) com cabeça de tamanho razoável;
 * sem ponto natural, corta numa fronteira de palavra perto de 60 caracteres. Frases curtas, ou que
 * só cortariam mal, voltam inteiras.
 */
export function splitLongSentence(sentence: string): string[] {
  const s = sentence.trim();
  if (s.length <= FIRST_LONG_CHARS) return [s];

  // 1) Pontos naturais. "1,000" e "10:30" não têm espaço depois, então não contam.
  const natural = /([,;:])\s+|\s+[—–]\s+|\s-\s/gu;
  for (let m = natural.exec(s); m; m = natural.exec(s)) {
    const headRaw = s.slice(0, m.index);
    const head = m[1] ? headRaw + m[1] : headRaw + ','; // o travessão vira vírgula: pausa leve
    const rest = s.slice(m.index + m[0].length);
    if (head.length > MAX_NATURAL_HEAD) break;
    if (okParts(head, rest)) return [head, rest];
  }

  // 2) Fronteira de palavra perto de 60 caracteres, da mais longa para a mais curta.
  const bounds: number[] = [];
  for (let i = 0; i < s.length; i++) if (s[i] === ' ') bounds.push(i);
  for (let k = bounds.length - 1; k >= 0; k--) {
    const i = bounds[k];
    if (i > WORD_CUT_TARGET) continue;
    const head = s.slice(0, i);
    const rest = s.slice(i + 1);
    const last = head.split(' ').pop() ?? '';
    const next = rest.split(' ')[0] ?? '';
    if (/\d/.test(last) || /\d/.test(next)) continue; // não separa números ("3 000", "5 years")
    if (/\.$/.test(last)) continue; // abreviação: "e.g.", "Dr."
    if (DANGLING.has(last.toLowerCase().replace(/[^\p{L}]/gu, ''))) continue;
    if (okParts(head, rest)) return [head, rest];
  }
  return [s];
}

/** Frases do turno, com a primeira encurtada quando é longa. As demais ficam como estão. */
export function splitForSpeech(text: string): string[] {
  const sentences = splitSentences(text);
  if (sentences.length === 0) return sentences;
  return [...splitLongSentence(sentences[0]), ...sentences.slice(1)];
}
