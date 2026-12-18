// Old YAML content ↔ themes. Pure functions (no I/O), used by the seed and by the loader.
//
//   roteiroToBundle     content/roteiros/*.yaml        → theme (core) + level pack + practice company
//   sharedToLibraries   content/shared/*.yaml          → grammar points + survival phrases
//   bundleToContent     theme + pack + company + libs  → the old `InterviewContent` shape
//
// `bundleToContent` is the exact inverse of the two converters: the interview prompt built from a
// stored theme is byte for byte the prompt built from the YAML (golden test in themeConvert.test.ts).
// Stage S2 replaces the level rules and stage S5 the prompt itself; until then the prompt is the same.
//
// The converters refuse unknown keys, so nothing in a YAML file is dropped without notice. The two
// exceptions are `fase_feedback` and `fase_repeticao`: the app never used them and they never went to
// the prompt.
//
// Optional keys for the built-in content (none of them is in mock-rapido-a1.yaml, so its golden prompt
// is unchanged; the authoring guide is content/roteiros/README.md):
//   tipo                 theme kind (screening, behavioral, technical, closing, custom); default screening
//   nivel_pacote         CEFR level of the support pack built from the blocks; default A1
//   pacotes              more support packs, one per CEFR level (chunks, vocabulary... per block)
//   erros_comuns         common mistakes of the base pack
//   empresa_ficticia     optional when the seed gives a company (exactly one built-in file declares it)
//   blocos[].proposito, intencao, explicacao, resposta_modelo, pergunta_simples
//   blocos[].estrutura   STAR, PAR, direct-detail-link, definition-example-tradeoff or free

import {
  ANSWER_FRAMEWORKS,
  isReservedThemeId,
  resolveLevelPack,
  STAR_STEPS,
  validateCompany,
  validateGrammarPoint,
  validateLevelPack,
  validateSurvivalPhrase,
  validateTheme,
  THEME_ALIASES,
  CEFR_LEVELS,
  THEME_KINDS,
  type AnswerFramework,
  type CefrLevel,
  type GrammarPoint,
  type LevelFrame,
  type PracticeCompany,
  type StarStep,
  type SurvivalPhrase,
  type Theme,
  type ThemeBlock,
  type ThemeBundle,
  type ThemeLevelPack,
  type ThemeLibraries,
} from '../../shared/themes.ts';
import type { Roteiro, RoteiroBloco } from './content';

type Obj = Record<string, unknown>;

/** Theme id for an old roteiro id (the reverse of the alias table). */
const LEGACY_IDS: Record<string, string> = Object.fromEntries(Object.entries(THEME_ALIASES));

/** The level a converted roteiro's support pack is for: the lowest level in its free-text `nivel`. */
const PACK_LEVEL: CefrLevel = 'A1';

function fail(where: string, why: string): never {
  throw new Error(`Conversão do conteúdo (${where}): ${why}`);
}

function obj(v: unknown, where: string): Obj {
  if (!v || typeof v !== 'object' || Array.isArray(v)) fail(where, 'deveria ser um objeto.');
  return v as Obj;
}

function onlyKeys(o: Obj, known: string[], where: string) {
  for (const k of Object.keys(o)) if (!known.includes(k)) fail(where, `campo desconhecido "${k}".`);
}

function strList(v: unknown, where: string): string[] {
  if (v === undefined || v === null) return [];
  if (typeof v === 'string') return [v];
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) fail(where, 'deveria ser uma lista de textos.');
  return v as string[];
}

function str(v: unknown, where: string): string {
  if (typeof v !== 'string') fail(where, 'deveria ser texto.');
  return v;
}

function kebab(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/** Keys of a block that go to a support pack (the base one, or one of `pacotes[].blocos`). */
const PACK_BLOCK_KEYS = ['chunks', 'chunks_followup', 'vocabulario', 'explicacao', 'resposta_modelo', 'pergunta_simples'];
const BLOCK_KEYS = [
  'id', 'titulo', 'proposito', 'pergunta', 'intencao', 'variacoes', 'followups', 'estrutura', ...PACK_BLOCK_KEYS,
  'foco_gramatical', 'checagens', 'espera_pergunta_do_candidato',
];
const ROTEIRO_KEYS = [
  'id', 'titulo', 'descricao', 'tipo', 'nivel', 'nivel_pacote', 'duracao_entrevista_min', 'entrevistador', 'empresa_ficticia',
  'regras_entrevistador', 'regras_coach', 'blocos', 'erros_comuns', 'pacotes', 'fase_feedback', 'fase_repeticao', 'exemplo_referencia',
];
const PACK_KEYS = ['nivel', 'blocos', 'erros_comuns', 'exemplo_referencia'];

/** `estrutura` of a block → the theme's answer framework: STAR, PAR or a framework id as is. */
const FRAMEWORKS: Record<string, AnswerFramework> = {
  STAR: 'star',
  PAR: 'par',
  ...Object.fromEntries(ANSWER_FRAMEWORKS.filter((f) => f !== 'star' && f !== 'par').map((f) => [f, f])),
};
/** The inverse, for the prompt: `estrutura` as the YAML writes it. */
const ESTRUTURA: Partial<Record<AnswerFramework, string>> = Object.fromEntries(Object.entries(FRAMEWORKS).map(([k, v]) => [v, k]));

function cefr(v: unknown, where: string): CefrLevel {
  if (typeof v !== 'string' || !(CEFR_LEVELS as readonly string[]).includes(v)) fail(where, `deveria ser um nível de ${CEFR_LEVELS.join(', ')}.`);
  return v as CefrLevel;
}

function emptyPack(themeId: string, level: CefrLevel): ThemeLevelPack {
  return { themeId, level, hintTiming: 'immediate', frames: [], vocabulary: [], commonMistakes: [], explanationsPt: [], modelAnswers: [] };
}

/** `erros_comuns` (a list of { errado, certo, explicacao? }) into a pack. */
function addMistakes(v: unknown, where: string, pack: ThemeLevelPack) {
  if (v === undefined) return;
  if (!Array.isArray(v)) fail(where, 'deveria ser uma lista.');
  v.forEach((x, i) => {
    const m = obj(x, `${where}[${i}]`);
    onlyKeys(m, ['errado', 'certo', 'explicacao'], `${where}[${i}]`);
    pack.commonMistakes.push({
      wrong: str(m.errado, `${where}[${i}].errado`),
      right: str(m.certo, `${where}[${i}].certo`),
      ...(m.explicacao !== undefined ? { explanationPt: str(m.explicacao, `${where}[${i}].explicacao`) } : {}),
    });
  });
}

/** The pack fields of one block (chunks, vocabulary, explanation, model answer, simpler question). */
function addBlockSupport(b: Obj, id: string, where: string, pack: ThemeLevelPack) {
  // Sentence frames: a list, or a map S/T/A/R → frame (STAR).
  const frames: LevelFrame[] = [];
  if (Array.isArray(b.chunks)) {
    for (const t of strList(b.chunks, `${where}.chunks`)) frames.push({ blockId: id, template: t, slots: {} });
  } else if (b.chunks !== undefined) {
    const map = obj(b.chunks, `${where}.chunks`);
    for (const [step, t] of Object.entries(map)) {
      if (!(STAR_STEPS as readonly string[]).includes(step)) fail(`${where}.chunks`, `etapa "${step}" desconhecida.`);
      frames.push({ blockId: id, step: step as StarStep, template: str(t, `${where}.chunks.${step}`), slots: {} });
    }
  }
  for (const t of strList(b.chunks_followup, `${where}.chunks_followup`)) frames.push({ blockId: id, forFollowUp: true, template: t, slots: {} });
  pack.frames.push(...frames);

  if (b.vocabulario !== undefined) {
    for (const [category, terms] of Object.entries(obj(b.vocabulario, `${where}.vocabulario`))) {
      for (const term of strList(terms, `${where}.vocabulario.${category}`)) pack.vocabulary.push({ term, category, blockId: id });
    }
  }
  if (b.explicacao !== undefined) pack.explanationsPt.push({ blockId: id, text: str(b.explicacao, `${where}.explicacao`) });
  if (b.resposta_modelo !== undefined) pack.modelAnswers.push({ blockId: id, text: str(b.resposta_modelo, `${where}.resposta_modelo`) });
  if (b.pergunta_simples !== undefined) {
    (pack.questionOverrides ??= []).push({ questionId: id, simplerText: str(b.pergunta_simples, `${where}.pergunta_simples`) });
  }
}

function convertBlock(raw: unknown, i: number, pack: ThemeLevelPack): ThemeBlock {
  const where = `blocos[${i}]`;
  const b = obj(raw, where);
  onlyKeys(b, BLOCK_KEYS, where);
  const id = str(b.id, `${where}.id`);
  if (b.estrutura !== undefined && !(typeof b.estrutura === 'string' && Object.hasOwn(FRAMEWORKS, b.estrutura))) {
    fail(`${where}.estrutura`, `deveria ser um de: ${Object.keys(FRAMEWORKS).join(', ')}.`);
  }
  if (b.estrutura === 'PAR' && b.chunks !== undefined && !Array.isArray(b.chunks)) fail(`${where}.chunks`, 'num bloco PAR deveria ser uma lista.');
  addBlockSupport(b, id, where, pack);

  const question: ThemeBlock['questions'][number] = {
    id,
    text: str(b.pergunta, `${where}.pergunta`),
    variations: strList(b.variacoes, `${where}.variacoes`),
    followUps: strList(b.followups, `${where}.followups`),
    checks: strList(b.checagens, `${where}.checagens`),
  };
  if (b.intencao !== undefined) question.intentPt = str(b.intencao, `${where}.intencao`);
  const block: ThemeBlock = {
    id,
    title: str(b.titulo, `${where}.titulo`),
    purpose: b.proposito === undefined ? '' : str(b.proposito, `${where}.proposito`),
    grammarPointIds: strList(b.foco_gramatical, `${where}.foco_gramatical`),
    questions: [question],
  };
  if (typeof b.estrutura === 'string') block.answerFramework = FRAMEWORKS[b.estrutura];
  if (b.espera_pergunta_do_candidato !== undefined) block.waitsForCandidateQuestion = b.espera_pergunta_do_candidato === true;
  return block;
}

/** `pacotes[i]`: one more support pack (another CEFR level) for blocks that already exist. */
function convertExtraPack(raw: unknown, i: number, themeId: string, blockIds: Set<string>): ThemeLevelPack {
  const where = `pacotes[${i}]`;
  const p = obj(raw, where);
  onlyKeys(p, PACK_KEYS, where);
  const pack = emptyPack(themeId, cefr(p.nivel, `${where}.nivel`));
  if (p.blocos !== undefined && !Array.isArray(p.blocos)) fail(`${where}.blocos`, 'deveria ser uma lista.');
  (Array.isArray(p.blocos) ? p.blocos : []).forEach((x, j) => {
    const w = `${where}.blocos[${j}]`;
    const b = obj(x, w);
    onlyKeys(b, ['id', ...PACK_BLOCK_KEYS], w);
    const id = str(b.id, `${w}.id`);
    if (!blockIds.has(id)) fail(`${w}.id`, `o bloco "${id}" não existe no roteiro.`);
    addBlockSupport(b, id, w, pack);
  });
  addMistakes(p.erros_comuns, `${where}.erros_comuns`, pack);
  if (p.exemplo_referencia !== undefined) pack.modelAnswers.push({ text: str(p.exemplo_referencia, `${where}.exemplo_referencia`) });
  return pack;
}

/**
 * One YAML roteiro (already parsed) → theme + its support packs + its fictional company. Without
 * `empresa_ficticia` the roteiro takes `opts.company` (the seed gives the one company of the built-in
 * content; see readContentSeed in src/server/themeContent.ts).
 */
export function roteiroToBundle(data: unknown, opts: { sourceLabel?: string; company?: PracticeCompany } = {}): ThemeBundle {
  const r = obj(data, 'roteiro');
  onlyKeys(r, ROTEIRO_KEYS, 'roteiro');
  const legacyId = str(r.id, 'id');
  const themeId = Object.entries(LEGACY_IDS).find(([from]) => from === legacyId)?.[1] ?? legacyId;
  if (r.tipo !== undefined && !(typeof r.tipo === 'string' && (THEME_KINDS as readonly string[]).includes(r.tipo))) {
    fail('tipo', `deveria ser um de: ${THEME_KINDS.join(', ')}.`);
  }

  const ent = obj(r.entrevistador, 'entrevistador');
  onlyKeys(ent, ['cargo', 'tom'], 'entrevistador');
  if (r.empresa_ficticia === undefined && !opts.company) fail('empresa_ficticia', 'falta (e nenhuma empresa padrão foi dada).');
  const emp = r.empresa_ficticia === undefined ? null : obj(r.empresa_ficticia, 'empresa_ficticia');
  if (emp) onlyKeys(emp, ['nome', 'setor', 'descricao', 'vaga', 'stack_vaga', 'time'], 'empresa_ficticia');
  const coach = obj(r.regras_coach, 'regras_coach');
  onlyKeys(coach, ['idioma', 'ajuda_gradual', 'regra'], 'regras_coach');
  if (!Array.isArray(r.blocos)) fail('blocos', 'deveria ser uma lista.');

  const pack = emptyPack(themeId, r.nivel_pacote === undefined ? PACK_LEVEL : cefr(r.nivel_pacote, 'nivel_pacote'));
  const blocks = r.blocos.map((b, i) => convertBlock(b, i, pack));
  addMistakes(r.erros_comuns, 'erros_comuns', pack);
  if (r.exemplo_referencia !== undefined) pack.modelAnswers.push({ text: str(r.exemplo_referencia, 'exemplo_referencia') });
  if (r.pacotes !== undefined && !Array.isArray(r.pacotes)) fail('pacotes', 'deveria ser uma lista.');
  const blockIds = new Set(blocks.map((b) => b.id));
  const packs = [pack, ...(Array.isArray(r.pacotes) ? r.pacotes : []).map((p, i) => convertExtraPack(p, i, themeId, blockIds))];
  const levels = packs.map((p) => p.level);
  const repeated = levels.find((l, i) => levels.indexOf(l) !== i);
  if (repeated) fail('pacotes', `o nível ${repeated} aparece duas vezes (nivel_pacote e pacotes[].nivel devem ser diferentes).`);

  const theme: Theme = {
    id: themeId,
    title: str(r.titulo, 'titulo'),
    summary: typeof r.descricao === 'string' ? r.descricao : '',
    kind: (r.tipo as Theme['kind'] | undefined) ?? 'screening',
    status: 'published',
    version: 1,
    durationHintMin: typeof r.duracao_entrevista_min === 'number' ? r.duracao_entrevista_min : 6,
    interviewer: { role: str(ent.cargo, 'entrevistador.cargo'), ...(typeof ent.tom === 'string' ? { tone: ent.tom } : {}) },
    blocks,
    selfCheck: [],
    ...(opts.sourceLabel ? { sourceLabel: opts.sourceLabel } : {}),
    legacyRules: {
      levelLabel: str(r.nivel, 'nivel'),
      interviewer: strList(r.regras_entrevistador, 'regras_entrevistador'),
      coach: {
        language: str(coach.idioma, 'regras_coach.idioma'),
        helpSteps: (Array.isArray(coach.ajuda_gradual) ? coach.ajuda_gradual : []).map((x, i) => {
          const s = obj(x, `regras_coach.ajuda_gradual[${i}]`);
          onlyKeys(s, ['nivel', 'acao'], `regras_coach.ajuda_gradual[${i}]`);
          return { step: s.nivel as number, action: str(s.acao, `regras_coach.ajuda_gradual[${i}].acao`) };
        }),
        rule: str(coach.regra, 'regras_coach.regra'),
      },
    },
  };

  const company: PracticeCompany = emp
    ? {
        id: kebab(str(emp.nome, 'empresa_ficticia.nome')),
        name: str(emp.nome, 'empresa_ficticia.nome'),
        sector: typeof emp.setor === 'string' ? emp.setor : '',
        description: typeof emp.descricao === 'string' ? emp.descricao : '',
        role: typeof emp.vaga === 'string' ? emp.vaga : '',
        stack: strList(emp.stack_vaga, 'empresa_ficticia.stack_vaga'),
        team: typeof emp.time === 'string' ? emp.time : '',
        isDefault: true,
      }
    : opts.company!;

  const validTheme = validateTheme(theme);
  return { theme: validTheme, packs: packs.map((p) => validateLevelPack(p, validTheme)), company: validateCompany(company) };
}

/**
 * Every built-in roteiro (file name + parsed YAML, in seed order) → bundles. The practice company is
 * global (a call uses the default one), so exactly one roteiro declares `empresa_ficticia` and the
 * others take it. Throws (pt-BR, naming the file) on a bad file, a repeated or reserved theme id, or a
 * broken company rule.
 */
export function roteirosToBundles(files: readonly { file: string; data: unknown }[]): ThemeBundle[] {
  const declares = files.filter((x) => x.data && typeof x.data === 'object' && 'empresa_ficticia' in x.data);
  if (declares.length !== 1) {
    throw new Error(
      `Conteúdo inicial: exatamente um roteiro declara empresa_ficticia (a empresa de prática); hoje: ${declares.map((x) => x.file).join(', ') || 'nenhum'}.`,
    );
  }
  const convert = (x: { file: string; data: unknown }, company?: PracticeCompany): ThemeBundle => {
    try {
      return roteiroToBundle(x.data, company ? { company } : {});
    } catch (e) {
      throw new Error(`${x.file}: ${(e as Error).message}`, { cause: e });
    }
  };
  const { company } = convert(declares[0]);
  const bundles = files.map((x) => convert(x, company));
  const seen = new Map<string, string>();
  files.forEach((x, i) => {
    const id = bundles[i].theme.id;
    if (isReservedThemeId(id)) throw new Error(`Conteúdo inicial: ${x.file} usa o id reservado "${id}".`);
    if (seen.has(id)) throw new Error(`Conteúdo inicial: o tema "${id}" aparece em ${seen.get(id)} e em ${x.file}.`);
    seen.set(id, x.file);
  });
  return bundles;
}

/** content/shared: kit-sobrevivencia.yaml and regras-gramaticais.yaml (already parsed) → libraries. */
export function sharedToLibraries(kitData: unknown, grammarData: unknown): ThemeLibraries {
  const kit = obj(kitData, 'kit');
  onlyKeys(kit, ['expressoes', 'evitar'], 'kit');
  const survivalPhrases: SurvivalPhrase[] = [];
  (Array.isArray(kit.expressoes) ? kit.expressoes : []).forEach((x, i) => {
    const where = `kit.expressoes[${i}]`;
    const e = obj(x, where);
    onlyKeys(e, ['id', 'exemplos', 'significado', 'reacao_entrevistador', 'efeito_no_app'], where);
    survivalPhrases.push(
      validateSurvivalPhrase({
        id: e.id,
        kind: 'use',
        phrases: strList(e.exemplos, `${where}.exemplos`),
        glossPt: e.significado,
        interviewerReaction: e.reacao_entrevistador,
        appEffect: e.efeito_no_app,
      }),
    );
  });
  (Array.isArray(kit.evitar) ? kit.evitar : []).forEach((x, i) => {
    const where = `kit.evitar[${i}]`;
    const e = obj(x, where);
    onlyKeys(e, ['id', 'exemplos', 'orientacao'], where);
    survivalPhrases.push(validateSurvivalPhrase({ id: e.id, kind: 'avoid', phrases: strList(e.exemplos, `${where}.exemplos`), guidancePt: e.orientacao }));
  });

  const gram = obj(grammarData, 'gramatica');
  onlyKeys(gram, ['focos', 'checagens'], 'gramatica');
  const grammarPoints: GrammarPoint[] = [];
  for (const [id, x] of Object.entries(obj(gram.focos ?? {}, 'gramatica.focos'))) {
    const where = `gramatica.focos.${id}`;
    const f = obj(x, where);
    onlyKeys(f, ['quando', 'exemplos'], where);
    grammarPoints.push(validateGrammarPoint({ id, kind: 'focus', rule: f.quando, examples: strList(f.exemplos, `${where}.exemplos`), wrong: [], right: [] }));
  }
  for (const [id, x] of Object.entries(obj(gram.checagens ?? {}, 'gramatica.checagens'))) {
    const where = `gramatica.checagens.${id}`;
    const c = obj(x, where);
    onlyKeys(c, ['descricao', 'errado', 'certo', 'exemplos', 'pares', 'moldes'], where);
    grammarPoints.push(
      validateGrammarPoint({
        id,
        kind: 'check',
        rule: c.descricao,
        examples: strList(c.exemplos, `${where}.exemplos`),
        wrong: strList(c.errado, `${where}.errado`),
        right: strList(c.certo, `${where}.certo`),
        ...(c.pares !== undefined ? { pairs: Object.entries(obj(c.pares, `${where}.pares`)).map(([from, to]) => ({ from, to })) } : {}),
        ...(c.moldes !== undefined ? { templates: c.moldes } : {}),
      }),
    );
  }
  return { grammarPoints, survivalPhrases };
}

// ---------------------------------------------------------------------------
// Inverse: back to the old shapes the prompt is built from. Key order follows the YAML files (the
// prompt dumps these objects as YAML), so the objects are built field by field, never spread from a
// stored record (Postgres jsonb does not keep key order).

/** Survival phrases + grammar points → the old `kit` and `gramatica` objects. */
export function librariesToLegacy(libs: ThemeLibraries): { kit: unknown; gramatica: unknown } {
  const expressoes = libs.survivalPhrases
    .filter((s) => s.kind === 'use')
    .map((s) => ({
      id: s.id,
      exemplos: [...s.phrases],
      ...(s.glossPt !== undefined ? { significado: s.glossPt } : {}),
      ...(s.interviewerReaction !== undefined ? { reacao_entrevistador: s.interviewerReaction } : {}),
      ...(s.appEffect !== undefined ? { efeito_no_app: s.appEffect } : {}),
    }));
  const evitar = libs.survivalPhrases
    .filter((s) => s.kind === 'avoid')
    .map((s) => ({
      id: s.id,
      ...(s.phrases.length ? { exemplos: [...s.phrases] } : {}),
      ...(s.guidancePt !== undefined ? { orientacao: s.guidancePt } : {}),
    }));
  const focos: Obj = {};
  const checagens: Obj = {};
  for (const g of libs.grammarPoints) {
    if (g.kind === 'focus') {
      focos[g.id] = { quando: g.rule, ...(g.examples.length ? { exemplos: [...g.examples] } : {}) };
      continue;
    }
    const templates = g.templates;
    checagens[g.id] = {
      descricao: g.rule,
      ...(g.wrong.length ? { errado: [...g.wrong] } : {}),
      ...(g.right.length ? { certo: [...g.right] } : {}),
      ...(g.examples.length ? { exemplos: [...g.examples] } : {}),
      ...(g.pairs ? { pares: Object.fromEntries(g.pairs.map((p) => [p.from, p.to])) } : {}),
      ...(templates ? { moldes: Object.fromEntries(STAR_STEPS.filter((s) => templates[s] !== undefined).map((s) => [s, templates[s]])) } : {}),
    };
  }
  return { kit: { expressoes, evitar }, gramatica: { focos, checagens } };
}

function blockToLegacy(b: ThemeBlock, pack: ThemeLevelPack | null): RoteiroBloco {
  const q = b.questions[0];
  const frames = pack ? pack.frames.filter((f) => f.blockId === b.id) : [];
  const main = frames.filter((f) => !f.forFollowUp);
  const follow = frames.filter((f) => f.forFollowUp);
  const star = main.length > 0 && main.every((f) => f.step);
  const vocab: Record<string, string[]> = {};
  for (const v of pack ? pack.vocabulary.filter((x) => x.blockId === b.id) : []) (vocab[v.category] ??= []).push(v.term);
  return {
    id: b.id,
    titulo: b.title,
    pergunta: q.text,
    variacoes: [...q.variations],
    followups: [...q.followUps],
    ...(b.answerFramework !== undefined ? { estrutura: ESTRUTURA[b.answerFramework] } : {}),
    chunks: star
      ? Object.fromEntries(STAR_STEPS.flatMap((s) => main.filter((f) => f.step === s).map((f) => [s, f.template])))
      : main.map((f) => f.template),
    ...(follow.length ? { chunks_followup: follow.map((f) => f.template) } : {}),
    vocabulario: vocab,
    foco_gramatical: b.grammarPointIds[0],
    checagens: [...q.checks],
    ...(b.waitsForCandidateQuestion !== undefined ? { espera_pergunta_do_candidato: b.waitsForCandidateQuestion } : {}),
  };
}

/** The company as the old `empresa_ficticia` object. */
export function companyToLegacy(c: PracticeCompany): Roteiro['empresa_ficticia'] {
  return { nome: c.name, setor: c.sector, descricao: c.description, vaga: c.role, stack_vaga: [...c.stack], time: c.team };
}

/**
 * Theme + its packs + company + libraries → what the interview engine and the prompt read today.
 * `level` picks the support pack (the highest one ≤ level).
 */
export function bundleToContent(
  bundle: ThemeBundle,
  libs: ThemeLibraries,
  level: CefrLevel = PACK_LEVEL,
): { roteiro: Roteiro; kit: unknown; gramatica: unknown } {
  const { theme: t, company } = bundle;
  const pack = resolveLevelPack(bundle.packs, level);
  const rules = t.legacyRules;
  const dialogue = pack?.modelAnswers.find((m) => m.blockId === undefined);
  const roteiro: Roteiro = {
    id: t.id,
    titulo: t.title,
    descricao: t.summary,
    nivel: rules?.levelLabel ?? level,
    duracao_entrevista_min: t.durationHintMin,
    entrevistador: { cargo: t.interviewer?.role ?? 'Recruiter', ...(t.interviewer?.tone !== undefined ? { tom: t.interviewer.tone } : {}) },
    empresa_ficticia: companyToLegacy(company),
    regras_entrevistador: [...(rules?.interviewer ?? [])],
    regras_coach: rules
      ? { idioma: rules.coach.language, ajuda_gradual: rules.coach.helpSteps.map((s) => ({ nivel: s.step, acao: s.action })), regra: rules.coach.rule }
      : {},
    blocos: t.blocks.map((b) => blockToLegacy(b, pack)),
    ...(dialogue ? { exemplo_referencia: dialogue.text } : {}),
  };
  return { roteiro, ...librariesToLegacy(libs) };
}
