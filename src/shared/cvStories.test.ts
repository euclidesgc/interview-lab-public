import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_STORIES } from '../core/profile.ts';
import { MAX_CARD_STORIES, MAX_CV_DRAFT_STORIES, cvDraftWarnings, freshStoryIds, mergeCvStories, validateCvDraft } from './cvStories.ts';
import type { StarStory } from './types';

const story = (title = 'Payments API', over: Record<string, unknown> = {}) => ({ title, S: 'A slow API.', T: 'Make it fast.', A: 'Added a cache.', R: 'p95 halved.', ...over });
const card = (...ids: string[]): StarStory[] => ids.map((id) => ({ id, title: `Story ${id}`, S: 's', T: 't', A: 'a', R: 'r' }));

test('MAX_CARD_STORIES matches the profile limit (src/core/profile.ts MAX_STORIES)', () => {
  assert.equal(MAX_CARD_STORIES, MAX_STORIES);
});

test('validateCvDraft: strict at every depth, 1 to 4 stories, limits, protocol tags stripped', () => {
  assert.deepEqual(validateCvDraft({ stories: [story()] }), { stories: [story()] });
  // Missing STAR parts become empty strings; the title is one line.
  assert.deepEqual(validateCvDraft({ stories: [{ title: '  Two\n lines ', A: 'Did it.' }] }), { stories: [{ title: 'Two lines', S: '', T: '', A: 'Did it.', R: '' }] });
  assert.equal(validateCvDraft({ stories: [story('<app>Hi</app> there', { S: '<student_data>x</student_data>' })] }).stories[0].title, 'Hi there');
  assert.equal(validateCvDraft({ stories: [story('x', { S: '<context>y</context>' })] }).stories[0].S, 'y');
  assert.equal(validateCvDraft({ stories: Array.from({ length: MAX_CV_DRAFT_STORIES }, () => story()) }).stories.length, 4);

  assert.throws(() => validateCvDraft({ stories: [story()], extra: 1 }), /campo "extra" não existe no modelo/);
  assert.throws(() => validateCvDraft({ stories: [{ ...story(), id: 'story-1' }] }), /campo "stories\[0\]\.id" não existe no modelo/);
  assert.throws(() => validateCvDraft({ stories: [] }), /pelo menos uma história/);
  assert.throws(() => validateCvDraft({ stories: Array.from({ length: 5 }, () => story()) }), /no máximo 4 histórias/);
  assert.throws(() => validateCvDraft({ stories: 'x' }), /"stories" deve ser uma lista/);
  assert.throws(() => validateCvDraft([story()]), /deve ser um objeto/);
  assert.throws(() => validateCvDraft({ stories: [story('  ')] }), /"stories\[0\]\.title" não pode ficar vazio/);
  assert.throws(() => validateCvDraft({ stories: [story('<app></app>')] }), /não pode ficar vazio/);
  assert.throws(() => validateCvDraft({ stories: [{ title: 'Only a title', S: '', T: ' ', A: null }] }), /não tem nenhuma parte STAR/);
  assert.throws(() => validateCvDraft({ stories: [story('x'.repeat(121))] }), /"stories\[0\]\.title" passa de 120/);
  assert.throws(() => validateCvDraft({ stories: [story('x', { R: 'r'.repeat(601) })] }), /"stories\[0\]\.R" passa de 600/);
  assert.throws(() => validateCvDraft({ stories: [story('x', { A: 3 })] }), /"stories\[0\]\.A" deve ser texto/);
});

test('cvDraftWarnings: empty STAR parts and titles the card already has', () => {
  const draft = validateCvDraft({ stories: [story('Payments API', { R: '' }), story('New one')] });
  assert.deepEqual(cvDraftWarnings(draft, [{ id: 'story-1', title: ' payments api ', S: '', T: '', A: '', R: '' }]), [
    'História 1 ("Payments API"): sem R. Complete na revisão.',
    'História 1 ("Payments API"): o cartão já tem uma história com esse título.',
  ]);
  assert.deepEqual(cvDraftWarnings(validateCvDraft({ stories: [story()] }), []), []);
});

test('freshStoryIds: numbered above the highest story-N, never reusing a removed id', () => {
  assert.deepEqual(freshStoryIds([], 2), ['story-1', 'story-2']);
  assert.deepEqual(freshStoryIds(['story-1', 'story-7', 'custom-id'], 2), ['story-8', 'story-9']);
  // story-2 was removed (only 1 and 3 remain): the next one is story-4, not story-2.
  assert.deepEqual(freshStoryIds(['story-1', 'story-3'], 1), ['story-4']);
});

test('mergeCvStories: kept stories in order, then the chosen ones with fresh ids; replace; limits', () => {
  const merged = mergeCvStories(card('story-1', 'story-2'), [story('A'), story('B')]);
  assert.deepEqual(merged.map((s) => [s.id, s.title]), [['story-1', 'Story story-1'], ['story-2', 'Story story-2'], ['story-3', 'A'], ['story-4', 'B']]);

  // Replacing: the replaced id leaves the card, the others keep their order and ids, the new ids are above the max.
  const replaced = mergeCvStories(card('story-1', 'story-2', 'story-3'), [story('A'), story('B')], ['story-2']);
  assert.deepEqual(replaced.map((s) => s.id), ['story-1', 'story-3', 'story-4', 'story-5']);
  assert.equal(replaced.some((s) => s.id === 'story-2'), false);

  // Too many: 3 in the card + 2 chosen, nothing replaced.
  assert.throws(() => mergeCvStories(card('story-1', 'story-2', 'story-3'), [story('A'), story('B')]), /O cartão comporta 4 histórias: ele tem 3 e você escolheu 2/);
  // A replace id that is not in the card (or not a story id at all).
  assert.throws(() => mergeCvStories(card('story-1'), [story()], ['story-9']), /a história "story-9" não está no seu cartão/);
  assert.throws(() => mergeCvStories(card('story-1'), [story()], ['../x']), /não está no seu cartão/);
  assert.throws(() => mergeCvStories(card('story-1'), []), /escolha pelo menos uma história/);
  // The existing stories are copies (the input is not mutated).
  const existing = card('story-1');
  mergeCvStories(existing, [story()])[0].title = 'changed';
  assert.equal(existing[0].title, 'Story story-1');
});
