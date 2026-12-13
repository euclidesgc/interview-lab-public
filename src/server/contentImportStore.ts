// Content imports (src/shared/contentImports.ts): the store interface and the disk version
// (IL_DATA_DIR/content-imports.json). The Postgres version is src/server/postgres/contentImports.ts.
//
// Every method is scoped to the owner: another user's import is "not found". Applying or discarding an
// import erases its source text, in the same write.

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isOpen, type ContentImport, type DraftReview, type DraftVia, type NewImport } from '../shared/contentImports';

export interface ContentImportStore {
  create(userId: string, data: NewImport): Promise<ContentImport>;
  /** The user's imports, newest first. */
  list(userId: string): Promise<ContentImport[]>;
  get(userId: string, id: string): Promise<ContentImport | null>;
  /** The oldest import still waiting for a draft (status "pending"), or null. */
  nextPending(userId: string): Promise<ContentImport | null>;
  /** Imports still open (pending or drafted). */
  countOpen(userId: string): Promise<number>;
  /** Stores a (validated) draft; the import becomes "drafted". Null if it is not open (or not found). */
  saveDraft(userId: string, id: string, draft: unknown, review: DraftReview, via: DraftVia): Promise<ContentImport | null>;
  /** Closes the import ("applied" or "discarded") and erases its source text. Null if it is not open. */
  finish(userId: string, id: string, status: 'applied' | 'discarded'): Promise<ContentImport | null>;
}

export const IMPORT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const byNewest = (a: ContentImport, b: ContentImport) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);

/** Disk version: one JSON file for every user. Each method reads, changes and writes with no await in between. */
export class LocalContentImports implements ContentImportStore {
  private readonly file: string;
  private last = '';

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'content-imports.json');
  }

  private read(): ContentImport[] {
    if (!existsSync(this.file)) return [];
    const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as { imports?: ContentImport[] };
    return Array.isArray(parsed.imports) ? parsed.imports : [];
  }

  private write(all: ContentImport[]) {
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ imports: all }, null, 2));
    renameSync(tmp, this.file);
  }

  /** ISO time that always moves forward (two writes in the same millisecond still sort). */
  private now(): string {
    let t = new Date().toISOString();
    if (t <= this.last) t = new Date(Date.parse(this.last) + 1).toISOString();
    this.last = t;
    return t;
  }

  async create(userId: string, data: NewImport): Promise<ContentImport> {
    const all = this.read();
    const at = this.now();
    const imp: ContentImport = {
      id: randomUUID(),
      userId,
      target: data.target,
      params: { ...data.params },
      sourceLabel: data.sourceLabel,
      sourceText: data.sourceText,
      status: 'pending',
      draft: null,
      review: null,
      draftedVia: null,
      createdAt: at,
      updatedAt: at,
    };
    all.push(imp);
    this.write(all);
    return imp;
  }

  async list(userId: string): Promise<ContentImport[]> {
    return this.read().filter((i) => i.userId === userId).sort(byNewest);
  }

  async get(userId: string, id: string): Promise<ContentImport | null> {
    return this.read().find((i) => i.userId === userId && i.id === id) ?? null;
  }

  async nextPending(userId: string): Promise<ContentImport | null> {
    const pending = this.read().filter((i) => i.userId === userId && i.status === 'pending');
    return pending.sort(byNewest).at(-1) ?? null;
  }

  async countOpen(userId: string): Promise<number> {
    return this.read().filter((i) => i.userId === userId && isOpen(i)).length;
  }

  private change(userId: string, id: string, fn: (i: ContentImport) => void): ContentImport | null {
    const all = this.read();
    const imp = all.find((i) => i.userId === userId && i.id === id);
    if (!imp || !isOpen(imp)) return null;
    fn(imp);
    imp.updatedAt = this.now();
    this.write(all);
    return imp;
  }

  async saveDraft(userId: string, id: string, draft: unknown, review: DraftReview, via: DraftVia): Promise<ContentImport | null> {
    return this.change(userId, id, (i) => {
      i.draft = draft;
      i.review = review;
      i.draftedVia = via;
      i.status = 'drafted';
    });
  }

  async finish(userId: string, id: string, status: 'applied' | 'discarded'): Promise<ContentImport | null> {
    return this.change(userId, id, (i) => {
      i.status = status;
      i.sourceText = null;
      if (status === 'discarded') {
        i.draft = null;
        i.review = null;
      }
    });
  }
}
