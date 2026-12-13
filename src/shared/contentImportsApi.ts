// window.api.web.contentImports: the content import API (src/server/contentDrafting.ts) as the browser sees it.

import type { CefrLevel } from './themes';
import type { ContentImport, ContentImportSummary, SupportedTarget } from './contentImports';

export interface NewContentImportRequest {
  target: SupportedTarget;
  /** Required for theme and level-pack; ignored for job and cv (the server takes the posting or the saved CV). */
  sourceText?: string;
  /** A label of where the text came from (e.g. the file name), never its content. */
  sourceLabel?: string;
  /** level-pack only. */
  themeId?: string;
  level?: CefrLevel;
  /** job only: the student's job target to cross-reference with their CV. */
  jobTargetId?: string;
}

export interface ContentImportsApi {
  /** The user's imports, newest first (no source text, no draft). */
  list(): Promise<{ imports: ContentImportSummary[] }>;
  create(req: NewContentImportRequest): Promise<{ import: ContentImport }>;
  get(id: string): Promise<{ import: ContentImport }>;
  /** The drafting request as text, to paste into any Claude. */
  prompt(id: string): Promise<{ text: string }>;
  /** The answer pasted back (JSON, with or without a ```json fence). */
  submitReply(id: string, reply: string): Promise<{ import: ContentImport; warnings: string[] }>;
  /**
   * Saves the reviewed draft (theme: unpublished draft; level pack: live at once; cv: the chosen stories
   * are added to the card, replacing only the `replaceStoryIds` the student picked; `saved` is the
   * profile) and erases the source text.
   */
  apply(id: string, body: { draft?: unknown; replace?: boolean; replaceStoryIds?: string[] }): Promise<{ import: ContentImport; saved: unknown }>;
  /** Closes the import and erases its source text and draft. */
  discard(id: string): Promise<{ import: ContentImport }>;
}
