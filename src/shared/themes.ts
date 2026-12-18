// Interview themes ("roteiros" in the old YAML): the shared core of a theme, the per-level support
// packs, the global libraries (grammar points, survival phrases) and the practice companies.
//
// Pure module (no I/O): the server validates everything that is stored with these functions, and the
// converter in src/core/interview/themeConvert.ts turns the old YAML into these records.
//
// Naming: `level` is always the CEFR level of the student (A1..C2). The coach's help ladder is the
// "help step" (1-3), never "level".

import { RESERVED_THEME_IDS } from './jobTargets.ts';

export const CEFR_LEVELS = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'] as const;
export type CefrLevel = (typeof CEFR_LEVELS)[number];

export const THEME_KINDS = ['screening', 'behavioral', 'technical', 'closing', 'custom'] as const;
export type ThemeKind = (typeof THEME_KINDS)[number];

export const THEME_STATUSES = ['draft', 'published'] as const;
export type ThemeStatus = (typeof THEME_STATUSES)[number];

/** `par`: a short story told as Problem, Action, Result (a lighter STAR). */
export const ANSWER_FRAMEWORKS = ['star', 'par', 'direct-detail-link', 'definition-example-tradeoff', 'free'] as const;
export type AnswerFramework = (typeof ANSWER_FRAMEWORKS)[number];

export const STAR_STEPS = ['S', 'T', 'A', 'R'] as const;
export type StarStep = (typeof STAR_STEPS)[number];

export const HINT_TIMINGS = ['immediate', 'after-attempt'] as const;
export type HintTiming = (typeof HINT_TIMINGS)[number];

/**
 * Old ids that still open a theme. `mock-rapido-a1` was the only "roteiro" before themes existed:
 * sessions, links and the client may still send it.
 */
export const THEME_ALIASES: Readonly<Record<string, string>> = Object.freeze({ 'mock-rapido-a1': 'screening-call' });

/** Canonical place of each kind in a real interview (plan, section 7). `custom` runs before the closing. */
export const THEME_KIND_ORDER: Readonly<Record<ThemeKind, number>> = Object.freeze({
  screening: 0,
  behavioral: 1,
  technical: 2,
  custom: 3,
  closing: 4,
});

/** The list in the canonical interview order (stable: same kind keeps the given order). A copy. */
export function orderThemesByKind<T extends { kind: ThemeKind }>(list: readonly T[]): T[] {
  return list
    .map((t, i) => ({ t, i }))
    .sort((a, b) => THEME_KIND_ORDER[a.t.kind] - THEME_KIND_ORDER[b.t.kind] || a.i - b.i)
    .map((x) => x.t);
}

/** The theme id for an id that may be an alias. */
export function resolveThemeId(id: string): string {
  return Object.hasOwn(THEME_ALIASES, id) ? THEME_ALIASES[id] : id;
}

export interface ThemeQuestion {
  id: string;
  text: string;
  variations: string[];
  followUps: string[];
  /** What the question really asks (one line, Portuguese). Optional: the old YAML has none. */
  intentPt?: string;
  goodAnswer?: { mustHave: string[]; avoid: string[]; lengthHint: string };
  /** Grammar/behaviour check ids (grammar library) to note in hidden_notes. */
  checks: string[];
}

export interface ThemeBlock {
  /** Unique inside the theme; in a session it becomes `${themeId}/${blockId}` (multi-theme, later). */
  id: string;
  title: string;
  /** What the block evaluates. */
  purpose: string;
  answerFramework?: AnswerFramework;
  /** Grammar library ids (the block's grammar focus). */
  grammarPointIds: string[];
  /** The interviewer picks one per session. */
  questions: ThemeQuestion[];
  /** Final block of a screening: wait for the candidate's question. */
  waitsForCandidateQuestion?: boolean;
}

/**
 * Prompt rules that still carry the level written in the text (old YAML). Transitional: stage S2
 * replaces them with the compiled English level profile. Kept on the theme so the prompt stays
 * exactly as it was until then.
 */
export interface LegacyPromptRules {
  /** Free text level label, e.g. "A1-A2". */
  levelLabel: string;
  /** Interviewer rules (Portuguese). */
  interviewer: string[];
  coach: {
    language: string;
    helpSteps: { step: number; action: string }[];
    rule: string;
  };
}

export interface Theme {
  /** kebab-case, e.g. 'screening-call'. */
  id: string;
  title: string;
  summary: string;
  kind: ThemeKind;
  status: ThemeStatus;
  /** Goes up on every publication; a session records the version it used. */
  version: number;
  durationHintMin: number;
  /** Interviewer role and tone for this theme (the name and avatar come from the cast). */
  interviewer?: { role: string; tone?: string };
  /** Cold attempt before any help (optional). */
  warmUp?: ThemeQuestion;
  /** In interview order. */
  blocks: ThemeBlock[];
  /** Report checklist. */
  selfCheck: string[];
  /** Only a label of where the structure came from, never its text. */
  sourceLabel?: string;
  legacyRules?: LegacyPromptRules;
}

export interface LevelFrame {
  blockId: string;
  step?: StarStep;
  /** Sentence frame for the follow-up rather than the main question. */
  forFollowUp?: boolean;
  template: string;
  /** Options per slot (slot name → options). May be empty when the vocabulary is listed apart. */
  slots: Record<string, string[]>;
}

export interface ThemeLevelPack {
  themeId: string;
  /** Applies to this level and above, up to the next pack. */
  level: CefrLevel;
  hintTiming: HintTiming;
  frames: LevelFrame[];
  vocabulary: { term: string; glossPt?: string; category: string; blockId?: string }[];
  commonMistakes: { wrong: string; right: string; explanationPt?: string }[];
  explanationsPt: { blockId?: string; text: string }[];
  /** For the coach only; the interviewer never says them. `blockId` absent = the whole theme (a dialogue). */
  modelAnswers: { blockId?: string; text: string; starTags?: boolean }[];
  questionOverrides?: { questionId: string; simplerText: string }[];
}

/** Grammar library entry: a grammar focus (what tense to use when) or a check (what to note). */
export interface GrammarPoint {
  id: string;
  kind: 'focus' | 'check';
  /** When to use it (focus) or what is checked (check). Portuguese. */
  rule: string;
  examples: string[];
  wrong: string[];
  right: string[];
  /** e.g. base form → past form. A list (not a map): jsonb does not keep key order. */
  pairs?: { from: string; to: string }[];
  /** STAR sentence templates. */
  templates?: Partial<Record<StarStep, string>>;
  explanationPt?: string;
  minLevel?: CefrLevel;
}

/** Survival kit entry: an expression to use (not a help request) or a behaviour to avoid. */
export interface SurvivalPhrase {
  id: string;
  kind: 'use' | 'avoid';
  phrases: string[];
  /** Meaning in Portuguese (use). */
  glossPt?: string;
  /** How the interviewer reacts (use). */
  interviewerReaction?: string;
  /** Guidance in Portuguese (avoid). */
  guidancePt?: string;
  /** Effect the app applies, e.g. slowing down the voice. */
  appEffect?: string;
}

export interface PracticeCompany {
  id: string;
  name: string;
  sector: string;
  description: string;
  /** The open role. */
  role: string;
  stack: string[];
  team: string;
  isDefault: boolean;
}

/** Everything one old YAML "roteiro" turns into. */
export interface ThemeBundle {
  theme: Theme;
  packs: ThemeLevelPack[];
  company: PracticeCompany;
}

/** The global libraries (the old content/shared files). */
export interface ThemeLibraries {
  grammarPoints: GrammarPoint[];
  survivalPhrases: SurvivalPhrase[];
}

// ---------------------------------------------------------------------------
// Validation. Every function returns a clean copy (unknown keys dropped) or throws an Error with a
// Portuguese message naming the field.

export const THEME_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Ids the app uses for itself (`RESERVED_THEME_IDS`, src/shared/jobTargets.ts: the job virtual theme and
 * the closing of a multi-theme call). Refused when a theme is CREATED (theme editor, content import);
 * `validateTheme` does not refuse them, so stored data and the virtual theme still read.
 */
export function isReservedThemeId(id: string): boolean {
  return RESERVED_THEME_IDS.includes(id);
}
const ITEM_ID_RE = /^[a-z0-9]+(?:[_-][a-z0-9]+)*$/;
const MAX_TEXT = 2000;
const MAX_LIST = 200;

class Checker {
  private readonly where: string;
  constructor(where: string) {
    this.where = where;
  }

  fail(field: string, why: string): never {
    throw new Error(`${this.where}: campo "${field}" ${why}.`);
  }

  obj(v: unknown, field: string): Record<string, unknown> {
    if (!v || typeof v !== 'object' || Array.isArray(v)) this.fail(field, 'deve ser um objeto');
    return v as Record<string, unknown>;
  }

  str(v: unknown, field: string, { empty = false, max = MAX_TEXT } = {}): string {
    if (typeof v !== 'string') this.fail(field, 'deve ser texto');
    const s = v.trim();
    if (!empty && !s) this.fail(field, 'não pode ficar vazio');
    if (s.length > max) this.fail(field, `passa de ${max} caracteres`);
    return s;
  }

  optStr(v: unknown, field: string): string | undefined {
    return v === undefined || v === null ? undefined : this.str(v, field);
  }

  id(v: unknown, field: string, re = ITEM_ID_RE): string {
    const s = this.str(v, field, { max: 80 });
    if (!re.test(s)) this.fail(field, 'deve ter só letras minúsculas, números, "-" ou "_"');
    return s;
  }

  list<T>(v: unknown, field: string, each: (x: unknown, f: string) => T, { min = 0, max = MAX_LIST } = {}): T[] {
    if (v === undefined || v === null) {
      if (min > 0) this.fail(field, `precisa de pelo menos ${min} item`);
      return [];
    }
    if (!Array.isArray(v)) this.fail(field, 'deve ser uma lista');
    if (v.length < min) this.fail(field, `precisa de pelo menos ${min} item`);
    if (v.length > max) this.fail(field, `passa de ${max} itens`);
    return v.map((x, i) => each(x, `${field}[${i}]`));
  }

  strs(v: unknown, field: string, opts?: { min?: number; max?: number }): string[] {
    return this.list(v, field, (x, f) => this.str(x, f), opts);
  }

  oneOf<T extends string>(v: unknown, field: string, values: readonly T[]): T {
    if (typeof v !== 'string' || !(values as readonly string[]).includes(v)) this.fail(field, `deve ser um de: ${values.join(', ')}`);
    return v as T;
  }

  int(v: unknown, field: string, min: number, max: number): number {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) this.fail(field, `deve ser um inteiro de ${min} a ${max}`);
    return v;
  }

  bool(v: unknown, field: string): boolean {
    if (typeof v !== 'boolean') this.fail(field, 'deve ser true ou false');
    return v;
  }

  unique(ids: string[], field: string) {
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) this.fail(field, `tem o id "${id}" repetido`);
      seen.add(id);
    }
  }
}

function question(c: Checker, v: unknown, f: string): ThemeQuestion {
  const o = c.obj(v, f);
  const q: ThemeQuestion = {
    id: c.id(o.id, `${f}.id`),
    text: c.str(o.text, `${f}.text`),
    variations: c.strs(o.variations, `${f}.variations`),
    followUps: c.strs(o.followUps, `${f}.followUps`),
    checks: c.list(o.checks, `${f}.checks`, (x, ff) => c.id(x, ff)),
  };
  const intent = c.optStr(o.intentPt, `${f}.intentPt`);
  if (intent !== undefined) q.intentPt = intent;
  if (o.goodAnswer !== undefined && o.goodAnswer !== null) {
    const g = c.obj(o.goodAnswer, `${f}.goodAnswer`);
    q.goodAnswer = {
      mustHave: c.strs(g.mustHave, `${f}.goodAnswer.mustHave`),
      avoid: c.strs(g.avoid, `${f}.goodAnswer.avoid`),
      lengthHint: c.str(g.lengthHint ?? '', `${f}.goodAnswer.lengthHint`, { empty: true }),
    };
  }
  return q;
}

function block(c: Checker, v: unknown, f: string): ThemeBlock {
  const o = c.obj(v, f);
  const b: ThemeBlock = {
    id: c.id(o.id, `${f}.id`),
    title: c.str(o.title, `${f}.title`),
    purpose: c.str(o.purpose ?? '', `${f}.purpose`, { empty: true }),
    grammarPointIds: c.list(o.grammarPointIds, `${f}.grammarPointIds`, (x, ff) => c.id(x, ff)),
    questions: c.list(o.questions, `${f}.questions`, (x, ff) => question(c, x, ff), { min: 1 }),
  };
  if (o.answerFramework !== undefined && o.answerFramework !== null) b.answerFramework = c.oneOf(o.answerFramework, `${f}.answerFramework`, ANSWER_FRAMEWORKS);
  if (o.waitsForCandidateQuestion !== undefined) b.waitsForCandidateQuestion = c.bool(o.waitsForCandidateQuestion, `${f}.waitsForCandidateQuestion`);
  c.unique(b.questions.map((q) => q.id), `${f}.questions`);
  return b;
}

function legacyRules(c: Checker, v: unknown): LegacyPromptRules {
  const o = c.obj(v, 'legacyRules');
  const coach = c.obj(o.coach, 'legacyRules.coach');
  return {
    levelLabel: c.str(o.levelLabel, 'legacyRules.levelLabel', { max: 40 }),
    interviewer: c.strs(o.interviewer, 'legacyRules.interviewer'),
    coach: {
      language: c.str(coach.language, 'legacyRules.coach.language', { max: 20 }),
      helpSteps: c.list(coach.helpSteps, 'legacyRules.coach.helpSteps', (x, f) => {
        const s = c.obj(x, f);
        return { step: c.int(s.step, `${f}.step`, 1, 3), action: c.str(s.action, `${f}.action`) };
      }),
      rule: c.str(coach.rule, 'legacyRules.coach.rule'),
    },
  };
}

/** Validates a theme (the core). Throws with a Portuguese message. */
export function validateTheme(data: unknown): Theme {
  const c = new Checker('Tema inválido');
  const o = c.obj(data, 'tema');
  const t: Theme = {
    id: c.id(o.id, 'id', THEME_ID_RE),
    title: c.str(o.title, 'title', { max: 120 }),
    summary: c.str(o.summary ?? '', 'summary', { empty: true, max: 600 }),
    kind: c.oneOf(o.kind, 'kind', THEME_KINDS),
    status: c.oneOf(o.status, 'status', THEME_STATUSES),
    version: c.int(o.version, 'version', 1, 1_000_000),
    durationHintMin: c.int(o.durationHintMin, 'durationHintMin', 1, 60),
    blocks: c.list(o.blocks, 'blocks', (x, f) => block(c, x, f), { min: 1, max: 20 }),
    selfCheck: c.strs(o.selfCheck, 'selfCheck', { max: 20 }),
  };
  if (o.interviewer !== undefined && o.interviewer !== null) {
    const i = c.obj(o.interviewer, 'interviewer');
    t.interviewer = { role: c.str(i.role, 'interviewer.role', { max: 120 }) };
    const tone = c.optStr(i.tone, 'interviewer.tone');
    if (tone !== undefined) t.interviewer.tone = tone;
  }
  if (o.warmUp !== undefined && o.warmUp !== null) t.warmUp = question(c, o.warmUp, 'warmUp');
  const source = c.optStr(o.sourceLabel, 'sourceLabel');
  if (source !== undefined) t.sourceLabel = source;
  if (o.legacyRules !== undefined && o.legacyRules !== null) t.legacyRules = legacyRules(c, o.legacyRules);
  c.unique(t.blocks.map((b) => b.id), 'blocks');
  return t;
}

/** Validates a level pack. With `theme`, block and question ids must exist in it. */
export function validateLevelPack(data: unknown, theme?: Theme): ThemeLevelPack {
  const c = new Checker('Pacote de nível inválido');
  const o = c.obj(data, 'pacote');
  const blockIds = theme ? new Set(theme.blocks.map((b) => b.id)) : null;
  const questionIds = theme ? new Set(theme.blocks.flatMap((b) => b.questions.map((q) => q.id))) : null;
  const blockId = (v: unknown, f: string) => {
    const id = c.id(v, f);
    if (blockIds && !blockIds.has(id)) c.fail(f, `aponta para o bloco "${id}", que não existe no tema`);
    return id;
  };
  const p: ThemeLevelPack = {
    themeId: c.id(o.themeId, 'themeId', THEME_ID_RE),
    level: c.oneOf(o.level, 'level', CEFR_LEVELS),
    hintTiming: c.oneOf(o.hintTiming, 'hintTiming', HINT_TIMINGS),
    frames: c.list(o.frames, 'frames', (x, f) => {
      const fr = c.obj(x, f);
      const slots: Record<string, string[]> = {};
      for (const [k, opts] of Object.entries(c.obj(fr.slots ?? {}, `${f}.slots`))) slots[c.str(k, `${f}.slots`, { max: 60 })] = c.strs(opts, `${f}.slots.${k}`);
      const frame: LevelFrame = {
        blockId: blockId(fr.blockId, `${f}.blockId`),
        ...(fr.step !== undefined && fr.step !== null ? { step: c.oneOf(fr.step, `${f}.step`, STAR_STEPS) } : {}),
        ...(fr.forFollowUp !== undefined ? { forFollowUp: c.bool(fr.forFollowUp, `${f}.forFollowUp`) } : {}),
        template: c.str(fr.template, `${f}.template`),
        slots,
      };
      return frame;
    }, { max: 500 }),
    vocabulary: c.list(o.vocabulary, 'vocabulary', (x, f) => {
      const v = c.obj(x, f);
      const item: ThemeLevelPack['vocabulary'][number] = { term: c.str(v.term, `${f}.term`, { max: 200 }), category: c.str(v.category, `${f}.category`, { max: 60 }) };
      const gloss = c.optStr(v.glossPt, `${f}.glossPt`);
      if (gloss !== undefined) item.glossPt = gloss;
      if (v.blockId !== undefined && v.blockId !== null) item.blockId = blockId(v.blockId, `${f}.blockId`);
      return item;
    }, { max: 1000 }),
    commonMistakes: c.list(o.commonMistakes, 'commonMistakes', (x, f) => {
      const m = c.obj(x, f);
      const item: ThemeLevelPack['commonMistakes'][number] = { wrong: c.str(m.wrong, `${f}.wrong`), right: c.str(m.right, `${f}.right`) };
      const pt = c.optStr(m.explanationPt, `${f}.explanationPt`);
      if (pt !== undefined) item.explanationPt = pt;
      return item;
    }),
    explanationsPt: c.list(o.explanationsPt, 'explanationsPt', (x, f) => {
      const e = c.obj(x, f);
      return {
        ...(e.blockId !== undefined && e.blockId !== null ? { blockId: blockId(e.blockId, `${f}.blockId`) } : {}),
        text: c.str(e.text, `${f}.text`),
      };
    }),
    modelAnswers: c.list(o.modelAnswers, 'modelAnswers', (x, f) => {
      const m = c.obj(x, f);
      return {
        ...(m.blockId !== undefined && m.blockId !== null ? { blockId: blockId(m.blockId, `${f}.blockId`) } : {}),
        text: c.str(m.text, `${f}.text`, { max: 6000 }),
        ...(m.starTags !== undefined ? { starTags: c.bool(m.starTags, `${f}.starTags`) } : {}),
      };
    }),
  };
  if (o.questionOverrides !== undefined && o.questionOverrides !== null) {
    p.questionOverrides = c.list(o.questionOverrides, 'questionOverrides', (x, f) => {
      const q = c.obj(x, f);
      const id = c.id(q.questionId, `${f}.questionId`);
      if (questionIds && !questionIds.has(id)) c.fail(`${f}.questionId`, `aponta para a pergunta "${id}", que não existe no tema`);
      return { questionId: id, simplerText: c.str(q.simplerText, `${f}.simplerText`) };
    });
  }
  if (theme && p.themeId !== theme.id) c.fail('themeId', `deve ser "${theme.id}"`);
  return p;
}

/** Validates a grammar library entry. */
export function validateGrammarPoint(data: unknown): GrammarPoint {
  const c = new Checker('Ponto de gramática inválido');
  const o = c.obj(data, 'ponto');
  const g: GrammarPoint = {
    id: c.id(o.id, 'id'),
    kind: c.oneOf(o.kind, 'kind', ['focus', 'check'] as const),
    rule: c.str(o.rule, 'rule'),
    examples: c.strs(o.examples, 'examples'),
    wrong: c.strs(o.wrong, 'wrong'),
    right: c.strs(o.right, 'right'),
  };
  if (o.pairs !== undefined && o.pairs !== null) {
    g.pairs = c.list(o.pairs, 'pairs', (x, f) => {
      const p = c.obj(x, f);
      return { from: c.str(p.from, `${f}.from`, { max: 60 }), to: c.str(p.to, `${f}.to`, { max: 60 }) };
    });
  }
  if (o.templates !== undefined && o.templates !== null) {
    const t = c.obj(o.templates, 'templates');
    g.templates = {};
    for (const [k, v] of Object.entries(t)) g.templates[c.oneOf(k, 'templates', STAR_STEPS)] = c.str(v, `templates.${k}`);
  }
  const pt = c.optStr(o.explanationPt, 'explanationPt');
  if (pt !== undefined) g.explanationPt = pt;
  if (o.minLevel !== undefined && o.minLevel !== null) g.minLevel = c.oneOf(o.minLevel, 'minLevel', CEFR_LEVELS);
  return g;
}

/** Validates a survival kit entry. */
export function validateSurvivalPhrase(data: unknown): SurvivalPhrase {
  const c = new Checker('Expressão do kit inválida');
  const o = c.obj(data, 'expressão');
  const s: SurvivalPhrase = {
    id: c.id(o.id, 'id'),
    kind: c.oneOf(o.kind, 'kind', ['use', 'avoid'] as const),
    phrases: c.strs(o.phrases, 'phrases'),
  };
  for (const k of ['glossPt', 'interviewerReaction', 'guidancePt', 'appEffect'] as const) {
    const v = c.optStr(o[k], k);
    if (v !== undefined) s[k] = v;
  }
  if (s.kind === 'use' && s.phrases.length === 0) c.fail('phrases', 'precisa de pelo menos 1 item');
  return s;
}

/** Validates a practice company. */
export function validateCompany(data: unknown): PracticeCompany {
  const c = new Checker('Empresa inválida');
  const o = c.obj(data, 'empresa');
  return {
    id: c.id(o.id, 'id', THEME_ID_RE),
    name: c.str(o.name, 'name', { max: 120 }),
    sector: c.str(o.sector ?? '', 'sector', { empty: true, max: 120 }),
    description: c.str(o.description ?? '', 'description', { empty: true }),
    role: c.str(o.role ?? '', 'role', { empty: true, max: 200 }),
    stack: c.strs(o.stack, 'stack', { max: 40 }),
    team: c.str(o.team ?? '', 'team', { empty: true }),
    isDefault: o.isDefault === undefined ? false : c.bool(o.isDefault, 'isDefault'),
  };
}

/**
 * The pack that applies to a session of `level`: the one with the highest level ≤ `level`, or null
 * (the theme then runs with its core only).
 */
export function resolveLevelPack(packs: ThemeLevelPack[], level: CefrLevel): ThemeLevelPack | null {
  const at = CEFR_LEVELS.indexOf(level);
  let best: ThemeLevelPack | null = null;
  for (const p of packs) {
    const i = CEFR_LEVELS.indexOf(p.level);
    if (i <= at && (!best || i > CEFR_LEVELS.indexOf(best.level))) best = p;
  }
  return best;
}
