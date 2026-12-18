// Contract test of the theme part of `Storage`, run against both implementations: LocalStorage by
// e2e.mjs and PostgresStorage by e2e-postgres.mjs. Both build this file with Vite (it imports the
// server modules) and call `themeStorageContract` on a storage of their own.
//
// It works on a storage that the server already seeded as well as on an empty one. Without `scratch`
// it leaves the seeded content as it found it (the extra theme it creates ends as a draft, out of the
// Lobby, and the prompt stays the same).

import assert from 'node:assert/strict';
import { loadInterviewContentWith } from '../../core/interview/content';
import { buildSystemPrompt } from '../../core/interview/prompt';
import { composeSessionContext, type ContextInput } from '../../core/interview/context';
import type { Storage } from '../storage';
import { listThemeSummaries, loadThemeContent, readContentSeed, seedThemeContent } from '../themeContent';

export { LocalStorage } from '../storage';
export { listThemeSummaries, loadThemeContent, readContentSeed, seedThemeContent } from '../themeContent';

const NAMES = { interviewer: 'Angela Martin', coach: 'Miguel' };

/** The prompt of today's YAML loader (the reference of the golden checks). */
export function yamlPrompt(contentDir: string): string {
  return buildSystemPrompt(loadInterviewContentWith(contentDir, 'mock-rapido-a1', null), NAMES, 'male');
}

/** The composed texts of a session context (the snapshot left out: it carries the theme version). */
function composedContext(input: ContextInput) {
  const c = composeSessionContext(input, NAMES, 'male');
  return { start: c.start, kickoff: c.kickoff, packs: c.packs };
}

/** The same context input with the theme, packs, libraries and company read from the YAML files. */
function yamlContextOf(input: ContextInput, contentDir: string): ContextInput {
  const seed = readContentSeed(contentDir);
  const b = seed.bundles.find((x) => x.theme.id === 'screening-call')!;
  return { ...input, themes: [{ theme: b.theme, packs: b.packs }], libraries: seed.libraries, company: b.company };
}

const isValidation = (re: RegExp) => (e: Error) => e.name === 'Error' && re.test(e.message);

/**
 * `userId`: an existing user (written as `updated_by`). `tag`: makes the ids this run creates unique.
 * `scratch`: a throwaway storage, where the library and company checks may add entries (they change
 * the prompt of every later interview). Returns what it saw, for the caller's own checks.
 */
export async function themeStorageContract(
  storage: Storage,
  o: { contentDir: string; userId: string; tag: string; scratch: boolean },
): Promise<{ seededNow: boolean }> {
  const seed = readContentSeed(o.contentDir);
  // The checks below use the old mock (theme screening-call); the seed holds every built-in theme.
  const bundle = seed.bundles.find((x) => x.theme.id === 'screening-call');
  assert.ok(bundle, 'the seed has the screening-call theme');
  const seededNow = await storage.seedThemeContent(seed);
  assert.equal(await storage.seedThemeContent(seed), false, 'the seed runs only on a storage without themes');
  assert.match(await seedThemeContent(storage, o.contentDir), /já estavam no armazenamento/);

  // What the seed wrote reads back the same.
  const themes = await storage.listThemes();
  assert.deepEqual(
    themes.find((t) => t.id === 'screening-call'),
    bundle.theme,
  );
  assert.deepEqual(await storage.getTheme('screening-call'), bundle.theme);
  assert.equal(await storage.getTheme('mock-rapido-a1'), null, 'the storage knows no aliases (the loader does)');
  assert.equal(await storage.getTheme('../x'), null);
  assert.equal(await storage.getTheme('nao-existe'), null);
  assert.deepEqual(await storage.getThemeVersion('screening-call', 1), bundle.theme);
  assert.equal(await storage.getThemeVersion('screening-call', 99), null);
  assert.deepEqual(await storage.listLevelPacks('screening-call'), bundle.packs);
  assert.deepEqual(await storage.listLevelPacks('nao-existe'), []);
  const grammar = await storage.listGrammarPoints();
  const phrases = await storage.listSurvivalPhrases();
  assert.deepEqual(grammar.slice(0, seed.libraries.grammarPoints.length), seed.libraries.grammarPoints);
  assert.deepEqual(phrases.slice(0, seed.libraries.survivalPhrases.length), seed.libraries.survivalPhrases);
  const companies = await storage.listCompanies();
  assert.deepEqual(companies[0], bundle.company, 'the seeded company is the default');

  // Golden: the prompt from the storage is the prompt from the YAML, byte for byte.
  const loaded = await loadThemeContent(storage, o.contentDir, 'mock-rapido-a1', null);
  assert.equal(loaded.source, 'storage');
  assert.equal(loaded.themeId, 'screening-call');
  assert.equal(loaded.version, 1);
  assert.equal(buildSystemPrompt(loaded.content, NAMES, 'male'), yamlPrompt(o.contentDir));
  // Golden of the session context (S5, what sessions really get): start and every block pack from the
  // storage are the ones from the YAML, byte for byte.
  assert.deepEqual(composedContext(loaded.content.context!), composedContext(yamlContextOf(loaded.content.context!, o.contentDir)));
  assert.equal((await loadThemeContent(storage, o.contentDir, 'screening-call', null)).source, 'storage');
  await assert.rejects(loadThemeContent(storage, o.contentDir, 'nao-existe', null), (e: Error) => e.name === 'ThemeNotFoundError');
  assert.ok((await listThemeSummaries(storage, o.contentDir)).some((t) => t.id === 'screening-call' && t.empresa_ficticia.nome === bundle.company.name));

  // A theme of our own: draft, published (snapshot kept), published again with the same version
  // (the first snapshot stays), back to draft (out of the Lobby and of new interviews).
  const id = `contract-${o.tag}`;
  const mine = { ...bundle.theme, id, title: 'Contract theme', status: 'draft' as const, version: 1 };
  await assert.rejects(storage.saveTheme({ ...mine, kind: 'quiz' }, o.userId), isValidation(/^Tema inválido: campo "kind"/));
  assert.equal(await storage.getTheme(id), null, 'an invalid theme is not written');
  assert.deepEqual(await storage.saveTheme(mine, o.userId), mine);
  assert.deepEqual(await storage.getTheme(id), mine);
  assert.equal(await storage.getThemeVersion(id, 1), null, 'a draft has no published snapshot');
  await assert.rejects(loadThemeContent(storage, o.contentDir, id, null), (e: Error) => e.name === 'ThemeNotFoundError');
  assert.equal((await listThemeSummaries(storage, o.contentDir)).some((t) => t.id === id), false);
  const published = { ...mine, status: 'published' as const };
  await storage.saveTheme(published, null);
  assert.deepEqual(await storage.getThemeVersion(id, 1), published);
  await storage.saveTheme({ ...published, title: 'Changed without a new version' }, o.userId);
  assert.equal((await storage.getThemeVersion(id, 1))?.title, 'Contract theme', 'the published snapshot does not change');
  assert.equal((await storage.getTheme(id))?.title, 'Changed without a new version');
  assert.ok((await listThemeSummaries(storage, o.contentDir)).some((t) => t.id === id));
  assert.equal((await loadThemeContent(storage, o.contentDir, id, null)).source, 'storage');
  assert.ok((await storage.listThemes()).map((t) => t.id).indexOf(id) < (await storage.listThemes()).map((t) => t.id).indexOf('screening-call'), 'themes by id');

  // Level packs of that theme: checked against it, listed lowest level first, replaced by level.
  const [a1] = bundle.packs;
  await assert.rejects(storage.saveLevelPack({ ...a1, themeId: `nao-existe-${o.tag}` }), isValidation(/o tema não existe/));
  await assert.rejects(storage.saveLevelPack({ ...a1, themeId: id, frames: [{ blockId: 'nope', template: 'x', slots: {} }] }), isValidation(/bloco "nope"/));
  const b1 = { ...a1, themeId: id, level: 'B1' as const, hintTiming: 'after-attempt' as const, modelAnswers: [] };
  await storage.saveLevelPack(b1);
  await storage.saveLevelPack({ ...a1, themeId: id });
  assert.deepEqual((await storage.listLevelPacks(id)).map((p) => p.level), ['A1', 'B1']);
  await storage.saveLevelPack({ ...b1, hintTiming: 'immediate' });
  assert.deepEqual((await storage.listLevelPacks(id)).map((p) => [p.level, p.hintTiming]), [['A1', 'immediate'], ['B1', 'immediate']]);
  assert.deepEqual(await storage.listLevelPacks('screening-call'), bundle.packs, 'other themes are untouched');

  // The contract theme leaves the Lobby; the seeded content still gives the same prompt.
  await storage.saveTheme({ ...mine, title: 'Contract theme (done)' }, o.userId);
  const again = await loadThemeContent(storage, o.contentDir, 'mock-rapido-a1', null);
  assert.equal(buildSystemPrompt(again.content, NAMES, 'male'), yamlPrompt(o.contentDir));

  // Libraries: a new entry goes to the end, an update keeps its place. Companies: a new default takes
  // the place of the old one. Only on a throwaway storage: the libraries go into the prompt.
  if (!o.scratch) return { seededNow };
  const g = { id: `contract_${o.tag.replace(/-/g, '_')}`, kind: 'check' as const, rule: 'Regra do teste.', examples: [], wrong: ['x'], right: ['y'] };
  await storage.saveGrammarPoint(g);
  await storage.saveGrammarPoint({ ...seed.libraries.grammarPoints[0], rule: 'Mudou.' });
  const g2 = await storage.listGrammarPoints();
  assert.equal(g2[0].id, seed.libraries.grammarPoints[0].id);
  assert.equal(g2[0].rule, 'Mudou.');
  assert.deepEqual(g2[g2.length - 1], g);
  await storage.saveGrammarPoint(seed.libraries.grammarPoints[0]);
  await assert.rejects(storage.saveGrammarPoint({ ...g, kind: 'other' }), isValidation(/^Ponto de gramática inválido/));
  const p = { id: g.id, kind: 'avoid' as const, phrases: [], guidancePt: 'Teste.' };
  await storage.saveSurvivalPhrase(p);
  const p2 = await storage.listSurvivalPhrases();
  assert.deepEqual(p2[p2.length - 1], p);
  assert.deepEqual(p2.slice(0, seed.libraries.survivalPhrases.length), seed.libraries.survivalPhrases);
  await assert.rejects(storage.saveSurvivalPhrase({ ...p, kind: 'use' }), isValidation(/^Expressão do kit inválida/));

  const acme = { id: `acme-${o.tag}`, name: 'Acme Contract', sector: 'Test', description: '', role: 'QA', stack: ['Go'], team: '', isDefault: true };
  await storage.saveCompany(acme);
  const c2 = await storage.listCompanies();
  assert.deepEqual(c2[0], acme);
  assert.equal(c2.filter((c) => c.isDefault).length, 1);
  await storage.saveCompany(bundle.company);
  const c3 = await storage.listCompanies();
  assert.deepEqual(c3[0], bundle.company);
  assert.deepEqual(c3.find((c) => c.id === acme.id), { ...acme, isDefault: false });
  await assert.rejects(storage.saveCompany({ ...acme, name: '' }), isValidation(/^Empresa inválida/));

  return { seededNow };
}

/** Fallback: a storage without themes gives the YAML content, with the same prompt. */
export async function yamlFallbackCheck(emptyStorage: Storage, contentDir: string) {
  assert.deepEqual(await emptyStorage.listThemes(), []);
  const loaded = await loadThemeContent(emptyStorage, contentDir, 'mock-rapido-a1', null);
  assert.equal(loaded.source, 'yaml');
  assert.equal(loaded.themeId, 'screening-call');
  assert.equal(buildSystemPrompt(loaded.content, NAMES, 'male'), yamlPrompt(contentDir));
  assert.deepEqual((await listThemeSummaries(emptyStorage, contentDir)).map((t) => t.id), readContentSeed(contentDir).bundles.map((b) => b.theme.id));
  await assert.rejects(loadThemeContent(emptyStorage, contentDir, 'nao-existe', null), (e: Error) => e.name === 'ThemeNotFoundError');
}
