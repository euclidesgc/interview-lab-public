// What the boot seed adds to a storage (src/server/themeContent.ts has the rule in words). Pure: both
// storages read their state, call `planThemeSeed` under their own lock and write what it returns.
//
// Type-only imports, so node --test runs the unit test of this file without a build.

import type { PracticeCompany, ThemeBundle, ThemeLibraries } from '../shared/themes';

/**
 * Built-in theme ids that boots before the incremental seed may have written: the old seed only ran on
 * an empty storage and only had this theme. An install upgrading from it has no offered record yet;
 * these ids count as already offered there, so one an admin deleted before the upgrade stays deleted.
 */
export const LEGACY_BUILTIN_THEME_IDS: readonly string[] = ['screening-call'];

/** What the storage holds, read inside the seed's lock. */
export interface SeedState {
  themeIds: readonly string[];
  grammarIds: readonly string[];
  phraseIds: readonly string[];
  companyIds: readonly string[];
  hasDefaultCompany: boolean;
  /** Built-in theme ids already offered to this install; null when there is no record yet. */
  offeredThemeIds: readonly string[] | null;
}

export interface SeedPlan {
  /** No theme and no record: the whole seed is written, as the first boot always did. */
  firstBoot: boolean;
  /** Bundles to insert (theme, published snapshot and level packs), in seed order. */
  bundles: ThemeBundle[];
  grammarPoints: ThemeLibraries['grammarPoints'];
  survivalPhrases: ThemeLibraries['survivalPhrases'];
  /** Companies to insert; `isDefault` already cleared when a default exists. */
  companies: PracticeCompany[];
  /** Theme ids to add to the offered record (every built-in id not in it yet). */
  newlyOffered: string[];
}

/** Whether a plan writes anything (the offered record alone counts). */
export function planWrites(p: SeedPlan): boolean {
  return p.bundles.length + p.grammarPoints.length + p.survivalPhrases.length + p.companies.length + p.newlyOffered.length > 0;
}

/** Grammar library ids a theme refers to (block focus and question checks). */
export function grammarIdsOf(b: ThemeBundle): string[] {
  const t = b.theme;
  const ids = new Set<string>();
  const questions = [...(t.warmUp ? [t.warmUp] : []), ...t.blocks.flatMap((x) => x.questions)];
  for (const block of t.blocks) for (const id of block.grammarPointIds) ids.add(id);
  for (const q of questions) for (const id of q.checks) ids.add(id);
  return [...ids];
}

/**
 * The plan of one seed run. Never touches what exists: a theme is inserted only when its id is
 * neither in the storage nor in the offered record; a library item only when its id is not in the
 * storage (admins cannot delete library items); companies only on the first boot or when there is
 * none. Throws (pt-BR) if a theme to insert refers to a grammar id that would still be missing.
 */
export function planThemeSeed(seed: { bundles: ThemeBundle[]; libraries: ThemeLibraries }, s: SeedState): SeedPlan {
  const firstBoot = s.offeredThemeIds === null && s.themeIds.length === 0;
  const stored = new Set(s.themeIds);
  // Upgrade path: no record but themes stored means an install seeded by the old code.
  const offered = new Set(s.offeredThemeIds ?? (s.themeIds.length ? [...s.themeIds, ...LEGACY_BUILTIN_THEME_IDS] : []));
  const bundles = seed.bundles.filter((b) => !stored.has(b.theme.id) && !offered.has(b.theme.id));

  const haveGrammar = new Set(s.grammarIds);
  const grammarPoints = uniqueById(seed.libraries.grammarPoints).filter((g) => !haveGrammar.has(g.id));
  const havePhrases = new Set(s.phraseIds);
  const survivalPhrases = uniqueById(seed.libraries.survivalPhrases).filter((x) => !havePhrases.has(x.id));

  const companies: PracticeCompany[] = [];
  if (firstBoot || s.companyIds.length === 0) {
    const haveCompanies = new Set(s.companyIds);
    let defaultTaken = s.hasDefaultCompany;
    for (const c of uniqueById(seed.bundles.map((b) => b.company))) {
      if (haveCompanies.has(c.id)) continue;
      const isDefault = c.isDefault && !defaultTaken;
      if (isDefault) defaultTaken = true;
      companies.push({ ...c, isDefault });
    }
  }

  const grammarAfter = new Set([...haveGrammar, ...grammarPoints.map((g) => g.id)]);
  for (const b of bundles) {
    const missing = grammarIdsOf(b).filter((id) => !grammarAfter.has(id));
    if (missing.length) throw new Error(`Seed inválido: o tema "${b.theme.id}" usa pontos de gramática que não existem (${missing.join(', ')}).`);
  }

  const newlyOffered = [...new Set(seed.bundles.map((b) => b.theme.id))].filter((id) => s.offeredThemeIds === null || !s.offeredThemeIds.includes(id));
  return { firstBoot, bundles, grammarPoints, survivalPhrases, companies, newlyOffered };
}

/** First of each id, in order. */
function uniqueById<T extends { id: string }>(list: readonly T[]): T[] {
  const seen = new Set<string>();
  return list.filter((x) => (seen.has(x.id) ? false : (seen.add(x.id), true)));
}
