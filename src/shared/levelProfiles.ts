// English level profiles (CEFR A1..C2): how the interviewer and the coach talk to a student of each
// level, and how the client plays the voice. The defaults live here; the admin can override a level
// (table `english_level_profiles`, screen "Perfis de nível"). A stored override is a full profile.
//
// - `interviewer`, `coach` and `expectedAnswer` go to the prompt, compiled into a few lines
//   (`compileLevelProfile`). Every value is from a closed list or a bounded number, so nothing free
//   reaches the prompt.
// - `client` never goes to the prompt: the browser applies it (Kokoro speed of the interviewer's voice).
// - Naming: `level` is the CEFR level; the coach's help ladder is `helpStep` (1..3).

import { CEFR_LEVELS, type CefrLevel } from './themes.ts';

export { CEFR_LEVELS, type CefrLevel };

export const VOCABULARY_LEVELS = ['basic', 'common', 'professional', 'native'] as const;
export const QUESTION_STYLES = ['one-short-question', 'natural'] as const;
export const ON_CONFUSION = ['repeat-then-simplify', 'rephrase', 'clarify-like-native'] as const;
export const COACH_LANGUAGES = ['pt', 'pt-with-en-examples', 'en'] as const;
export const COACH_STEP_IN = ['on-request', 'on-request-or-two-failed-tries'] as const;
/** Answer lengths the profile may ask for (a closed list: it reaches the prompt). */
export const ANSWER_SENTENCES = ['1-2', '2-3', '3-4', '4-6', '5-8', 'free'] as const;
/** Tenses the profile may list as expected (a closed list: it reaches the prompt). */
export const TENSES = [
  'present simple',
  'past simple',
  'present continuous',
  'future (going to / will)',
  'present perfect',
  'past continuous',
  'conditionals',
  'past perfect',
  'passive voice',
  'all tenses',
] as const;

/** Bounds of the numeric fields (server validation and the admin form use the same). */
export const LEVEL_LIMITS = Object.freeze({
  maxWordsPerSentence: { min: 4, max: 40 },
  followUpsPerQuestion: { min: 0, max: 2 },
  maxHelpStep: { min: 1, max: 3 },
  ttsSpeed: { min: 0.7, max: 1.2 },
});

export interface EnglishLevelProfile {
  level: CefrLevel;
  interviewer: {
    /** null = no limit. */
    maxWordsPerSentence: number | null;
    vocabulary: (typeof VOCABULARY_LEVELS)[number];
    idioms: boolean;
    phrasalVerbs: boolean;
    questionStyle: (typeof QUESTION_STYLES)[number];
    onConfusion: (typeof ON_CONFUSION)[number];
    followUpsPerQuestion: 0 | 1 | 2;
  };
  coach: {
    language: (typeof COACH_LANGUAGES)[number];
    /** Question 6 of the plan: A1/A2 also step in after 2 failed tries on the same question. */
    stepIn: (typeof COACH_STEP_IN)[number];
    maxHelpStep: 1 | 2 | 3;
    showExplanationsPt: boolean;
  };
  expectedAnswer: { sentences: (typeof ANSWER_SENTENCES)[number]; tenses: (typeof TENSES)[number][] };
  /** Applied by the browser, never sent to the prompt. */
  client: { ttsSpeed: number; captionsDefault: boolean };
}

/** The level of a student who never chose one (the old content was written for A1-A2). */
export const DEFAULT_ENGLISH_LEVEL: CefrLevel = 'A1';

const BASIC_TENSES: EnglishLevelProfile['expectedAnswer']['tenses'] = ['present simple', 'past simple'];

export const DEFAULT_LEVEL_PROFILES: Readonly<Record<CefrLevel, EnglishLevelProfile>> = Object.freeze({
  A1: {
    level: 'A1',
    interviewer: { maxWordsPerSentence: 8, vocabulary: 'basic', idioms: false, phrasalVerbs: false, questionStyle: 'one-short-question', onConfusion: 'repeat-then-simplify', followUpsPerQuestion: 1 },
    coach: { language: 'pt', stepIn: 'on-request-or-two-failed-tries', maxHelpStep: 3, showExplanationsPt: true },
    expectedAnswer: { sentences: '1-2', tenses: [...BASIC_TENSES] },
    client: { ttsSpeed: 0.85, captionsDefault: true },
  },
  A2: {
    level: 'A2',
    interviewer: { maxWordsPerSentence: 12, vocabulary: 'common', idioms: false, phrasalVerbs: false, questionStyle: 'one-short-question', onConfusion: 'repeat-then-simplify', followUpsPerQuestion: 1 },
    coach: { language: 'pt', stepIn: 'on-request-or-two-failed-tries', maxHelpStep: 3, showExplanationsPt: true },
    expectedAnswer: { sentences: '2-3', tenses: [...BASIC_TENSES, 'present continuous', 'future (going to / will)'] },
    client: { ttsSpeed: 0.9, captionsDefault: true },
  },
  B1: {
    level: 'B1',
    interviewer: { maxWordsPerSentence: 16, vocabulary: 'professional', idioms: false, phrasalVerbs: false, questionStyle: 'natural', onConfusion: 'rephrase', followUpsPerQuestion: 1 },
    coach: { language: 'pt-with-en-examples', stepIn: 'on-request', maxHelpStep: 2, showExplanationsPt: true },
    expectedAnswer: { sentences: '3-4', tenses: [...BASIC_TENSES, 'present continuous', 'future (going to / will)', 'present perfect'] },
    client: { ttsSpeed: 1, captionsDefault: true },
  },
  B2: {
    level: 'B2',
    interviewer: { maxWordsPerSentence: 22, vocabulary: 'professional', idioms: false, phrasalVerbs: true, questionStyle: 'natural', onConfusion: 'rephrase', followUpsPerQuestion: 2 },
    coach: { language: 'en', stepIn: 'on-request', maxHelpStep: 2, showExplanationsPt: false },
    expectedAnswer: { sentences: '4-6', tenses: [...BASIC_TENSES, 'present continuous', 'future (going to / will)', 'present perfect', 'past continuous', 'conditionals'] },
    client: { ttsSpeed: 1, captionsDefault: false },
  },
  C1: {
    level: 'C1',
    interviewer: { maxWordsPerSentence: null, vocabulary: 'native', idioms: true, phrasalVerbs: true, questionStyle: 'natural', onConfusion: 'clarify-like-native', followUpsPerQuestion: 2 },
    coach: { language: 'en', stepIn: 'on-request', maxHelpStep: 1, showExplanationsPt: false },
    expectedAnswer: { sentences: '5-8', tenses: ['all tenses'] },
    client: { ttsSpeed: 1, captionsDefault: false },
  },
  C2: {
    level: 'C2',
    interviewer: { maxWordsPerSentence: null, vocabulary: 'native', idioms: true, phrasalVerbs: true, questionStyle: 'natural', onConfusion: 'clarify-like-native', followUpsPerQuestion: 2 },
    coach: { language: 'en', stepIn: 'on-request', maxHelpStep: 1, showExplanationsPt: false },
    expectedAnswer: { sentences: 'free', tenses: ['all tenses'] },
    client: { ttsSpeed: 1, captionsDefault: false },
  },
} satisfies Record<CefrLevel, EnglishLevelProfile>);

export function isCefrLevel(v: unknown): v is CefrLevel {
  return typeof v === 'string' && (CEFR_LEVELS as readonly string[]).includes(v);
}

/** A deep copy of the default profile of `level`. */
export function defaultLevelProfile(level: CefrLevel): EnglishLevelProfile {
  return structuredClone(DEFAULT_LEVEL_PROFILES[level]) as EnglishLevelProfile;
}

/** The profile of `level`: the admin override if there is one, else the default. */
export function resolveLevelProfile(overrides: readonly EnglishLevelProfile[], level: CefrLevel): EnglishLevelProfile {
  const o = overrides.find((p) => p.level === level);
  return o ? (structuredClone(o) as EnglishLevelProfile) : defaultLevelProfile(level);
}

// ---------------------------------------------------------------------------------------------------
// Validation (server, before saving an override). Throws Error with a pt-BR message; returns a clean
// copy with only the known keys.

function fail(field: string, what: string): never {
  throw new Error(`Perfil de nível inválido: campo "${field}" ${what}.`);
}
function obj(v: unknown, field: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) fail(field, 'deve ser um objeto');
  return v as Record<string, unknown>;
}
function bool(v: unknown, field: string): boolean {
  if (typeof v !== 'boolean') fail(field, 'deve ser true ou false');
  return v;
}
function oneOf<T extends string>(v: unknown, field: string, list: readonly T[]): T {
  if (typeof v !== 'string' || !(list as readonly string[]).includes(v)) fail(field, `deve ser um de: ${list.join(', ')}`);
  return v as T;
}
function int(v: unknown, field: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) fail(field, `deve ser um inteiro de ${min} a ${max}`);
  return v;
}

export function validateLevelProfile(data: unknown): EnglishLevelProfile {
  const o = obj(data, 'perfil');
  const i = obj(o.interviewer, 'interviewer');
  const c = obj(o.coach, 'coach');
  const e = obj(o.expectedAnswer, 'expectedAnswer');
  const k = obj(o.client, 'client');
  const L = LEVEL_LIMITS;
  const maxWords = i.maxWordsPerSentence === null ? null : int(i.maxWordsPerSentence, 'interviewer.maxWordsPerSentence', L.maxWordsPerSentence.min, L.maxWordsPerSentence.max);
  if (!Array.isArray(e.tenses) || e.tenses.length === 0) fail('expectedAnswer.tenses', 'deve ser uma lista com ao menos 1 tempo verbal');
  const tenses = [...new Set(e.tenses.map((t, n) => oneOf(t, `expectedAnswer.tenses[${n}]`, TENSES)))];
  const speed = k.ttsSpeed;
  if (typeof speed !== 'number' || !Number.isFinite(speed) || speed < L.ttsSpeed.min || speed > L.ttsSpeed.max) {
    fail('client.ttsSpeed', `deve ser um número de ${L.ttsSpeed.min} a ${L.ttsSpeed.max}`);
  }
  return {
    level: oneOf(o.level, 'level', CEFR_LEVELS),
    interviewer: {
      maxWordsPerSentence: maxWords,
      vocabulary: oneOf(i.vocabulary, 'interviewer.vocabulary', VOCABULARY_LEVELS),
      idioms: bool(i.idioms, 'interviewer.idioms'),
      phrasalVerbs: bool(i.phrasalVerbs, 'interviewer.phrasalVerbs'),
      questionStyle: oneOf(i.questionStyle, 'interviewer.questionStyle', QUESTION_STYLES),
      onConfusion: oneOf(i.onConfusion, 'interviewer.onConfusion', ON_CONFUSION),
      followUpsPerQuestion: int(i.followUpsPerQuestion, 'interviewer.followUpsPerQuestion', L.followUpsPerQuestion.min, L.followUpsPerQuestion.max) as 0 | 1 | 2,
    },
    coach: {
      language: oneOf(c.language, 'coach.language', COACH_LANGUAGES),
      stepIn: oneOf(c.stepIn, 'coach.stepIn', COACH_STEP_IN),
      maxHelpStep: int(c.maxHelpStep, 'coach.maxHelpStep', L.maxHelpStep.min, L.maxHelpStep.max) as 1 | 2 | 3,
      showExplanationsPt: bool(c.showExplanationsPt, 'coach.showExplanationsPt'),
    },
    expectedAnswer: { sentences: oneOf(e.sentences, 'expectedAnswer.sentences', ANSWER_SENTENCES), tenses },
    client: { ttsSpeed: Math.round(speed * 100) / 100, captionsDefault: bool(k.captionsDefault, 'client.captionsDefault') },
  };
}

// ---------------------------------------------------------------------------------------------------
// Compilation for the prompt.

const VOCABULARY_TEXT: Record<EnglishLevelProfile['interviewer']['vocabulary'], string> = {
  basic: 'only basic, everyday words (the most common 1000 words); no jargon beyond the stack names',
  common: 'common words; simple work words are fine',
  professional: 'normal professional vocabulary',
  native: 'natural native-speaker vocabulary',
};
const CONFUSION_TEXT: Record<EnglishLevelProfile['interviewer']['onConfusion'], string> = {
  'repeat-then-simplify': 'repeat the question slowly; if it is still not clear, say it again with simpler words',
  rephrase: 'rephrase the question with other words',
  'clarify-like-native': 'clarify briefly, as you would with a native speaker',
};
const COACH_LANGUAGE_TEXT: Record<EnglishLevelProfile['coach']['language'], string> = {
  pt: 'Brazilian Portuguese; English words and example sentences go inside double quotes',
  'pt-with-en-examples': 'Brazilian Portuguese for the explanation, plus one or two full example sentences in English inside double quotes',
  en: 'simple English; switch to Brazilian Portuguese only if the candidate writes in Portuguese or asks for it',
};

/** Words for the reply-format line of the coach mode ("coach" (you speak ...)). */
export function coachLanguageName(p: EnglishLevelProfile): string {
  return p.coach.language === 'en' ? 'simple English; Portuguese only if the candidate asks' : 'Brazilian Portuguese';
}

/** Interview-mode sentence length for the reply format: "1 to 3 short, simple sentences" at A1. */
export function interviewSentenceHint(p: EnglishLevelProfile): string {
  const max = p.interviewer.maxWordsPerSentence;
  return max === null ? '1 to 4 natural sentences' : `1 to 3 sentences of at most ${max} words each`;
}

/**
 * The level profile as prompt lines (English, 6 to 8 lines). Only `interviewer`, `coach` and
 * `expectedAnswer` are used; `client` never goes to the prompt.
 */
export function compileLevelProfile(p: EnglishLevelProfile): string {
  const i = p.interviewer;
  const c = p.coach;
  const words = i.maxWordsPerSentence === null ? 'no length limit, speak naturally' : `at most ${i.maxWordsPerSentence} words per sentence`;
  const extras = [i.idioms ? 'idioms are fine' : 'no idioms', i.phrasalVerbs ? 'phrasal verbs are fine' : 'no phrasal verbs'].join(', ');
  const style = i.questionStyle === 'one-short-question' ? 'ONE short, direct question per turn' : 'one question per turn, phrased naturally';
  const followUps = i.followUpsPerQuestion === 0 ? 'no follow-up questions' : `at most ${i.followUpsPerQuestion} short follow-up${i.followUpsPerQuestion > 1 ? 's' : ''} per block, based on the answer`;
  const stepIn =
    c.stepIn === 'on-request'
      ? 'only when the candidate asks for help or writes mostly in Portuguese; never on your own'
      : 'when the candidate asks for help or writes mostly in Portuguese, AND ALSO on your own after 2 failed tries on the same question (see "Coach mode")';
  const help = c.maxHelpStep === 1 ? 'help step 1 only' : `help steps 1 to ${c.maxHelpStep}`;
  const sentences = p.expectedAnswer.sentences === 'free' ? 'no length target' : `${p.expectedAnswer.sentences} sentences`;
  return [
    `- Candidate level: ${p.level} (CEFR).`,
    `- Your English: ${words}; ${VOCABULARY_TEXT[i.vocabulary]}; ${extras}.`,
    `- Questions: ${style}; ${followUps}.`,
    `- If the candidate does not understand: ${CONFUSION_TEXT[i.onConfusion]}.`,
    `- Expected answers at this level: ${sentences}, using ${p.expectedAnswer.tenses.join(', ')}. Do not expect more; note in hidden_notes what goes beyond or falls short.`,
    `- Coach language: ${COACH_LANGUAGE_TEXT[c.language]}.`,
    `- Coach steps in: ${stepIn}. Coach may use ${help}${c.showExplanationsPt ? '; short grammar explanations in Portuguese are welcome' : '; no grammar explanations in Portuguese'}.`,
  ].join('\n');
}

/** A short stable hash of a profile (for the session snapshot of S5). FNV-1a over the canonical JSON. */
export function levelProfileHash(p: EnglishLevelProfile): string {
  const s = JSON.stringify(validateLevelProfile(p));
  let h = 0x811c9dc5;
  for (let n = 0; n < s.length; n++) {
    h ^= s.charCodeAt(n);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}
