import { test } from 'node:test';
import assert from 'node:assert/strict';
import { passesAfterDetection, pickTranscript, transcriptScore } from './sttLanguage.ts';
import { buildSttPrompt } from './sttPrompt.ts';

test('score: average avg_logprob weighted by segment duration', () => {
  const s = transcriptScore([
    { start: 0, end: 3, avg_logprob: -0.1 },
    { start: 3, end: 4, avg_logprob: -0.5 },
  ]);
  assert.ok(Math.abs(s - -0.2) < 1e-9);
  assert.equal(transcriptScore([]), -Infinity);
  assert.equal(transcriptScore(undefined), -Infinity);
  assert.equal(transcriptScore([{ start: 0, end: 1 }]), -Infinity);
});

test('passes: English needs nothing more; Portuguese needs English; anything else needs both', () => {
  assert.deepEqual(passesAfterDetection('en'), []);
  assert.deepEqual(passesAfterDetection('pt'), ['en']);
  assert.deepEqual(passesAfterDetection('es'), ['en', 'pt']);
  assert.deepEqual(passesAfterDetection(null), ['en', 'pt']);
});

// Numbers below were measured with whisper-server (see sttLanguage.ts).

test('accented English detected as Portuguese stays English (no translation)', () => {
  // small-q5_1, English (Samantha) decoded as pt vs en.
  const pick = pickTranscript(
    [
      { language: 'pt', text: 'Olá, Sara. Meu nome é Euclides e meu stack é Engenheira Mobile.', score: -0.306 },
      { language: 'en', text: 'Hello, Sarah. My name is Euclides and my stack is mobile engineering.', score: -0.068 },
    ],
    'pt',
  );
  assert.equal(pick.language, 'en');
  assert.match(pick.text, /My name is Euclides/);
});

test('Portuguese speech stays Portuguese (coach mode depends on it)', () => {
  // small-q5_1: decoding Portuguese as en translates it to English, with a much lower score.
  const pick = pickTranscript(
    [
      { language: 'pt', text: 'Não entendi a pergunta. Pode repetir mais devagar, por favor?', score: -0.183 },
      { language: 'en', text: "I don't understand the question. Can you repeat it more slowly, please?", score: -0.39 },
    ],
    'pt',
  );
  assert.equal(pick.language, 'pt');
  assert.match(pick.text, /Não entendi/);
});

test('same text in both decodings keeps the detected language, even with a slightly better score', () => {
  const text = 'Eu não sei como falar notice period em inglês. Pode me ajudar?';
  const pick = pickTranscript(
    [
      { language: 'pt', text, score: -0.097 },
      { language: 'en', text: text.replace('?', ' ?'), score: -0.084 },
    ],
    'pt',
  );
  assert.equal(pick.language, 'pt');
  assert.equal(pick.text, text);
});

test('other language detected (e.g. Spanish): the more confident of en/pt wins', () => {
  // small-q5_1, English read with a Mexican accent, detected as Spanish. The old rule forced pt.
  const pick = pickTranscript(
    [
      { language: 'en', text: 'Ello Sara, my name is Euclides and my stack is mobile engineering.', score: -0.224 },
      { language: 'pt', text: 'Eu sou Sara, meu nome é Iseuclides e meu stack is mobile engineering.', score: -0.517 },
    ],
    'es',
  );
  assert.equal(pick.language, 'en');
});

test('an empty decoding never wins over text', () => {
  const pick = pickTranscript(
    [
      { language: 'pt', text: '', score: -Infinity },
      { language: 'en', text: 'Hello.', score: -0.9 },
    ],
    'pt',
  );
  assert.equal(pick.text, 'Hello.');
  assert.throws(() => pickTranscript([], 'en'));
});

test('STT prompt hint is English-led, with one mixed Portuguese example', () => {
  const p = buildSttPrompt({ pergunta: 'Tell me about yourself and your stack.', vocabulario: { cargos: ['backend developer'] } });
  assert.match(p, /^Job interview in English\./);
  assert.match(p, /notice period/);
  assert.match(p, /Tell me about yourself and your stack\. Terms: backend developer\.$/);
  assert.ok(buildSttPrompt(null).length <= 600);
});
