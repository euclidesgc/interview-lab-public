// Contract test of the English-level part of `Storage` (the student's `englishLevel` setting and the
// admin's level profiles), run against both implementations: LocalStorage by e2e.mjs and
// PostgresStorage by e2e-postgres.mjs. Both build this file with Vite (like themeContract.ts).
//
// It leaves the storage as it found it: the user's settings and the overrides that existed before.

import assert from 'node:assert/strict';
import { defaultLevelProfile, type CefrLevel, type EnglishLevelProfile } from '../../shared/levelProfiles';
import type { Storage } from '../storage';

export { LocalStorage } from '../storage';

const isValidation = (re: RegExp) => (e: Error) => e.name === 'Error' && re.test(e.message);

/** `userId`: an existing user (its settings change and come back; it is written as `updated_by`). */
export async function levelProfileStorageContract(storage: Storage, o: { userId: string }): Promise<void> {
  // --- Settings: englishLevel ----------------------------------------------------------------------
  const before = await storage.getSettings(o.userId);
  assert.deepEqual(Object.keys(before).sort(), ['englishLevel', 'recordVideo']);
  try {
    assert.deepEqual(await storage.saveSettings(o.userId, { recordVideo: true, englishLevel: 'B2' }), { recordVideo: true, englishLevel: 'B2' });
    assert.deepEqual(await storage.getSettings(o.userId), { recordVideo: true, englishLevel: 'B2' });
    // Without englishLevel the stored level stays (the old settings screen only sends recordVideo).
    assert.deepEqual(await storage.saveSettings(o.userId, { recordVideo: false }), { recordVideo: false, englishLevel: 'B2' });
    assert.deepEqual(await storage.getSettings(o.userId), { recordVideo: false, englishLevel: 'B2' });
    assert.deepEqual(await storage.saveSettings(o.userId, { recordVideo: false, englishLevel: 'C2', extra: 1 }), { recordVideo: false, englishLevel: 'C2' });
    for (const bad of ['Z9', 'b1', '', 1, null, ['A1']]) {
      await assert.rejects(storage.saveSettings(o.userId, { recordVideo: true, englishLevel: bad }), isValidation(/englishLevel/), JSON.stringify(bad));
    }
    assert.deepEqual(await storage.getSettings(o.userId), { recordVideo: false, englishLevel: 'C2' }, 'an invalid save changes nothing');
  } finally {
    await storage.saveSettings(o.userId, before);
  }
  assert.deepEqual(await storage.getSettings(o.userId), before);

  // --- Level profiles (overrides) ------------------------------------------------------------------
  const initial = await storage.listLevelProfiles();
  const restore = async () => {
    for (const level of ['A2', 'C1'] as CefrLevel[]) {
      const had = initial.find((p) => p.level === level);
      if (had) await storage.saveLevelProfile(had, o.userId);
      else await storage.deleteLevelProfile(level);
    }
  };
  try {
    const c1: EnglishLevelProfile = { ...defaultLevelProfile('C1'), client: { ttsSpeed: 1.1, captionsDefault: true } };
    const a2: EnglishLevelProfile = { ...defaultLevelProfile('A2'), interviewer: { ...defaultLevelProfile('A2').interviewer, maxWordsPerSentence: 9 } };
    assert.deepEqual(await storage.saveLevelProfile({ ...c1, unknownKey: 'x' }, o.userId), c1, 'only the known keys are kept');
    assert.deepEqual(await storage.saveLevelProfile(a2, o.userId), a2);
    const listed = await storage.listLevelProfiles();
    assert.deepEqual(listed.find((p) => p.level === 'C1'), c1);
    assert.deepEqual(listed.find((p) => p.level === 'A2'), a2);
    const order = listed.map((p) => p.level);
    assert.deepEqual(order, [...order].sort(), 'sorted A1..C2');
    // Upsert: a second save replaces the first.
    const c1b = { ...c1, client: { ttsSpeed: 0.9, captionsDefault: false } };
    await storage.saveLevelProfile(c1b, o.userId);
    assert.deepEqual((await storage.listLevelProfiles()).filter((p) => p.level === 'C1'), [c1b]);

    for (const bad of [{}, null, { ...c1, level: 'Z9' }, { ...c1, client: { ttsSpeed: 3, captionsDefault: true } }, { ...c1, expectedAnswer: { sentences: '1-2', tenses: [] } }]) {
      await assert.rejects(storage.saveLevelProfile(bad, o.userId), isValidation(/Perfil de nível inválido/), JSON.stringify(bad)?.slice(0, 80));
    }
    assert.deepEqual((await storage.listLevelProfiles()).filter((p) => p.level === 'C1'), [c1b], 'an invalid save changes nothing');

    assert.equal(await storage.deleteLevelProfile('C1'), true);
    assert.equal(await storage.deleteLevelProfile('C1'), false, 'nothing left to delete');
    assert.equal(await storage.deleteLevelProfile('Z9' as CefrLevel), false);
    assert.equal((await storage.listLevelProfiles()).some((p) => p.level === 'C1'), false);
  } finally {
    await restore();
  }
  assert.deepEqual(await storage.listLevelProfiles(), initial, 'the overrides are back as they were');
}

/** The default C1 profile (for the caller's own checks). */
export function defaultC1(): EnglishLevelProfile {
  return defaultLevelProfile('C1');
}
