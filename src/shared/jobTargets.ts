// Job targets (plan, sections 3.3, 4.6, 5 and 7): a job posting the student pasted, its requirements and
// the cross-reference with the student's CV (`matchNotes`), drafted by the student's own Claude through
// the content-drafting flow (target "job", src/shared/contentImports.ts) or edited by hand.
//
// In an interview a job target does two things:
// - the start of the session gets a short job section (title, company, requirement ids, match notes),
//   always as untrusted data (`untrustedBlock`): the posting is text from outside;
// - the virtual theme "Requisitos da vaga" (id `JOB_THEME_ID`, kind technical) can be picked in the
//   Lobby: the SERVER picks 2 or 3 requirements (`pickJobRequirements`), each becomes a block
//   `job/<requirementId>`, and the agent only phrases the questions. The pack of each block carries the
//   candidate stories linked to that requirement (`JobMatchNote.storyIds`).
//
// The posting Markdown never reaches a prompt whole (plan, section 5.5).
//
// Pure module (no I/O): the server, the storages and the browser use it.

import { cleanDocumentText, utf8Bytes } from './studentDocuments.ts';
import type { Theme, ThemeBlock } from './themes.ts';

/** Id of the virtual theme in the Lobby, in `themeIds` and as the prefix of its blocks (`job/req-1`). */
export const JOB_THEME_ID = 'job';
/** Theme ids no stored theme may use: `job` is the virtual theme, `closing` the last part of a multi-theme call. */
export const RESERVED_THEME_IDS: readonly string[] = [JOB_THEME_ID, 'closing'];
export const JOB_THEME_TITLE = 'Requisitos da vaga';
/** Default minutes of the virtual theme. */
export const JOB_THEME_MINUTES = 6;
/** Requirements the virtual theme asks about (the server picks them). */
export const JOB_THEME_MIN_REQUIREMENTS = 2;
export const JOB_THEME_MAX_REQUIREMENTS = 3;

export const MAX_JOB_TARGETS = 20;
export const MAX_JOB_MARKDOWN_BYTES = 30 * 1024;
export const MAX_JOB_REQUIREMENTS = 20;
export const MAX_REQUIREMENT_CHARS = 200;
export const MAX_EVIDENCE_CHARS = 400;
export const MAX_JOB_TITLE_CHARS = 120;
export const MAX_JOB_COMPANY_CHARS = 120;

/** Requirement ids: `req-1`, `req-2`… (lowercase, digits, `-`/`_`; they become block ids). */
export const REQUIREMENT_ID_RE = /^[a-z0-9]+(?:[_-][a-z0-9]+)*$/;
/** Candidate story ids (src/core/profile.ts): `story-1`… */
const STORY_ID_RE = /^[a-z0-9]+(?:[_-][a-z0-9]+)*$/;

export type RequirementKind = 'must' | 'nice';

export interface JobRequirement {
  id: string;
  text: string;
  kind: RequirementKind;
}

/** The cross-reference of one requirement with the CV. */
export interface JobMatchNote {
  requirementId: string;
  /** What in the CV shows the requirement (paraphrased). Empty when there is none. */
  evidence: string;
  /** What is missing, if anything. */
  gap?: string;
  /** Candidate card stories (`StarStory.id`) that fit this requirement: the coach's step 3 uses them. */
  storyIds: string[];
}

/**
 * Who the interviewer speaks for (plan, question 7): the real company of the posting, with a
 * "simulação" notice on screen, or the fictional practice company.
 */
export type JobCompanyMode = 'real' | 'fictional';

export interface JobTarget {
  /** uuid. */
  id: string;
  userId: string;
  title: string;
  company: string;
  companyMode: JobCompanyMode;
  /** The posting as pasted (editable Markdown, ≤ 30 KB). Untrusted. */
  markdown: string;
  requirements: JobRequirement[];
  matchNotes: JobMatchNote[];
  archived: boolean;
  createdAt: string;
  updatedAt: string;
}

/** What the screen sends (create or replace). */
export type JobTargetInput = Pick<JobTarget, 'title' | 'company' | 'companyMode' | 'markdown' | 'requirements' | 'matchNotes' | 'archived'>;

/** What the Lobby lists (`LobbyOptions.jobs`): no Markdown. */
export interface LobbyJob {
  id: string;
  title: string;
  company: string;
  companyMode: JobCompanyMode;
  requirements: number;
  must: number;
  /** Requirements with a match note. */
  matched: number;
}

export function lobbyJobOf(j: JobTarget): LobbyJob {
  return {
    id: j.id,
    title: j.title,
    company: j.company,
    companyMode: j.companyMode,
    requirements: j.requirements.length,
    must: j.requirements.filter((r) => r.kind === 'must').length,
    matched: j.matchNotes.length,
  };
}

// ---------------------------------------------------------------------------
// Validation (both storages and the API). Throws with a pt-BR message naming the field; never repeats
// the posting text.

function oneLine(v: unknown, field: string, max: number, { empty = false } = {}): string {
  if (typeof v !== 'string') throw new Error(`Vaga inválida: campo "${field}" deve ser texto.`);
  const s = cleanDocumentText(v).replace(/\s+/g, ' ').trim();
  if (!empty && !s) throw new Error(`Vaga inválida: campo "${field}" não pode ficar vazio.`);
  if (s.length > max) throw new Error(`Vaga inválida: campo "${field}" passa de ${max} caracteres.`);
  return s;
}

function list(v: unknown, field: string, max: number): unknown[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new Error(`Vaga inválida: campo "${field}" deve ser uma lista.`);
  if (v.length > max) throw new Error(`Vaga inválida: campo "${field}" passa de ${max} itens.`);
  return v;
}

function record(v: unknown, field: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`Vaga inválida: campo "${field}" deve ser um objeto.`);
  return v as Record<string, unknown>;
}

/** Requirements: ids unique and valid, text one line ≤ 200, kind must|nice. */
export function validateRequirements(v: unknown, field = 'requirements'): JobRequirement[] {
  const seen = new Set<string>();
  return list(v, field, MAX_JOB_REQUIREMENTS).map((x, i) => {
    const o = record(x, `${field}[${i}]`);
    const id = oneLine(o.id, `${field}[${i}].id`, 40);
    if (!REQUIREMENT_ID_RE.test(id)) throw new Error(`Vaga inválida: campo "${field}[${i}].id" deve ter só letras minúsculas, números, "-" ou "_".`);
    if (seen.has(id)) throw new Error(`Vaga inválida: campo "${field}[${i}].id" repete o id "${id}".`);
    seen.add(id);
    if (o.kind !== 'must' && o.kind !== 'nice') throw new Error(`Vaga inválida: campo "${field}[${i}].kind" deve ser "must" ou "nice".`);
    return { id, text: oneLine(o.text, `${field}[${i}].text`, MAX_REQUIREMENT_CHARS), kind: o.kind };
  });
}

/** Match notes: one per requirement at most, pointing to an existing requirement. */
export function validateMatchNotes(v: unknown, requirements: readonly JobRequirement[], field = 'matchNotes'): JobMatchNote[] {
  const ids = new Set(requirements.map((r) => r.id));
  const seen = new Set<string>();
  return list(v, field, MAX_JOB_REQUIREMENTS).map((x, i) => {
    const o = record(x, `${field}[${i}]`);
    const requirementId = oneLine(o.requirementId, `${field}[${i}].requirementId`, 40);
    if (!ids.has(requirementId)) throw new Error(`Vaga inválida: campo "${field}[${i}].requirementId" não é de nenhum requisito ("${requirementId}").`);
    if (seen.has(requirementId)) throw new Error(`Vaga inválida: o requisito "${requirementId}" tem mais de uma nota de cruzamento.`);
    seen.add(requirementId);
    const evidence = oneLine(o.evidence ?? '', `${field}[${i}].evidence`, MAX_EVIDENCE_CHARS, { empty: true });
    const gap = o.gap === undefined || o.gap === null ? '' : oneLine(o.gap, `${field}[${i}].gap`, MAX_EVIDENCE_CHARS, { empty: true });
    const storyIds = [
      ...new Set(
        list(o.storyIds, `${field}[${i}].storyIds`, 4).map((s, k) => {
          const id = oneLine(s, `${field}[${i}].storyIds[${k}]`, 40);
          if (!STORY_ID_RE.test(id)) throw new Error(`Vaga inválida: campo "${field}[${i}].storyIds[${k}]" não é um id de história.`);
          return id;
        }),
      ),
    ];
    if (!evidence && !gap) throw new Error(`Vaga inválida: a nota do requisito "${requirementId}" precisa de evidência ou de lacuna.`);
    return { requirementId, evidence, ...(gap ? { gap } : {}), storyIds };
  });
}

/** Validates what the screen sends. Unknown keys are dropped. */
export function validateJobTarget(data: unknown): JobTargetInput {
  const o = record(data, 'vaga');
  const markdown = typeof o.markdown === 'string' ? cleanDocumentText(o.markdown) : '';
  if (typeof o.markdown !== 'string') throw new Error('Vaga inválida: campo "markdown" deve ser texto.');
  if (!markdown.trim()) throw new Error('Vaga inválida: cole o texto da vaga.');
  if (utf8Bytes(markdown) > MAX_JOB_MARKDOWN_BYTES) throw new Error(`Vaga inválida: o texto passa de ${MAX_JOB_MARKDOWN_BYTES / 1024} KB.`);
  const requirements = validateRequirements(o.requirements);
  const companyMode = o.companyMode === undefined || o.companyMode === null ? 'real' : o.companyMode;
  if (companyMode !== 'real' && companyMode !== 'fictional') throw new Error('Vaga inválida: campo "companyMode" deve ser "real" ou "fictional".');
  if (o.archived !== undefined && o.archived !== null && typeof o.archived !== 'boolean') throw new Error('Vaga inválida: campo "archived" deve ser verdadeiro ou falso.');
  return {
    title: oneLine(o.title, 'title', MAX_JOB_TITLE_CHARS),
    company: oneLine(o.company, 'company', MAX_JOB_COMPANY_CHARS),
    companyMode,
    markdown,
    requirements,
    matchNotes: validateMatchNotes(o.matchNotes, requirements),
    archived: o.archived === true,
  };
}

// ---------------------------------------------------------------------------
// Requirement extraction from the posting (heuristic, no AI): the bullets under a requirements-like
// heading. The student reviews them; the drafting flow ("job" target) can refine them.

const MUST_HEADING = /(requirement|requisit|qualifica|must[\s-]*have|what you('|’)?ll? (need|bring)|what we(('|’)re| are) looking for|you have|you bring|skills|experience|experiência|obrigat)/i;
const NICE_HEADING = /(nice[\s-]*to[\s-]*have|bonus|plus|preferred|desej|diferencia|good to have|extra)/i;
const OTHER_HEADING = /(benefit|benefício|about (us|the company)|sobre|perks|salary|salário|how to apply|responsib|responsabilidade|what you('|’)?ll do|atividades|day to day)/i;

function isHeading(line: string): string | null {
  const h = /^#{1,6}\s+(.+)$/.exec(line);
  if (h) return h[1];
  const bold = /^\*\*(.+?)\*\*:?\s*$/.exec(line);
  if (bold) return bold[1];
  if (/^[^-*•\d].{2,60}:\s*$/.test(line)) return line.replace(/:\s*$/, '');
  return null;
}

/**
 * The requirements of a posting: bullets under requirement headings (`must`) and nice-to-have headings
 * (`nice`). Without such headings, the bullets outside benefits/about/responsibilities sections, as
 * `must`. At most `MAX_JOB_REQUIREMENTS`, ids `req-1`…, text one line ≤ 200 characters, no repeats.
 */
export function extractRequirements(markdown: string): JobRequirement[] {
  const lines = cleanDocumentText(markdown).split('\n').map((l) => l.trim());
  type Section = 'must' | 'nice' | 'other' | 'none';
  const found: { text: string; kind: RequirementKind; section: Section }[] = [];
  let section: Section = 'none';
  for (const line of lines) {
    if (!line) continue;
    const heading = isHeading(line);
    if (heading !== null) {
      section = NICE_HEADING.test(heading) ? 'nice' : MUST_HEADING.test(heading) ? 'must' : OTHER_HEADING.test(heading) ? 'other' : 'none';
      continue;
    }
    const bullet = /^(?:[-*•+]|\d+[.)])\s+(.+)$/.exec(line);
    if (!bullet) continue;
    const text = bullet[1].replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim();
    if (text.length < 2 || (text.length === 2 && !/[A-Z]/.test(text))) continue; // "Go", "QA" stay; "ok" goes
    found.push({ text: text.length > MAX_REQUIREMENT_CHARS ? `${text.slice(0, MAX_REQUIREMENT_CHARS - 1)}…` : text, kind: section === 'nice' ? 'nice' : 'must', section });
  }
  const headed = found.filter((f) => f.section === 'must' || f.section === 'nice');
  const chosen = headed.length ? headed : found.filter((f) => f.section !== 'other');
  const seen = new Set<string>();
  const out: JobRequirement[] = [];
  for (const f of chosen) {
    const key = f.text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id: `req-${out.length + 1}`, text: f.text, kind: f.kind });
    if (out.length >= MAX_JOB_REQUIREMENTS) break;
  }
  return out;
}

/** The next free `req-N` id. */
export function nextRequirementId(requirements: readonly JobRequirement[]): string {
  const used = new Set(requirements.map((r) => r.id));
  let n = requirements.length + 1;
  while (used.has(`req-${n}`)) n++;
  return `req-${n}`;
}

// ---------------------------------------------------------------------------
// The virtual theme

/**
 * The requirements the virtual theme asks about, in order (plan, section 7): first the `must` ones with
 * evidence in the CV (up to max - 1), then one `must` gap (no evidence), then fill with the remaining
 * `must`, then `nice`. Between 2 and 3; fewer than 2 requirements in the job → [] (the theme is not
 * available).
 */
export function pickJobRequirements(job: Pick<JobTarget, 'requirements' | 'matchNotes'>, max = JOB_THEME_MAX_REQUIREMENTS): JobRequirement[] {
  if (job.requirements.length < JOB_THEME_MIN_REQUIREMENTS) return [];
  const note = (id: string) => job.matchNotes.find((m) => m.requirementId === id);
  const must = job.requirements.filter((r) => r.kind === 'must');
  const withEvidence = must.filter((r) => note(r.id)?.evidence);
  const gaps = must.filter((r) => !note(r.id)?.evidence);
  const picked: JobRequirement[] = withEvidence.slice(0, Math.max(1, max - 1));
  if (gaps.length && picked.length < max) picked.push(gaps[0]);
  for (const r of [...must, ...job.requirements.filter((x) => x.kind === 'nice')]) {
    if (picked.length >= max) break;
    if (!picked.includes(r)) picked.push(r);
  }
  // Keep the posting's order (the interview reads more naturally).
  return job.requirements.filter((r) => picked.includes(r));
}

/**
 * The virtual theme "Requisitos da vaga": one block per picked requirement (block id = requirement id),
 * kind technical. NOTHING from the posting goes in here: the block title and the question are generic
 * and name the requirement by id only. The requirement texts, the company and the match notes reach the
 * agent only inside the job section of the start, as untrusted data (`untrustedBlock('job-target', …)`,
 * src/core/interview/context.ts). The agent phrases the real question itself. A block whose
 * requirement has linked stories expects a STAR story.
 */
export function jobVirtualTheme(job: Pick<JobTarget, 'requirements' | 'matchNotes'>, picked: readonly JobRequirement[], minutes = JOB_THEME_MINUTES): Theme {
  const blocks: ThemeBlock[] = picked.map((r, i) => {
    const note = job.matchNotes.find((m) => m.requirementId === r.id);
    return {
      id: r.id,
      title: `Job requirement ${i + 1} (${r.id})`,
      purpose: `Check the candidate's real experience with requirement "${r.id}" (${r.kind === 'must' ? 'required' : 'nice to have'}) of the job section.`,
      ...(note?.storyIds.length ? { answerFramework: 'star' as const } : {}),
      grammarPointIds: [],
      questions: [
        {
          id: 'q1',
          text: `Phrase ONE short question of your own about requirement "${r.id}" in the job section. ${
            note?.evidence
              ? 'The match notes show evidence in the CV: ask for a concrete example of it.'
              : 'The match notes show no evidence in the CV: ask what is closest in their experience or how they would learn it.'
          }`,
          variations: [],
          followUps: ['Ask for one concrete detail: what they did, the tools, or the result.'],
          checks: [],
        },
      ],
    };
  });
  return {
    id: JOB_THEME_ID,
    title: JOB_THEME_TITLE,
    summary: 'Perguntas sobre os requisitos da vaga escolhida, cruzadas com o seu CV.',
    kind: 'technical',
    status: 'published',
    version: 1,
    durationHintMin: minutes,
    interviewer: { role: 'Hiring manager' },
    blocks,
    selfCheck: [],
  };
}

// ---------------------------------------------------------------------------
// Draft of the "job" target (content-drafting flow): requirements and match notes, nothing else.

export interface JobDraft {
  requirements: JobRequirement[];
  matchNotes: JobMatchNote[];
}

/**
 * Validates a drafted `{requirements, matchNotes}` strictly (no other keys, story ids must be the
 * candidate's). Throws with a pt-BR message.
 */
export function validateJobDraft(draft: unknown, storyIds: readonly string[]): JobDraft {
  const o = record(draft, 'draft');
  const extra = Object.keys(o).filter((k) => k !== 'requirements' && k !== 'matchNotes' && o[k] !== null && o[k] !== undefined);
  if (extra.length) throw new Error(`Vaga inválida: campo "${extra[0]}" não existe no modelo.`);
  const requirements = validateRequirements(o.requirements);
  if (!requirements.length) throw new Error('Vaga inválida: o rascunho precisa de pelo menos 1 requisito.');
  for (const [i, r] of list(o.requirements, 'requirements', MAX_JOB_REQUIREMENTS).entries()) {
    const k = Object.keys(record(r, `requirements[${i}]`)).find((x) => !['id', 'text', 'kind'].includes(x));
    if (k) throw new Error(`Vaga inválida: campo "requirements[${i}].${k}" não existe no modelo.`);
  }
  for (const [i, m] of list(o.matchNotes, 'matchNotes', MAX_JOB_REQUIREMENTS).entries()) {
    const k = Object.keys(record(m, `matchNotes[${i}]`)).find((x) => !['requirementId', 'evidence', 'gap', 'storyIds'].includes(x));
    if (k) throw new Error(`Vaga inválida: campo "matchNotes[${i}].${k}" não existe no modelo.`);
  }
  const matchNotes = validateMatchNotes(o.matchNotes, requirements);
  const known = new Set(storyIds);
  for (const m of matchNotes) {
    const bad = m.storyIds.find((s) => !known.has(s));
    if (bad) throw new Error(`Vaga inválida: a história "${bad}" (requisito "${m.requirementId}") não está no seu cartão.`);
  }
  return { requirements, matchNotes };
}
