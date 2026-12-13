// Job targets (src/shared/jobTargets.ts): the store interface and the disk version
// (IL_DATA_DIR/job-targets.json, one file for every user, like content-imports.json). The Postgres
// version is src/server/postgres/jobTargets.ts (table job_targets, migration 9). Every method is scoped
// to the owner: another user's job is "not found". Personal data: never logged.

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { MAX_JOB_TARGETS, validateJobTarget, validateMatchNotes, validateRequirements, type JobMatchNote, type JobRequirement, type JobTarget, type JobTargetInput } from '../shared/jobTargets';

export interface JobTargetStore {
  /** The user's jobs, newest first (archived included). */
  list(userId: string): Promise<JobTarget[]>;
  get(userId: string, id: string): Promise<JobTarget | null>;
  /** Validated input (`validateJobTarget`). Rejects (pt-BR) past MAX_JOB_TARGETS. */
  create(userId: string, data: JobTargetInput): Promise<JobTarget>;
  /** Replaces the editable fields. Null if not found. */
  save(userId: string, id: string, data: JobTargetInput): Promise<JobTarget | null>;
  /** Writes requirements and match notes only (the drafting flow's apply). Null if not found. */
  saveMatch(userId: string, id: string, requirements: JobRequirement[], matchNotes: JobMatchNote[]): Promise<JobTarget | null>;
  remove(userId: string, id: string): Promise<boolean>;
}

export const JOB_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** `create` past MAX_JOB_TARGETS (the API answers 409 `vagas_demais`). */
export class JobLimitError extends Error {
  constructor() {
    super(`Você já tem ${MAX_JOB_TARGETS} vagas. Apague alguma antes de colar outra.`);
    this.name = 'JobLimitError';
  }
}

export const isJobId = (id: unknown): id is string => typeof id === 'string' && JOB_ID_RE.test(id);

/**
 * A stored record read back through the same validation (both storages): null when it does not pass
 * (the caller treats it as absent; nothing of its content is logged). Match notes that point to a
 * requirement that no longer exists are dropped instead of losing the whole job.
 */
export function readStoredJob(raw: {
  id: unknown;
  userId: unknown;
  title: unknown;
  company: unknown;
  companyMode: unknown;
  markdown: unknown;
  requirements: unknown;
  matchNotes: unknown;
  archived: unknown;
  createdAt: unknown;
  updatedAt: unknown;
}): JobTarget | null {
  try {
    if (!isJobId(raw.id) || typeof raw.userId !== 'string' || typeof raw.createdAt !== 'string' || typeof raw.updatedAt !== 'string') return null;
    const requirements = validateRequirements(raw.requirements);
    const ids = new Set(requirements.map((r) => r.id));
    const notes = Array.isArray(raw.matchNotes) ? raw.matchNotes.filter((m) => m && typeof m === 'object' && ids.has((m as { requirementId?: unknown }).requirementId as string)) : [];
    const v = validateJobTarget({ ...raw, requirements, matchNotes: validateMatchNotes(notes, requirements) });
    return { id: raw.id, userId: raw.userId, ...v, createdAt: raw.createdAt, updatedAt: raw.updatedAt };
  } catch {
    return null;
  }
}

const byNewest = (a: JobTarget, b: JobTarget) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);

const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Disk version: one JSON file for every user. Each method reads, changes and writes with no await in between. */
export class LocalJobTargets implements JobTargetStore {
  private readonly file: string;
  /** Checks the user id (throws "Usuário inválido."), like the Postgres version. */
  private readonly uid: (userId: string) => string;
  private last = '';

  constructor(dataDir: string, uid: (userId: string) => string = (u) => u) {
    this.file = path.join(dataDir, 'job-targets.json');
    this.uid = uid;
  }

  /** Raw records (unreadable file → none; the next write replaces it). */
  private readRaw(): Record<string, unknown>[] {
    if (!existsSync(this.file)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as { jobs?: unknown };
      return Array.isArray(parsed.jobs) ? parsed.jobs.filter((j): j is Record<string, unknown> => !!j && typeof j === 'object' && !Array.isArray(j)) : [];
    } catch {
      console.log('[dados] job-targets.json ilegível; tratado como vazio');
      return [];
    }
  }

  private read(): JobTarget[] {
    return this.readRaw()
      .map((r) => readStoredJob(r as Parameters<typeof readStoredJob>[0]))
      .filter((j): j is JobTarget => j !== null);
  }

  /** Writes the raw list: a record this version cannot read is kept as it was. */
  private write(all: unknown[]) {
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ jobs: all }, null, 2));
    renameSync(tmp, this.file);
  }

  /** ISO time that always moves forward (two writes in the same millisecond still sort). */
  private now(): string {
    let t = new Date().toISOString();
    if (t <= this.last) t = new Date(Date.parse(this.last) + 1).toISOString();
    this.last = t;
    return t;
  }

  async list(userId: string): Promise<JobTarget[]> {
    this.uid(userId);
    return this.read().filter((j) => j.userId === userId).sort(byNewest);
  }

  async get(userId: string, id: string): Promise<JobTarget | null> {
    this.uid(userId);
    if (!isJobId(id)) return null;
    return this.read().find((j) => j.userId === userId && j.id === id) ?? null;
  }

  async create(userId: string, data: JobTargetInput): Promise<JobTarget> {
    this.uid(userId);
    const all = this.readRaw();
    if (this.read().filter((j) => j.userId === userId).length >= MAX_JOB_TARGETS) throw new JobLimitError();
    const at = this.now();
    const job: JobTarget = { id: randomUUID(), userId, ...copy(data), createdAt: at, updatedAt: at };
    all.push(job as unknown as Record<string, unknown>);
    this.write(all);
    return copy(job);
  }

  private change(userId: string, id: string, fn: (j: JobTarget) => void): JobTarget | null {
    this.uid(userId);
    if (!isJobId(id)) return null;
    const all = this.readRaw();
    const i = all.findIndex((r) => r.userId === userId && r.id === id);
    const job = i < 0 ? null : readStoredJob(all[i] as Parameters<typeof readStoredJob>[0]);
    if (!job) return null;
    fn(job);
    job.updatedAt = this.now();
    all[i] = job as unknown as Record<string, unknown>;
    this.write(all);
    return copy(job);
  }

  async save(userId: string, id: string, data: JobTargetInput): Promise<JobTarget | null> {
    return this.change(userId, id, (j) => Object.assign(j, copy(data)));
  }

  async saveMatch(userId: string, id: string, requirements: JobRequirement[], matchNotes: JobMatchNote[]): Promise<JobTarget | null> {
    return this.change(userId, id, (j) => {
      j.requirements = copy(requirements);
      j.matchNotes = copy(matchNotes);
    });
  }

  async remove(userId: string, id: string): Promise<boolean> {
    this.uid(userId);
    if (!isJobId(id)) return false;
    const all = this.readRaw();
    const rest = all.filter((r) => !(r.userId === userId && r.id === id));
    if (rest.length === all.length) return false;
    this.write(rest);
    return true;
  }
}
