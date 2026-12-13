// Theme editor rules (src/shared/themeAdmin.ts) and the prompt of a theme made in the editor: a new
// theme has no legacy rules, and its prompt must still build (the "Prévia do prompt" button).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { draftVersionOf, isCefrLevel, liveVersionOf, newLevelPack, newTheme } from '../../shared/themeAdmin.ts';
import { validateLevelPack, validateTheme, type PracticeCompany } from '../../shared/themes.ts';
import { bundleToContent } from './themeConvert.ts';
import { buildSystemPrompt } from './prompt.ts';

const company: PracticeCompany = { id: 'acme', name: 'Acme', sector: 'Software', description: 'A small company.', role: 'Backend Developer', stack: ['Node.js'], team: 'Five people.', isDefault: true };

test('versions: published vN is live; a draft of vN keeps v(N-1) live; a never-published draft has none', () => {
  assert.equal(liveVersionOf({ status: 'published', version: 3 }), 3);
  assert.equal(liveVersionOf({ status: 'draft', version: 4 }), 3);
  assert.equal(liveVersionOf({ status: 'draft', version: 1 }), null);
  assert.equal(draftVersionOf(null), 1);
  assert.equal(draftVersionOf({ status: 'published', version: 3 }), 4);
  assert.equal(draftVersionOf({ status: 'draft', version: 4 }), 4);
  assert.ok(isCefrLevel('B2'));
  assert.ok(!isCefrLevel('b2') && !isCefrLevel('A0') && !isCefrLevel(1));
});

test('a new theme and an empty pack are valid', () => {
  const t = validateTheme(newTheme('my-theme', 'My theme', 'behavioral'));
  assert.equal(t.status, 'draft');
  assert.equal(t.version, 1);
  assert.deepEqual(validateLevelPack(newLevelPack('my-theme', 'A1'), t), newLevelPack('my-theme', 'A1'));
});

test('the prompt of a theme made in the editor (no legacy rules) builds, with its question and the A1 pack', () => {
  const theme = validateTheme({ ...newTheme('my-theme', 'My theme', 'behavioral'), status: 'published' });
  theme.blocks[0].questions[0].text = 'Tell me about a time you fixed a bug.';
  const pack = validateLevelPack(
    { ...newLevelPack('my-theme', 'A1'), frames: [{ blockId: 'block-1', template: 'I fixed a bug in [system].', slots: { system: ['the API'] } }] },
    theme,
  );
  const libs = { grammarPoints: [], survivalPhrases: [] };
  const names = { interviewer: 'Angela Martin', coach: 'Bia' };
  const a1 = buildSystemPrompt({ ...bundleToContent({ theme, packs: [pack], company }, libs, 'A1'), profile: null }, names, 'female');
  assert.match(a1, /Tell me about a time you fixed a bug\./);
  assert.match(a1, /I fixed a bug in \[system\]\./);
  // Without a pack the theme runs on its core only.
  const b2 = buildSystemPrompt({ ...bundleToContent({ theme, packs: [], company }, libs, 'B2'), profile: null }, names, 'female');
  assert.doesNotMatch(b2, /I fixed a bug in/);
});
