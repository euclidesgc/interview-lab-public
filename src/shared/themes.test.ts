import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveLevelPack,
  resolveThemeId,
  validateCompany,
  validateGrammarPoint,
  validateLevelPack,
  validateSurvivalPhrase,
  validateTheme,
  type ThemeLevelPack,
} from './themes.ts';

const question = { id: 'q1', text: 'Tell me about your current job.', variations: [], followUps: ['What do you do every day?'], checks: ['simple_present'] };
const theme = () => ({
  id: 'screening-call',
  title: 'Screening call',
  summary: 'Short screening.',
  kind: 'screening',
  status: 'draft',
  version: 1,
  durationHintMin: 6,
  blocks: [{ id: 'profile', title: 'Profile', purpose: '', grammarPointIds: ['simple_present'], questions: [question] }],
  selfCheck: [],
});

test('validateTheme accepts a minimal theme and drops unknown keys', () => {
  const t = validateTheme({ ...theme(), extra: 'x', blocks: [{ ...theme().blocks[0], junk: 1 }] });
  assert.equal(t.id, 'screening-call');
  assert.equal('extra' in t, false);
  assert.equal('junk' in t.blocks[0], false);
  assert.deepEqual(t.blocks[0].questions[0], question);
});

test('validateTheme trims texts and keeps optional fields only when given', () => {
  const t = validateTheme({ ...theme(), title: '  Screening  ', interviewer: { role: 'Recruiter' }, warmUp: { ...question, id: 'warm' } });
  assert.equal(t.title, 'Screening');
  assert.deepEqual(t.interviewer, { role: 'Recruiter' });
  assert.equal(t.warmUp?.id, 'warm');
  assert.equal('sourceLabel' in t, false);
  assert.equal('legacyRules' in t, false);
});

test('validateTheme refuses bad ids, kinds, empty blocks and repeated ids with a Portuguese message', () => {
  const bad: [unknown, RegExp][] = [
    [null, /campo "tema" deve ser um objeto/],
    [{ ...theme(), id: 'Screening Call' }, /campo "id"/],
    [{ ...theme(), id: '../x' }, /campo "id"/],
    [{ ...theme(), kind: 'quiz' }, /campo "kind" deve ser um de/],
    [{ ...theme(), status: 'live' }, /campo "status"/],
    [{ ...theme(), version: 0 }, /campo "version"/],
    [{ ...theme(), durationHintMin: 1.5 }, /campo "durationHintMin"/],
    [{ ...theme(), blocks: [] }, /campo "blocks" precisa de pelo menos 1/],
    [{ ...theme(), blocks: [{ ...theme().blocks[0], questions: [] }] }, /blocks\[0\]\.questions" precisa/],
    [{ ...theme(), blocks: [theme().blocks[0], theme().blocks[0]] }, /"blocks" tem o id "profile" repetido/],
    [{ ...theme(), blocks: [{ ...theme().blocks[0], answerFramework: 'xyz' }] }, /answerFramework/],
    [{ ...theme(), title: 'x'.repeat(121) }, /passa de 120/],
    [{ ...theme(), legacyRules: { levelLabel: 'A1', interviewer: [], coach: { language: 'pt-BR', helpSteps: [{ step: 4, action: 'x' }], rule: 'r' } } }, /helpSteps\[0\]\.step/],
  ];
  for (const [data, re] of bad) assert.throws(() => validateTheme(data), (e: Error) => /^Tema inválido: /.test(e.message) && re.test(e.message), JSON.stringify(data)?.slice(0, 80));
});

const pack = (): ThemeLevelPack => ({
  themeId: 'screening-call',
  level: 'A1',
  hintTiming: 'immediate',
  frames: [{ blockId: 'profile', template: 'I work as a [role].', slots: { role: ['QA analyst'] } }],
  vocabulary: [{ term: 'QA analyst', category: 'roles', blockId: 'profile' }],
  commonMistakes: [{ wrong: 'I have 3 year', right: 'I have 3 years' }],
  explanationsPt: [{ text: 'Use o presente.' }],
  modelAnswers: [{ text: 'A: Hi.\nB: Hello.' }],
});

test('validateLevelPack checks block and question ids against the theme', () => {
  const t = validateTheme(theme());
  assert.deepEqual(validateLevelPack(pack(), t), pack());
  assert.throws(() => validateLevelPack({ ...pack(), frames: [{ blockId: 'nope', template: 'x', slots: {} }] }, t), /bloco "nope", que não existe/);
  assert.throws(() => validateLevelPack({ ...pack(), questionOverrides: [{ questionId: 'zz', simplerText: 'x' }] }, t), /pergunta "zz"/);
  assert.throws(() => validateLevelPack({ ...pack(), themeId: 'other' }, t), /"themeId" deve ser "screening-call"/);
  assert.throws(() => validateLevelPack({ ...pack(), level: 'A0' }), /campo "level"/);
  assert.throws(() => validateLevelPack({ ...pack(), hintTiming: 'later' }), /hintTiming/);
  assert.throws(() => validateLevelPack({ ...pack(), frames: [{ blockId: 'profile', step: 'X', template: 'x', slots: {} }] }), /step/);
  // Without the theme, any well-formed block id passes.
  assert.equal(validateLevelPack({ ...pack(), frames: [{ blockId: 'other', template: 'x', slots: {} }] }).frames[0].blockId, 'other');
});

test('resolveLevelPack: the highest pack at or below the level, or none', () => {
  const a1 = { ...pack(), level: 'A1' as const };
  const b1 = { ...pack(), level: 'B1' as const };
  assert.equal(resolveLevelPack([b1, a1], 'A1'), a1);
  assert.equal(resolveLevelPack([b1, a1], 'A2'), a1);
  assert.equal(resolveLevelPack([a1, b1], 'C2'), b1);
  assert.equal(resolveLevelPack([b1], 'A2'), null);
  assert.equal(resolveLevelPack([], 'B2'), null);
});

test('libraries and companies are validated', () => {
  assert.deepEqual(validateGrammarPoint({ id: 'simple_past', kind: 'check', rule: 'Passado.', examples: [], wrong: ['I go'], right: ['I went'], pairs: [{ from: 'go', to: 'went' }] }), {
    id: 'simple_past',
    kind: 'check',
    rule: 'Passado.',
    examples: [],
    wrong: ['I go'],
    right: ['I went'],
    pairs: [{ from: 'go', to: 'went' }],
  });
  assert.throws(() => validateGrammarPoint({ id: 'x', kind: 'rule', rule: 'r' }), /Ponto de gramática inválido: campo "kind"/);
  assert.throws(() => validateGrammarPoint({ id: 'x', kind: 'check', rule: 'r', templates: { Z: 'x' } }), /templates/);
  assert.throws(() => validateSurvivalPhrase({ id: 'x', kind: 'use', phrases: [] }), /phrases" precisa de pelo menos 1/);
  assert.equal(validateSurvivalPhrase({ id: 'quiet', kind: 'avoid', phrases: [], guidancePt: 'Fale algo.' }).guidancePt, 'Fale algo.');
  assert.deepEqual(validateCompany({ id: 'acme', name: 'Acme', stack: ['Go'] }), {
    id: 'acme',
    name: 'Acme',
    sector: '',
    description: '',
    role: '',
    stack: ['Go'],
    team: '',
    isDefault: false,
  });
  assert.throws(() => validateCompany({ id: 'acme', name: '' }), /Empresa inválida: campo "name" não pode ficar vazio/);
});

test('resolveThemeId maps the old roteiro id to the theme', () => {
  assert.equal(resolveThemeId('mock-rapido-a1'), 'screening-call');
  assert.equal(resolveThemeId('screening-call'), 'screening-call');
  assert.equal(resolveThemeId('toString'), 'toString');
});
