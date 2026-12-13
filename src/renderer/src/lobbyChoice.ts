// Theme and level choice in the Lobby. The themes picked last time are remembered in `localStorage`
// (`il.themes`, like the other Lobby preferences `il.*`); the level of this session only (an override of
// the saved level, never written to the settings) lives in `sessionStorage` (`il.sessionLevel`), so a
// page reload during the call still asks for the same session.
//
// Job target (S9): the chosen job is remembered in `il.jobTargetId` (checked against `LobbyOptions.jobs`);
// a job with enough requirements adds the virtual theme "Requisitos da vaga" (`JOB_THEME_ID`) to the
// list. The minutes per theme the student changed are remembered in `il.themeMinutes` (theme id → minutes).

import { orderThemesByKind, type ThemeKind } from '../../shared/themes.ts';
import { isCefrLevel, type CefrLevel } from '../../shared/levelProfiles.ts';
import { JOB_THEME_ID, JOB_THEME_MIN_REQUIREMENTS, JOB_THEME_MINUTES, JOB_THEME_TITLE, type LobbyJob } from '../../shared/jobTargets.ts';
import type { LobbyTheme } from '../../shared/types.ts';

export const THEMES_STORAGE_KEY = 'il.themes';
export const SESSION_LEVEL_STORAGE_KEY = 'il.sessionLevel';
export const JOB_STORAGE_KEY = 'il.jobTargetId';
export const THEME_MINUTES_STORAGE_KEY = 'il.themeMinutes';
/** Same as `MAX_THEME_MINUTES` and `MAX_SESSION_MINUTES` in types.ts (no runtime import of types.ts here). */
export const MAX_THEME_MINUTES = 12;
export const MAX_SESSION_MINUTES = 20;
/** Same as `MAX_SESSION_THEMES` (kept here so this module has no runtime import of types.ts). */
export const DEFAULT_MAX_THEMES = 3;
/** The theme checked when nothing (valid) is remembered. */
export const DEFAULT_THEME_ID = 'screening-call';

/** Kind of a theme, in Portuguese, for the Lobby. */
export const THEME_KIND_LABEL: Readonly<Record<ThemeKind, string>> = Object.freeze({
  screening: 'Triagem',
  behavioral: 'Comportamental',
  technical: 'Técnica',
  closing: 'Encerramento',
  custom: 'Personalizado',
});

/** The piece of `Storage` the choice uses (in tests, any object). */
export interface ChoiceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

function local(): ChoiceStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null; // storage blocked by the browser
  }
}

function session(): ChoiceStorage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

function read(storage: ChoiceStorage | null, key: string): string | null {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

/** A clean id list: strings only, no repeats, at most `max`. Anything else → []. */
export function parseThemeIds(value: unknown, max = DEFAULT_MAX_THEMES): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const v of value) {
    if (typeof v !== 'string' || v.length === 0 || v.length > 200) return [];
    if (!out.includes(v)) out.push(v);
  }
  return out.length > max ? [] : out;
}

/** The remembered theme ids (not checked against the published themes). Missing or garbage → []. */
export function loadThemeIds(storage: ChoiceStorage | null = local(), max = DEFAULT_MAX_THEMES): string[] {
  const raw = read(storage, THEMES_STORAGE_KEY);
  if (raw === null) return [];
  try {
    return parseThemeIds(JSON.parse(raw), max);
  } catch {
    return [];
  }
}

/** Remembers the choice (a storage failure is ignored: the choice is just not remembered). */
export function saveThemeIds(ids: readonly string[], storage: ChoiceStorage | null = local()): void {
  try {
    storage?.setItem(THEMES_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // full or blocked
  }
}

/** Checks or unchecks `id`. Checking past `max` changes nothing. Always a copy. */
export function toggleTheme(ids: readonly string[], id: string, max = DEFAULT_MAX_THEMES): string[] {
  if (ids.includes(id)) return ids.filter((x) => x !== id);
  if (ids.length >= max) return [...ids];
  return [...ids, id];
}

/**
 * The remembered ids that are still published, in canonical order. None left → the default theme
 * (`screening-call` if published, else the first one), or [] when nothing is published.
 */
export function resolveThemeIds(remembered: readonly string[], available: readonly LobbyTheme[], max = DEFAULT_MAX_THEMES): string[] {
  const known = remembered.filter((id) => available.some((t) => t.id === id)).slice(0, max);
  if (known.length > 0) return orderedThemeIds(known, available);
  const fallback = available.find((t) => t.id === DEFAULT_THEME_ID) ?? available[0];
  return fallback ? [fallback.id] : [];
}

/** The chosen themes in the order the interview runs them (unknown ids are dropped). */
export function orderedThemes(ids: readonly string[], available: readonly LobbyTheme[]): LobbyTheme[] {
  const chosen = ids.map((id) => available.find((t) => t.id === id)).filter((t): t is LobbyTheme => t !== undefined);
  return orderThemesByKind(chosen);
}

export function orderedThemeIds(ids: readonly string[], available: readonly LobbyTheme[]): string[] {
  return orderedThemes(ids, available).map((t) => t.id);
}

/** Planned minutes of the chosen themes (the student's minutes when given, else each theme's hint). */
export function totalMinutes(ids: readonly string[], available: readonly LobbyTheme[], minutes: Readonly<Record<string, number>> = {}): number {
  return orderedThemes(ids, available).reduce((sum, t) => sum + themeMinutesOf(t, minutes), 0);
}

// ---------------------------------------------------------------------------
// Job target

/** The remembered job id (not checked against the list). */
export function loadJobTargetId(storage: ChoiceStorage | null = local()): string | null {
  const raw = read(storage, JOB_STORAGE_KEY);
  return raw && raw.length <= 200 ? raw : null;
}

/** null forgets it. */
export function saveJobTargetId(id: string | null, storage: ChoiceStorage | null = local()): void {
  try {
    if (id === null) storage?.removeItem?.(JOB_STORAGE_KEY);
    else storage?.setItem(JOB_STORAGE_KEY, id);
  } catch {
    // blocked
  }
}

/** The remembered job if it is still in the Lobby's list (not archived, not deleted); else null. */
export function resolveJobTargetId(remembered: string | null, jobs: readonly LobbyJob[] | undefined): string | null {
  return remembered && (jobs ?? []).some((j) => j.id === remembered) ? remembered : null;
}

/** Whether a job has enough requirements for the virtual theme. */
export function jobThemeAvailable(job: Pick<LobbyJob, 'requirements'> | null | undefined): boolean {
  return Boolean(job && job.requirements >= JOB_THEME_MIN_REQUIREMENTS);
}

/** The virtual theme "Requisitos da vaga" of a job, as the Lobby lists it (null: no job or too few requirements). */
export function jobLobbyTheme(job: LobbyJob | null | undefined): LobbyTheme | null {
  if (!job || !jobThemeAvailable(job)) return null;
  return {
    id: JOB_THEME_ID,
    title: JOB_THEME_TITLE,
    summary: `Perguntas sobre 2 ou 3 requisitos de ${job.title} – ${job.company}, cruzados com o seu CV.`,
    kind: 'technical',
    durationHintMin: JOB_THEME_MINUTES,
    interviewerRole: 'Hiring manager',
  };
}

/** The themes the Lobby offers: the published ones plus, with a job that has enough requirements, the virtual one, in canonical order. */
export function lobbyThemes(themes: readonly LobbyTheme[], job: LobbyJob | null | undefined): LobbyTheme[] {
  const virtual = jobLobbyTheme(job);
  return orderThemesByKind(virtual ? [...themes.filter((t) => t.id !== JOB_THEME_ID), virtual] : [...themes]);
}

/** The chosen ids that are still offered (e.g. `job` goes away when the job changes to one without enough requirements). */
export function keepAvailable(ids: readonly string[], available: readonly LobbyTheme[]): string[] {
  return ids.filter((id) => available.some((t) => t.id === id));
}

// ---------------------------------------------------------------------------
// Minutes per theme

/** An integer between 1 and `MAX_THEME_MINUTES`; anything else → null. */
export function clampThemeMinutes(value: unknown): number | null {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  return Math.min(MAX_THEME_MINUTES, Math.max(1, Math.round(n)));
}

/** A clean minutes map: string keys, valid values only (garbage entries are dropped). */
export function parseThemeMinutes(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (!k || k.length > 200 || typeof v !== 'number') continue;
    const m = clampThemeMinutes(v);
    if (m !== null) out[k] = m;
  }
  return out;
}

export function loadThemeMinutes(storage: ChoiceStorage | null = local()): Record<string, number> {
  const raw = read(storage, THEME_MINUTES_STORAGE_KEY);
  if (raw === null) return {};
  try {
    return parseThemeMinutes(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function saveThemeMinutes(minutes: Readonly<Record<string, number>>, storage: ChoiceStorage | null = local()): void {
  try {
    storage?.setItem(THEME_MINUTES_STORAGE_KEY, JSON.stringify(minutes));
  } catch {
    // full or blocked
  }
}

/** The minutes of a theme in this call: the student's (clamped) or the theme's hint. */
export function themeMinutesOf(theme: Pick<LobbyTheme, 'id' | 'durationHintMin'>, minutes: Readonly<Record<string, number>>): number {
  return clampThemeMinutes(minutes[theme.id]) ?? theme.durationHintMin;
}

/** Sets the minutes of one theme; the theme's own hint (or an invalid value) removes the entry. Always a copy. */
export function setThemeMinutes(
  minutes: Readonly<Record<string, number>>,
  theme: Pick<LobbyTheme, 'id' | 'durationHintMin'>,
  value: unknown,
): Record<string, number> {
  const next = { ...minutes };
  const m = clampThemeMinutes(value);
  if (m === null || m === theme.durationHintMin) delete next[theme.id];
  else next[theme.id] = m;
  return next;
}

/**
 * `themeMinutes` of the start request: only the chosen themes whose minutes the student changed (keys
 * from the chosen ids, integers 1..12). An untouched theme is left to the server (its hint may be above
 * 12, which the request would refuse).
 */
export function themeMinutesRequest(ids: readonly string[], available: readonly LobbyTheme[], minutes: Readonly<Record<string, number>>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of orderedThemes(ids, available)) {
    const m = clampThemeMinutes(minutes[t.id]);
    if (m !== null && m !== t.durationHintMin) out[t.id] = m;
  }
  return out;
}

/** The minutes of every chosen theme as the session should run them (the resume check compares these). */
export function effectiveThemeMinutes(ids: readonly string[], available: readonly LobbyTheme[], minutes: Readonly<Record<string, number>>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of orderedThemes(ids, available)) out[t.id] = themeMinutesOf(t, minutes);
  return out;
}

/** Same minutes per theme (key order aside). */
export function sameThemeMinutes(a: Readonly<Record<string, number>>, b: Readonly<Record<string, number>>): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
}

/** The level chosen for this browser session only; missing or invalid → null (use the saved level). */
export function loadSessionLevel(storage: ChoiceStorage | null = session()): CefrLevel | null {
  const raw = read(storage, SESSION_LEVEL_STORAGE_KEY);
  return isCefrLevel(raw) ? raw : null;
}

/** null clears the override. */
export function saveSessionLevel(level: CefrLevel | null, storage: ChoiceStorage | null = session()): void {
  try {
    if (level === null) storage?.removeItem?.(SESSION_LEVEL_STORAGE_KEY);
    else storage?.setItem(SESSION_LEVEL_STORAGE_KEY, level);
  } catch {
    // blocked
  }
}

/** Same theme lists, order aside (the server answers in canonical order). */
export function sameThemeIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const x = [...a].sort();
  const y = [...b].sort();
  return x.every((v, i) => v === y[i]);
}
