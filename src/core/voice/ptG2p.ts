// Fonemas do português do Brasil para o Kokoro, com o espeak-ng do sistema.
//
// O `phonemizer` do npm (que o kokoro-js usa) só traz os dados do inglês. Para a voz da coach em
// pt-BR, fazemos o que o G2P oficial do Kokoro faz para o português (misaki `EspeakG2P`, língua
// "pt-br", sem versão): espeak-ng em IPA com acento e o caractere de ligação `^`, as sequências
// ligadas viram os símbolos do vocabulário do Kokoro (a^ɪ → I, t^ʃ → ʧ...) e o resto das ligações e
// os hífens saem. A pontuação é preservada como no phonemizer: o texto é cortado nela, só os pedaços
// sem pontuação vão para o espeak e a pontuação volta no lugar (o Kokoro usa a pontuação para as
// pausas e a entonação).
//
// Trechos em inglês dentro da fala (frases-modelo entre aspas, a pergunta repetida em inglês, termos
// técnicos) vão para o espeak em inglês americano e recebem o ajuste do G2P de reserva do inglês do
// misaki (`EspeakFallback`), que é o formato de fonemas com que o Kokoro aprendeu o inglês. Siglas
// são soletradas. A separação fica em ptText.ts (puro, com testes).
//
// O texto vai pelo stdin (nunca na linha de comando) e nada dele vai para o log.
// Sem dependências: roda no processo filho do Kokoro (kokoroChild.ts) e no Node.

import { spawn } from 'node:child_process';
import { normalizeForEspeak, splitByLanguage, type Lang } from './ptText.ts';

/** Binário do espeak-ng (IL_ESPEAK_BIN; padrão: `espeak-ng` no PATH). */
export function espeakBin(): string {
  return process.env.IL_ESPEAK_BIN?.trim() || 'espeak-ng';
}

export const ESPEAK_MISSING =
  'A voz da coach em português precisa do espeak-ng, que não está instalado no servidor. A ajuda aparece só em texto.';
export const ESPEAK_FAILED = 'O espeak-ng não conseguiu gerar os fonemas em português.';

/** Erro com mensagem pt-BR pronta para o aluno. */
export class G2pError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'G2pError';
  }
}

/** Pontuação que o Kokoro conhece (mesmo conjunto do kokoro-js); vai direto, sem passar pelo espeak. */
const PUNCT = ';:,.!?¡¿—…"«»“”(){}[]';
const PUNCT_RE = new RegExp(`(\\s*[${PUNCT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}]+\\s*)+`, 'g');

/** Sequências ligadas pelo espeak (`^`) → símbolo único do vocabulário do Kokoro (misaki EspeakG2P). */
const TIES: [string, string][] = [
  ['a^ɪ', 'I'],
  ['a^ʊ', 'W'],
  ['d^z', 'ʣ'],
  ['d^ʒ', 'ʤ'],
  ['e^ɪ', 'A'],
  ['o^ʊ', 'O'],
  ['ə^ʊ', 'Q'],
  ['s^s', 'S'],
  ['t^s', 'ʦ'],
  ['t^ʃ', 'ʧ'],
  ['ɔ^ɪ', 'Y'],
];

const ESPEAK_TIMEOUT_MS = 15_000;

/** Roda o espeak-ng com uma linha por pedaço; devolve uma linha de fonemas por linha de entrada. */
function runEspeak(lines: string[], voice: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(espeakBin(), ['-q', '--ipa', '--tie=^', '-v', voice], { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch {
      reject(new G2pError(ESPEAK_MISSING));
      return;
    }
    let out = '';
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done(() => reject(new G2pError(ESPEAK_FAILED)));
    }, ESPEAK_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => (out += d));
    child.stderr.resume();
    child.once('error', (e: NodeJS.ErrnoException) =>
      done(() => reject(new G2pError(e.code === 'ENOENT' || e.code === 'EACCES' ? ESPEAK_MISSING : ESPEAK_FAILED))),
    );
    child.once('close', (code) =>
      done(() => {
        if (code !== 0) return reject(new G2pError(ESPEAK_FAILED));
        const body = out.replace(/\s+$/, '');
        resolve(body ? body.split('\n').map((l) => l.trim()) : []);
      }),
    );
    child.stdin.on('error', () => {}); // o espeak pode sair antes de ler tudo
    // Sem --stdin o espeak lê linha a linha: cada linha (sem pontuação) vira uma linha de fonemas.
    child.stdin.end(`${lines.join('\n')}\n`, 'utf8');
  });
}

/** Marcas de troca de língua do espeak, ex.: "(en)wˈɜːd(pt-br)": os parênteses seriam falados. */
const stripLangFlags = (ps: string) => ps.replace(/\([a-z]{2,3}(?:-[a-z0-9]{2,8})?\)/gi, '');

/** Ajusta a saída do espeak para o vocabulário do Kokoro (como o misaki EspeakG2P, sem versão). */
export function postProcess(ps: string): string {
  let s = stripLangFlags(ps);
  for (const [from, to] of TIES) s = s.split(from).join(to);
  return s.replace(/\^/g, '').replace(/-/g, '').replace(/[ \t]+/g, ' ');
}

/**
 * misaki `EspeakFallback.E2M` (inglês), da sequência mais longa para a mais curta. "e" sozinho vira
 * "A" como no misaki: o espeak em inglês só usa "e" no ditongo.
 */
const EN_E2M: [string, string][] = (
  [
    ['ʔˌn\u0329', 'ʔn'],
    ['ʔn\u0329', 'ʔn'],
    ['a^ɪ', 'I'],
    ['a^ʊ', 'W'],
    ['d^ʒ', 'ʤ'],
    ['e^ɪ', 'A'],
    ['t^ʃ', 'ʧ'],
    ['ɔ^ɪ', 'Y'],
    ['ə^l', 'ᵊl'],
    ['ʲo', 'jo'],
    ['ʲə', 'jə'],
    ['e', 'A'],
    ['ʲ', ''],
    ['ɚ', 'əɹ'],
    ['r', 'ɹ'],
    ['x', 'k'],
    ['ç', 'k'],
    ['ɐ', 'ə'],
    ['ɬ', 'l'],
    ['\u0303', ''],
  ] as [string, string][]
).sort((a, b) => b[0].length - a[0].length);

/** Saída do espeak `en-us` → fonemas do Kokoro (misaki `EspeakFallback`, americano, sem versão). */
export function postProcessEn(ps: string): string {
  let s = stripLangFlags(ps);
  for (const [from, to] of EN_E2M) s = s.split(from).join(to);
  s = s.replace(/(\S)\u0329/g, 'ᵊ$1').replace(/\u0329/g, '');
  s = s.replace(/o\^ʊ/g, 'O').replace(/ɜːɹ/g, 'ɜɹ').replace(/ɜː/g, 'ɜɹ').replace(/ɪə/g, 'iə').replace(/ː/g, '');
  s = s.replace(/o/g, 'ɔ').replace(/ɾ/g, 'T').replace(/ʔ/g, 't');
  return s.replace(/\^/g, '').replace(/[ \t]+/g, ' ');
}

/**
 * Palavras átonas que ficam sozinhas entre dois trechos em inglês ("React e Node.js", "do deploy no
 * Kubernetes"). Isoladas, o espeak as lê como palavra tônica ("e" vira "é", "do" vira "dô"); aqui vão
 * com a leitura que o próprio espeak dá a elas no meio da frase.
 */
export const PT_CLITICS: Record<string, string> = {
  e: 'i', o: 'ʊ', a: 'a', os: 'ʊs', as: 'as', de: 'ʤy', do: 'dʊ', da: 'da', dos: 'dʊs', das: 'das',
  no: 'nʊ', na: 'na', nos: 'nʊs', nas: 'nas', em: 'ˈAŋ', um: 'ũŋ', uma: 'ˌumæ', com: 'koŋ', que: 'ky',
  se: 'sy', por: 'poɾ', para: 'pˌaɾæ', pra: 'pɾa', ao: 'W',
};

/** Fonemas de um pedaço feito só de palavras átonas (null se tiver outra palavra). */
export function cliticPhonemes(text: string): string | null {
  const words = text.trim().toLowerCase().split(/\s+/);
  if (!words.every((w) => w in PT_CLITICS)) return null;
  return words.map((w) => PT_CLITICS[w]).join(' ');
}

/** Voz do espeak para cada língua dos trechos. */
const ESPEAK_VOICE: Record<Lang, string> = { pt: 'pt-br', en: 'en-us' };

/** Fonemas de várias linhas numa língua: uma chamada ao espeak (ou uma por linha, se ele quebrar diferente). */
async function espeakLines(lines: string[], voice: string): Promise<string[]> {
  if (!lines.length) return [];
  const phon = await runEspeak(lines, voice);
  if (phon.length === lines.length) return phon;
  const out: string[] = [];
  for (const l of lines) out.push((await runEspeak([l], voice)).join(' '));
  return out;
}

/**
 * Texto em pt-BR → fonemas no formato do Kokoro. Rejeita com G2pError (mensagem pt-BR) se o
 * espeak-ng faltar ou falhar. `voice`: a variante do espeak para o português (padrão pt-br).
 */
export async function phonemizePt(text: string, voice = ESPEAK_VOICE.pt): Promise<string> {
  const t = text
    .replace(/[‘’]/g, "'")
    .replace(/«/g, '“')
    .replace(/»/g, '”')
    .replace(/\(/g, '«')
    .replace(/\)/g, '»')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return '';

  // Pedaços alternados: pontuação (vai como está) e texto (vai para o espeak da língua do trecho).
  const parts: { punct: boolean; text: string; lang: Lang }[] = [];
  for (const seg of splitByLanguage(t)) {
    const st = normalizeForEspeak(seg.text, seg.lang);
    let last = 0;
    for (const m of st.matchAll(PUNCT_RE)) {
      if (m.index > last) parts.push({ punct: false, text: st.slice(last, m.index), lang: seg.lang });
      if (m[0].length) parts.push({ punct: true, text: m[0], lang: seg.lang });
      last = m.index + m[0].length;
    }
    if (last < st.length) parts.push({ punct: false, text: st.slice(last), lang: seg.lang });
  }

  // Palavras átonas no fim de um pedaço português logo antes de um trecho em inglês ("Mencione a
  // pipeline") viram um pedaço à parte: no fim da linha o espeak as acentuaria.
  for (let k = parts.length - 2; k >= 0; k--) {
    const p = parts[k];
    if (p.punct || p.lang !== 'pt' || parts[k + 1].lang !== 'en' || parts[k + 1].punct) continue;
    const all = p.text.trim().split(/\s+/);
    let n = 0;
    while (n < all.length && all[all.length - 1 - n].toLowerCase() in PT_CLITICS) n++;
    if (!n || n >= all.length) continue;
    const head = all.slice(0, all.length - n).join(' ');
    const lead = /^\s/.test(p.text) ? ' ' : '';
    const trail = /\s$/.test(p.text) ? ' ' : '';
    parts.splice(k, 1, { ...p, text: `${lead}${head} ` }, { ...p, text: `${all.slice(all.length - n).join(' ')}${trail}` });
  }

  // Só um pedaço português sem nada além de palavras átonas, com inglês em volta, fica fora do espeak.
  const mixed = parts.some((p) => p.lang === 'en');
  const direct = (p: (typeof parts)[number]) => (mixed && p.lang === 'pt' ? cliticPhonemes(p.text) : null);
  const words = parts.filter((p) => !p.punct && p.text.trim() && direct(p) === null);
  const byLang = (lang: Lang) => words.filter((p) => p.lang === lang).map((p) => p.text.trim());
  // As duas línguas em paralelo: no máximo dois processos do espeak por pedaço.
  const [pt, en] = await Promise.all([espeakLines(byLang('pt'), voice), espeakLines(byLang('en'), ESPEAK_VOICE.en)]);
  const next = { pt: 0, en: 0 };

  const joined = parts
    .map((p) => {
      if (p.punct) return p.text;
      if (!p.text.trim()) return p.text;
      const lead = /^\s/.test(p.text) ? ' ' : '';
      const trail = /\s$/.test(p.text) ? ' ' : '';
      const fixed = direct(p);
      if (fixed !== null) return lead + fixed + trail;
      const raw = (p.lang === 'en' ? en[next.en++] : pt[next.pt++]) ?? '';
      return lead + (p.lang === 'en' ? postProcessEn(raw) : postProcess(raw)) + trail;
    })
    .join('');
  return joined.replace(/[ \t]+/g, ' ').replace(/«/g, '(').replace(/»/g, ')').trim();
}
