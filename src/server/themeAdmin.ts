// Theme editor API ("Conteúdo" screen), admin only. Themes are global (question 2 of the plan): only
// the system admin reads drafts and writes; everyone else gets 403 `somente_admin`, decided before the
// body is read. Versioning rules: src/shared/themeAdmin.ts.
//
//   GET    /api/themes                       list + grammar library ids
//   POST   /api/themes                       create (draft v1); 409 if the id exists or is an alias
//   GET    /api/themes/:id                   theme (working copy), packs, live version
//   PUT    /api/themes/:id                   save the core as a draft of the next version
//   DELETE /api/themes/:id                   delete (versions and packs too); 409 for a repository theme
//   POST   /api/themes/:id/publish           publish the draft as a new version; 409 if nothing to publish
//   POST   /api/themes/:id/preview           system prompt of an unsaved draft (writes nothing)
//   PUT    /api/themes/:id/packs/:level      save a support pack (live at once: packs are not versioned)
//   DELETE /api/themes/:id/packs/:level      delete a support pack

import type { IncomingMessage, ServerResponse } from 'node:http';
import { AVATARS, castSpeakerNames, DEFAULT_CAST } from '../shared/avatars';
import type { WebUser } from '../shared/types';
import { THEME_ALIASES, isReservedThemeId, validateLevelPack, validateTheme, type CefrLevel, type Theme, type ThemeLevelPack } from '../shared/themes';
import { draftVersionOf, isCefrLevel, liveVersionOf, type ThemeDetail, type ThemeListResult, type ThemePreviewResult } from '../shared/themeAdmin';
import { resolveLevelPack } from '../shared/themes';
import { composeSessionContext } from '../core/interview/context';
import { resolveLevelProfile } from '../shared/levelProfiles';
import { HttpError, readJson, sendJson } from './http';
import { StorageError, type Storage } from './storage';
import { readContentSeed } from './themeContent';

/** A theme with full packs fits easily; the generic API limit (64 KB) could be tight for a big pack. */
const THEME_JSON_LIMIT = 512 * 1024;
const ROUTE_RE = /^\/api\/themes(?:\/([^/]+)(?:\/(publish|preview|packs\/([^/]+)))?)?$/;

export interface ThemeAdminDeps {
  storage: Storage;
  contentDir: string;
}

/** Validation errors (plain Error, pt-BR) become 400; storage failures keep their 503. */
function badRequest(e: unknown): never {
  if (e instanceof StorageError || e instanceof HttpError) throw e;
  throw new HttpError(400, (e as Error).message);
}

function obj(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'O corpo deve ser um objeto JSON.');
  return v as Record<string, unknown>;
}

/** Canonical JSON (sorted keys) to compare two themes. */
function canon(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1))) : x,
  );
}

export function createThemeAdmin({ storage, contentDir }: ThemeAdminDeps) {
  async function detail(id: string): Promise<ThemeDetail> {
    const theme = await storage.getTheme(id);
    if (!theme) throw new HttpError(404, 'Tema não encontrado.');
    return { theme, packs: await storage.listLevelPacks(id), liveVersion: liveVersionOf(theme) };
  }

  async function stored(id: string): Promise<Theme> {
    const theme = await storage.getTheme(id);
    if (!theme) throw new HttpError(404, 'Tema não encontrado.');
    return theme;
  }

  /** The packs must still point to blocks and questions of `theme`. */
  function checkPacks(theme: Theme, packs: ThemeLevelPack[]) {
    for (const p of packs) {
      try {
        validateLevelPack(p, theme);
      } catch (e) {
        throw new HttpError(400, `O apoio ${p.level} não combina com o tema: ${(e as Error).message} Ajuste o apoio antes.`);
      }
    }
  }

  async function list(): Promise<ThemeListResult> {
    const [themes, grammar] = await Promise.all([storage.listThemes(), storage.listGrammarPoints()]);
    const items = await Promise.all(
      themes.map(async (t) => ({
        id: t.id,
        title: t.title,
        kind: t.kind,
        status: t.status,
        version: t.version,
        liveVersion: liveVersionOf(t),
        packLevels: (await storage.listLevelPacks(t.id)).map((p) => p.level),
      })),
    );
    return { themes: items, grammarPointIds: grammar.map((g) => g.id) };
  }

  async function create(body: unknown, uid: string): Promise<ThemeDetail> {
    const b = obj(body);
    const id = typeof b.id === 'string' ? b.id.trim() : '';
    if (isReservedThemeId(id)) throw new HttpError(400, `O id "${id}" é reservado pelo app; escolha outro.`);
    if (id && (Object.hasOwn(THEME_ALIASES, id) || (await storage.getTheme(id)))) throw new HttpError(409, `Já existe um tema com o id "${id}".`, 'tema_existe');
    let theme: Theme;
    try {
      theme = validateTheme({ ...b, status: 'draft', version: 1 });
    } catch (e) {
      badRequest(e);
    }
    await storage.saveTheme(theme, uid);
    return detail(theme.id);
  }

  async function save(id: string, body: unknown, uid: string): Promise<ThemeDetail> {
    const current = await stored(id);
    const b = obj(body);
    if (b.id !== undefined && b.id !== id) throw new HttpError(400, 'O id do tema não pode mudar.');
    // A published theme sent back unchanged stays published (no empty draft).
    if (current.status === 'published') {
      let same: Theme | null = null;
      try {
        same = validateTheme({ ...b, id, status: current.status, version: current.version });
      } catch {
        // invalid: reported below
      }
      if (same && canon(same) === canon(current)) return detail(id);
    }
    let theme: Theme;
    try {
      theme = validateTheme({ ...b, id, status: 'draft', version: draftVersionOf(current) });
    } catch (e) {
      badRequest(e);
    }
    checkPacks(theme, await storage.listLevelPacks(id));
    await storage.saveTheme(theme, uid);
    return detail(id);
  }

  async function publish(id: string, uid: string): Promise<ThemeDetail> {
    const current = await stored(id);
    if (current.status === 'published') throw new HttpError(409, 'Não há rascunho para publicar: esta versão já está publicada.', 'nada_a_publicar');
    if (await storage.getThemeVersion(id, current.version)) throw new HttpError(409, `A versão ${current.version} já foi publicada.`, 'versao_existe');
    checkPacks(current, await storage.listLevelPacks(id));
    await storage.saveTheme({ ...current, status: 'published' }, uid);
    return detail(id);
  }

  async function remove(id: string) {
    await stored(id);
    // A theme that is also in the repository YAML would come back from there (fallback): refuse.
    let fromRepo = false;
    try {
      fromRepo = readContentSeed(contentDir).bundles.some((b) => b.theme.id === id);
    } catch {
      // no readable YAML: nothing would come back
    }
    if (fromRepo) throw new HttpError(409, 'Este tema vem dos arquivos do repositório e voltaria de lá se fosse apagado. Edite-o em vez de apagar.', 'tema_do_repositorio');
    await storage.deleteTheme(id);
  }

  async function savePack(id: string, level: CefrLevel, body: unknown): Promise<ThemeDetail> {
    await stored(id);
    try {
      await storage.saveLevelPack({ ...obj(body), themeId: id, level });
    } catch (e) {
      badRequest(e);
    }
    return detail(id);
  }

  async function removePack(id: string, level: CefrLevel): Promise<ThemeDetail> {
    await stored(id);
    if (!(await storage.deleteLevelPack(id, level))) throw new HttpError(404, `O tema não tem apoio ${level}.`);
    return detail(id);
  }

  async function preview(id: string, body: unknown): Promise<ThemePreviewResult> {
    const current = await stored(id);
    const b = obj(body);
    const level = b.level ?? 'A1';
    if (!isCefrLevel(level)) throw new HttpError(400, 'Nível inválido: use A1, A2, B1, B2, C1 ou C2.');
    let theme: Theme = current;
    let packs: ThemeLevelPack[];
    try {
      if (b.theme !== undefined && b.theme !== null) theme = validateTheme({ ...obj(b.theme), id, status: 'draft', version: draftVersionOf(current) });
      packs = Array.isArray(b.packs)
        ? b.packs.map((p) => validateLevelPack({ ...obj(p), themeId: id }, theme))
        : await storage.listLevelPacks(id);
      if (!Array.isArray(b.packs)) checkPacks(theme, packs);
    } catch (e) {
      badRequest(e);
    }
    const [companies, grammarPoints, survivalPhrases, levelOverrides] = await Promise.all([
      storage.listCompanies(),
      storage.listGrammarPoints(),
      storage.listSurvivalPhrases(),
      storage.listLevelProfiles(),
    ]);
    const company = companies[0];
    if (!company) throw new HttpError(409, 'Nenhuma empresa de prática cadastrada.');
    // The same level profile an interview at this level gets (admin override or default).
    const levelProfile = resolveLevelProfile(levelOverrides, level);
    // What a session at this level gets (src/core/interview/context.ts): the start, then every block pack.
    const ctx = composeSessionContext(
      { themes: [{ theme, packs }], libraries: { grammarPoints, survivalPhrases }, company, level, levelProfile, card: null },
      castSpeakerNames(DEFAULT_CAST),
      AVATARS[DEFAULT_CAST.coach].gender,
    );
    const prompt = [ctx.start, ...Object.values(ctx.packs)].join('\n\n');
    return { prompt, packLevel: resolveLevelPack(packs, level)?.level ?? null, chars: prompt.length };
  }

  /** Handles /api/themes...; false when the path is not one of these routes. */
  async function handle(req: IncomingMessage, res: ServerResponse, pathname: string, method: string, user: WebUser): Promise<boolean> {
    const m = ROUTE_RE.exec(pathname);
    if (!m) return false;
    // Only the admin, decided by the user the login resolved (never the request), before the body.
    if (user.admin !== true) {
      req.resume();
      throw new HttpError(403, 'Só o administrador do sistema pode editar os temas.', 'somente_admin');
    }
    const [, rawId, action, rawLevel] = m;
    let id: string | undefined;
    try {
      id = rawId === undefined ? undefined : decodeURIComponent(rawId);
    } catch {
      req.resume();
      throw new HttpError(404, 'Tema não encontrado.');
    }
    const uid = user.userId;
    const read = () => readJson(req, THEME_JSON_LIMIT);
    const send = (v: unknown) => sendJson(res, 200, v);

    if (id === undefined) {
      if (method === 'GET') return send(await list());
      if (method === 'POST') return send(await create(await read(), uid));
    } else if (action === undefined) {
      if (method === 'GET') return send(await detail(id));
      if (method === 'PUT') return send(await save(id, await read(), uid));
      if (method === 'DELETE') {
        req.resume();
        await remove(id);
        return send({ ok: true });
      }
    } else if (action === 'publish') {
      if (method === 'POST') {
        req.resume();
        return send(await publish(id, uid));
      }
    } else if (action === 'preview') {
      if (method === 'POST') return send(await preview(id, await read()));
    } else {
      if (!isCefrLevel(rawLevel)) {
        req.resume();
        throw new HttpError(404, 'Nível inválido: use A1, A2, B1, B2, C1 ou C2.');
      }
      if (method === 'PUT') return send(await savePack(id, rawLevel, await read()));
      if (method === 'DELETE') {
        req.resume();
        return send(await removePack(id, rawLevel));
      }
    }
    req.resume();
    throw new HttpError(405, 'Método não permitido.');
  }

  return { handle };
}
