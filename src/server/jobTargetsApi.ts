// HTTP API of the student's job targets (contract: src/shared/jobTargetsApi.ts). Login required; every
// route sees only the user's own jobs (another user's job is 404).
//
//   GET    /api/jobs            → {jobs}   (archived included, newest first)
//   POST   /api/jobs            JobTargetInput → 201 {job}
//   GET    /api/jobs/:id        → {job}
//   PUT    /api/jobs/:id        JobTargetInput → {job}
//   DELETE /api/jobs/:id        → {ok: true}
//
// Errors: 400 `vaga_invalida` (validateJobTarget), 404 `nao_encontrada`, 409 `vagas_demais`
// (MAX_JOB_TARGETS), 405 for other methods.
//
// Story links: on POST and PUT, `matchNotes[].storyIds` that are not in the student's current candidate
// card (their profile stories) are DROPPED, not refused: a story deleted from the profile after the
// cross-reference must not make the job impossible to save. A note left with no evidence and no gap
// is still refused by the validation.
//
// DELETE also discards the open content imports of that job (target `job`): they hold a copy of the
// posting, and a pending one would otherwise block the drafting queue.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { isOpen } from '../shared/contentImports';
import { validateJobTarget, type JobTargetInput } from '../shared/jobTargets';
import { candidateCardOf } from '../core/profile';
import { HttpError, readJson, sendJson } from './http';
import { JobLimitError } from './jobTargetStore';
import type { Storage } from './storage';

/** 30 KB of posting with JSON escapes (\uXXXX) can pass 64 KB; requirements and notes add a little. */
const BODY_LIMIT = 200 * 1024;

const ROUTE_RE = /^\/api\/jobs(?:\/([^/]+))?$/;

const NOT_FOUND = () => new HttpError(404, 'Vaga não encontrada.', 'nao_encontrada');

/** Validates (400 `vaga_invalida`) and drops story links that are not in the candidate card. */
async function validInput(storage: Storage, userId: string, data: unknown): Promise<JobTargetInput> {
  let input: JobTargetInput;
  try {
    input = validateJobTarget(data);
  } catch (e) {
    throw new HttpError(400, (e as Error).message, 'vaga_invalida');
  }
  if (!input.matchNotes.some((m) => m.storyIds.length)) return input;
  const { profile } = await storage.getProfile(userId);
  const known = new Set(profile ? candidateCardOf(profile).stories.map((s) => s.id) : []);
  return { ...input, matchNotes: input.matchNotes.map((m) => ({ ...m, storyIds: m.storyIds.filter((s) => known.has(s)) })) };
}

/** Handles the route if it is one of these (true), else false. */
export async function handleJobTargetsApi(storage: Storage, req: IncomingMessage, res: ServerResponse, pathname: string, userId: string): Promise<boolean> {
  const m = ROUTE_RE.exec(pathname);
  if (!m) return false;
  const id = m[1];
  const method = req.method ?? 'GET';
  const jobs = storage.jobTargets;
  const body = async () => {
    const b = await readJson(req, BODY_LIMIT);
    if (b === null || typeof b !== 'object' || Array.isArray(b)) throw new HttpError(400, 'Vaga inválida: o pedido deve ser um objeto.', 'vaga_invalida');
    return b;
  };

  if (id === undefined) {
    if (method === 'GET') {
      sendJson(res, 200, { jobs: await jobs.list(userId) });
      return true;
    }
    if (method === 'POST') {
      const input = await validInput(storage, userId, await body());
      try {
        sendJson(res, 201, { job: await jobs.create(userId, input) });
      } catch (e) {
        if (e instanceof JobLimitError) throw new HttpError(409, e.message, 'vagas_demais');
        throw e;
      }
      return true;
    }
    req.resume();
    throw new HttpError(405, 'Método não permitido.');
  }

  switch (method) {
    case 'GET': {
      const job = await jobs.get(userId, id);
      if (!job) throw NOT_FOUND();
      sendJson(res, 200, { job });
      return true;
    }
    case 'PUT': {
      if (!(await jobs.get(userId, id))) {
        req.resume();
        throw NOT_FOUND();
      }
      const job = await jobs.save(userId, id, await validInput(storage, userId, await body()));
      if (!job) throw NOT_FOUND();
      sendJson(res, 200, { job });
      return true;
    }
    case 'DELETE': {
      req.resume();
      if (!(await jobs.remove(userId, id))) throw NOT_FOUND();
      for (const imp of await storage.contentImports.list(userId)) {
        if (imp.target === 'job' && imp.params.jobTargetId === id && isOpen(imp)) await storage.contentImports.finish(userId, imp.id, 'discarded');
      }
      sendJson(res, 200, { ok: true });
      return true;
    }
    default:
      req.resume();
      throw new HttpError(405, 'Método não permitido.');
  }
}
