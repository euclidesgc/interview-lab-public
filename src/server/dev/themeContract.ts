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
import type { Storage, ThemeSeedResult } from '../storage';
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

const NOTHING: ThemeSeedResult = { firstBoot: false, themeIds: [], grammarPoints: 0, survivalPhrases: 0, companies: 0 };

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
  const seededNow = (await storage.seedThemeContent(seed)).firstBoot;
  assert.deepEqual(await storage.seedThemeContent(seed), NOTHING, 'a second run adds nothing');
  assert.match(await seedThemeContent(storage, o.contentDir), /nada faltava/);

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

/**
 * The incremental boot seed (src/server/themeContent.ts) on a throwaway, EMPTY storage: it is first
 * made to look like an install of the older code (only screening-call, part of the libraries, the
 * company, no offered record), then booted again and again. `userId`: an existing user.
 */
export async function themeSeedUpgradeContract(storage: Storage, o: { contentDir: string; userId: string }): Promise<void> {
  assert.deepEqual(await storage.listThemes(), [], 'needs an empty storage');
  const seed = readContentSeed(o.contentDir);
  const old = seed.bundles.find((b) => b.theme.id === 'screening-call')!;
  const others = seed.bundles.filter((b) => b.theme.id !== 'screening-call').map((b) => b.theme.id);
  assert.ok(others.length > 0, 'the seed has new themes');
  // The older install: its theme, packs, company and the first library items.
  const oldGrammar = seed.libraries.grammarPoints.slice(0, Math.ceil(seed.libraries.grammarPoints.length / 2));
  const oldPhrases = seed.libraries.survivalPhrases.slice(0, Math.ceil(seed.libraries.survivalPhrases.length / 2));
  for (const g of oldGrammar) await storage.saveGrammarPoint(g);
  for (const x of oldPhrases) await storage.saveSurvivalPhrase(x);
  await storage.saveCompany(old.company);
  await storage.saveTheme(old.theme, null);
  for (const p of old.packs) await storage.saveLevelPack(p);
  // An admin edited the theme, one of its packs and a grammar point.
  const edited = { ...old.theme, title: 'Screening (editado pelo admin)', version: 2 };
  await storage.saveTheme(edited, o.userId);
  if (old.packs[0]) await storage.saveLevelPack({ ...old.packs[0], hintTiming: old.packs[0].hintTiming === 'immediate' ? 'after-attempt' : 'immediate' });
  await storage.saveGrammarPoint({ ...oldGrammar[0], rule: 'Regra editada pelo admin.' });
  const snapshot = async () =>
    JSON.stringify({
      theme: await storage.getTheme('screening-call'),
      v1: await storage.getThemeVersion('screening-call', 1),
      v2: await storage.getThemeVersion('screening-call', 2),
      packs: await storage.listLevelPacks('screening-call'),
      grammar: (await storage.listGrammarPoints()).slice(0, oldGrammar.length),
      phrases: await storage.listSurvivalPhrases(),
      companies: await storage.listCompanies(),
    });
  const before = await snapshot();

  // First boot of the new code: the missing themes and library items, nothing that exists.
  const line = await seedThemeContent(storage, o.contentDir);
  assert.match(line, new RegExp(`conteúdo embutido novo gravado: ${others.length} tema\\(s\\) \\(${others.join(', ')}\\), ${seed.libraries.grammarPoints.length - oldGrammar.length} pontos de gramática, ${seed.libraries.survivalPhrases.length - oldPhrases.length} expressões do kit$`));
  const after = JSON.parse(await snapshot());
  const was = JSON.parse(before);
  assert.deepEqual(after.theme, was.theme, 'the edited theme is untouched');
  assert.equal(JSON.stringify(after.theme), JSON.stringify(was.theme), 'byte for byte');
  assert.deepEqual(after.v1, was.v1);
  assert.deepEqual(after.v2, was.v2);
  assert.deepEqual(after.packs, was.packs, 'its packs are untouched');
  assert.deepEqual(after.grammar, was.grammar, 'the old grammar points (one edited) are untouched, in place');
  assert.deepEqual(after.companies, was.companies, 'no second company');
  assert.deepEqual(after.phrases.slice(0, oldPhrases.length), was.phrases);
  assert.deepEqual((await storage.listGrammarPoints()).map((g) => g.id), seed.libraries.grammarPoints.map((g) => g.id));
  assert.deepEqual((await storage.listSurvivalPhrases()).map((x) => x.id), seed.libraries.survivalPhrases.map((x) => x.id));
  for (const id of others) {
    const b = seed.bundles.find((x) => x.theme.id === id)!;
    assert.deepEqual(await storage.getTheme(id), b.theme);
    assert.equal(b.theme.status, 'published');
    assert.deepEqual(await storage.getThemeVersion(id, b.theme.version), b.theme);
    assert.deepEqual(await storage.listLevelPacks(id), b.packs);
  }
  const grammarIds = new Set((await storage.listGrammarPoints()).map((g) => g.id));
  for (const t of await storage.listThemes()) {
    for (const b of t.blocks) for (const id of [...b.grammarPointIds, ...b.questions.flatMap((q) => q.checks)]) assert.ok(grammarIds.has(id), `${t.id}: ${id}`);
  }

  // Second boot: nothing.
  assert.deepEqual(await storage.seedThemeContent(seed), NOTHING);
  assert.match(await seedThemeContent(storage, o.contentDir), /^conteúdo embutido completo: nada faltava/);

  // A built-in theme the admin deleted stays deleted; with every theme deleted, none comes back.
  const gone = others[0];
  assert.equal(await storage.deleteTheme(gone), true);
  assert.deepEqual(await storage.seedThemeContent(seed), NOTHING);
  assert.equal(await storage.getTheme(gone), null);
  for (const t of await storage.listThemes()) await storage.deleteTheme(t.id);
  assert.deepEqual(await storage.seedThemeContent(seed), NOTHING, 'the offered record wins over an empty storage');
  assert.deepEqual(await storage.listThemes(), []);

  // A new built-in theme of a later release arrives once, even with two boots at the same time.
  const extra = { ...seed.bundles[0], theme: { ...seed.bundles[0].theme, id: 'contract-new-builtin' } };
  extra.packs = extra.packs.map((p) => ({ ...p, themeId: extra.theme.id }));
  const next = { ...seed, bundles: [...seed.bundles, extra] };
  const both = await Promise.all([storage.seedThemeContent(next), storage.seedThemeContent(next)]);
  assert.deepEqual(both.map((r) => r.themeIds).flat(), ['contract-new-builtin'], 'only one of the two boots inserted it');
  assert.deepEqual(await storage.getTheme('contract-new-builtin'), extra.theme);
  assert.deepEqual(await storage.seedThemeContent(next), NOTHING);
}
