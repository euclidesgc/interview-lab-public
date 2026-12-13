// Theme editor ("Conteúdo" screen): the shapes of the admin-only theme API (/api/themes...) and the
// pure rules both sides share (what a new theme and a new level pack look like, how the draft version
// relates to the published one).
//
// Versioning: the stored theme row is the working copy.
// - status 'published', version N: the live version is N and there is no pending draft.
// - status 'draft', version N: a draft of vN. If N > 1, the live version is the snapshot of N-1
//   (interviews and the Lobby keep using it); if N = 1 the theme was never published.
// Publishing a draft of vN writes the snapshot of vN and makes it live. Level packs are not versioned:
// saving a pack changes the live theme at once.

import { CEFR_LEVELS, type CefrLevel, type Theme, type ThemeKind, type ThemeLevelPack } from './themes.ts';

/** One row of the theme list. */
export interface ThemeListItem {
  id: string;
  title: string;
  kind: ThemeKind;
  status: 'draft' | 'published';
  /** Version of the working copy (the draft's version when status is 'draft'). */
  version: number;
  /** Version interviews use, or null when the theme was never published. */
  liveVersion: number | null;
  /** Levels that have a support pack, lowest first. */
  packLevels: CefrLevel[];
}

export interface ThemeListResult {
  themes: ThemeListItem[];
  /** Grammar library ids (for the block's grammar focus and the question checks). */
  grammarPointIds: string[];
}

export interface ThemeDetail {
  theme: Theme;
  packs: ThemeLevelPack[];
  liveVersion: number | null;
}

/** Body of POST /api/themes/:id/preview: an unsaved draft (or nothing: the stored one) at a level. */
export interface ThemePreviewRequest {
  level: CefrLevel;
  theme?: unknown;
  packs?: unknown[];
}

export interface ThemePreviewResult {
  prompt: string;
  /** Pack level used for `level` (the highest one ≤ level), or null. */
  packLevel: CefrLevel | null;
  chars: number;
}

/** Client API (window.api.themes). Every call is admin-only; others get 403 `somente_admin`. */
export interface ThemeAdminApi {
  list(): Promise<ThemeListResult>;
  get(id: string): Promise<ThemeDetail>;
  /** Creates a draft v1. 409 if the id exists (or is an alias). */
  create(theme: unknown): Promise<ThemeDetail>;
  /** Saves the core as a draft (status and version are the server's call). */
  save(id: string, theme: unknown): Promise<ThemeDetail>;
  /** Publishes the pending draft as a new version. 409 when there is nothing to publish. */
  publish(id: string): Promise<ThemeDetail>;
  remove(id: string): Promise<void>;
  savePack(id: string, level: CefrLevel, pack: unknown): Promise<ThemeDetail>;
  removePack(id: string, level: CefrLevel): Promise<ThemeDetail>;
  preview(id: string, req: ThemePreviewRequest): Promise<ThemePreviewResult>;
}

/** The version interviews use for a stored theme row, or null (never published). */
export function liveVersionOf(theme: Pick<Theme, 'status' | 'version'>): number | null {
  if (theme.status === 'published') return theme.version;
  return theme.version > 1 ? theme.version - 1 : null;
}

/** Version a saved draft gets: the next one after the live version. */
export function draftVersionOf(stored: Pick<Theme, 'status' | 'version'> | null): number {
  if (!stored) return 1;
  return stored.status === 'published' ? stored.version + 1 : stored.version;
}

/** A new theme with one block and one question (the minimum `validateTheme` accepts). */
export function newTheme(id: string, title: string, kind: ThemeKind): Theme {
  return {
    id,
    title,
    summary: '',
    kind,
    status: 'draft',
    version: 1,
    durationHintMin: 6,
    blocks: [
      {
        id: 'block-1',
        title: 'Bloco 1',
        purpose: '',
        grammarPointIds: [],
        questions: [{ id: 'q1', text: 'Tell me about yourself.', variations: [], followUps: [], checks: [] }],
      },
    ],
    selfCheck: [],
  };
}

/** An empty support pack for a level. */
export function newLevelPack(themeId: string, level: CefrLevel): ThemeLevelPack {
  return { themeId, level, hintTiming: 'immediate', frames: [], vocabulary: [], commonMistakes: [], explanationsPt: [], modelAnswers: [] };
}

export function isCefrLevel(v: unknown): v is CefrLevel {
  return typeof v === 'string' && (CEFR_LEVELS as readonly string[]).includes(v);
}
