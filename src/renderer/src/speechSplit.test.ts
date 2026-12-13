import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitForSpeech, splitLongSentence, splitSentences } from './speechSplit.ts';

test('short sentence stays whole', () => {
  const s = 'Tell me about your last project at work.';
  assert.deepEqual(splitLongSentence(s), [s]);
});

test('long English sentence cuts at the first natural comma', () => {
  const s =
    'Thanks for sharing that background with me, and now I would like to ask you about a difficult bug you fixed recently.';
  assert.deepEqual(splitLongSentence(s), [
    'Thanks for sharing that background with me,',
    'and now I would like to ask you about a difficult bug you fixed recently.',
  ]);
});

test('long Portuguese sentence cuts at semicolon and colon', () => {
  const a = 'Obrigada por explicar com tanta clareza o seu papel na equipe; agora quero entender como você lida com prazos apertados.';
  assert.equal(splitLongSentence(a)[0], 'Obrigada por explicar com tanta clareza o seu papel na equipe;');
  const b = 'Vamos para a próxima parte da conversa: descreva uma situação em que você discordou do seu gerente de projeto.';
  assert.equal(splitLongSentence(b)[0], 'Vamos para a próxima parte da conversa:');
});

test('dash becomes a comma in the head', () => {
  const s = 'That sounds like a really interesting challenge — what was the hardest part of the migration for your team?';
  const [h, r] = splitLongSentence(s);
  assert.equal(h, 'That sounds like a really interesting challenge,');
  assert.equal(r, 'what was the hardest part of the migration for your team?');
});

test('early comma is skipped when the head would be too short', () => {
  const s = 'Well, I would like you to walk me through how you designed the caching layer for that service.';
  const parts = splitLongSentence(s);
  assert.equal(parts.length, 1 + (parts.length > 1 ? 1 : 0));
  for (const p of parts.slice(0, 1)) assert.ok(p.length >= 25);
  assert.ok(!parts[0].startsWith('Well,') || parts[0].length > 'Well,'.length);
});

test('numbers with comma or colon are never split', () => {
  const s = 'You said the system handled 1,000,000 requests at 10:30 every morning without any trouble at all, correct?';
  for (const p of splitLongSentence(s)) assert.ok(!/(\d,$)|(\d:$)|(^\d{3})/.test(p));
});

test('long sentence without punctuation cuts near 60 chars on a word boundary', () => {
  const s = 'Please describe how you usually organize your work when several important deadlines arrive during the same week';
  const [h, r] = splitLongSentence(s);
  assert.ok(h.length <= 60 && h.length >= 25);
  assert.equal(`${h} ${r}`, s);
  assert.ok(!/\s(the|a|and|to|of|in|your)$/i.test(h));
});

test('fallback avoids cutting around numbers and abbreviations', () => {
  const s = 'Please tell me about the project you led e.g. the one with 5 000 users and a very large distributed backend team';
  const parts = splitLongSentence(s);
  assert.equal(parts.join(' '), s);
  assert.ok(!parts[0].endsWith('e.g.') && !/\d$/.test(parts[0]));
});

test('fallback never leaves a tiny tail', () => {
  const s = 'Please describe the most complicated production incident that you had to handle alone, ok?';
  const parts = splitLongSentence(s);
  for (const p of parts) assert.ok(p.split(' ').length >= 4);
});

test('unbalanced parentheses or quotes block the cut', () => {
  const s = 'Tell me about the service (the one your team called "Atlas", right? it handled billing) and how it scaled over time.';
  const [h] = splitLongSentence(s);
  const open = (h.match(/\(/g) ?? []).length;
  const close = (h.match(/\)/g) ?? []).length;
  assert.equal(open, close);
});

test('only the first sentence is shortened; the others are untouched', () => {
  const text =
    'Thanks for sharing that background with me, and now I would like to ask you about a difficult bug you fixed recently. Take your time, please. Whenever you are ready, we can continue with the next question about teamwork and leadership.';
  const out = splitForSpeech(text);
  assert.equal(out.length, 4);
  assert.equal(out[2], 'Take your time, please.');
  assert.equal(out[3], 'Whenever you are ready, we can continue with the next question about teamwork and leadership.');
});

test('edge cases: empty, whitespace, single word', () => {
  assert.deepEqual(splitForSpeech(''), []);
  assert.deepEqual(splitForSpeech('   '), []);
  assert.deepEqual(splitForSpeech('Hello.'), ['Hello.']);
  assert.deepEqual(splitSentences('Node.js is great. Version 3.5 too!'), ['Node.js is great.', 'Version 3.5 too!']);
});
