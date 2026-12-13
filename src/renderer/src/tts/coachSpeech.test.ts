import { test } from 'node:test';
import assert from 'node:assert/strict';
import { speakCoachSentence } from './coachSpeech.ts';

const audio = { pcm: new Float32Array([0.5]), sampleRate: 24_000, ms: 1 };

function deps(over: Partial<Parameters<typeof speakCoachSentence>[0]> = {}) {
  const synthed: string[][] = [];
  return {
    synthed,
    phonemes: async () => ['a', 'b'],
    synth: async (chunks: string[]) => {
      synthed.push(chunks);
      return audio;
    },
    stale: () => false,
    ...over,
  };
}

test('asks for the phonemes and synthesizes all chunks', async () => {
  const d = deps();
  assert.equal(await speakCoachSentence(d), audio);
  assert.deepEqual(d.synthed, [['a', 'b']]);
});

test('rejects (server fallback) when the route or the synthesis fails', async () => {
  await assert.rejects(speakCoachSentence(deps({ phonemes: () => Promise.reject(new Error('429')) })), /429/);
  await assert.rejects(speakCoachSentence(deps({ synth: () => Promise.reject(new Error('gpu')) })), /gpu/);
});

test('rejects on a slow or malformed phonemes answer without touching the worker', async () => {
  const slow = deps({ phonemes: () => new Promise<string[]>(() => {}), timeoutMs: 20 });
  await assert.rejects(speakCoachSentence(slow), /prazo/);
  const bad = deps({ phonemes: async () => undefined as unknown as string[] });
  await assert.rejects(speakCoachSentence(bad), /inválidos/);
  assert.deepEqual([...slow.synthed, ...bad.synthed], []);
});

test('does not queue synthesis for speech interrupted while waiting', async () => {
  const d = deps({ stale: () => true });
  await assert.rejects(speakCoachSentence(d), /cancelado/);
  assert.deepEqual(d.synthed, []);
});

test('nothing to say is empty audio, like the server', async () => {
  const d = deps({ phonemes: async () => [] });
  assert.equal((await speakCoachSentence(d)).pcm.length, 0);
  assert.deepEqual(d.synthed, []);
});
