import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSystemPrompt } from './prompt.ts';
import { loadInterviewContentWith } from './content.ts';
import { DEFAULT_LEVEL_PROFILES, defaultLevelProfile } from '../../shared/levelProfiles.ts';

const contentDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../content');
const NAMES = { interviewer: 'Angela Martin', coach: 'Miguel' };
const base = () => loadInterviewContentWith(contentDir, 'mock-rapido-a1', null);
const promptFor = (level: 'A1' | 'B2') => buildSystemPrompt({ ...base(), levelProfile: DEFAULT_LEVEL_PROFILES[level] }, NAMES, 'male');

/** The lines of the prompt that contain `needle`. */
const linesWith = (text: string, needle: string) => text.split('\n').filter((l) => l.includes(needle));

test('A1 prompt: level, two-failed-tries rule, short sentences, coach in Brazilian Portuguese', () => {
  const p = promptFor('A1');
  assert.ok(p.includes('practicing English at level A1'));
  assert.ok(p.includes('# Level profile'));
  assert.ok(p.includes('failed twice in a row on the SAME question'));
  assert.ok(p.includes('Count the failed tries per question yourself.'));
  assert.ok(p.includes('at most 8 words'));
  assert.ok(p.includes('In coach mode, "speech" is in Brazilian Portuguese'));
  assert.ok(p.includes('"coach" (you speak Brazilian Portuguese)'));
  assert.ok(p.includes('help the candidate in Portuguese'));
  assert.ok(p.includes('repeat the SAME question in simple English'));
  assert.ok(p.includes('at most ONE short follow-up'));
  assert.ok(p.includes('- Step 3:'));
});

test('B2 prompt: nothing of the A1 level is left', () => {
  const p = promptFor('B2');
  assert.ok(p.includes('practicing English at level B2'));
  assert.ok(p.includes('Never enter coach mode on your own'));
  assert.ok(p.includes('never on your own'));
  for (const s of ['A1', 'A1-A2', 'nível A1', 'two failed', 'failed twice', '2 failed', 'Fale devagar', '1 to 3 short, simple sentences', 'question in simple English', '- Step 3:']) {
    assert.equal(p.includes(s), false, `B2 prompt has "${s}"`);
  }
  assert.ok(p.includes('repeat the same question.'));
  // "Brazilian Portuguese" stays only in the hidden_notes rule and in the compiled "switch to it if asked" line.
  const br = linesWith(p, 'Brazilian Portuguese');
  assert.equal(br.length, 2, br.join('\n'));
  assert.ok(br.some((l) => l.startsWith('- "hidden_notes":')));
  assert.ok(br.some((l) => l.startsWith('- Coach language: simple English; switch to Brazilian Portuguese only if')));
  assert.equal(linesWith(p, 'In coach mode, "speech" is in simple English').length, 1);
  assert.ok(p.includes('"coach" (you speak simple English'));
  assert.ok(p.includes('Do not give grammar explanations in Portuguese.'));
  assert.ok(p.includes('at most TWO short follow-ups'));
});

test('no legacy Portuguese roteiro rules in the prompt, at any level', () => {
  const r = base().roteiro;
  const legacy = [...r.regras_entrevistador, 'ajuda_gradual', 'Comece pelo nível 1', 'Rules (in Portuguese)', 'written in Portuguese'];
  for (const level of ['A1', 'B2'] as const) {
    const p = promptFor(level);
    for (const s of legacy) assert.equal(p.includes(s), false, `${level} prompt has "${s}"`);
  }
});

test('help ladder is capped by maxHelpStep', () => {
  const one = defaultLevelProfile('C1');
  const p = buildSystemPrompt({ ...base(), levelProfile: one }, NAMES, 'male');
  assert.ok(p.includes('- Step 1:'));
  assert.equal(p.includes('- Step 2:'), false);
  assert.ok(p.includes('Use only step 1'));
});

test('a prompt without a level profile is the A1 one', () => {
  const c = base();
  assert.equal('levelProfile' in c, false);
  assert.equal(buildSystemPrompt(c, NAMES, 'female'), buildSystemPrompt({ ...c, levelProfile: DEFAULT_LEVEL_PROFILES.A1 }, NAMES, 'female'));
});
