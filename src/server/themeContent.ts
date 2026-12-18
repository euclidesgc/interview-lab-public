// Interview content from the storage, with the YAML files as fallback.
//
// - Every boot: `seedThemeContent` converts content/roteiros/*.yaml and content/shared/*.yaml
//   (src/core/interview/themeConvert.ts) and adds to the storage the built-in content it does not have
//   yet (plan in src/server/themeSeedPlan.ts, the same for the file and the Postgres storage):
//   - First boot (no theme and no offered record): everything is written, as always.
//   - Afterwards, only what is missing is inserted; nothing that exists is ever changed, even if the
//     YAML differs (an admin may have edited it). Grammar points and survival phrases: by id, those the
//     storage lacks (admins cannot delete them). The practice company: only if there is none.
//   - Themes: each install keeps a record of the built-in theme ids already offered to it
//     (`builtin_themes_offered` in Postgres, `offeredThemeIds` in content.json). A built-in theme is
//     inserted (published, with its level packs) only if its id is neither stored nor in that record,
//     and every built-in id is then recorded. So a new theme arrives on the next boot, and a built-in
//     theme removed from the storage does not come back, even if every theme was removed. (The theme
//     editor refuses to delete a repository theme, 409 `tema_do_repositorio` in themeAdmin.ts, so today
//     that means a removal outside the app; the record is what keeps it gone if that rule is lifted.)
//   - Upgrade: an install seeded by the older code (themes stored, no record) counts its stored themes
//     and `screening-call` (the only theme that code ever wrote) as offered, and gets the rest.
//   - A theme is inserted only with the grammar points it refers to present after the same run.
// - Each interview: `loadThemeContent` reads the theme (an old id such as `mock-rapido-a1` is an
//   alias), its level packs, the libraries and the default company from the storage and turns them
//   into the content the engine and the prompt read. A theme the storage does not have comes from the
//   YAML files, through the same conversion (so the prompt is the same either way). A theme that is
//   in the storage but not published is not found. A storage failure is not hidden: it propagates.
// - The YAML files stay in the repository: they are the seed, this fallback and the tests' reference.
// - Job targets (S9): `loadSessionContent` reads the student's job (`jobTargetId`), puts its section in
//   the session context and builds the virtual theme `job` ("Requisitos da vaga") when it is asked for;
//   with `companyMode: 'real'` the company of the call is the posting's. `themeMinutes` overrides the
//   minutes of the themes of this call.

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import type { LobbyOptions, LobbyTheme, RoteiroResumo, StudentProfile } from '../shared/types';
import { MAX_SESSION_MINUTES, MAX_SESSION_THEMES, MAX_THEME_MINUTES } from '../shared/types';
import { JOB_THEME_ID, JOB_THEME_MINUTES, jobVirtualTheme, lobbyJobOf, pickJobRequirements, type JobTarget } from '../shared/jobTargets';
import {
  orderThemesByKind,
  resolveThemeId,
  type CefrLevel,
  type PracticeCompany,
  type Theme,
  type ThemeBundle,
  type ThemeLibraries,
} from '../shared/themes';
import { bundleToContent, roteirosToBundles, sharedToLibraries } from '../core/interview/themeConvert';
import type { InterviewContent } from '../core/interview/content';
import { sessionBlockOrder, type ContextInput, type ContextJob } from '../core/interview/context';
import { candidateCardOf, isProfileEmpty } from '../core/profile';
import { DEFAULT_ENGLISH_LEVEL, resolveLevelProfile, type EnglishLevelProfile } from '../shared/levelProfiles';
import type { Storage, ThemeSeed } from './storage';
import { liveVersionOf } from '../shared/themeAdmin';

/** Where the content of a session came from (`job`: the virtual theme built from the student's job target). */
export type ContentSource = 'storage' | 'yaml' | 'job';

/**
 * The YAML content, converted: every content/roteiros/*.yaml (by file name) and the libraries. The
 * practice company is global (a call uses the default one), so exactly one roteiro declares
 * `empresa_ficticia` and the others take it. Throws (pt-BR) if a file is missing, has an unknown shape,
 * repeats a theme id, or the company rule is broken; the message names the file.
 */
export function readContentSeed(contentDir: string): ThemeSeed {
  const read = (...p: string[]) => parse(readFileSync(path.join(contentDir, ...p), 'utf8')) as unknown;
  const dir = path.join(contentDir, 'roteiros');
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.yaml'))
    .sort()
    .map((f) => ({ file: f, data: read('roteiros', f) }));
  const bundles = roteirosToBundles(files);
  const libraries = sharedToLibraries(read('shared', 'kit-sobrevivencia.yaml'), read('shared', 'regras-gramaticais.yaml'));
  return { bundles, libraries };
}

/** Every boot: adds the built-in content the storage does not have yet (rule above). Returns a log line. */
export async function seedThemeContent(storage: Storage, contentDir: string): Promise<string> {
  const seed = readContentSeed(contentDir);
  const r = await storage.seedThemeContent(seed);
  if (r.firstBoot) {
    return (
      `conteúdo inicial gravado: ${seed.bundles.length} tema(s) (${seed.bundles.map((b) => b.theme.id).join(', ')}), ` +
      `${seed.libraries.grammarPoints.length} pontos de gramática, ${seed.libraries.survivalPhrases.length} expressões do kit`
    );
  }
  if (!r.themeIds.length && !r.grammarPoints && !r.survivalPhrases && !r.companies) {
    return 'conteúdo embutido completo: nada faltava (temas já estavam no armazenamento)';
  }
  return (
    `conteúdo embutido novo gravado: ${r.themeIds.length} tema(s)${r.themeIds.length ? ` (${r.themeIds.join(', ')})` : ''}, ` +
    `${r.grammarPoints} pontos de gramática, ${r.survivalPhrases} expressões do kit` +
    (r.companies ? `, ${r.companies} empresa(s) de prática` : '')
  );
}

export interface LoadedContent {
  content: InterviewContent;
  /** The first theme of the call (the only one in a single-theme call). */
  themeId: string;
  version: number;
  source: ContentSource;
  /** Every theme of the call, in the order they run, with the version used and where it came from. */
  themes: { id: string; version: number; source: ContentSource }[];
  /** The student's CEFR level the content was built for (support pack and level profile). */
  level: CefrLevel;
  /** The level profile in the prompt: the admin override of `level`, else the default. */
  levelProfile: EnglishLevelProfile;
}

/** The roteiro id was not found (stored theme missing or not published, and no YAML with it). */
export class ThemeNotFoundError extends Error {
  constructor() {
    super('Roteiro não encontrado.');
    this.name = 'ThemeNotFoundError';
  }
}

async function storedBundle(storage: Storage, theme: Theme): Promise<{ bundle: ThemeBundle; libs: ThemeLibraries }> {
  const [packs, companies, grammarPoints, survivalPhrases] = await Promise.all([
    storage.listLevelPacks(theme.id),
    storage.listCompanies(),
    storage.listGrammarPoints(),
    storage.listSurvivalPhrases(),
  ]);
  const company = defaultCompany(companies);
  if (!company) throw new Error('Nenhuma empresa de prática cadastrada.');
  return { bundle: { theme, packs, company }, libs: { grammarPoints, survivalPhrases } };
}

/** The practice company of a call: the default one, else the first. */
function defaultCompany(companies: PracticeCompany[]): PracticeCompany | undefined {
  return companies.find((c) => c.isDefault) ?? companies[0];
}

/**
 * The version interviews use (src/shared/themeAdmin.ts): the row itself when published; for a draft of
 * vN (theme editor), the published snapshot of v(N-1); null when it was never published.
 */
export async function liveTheme(storage: Storage, row: Theme): Promise<Theme | null> {
  const version = liveVersionOf(row);
  if (version === null) return null;
  return version === row.version ? row : storage.getThemeVersion(row.id, version);
}

interface OneTheme {
  bundle: ThemeBundle;
  libs: ThemeLibraries;
  version: number;
  source: ContentSource;
}

/** One theme (already resolved from an alias) from the storage, else from the YAML files. */
async function loadOne(storage: Storage, contentDir: string, themeId: string): Promise<OneTheme> {
  const row = await storage.getTheme(themeId);
  if (row) {
    const theme = await liveTheme(storage, row);
    if (!theme) throw new ThemeNotFoundError();
    const { bundle, libs } = await storedBundle(storage, theme);
    return { bundle, libs, version: theme.version, source: 'storage' };
  }
  const seed = readContentSeed(contentDir);
  const found = seed.bundles.find((b) => b.theme.id === themeId);
  if (!found) throw new ThemeNotFoundError();
  return { bundle: found, libs: seed.libraries, version: found.theme.version, source: 'yaml' };
}

/** A start request the loader refuses: 400 (bad request) or 404 (job not found). Message in pt-BR. */
export class SessionRequestError extends Error {
  constructor(
    readonly status: 400 | 404,
    message: string,
  ) {
    super(message);
    this.name = 'SessionRequestError';
  }
}

/** Options of a call beyond its themes (S9). */
export interface SessionOptions {
  /** The student (needed to read their job target). */
  userId?: string;
  /** The student's job target for this call. */
  jobTargetId?: string | null;
  /** Theme id (or alias) → minutes for this call only (`InterviewStartRequest.themeMinutes`), unvalidated. */
  themeMinutes?: unknown;
}

/**
 * `themeMinutes` of a start request, validated against the call's theme ids (aliases resolved): an
 * object of integers from 1 to `MAX_THEME_MINUTES`, keys among `ids`. Throws `SessionRequestError` 400.
 */
export function sessionThemeMinutes(raw: unknown, ids: readonly string[]): Map<string, number> {
  const out = new Map<string, number>();
  if (raw === undefined || raw === null) return out;
  const bad = (msg: string) => new SessionRequestError(400, `Minutos por tema inválidos: ${msg}`);
  if (typeof raw !== 'object' || Array.isArray(raw)) throw bad('envie um objeto { tema: minutos }.');
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const id = resolveThemeId(key);
    if (!ids.includes(id)) throw bad(`o tema "${key.slice(0, 80)}" não está nesta entrevista.`);
    if (out.has(id)) throw bad(`o tema "${key.slice(0, 80)}" aparece duas vezes.`);
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_THEME_MINUTES) {
      throw bad(`use um número inteiro de 1 a ${MAX_THEME_MINUTES} minutos.`);
    }
    out.set(id, value);
  }
  return out;
}

/** The practice company of a call whose interviewer speaks for the posting's real company. */
function jobCompany(job: JobTarget): PracticeCompany {
  return { id: `job-${job.id.slice(0, 8)}`, name: job.company, sector: '', description: '', role: job.title, stack: [], team: '', isDefault: false };
}

/** Libraries and default company when no stored or YAML theme of the call gives them (the job theme alone). */
async function globalContent(storage: Storage, contentDir: string): Promise<{ libs: ThemeLibraries; company: PracticeCompany }> {
  const [companies, grammarPoints, survivalPhrases] = await Promise.all([storage.listCompanies(), storage.listGrammarPoints(), storage.listSurvivalPhrases()]);
  const company = defaultCompany(companies);
  if (company && grammarPoints.length) return { libs: { grammarPoints, survivalPhrases }, company };
  const seed = readContentSeed(contentDir);
  const fallback = company ?? seed.bundles[0]?.company;
  if (!fallback) throw new Error('Nenhuma empresa de prática cadastrada.');
  return { libs: seed.libraries, company: fallback };
}

/** The ids of a call: aliases resolved, no repeats, 1 to `MAX_SESSION_THEMES`. Throws (pt-BR) otherwise. */
export function sessionThemeIds(requested: readonly string[]): string[] {
  const ids = requested.map(resolveThemeId);
  if (ids.length < 1) throw new Error('Escolha pelo menos um tema.');
  if (ids.length > MAX_SESSION_THEMES) throw new Error(`Escolha no máximo ${MAX_SESSION_THEMES} temas.`);
  if (new Set(ids).size !== ids.length) throw new Error('O mesmo tema foi escolhido duas vezes.');
  return ids;
}

/**
 * The content of an interview with the themes `requestedIds` (ids or aliases). The themes run in the
 * canonical interview order (`orderThemesByKind`), whatever the order asked. `level` (the student's
 * CEFR level) picks the support packs and the level profile (admin override or default).
 *
 * With one theme the content is exactly what it was before S7. With 2+ themes the engine's roteiro is
 * a merge: the first theme's fields, the composite id `a+b` and title `A + B`, and every block in the
 * order of the call with its session id (`themeId/blockId`; see `sessionBlockOrder`).
 */
export async function loadSessionContent(
  storage: Storage,
  contentDir: string,
  requestedIds: readonly string[],
  profile: StudentProfile | null,
  level: CefrLevel = DEFAULT_ENGLISH_LEVEL,
  opts: SessionOptions = {},
): Promise<LoadedContent> {
  const ids = sessionThemeIds(requestedIds);
  const minutes = sessionThemeMinutes(opts.themeMinutes, ids);
  const known = profile && !isProfileEmpty(profile) ? profile : null;

  // The job target (S9): the student's own, not archived.
  const wantsJobTheme = ids.includes(JOB_THEME_ID);
  let job: JobTarget | null = null;
  if (opts.jobTargetId) {
    job = opts.userId ? await storage.jobTargets.get(opts.userId, opts.jobTargetId) : null;
    if (!job || job.archived) throw new SessionRequestError(404, 'Vaga não encontrada.');
  } else if (wantsJobTheme) {
    throw new SessionRequestError(400, 'O tema "Requisitos da vaga" precisa de uma vaga: escolha a vaga antes de começar.');
  }
  const picked = job && wantsJobTheme ? pickJobRequirements(job) : [];
  if (wantsJobTheme && !picked.length) throw new SessionRequestError(400, 'Esta vaga tem menos de 2 requisitos: complete a vaga para usar o tema "Requisitos da vaga".');

  const stored = await Promise.all(ids.filter((id) => id !== JOB_THEME_ID).map((id) => loadOne(storage, contentDir, id)));
  // The libraries and the company are global: those of the first stored theme in the order of the call
  // are the ones of every theme (as before S9); the job theme alone takes the global ones.
  const firstStored = orderThemesByKind(stored.map((x) => ({ ...x, kind: x.bundle.theme.kind })))[0];
  const global = firstStored ? { libs: firstStored.libs, company: firstStored.bundle.company } : await globalContent(storage, contentDir);
  const { libs } = global;
  const company = job?.companyMode === 'real' ? jobCompany(job) : global.company;
  const all: OneTheme[] = [...stored];
  if (job && wantsJobTheme) {
    const theme = jobVirtualTheme(job, picked, JOB_THEME_MINUTES);
    all.push({ bundle: { theme, packs: [], company }, libs, version: theme.version, source: 'job' });
  }
  // Per-call minutes (copies: the stored theme is not touched) and the company of the call in every bundle.
  const withMinutes = all.map((x) => {
    const m = minutes.get(x.bundle.theme.id);
    const theme = m === undefined ? x.bundle.theme : { ...x.bundle.theme, durationHintMin: m };
    return { ...x, bundle: { ...x.bundle, theme, company } };
  });
  if (minutes.size) {
    const total = withMinutes.reduce((n, x) => n + (x.bundle.theme.durationHintMin || 0), 0);
    if (total > MAX_SESSION_MINUTES) throw new SessionRequestError(400, `Minutos por tema inválidos: a entrevista passa de ${MAX_SESSION_MINUTES} minutos (${total}).`);
  }
  const loaded = orderThemesByKind(withMinutes.map((x) => ({ ...x, kind: x.bundle.theme.kind })));
  const first = loaded[0];
  const base = bundleToContent(first.bundle, libs, level);
  let roteiro = base.roteiro;
  if (loaded.length > 1) {
    const legacy = new Map(loaded.map((x) => [x.bundle.theme.id, bundleToContent(x.bundle, libs, level).roteiro]));
    const order = sessionBlockOrder(loaded.map((x) => ({ theme: x.bundle.theme, packs: x.bundle.packs })));
    roteiro = {
      ...roteiro,
      id: loaded.map((x) => x.bundle.theme.id).join('+'),
      titulo: loaded.map((x) => x.bundle.theme.title).join(' + '),
      duracao_entrevista_min: loaded.reduce((n, x) => n + (x.bundle.theme.durationHintMin || 0), 0),
      blocos: order.map((o) => ({ ...legacy.get(o.themeId)!.blocos.find((b) => b.id === o.blockId)!, id: o.key })),
    };
  }
  // Both paths read the overrides from the storage; a storage failure propagates.
  const levelProfile = resolveLevelProfile(await storage.listLevelProfiles(), level);
  // The session context (src/core/interview/context.ts): the engine composes the start and the block
  // packs from this, once, and never reads the tables again during the call (a resume included).
  const context: ContextInput = {
    themes: loaded.map((x) => ({ theme: x.bundle.theme, packs: x.bundle.packs })),
    libraries: libs,
    company,
    level,
    levelProfile,
    card: known ? candidateCardOf(known) : null,
    ...(known?.nome ? { candidateName: known.nome } : {}),
    ...(job ? { jobTargetId: job.id, job: contextJobOf(job, picked.map((r) => r.id)) } : {}),
  };
  return {
    content: { ...base, roteiro, profile: known, levelProfile, context },
    themeId: first.bundle.theme.id,
    version: first.version,
    source: first.source,
    themes: loaded.map((x) => ({ id: x.bundle.theme.id, version: x.version, source: x.source })),
    level,
    levelProfile,
  };
}

/** The job as the composer sees it (src/core/interview/context.ts). */
function contextJobOf(job: JobTarget, picked: string[]): ContextJob {
  return {
    id: job.id,
    title: job.title,
    company: job.company,
    companyMode: job.companyMode,
    requirements: job.requirements.map((r) => ({ ...r })),
    matchNotes: job.matchNotes.map((m) => ({ ...m, storyIds: [...m.storyIds] })),
    picked,
  };
}

/** The content of an interview with one theme `requestedId` (or an alias of it). */
export function loadThemeContent(
  storage: Storage,
  contentDir: string,
  requestedId: string,
  profile: StudentProfile | null,
  level: CefrLevel = DEFAULT_ENGLISH_LEVEL,
): Promise<LoadedContent> {
  return loadSessionContent(storage, contentDir, [requestedId], profile, level);
}

/** Published themes (canonical order), the practice company and the student's jobs (not archived, newest first), for the Lobby. */
export async function lobbyOptions(storage: Storage, contentDir: string, userId?: string): Promise<LobbyOptions> {
  const stored = await storage.listThemes();
  let themes: Theme[];
  let company: PracticeCompany | undefined;
  if (stored.length) {
    themes = (await Promise.all(stored.map((t) => liveTheme(storage, t)))).filter((t): t is Theme => t !== null);
    company = defaultCompany(await storage.listCompanies());
  } else {
    const seed = readContentSeed(contentDir);
    themes = seed.bundles.map((b) => b.theme);
    company = seed.bundles[0]?.company;
  }
  const lobbyThemes: LobbyTheme[] = orderThemesByKind(themes).map((t) => ({
    id: t.id,
    title: t.title,
    summary: t.summary,
    kind: t.kind,
    durationHintMin: t.durationHintMin,
    interviewerRole: t.interviewer?.role ?? 'Recruiter',
  }));
  return {
    themes: lobbyThemes,
    company: company
      ? { id: company.id, name: company.name, sector: company.sector, description: company.description, role: company.role, stack: [...company.stack] }
      : null,
    maxThemes: MAX_SESSION_THEMES,
    jobs: userId ? (await storage.jobTargets.list(userId)).filter((j) => !j.archived).map(lobbyJobOf) : [],
  };
}

/** Themes for the Lobby (published ones), as the summary the client already reads. */
export async function listThemeSummaries(storage: Storage, contentDir: string): Promise<RoteiroResumo[]> {
  const stored = await storage.listThemes();
  let themes: Theme[];
  let company;
  if (stored.length) {
    themes = (await Promise.all(stored.map((t) => liveTheme(storage, t)))).filter((t): t is Theme => t !== null);
    company = defaultCompany(await storage.listCompanies());
  } else {
    const seed = readContentSeed(contentDir);
    themes = seed.bundles.map((b) => b.theme);
    company = seed.bundles[0]?.company;
  }
  if (!company) return [];
  return themes.map((t) => ({
    id: t.id,
    titulo: t.title,
    descricao: t.summary,
    nivel: t.legacyRules?.levelLabel ?? '',
    duracao_entrevista_min: t.durationHintMin,
    entrevistador: { cargo: t.interviewer?.role ?? 'Recruiter' },
    empresa_ficticia: { nome: company.name, setor: company.sector, descricao: company.description, vaga: company.role, stack_vaga: [...company.stack] },
  }));
}
