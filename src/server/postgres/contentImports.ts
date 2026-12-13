// Content imports in Postgres (table `content_imports`, migration 8). Same behaviour as the disk
// version (src/server/contentImportStore.ts): every query filters by the owner, and closing an import
// erases its source text in the same UPDATE.

import { randomUUID } from 'node:crypto';
import type { ContentImport, DraftReview, DraftVia, ImportParams, ImportStatus, ImportTarget, NewImport } from '../../shared/contentImports';
import { IMPORT_ID_RE, type ContentImportStore } from '../contentImportStore';
import type { Db } from './db';

interface Row {
  id: string;
  user_id: string;
  target: string;
  params: unknown;
  source_label: string;
  source_text: string | null;
  status: string;
  draft: unknown;
  review: unknown;
  drafted_via: string | null;
  created_at: Date;
  updated_at: Date;
}

const COLUMNS = 'id, user_id, target, params, source_label, source_text, status, draft, review, drafted_via, created_at, updated_at';

function fromRow(r: Row): ContentImport {
  return {
    id: r.id,
    userId: r.user_id,
    target: r.target as ImportTarget,
    params: (r.params ?? {}) as ImportParams,
    sourceLabel: r.source_label,
    sourceText: r.source_text,
    status: r.status as ImportStatus,
    draft: r.draft ?? null,
    review: (r.review ?? null) as DraftReview | null,
    draftedVia: (r.drafted_via ?? null) as DraftVia | null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

export class PgContentImports implements ContentImportStore {
  constructor(
    private readonly db: Db,
    /** Checks the user id (throws "Usuário inválido."). */
    private readonly uid: (userId: string) => string,
  ) {}

  async create(userId: string, data: NewImport): Promise<ContentImport> {
    const { rows } = await this.db.query<Row>(
      'gravar a importação',
      `INSERT INTO content_imports (id, user_id, target, params, source_label, source_text, status)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, 'pending') RETURNING ${COLUMNS}`,
      [randomUUID(), this.uid(userId), data.target, JSON.stringify(data.params), data.sourceLabel, data.sourceText],
    );
    return fromRow(rows[0]);
  }

  async list(userId: string): Promise<ContentImport[]> {
    const { rows } = await this.db.query<Row>(
      'ler as importações',
      `SELECT ${COLUMNS} FROM content_imports WHERE user_id = $1 ORDER BY created_at DESC, id DESC`,
      [this.uid(userId)],
    );
    return rows.map(fromRow);
  }

  async get(userId: string, id: string): Promise<ContentImport | null> {
    if (typeof id !== 'string' || !IMPORT_ID_RE.test(id)) return null;
    const { rows } = await this.db.query<Row>('ler a importação', `SELECT ${COLUMNS} FROM content_imports WHERE user_id = $1 AND id = $2`, [
      this.uid(userId),
      id,
    ]);
    return rows[0] ? fromRow(rows[0]) : null;
  }

  async nextPending(userId: string): Promise<ContentImport | null> {
    const { rows } = await this.db.query<Row>(
      'ler a próxima importação',
      `SELECT ${COLUMNS} FROM content_imports WHERE user_id = $1 AND status = 'pending' ORDER BY created_at, id LIMIT 1`,
      [this.uid(userId)],
    );
    return rows[0] ? fromRow(rows[0]) : null;
  }

  async countOpen(userId: string): Promise<number> {
    const { rows } = await this.db.query<{ n: number }>(
      'contar as importações abertas',
      `SELECT count(*)::int AS n FROM content_imports WHERE user_id = $1 AND status IN ('pending', 'drafted')`,
      [this.uid(userId)],
    );
    return rows[0].n;
  }

  async saveDraft(userId: string, id: string, draft: unknown, review: DraftReview, via: DraftVia): Promise<ContentImport | null> {
    if (typeof id !== 'string' || !IMPORT_ID_RE.test(id)) return null;
    const { rows } = await this.db.query<Row>(
      'gravar o rascunho',
      `UPDATE content_imports SET draft = $3::jsonb, review = $4::jsonb, drafted_via = $5, status = 'drafted', updated_at = now()
       WHERE user_id = $1 AND id = $2 AND status IN ('pending', 'drafted') RETURNING ${COLUMNS}`,
      [this.uid(userId), id, JSON.stringify(draft), JSON.stringify(review), via],
    );
    return rows[0] ? fromRow(rows[0]) : null;
  }

  async finish(userId: string, id: string, status: 'applied' | 'discarded'): Promise<ContentImport | null> {
    if (typeof id !== 'string' || !IMPORT_ID_RE.test(id)) return null;
    const { rows } = await this.db.query<Row>(
      'fechar a importação',
      `UPDATE content_imports SET status = $3::text, source_text = NULL,
         draft = CASE WHEN $3::text = 'discarded' THEN NULL ELSE draft END,
         review = CASE WHEN $3::text = 'discarded' THEN NULL ELSE review END,
         updated_at = now()
       WHERE user_id = $1 AND id = $2 AND status IN ('pending', 'drafted') RETURNING ${COLUMNS}`,
      [this.uid(userId), id, status],
    );
    return rows[0] ? fromRow(rows[0]) : null;
  }
}
