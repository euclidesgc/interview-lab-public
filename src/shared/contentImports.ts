// Content imports: a text the user brought in (from a PDF, a DOCX or pasted) that their own Claude turns
// into a JSON draft of app content, through the MCP prompt `draft-content` or by copy and paste.
//
// Pure module (no I/O). The server validates every draft with `validateDraft` before storing it, and the
// review screen can run the same check in the browser.
//
// The source text is untrusted: it only ever reaches the agent between delimiters, as data. A draft is
// never published by this flow: a theme draft is saved with status "draft", and the user reviews it.

import { cvDraftWarnings, validateCvDraft, type CvDraft } from './cvStories.ts';
import { validateJobDraft, type JobDraft } from './jobTargets.ts';
import type { StarStory } from './types';
import { CEFR_LEVELS, THEME_ID_RE, isReservedThemeId, validateLevelPack, validateTheme, type CefrLevel, type Theme, type ThemeLevelPack } from './themes.ts';

/** Every target the table accepts. Only `SUPPORTED_TARGETS` can be created today (linkedin is not a target of its own: the `cv` brief carries it). */
export const IMPORT_TARGETS = ['theme', 'level-pack', 'cv', 'linkedin', 'job'] as const;
export type ImportTarget = (typeof IMPORT_TARGETS)[number];
export const SUPPORTED_TARGETS = ['theme', 'level-pack', 'job', 'cv'] as const satisfies readonly ImportTarget[];
export type SupportedTarget = (typeof SUPPORTED_TARGETS)[number];

export const IMPORT_STATUSES = ['pending', 'drafted', 'applied', 'discarded'] as const;
export type ImportStatus = (typeof IMPORT_STATUSES)[number];

/** How the last draft arrived. */
export type DraftVia = 'mcp' | 'paste';

export const MAX_SOURCE_CHARS = 200_000;
export const MAX_DRAFT_CHARS = 200_000;
export const MAX_LABEL_CHARS = 200;
/** Imports still open (pending or drafted) per user. */
export const MAX_OPEN_IMPORTS = 20;

export interface ImportParams {
  /** level-pack: the theme the pack belongs to. */
  themeId?: string;
  /** level-pack: the pack's level. */
  level?: CefrLevel;
  /** job: the student's job target (src/shared/jobTargets.ts) whose requirements and match notes are drafted. */
  jobTargetId?: string;
}

/** Job target ids (uuid), the same rule as the server's store. */
const JOB_TARGET_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface UncertainField {
  /** Path in the draft, e.g. "blocks[1].questions[0].text". */
  field: string;
  note: string;
}

export interface DraftReview {
  /** Fields the agent marked as doubtful. */
  uncertain: UncertainField[];
  /** What the server noticed (pt-BR), e.g. a grammar id that is not in the library. */
  warnings: string[];
}

export interface ContentImport {
  id: string;
  userId: string;
  target: ImportTarget;
  params: ImportParams;
  /** Only a label of where the text came from (e.g. a file name), never its content. */
  sourceLabel: string;
  /** Erased (null) when the import is applied or discarded. */
  sourceText: string | null;
  status: ImportStatus;
  draft: unknown | null;
  review: DraftReview | null;
  draftedVia: DraftVia | null;
  createdAt: string;
  updatedAt: string;
}

/** What lists show: no source text, no draft. */
export type ContentImportSummary = Omit<ContentImport, 'sourceText' | 'draft'> & { sourceChars: number | null };

export function summarizeImport(i: ContentImport): ContentImportSummary {
  const { sourceText, draft: _draft, ...rest } = i;
  return { ...rest, sourceChars: sourceText === null ? null : sourceText.length };
}

export function isOpen(i: Pick<ContentImport, 'status'>): boolean {
  return i.status === 'pending' || i.status === 'drafted';
}

// ---------------------------------------------------------------------------
// Creating an import

export interface NewImport {
  target: SupportedTarget;
  params: ImportParams;
  sourceLabel: string;
  /** For `job` and `cv` this comes back empty: the server fills it (and the label) from the stored job or CV. */
  sourceText: string;
}

/**
 * Validates the request that creates an import. Throws with a pt-BR message. Target `job` takes
 * `jobTargetId` and no text: the posting is already stored (the server copies it into the import).
 */
export function validateNewImport(data: unknown): NewImport {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Importação inválida: o pedido deve ser um objeto.');
  const o = data as Record<string, unknown>;
  if (typeof o.target !== 'string' || !(IMPORT_TARGETS as readonly string[]).includes(o.target)) {
    throw new Error(`Importação inválida: o destino deve ser um de: ${SUPPORTED_TARGETS.join(', ')}.`);
  }
  if (!(SUPPORTED_TARGETS as readonly string[]).includes(o.target)) throw new Error(`Importação inválida: o destino "${o.target}" ainda não é aceito.`);
  const target = o.target as SupportedTarget;
  if (target === 'job') {
    if (typeof o.jobTargetId !== 'string' || !JOB_TARGET_ID_RE.test(o.jobTargetId)) throw new Error('Importação inválida: o cruzamento com a vaga precisa do id da vaga.');
    return { target, params: { jobTargetId: o.jobTargetId }, sourceLabel: '', sourceText: '' };
  }
  // cv: the student's saved CV is copied in by the server (the LinkedIn Markdown is read when the brief is built).
  if (target === 'cv') return { target, params: {}, sourceLabel: '', sourceText: '' };
  if (typeof o.sourceText !== 'string' || !o.sourceText.trim()) throw new Error('Importação inválida: o texto está vazio.');
  const sourceText = o.sourceText.replace(/\r\n?/g, '\n').trim();
  if (sourceText.length > MAX_SOURCE_CHARS) throw new Error(`Importação inválida: o texto passa de ${MAX_SOURCE_CHARS} caracteres.`);
  if (o.sourceLabel !== undefined && o.sourceLabel !== null && typeof o.sourceLabel !== 'string') throw new Error('Importação inválida: o rótulo da fonte deve ser texto.');
  const sourceLabel = (typeof o.sourceLabel === 'string' ? o.sourceLabel : '').replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL_CHARS);
  const params: ImportParams = {};
  if (target === 'level-pack') {
    if (typeof o.themeId !== 'string' || !THEME_ID_RE.test(o.themeId)) throw new Error('Importação inválida: o pacote de nível precisa do id do tema.');
    if (typeof o.level !== 'string' || !(CEFR_LEVELS as readonly string[]).includes(o.level)) {
      throw new Error(`Importação inválida: o nível deve ser um de: ${CEFR_LEVELS.join(', ')}.`);
    }
    params.themeId = o.themeId;
    params.level = o.level as CefrLevel;
  }
  return { target, params, sourceLabel, sourceText };
}

// ---------------------------------------------------------------------------
// Parsing what the agent sent

export interface DraftSubmission {
  draft: unknown;
  uncertain: UncertainField[];
}

/**
 * Reads a draft: an object, or a JSON string (a ```json fence around it is fine). Either the bare draft
 * or `{ "draft": {...}, "uncertain": [...] }`. Throws with a pt-BR message.
 */
export function parseDraftSubmission(raw: unknown, uncertainRaw?: unknown): DraftSubmission {
  let value = raw;
  if (typeof value === 'string') {
    let s = value.trim();
    const fence = /^```[a-zA-Z]*\s*\n([\s\S]*?)\n?```$/.exec(s);
    if (fence) s = fence[1].trim();
    if (!s) throw new Error('Rascunho inválido: está vazio.');
    if (s.length > MAX_DRAFT_CHARS) throw new Error(`Rascunho inválido: passa de ${MAX_DRAFT_CHARS} caracteres.`);
    try {
      value = JSON.parse(s);
    } catch (e) {
      throw new Error(`Rascunho inválido: não é um JSON válido (${(e as Error).message}).`);
    }
  } else if (value !== null && typeof value === 'object' && JSON.stringify(value).length > MAX_DRAFT_CHARS) {
    throw new Error(`Rascunho inválido: passa de ${MAX_DRAFT_CHARS} caracteres.`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Rascunho inválido: deve ser um objeto JSON.');
  let draft: unknown = value;
  let uncertain = uncertainRaw;
  const o = value as Record<string, unknown>;
  if (Object.hasOwn(o, 'draft')) {
    const extra = Object.keys(o).filter((k) => k !== 'draft' && k !== 'uncertain');
    if (extra.length) throw new Error(`Rascunho inválido: chave desconhecida "${extra[0]}" (use só "draft" e "uncertain").`);
    draft = o.draft;
    if (uncertain === undefined) uncertain = o.uncertain;
  }
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) throw new Error('Rascunho inválido: "draft" deve ser um objeto JSON.');
  return { draft, uncertain: parseUncertain(uncertain) };
}

function parseUncertain(v: unknown): UncertainField[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new Error('Rascunho inválido: "uncertain" deve ser uma lista.');
  if (v.length > 200) throw new Error('Rascunho inválido: "uncertain" passa de 200 itens.');
  return v.map((x, i) => {
    if (!x || typeof x !== 'object' || Array.isArray(x)) throw new Error(`Rascunho inválido: "uncertain[${i}]" deve ser um objeto {field, note}.`);
    const { field, note } = x as Record<string, unknown>;
    if (typeof field !== 'string' || !field.trim() || typeof note !== 'string') throw new Error(`Rascunho inválido: "uncertain[${i}]" precisa de "field" e "note" (texto).`);
    return { field: field.trim().slice(0, 200), note: note.trim().slice(0, 600) };
  });
}

// ---------------------------------------------------------------------------
// Strict validation against the theme model (src/shared/themes.ts)

/** Keys the server fills in itself: a draft that carries them is refused. */
const SERVER_THEME_KEYS = ['status', 'version', 'sourceLabel', 'legacyRules'] as const;

/**
 * Paths of keys in `input` that the validator dropped (the themes.ts validators drop unknown keys; a
 * draft must not have any). A null value counts as absent.
 */
export function droppedKeys(input: unknown, clean: unknown, at = ''): string[] {
  if (Array.isArray(input)) {
    if (!Array.isArray(clean)) return [];
    return input.flatMap((x, i) => droppedKeys(x, clean[i], `${at}[${i}]`));
  }
  if (!input || typeof input !== 'object') return [];
  const c = clean && typeof clean === 'object' && !Array.isArray(clean) ? (clean as Record<string, unknown>) : {};
  const out: string[] = [];
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (v === null || v === undefined) continue;
    const p = at ? `${at}.${k}` : k;
    if (!Object.hasOwn(c, k)) out.push(p);
    else out.push(...droppedKeys(v, c[k], p));
  }
  return out;
}

export interface DraftContext {
  /** level-pack: the theme the pack belongs to (null if it no longer exists). */
  theme?: Theme | null;
  /** theme: ids already taken (a new theme cannot reuse one). */
  existingThemeIds?: readonly string[];
  /** Grammar library ids, for warnings about unknown references. */
  grammarPointIds?: readonly string[];
  /** job: the ids of the stories in the student's candidate card (a match note may only link these). */
  storyIds?: readonly string[];
  /** cv: the stories already in the candidate card (for the review warnings). */
  stories?: readonly StarStory[];
}

export type ValidDraft =
  | { target: 'theme'; value: Theme; warnings: string[] }
  | { target: 'level-pack'; value: ThemeLevelPack; warnings: string[] }
  | { target: 'job'; value: JobDraft; warnings: string[] }
  | { target: 'cv'; value: CvDraft; warnings: string[] };

/**
 * Validates a draft for an import, strictly: the themes.ts schema plus no unknown keys. A theme comes
 * out as an unpublished draft (status "draft", version 1, the import's source label). Throws with a
 * pt-BR message naming the field.
 */
export function validateDraft(imp: Pick<ContentImport, 'target' | 'params' | 'sourceLabel'>, draft: unknown, ctx: DraftContext = {}): ValidDraft {
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) throw new Error('Rascunho inválido: deve ser um objeto JSON.');
  const d = draft as Record<string, unknown>;
  const strict = (clean: unknown, where: string) => {
    const extra = droppedKeys(d, clean);
    if (extra.length) throw new Error(`${where}: campo "${extra[0]}" não existe no modelo${extra.length > 1 ? ` (e mais ${extra.length - 1})` : ''}.`);
  };
  const library = ctx.grammarPointIds ? new Set(ctx.grammarPointIds) : null;
  const unknownGrammar = (ids: string[]) => (library ? [...new Set(ids.filter((id) => !library.has(id)))] : []);

  if (imp.target === 'theme') {
    for (const k of SERVER_THEME_KEYS) {
      if (d[k] !== undefined && d[k] !== null) throw new Error(`Tema inválido: campo "${k}" é preenchido pelo app; tire-o do rascunho.`);
    }
    const value = validateTheme({ ...d, status: 'draft', version: 1, ...(imp.sourceLabel ? { sourceLabel: imp.sourceLabel } : {}) });
    strict({ ...value }, 'Tema inválido');
    if (isReservedThemeId(value.id)) throw new Error(`Tema inválido: o id "${value.id}" é reservado pelo app; escolha outro.`);
    if (ctx.existingThemeIds?.includes(value.id)) throw new Error(`Tema inválido: campo "id" já é de outro tema ("${value.id}"); escolha outro.`);
    const ids = value.blocks.flatMap((b) => [...b.grammarPointIds, ...b.questions.flatMap((q) => q.checks)]).concat(value.warmUp?.checks ?? []);
    const warnings = unknownGrammar(ids).map((id) => `O id de gramática "${id}" não está na biblioteca.`);
    return { target: 'theme', value, warnings };
  }

  if (imp.target === 'level-pack') {
    const { themeId, level } = imp.params;
    if (!themeId || !level) throw new Error('Pacote de nível inválido: a importação não diz o tema e o nível.');
    if (!ctx.theme) throw new Error(`Pacote de nível inválido: o tema "${themeId}" não existe mais.`);
    for (const [k, want] of [['themeId', themeId], ['level', level]] as const) {
      if (d[k] !== undefined && d[k] !== null && d[k] !== want) throw new Error(`Pacote de nível inválido: campo "${k}" deve ser "${want}" (ou ficar de fora).`);
    }
    const value = validateLevelPack({ ...d, themeId, level }, ctx.theme);
    strict(value, 'Pacote de nível inválido');
    return { target: 'level-pack', value, warnings: [] };
  }

  if (imp.target === 'job') {
    // Strict (no unknown keys), the story ids must be the candidate's.
    const value = validateJobDraft(d, ctx.storyIds ?? []);
    const noted = new Set(value.matchNotes.map((m) => m.requirementId));
    const missing = value.requirements.filter((r) => r.kind === 'must' && !noted.has(r.id)).map((r) => r.id);
    const warnings = missing.length ? [`Requisitos obrigatórios sem nota de cruzamento: ${missing.join(', ')}.`] : [];
    return { target: 'job', value, warnings };
  }
  if (imp.target === 'cv') {
    // Strict; the app picks the story ids when the student saves (mergeCvStories).
    const value = validateCvDraft(d);
    return { target: 'cv', value, warnings: cvDraftWarnings(value, ctx.stories ?? []) };
  }
  throw new Error(`Rascunho inválido: o destino "${imp.target}" ainda não é aceito.`);
}
