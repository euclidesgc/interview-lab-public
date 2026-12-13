import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHUNK_GAP_SECONDS, chunkText, cleanForSpeech, joinChunks, MAX_CHUNK_CHARS, MAX_TEXT_CHARS } from './speechText.ts';

test('cleanForSpeech strips say commands, markdown and leading #/>', () => {
  assert.equal(cleanForSpeech('Hi [[slnc 500]] **there**, `code`'), 'Hi there , code');
  assert.equal(cleanForSpeech('# Title\n> quote\nI use C#.'), 'Title quote I use C#.');
  assert.equal(cleanForSpeech('   '), '');
  assert.equal(cleanForSpeech('a'.repeat(MAX_TEXT_CHARS + 10)).length, MAX_TEXT_CHARS);
});

test('chunkText keeps short sentences together and splits long ones at commas', () => {
  assert.deepEqual(chunkText('Hi! How are you?'), ['Hi! How are you?']);
  const long = Array.from({ length: 40 }, (_, i) => `part ${i}`).join(', ') + '.';
  const chunks = chunkText(long);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((c) => c.length <= MAX_CHUNK_CHARS));
  assert.equal(chunks.join(' '), long);
  assert.deepEqual(chunkText(''), []);
});

test('joinChunks inserts the gap between parts', () => {
  const a = new Float32Array([1, 1]);
  const b = new Float32Array([2]);
  assert.equal(joinChunks([a], 24000), a);
  const out = joinChunks([a, b], 100);
  const gap = Math.round(CHUNK_GAP_SECONDS * 100);
  assert.equal(out.length, 3 + gap);
  assert.equal(out[0], 1);
  assert.equal(out[2], 0);
  assert.equal(out[out.length - 1], 2);
});
