// Preparo do texto da coach (pt-BR) antes do espeak-ng: o que é inglês vai para o espeak em inglês,
// siglas são soletradas e termos técnicos ganham a grafia que o espeak lê certo. Módulo puro (sem
// espeak, sem rede): o passo de fonemas (ptG2p.ts) usa o resultado nos dois caminhos da coach
// (servidor e navegador).
//
// Por que: o espeak em pt-br lê tudo com regras do português. "why are you interested in this role?"
// virava "wi ˈaɾi jˈow ... xˈɔly", "React" virava "xeˈakʧ", "CI/CD" virava "cento e um cê dê" e
// "AWS" virava a palavra "aus". A coach põe as frases em inglês entre aspas (prompt.ts), mas também
// repete a pergunta em inglês sem aspas e usa termos técnicos soltos.

export type Lang = 'pt' | 'en';
export interface Segment {
  lang: Lang;
  text: string;
}

/** Palavras do português que nunca devem virar inglês (inclui as curtas mais comuns). */
const PT_WORDS = new Set(
  `o os e é de da das dos em na nas nos um uma uns umas que quê com sem por para pra pro pelo pela pelos
  pelas se te lhe eu tu ele ela eles elas nós você vocês seu sua seus suas meu minha meus minhas mas mais
  como quando onde porque porquê sobre isso isto esse essa esses essas este esta estes estas aquele aquela
  aqui ali agora depois antes bem muito muita muitos muitas pouco pouca não sim ou já só também foi ser
  era são está estão estou ter tem têm tinha vai vou vamos tente tentar fale falar diga dizer pode posso
  podemos usar conte contar frase frases resposta respostas pergunta perguntas exemplo ideia então
  assim ainda até cada todo toda todos todas tudo nada outro outra outros outras mesmo mesma qual quais
  quem entre desde ao aos à às num numa dele dela nele nela lá cá oi olá obrigado obrigada calma inglês
  português certo ótimo ótima boa bom de novo uma vez sempre nunca depois ela ele fez faz fazer foi
  respire fundo comece começar fala falou falando projeto projetos empresa vaga trabalho equipe pessoas
  ano anos mês dia dias hora horas tempo parte jeito forma lembre lembrar pense pensar responda responder
  curta curtas curto curtos devagar calma pressa sua seu`
    .split(/\s+/)
    .filter(Boolean),
);

/**
 * Palavras que existem nas duas línguas (ou que o português usa como empréstimo com pronúncia
 * própria): não decidem nada sozinhas. "time" é equipe em português; "a", "do", "no", "me", "as" são
 * palavras portuguesas comuns.
 */
const AMBIGUOUS = new Set(
  `a as do no me time real final total normal legal ideal social data come more sale grave use for
  hospital animal local global plural natural cultural digital mental moral`.split(/\s+/).filter(Boolean),
);

/** Palavras inglesas comuns em entrevistas e nas frases-modelo da coach. */
const EN_WORDS = new Set(
  `i i'm i've i'd i'll you you're you've you'd your yours he she it it's its we we're we've they they're
  my our their him her us them the an and or but so of to in on at for with from by about is are was were
  be been being am does did done have has had can can't could would should will won't may might must not
  don't doesn't didn't isn't aren't wasn't yes what what's why how who when where which that that's this
  these those there here very really more most much many some any all just also only well good great
  thank thanks please sorry hi hello okay tell talk say said know think want like work working worked job
  role team company experience project projects interested because feel love strength strengths weakness
  weaknesses yourself myself background years year current currently previous last next first give
  example describe challenge challenging problem solution skills learn learned learning lead led manage
  managed build built developer engineer engineering software position opportunity salary expectations
  question questions answer again slowly repeat mean understand let let's go going get make made take see
  look looking into out up over then than now new one two three after before while during between
  responsible responsibilities achievement achievements goal goals improve improved result results
  hire hiring interview interviewer recruiter call meeting excited passionate motivated career growth
  share tell walk through day typical biggest proud mistake handle handled conflict deadline deadlines
  customer customers client clients product products sure`
    .split(/\s+/)
    .filter(Boolean),
);

/**
 * Termos técnicos lidos em inglês mesmo sozinhos numa frase em português. O valor (quando há) é a
 * grafia mandada ao espeak em inglês, ex.: "Node.js" → "Node J S" (o espeak leria "node dot j s").
 */
const TECH: Record<string, string> = {
  react: 'React',
  'react.js': 'React J S',
  'node.js': 'Node J S',
  'next.js': 'Next J S',
  'vue.js': 'View J S',
  vue: 'View',
  node: 'Node',
  javascript: 'JavaScript',
  typescript: 'TypeScript',
  python: 'Python',
  kotlin: 'Kotlin',
  swift: 'Swift',
  flutter: 'Flutter',
  golang: 'Go lang',
  rust: 'Rust',
  angular: 'Angular',
  spring: 'Spring',
  boot: 'Boot',
  django: 'Django',
  rails: 'Rails',
  kubernetes: 'Kubernetes',
  docker: 'Docker',
  terraform: 'Terraform',
  jenkins: 'Jenkins',
  linux: 'Linux',
  redis: 'Redis',
  postgres: 'Postgres',
  postgresql: 'Postgres Q L',
  mongodb: 'Mongo D B',
  graphql: 'Graph Q L',
  github: 'GitHub',
  gitlab: 'GitLab',
  git: 'Git',
  json: 'Jason',
  deploy: 'deploy',
  deploys: 'deploys',
  deployment: 'deployment',
  feedback: 'feedback',
  feedbacks: 'feedbacks',
  pipeline: 'pipeline',
  pipelines: 'pipelines',
  frontend: 'front end',
  'front-end': 'front end',
  backend: 'back end',
  'back-end': 'back end',
  fullstack: 'full stack',
  'full-stack': 'full stack',
  framework: 'framework',
  frameworks: 'frameworks',
  cloud: 'cloud',
  software: 'software',
  startup: 'startup',
  startups: 'startups',
  meeting: 'meeting',
  meetings: 'meetings',
  stakeholder: 'stakeholder',
  stakeholders: 'stakeholders',
  standup: 'standup',
  daily: 'daily',
  sprint: 'sprint',
  sprints: 'sprints',
  scrum: 'scrum',
  agile: 'agile',
  devops: 'dev ops',
  microservices: 'microservices',
  serverless: 'serverless',
  mobile: 'mobile',
  online: 'online',
  email: 'email',
  'e-mail': 'email',
  bug: 'bug',
  bugs: 'bugs',
  debug: 'debug',
  commit: 'commit',
  merge: 'merge',
  review: 'review',
  dashboard: 'dashboard',
  insight: 'insight',
  insights: 'insights',
  skill: 'skill',
  skills: 'skills',
  'soft skills': 'soft skills',
  networking: 'networking',
  linkedin: 'LinkedIn',
  recruiter: 'recruiter',
  screening: 'screening',
  'follow-up': 'follow up',
  ok: 'okay',
  okay: 'okay',
  senior: 'senior',
  tech: 'tech',
  lead: 'lead',
  manager: 'manager',
  designer: 'designer',
  design: 'design',
  product: 'product',
  owner: 'owner',
  job: 'job',
};

/** Siglas brasileiras que se leem como palavra (em português). */
const PT_ACRONYM_WORDS = new Set(['ONU', 'ONG', 'ONGs', 'PIX', 'SUS', 'CEP', 'ENEM', 'SENAI', 'SEBRAE', 'DETRAN', 'PROCON']);

/** Siglas que se leem como palavra (em inglês), não letra a letra. */
const ACRONYM_WORDS: Record<string, string> = {
  JSON: 'Jason',
  REST: 'rest',
  CRUD: 'crud',
  SCRUM: 'scrum',
  OK: 'okay',
  NASA: 'NASA',
};

/** Nome das letras em português (o que um brasileiro diz ao soletrar uma sigla). */
const PT_LETTERS: Record<string, string> = {
  A: 'á', B: 'bê', C: 'cê', D: 'dê', E: 'é', F: 'éfe', G: 'gê', H: 'agá', I: 'i', J: 'jota', K: 'cá',
  L: 'éle', M: 'ême', N: 'êne', O: 'ó', P: 'pê', Q: 'quê', R: 'érre', S: 'ésse', T: 'tê', U: 'u',
  V: 'vê', W: 'dáblio', X: 'xis', Y: 'ípsilon', Z: 'zê',
};

/** Sigla: 2 a 6 maiúsculas (com dígitos no meio ou no fim: S3, EC2, B2B), com "s" de plural opcional. */
const ACRONYM = /^(?=[A-Z0-9]*[A-Z][A-Z0-9]*[A-Z0-9])[A-Z][A-Z0-9]{1,5}s?$/;

/** Palavra (com apóstrofo, ponto ou hífen internos: I'm, Node.js, front-end). */
const WORD_RE = /[\p{L}\p{N}]+(?:['’.\-][\p{L}\p{N}]+)*/gu;

const PT_DIACRITICS = /[ãõçáàâéêíóôúü]/i;
const PT_ENDINGS = /(?:ção|ções|ões|ão|mente|inho|inha|dade|dades)$/i;

/** Termo técnico lido em inglês mesmo sozinho (React, deploy, follow-up). */
export function isTechTerm(word: string): boolean {
  return word.toLowerCase() in TECH || word in ACRONYM_WORDS;
}

export function isAcronym(word: string): boolean {
  // "SIM", "NÃO" em maiúsculas (ênfase) continuam palavras.
  return ACRONYM.test(word) && !(word in ACRONYM_WORDS) && !PT_ACRONYM_WORDS.has(word) && !PT_WORDS.has(word.toLowerCase());
}

/**
 * Sigla soletrada. `pt`: nomes das letras em português ("CI" → "cê i"); `en`: letras separadas para o
 * espeak em inglês ("AWS" → "A W S"). Dígitos ficam como estão (o espeak os lê na língua do trecho).
 */
export function spellAcronym(word: string, lang: Lang): string {
  const plural = /[A-Z0-9]s$/.test(word);
  const core = plural ? word.slice(0, -1) : word;
  const parts = [...core].map((ch) => (lang === 'pt' ? (PT_LETTERS[ch] ?? ch) : ch));
  const out = parts.join(' ');
  return plural ? `${out}${lang === 'pt' ? 's' : "'s"}` : out;
}

type Kind = 'pt' | 'en' | 'en?' | 'tech' | 'neutral';

function classify(word: string): Kind {
  const w = word.replace(/’/g, "'");
  const lower = w.toLowerCase();
  if (isTechTerm(w)) return 'tech';
  if (AMBIGUOUS.has(lower)) return 'neutral';
  if (PT_WORDS.has(lower) || PT_DIACRITICS.test(w) || PT_ENDINGS.test(w)) return 'pt';
  if (EN_WORDS.has(lower)) return 'en';
  if (/^\p{N}+$/u.test(w) || isAcronym(w)) return 'neutral';
  // Cara de inglês: letras e grupos raros em palavras portuguesas, ou final em consoante que o
  // português não usa (o português termina em vogal, s, r, l, m, z ou x).
  if (/[wky]|th|sh|ck|oo|ee|ea/i.test(w) || /[bcdfgkptvw]$/i.test(w)) return 'en?';
  return 'neutral';
}

interface Tok {
  start: number;
  end: number;
  kind: Kind;
}

/** Trechos entre aspas ("...", “...”), com as aspas. */
function quotedRanges(text: string): [number, number][] {
  const out: [number, number][] = [];
  for (const m of text.matchAll(/"[^"]+"|“[^”]+”/g)) out.push([m.index, m.index + m[0].length]);
  return out;
}

/** Fronteiras de oração: o inglês de uma oração inglesa vai até elas. */
const CLAUSE_BREAK = /[.!?;:,"“”«»()\[\]—…]/;

interface Score {
  /** Palavras inglesas da lista comum + termos técnicos. */
  en: number;
  /** Palavras com cara de inglês, fora das listas. */
  weak: number;
  pt: number;
}
function score(toks: Tok[]): Score {
  return {
    en: toks.filter((t) => t.kind === 'en' || t.kind === 'tech').length,
    weak: toks.filter((t) => t.kind === 'en?').length,
    pt: toks.filter((t) => t.kind === 'pt').length,
  };
}
/** Uma oração (ou citação) é inglesa quando as palavras inglesas são maioria clara. */
const englishClause = (sc: Score) => sc.en >= 1 && sc.en + sc.weak / 2 >= 2 && sc.pt * 3 <= sc.en;
/** Uma oração curta sem português ("please", "Sure") colada a uma oração inglesa também é inglesa. */
const englishTail = (sc: Score) => sc.pt === 0 && sc.en + sc.weak >= 1;

/**
 * Corta o texto em trechos pt/en, na ordem. É inglês:
 * - uma citação entre aspas com mais palavras inglesas que portuguesas (aspas ficam no trecho pt);
 * - uma oração (entre pontuações) com maioria clara de palavras inglesas, inteira, mesmo com palavras
 *   neutras nas pontas ("can you tell me about a time?"), e orações curtas sem português coladas a ela
 *   por vírgula ("..., please?");
 * - numa oração mista, uma sequência sem palavras portuguesas com ao menos duas inglesas (uma da lista
 *   comum), sem as neutras das pontas;
 * - um termo técnico sozinho (React, deploy, Node.js).
 * Os trechos juntos reproduzem o texto inteiro.
 */
export function splitByLanguage(text: string): Segment[] {
  const toks: Tok[] = [];
  for (const m of text.matchAll(WORD_RE)) toks.push({ start: m.index, end: m.index + m[0].length, kind: classify(m[0]) });

  const en: [number, number][] = [];
  const taken = new Set<number>();
  const take = (idx: number[]) => {
    if (!idx.length) return;
    en.push([toks[idx[0]].start, toks[idx[idx.length - 1]].end]);
    for (const i of idx) taken.add(i);
  };
  const inRange = (a: number, b: number) => toks.map((_, i) => i).filter((i) => toks[i].start >= a && toks[i].end <= b);

  // 1. Citações.
  for (const [qs, qe] of quotedRanges(text)) {
    const idx = inRange(qs, qe);
    const sc = score(idx.map((i) => toks[i]));
    if (sc.en >= 1 && sc.en + sc.weak > sc.pt) {
      en.push([qs + 1, qe - 1]);
      for (const i of idx) taken.add(i);
    }
  }

  // 2. Orações: grupos de palavras entre pontuações, fora das citações já tomadas.
  const clauses: number[][] = [];
  let cur: number[] = [];
  for (let i = 0; i < toks.length; i++) {
    if (cur.length && CLAUSE_BREAK.test(text.slice(toks[i - 1].end, toks[i].start))) {
      clauses.push(cur);
      cur = [];
    }
    if (!taken.has(i)) cur.push(i);
    else if (cur.length) {
      clauses.push(cur);
      cur = [];
    }
  }
  if (cur.length) clauses.push(cur);
  const isEn = clauses.map((c) => englishClause(score(c.map((i) => toks[i]))));
  // Orações curtas sem português, coladas a uma inglesa por vírgula, vão junto.
  const commaGap = (a: number, b: number) =>
    /^[\s,]*$/.test(text.slice(toks[clauses[a][clauses[a].length - 1]].end, toks[clauses[b][0]].start));
  for (let pass = 0; pass < 2; pass++)
    for (let c = 0; c < clauses.length; c++) {
      if (isEn[c] || !englishTail(score(clauses[c].map((i) => toks[i])))) continue;
      if ((c > 0 && isEn[c - 1] && commaGap(c - 1, c)) || (c + 1 < clauses.length && isEn[c + 1] && commaGap(c, c + 1))) isEn[c] = true;
    }
  for (let c = 0; c < clauses.length; c++) {
    if (isEn[c]) {
      take(clauses[c]);
      continue;
    }
    // 3. Oração mista: sequências sem português.
    const cl = clauses[c];
    let i = 0;
    while (i < cl.length) {
      if (toks[cl[i]].kind === 'pt') {
        i++;
        continue;
      }
      let j = i;
      while (j < cl.length && toks[cl[j]].kind !== 'pt') j++;
      let a = i;
      let b = j - 1;
      while (a <= b && toks[cl[a]].kind === 'neutral') a++;
      while (b >= a && toks[cl[b]].kind === 'neutral') b--;
      if (a <= b) {
        const run = cl.slice(a, b + 1);
        // Precisa de uma palavra inglesa comum: só termos técnicos e neutras ("deploy no Kubernetes")
        // não fazem uma frase inglesa, e o "no" do meio é português.
        const common = run.filter((t) => toks[t].kind === 'en').length;
        const others = run.filter((t) => toks[t].kind === 'tech' || toks[t].kind === 'en?').length;
        if (common >= 1 && common + others >= 2) take(run);
        // 4. Termos técnicos sozinhos.
        else for (const t of run) if (toks[t].kind === 'tech') take([t]);
      }
      i = j;
    }
  }

  // Junta trechos ingleses separados só por espaço (ex.: "Spring Boot", dois termos técnicos) ou, dentro
  // de uma fala inglesa, por vírgula.
  en.sort((x, y) => x[0] - y[0]);
  const ranges: [number, number][] = [];
  for (const r of en) {
    const last = ranges[ranges.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else if (last && /^[\s,]*$/.test(text.slice(last[1], r[0])) && (text.slice(last[1], r[0]).trim() === '' || englishClauseAt(last, r))) last[1] = r[1];
    else ranges.push([r[0], r[1]]);
  }
  const segs: Segment[] = [];
  let pos = 0;
  for (const [s, e] of ranges) {
    if (s > pos) segs.push({ lang: 'pt', text: text.slice(pos, s) });
    segs.push({ lang: 'en', text: text.slice(s, e) });
    pos = e;
  }
  if (pos < text.length) segs.push({ lang: 'pt', text: text.slice(pos) });
  return segs;

  /** Dois trechos ingleses separados por vírgula se juntam quando os dois têm palavras inglesas comuns. */
  function englishClauseAt(a: [number, number], b: [number, number]): boolean {
    return score(inRange(a[0], a[1]).map((i) => toks[i])).en >= 1 && score(inRange(b[0], b[1]).map((i) => toks[i])).en >= 1;
  }
}

/**
 * Ajusta as palavras de um trecho para o espeak da língua dele: siglas soletradas (em pt, com o nome
 * das letras), termos técnicos com a grafia certa e a barra entre siglas ("CI/CD") vira espaço.
 */
export function normalizeForEspeak(text: string, lang: Lang): string {
  return text
    .replace(/(?<=\b[A-Z][A-Z0-9]*)\/(?=[A-Z][A-Z0-9]*\b)/g, ' ')
    .replace(WORD_RE, (w) => {
      if (w in ACRONYM_WORDS) return ACRONYM_WORDS[w];
      if (PT_ACRONYM_WORDS.has(w)) return w.toLowerCase();
      if (isAcronym(w)) return spellAcronym(w, lang);
      const tech = TECH[w.toLowerCase()];
      return lang === 'en' && tech ? tech : w;
    });
}
