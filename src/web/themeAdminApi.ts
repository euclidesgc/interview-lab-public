// window.api.web.themes: the admin-only theme API (src/server/themeAdmin.ts).

import type { ThemeAdminApi, ThemeDetail, ThemeListResult, ThemePreviewResult } from '../shared/themeAdmin';

type Call = <T>(method: string, path: string, body?: unknown) => Promise<T>;

export function themeAdminApi(call: Call): ThemeAdminApi {
  const t = (id: string) => `/api/themes/${encodeURIComponent(id)}`;
  return {
    list: () => call<ThemeListResult>('GET', '/api/themes'),
    get: (id) => call<ThemeDetail>('GET', t(id)),
    create: (theme) => call<ThemeDetail>('POST', '/api/themes', theme),
    save: (id, theme) => call<ThemeDetail>('PUT', t(id), theme),
    publish: (id) => call<ThemeDetail>('POST', `${t(id)}/publish`),
    remove: async (id) => {
      await call<unknown>('DELETE', t(id));
    },
    savePack: (id, level, pack) => call<ThemeDetail>('PUT', `${t(id)}/packs/${level}`, pack),
    removePack: (id, level) => call<ThemeDetail>('DELETE', `${t(id)}/packs/${level}`),
    preview: (id, req) => call<ThemePreviewResult>('POST', `${t(id)}/preview`, req),
  };
}
