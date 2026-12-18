// The boot seed plan (src/server/themeSeedPlan.ts) on the real built-in content: first boot, upgrade
// from the old single-theme seed, a second boot, a deleted built-in theme, and the grammar guard.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { roteirosToBundles, sharedToLibraries } from '../core/interview/themeConvert.ts';
import { grammarIdsOf, LEGACY_BUILTIN_THEME_IDS, planThemeSeed, planWrites, type SeedState } from './themeSeedPlan.ts';

const contentDir = path.resolve('content');
const readYaml = (...p: string[]) => parse(readFileSync(path.join(contentDir, ...p), 'utf8'));
const seed = {
  bundles: roteirosToBundles(
    readdirSync(path.join(contentDir, 'roteiros'))
      .filter((f) => f.endsWith('.yaml'))
      .sort()
      .map((file) => ({ file, data: readYaml('roteiros', file) })),
  ),
  libraries: sharedToLibraries(readYaml('shared', 'kit-sobrevivencia.yaml'), readYaml('shared', 'regras-gramaticais.yaml')),
};
const allThemeIds = seed.bundles.map((b) => b.theme.id);
const empty: SeedState = { themeIds: [], grammarIds: [], phraseIds: [], companyIds: [], hasDefaultCompany: false, offeredThemeIds: null };

/** The state after applying a plan (what a storage would hold). */
function apply(s: SeedState, p: ReturnType<typeof planThemeSeed>): SeedState {
  return {
    themeIds: [...s.themeIds, ...p.bundles.map((b) => b.theme.id)],
    grammarIds: [...s.grammarIds, ...p.grammarPoints.map((g) => g.id)],
    phraseIds: [...s.phraseIds, ...p.survivalPhrases.map((x) => x.id)],
    companyIds: [...s.companyIds, ...p.companies.map((c) => c.id)],
    hasDefaultCompany: s.hasDefaultCompany || p.companies.some((c) => c.isDefault),
    offeredThemeIds: [...(s.offeredThemeIds ?? []), ...p.newlyOffered],
  };
}

test('the built-in content has several themes, screening-call among them', () => {
  assert.ok(seed.bundles.length > 1);
  assert.ok(allThemeIds.includes('screening-call'));
  for (const id of LEGACY_BUILTIN_THEME_IDS) assert.ok(allThemeIds.includes(id));
});

test('empty storage: the whole seed, one default company', () => {
  const p = planThemeSeed(seed, empty);
  assert.equal(p.firstBoot, true);
  assert.deepEqual(p.bundles.map((b) => b.theme.id), allThemeIds);
  assert.equal(p.grammarPoints.length, seed.libraries.grammarPoints.length);
  assert.equal(p.survivalPhrases.length, seed.libraries.survivalPhrases.length);
  assert.equal(p.companies.length, 1);
  assert.equal(p.companies[0].isDefault, true);
  assert.deepEqual(p.newlyOffered, allThemeIds);
  // Second boot: nothing.
  const again = planThemeSeed(seed, apply(empty, p));
  assert.equal(again.firstBoot, false);
  assert.equal(planWrites(again), false);
});

test('upgrade from the old seed: the missing themes and library items, nothing that exists', () => {
  const old: SeedState = {
    themeIds: ['screening-call'],
    grammarIds: seed.libraries.grammarPoints.slice(0, 5).map((g) => g.id),
    phraseIds: seed.libraries.survivalPhrases.slice(0, 3).map((x) => x.id),
    companyIds: ['lumora-pay'],
    hasDefaultCompany: true,
    offeredThemeIds: null,
  };
  const p = planThemeSeed(seed, old);
  assert.equal(p.firstBoot, false);
  assert.deepEqual(p.bundles.map((b) => b.theme.id), allThemeIds.filter((id) => id !== 'screening-call'));
  assert.deepEqual(p.grammarPoints, seed.libraries.grammarPoints.slice(5));
  assert.deepEqual(p.survivalPhrases, seed.libraries.survivalPhrases.slice(3));
  assert.deepEqual(p.companies, [], 'no second company');
  assert.deepEqual(p.newlyOffered, allThemeIds, 'the record is created with every built-in id');
  assert.equal(planWrites(planThemeSeed(seed, apply(old, p))), false);
});

test('upgrade where an admin had deleted screening-call (and has a theme of their own): it does not come back', () => {
  const p = planThemeSeed(seed, { ...empty, themeIds: ['my-own'], companyIds: ['acme'], hasDefaultCompany: true });
  assert.equal(p.bundles.some((b) => b.theme.id === 'screening-call'), false);
  assert.equal(p.bundles.length, allThemeIds.length - 1);
});

test('a built-in theme deleted after it was offered stays deleted, even with no theme left', () => {
  const full = apply(empty, planThemeSeed(seed, empty));
  const deleted = allThemeIds[1];
  assert.equal(planWrites(planThemeSeed(seed, { ...full, themeIds: full.themeIds.filter((id) => id !== deleted) })), false);
  assert.equal(planWrites(planThemeSeed(seed, { ...full, themeIds: [] })), false, 'the record wins over an empty storage');
});

test('a new built-in theme in a later release arrives once', () => {
  const full = apply(empty, planThemeSeed(seed, empty));
  const extra = { ...seed.bundles[1], theme: { ...seed.bundles[1].theme, id: 'brand-new-theme' } };
  const next = { ...seed, bundles: [...seed.bundles, extra] };
  const p = planThemeSeed(next, full);
  assert.deepEqual(p.bundles.map((b) => b.theme.id), ['brand-new-theme']);
  assert.deepEqual(p.newlyOffered, ['brand-new-theme']);
  assert.equal(planWrites(planThemeSeed(next, apply(full, p))), false);
});

test('a theme is not planned without the grammar points it refers to', () => {
  const target = seed.bundles.find((b) => grammarIdsOf(b).length);
  assert.ok(target);
  const [gid] = grammarIdsOf(target);
  const libraries = { ...seed.libraries, grammarPoints: seed.libraries.grammarPoints.filter((g) => g.id !== gid) };
  assert.throws(() => planThemeSeed({ ...seed, libraries }, empty), /usa pontos de gramática que não existem/);
  // Every built-in theme's grammar ids come with the seed itself.
  const ids = new Set(seed.libraries.grammarPoints.map((g) => g.id));
  for (const b of seed.bundles) for (const id of grammarIdsOf(b)) assert.ok(ids.has(id), `${b.theme.id}: ${id}`);
});
