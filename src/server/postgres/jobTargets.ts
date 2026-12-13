// Job targets in Postgres (table `job_targets`, migration 9). Same behaviour as the disk version
// (src/server/jobTargetStore.ts): every query filters by the owner, an invalid id is "not found", and
// rows are read back through the same validation (a row that does not pass is treated as absent).
// Personal data: no content in the log.

import { randomUUID } from 'node:crypto';
import { MAX_JOB_TARGETS, type JobMatchNote, type JobRequirement, type JobTarget, type JobTargetInput } from '../../shared/jobTargets';
import { JobLimitError, isJobId, readStoredJob, type JobTargetStore } from '../jobTargetStore';
import type { Db } from './db';

interface Row {
  id: string;
  user_id: string;
  title: string;
  company: string;
  company_mode: string;
  markdown: string;
  requirements: unknown;
  match_notes: unknown;
  archived: boolean;
  created_at: Date;
  updated_at: Date;
}

const COLUMNS = 'id, user_id, title, company, company_mode, markdown, requirements, match_notes, archived, created_at, updated_at';

function fromRow(r: Row | undefined): JobTarget | null {
  if (!r) return null;
  return readStoredJob({
    id: r.id,
    userId: r.user_id,
    title: r.title,
    company: r.company,
    companyMode: r.company_mode,
    markdown: r.markdown,
    requirements: r.requirements,
    matchNotes: r.match_notes,
    archived: r.archived,
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
    updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : r.updated_at,
  });
}

export class PgJobTargets implements JobTargetStore {
  private readonly db: Db;
  /** Checks the user id (throws "Usuário inválido."). */
  private readonly uid: (userId: string) => string;

  constructor(db: Db, uid: (userId: string) => string) {
    this.db = db;
    this.uid = uid;
  }

  async list(userId: string): Promise<JobTarget[]> {
    const { rows } = await this.db.query<Row>('ler as vagas', `SELECT ${COLUMNS} FROM job_targets WHERE user_id = $1 ORDER BY created_at DESC, id DESC`, [
      this.uid(userId),
    ]);
    return rows.map(fromRow).filter((j): j is JobTarget => j !== null);
  }

  async get(userId: string, id: string): Promise<JobTarget | null> {
    const uid = this.uid(userId);
    if (!isJobId(id)) return null;
    const { rows } = await this.db.query<Row>('ler a vaga', `SELECT ${COLUMNS} FROM job_targets WHERE user_id = $1 AND id = $2`, [uid, id]);
    return fromRow(rows[0]);
  }

  async create(userId: string, data: JobTargetInput): Promise<JobTarget> {
    const uid = this.uid(userId);
    // One transaction with a per-user lock: two creates at once cannot both pass the limit.
    const row = await this.db.transaction('gravar a vaga', async (q) => {
      await q("SELECT pg_advisory_xact_lock(hashtext('job_targets:' || $1))", [uid]);
      const { rows: n } = await q<{ n: number }>('SELECT count(*)::int AS n FROM job_targets WHERE user_id = $1', [uid]);
      if (n[0].n >= MAX_JOB_TARGETS) return null;
      const { rows } = await q<Row>(
        `INSERT INTO job_targets (id, user_id, title, company, company_mode, markdown, requirements, match_notes, archived)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9) RETURNING ${COLUMNS}`,
        [randomUUID(), uid, data.title, data.company, data.companyMode, data.markdown, JSON.stringify(data.requirements), JSON.stringify(data.matchNotes), data.archived],
      );
      return rows[0];
    });
    if (!row) throw new JobLimitError();
    const job = fromRow(row);
    if (!job) throw new Error('A vaga gravada não pôde ser lida de volta.');
    return job;
  }

  async save(userId: string, id: string, data: JobTargetInput): Promise<JobTarget | null> {
    const uid = this.uid(userId);
    if (!isJobId(id)) return null;
    const { rows } = await this.db.query<Row>(
      'gravar a vaga',
      `UPDATE job_targets SET title = $3, company = $4, company_mode = $5, markdown = $6, requirements = $7::jsonb, match_notes = $8::jsonb,
         archived = $9, updated_at = now()
       WHERE user_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
      [uid, id, data.title, data.company, data.companyMode, data.markdown, JSON.stringify(data.requirements), JSON.stringify(data.matchNotes), data.archived],
    );
    return fromRow(rows[0]);
  }

  async saveMatch(userId: string, id: string, requirements: JobRequirement[], matchNotes: JobMatchNote[]): Promise<JobTarget | null> {
    const uid = this.uid(userId);
    if (!isJobId(id)) return null;
    const { rows } = await this.db.query<Row>(
      'gravar os requisitos da vaga',
      `UPDATE job_targets SET requirements = $3::jsonb, match_notes = $4::jsonb, updated_at = now()
       WHERE user_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
      [uid, id, JSON.stringify(requirements), JSON.stringify(matchNotes)],
    );
    return fromRow(rows[0]);
  }

  async remove(userId: string, id: string): Promise<boolean> {
    const uid = this.uid(userId);
    if (!isJobId(id)) return false;
    const r = await this.db.query('apagar a vaga', 'DELETE FROM job_targets WHERE user_id = $1 AND id = $2', [uid, id]);
    return (r.rowCount ?? 0) > 0;
  }
}
