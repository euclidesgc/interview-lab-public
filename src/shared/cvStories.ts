// Drafting the candidate card stories from the CV (content import target `cv`).
//
// The student's own Claude reads the CV Markdown (and the LinkedIn Markdown, if saved) as untrusted
// data and proposes STAR stories in the card's shape (`StarStory` without the id: the app picks ids).
// The student reviews and edits each proposed story, chooses which ones to save, and, when the card is
// full, chooses explicitly which existing stories each one replaces. Nothing is overwritten silently.
//
// Pure module (no I/O): the server validates with it and the review screen can run the same checks.

import { cleanDocumentText, stripProtocolTags } from './studentDocuments.ts';
import type { StarStory } from './types';

/** The card holds at most 4 stories (src/core/profile.ts MAX_STORIES). */
export const MAX_CARD_STORIES = 4;
/** A draft proposes 1 to 4 stories. */
export const MAX_CV_DRAFT_STORIES = 4;
export const MAX_STORY_TITLE_CHARS = 120;
/** Each of S, T, A and R (the profile's text limit). */
export const MAX_STORY_PART_CHARS = 600;

const STORY_ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/** Delimiter labels of the `cv` brief (BEGIN/END UNTRUSTED <label> <nonce>); the fake agent reads them too. */
export const CV_BRIEF_LABELS = { cv: 'CV TEXT', linkedin: 'LINKEDIN TEXT', student: 'STUDENT DATA' } as const;
/** The task phrase that marks a `cv` brief (distinct from the `job` brief). */
export const CV_BRIEF_TASK = 'draft STAR stories for the candidate card from the student\'s CV';

const STAR_KEYS = ['S', 'T', 'A', 'R'] as const;
const STORY_KEYS = ['title', ...STAR_KEYS] as const;

/** One proposed story: the card's StarStory without the id. */
export type CvStoryDraft = Omit<StarStory, 'id'>;

/** What the agent writes for a `cv` import. */
export interface CvDraft {
  stories: CvStoryDraft[];
}

/**
 * The `apply` body of a `cv` import: `draft` carries only the stories the student chose (edited);
 * `replaceStoryIds` the existing card stories they chose to remove to make room. Never implicit.
 */
export interface CvApplyBody {
  draft: CvDraft;
  replaceStoryIds?: string[];
}

function record(v: unknown, field: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`Histórias inválidas: campo "${field}" deve ser um objeto.`);
  return v as Record<string, unknown>;
}

function part(v: unknown, field: string, max: number, oneLine: boolean): string {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw new Error(`Histórias inválidas: campo "${field}" deve ser texto.`);
  let s = stripProtocolTags(cleanDocumentText(v));
  s = (oneLine ? s.replace(/\s+/g, ' ') : s).trim();
  if (s.length > max) throw new Error(`Histórias inválidas: campo "${field}" passa de ${max} caracteres.`);
  return s;
}

/**
 * Validates a `cv` draft strictly (unknown keys refused, at any depth). Every story needs a title and
 * at least one STAR part. Throws with a pt-BR message naming the field.
 */
export function validateCvDraft(data: unknown): CvDraft {
  const o = record(data, 'draft');
  const extra = Object.keys(o).filter((k) => k !== 'stories' && o[k] !== undefined && o[k] !== null);
  if (extra.length) throw new Error(`Histórias inválidas: campo "${extra[0]}" não existe no modelo.`);
  if (!Array.isArray(o.stories)) throw new Error('Histórias inválidas: campo "stories" deve ser uma lista.');
  if (o.stories.length < 1) throw new Error('Histórias inválidas: proponha pelo menos uma história.');
  if (o.stories.length > MAX_CV_DRAFT_STORIES) throw new Error(`Histórias inválidas: no máximo ${MAX_CV_DRAFT_STORIES} histórias.`);
  const stories = o.stories.map((x, i): CvStoryDraft => {
    const s = record(x, `stories[${i}]`);
    const unknown = Object.keys(s).filter((k) => !(STORY_KEYS as readonly string[]).includes(k) && s[k] !== undefined && s[k] !== null);
    if (unknown.length) throw new Error(`Histórias inválidas: campo "stories[${i}].${unknown[0]}" não existe no modelo.`);
    const story: CvStoryDraft = {
      title: part(s.title, `stories[${i}].title`, MAX_STORY_TITLE_CHARS, true),
      S: part(s.S, `stories[${i}].S`, MAX_STORY_PART_CHARS, false),
      T: part(s.T, `stories[${i}].T`, MAX_STORY_PART_CHARS, false),
      A: part(s.A, `stories[${i}].A`, MAX_STORY_PART_CHARS, false),
      R: part(s.R, `stories[${i}].R`, MAX_STORY_PART_CHARS, false),
    };
    if (!story.title) throw new Error(`Histórias inválidas: campo "stories[${i}].title" não pode ficar vazio.`);
    if (STAR_KEYS.every((k) => !story[k])) throw new Error(`Histórias inválidas: a história "stories[${i}]" não tem nenhuma parte STAR.`);
    return story;
  });
  return { stories };
}

/** pt-BR notes for the review screen: STAR parts left empty, titles that repeat a card story. */
export function cvDraftWarnings(draft: CvDraft, existing: readonly StarStory[]): string[] {
  const out: string[] = [];
  const titles = new Set(existing.map((s) => s.title.trim().toLowerCase()).filter(Boolean));
  draft.stories.forEach((s, i) => {
    const empty = STAR_KEYS.filter((k) => !s[k]);
    if (empty.length) out.push(`História ${i + 1} ("${s.title}"): sem ${empty.join(', ')}. Complete na revisão.`);
    if (titles.has(s.title.trim().toLowerCase())) out.push(`História ${i + 1} ("${s.title}"): o cartão já tem uma história com esse título.`);
  });
  return out;
}

/** The next free `story-N` ids, numbered above every id in `taken` (so a removed id is never reused). */
export function freshStoryIds(taken: readonly string[], count: number): string[] {
  let max = 0;
  for (const id of taken) {
    const m = /^story-(\d+)$/.exec(id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  const used = new Set(taken);
  const out: string[] = [];
  for (let n = max + 1; out.length < count; n++) if (!used.has(`story-${n}`)) out.push(`story-${n}`);
  return out;
}

/**
 * The card after saving: the existing stories (minus the ones the student chose to replace, in their
 * order) followed by the chosen ones with fresh ids. Throws (pt-BR) when a replace id is not in the
 * card or the card would pass MAX_CARD_STORIES.
 */
export function mergeCvStories(existing: readonly StarStory[], chosen: readonly CvStoryDraft[], replaceStoryIds: readonly string[] = []): StarStory[] {
  const have = new Set(existing.map((s) => s.id));
  for (const id of replaceStoryIds) {
    if (typeof id !== 'string' || !STORY_ID_RE.test(id) || !have.has(id)) throw new Error(`Histórias inválidas: a história "${String(id)}" não está no seu cartão.`);
  }
  if (!chosen.length) throw new Error('Histórias inválidas: escolha pelo menos uma história para salvar.');
  const remove = new Set(replaceStoryIds);
  const kept = existing.filter((s) => !remove.has(s.id));
  if (kept.length + chosen.length > MAX_CARD_STORIES) {
    throw new Error(
      `O cartão comporta ${MAX_CARD_STORIES} histórias: ele tem ${kept.length} e você escolheu ${chosen.length}. Escolha quais histórias do cartão serão substituídas ou salve menos histórias.`,
    );
  }
  const ids = freshStoryIds(existing.map((s) => s.id), chosen.length);
  return [...kept.map((s) => ({ ...s })), ...chosen.map((s, i) => ({ id: ids[i], ...s }))];
}
