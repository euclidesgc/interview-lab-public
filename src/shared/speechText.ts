// Preparo do texto para o Kokoro, igual no servidor (src/core/voice) e no navegador (worker do
// Kokoro): o que a voz não deve ler e a quebra em pedaços que cabem numa geração. Módulo puro.

/** Maior texto aceito numa síntese. */
export const MAX_TEXT_CHARS = 4000;
/** O Kokoro corta em ~510 tokens; frases maiores que isso são quebradas nas vírgulas. */
export const MAX_CHUNK_CHARS = 300;
/** Pausa entre pedaços quando o texto é longo demais para uma geração só. */
export const CHUNK_GAP_SECONDS = 0.08;

/**
 * Tira o que a voz não deve ler: comandos embutidos do `say` ([[slnc 500]]), asteriscos e crases do
 * Markdown e `#`/`>` só no começo da linha (para "C#" continuar sendo lido).
 */
export function cleanForSpeech(text: string): string {
  return text
    .replace(/\[\[[^\]]*\]\]/g, ' ')
    .replace(/^[ \t]*[#>]+/gm, ' ')
    .replace(/[*`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TEXT_CHARS);
}

/**
 * Junta o texto em pedaços de até MAX_CHUNK_CHARS, quebrando entre frases (e, numa frase longa
 * demais, nas vírgulas). Frases curtas ficam juntas: gerar "Hi!" sozinho custa ~0,5 s e ~1 s de
 * silêncio a mais. Quem quer encadear frase a frase é a interface, chamando speak por frase.
 */
export function chunkText(text: string): string[] {
  const pieces: string[] = [];
  for (const s of text.replace(/\s+/g, ' ').trim().split(/(?<=[.!?…])\s+(?=\S)/)) {
    if (s.length <= MAX_CHUNK_CHARS) pieces.push(s);
    else pieces.push(...s.split(/(?<=[,;:])\s+/));
  }
  const out: string[] = [];
  let cur = '';
  for (const p of pieces.filter(Boolean)) {
    if (cur && cur.length + p.length + 1 > MAX_CHUNK_CHARS) {
      out.push(cur);
      cur = p;
    } else cur = cur ? `${cur} ${p}` : p;
  }
  if (cur) out.push(cur);
  return out;
}

/** Junta os pedaços de áudio com uma pausa curta entre eles (como o servidor faz). */
export function joinChunks(parts: Float32Array[], sampleRate: number): Float32Array {
  if (parts.length === 1) return parts[0];
  const gap = parts.length > 1 ? Math.round(CHUNK_GAP_SECONDS * sampleRate) : 0;
  const total = parts.reduce((n, p) => n + p.length, 0) + gap * Math.max(0, parts.length - 1);
  const pcm = new Float32Array(total);
  let off = 0;
  for (const [i, p] of parts.entries()) {
    pcm.set(p, off);
    off += p.length + (i < parts.length - 1 ? gap : 0);
  }
  return pcm;
}
