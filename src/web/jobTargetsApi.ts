// window.api.web.jobs: the student's job targets (src/server/jobTargetsApi.ts, contract in
// src/shared/jobTargetsApi.ts).

import type { JobTargetsApi } from '../shared/jobTargetsApi';
import type { JobTarget } from '../shared/jobTargets';

type Call = <T>(method: string, path: string, body?: unknown) => Promise<T>;

export function jobTargetsApi(call: Call): JobTargetsApi {
  const at = (id: string) => `/api/jobs/${encodeURIComponent(id)}`;
  return {
    list: async () => (await call<{ jobs: JobTarget[] }>('GET', '/api/jobs')).jobs,
    get: async (id) => (await call<{ job: JobTarget }>('GET', at(id))).job,
    create: async (data) => (await call<{ job: JobTarget }>('POST', '/api/jobs', data)).job,
    save: async (id, data) => (await call<{ job: JobTarget }>('PUT', at(id), data)).job,
    remove: async (id) => {
      await call('DELETE', at(id));
    },
  };
}
