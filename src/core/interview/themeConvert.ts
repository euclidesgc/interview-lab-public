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

import {
  resolveLevelPack,
  STAR_STEPS,
  validateCompany,
  validateGrammarPoint,
  validateLevelPack,
  validateSurvivalPhrase,
  validateTheme,
  THEME_ALIASES,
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

const BLOCK_KEYS = ['id', 'titulo', 'pergunta', 'variacoes', 'followups', 'estrutura', 'chunks', 'chunks_followup', 'vocabulario', 'foco_gramatical', 'checagens', 'espera_pergunta_do_candidato'];
const ROTEIRO_KEYS = [
  'id', 'titulo', 'descricao', 'nivel', 'duracao_entrevista_min', 'entrevistador', 'empresa_ficticia',
  'regras_entrevistador', 'regras_coach', 'blocos', 'fase_feedback', 'fase_repeticao', 'exemplo_referencia',
];

function convertBlock(raw: unknown, i: number, pack: ThemeLevelPack): ThemeBlock {
  const where = `blocos[${i}]`;
  const b = obj(raw, where);
  onlyKeys(b, BLOCK_KEYS, where);
  const id = str(b.id, `${where}.id`);
  if (b.estrutura !== undefined && b.estrutura !== 'STAR') fail(`${where}.estrutura`, 'só "STAR" é conhecido.');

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

  const block: ThemeBlock = {
    id,
    title: str(b.titulo, `${where}.titulo`),
    purpose: '',
    grammarPointIds: strList(b.foco_gramatical, `${where}.foco_gramatical`),
    questions: [
      {
        id,
        text: str(b.pergunta, `${where}.pergunta`),
        variations: strList(b.variacoes, `${where}.variacoes`),
        followUps: strList(b.followups, `${where}.followups`),
        checks: strList(b.checagens, `${where}.checagens`),
      },
    ],
  };
  if (b.estrutura === 'STAR') block.answerFramework = 'star';
  if (b.espera_pergunta_do_candidato !== undefined) block.waitsForCandidateQuestion = b.espera_pergunta_do_candidato === true;
  return block;
}

/** One old YAML roteiro (already parsed) → theme + the A1 support pack + its fictional company. */
export function roteiroToBundle(data: unknown, opts: { sourceLabel?: string } = {}): ThemeBundle {
  const r = obj(data, 'roteiro');
  onlyKeys(r, ROTEIRO_KEYS, 'roteiro');
  const legacyId = str(r.id, 'id');
  const themeId = Object.entries(LEGACY_IDS).find(([from]) => from === legacyId)?.[1] ?? legacyId;

  const ent = obj(r.entrevistador, 'entrevistador');
  onlyKeys(ent, ['cargo', 'tom'], 'entrevistador');
  const emp = obj(r.empresa_ficticia, 'empresa_ficticia');
  onlyKeys(emp, ['nome', 'setor', 'descricao', 'vaga', 'stack_vaga', 'time'], 'empresa_ficticia');
  const coach = obj(r.regras_coach, 'regras_coach');
  onlyKeys(coach, ['idioma', 'ajuda_gradual', 'regra'], 'regras_coach');
  if (!Array.isArray(r.blocos)) fail('blocos', 'deveria ser uma lista.');

  const pack: ThemeLevelPack = {
    themeId,
    level: PACK_LEVEL,
    hintTiming: 'immediate',
    frames: [],
    vocabulary: [],
    commonMistakes: [],
    explanationsPt: [],
    modelAnswers: [],
  };
  const blocks = r.blocos.map((b, i) => convertBlock(b, i, pack));
  if (r.exemplo_referencia !== undefined) pack.modelAnswers.push({ text: str(r.exemplo_referencia, 'exemplo_referencia') });

  const theme: Theme = {
    id: themeId,
    title: str(r.titulo, 'titulo'),
    summary: typeof r.descricao === 'string' ? r.descricao : '',
    kind: 'screening',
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

  const name = str(emp.nome, 'empresa_ficticia.nome');
  const company: PracticeCompany = {
    id: kebab(name),
    name,
    sector: typeof emp.setor === 'string' ? emp.setor : '',
    description: typeof emp.descricao === 'string' ? emp.descricao : '',
    role: typeof emp.vaga === 'string' ? emp.vaga : '',
    stack: strList(emp.stack_vaga, 'empresa_ficticia.stack_vaga'),
    team: typeof emp.time === 'string' ? emp.time : '',
    isDefault: true,
  };

  const validTheme = validateTheme(theme);
  return { theme: validTheme, packs: [validateLevelPack(pack, validTheme)], company: validateCompany(company) };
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
    ...(b.answerFramework === 'star' ? { estrutura: 'STAR' } : {}),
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
