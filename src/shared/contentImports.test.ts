import { test } from 'node:test';
import assert from 'node:assert/strict';
import { droppedKeys, parseDraftSubmission, validateDraft, validateNewImport } from './contentImports.ts';
import { validateTheme } from './themes.ts';

const question = { id: 'q1', text: 'Tell me about your current job.', variations: [], followUps: [], checks: ['simple_present'] };
const draft = () => ({
  id: 'new-theme',
  title: 'New theme',
  summary: '',
  kind: 'screening',
  durationHintMin: 6,
  blocks: [{ id: 'profile', title: 'Profile', purpose: '', grammarPointIds: ['simple_present'], questions: [question] }],
  selfCheck: [],
});
const themeImp = { target: 'theme' as const, params: {}, sourceLabel: 'deck.pdf' };
const packImp = { target: 'level-pack' as const, params: { themeId: 'new-theme', level: 'A2' as const }, sourceLabel: '' };
const theme = validateTheme({ ...draft(), status: 'published', version: 1 });
const pack = () => ({ hintTiming: 'immediate', frames: [{ blockId: 'profile', template: 'I am a {role}.', slots: { role: ['dev'] } }], vocabulary: [], commonMistakes: [], explanationsPt: [], modelAnswers: [] });

test('parseDraftSubmission reads objects, JSON strings, fences and the {draft, uncertain} wrapper', () => {
  assert.deepEqual(parseDraftSubmission({ a: 1 }).draft, { a: 1 });
  assert.deepEqual(parseDraftSubmission('{"a":1}').draft, { a: 1 });
  assert.deepEqual(parseDraftSubmission('```json\n{"a":1}\n```').draft, { a: 1 });
  const w = parseDraftSubmission('{"draft":{"a":1},"uncertain":[{"field":"a","note":"guess"}]}');
  assert.deepEqual(w, { draft: { a: 1 }, uncertain: [{ field: 'a', note: 'guess' }] });
  assert.deepEqual(parseDraftSubmission({ a: 1 }, [{ field: 'x', note: '' }]).uncertain, [{ field: 'x', note: '' }]);
});

test('parseDraftSubmission rejects invalid JSON and wrong shapes', () => {
  assert.throws(() => parseDraftSubmission('{"a":'), /não é um JSON válido/);
  assert.throws(() => parseDraftSubmission('Here you go: {"a":1}'), /não é um JSON válido/);
  assert.throws(() => parseDraftSubmission('[1,2]'), /deve ser um objeto JSON/);
  assert.throws(() => parseDraftSubmission(''), /está vazio/);
  assert.throws(() => parseDraftSubmission(42), /deve ser um objeto JSON/);
  assert.throws(() => parseDraftSubmission({ draft: { a: 1 }, note: 'x' }), /chave desconhecida "note"/);
  assert.throws(() => parseDraftSubmission({ draft: 'x' }), /"draft" deve ser um objeto/);
  assert.throws(() => parseDraftSubmission({ a: 1 }, 'x'), /"uncertain" deve ser uma lista/);
  assert.throws(() => parseDraftSubmission({ a: 1 }, [{ field: 1 }]), /precisa de "field" e "note"/);
  assert.throws(() => parseDraftSubmission(`{"a":"${'x'.repeat(200_001)}"}`), /passa de/);
});

test('droppedKeys finds keys the validator dropped, at any depth; null counts as absent', () => {
  assert.deepEqual(droppedKeys({ a: 1, b: { c: 1, d: 2 }, e: [{ f: 1, g: 1 }], h: null }, { a: 1, b: { c: 1 }, e: [{ f: 1 }] }), ['b.d', 'e[0].g']);
});

test('validateDraft (theme): fills the app fields, refuses unknown and app keys, existing ids; warns on unknown grammar', () => {
  const v = validateDraft(themeImp, draft(), { existingThemeIds: ['screening-call'], grammarPointIds: ['past_simple'] });
  assert.equal(v.target, 'theme');
  assert.equal(v.value.status, 'draft');
  assert.equal(v.value.version, 1);
  assert.equal(v.value.sourceLabel, 'deck.pdf');
  assert.deepEqual(v.warnings, ['O id de gramática "simple_present" não está na biblioteca.']);
  assert.throws(() => validateDraft(themeImp, { ...draft(), extra: 1 }), /campo "extra" não existe no modelo/);
  assert.throws(() => validateDraft(themeImp, { ...draft(), blocks: [{ ...draft().blocks[0], questions: [{ ...question, x: 1 }] }] }), /"blocks\[0\]\.questions\[0\]\.x" não existe/);
  for (const k of ['status', 'version', 'sourceLabel', 'legacyRules']) {
    assert.throws(() => validateDraft(themeImp, { ...draft(), [k]: 'x' }), new RegExp(`campo "${k}" é preenchido pelo app`));
  }
  assert.throws(() => validateDraft(themeImp, { ...draft(), id: 'screening-call' }, { existingThemeIds: ['screening-call'] }), /já é de outro tema/);
  assert.throws(() => validateDraft(themeImp, { ...draft(), blocks: [] }), /precisa de pelo menos 1 item/);
  assert.throws(() => validateDraft(themeImp, { ...draft(), id: 'Not Kebab' }), /campo "id"/);
  assert.throws(() => validateDraft(themeImp, 'x'), /deve ser um objeto/);
});

test('validateDraft (level-pack): ids come from the import and must match the theme', () => {
  const v = validateDraft(packImp, pack(), { theme });
  assert.equal(v.target, 'level-pack');
  assert.equal(v.value.themeId, 'new-theme');
  assert.equal(v.value.level, 'A2');
  assert.equal(validateDraft(packImp, { ...pack(), themeId: 'new-theme', level: 'A2' }, { theme }).target, 'level-pack');
  assert.throws(() => validateDraft(packImp, { ...pack(), level: 'B1' }, { theme }), /campo "level" deve ser "A2"/);
  assert.throws(() => validateDraft(packImp, { ...pack(), frames: [{ ...pack().frames[0], blockId: 'nope' }] }, { theme }), /bloco "nope"/);
  assert.throws(() => validateDraft(packImp, { ...pack(), junk: [] }, { theme }), /campo "junk" não existe/);
  assert.throws(() => validateDraft(packImp, pack(), { theme: null }), /não existe mais/);
});

test('validateNewImport: supported targets, level-pack params, text limits', () => {
  const t = validateNewImport({ target: 'theme', sourceText: ' a\r\nb ', sourceLabel: '  deck\n.pdf ' });
  assert.deepEqual(t, { target: 'theme', params: {}, sourceLabel: 'deck .pdf', sourceText: 'a\nb' });
  assert.deepEqual(validateNewImport({ target: 'level-pack', themeId: 'x', level: 'B2', sourceText: 'y' }).params, { themeId: 'x', level: 'B2' });
  assert.throws(() => validateNewImport({ target: 'linkedin', sourceText: 'x' }), /ainda não é aceito/);
  assert.throws(() => validateNewImport({ target: 'nope', sourceText: 'x' }), /destino deve ser/);
  assert.throws(() => validateNewImport({ target: 'theme', sourceText: '' }), /texto está vazio/);
  assert.throws(() => validateNewImport({ target: 'level-pack', sourceText: 'x', level: 'A1' }), /id do tema/);
  assert.throws(() => validateNewImport({ target: 'level-pack', sourceText: 'x', themeId: 'x', level: 'A0' }), /nível deve ser/);
  assert.throws(() => validateNewImport({ target: 'theme', sourceText: 'x'.repeat(200_001) }), /passa de/);
  assert.throws(() => validateNewImport(null), /objeto/);
});

test('validateDraft (theme): reserved ids (job, closing) are refused for a new theme', () => {
  for (const id of ['job', 'closing']) assert.throws(() => validateDraft(themeImp, { ...draft(), id }), new RegExp(`o id "${id}" é reservado`));
});

const JOB_ID = '0b9a1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d';
const jobImp = { target: 'job' as const, params: { jobTargetId: JOB_ID }, sourceLabel: 'Backend Developer' };
const jobDraft = () => ({
  requirements: [
    { id: 'req-1', text: 'Node.js APIs', kind: 'must' },
    { id: 'req-2', text: 'Go', kind: 'must' },
    { id: 'req-3', text: 'Kafka', kind: 'nice' },
  ],
  matchNotes: [{ requirementId: 'req-1', evidence: 'Built payment APIs in Node.js.', storyIds: ['story-1'] }],
});

test('validateNewImport (job): only the job id, no text needed (the server fills it); bad ids refused', () => {
  assert.deepEqual(validateNewImport({ target: 'job', jobTargetId: JOB_ID }), { target: 'job', params: { jobTargetId: JOB_ID }, sourceLabel: '', sourceText: '' });
  // Text and label sent by the client are ignored: the posting comes from the stored job.
  assert.deepEqual(validateNewImport({ target: 'job', jobTargetId: JOB_ID, sourceText: 'other text', sourceLabel: 'x', themeId: 'y' }).sourceText, '');
  assert.throws(() => validateNewImport({ target: 'job' }), /precisa do id da vaga/);
  assert.throws(() => validateNewImport({ target: 'job', jobTargetId: '../etc' }), /precisa do id da vaga/);
  assert.throws(() => validateNewImport({ target: 'linkedin', sourceText: 'x' }), /ainda não é aceito/);
});

test('validateDraft (job): strict, story ids from the card, warns about must requirements with no note', () => {
  const v = validateDraft(jobImp, jobDraft(), { storyIds: ['story-1'] });
  assert.equal(v.target, 'job');
  assert.deepEqual(v.value, jobDraft());
  assert.deepEqual(v.warnings, ['Requisitos obrigatórios sem nota de cruzamento: req-2.']);
  assert.throws(() => validateDraft(jobImp, jobDraft(), { storyIds: [] }), /a história "story-1" .* não está no seu cartão/);
  assert.throws(() => validateDraft(jobImp, jobDraft()), /não está no seu cartão/, 'no context → no story allowed');
  assert.throws(() => validateDraft(jobImp, { ...jobDraft(), title: 'x' }, { storyIds: ['story-1'] }), /campo "title" não existe no modelo/);
  assert.throws(() => validateDraft(jobImp, { ...jobDraft(), matchNotes: [{ requirementId: 'req-9', evidence: 'x', storyIds: [] }] }, { storyIds: [] }), /não é de nenhum requisito/);
  assert.throws(() => validateDraft(jobImp, { requirements: [], matchNotes: [] }), /pelo menos 1 requisito/);
  // The same draft through the parser (a pasted reply).
  assert.equal(validateDraft(jobImp, parseDraftSubmission(JSON.stringify({ draft: jobDraft(), uncertain: [] })).draft, { storyIds: ['story-1'] }).target, 'job');
});

const cvImp = { target: 'cv' as const, params: {}, sourceLabel: 'cv.pdf' };
const cvStory = { title: 'Payments API', S: 'A slow API.', T: 'Make it fast.', A: 'Added a cache.', R: '' };

test('validateNewImport (cv): no text needed (the server copies the saved CV); client text and label ignored', () => {
  assert.deepEqual(validateNewImport({ target: 'cv' }), { target: 'cv', params: {}, sourceLabel: '', sourceText: '' });
  assert.deepEqual(validateNewImport({ target: 'cv', sourceText: 'other text', sourceLabel: 'x', jobTargetId: JOB_ID }), { target: 'cv', params: {}, sourceLabel: '', sourceText: '' });
});

test('validateDraft (cv): strict, warnings for empty STAR parts and titles already in the card', () => {
  const v = validateDraft(cvImp, { stories: [cvStory] }, { stories: [{ id: 'story-1', title: 'Payments API', S: '', T: '', A: 'x', R: '' }] });
  assert.equal(v.target, 'cv');
  assert.deepEqual(v.value, { stories: [cvStory] });
  assert.equal(v.warnings.length, 2);
  assert.deepEqual(validateDraft(cvImp, { stories: [cvStory] }).warnings, ['História 1 ("Payments API"): sem R. Complete na revisão.']);
  assert.throws(() => validateDraft(cvImp, { stories: [cvStory], requirements: [] }), /campo "requirements" não existe no modelo/);
  assert.throws(() => validateDraft(cvImp, { stories: [{ ...cvStory, id: 'story-1' }] }), /não existe no modelo/);
  assert.throws(() => validateDraft(cvImp, { stories: [] }), /pelo menos uma história/);
  assert.equal(validateDraft(cvImp, parseDraftSubmission('```json\n' + JSON.stringify({ draft: { stories: [cvStory] } }) + '\n```').draft).target, 'cv');
});
