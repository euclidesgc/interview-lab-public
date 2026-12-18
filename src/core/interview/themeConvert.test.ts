// The YAML → theme converters and their inverse. The golden test at the end is the S1 promise: the
// interview prompt built from a stored theme is the same, byte for byte, as the one built from the YAML.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { validateGrammarPoint, validateLevelPack, validateSurvivalPhrase, validateTheme, validateCompany } from '../../shared/themes.ts';
import { bundleToContent, roteiroToBundle, sharedToLibraries } from './themeConvert.ts';
import { loadInterviewContentWith } from './content.ts';
import { buildSystemPrompt } from './prompt.ts';

const contentDir = path.resolve('content');
const readYaml = (...p: string[]) => parse(readFileSync(path.join(contentDir, ...p), 'utf8'));
const roteiroYaml = () => readYaml('roteiros', 'mock-rapido-a1.yaml');
const libs = () => sharedToLibraries(readYaml('shared', 'kit-sobrevivencia.yaml'), readYaml('shared', 'regras-gramaticais.yaml'));

/** What a jsonb column does to a record: same values, keys in another order. */
function shuffleKeys<T>(v: T): T {
  if (Array.isArray(v)) return v.map(shuffleKeys) as T;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, shuffleKeys(x)])) as T;
  return v;
}

test('roteiro → theme: core, blocks, questions and the alias id', () => {
  const { theme } = roteiroToBundle(roteiroYaml(), { sourceLabel: 'Roteiro A1' });
  assert.equal(theme.id, 'screening-call', 'mock-rapido-a1 becomes the screening-call theme');
  assert.equal(theme.kind, 'screening');
  assert.equal(theme.status, 'published');
  assert.equal(theme.version, 1);
  assert.equal(theme.durationHintMin, 6);
  assert.equal(theme.sourceLabel, 'Roteiro A1');
  assert.deepEqual(theme.blocks.map((b) => b.id), ['perfil', 'motivacao', 'projeto', 'logistica']);
  assert.deepEqual(theme.blocks.map((b) => b.grammarPointIds), [['simple_present'], ['simple_present'], ['simple_past'], ['simple_present']]);
  assert.equal(theme.blocks[2].answerFramework, 'star');
  assert.equal(theme.blocks[3].waitsForCandidateQuestion, true);
  for (const b of theme.blocks) {
    assert.equal(b.questions.length, 1);
    assert.ok(b.questions[0].text.endsWith('?') || b.questions[0].text.endsWith('.'));
    assert.ok(b.questions[0].followUps.length >= 1);
  }
  assert.ok(theme.blocks[2].questions[0].checks.includes('ordem_star'));
  assert.equal(theme.legacyRules?.levelLabel, 'A1-A2');
  assert.deepEqual(theme.legacyRules?.coach.helpSteps.map((s) => s.step), [1, 2, 3]);
  assert.ok(theme.interviewer?.role);
  // The converter output is already valid (validation is idempotent on it).
  assert.deepEqual(validateTheme(theme), theme);
});

test('roteiro → A1 pack: frames (list, STAR and follow-up), vocabulary by block, model dialogue', () => {
  const { theme, packs } = roteiroToBundle(roteiroYaml());
  assert.equal(packs.length, 1);
  const [pack] = packs;
  assert.equal(pack.level, 'A1');
  assert.equal(pack.hintTiming, 'immediate');
  assert.deepEqual(validateLevelPack(pack, theme), pack);
  const star = pack.frames.filter((f) => f.blockId === 'projeto');
  assert.deepEqual(star.map((f) => f.step), ['S', 'T', 'A', 'R']);
  assert.ok(pack.frames.some((f) => f.blockId === 'perfil' && f.forFollowUp));
  assert.ok(pack.frames.some((f) => f.blockId === 'perfil' && !f.forFollowUp && !f.step));
  for (const b of theme.blocks) assert.ok(pack.vocabulary.some((v) => v.blockId === b.id), `vocabulary of ${b.id}`);
  assert.equal(pack.modelAnswers.length, 1);
  assert.equal(pack.modelAnswers[0].blockId, undefined, 'the dialogue covers the whole theme');
});

test('roteiro → company (the default practice company)', () => {
  const { company } = roteiroToBundle(roteiroYaml());
  assert.deepEqual(validateCompany(company), company);
  assert.equal(company.isDefault, true);
  assert.match(company.id, /^[a-z0-9-]+$/);
  assert.ok(company.name && company.role && company.stack.length > 0);
});

test('shared YAML → libraries: survival phrases (use/avoid) and grammar points (focus/check)', () => {
  const { grammarPoints, survivalPhrases } = libs();
  for (const g of grammarPoints) assert.deepEqual(validateGrammarPoint(g), g);
  for (const s of survivalPhrases) assert.deepEqual(validateSurvivalPhrase(s), s);
  // The two base focuses come first (the older content and the golden prompt rely on them); the rest are extras.
  const focuses = grammarPoints.filter((g) => g.kind === 'focus').map((g) => g.id);
  assert.deepEqual(focuses.slice(0, 2), ['simple_present', 'simple_past']);
  for (const id of ['present_vs_past', 'want_to_future']) assert.ok(focuses.includes(id), id);
  assert.equal(new Set(grammarPoints.map((g) => g.id)).size, grammarPoints.length, 'distinct grammar ids');
  assert.ok(grammarPoints.some((g) => g.kind === 'check' && g.pairs && g.pairs.length > 3));
  assert.ok(grammarPoints.some((g) => g.kind === 'check' && g.templates?.S && g.templates.R));
  assert.ok(survivalPhrases.filter((s) => s.kind === 'use').length >= 4);
  assert.ok(survivalPhrases.some((s) => s.kind === 'avoid' && s.phrases.length === 0));
  assert.ok(survivalPhrases.some((s) => s.appEffect === 'reduzir_velocidade_voz'));
  // Every grammar id a block or question points to exists in the library.
  const ids = new Set(grammarPoints.map((g) => g.id));
  const { theme } = roteiroToBundle(roteiroYaml());
  for (const b of theme.blocks) for (const id of [...b.grammarPointIds, ...b.questions.flatMap((q) => q.checks)]) assert.ok(ids.has(id), id);
});

test('the converters refuse unknown keys and wrong shapes (nothing is dropped silently)', () => {
  assert.throws(() => roteiroToBundle({ ...roteiroYaml(), novidade: 1 }), /campo desconhecido "novidade"/);
  const r = roteiroYaml();
  r.blocos[0].dica = 'x';
  assert.throws(() => roteiroToBundle(r), /blocos\[0\]\): campo desconhecido "dica"/);
  const s = roteiroYaml();
  s.blocos[2].chunks = { X: 'x' };
  assert.throws(() => roteiroToBundle(s), /etapa "X" desconhecida/);
  assert.throws(() => roteiroToBundle({ ...roteiroYaml(), blocos: 'x' }), /blocos\): deveria ser uma lista/);
  assert.throws(() => sharedToLibraries({ expressoes: [], extra: [] }, { focos: {} }), /campo desconhecido "extra"/);
  assert.throws(() => sharedToLibraries({}, { checagens: { x: { descricao: 'd', nota: 'n' } } }), /campo desconhecido "nota"/);
});

test('inverse: theme + pack + company + libraries give back the YAML content', () => {
  const yamlContent = loadInterviewContentWith(contentDir, 'mock-rapido-a1', null);
  const back = bundleToContent(shuffleKeys(roteiroToBundle(roteiroYaml())), shuffleKeys(libs()));
  const { fase_feedback: _f, fase_repeticao: _r, ...original } = yamlContent.roteiro;
  // Validation trims texts: the dialogue loses its final newline (it never goes to the prompt).
  assert.deepEqual(back.roteiro, { ...original, id: 'screening-call', exemplo_referencia: String(original.exemplo_referencia).trim() });
  assert.deepEqual(back.kit, yamlContent.kit);
  assert.deepEqual(back.gramatica, yamlContent.gramatica);
});

test('golden: the prompt from a stored theme is byte for byte the prompt from the YAML', () => {
  const yamlContent = loadInterviewContentWith(contentDir, 'mock-rapido-a1', null);
  // Through JSON (as stored) and with the keys reordered (as jsonb does).
  const stored = JSON.parse(JSON.stringify(shuffleKeys({ bundle: roteiroToBundle(roteiroYaml()), libs: libs() })));
  const fromTheme = { ...bundleToContent(stored.bundle, stored.libs), profile: null };
  for (const [names, gender] of [
    [{ interviewer: 'Angela Martin', coach: 'Miguel' }, 'male'],
    [{ interviewer: 'Michael Scott', coach: 'Bia Souza' }, 'female'],
  ] as const) {
    const a = buildSystemPrompt(yamlContent, names, gender);
    const b = buildSystemPrompt(fromTheme, names, gender);
    assert.equal(b, a);
    assert.ok(a.length > 8000, 'the whole prompt was compared');
  }
});
