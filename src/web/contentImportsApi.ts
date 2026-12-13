// window.api.web.contentImports: content imports drafted by the user's Claude (src/server/contentDrafting.ts).

import type { ContentImportsApi } from '../shared/contentImportsApi';

type Call = <T>(method: string, path: string, body?: unknown) => Promise<T>;

export function contentImportsApi(call: Call): ContentImportsApi {
  const at = (id: string) => `/api/content-imports/${encodeURIComponent(id)}`;
  return {
    list: () => call('GET', '/api/content-imports'),
    create: (req) => call('POST', '/api/content-imports', req),
    get: (id) => call('GET', at(id)),
    prompt: (id) => call('GET', `${at(id)}/prompt`),
    submitReply: (id, reply) => call('PUT', `${at(id)}/draft`, { reply }),
    apply: (id, body) => call('POST', `${at(id)}/apply`, body),
    discard: (id) => call('POST', `${at(id)}/discard`),
  };
}
