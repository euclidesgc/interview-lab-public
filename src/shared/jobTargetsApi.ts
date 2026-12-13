// Browser client contract of the job targets API (src/server/jobTargetsApi.ts):
//
//   GET    /api/jobs            → {jobs: JobTarget[]}   (archived included, newest first)
//   POST   /api/jobs            JobTargetInput → 201 {job}
//   GET    /api/jobs/:id        → {job}
//   PUT    /api/jobs/:id        JobTargetInput → {job}
//   DELETE /api/jobs/:id        → {ok: true}
//
// Errors: 400 vaga_invalida, 404 nao_encontrada, 409 vagas_demais (MAX_JOB_TARGETS). The cross-reference
// with the CV goes through the content-drafting flow: POST /api/content-imports {target: 'job',
// jobTargetId} (the server takes the posting text from the job; the CV and the candidate card stories go
// to the request as untrusted data), then apply writes `requirements` and `matchNotes` into the job.

import type { JobTarget, JobTargetInput } from './jobTargets';

export interface JobTargetsApi {
  list(): Promise<JobTarget[]>;
  get(id: string): Promise<JobTarget>;
  create(data: JobTargetInput): Promise<JobTarget>;
  save(id: string, data: JobTargetInput): Promise<JobTarget>;
  remove(id: string): Promise<void>;
}
